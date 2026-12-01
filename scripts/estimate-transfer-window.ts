/**
 * Read-only transfer-window research.
 *
 * The model buys on a source venue at the detection book, withdraws the token,
 * and sells into the target venue's book at the arrival timestamp. If that
 * arrival book is absent, the result is UNKNOWN: the current book is never
 * treated as proof that a spike survived the transfer.
 *
 * This script only uses public market data. It never signs, withdraws, trades,
 * or writes state.
 *
 *   npx tsx scripts/estimate-transfer-window.ts --proxy socks5://127.0.0.1:10808
 */
import { get as httpsGet, type Agent } from 'node:https';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Decimal } from '@arb/core';
import ccxt, { type Exchange, type Market } from 'ccxt';
import { SocksProxyAgent } from 'socks-proxy-agent';

export type Numeric = Decimal | string | number;

export interface LevelInput {
  price: Numeric;
  amount: Numeric;
}

export interface BookInput {
  asks: readonly LevelInput[];
  bids: readonly LevelInput[];
}

export type ExitStatus =
  | 'POSITIVE_PNL'
  | 'NEGATIVE_PNL'
  | 'UNKNOWN'
  | 'FEE_REJECTED'
  | 'MIN_SIZE_REJECTED'
  | 'DEPTH_INSUFFICIENT';

export interface ExitEstimate {
  status: ExitStatus;
  reasons: string[];
  boughtBase: Decimal | null;
  receivedBase: Decimal | null;
  buyQuote: Decimal | null;
  sellQuote: Decimal | null;
  pnlQuote: Decimal | null;
  pnlBps: Decimal | null;
  withdrawalFeeBps: Decimal | null;
}

export interface ArrivalExitInput {
  quantityBase: Numeric;
  buyBook: BookInput;
  /** The target book observed at arrival. Null means there is no arrival book. */
  sellBook: BookInput | null | undefined;
  withdrawalFeeBase: Numeric | null;
  /** Any cost not already included in the exchange withdrawal fee. */
  networkFeeQuote: Numeric | null;
  minWithdrawalBase: Numeric | null;
  buyTakerFeeBps: Numeric;
  sellTakerFeeBps: Numeric;
  safetyBufferBps: Numeric;
  maxWithdrawalFeeBps: Numeric;
}

export type RouteVerdict =
  | 'TRANSFER_CANDIDATE'
  | 'MUST_PREPOSITION'
  | 'FEE_REJECTED'
  | 'MIN_SIZE_REJECTED'
  | 'ROUTE_UNAVAILABLE'
  | 'UNKNOWN';

export interface TransferRouteInput {
  sourceWithdrawalEnabled: boolean | null;
  targetDepositEnabled: boolean | null;
  withdrawalFeeBase: Numeric | null;
  minWithdrawalBase: Numeric | null;
  referencePriceQuote: Numeric | null;
  plannedNotionalQuote: Numeric;
  maxWithdrawalFeeBps: Numeric;
  episodeDurationMs: number | null;
  arrivalEstimateMs: number | null;
  executionBufferMs: number;
}

export interface TransferRouteAssessment {
  verdict: RouteVerdict;
  reasons: string[];
  feeBps: Decimal | null;
  minWithdrawalQuote: Decimal | null;
}

export interface CandleInput {
  timestamp: number;
  high: Numeric;
  close: Numeric;
}

export interface EpisodeMeasurement {
  start: number;
  end: number;
  durationMs: number;
  peakMultiple: Decimal;
}

const TOKENS = ['OP', 'PNUT', 'XAI', 'CUDIS', 'EGL1'] as const;
type Token = (typeof TOKENS)[number];
const VENUES = ['gateio', 'bitget', 'mexc', 'bybit', 'okx'] as const;
type Venue = (typeof VENUES)[number];
const TARGET_VENUE: Venue = 'bitget';
const EXCHANGE_IDS: Record<Venue, string> = {
  gateio: 'gate',
  bitget: 'bitget',
  mexc: 'mexc',
  bybit: 'bybit',
  okx: 'okx',
};

const ONE_MINUTE = 60_000;
const WITHDRAWAL_PROCESSING_MS = 60_000;
const EXECUTION_BUFFER_MS = 30_000;

function toDecimal(value: Numeric | null | undefined): Decimal | null {
  if (value === null || value === undefined) return null;
  try {
    const result = new Decimal(value);
    return result.isFinite() ? result : null;
  } catch {
    return null;
  }
}

function decimalFromUnknown(value: unknown): Decimal | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  return toDecimal(value);
}

function decimalString(value: Decimal | null): string | null {
  return value === null ? null : value.toFixed();
}

function comparePrice(left: LevelInput, right: LevelInput): number {
  const a = toDecimal(left.price);
  const b = toDecimal(right.price);
  if (!a && !b) return 0;
  if (!a) return 1;
  if (!b) return -1;
  return a.comparedTo(b);
}

interface ConsumedBook {
  quote: Decimal;
  filled: Decimal;
  vwap: Decimal;
}

function consume(levels: readonly LevelInput[], requested: Decimal): ConsumedBook | null {
  if (!requested.gt(0) || levels.length === 0) return null;
  const sorted = [...levels].sort(comparePrice);
  let remaining = requested;
  let quote = new Decimal(0);
  let filled = new Decimal(0);
  for (const level of sorted) {
    const price = toDecimal(level.price);
    const amount = toDecimal(level.amount);
    if (!price || !amount || !price.gt(0) || !amount.gt(0)) continue;
    const take = remaining.lt(amount) ? remaining : amount;
    quote = quote.plus(take.mul(price));
    filled = filled.plus(take);
    remaining = remaining.minus(take);
    if (remaining.lte(0)) break;
  }
  if (remaining.gt(0) || !filled.gt(0)) return null;
  return { quote, filled, vwap: quote.div(filled) };
}

function unknownExit(reason: string): ExitEstimate {
  return {
    status: 'UNKNOWN',
    reasons: [reason],
    boughtBase: null,
    receivedBase: null,
    buyQuote: null,
    sellQuote: null,
    pnlQuote: null,
    pnlBps: null,
    withdrawalFeeBps: null,
  };
}

/**
 * Conservative exit estimate after the transfer arrives.
 *
 * The exchange withdrawal fee is deducted from the purchased base amount.
 * networkFeeQuote is an optional extra quote-currency cost; set it to zero
 * only when the exchange fee already covers the whole network cost.
 */
export function estimateArrivalExit(input: ArrivalExitInput): ExitEstimate {
  if (!input.sellBook) return unknownExit('arrival_book_missing');
  if (input.sellBook.bids.length === 0) return unknownExit('arrival_book_empty');

  const quantity = toDecimal(input.quantityBase);
  const withdrawalFee = toDecimal(input.withdrawalFeeBase);
  const minWithdrawal = toDecimal(input.minWithdrawalBase);
  const networkFee = toDecimal(input.networkFeeQuote) ?? new Decimal(0);
  const buyFeeBps = toDecimal(input.buyTakerFeeBps) ?? new Decimal(0);
  const sellFeeBps = toDecimal(input.sellTakerFeeBps) ?? new Decimal(0);
  const safetyBps = toDecimal(input.safetyBufferBps) ?? new Decimal(0);
  const maxFeeBps = toDecimal(input.maxWithdrawalFeeBps);
  if (!quantity || !quantity.gt(0)) return unknownExit('quantity_missing');
  if (withdrawalFee === null) return unknownExit('withdrawal_fee_unknown');
  if (minWithdrawal === null) return unknownExit('min_withdrawal_unknown');

  if (quantity.lt(minWithdrawal)) {
    return {
      status: 'MIN_SIZE_REJECTED',
      reasons: [`below_min_withdrawal:${quantity.toFixed()}<${minWithdrawal.toFixed()}`],
      boughtBase: quantity,
      receivedBase: null,
      buyQuote: null,
      sellQuote: null,
      pnlQuote: null,
      pnlBps: null,
      withdrawalFeeBps: null,
    };
  }

  const buy = consume(input.buyBook.asks, quantity);
  if (!buy) return unknownExit('buy_depth_insufficient');
  const receivedBase = quantity.minus(withdrawalFee);
  if (!receivedBase.gt(0)) {
    return {
      status: 'FEE_REJECTED',
      reasons: ['withdrawal_fee_consumes_full_amount'],
      boughtBase: quantity,
      receivedBase,
      buyQuote: buy.quote,
      sellQuote: null,
      pnlQuote: null,
      pnlBps: null,
      withdrawalFeeBps: null,
    };
  }

  const sell = consume(input.sellBook.bids, receivedBase);
  if (!sell) return unknownExit('sell_depth_insufficient');

  const buyFee = buy.quote.mul(buyFeeBps).div(10_000);
  const sellFee = sell.quote.mul(sellFeeBps).div(10_000);
  const safety = buy.quote.mul(safetyBps).div(10_000);
  const withdrawalFeeQuote = withdrawalFee.mul(sell.vwap);
  const withdrawalFeeBps = withdrawalFeeQuote.plus(networkFee).div(buy.quote).mul(10_000);
  const pnlQuote = sell.quote
    .minus(sellFee)
    .minus(buy.quote)
    .minus(buyFee)
    .minus(safety)
    .minus(networkFee);
  const pnlBps = pnlQuote.div(buy.quote).mul(10_000);
  const feeRejected = maxFeeBps !== null && withdrawalFeeBps.gt(maxFeeBps);

  return {
    status: feeRejected ? 'FEE_REJECTED' : pnlQuote.gt(0) ? 'POSITIVE_PNL' : 'NEGATIVE_PNL',
    reasons: feeRejected
      ? [`withdrawal_fee_bps_exceeds_max:${withdrawalFeeBps.toFixed()}>${maxFeeBps.toFixed()}`]
      : [],
    boughtBase: quantity,
    receivedBase,
    buyQuote: buy.quote,
    sellQuote: sell.quote,
    pnlQuote,
    pnlBps,
    withdrawalFeeBps,
  };
}

/** Classify the transfer route before any PnL claim is made. */
export function classifyTransferRoute(input: TransferRouteInput): TransferRouteAssessment {
  const reasons: string[] = [];
  if (input.sourceWithdrawalEnabled === false) reasons.push('source_withdrawal_disabled');
  if (input.targetDepositEnabled === false) reasons.push('target_deposit_disabled');
  if (reasons.length > 0) {
    return { verdict: 'ROUTE_UNAVAILABLE', reasons, feeBps: null, minWithdrawalQuote: null };
  }
  if (input.sourceWithdrawalEnabled === null) reasons.push('source_withdrawal_status_unknown');
  if (input.targetDepositEnabled === null) reasons.push('target_deposit_status_unknown');
  if (reasons.length > 0) {
    return { verdict: 'UNKNOWN', reasons, feeBps: null, minWithdrawalQuote: null };
  }

  const fee = toDecimal(input.withdrawalFeeBase);
  const minWithdrawal = toDecimal(input.minWithdrawalBase);
  const referencePrice = toDecimal(input.referencePriceQuote);
  const plannedNotional = toDecimal(input.plannedNotionalQuote);
  const maxFeeBps = toDecimal(input.maxWithdrawalFeeBps);
  if (fee === null) reasons.push('withdrawal_fee_unknown');
  if (minWithdrawal === null) reasons.push('min_withdrawal_unknown');
  if (referencePrice === null) reasons.push('reference_price_unknown');
  if (plannedNotional === null || !plannedNotional.gt(0)) reasons.push('planned_notional_missing');
  if (maxFeeBps === null) reasons.push('max_fee_bps_missing');
  if (input.episodeDurationMs === null) reasons.push('episode_duration_unknown');
  if (input.arrivalEstimateMs === null) reasons.push('arrival_estimate_unknown');
  if (
    reasons.length > 0 ||
    fee === null ||
    minWithdrawal === null ||
    referencePrice === null ||
    plannedNotional === null ||
    maxFeeBps === null
  ) {
    return { verdict: 'UNKNOWN', reasons, feeBps: null, minWithdrawalQuote: null };
  }

  const minWithdrawalQuote = minWithdrawal.mul(referencePrice);
  if (plannedNotional.lt(minWithdrawalQuote)) {
    return {
      verdict: 'MIN_SIZE_REJECTED',
      reasons: [
        `planned_notional_below_min_withdrawal:${plannedNotional.toFixed()}<${minWithdrawalQuote.toFixed()}`,
      ],
      feeBps: null,
      minWithdrawalQuote,
    };
  }

  const feeBps = fee.mul(referencePrice).div(plannedNotional).mul(10_000);
  if (feeBps.gt(maxFeeBps)) {
    return {
      verdict: 'FEE_REJECTED',
      reasons: [`withdrawal_fee_bps_exceeds_max:${feeBps.toFixed()}>${maxFeeBps.toFixed()}`],
      feeBps,
      minWithdrawalQuote,
    };
  }

  const episodeDurationMs = input.episodeDurationMs;
  const arrivalEstimateMs = input.arrivalEstimateMs;
  if (episodeDurationMs === null || arrivalEstimateMs === null) {
    return { verdict: 'UNKNOWN', reasons: ['timing_unknown'], feeBps, minWithdrawalQuote };
  }
  const latestSafeArrival = episodeDurationMs - input.executionBufferMs;
  if (arrivalEstimateMs >= latestSafeArrival) {
    return {
      verdict: 'MUST_PREPOSITION',
      reasons: [
        `arrival_too_late:${Math.round(arrivalEstimateMs / 1000)}s+${Math.round(input.executionBufferMs / 1000)}s>=${Math.round(episodeDurationMs / 1000)}s`,
      ],
      feeBps,
      minWithdrawalQuote,
    };
  }
  return { verdict: 'TRANSFER_CANDIDATE', reasons: [], feeBps, minWithdrawalQuote };
}

/**
 * Measure the episode containing the highest high. This keeps isolated earlier
 * wicks from being joined across long quiet gaps.
 */
export function measurePeakEpisode(
  candles: readonly CandleInput[],
  baselineClose: Numeric,
  thresholdMultiple: Numeric,
  candleMs = ONE_MINUTE,
  maxGapMs = 2 * ONE_MINUTE,
): EpisodeMeasurement | null {
  const baseline = toDecimal(baselineClose);
  const threshold = toDecimal(thresholdMultiple);
  if (!baseline || !baseline.gt(0) || !threshold || !threshold.gt(0)) return null;
  const sorted = [...candles].sort((left, right) => left.timestamp - right.timestamp);
  if (sorted.length === 0) return null;

  let peakIndex = -1;
  let peakHigh = new Decimal(0);
  for (let index = 0; index < sorted.length; index += 1) {
    const high = toDecimal(sorted[index]!.high);
    if (high && high.gt(peakHigh)) {
      peakHigh = high;
      peakIndex = index;
    }
  }
  if (peakIndex < 0 || peakHigh.div(baseline).lt(threshold)) return null;

  const abnormal = (index: number): boolean => {
    const high = toDecimal(sorted[index]!.high);
    return high !== null && high.div(baseline).gte(threshold);
  };

  let first = peakIndex;
  while (first > 0) {
    const previous = sorted[first - 1]!;
    const current = sorted[first]!;
    if (!abnormal(first - 1) || current.timestamp - previous.timestamp > maxGapMs) break;
    first -= 1;
  }

  let last = peakIndex;
  while (last < sorted.length - 1) {
    const next = sorted[last + 1]!;
    const current = sorted[last]!;
    if (!abnormal(last + 1) || next.timestamp - current.timestamp > maxGapMs) break;
    last += 1;
  }

  const start = sorted[first]!.timestamp;
  const end = sorted[last]!.timestamp + candleMs;
  return { start, end, durationMs: end - start, peakMultiple: peakHigh.div(baseline) };
}

function median(values: readonly Decimal[]): Decimal | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((left, right) => left.comparedTo(right));
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[middle] ?? null;
  const left = sorted[middle - 1];
  const right = sorted[middle];
  return left && right ? left.plus(right).div(2) : null;
}

function normalizeChain(value: unknown): string {
  const normalized = String(value ?? '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
  if (normalized.includes('BSC') || normalized.includes('BEP20') || normalized.includes('BNBSMART'))
    return 'BSC';
  if (normalized.includes('OP')) return 'OP';
  if (normalized.includes('ARB')) return 'ARB';
  if (normalized === 'SOL' || normalized.includes('SOLANA')) return 'SOL';
  if (normalized.includes('XAI')) return 'XAI';
  return normalized;
}

function chainBlockMs(chain: string): number {
  if (chain === 'OP') return 2_000;
  if (chain === 'BSC') return 3_000;
  if (chain === 'ARB') return 250;
  if (chain === 'SOL') return 400;
  if (chain === 'XAI') return 1_000;
  return 1_000;
}

function estimateChainDepositMs(chain: string, depositConfirm: unknown): number {
  if (chain === 'OP') return 90_000; // user-provided empirical observation
  const confirms = Number(depositConfirm);
  if (!Number.isFinite(confirms) || confirms <= 0) return 60_000;
  return Math.max(30_000, confirms * chainBlockMs(chain) + 30_000);
}
interface MarketSnapshot {
  venueId: Venue;
  token: Token;
  exchangeSymbol: string | null;
  listed: boolean;
  bid: string | null;
  ask: string | null;
  quoteVolume24h: string | null;
  topBidAmount: string | null;
  topAskAmount: string | null;
  fetchedAt: number | null;
  asks: LevelInput[];
  bids: LevelInput[];
  error: string | null;
}

interface FeeNetwork {
  chain: string;
  nativeName: string;
  withdrawalFeeBase: string | null;
  minWithdrawalBase: string | null;
  minDepositBase: string | null;
  withdrawEnabled: boolean | null;
  depositEnabled: boolean | null;
  depositConfirm: string | null;
  source: string;
  observedAt: number;
}

type FeeTable = Record<string, Record<string, FeeNetwork>>;

interface EpisodeReport {
  token: Token;
  status: 'MEASURED' | 'UNKNOWN';
  durationMs: number | null;
  start: number | null;
  end: number | null;
  peakMultiple: string | null;
  baselineClose: string | null;
  thresholdMultiple: string;
  source: string;
  reason: string | null;
}

interface RouteReport {
  token: Token;
  sourceVenue: Venue;
  targetVenue: Venue;
  chain: string;
  sourceFeeKnown: boolean;
  targetDepositEnabled: boolean | null;
  withdrawalFeeBase: string | null;
  minWithdrawalBase: string | null;
  feeSource: string | null;
  feeBpsAtNotional: string | null;
  minWithdrawalQuote: string | null;
  arrivalEstimateMs: number | null;
  arrivalBreakdown: Record<string, number> | null;
  episodeDurationMs: number | null;
  routeVerdict: RouteVerdict;
  routeReasons: string[];
  exitStatus: ExitStatus;
  exitReasons: string[];
  currentCrossVenueBpsNotArrivalPnl: string | null;
}

interface TokenReport {
  token: Token;
  tokenVerdict: RouteVerdict;
  markets: MarketSnapshot[];
  episode: EpisodeReport;
  routes: RouteReport[];
  exitPnlStatus: 'UNKNOWN';
  exitPnlReason: string;
}

interface CliOptions {
  proxyUrl: string | null;
  plannedNotional: Decimal;
  maxWithdrawalFeeBps: Decimal;
  eventStart: number;
}

function parseArgs(argv: readonly string[]): CliOptions {
  const value = (name: string, fallback: string | null): string | null => {
    const index = argv.indexOf(name);
    return index >= 0 && argv[index + 1] ? argv[index + 1]! : fallback;
  };
  return {
    proxyUrl: value('--proxy', process.env.ARB_SOCKS_PROXY ?? null),
    plannedNotional: new Decimal(value('--notional', '100')!),
    maxWithdrawalFeeBps: new Decimal(value('--max-fee-bps', '50')!),
    eventStart: Date.parse(value('--event-start', '2026-11-28T23:00:00Z')!),
  };
}

function proxyAgent(proxyUrl: string | null): Agent | undefined {
  return proxyUrl ? new SocksProxyAgent(proxyUrl) : undefined;
}

function httpJson<T>(url: string, proxyUrl: string | null): Promise<T> {
  const agent = proxyAgent(proxyUrl);
  return new Promise<T>((resolvePromise, reject) => {
    const request = httpsGet(
      url,
      {
        headers: { accept: 'application/json', 'user-agent': 'Mozilla/5.0' },
        ...(agent ? { agent } : {}),
      },
      (response) => {
        let body = '';
        response.setEncoding('utf8');
        response.on('data', (chunk: string) => {
          body += chunk;
        });
        response.on('end', () => {
          if (!response.statusCode || response.statusCode < 200 || response.statusCode >= 300) {
            reject(new Error(`${url} returned HTTP ${response.statusCode ?? 'unknown'}`));
            return;
          }
          try {
            resolvePromise(JSON.parse(body) as T);
          } catch (error) {
            reject(new Error(`${url} returned invalid JSON: ${String(error)}`));
          }
        });
      },
    );
    request.setTimeout(30_000, () => request.destroy(new Error(`${url} timed out`)));
    request.on('error', reject);
  });
}

function levelsFrom(value: unknown): LevelInput[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((row) => {
    if (!Array.isArray(row) || row.length < 2) return [];
    const price = decimalFromUnknown(row[0]);
    const amount = decimalFromUnknown(row[1]);
    return price && amount ? [{ price, amount }] : [];
  });
}

function toExchange(venueId: Venue, proxyUrl: string | null): Exchange {
  const Constructor = (
    ccxt as unknown as Record<string, new (options: Record<string, unknown>) => Exchange>
  )[EXCHANGE_IDS[venueId]];
  if (!Constructor) throw new Error(`CCXT exchange not found: ${EXCHANGE_IDS[venueId]}`);
  return new Constructor({
    enableRateLimit: true,
    timeout: 30_000,
    ...(proxyUrl ? { socksProxy: proxyUrl } : {}),
    options: { defaultType: 'spot' },
  });
}

function findMarket(markets: Record<string, Market | undefined>, token: Token): Market | null {
  return (
    Object.values(markets).find(
      (market) =>
        market !== undefined &&
        market.spot !== false &&
        market.active !== false &&
        String(market.base ?? '')
          .trim()
          .toUpperCase() === token &&
        String(market.quote ?? '')
          .trim()
          .toUpperCase() === 'USDT',
    ) ?? null
  );
}

async function probeVenue(
  venueId: Venue,
  exchange: Exchange,
  observedAt: number,
): Promise<MarketSnapshot[]> {
  const markets = await exchange.loadMarkets();
  const result: MarketSnapshot[] = [];
  for (const token of TOKENS) {
    const market = findMarket(markets, token);
    if (!market) {
      result.push({
        venueId,
        token,
        exchangeSymbol: null,
        listed: false,
        bid: null,
        ask: null,
        quoteVolume24h: null,
        topBidAmount: null,
        topAskAmount: null,
        fetchedAt: null,
        asks: [],
        bids: [],
        error: null,
      });
      continue;
    }
    try {
      const [ticker, book] = await Promise.all([
        exchange.fetchTicker(market.symbol),
        exchange.fetchOrderBook(market.symbol, 20),
      ]);
      const bids = levelsFrom(book.bids);
      const asks = levelsFrom(book.asks);
      result.push({
        venueId,
        token,
        exchangeSymbol: market.symbol,
        listed: true,
        bid: decimalString(decimalFromUnknown(ticker.bid)),
        ask: decimalString(decimalFromUnknown(ticker.ask)),
        quoteVolume24h: decimalString(decimalFromUnknown(ticker.quoteVolume)),
        topBidAmount: bids[0] ? decimalString(toDecimal(bids[0].amount)) : null,
        topAskAmount: asks[0] ? decimalString(toDecimal(asks[0].amount)) : null,
        fetchedAt: observedAt,
        asks,
        bids,
        error: null,
      });
    } catch (error) {
      result.push({
        venueId,
        token,
        exchangeSymbol: market.symbol,
        listed: true,
        bid: null,
        ask: null,
        quoteVolume24h: null,
        topBidAmount: null,
        topAskAmount: null,
        fetchedAt: observedAt,
        asks: [],
        bids: [],
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return result;
}

interface BitgetChainInfo {
  chain?: unknown;
  withdrawable?: unknown;
  rechargeable?: unknown;
  withdrawFee?: unknown;
  minWithdrawAmount?: unknown;
  minDepositAmount?: unknown;
  depositConfirm?: unknown;
}

interface BitgetCurrencyInfo {
  code?: unknown;
  info?: { chains?: BitgetChainInfo[] };
}

async function fetchBitgetFees(exchange: Exchange, observedAt: number): Promise<FeeTable> {
  const table: FeeTable = Object.fromEntries(TOKENS.map((token) => [token, {}])) as FeeTable;
  const currencies = (await exchange.fetchCurrencies()) as unknown as Record<
    string,
    BitgetCurrencyInfo
  >;
  for (const token of TOKENS) {
    const currency = Object.values(currencies).find(
      (row) =>
        String(row.code ?? '')
          .trim()
          .toUpperCase() === token,
    );
    for (const chainInfo of currency?.info?.chains ?? []) {
      const chain = normalizeChain(chainInfo.chain);
      if (!chain || chain === 'NONE') continue;
      table[token]![chain] = {
        chain,
        nativeName: String(chainInfo.chain ?? chain),
        withdrawalFeeBase: decimalString(decimalFromUnknown(chainInfo.withdrawFee)),
        minWithdrawalBase: decimalString(decimalFromUnknown(chainInfo.minWithdrawAmount)),
        minDepositBase: decimalString(decimalFromUnknown(chainInfo.minDepositAmount)),
        withdrawEnabled: String(chainInfo.withdrawable).toLowerCase() === 'true',
        depositEnabled: String(chainInfo.rechargeable).toLowerCase() === 'true',
        depositConfirm:
          typeof chainInfo.depositConfirm === 'string' ||
          typeof chainInfo.depositConfirm === 'number'
            ? String(chainInfo.depositConfirm)
            : null,
        source: 'bitget_public_fetchCurrencies',
        observedAt,
      };
    }
  }
  return table;
}

interface GateChainInfo {
  chain?: unknown;
  is_disabled?: unknown;
  is_deposit_disabled?: unknown;
  is_withdraw_disabled?: unknown;
  withdraw_amount_min?: unknown;
}

async function fetchGateFees(proxyUrl: string | null, observedAt: number): Promise<FeeTable> {
  const table: FeeTable = Object.fromEntries(TOKENS.map((token) => [token, {}])) as FeeTable;
  for (const token of TOKENS) {
    const rows = await httpJson<GateChainInfo[]>(
      `https://api.gateio.ws/api/v4/wallet/currency_chains?currency=${token}`,
      proxyUrl,
    );
    for (const row of rows) {
      const chain = normalizeChain(row.chain);
      if (!chain) continue;
      table[token]![chain] = {
        chain,
        nativeName: String(row.chain ?? chain),
        // Gate's public chain endpoint exposes status and minimum, not fee.
        withdrawalFeeBase: null,
        minWithdrawalBase: decimalString(decimalFromUnknown(row.withdraw_amount_min)),
        minDepositBase: null,
        withdrawEnabled:
          Number(row.is_disabled ?? 0) === 0 && Number(row.is_withdraw_disabled ?? 0) === 0,
        depositEnabled:
          Number(row.is_disabled ?? 0) === 0 && Number(row.is_deposit_disabled ?? 0) === 0,
        depositConfirm: null,
        source: 'gate_public_currency_chains_no_fee',
        observedAt,
      };
    }
  }
  return table;
}

interface MexcChainFee {
  walletType?: unknown;
  transferChain?: unknown;
  cashRate?: unknown;
  cashLimitMin?: unknown;
  depositFee?: unknown;
}

interface MexcFeeRow {
  currency?: unknown;
  coinFeeDTOList?: MexcChainFee[];
}

interface MexcFeeResponse {
  data?: MexcFeeRow[];
}

async function fetchMexcFees(proxyUrl: string | null, observedAt: number): Promise<FeeTable> {
  const table: FeeTable = Object.fromEntries(TOKENS.map((token) => [token, {}])) as FeeTable;
  const response = await httpJson<MexcFeeResponse>(
    'https://www.mexc.com/api/platform/asset/api/coin/fee/rate/query',
    proxyUrl,
  );
  for (const token of TOKENS) {
    const row = (response.data ?? []).find(
      (entry) =>
        String(entry.currency ?? '')
          .trim()
          .toUpperCase() === token,
    );
    for (const chainFee of row?.coinFeeDTOList ?? []) {
      const chain = normalizeChain(chainFee.walletType ?? chainFee.transferChain);
      if (!chain || chain === 'NONE') continue;
      table[token]![chain] = {
        chain,
        nativeName: String(chainFee.transferChain ?? chain),
        withdrawalFeeBase: decimalString(decimalFromUnknown(chainFee.cashRate)),
        minWithdrawalBase: decimalString(decimalFromUnknown(chainFee.cashLimitMin)),
        minDepositBase: decimalString(decimalFromUnknown(chainFee.depositFee)),
        // Presence in the public fee table is evidence that the chain is enabled,
        // but the endpoint does not return separate deposit/withdraw booleans.
        withdrawEnabled: true,
        depositEnabled: true,
        depositConfirm: null,
        source: 'mexc_public_fee_table',
        observedAt,
      };
    }
  }
  return table;
}
async function fetchEpisode(
  bitget: Exchange,
  token: Token,
  eventStart: number,
): Promise<EpisodeReport> {
  const market = findMarket(bitget.markets ?? {}, token);
  if (!market) {
    return {
      token,
      status: 'UNKNOWN',
      durationMs: null,
      start: null,
      end: null,
      peakMultiple: null,
      baselineClose: null,
      thresholdMultiple: '2',
      source: 'bitget_public_1m_ohlcv',
      reason: 'market_missing',
    };
  }
  const candles = await bitget.fetchOHLCV(market.symbol, '1m', eventStart - 30 * ONE_MINUTE, 120);
  const baselineCloses: Decimal[] = [];
  const eventCandles: CandleInput[] = [];
  for (const candle of candles) {
    const timestamp = candle[0];
    if (
      typeof timestamp !== 'number' ||
      timestamp < eventStart - 30 * ONE_MINUTE ||
      timestamp >= eventStart + 45 * ONE_MINUTE
    ) {
      continue;
    }
    const close = decimalFromUnknown(candle[4]);
    if (!close) continue;
    if (timestamp < eventStart) {
      baselineCloses.push(close);
      continue;
    }
    const high = decimalFromUnknown(candle[2]);
    if (high) eventCandles.push({ timestamp, high, close });
  }
  const baseline = median(baselineCloses);
  if (!baseline) {
    return {
      token,
      status: 'UNKNOWN',
      durationMs: null,
      start: null,
      end: null,
      peakMultiple: null,
      baselineClose: null,
      thresholdMultiple: '2',
      source: 'bitget_public_1m_ohlcv',
      reason: 'baseline_missing',
    };
  }

  const episode = measurePeakEpisode(eventCandles, baseline, '2');
  if (!episode) {
    return {
      token,
      status: 'UNKNOWN',
      durationMs: null,
      start: null,
      end: null,
      peakMultiple: null,
      baselineClose: baseline.toFixed(),
      thresholdMultiple: '2',
      source: 'bitget_public_1m_ohlcv',
      reason: 'no_2x_episode_in_event_window',
    };
  }
  return {
    token,
    status: 'MEASURED',
    durationMs: episode.durationMs,
    start: episode.start,
    end: episode.end,
    peakMultiple: episode.peakMultiple.toFixed(3),
    baselineClose: baseline.toFixed(),
    thresholdMultiple: '2',
    source: 'bitget_public_1m_ohlcv',
    reason: null,
  };
}

function feeFor(table: FeeTable, token: Token, chain: string): FeeNetwork | null {
  return table[token]?.[chain] ?? null;
}

function buildRoute(
  token: Token,
  sourceVenue: Venue,
  source: MarketSnapshot | undefined,
  target: MarketSnapshot | undefined,
  targetFee: FeeNetwork | null,
  sourceFee: FeeNetwork | null,
  episode: EpisodeReport,
  options: CliOptions,
): RouteReport | null {
  if (!source?.listed || !target?.listed) return null;
  const chain = targetFee?.chain ?? sourceFee?.chain ?? 'UNKNOWN';
  const targetPrice = decimalFromUnknown(target.bid) ?? decimalFromUnknown(target.ask);
  const sourceAsk = decimalFromUnknown(source.ask);
  const currentBps =
    targetPrice && sourceAsk
      ? targetPrice.minus(sourceAsk).div(sourceAsk).mul(10_000).toFixed(1)
      : null;
  const depositMs = targetFee ? estimateChainDepositMs(chain, targetFee.depositConfirm) : null;
  const arrivalEstimateMs = depositMs === null ? null : WITHDRAWAL_PROCESSING_MS + depositMs;
  const assessment = classifyTransferRoute({
    sourceWithdrawalEnabled: sourceFee?.withdrawEnabled ?? null,
    targetDepositEnabled: targetFee?.depositEnabled ?? null,
    withdrawalFeeBase: sourceFee?.withdrawalFeeBase ?? null,
    minWithdrawalBase: sourceFee?.minWithdrawalBase ?? null,
    referencePriceQuote: targetPrice?.toFixed() ?? null,
    plannedNotionalQuote: options.plannedNotional,
    maxWithdrawalFeeBps: options.maxWithdrawalFeeBps,
    episodeDurationMs: episode.durationMs,
    arrivalEstimateMs,
    executionBufferMs: EXECUTION_BUFFER_MS,
  });
  return {
    token,
    sourceVenue,
    targetVenue: TARGET_VENUE,
    chain,
    sourceFeeKnown: sourceFee?.withdrawalFeeBase !== null && sourceFee !== null,
    targetDepositEnabled: targetFee?.depositEnabled ?? null,
    withdrawalFeeBase: sourceFee?.withdrawalFeeBase ?? null,
    minWithdrawalBase: sourceFee?.minWithdrawalBase ?? null,
    feeSource: sourceFee?.source ?? null,
    feeBpsAtNotional: decimalString(assessment.feeBps),
    minWithdrawalQuote: decimalString(assessment.minWithdrawalQuote),
    arrivalEstimateMs,
    arrivalBreakdown:
      arrivalEstimateMs === null
        ? null
        : {
            sourceWithdrawalProcessingMs: WITHDRAWAL_PROCESSING_MS,
            chainDepositMs: depositMs ?? 0,
          },
    episodeDurationMs: episode.durationMs,
    routeVerdict: assessment.verdict,
    routeReasons: assessment.reasons,
    exitStatus: 'UNKNOWN',
    exitReasons: ['arrival_orderbook_missing'],
    currentCrossVenueBpsNotArrivalPnl: currentBps,
  };
}

function summarizeToken(routes: readonly RouteReport[]): RouteVerdict {
  if (routes.some((route) => route.routeVerdict === 'TRANSFER_CANDIDATE'))
    return 'TRANSFER_CANDIDATE';
  if (routes.some((route) => route.routeVerdict === 'MUST_PREPOSITION')) return 'MUST_PREPOSITION';
  if (routes.some((route) => route.routeVerdict === 'FEE_REJECTED')) return 'FEE_REJECTED';
  if (routes.some((route) => route.routeVerdict === 'MIN_SIZE_REJECTED'))
    return 'MIN_SIZE_REJECTED';
  if (routes.some((route) => route.routeVerdict === 'ROUTE_UNAVAILABLE'))
    return 'ROUTE_UNAVAILABLE';
  return 'UNKNOWN';
}

function routeId(route: RouteReport): string {
  return `${route.sourceVenue}->${route.targetVenue}:${route.token}`;
}
async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const observedAt = Date.now();
  console.error(
    `read-only probe: ${TOKENS.join(',')} x ${VENUES.join(',')} via ${options.proxyUrl ?? 'direct'}`,
  );

  const exchanges = new Map<Venue, Exchange>();
  const snapshots = new Map<string, MarketSnapshot>();
  const allSnapshots: MarketSnapshot[] = [];
  const errors: string[] = [];

  try {
    for (const venueId of VENUES) {
      try {
        const exchange = toExchange(venueId, options.proxyUrl);
        exchanges.set(venueId, exchange);
        const rows = await probeVenue(venueId, exchange, observedAt);
        for (const row of rows) {
          allSnapshots.push(row);
          snapshots.set(`${row.venueId}:${row.token}`, row);
        }
      } catch (error) {
        const message = `${venueId}: ${error instanceof Error ? error.message : String(error)}`;
        errors.push(message);
        console.error(message);
      }
    }

    const bitget = exchanges.get('bitget');
    if (!bitget) throw new Error('Bitget exchange unavailable');

    let bitgetFees: FeeTable = Object.fromEntries(TOKENS.map((token) => [token, {}])) as FeeTable;
    try {
      bitgetFees = await fetchBitgetFees(bitget, observedAt);
    } catch (error) {
      errors.push(`bitget_fee:${error instanceof Error ? error.message : String(error)}`);
    }

    let gateFees: FeeTable = Object.fromEntries(TOKENS.map((token) => [token, {}])) as FeeTable;
    try {
      gateFees = await fetchGateFees(options.proxyUrl, observedAt);
    } catch (error) {
      errors.push(`gate_fee:${error instanceof Error ? error.message : String(error)}`);
    }

    let mexcFees: FeeTable = Object.fromEntries(TOKENS.map((token) => [token, {}])) as FeeTable;
    try {
      mexcFees = await fetchMexcFees(options.proxyUrl, observedAt);
    } catch (error) {
      errors.push(`mexc_fee:${error instanceof Error ? error.message : String(error)}`);
    }

    const feeTables: Partial<Record<Venue, FeeTable>> = {
      bitget: bitgetFees,
      gateio: gateFees,
      mexc: mexcFees,
    };

    const episodes = new Map<Token, EpisodeReport>();
    for (const token of TOKENS) {
      try {
        episodes.set(token, await fetchEpisode(bitget, token, options.eventStart));
      } catch (error) {
        episodes.set(token, {
          token,
          status: 'UNKNOWN',
          durationMs: null,
          start: null,
          end: null,
          peakMultiple: null,
          baselineClose: null,
          thresholdMultiple: '2',
          source: 'bitget_public_1m_ohlcv',
          reason: error instanceof Error ? error.message : String(error),
        });
      }
    }

    const tokenReports: TokenReport[] = TOKENS.map((token) => {
      const episode = episodes.get(token)!;
      const target = snapshots.get(`${TARGET_VENUE}:${token}`);
      const targetChain = Object.keys(bitgetFees[token] ?? {})[0] ?? 'UNKNOWN';
      const targetFee = feeFor(bitgetFees, token, targetChain);
      const routes: RouteReport[] = [];
      for (const sourceVenue of VENUES) {
        if (sourceVenue === TARGET_VENUE) continue;
        const source = snapshots.get(`${sourceVenue}:${token}`);
        if (!source?.listed) continue;
        const table = feeTables[sourceVenue];
        const sourceFee = table ? feeFor(table, token, targetFee?.chain ?? '') : null;
        const route = buildRoute(
          token,
          sourceVenue,
          source,
          target,
          targetFee,
          sourceFee,
          episode,
          options,
        );
        if (route) routes.push(route);
      }
      return {
        token,
        tokenVerdict: summarizeToken(routes),
        markets: allSnapshots.filter((row) => row.token === token),
        episode,
        routes,
        exitPnlStatus: 'UNKNOWN',
        exitPnlReason:
          'No arrival-time target order book was observed. Current books are not substituted for the arrival book.',
      };
    });

    const allRoutes = tokenReports.flatMap((report) => report.routes);
    const summary = {
      transferCandidates: allRoutes
        .filter((route) => route.routeVerdict === 'TRANSFER_CANDIDATE')
        .map(routeId),
      mustPreposition: allRoutes
        .filter((route) => route.routeVerdict === 'MUST_PREPOSITION')
        .map(routeId),
      feeRejected: allRoutes.filter((route) => route.routeVerdict === 'FEE_REJECTED').map(routeId),
      minSizeRejected: allRoutes
        .filter((route) => route.routeVerdict === 'MIN_SIZE_REJECTED')
        .map(routeId),
      routeUnavailable: allRoutes
        .filter((route) => route.routeVerdict === 'ROUTE_UNAVAILABLE')
        .map(routeId),
      unknown: allRoutes.filter((route) => route.routeVerdict === 'UNKNOWN').map(routeId),
      pnl: {
        positive: [] as string[],
        negative: [] as string[],
        unknown: allRoutes.map(routeId),
        reason: 'Arrival-time sell book required; current book is only informational.',
      },
    };

    const output = {
      generatedAt: new Date(observedAt).toISOString(),
      readOnly: true,
      proxy: options.proxyUrl,
      event: {
        start: new Date(options.eventStart).toISOString(),
        end: new Date(options.eventStart + 45 * ONE_MINUTE).toISOString(),
        source: 'Bitget public 1m OHLCV; tweet reports a ~30 minute Bitget spot spike',
      },
      assumptions: {
        plannedNotionalQuote: options.plannedNotional.toFixed(),
        maxWithdrawalFeeBps: options.maxWithdrawalFeeBps.toFixed(),
        withdrawalProcessingMs: WITHDRAWAL_PROCESSING_MS,
        executionBufferMs: EXECUTION_BUFFER_MS,
        episodeThresholdMultiple: '2',
        opDepositArrivalMs: 90_000,
        opDepositArrivalSource: 'user-provided empirical observation',
        networkFeeQuoteUsd: '0',
        networkFeeAssumption:
          'Exchange withdrawal fee is treated as the all-in network/withdrawal cost; no separate gas estimate is added.',
        arrivalFormula:
          'source withdrawal processing 60s + target chain confirmation/credit estimate + execution buffer 30s',
        currentBookNotArrivalBook: true,
      },
      errors,
      tokens: tokenReports,
      summary,
    };
    console.log(JSON.stringify(output, null, 2));
  } finally {
    for (const exchange of exchanges.values()) {
      try {
        await exchange.close();
      } catch {
        // ignore shutdown errors
      }
    }
  }
}

const isMain =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
