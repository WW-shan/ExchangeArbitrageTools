import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import ccxt, { type Exchange, type Trade } from 'ccxt';
import {
  Decimal,
  normalizeBookForMarket,
  type CurrencyMetadata,
  type MarketMetadata,
  type OrderBookSnapshot,
  type TickerSnapshot,
} from '@arb/core';
import { createCexAdapter, createPublicRuntime, type CexAdapter } from '@arb/venues-cex';
import {
  buildSpotIdentityAnalysis,
  commonAmountStep,
  depthBookKey,
  simulateDepthTrade,
  type CanonicalTicker,
  type DepthBookView,
  type SpotGroup,
  type VenueTickerInput,
} from './discover-multivenue-live.js';

const ZERO = new Decimal(0);
const TEN_THOUSAND = new Decimal(10_000);
const VENUES = ['gateio', 'bitget'] as const;
type VenueId = (typeof VENUES)[number];

const STRICT_SETS: Readonly<Record<string, readonly string[]>> = {
  'strict-i': [
    'BTW',
    'XAUT',
    'TRUMP',
    'ENA',
    'PEPE',
    'DGAI',
    'LINK',
    'ONDO',
    'IDOL',
    'UNI',
    'LIGHT',
    'PUMP',
    'O',
    'PAXG',
    'ASTER',
    'AAVE',
  ],
  'strict-j': [
    'BARD',
    'COAI',
    'LAB',
    'MYX',
    'NES',
    'FET',
    'UAI',
    'FARTCOIN',
    'CT',
    'SKYAI',
    'QNT',
    'ICNT',
    'TRUST',
    'PONS',
    'NIL',
    'ETHFI',
  ],
  'strict-k': [
    'RAVE',
    'DTEC',
    'BTC',
    'ETH',
    'ARIA',
    'VELVET',
    'FHE',
    'SKY',
    'JUP',
    'RE',
    'SOPH',
    'PROMPT',
    'ZBCN',
    'IRYS',
    'FLOCK',
    'BR',
  ],
  'strict-l-capture': [
    '10SET',
    'XTER',
    'GWEI',
    'TCOM',
    'GAME2',
    '2Z',
    'PROPS',
    'KAIO',
    'AWE',
    'WAI',
    'BGSC',
    'RWA',
    'ERA',
    'POWER',
    'CGN',
    'HTX',
  ],
  'strict-h': ['BLUAI', 'KOR', 'LIT', 'AIN', 'BABYSHARK', 'ACN'],
  'strict-e': ['EGL1', 'CUDIS'],
  'legacy-n': ['AEON', 'IR', 'KAT', 'KNC', 'RLS'],
  'legacy-rotation': ['WARD', 'HOLD', 'UNITAS', 'ZKL', 'UP', 'BREV', 'LA', 'OPEN', 'WLFI', 'JCT'],
};
const DEFAULT_EXCLUDE = [
  ...STRICT_SETS['strict-i']!,
  ...STRICT_SETS['strict-j']!,
  ...STRICT_SETS['strict-k']!,
  ...STRICT_SETS['strict-l-capture']!,
];
const PRIOR_BASES = [
  ...STRICT_SETS['strict-h']!,
  ...STRICT_SETS['strict-e']!,
  ...STRICT_SETS['legacy-n']!,
  ...STRICT_SETS['legacy-rotation']!,
];
const DEFAULT_ACTIVITY_DBS = [
  'data/ticks/independent-discovery-20261202.sqlite',
  'data/ticks/gate-bitget-discovery-20261202.sqlite',
  'data/ticks/candidate-public-trades.sqlite',
  'data/ticks/active-discovery.sqlite',
  'data/ticks/realtime-discovery-v4.sqlite',
  'data/ticks/strict-h/public-trades.sqlite',
  'data/ticks/strict-e/public-trades.sqlite',
  'data/ticks/strict-i/public-trades.sqlite',
  'data/ticks/strict-j/public-trades.sqlite',
  'data/ticks/strict-k/public-trades.sqlite',
] as const;

interface VenueLoadResult {
  venueId: VenueId;
  adapter: CexAdapter;
  markets: MarketMetadata[];
  tickers: TickerSnapshot[];
  currencies: CurrencyMetadata[];
  elapsedMs: number;
}
interface BboRow {
  buyVenueId: VenueId;
  sellVenueId: VenueId;
  grossBps: Decimal;
  feeBps: Decimal;
  netBps: Decimal;
}
interface DepthExecution {
  buyVenueId: VenueId;
  sellVenueId: VenueId;
  maxExecutableNotionalUsd: Decimal | null;
  bestNetBps: Decimal | null;
  bestPnlUsd: Decimal | null;
  probes: Array<Record<string, unknown>>;
}
interface DepthEvaluation {
  maxBothNotionalUsd: Decimal | null;
  maxAnyNotionalUsd: Decimal | null;
  bestNetBps: Decimal | null;
  bestPnlUsd: Decimal | null;
  executions: DepthExecution[];
}
interface PreliminaryCandidate {
  group: SpotGroup & { contract: NonNullable<SpotGroup['contract']> };
  venues: CanonicalTicker[];
  minVolumeUsd: Decimal;
  sumVolumeUsd: Decimal;
  avgOwnSpreadBps: Decimal;
  bestBbo: BboRow;
  stepsPer5Usd: Decimal | null;
  commonAmountStep: Decimal | undefined;
  preliminaryScore: number;
}
export interface TradePrint {
  timestamp: number;
  price: Decimal;
  amount: Decimal;
  side: 'buy' | 'sell' | null;
}
export interface SqliteSnapshot {
  sourcePath: string;
  snapshotPath: string;
  snapshotKind: 'sqlite_vacuum_into';
  sha256: string;
  sizeBytes: number;
  sourceSizeBytes: number;
  sourceModifiedAt: string;
  sourceSidecars: string[];
  createdAt: string;
}
export interface MinuteGapMetrics {
  commonMinutes: number;
  deviationMinutes: number;
  deviationRate: number;
  signFlips: number;
}
export interface TradeTapeMetrics {
  trades: number;
  buyAggressorTrades: number;
  sellAggressorTrades: number;
  sideBalance: number;
  firstTradeAt: number | null;
  lastTradeAt: number | null;
  spanMs: number;
  tradesPerMinute: number;
  recent5mTrades: number;
  lastTradeAgeMs: number | null;
  vwap: Decimal | null;
  priceRangeBps: Decimal | null;
  reversalRate: number;
  minuteGap: MinuteGapMetrics;
}
interface VenueTradeTape {
  venueId: VenueId;
  status: 'ok' | 'error';
  error: string | null;
  metrics: TradeTapeMetrics;
}
interface LiveTradeEvidence {
  fetchedAt: number;
  venues: Record<VenueId, VenueTradeTape>;
}
interface DbVenueSession {
  venueId: VenueId;
  trades: number;
  buyAggressorTrades: number;
  sellAggressorTrades: number;
  firstAt: number;
  lastAt: number;
  vwap: Decimal | null;
  minuteVwaps: Map<number, Decimal>;
}
interface DbSession {
  dbPath: string;
  base: string;
  venues: Partial<Record<VenueId, DbVenueSession>>;
  trades: number;
  durationMinutes: number;
  combinedPerMinute: number;
  minVenuePerMinute: number;
  sideBalance: number;
  vwapGapBps: Decimal | null;
  minuteGap: MinuteGapMetrics;
}
interface CandidateResult {
  rank: number;
  base: string;
  quote: string;
  priorPool: string | null;
  identity: { status: 'verified'; chain: string; contract: string };
  markets: Record<string, Record<string, unknown>>;
  volume: {
    minVenueQuoteVolume24hUsd: string;
    sumQuoteVolume24hUsd: string;
    longtailScore: number;
  };
  bbo: { bestDirection: string; bestNetBps: string; bestGrossBps: string; absBestNetBps: string };
  execution: {
    probeNotionalUsd: string[];
    depth: number;
    commonAmountStep: string | null;
    stepsPer5Usd: string | null;
    maxExecutableBothNotionalUsd: string | null;
    maxExecutableAnyNotionalUsd: string | null;
    bestDepthNetBps: string | null;
    bestDepthPnlUsd: string | null;
    directions: DepthExecution[];
  };
  liveTrades: LiveTradeEvidence | null;
  historicalActivity: {
    sessionsObserved: number;
    bestBothSession: DbSession | null;
    bestAnySession: DbSession | null;
  };
  scores: {
    activity: number;
    rotation: number;
    depth: number;
    tightness: number;
    longtail: number;
    total: number;
  };
  reasons: string[];
}

interface VenueTradabilityMetrics {
  venueId: string;
  quoteVolumeUsd?: Decimal | null;
  liveTradesPerMinute?: number | null;
  historicalTradesPerMinute?: number | null;
  bestBidNotionalUsd?: Decimal | null;
  bestAskNotionalUsd?: Decimal | null;
}

interface VenueTradabilityThresholds {
  minVenueVolumeUsd?: Decimal;
  minVenueTradesPerMinute?: Decimal;
  minTopOfBookNotionalUsd?: Decimal;
}

interface VenueTradabilityFailure {
  venueId: string;
  reason: string;
}

interface TopOfBookNotionalUsd {
  bestBidNotionalUsd: Decimal | null;
  bestAskNotionalUsd: Decimal | null;
}

function measuredDecimal(value: Decimal | null | undefined, allowZero: boolean): boolean {
  return Boolean(value?.isFinite()) && (allowZero ? value!.gte(0) : value!.gt(0));
}

function measuredTradeRate(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

export function screenVenueTradability(
  metrics: readonly VenueTradabilityMetrics[],
  thresholds: VenueTradabilityThresholds,
): VenueTradabilityFailure | null {
  for (const venue of metrics) {
    if (thresholds.minVenueVolumeUsd !== undefined) {
      if (!measuredDecimal(venue.quoteVolumeUsd, true))
        return { venueId: venue.venueId, reason: `missing_venue_volume_usd:${venue.venueId}` };
      if (venue.quoteVolumeUsd!.lt(thresholds.minVenueVolumeUsd))
        return {
          venueId: venue.venueId,
          reason: `below_min_venue_volume_usd:${venue.venueId}`,
        };
    }

    if (thresholds.minVenueTradesPerMinute !== undefined) {
      const tradesPerMinute = measuredTradeRate(
        venue.liveTradesPerMinute ?? venue.historicalTradesPerMinute,
      );
      if (tradesPerMinute === null)
        return {
          venueId: venue.venueId,
          reason: `missing_venue_trades_per_minute:${venue.venueId}`,
        };
      if (new Decimal(tradesPerMinute).lt(thresholds.minVenueTradesPerMinute))
        return {
          venueId: venue.venueId,
          reason: `below_min_venue_trades_per_minute:${venue.venueId}`,
        };
    }

    if (thresholds.minTopOfBookNotionalUsd !== undefined) {
      if (!measuredDecimal(venue.bestBidNotionalUsd, false))
        return {
          venueId: venue.venueId,
          reason: `missing_top_of_book_notional_usd:${venue.venueId}:bid`,
        };
      if (venue.bestBidNotionalUsd!.lt(thresholds.minTopOfBookNotionalUsd))
        return {
          venueId: venue.venueId,
          reason: `below_min_top_of_book_notional_usd:${venue.venueId}:bid`,
        };
      if (!measuredDecimal(venue.bestAskNotionalUsd, false))
        return {
          venueId: venue.venueId,
          reason: `missing_top_of_book_notional_usd:${venue.venueId}:ask`,
        };
      if (venue.bestAskNotionalUsd!.lt(thresholds.minTopOfBookNotionalUsd))
        return {
          venueId: venue.venueId,
          reason: `below_min_top_of_book_notional_usd:${venue.venueId}:ask`,
        };
    }
  }
  return null;
}

export function topOfBookNotionalUsd(
  book: OrderBookSnapshot | null | undefined,
): TopOfBookNotionalUsd {
  let bestBid = null;
  let bestAsk = null;
  for (const level of book?.bids ?? []) {
    if (!measuredDecimal(level.price, false) || !measuredDecimal(level.amount, false)) continue;
    if (!bestBid || level.price.gt(bestBid.price)) bestBid = level;
  }
  for (const level of book?.asks ?? []) {
    if (!measuredDecimal(level.price, false) || !measuredDecimal(level.amount, false)) continue;
    if (!bestAsk || level.price.lt(bestAsk.price)) bestAsk = level;
  }
  const bidNotional = bestBid?.price.mul(bestBid.amount);
  const askNotional = bestAsk?.price.mul(bestAsk.amount);
  return {
    bestBidNotionalUsd: bidNotional && measuredDecimal(bidNotional, false) ? bidNotional : null,
    bestAskNotionalUsd: askNotional && measuredDecimal(askNotional, false) ? askNotional : null,
  };
}

function arg(name: string, fallback: string): string {
  const index = process.argv.indexOf(name);
  const value = index >= 0 ? process.argv[index + 1] : undefined;
  return value && !value.startsWith('--') ? value : fallback;
}
function listArg(name: string, fallback: string): string[] {
  return [
    ...new Set(
      arg(name, fallback)
        .split(',')
        .map((value) => value.trim())
        .filter(Boolean),
    ),
  ];
}
function upperListArg(name: string, fallback: string): string[] {
  return listArg(name, fallback).map((value) => value.toUpperCase());
}
function decimalArg(name: string, fallback: string): Decimal {
  const value = new Decimal(arg(name, fallback));
  if (!value.isFinite() || value.lt(0)) throw new Error(`${name} must be a non-negative decimal`);
  return value;
}
function decimalListArg(name: string, fallback: string): Decimal[] {
  const values = listArg(name, fallback).map((value) => new Decimal(value));
  if (values.length === 0 || values.some((value) => !value.isFinite() || value.lte(0)))
    throw new Error(`${name} must contain positive decimals`);
  return values;
}
function integerArg(name: string, fallback: number, minimum: number, maximum?: number): number {
  const value = Number(arg(name, String(fallback)));
  if (!Number.isInteger(value) || value < minimum || (maximum !== undefined && value > maximum))
    throw new Error(
      `${name} must be an integer between ${minimum} and ${maximum ?? Number.MAX_SAFE_INTEGER}`,
    );
  return value;
}
function feeOverrideArg(raw: string): Record<string, Decimal> {
  const result: Record<string, Decimal> = {};
  if (raw.trim() === '') return result;
  for (const entry of raw.split(',')) {
    const separator = entry.indexOf('=');
    if (separator <= 0) throw new Error('--fee-bps must use venue=bps[,venue=bps]');
    const venueId = entry.slice(0, separator).trim().toLowerCase();
    const value = new Decimal(entry.slice(separator + 1).trim());
    if (!venueId || !value.isFinite() || value.lt(0) || value.gt(10_000))
      throw new Error(`invalid fee override: ${entry}`);
    result[venueId] = value;
  }
  return result;
}
function clamp01(value: number): number {
  return !Number.isFinite(value) ? 0 : value < 0 ? 0 : value > 1 ? 1 : value;
}

function sqlitePathLiteral(path: string): string {
  return resolve(path).replaceAll('\\', '/').replaceAll("'", "''");
}

function sha256FileSync(path: string): string {
  const hash = createHash('sha256');
  const descriptor = openSync(path, 'r');
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  try {
    while (true) {
      const read = readSync(descriptor, buffer, 0, buffer.length, null);
      if (read === 0) break;
      hash.update(buffer.subarray(0, read));
    }
  } finally {
    closeSync(descriptor);
  }
  return hash.digest('hex');
}

function snapshotLabel(value: string): string {
  return value.replace(/[^a-zA-Z0-9_.-]+/g, '-').replace(/^-+|-+$/g, '') || 'db';
}

export function snapshotSqliteDatabase(
  sourcePath: string,
  snapshotDir: string,
  label: string,
): SqliteSnapshot {
  const source = resolve(sourcePath);
  if (!existsSync(source)) throw new Error('missing sqlite database: ' + source);
  const sourceStat = statSync(source);
  if (sourceStat.size <= 0) throw new Error('empty sqlite database: ' + source);
  const sidecarPaths = ['-wal', '-shm', '-journal']
    .map((suffix) => source + suffix)
    .filter((path) => existsSync(path));
  const sidecarState = sidecarPaths.map((path) => {
    const stat = statSync(path);
    return path + ':' + stat.size + ':' + stat.mtimeMs;
  });
  const key = createHash('sha256')
    .update(source)
    .update(String(sourceStat.size))
    .update(String(sourceStat.mtimeMs))
    .update(sidecarState.join('|'))
    .digest('hex')
    .slice(0, 20);
  mkdirSync(snapshotDir, { recursive: true });
  const destination = join(
    snapshotDir,
    snapshotLabel(label) + '-' + snapshotLabel(basename(source, '.sqlite')) + '-' + key + '.sqlite',
  );
  if (!existsSync(destination)) {
    const temporary = destination + '.tmp-' + process.pid + '-' + Date.now() + '.sqlite';
    try {
      const db = new DatabaseSync(source, { readOnly: true });
      try {
        db.exec('PRAGMA busy_timeout = 30000');
        db.exec("VACUUM INTO '" + sqlitePathLiteral(temporary) + "'");
      } finally {
        db.close();
      }
      renameSync(temporary, destination);
    } finally {
      rmSync(temporary, { force: true });
    }
  }
  const snapshotStat = statSync(destination);
  return {
    sourcePath: source,
    snapshotPath: destination,
    snapshotKind: 'sqlite_vacuum_into',
    sha256: sha256FileSync(destination),
    sizeBytes: snapshotStat.size,
    sourceSizeBytes: sourceStat.size,
    sourceModifiedAt: sourceStat.mtime.toISOString(),
    sourceSidecars: sidecarPaths.map((path) => basename(path)),
    createdAt: new Date().toISOString(),
  };
}

function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.length > 2_000 ? `${message.slice(0, 2_000)}...` : message;
}
function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}
function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise<T>((resolvePromise, rejectPromise) => {
    const timer = setTimeout(
      () => rejectPromise(new Error(`${label} timeout ${timeoutMs}ms`)),
      timeoutMs,
    );
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolvePromise(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        rejectPromise(error);
      },
    );
  });
}
function jsonSafe(value: unknown): unknown {
  if (Decimal.isDecimal(value)) return value.toFixed();
  if (Array.isArray(value)) return value.map((entry) => jsonSafe(entry));
  if (value instanceof Map)
    return Object.fromEntries([...value.entries()].map(([key, entry]) => [key, jsonSafe(entry)]));
  if (value && typeof value === 'object') {
    const result: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) result[key] = jsonSafe(entry);
    return result;
  }
  return value;
}
function ownSpreadBps(ticker: CanonicalTicker): Decimal {
  const mid = ticker.bid.plus(ticker.ask).div(2);
  return mid.gt(0) ? ticker.ask.minus(ticker.bid).div(mid).mul(TEN_THOUSAND) : new Decimal(1e9);
}
function bboRows(venues: readonly CanonicalTicker[]): BboRow[] {
  const rows: BboRow[] = [];
  for (const buy of venues)
    for (const sell of venues) {
      if (buy.venueId === sell.venueId) continue;
      const grossBps = sell.bid.minus(buy.ask).div(buy.ask).mul(TEN_THOUSAND);
      const feeBps = buy.takerFeeBps.plus(sell.takerFeeBps);
      rows.push({
        buyVenueId: buy.venueId as VenueId,
        sellVenueId: sell.venueId as VenueId,
        grossBps,
        feeBps,
        netBps: grossBps.minus(feeBps),
      });
    }
  return rows.sort((left, right) => right.netBps.comparedTo(left.netBps));
}
function stepsAt5Usd(venues: readonly CanonicalTicker[]): Decimal | null {
  let minimum: Decimal | null = null;
  for (const venue of venues) {
    const step = venue.market.amountStep;
    if (!step || step.lte(0)) return null;
    const mid = venue.bid.plus(venue.ask).div(2);
    if (mid.lte(0)) return null;
    const steps = new Decimal(5).div(mid.mul(step));
    if (minimum === null || steps.lt(minimum)) minimum = steps;
  }
  return minimum;
}
function tickerInputs(result: VenueLoadResult): VenueTickerInput[] {
  const markets = new Map(result.markets.map((market) => [market.exchangeSymbol, market]));
  return result.tickers.flatMap((ticker) => {
    const market = markets.get(ticker.exchangeSymbol);
    return market ? [{ venueId: result.venueId, marketType: 'spot' as const, market, ticker }] : [];
  });
}
async function loadVenue(
  venueId: VenueId,
  proxyUrl: string,
  requestsPerSecond: number,
  timeoutMs: number,
): Promise<VenueLoadResult> {
  const startedAt = Date.now();
  const adapter = createCexAdapter(venueId, createPublicRuntime(requestsPerSecond), {
    readOnly: true,
    marketType: 'spot',
    proxyUrl,
  });
  const [markets, tickers, currencies] = await Promise.all([
    withTimeout(adapter.loadMarkets(), timeoutMs, `${venueId} loadMarkets`),
    adapter.fetchTickers
      ? withTimeout(adapter.fetchTickers(), timeoutMs, `${venueId} fetchTickers`)
      : Promise.resolve([]),
    adapter.fetchCurrencies
      ? withTimeout(adapter.fetchCurrencies(), timeoutMs, `${venueId} fetchCurrencies`)
      : Promise.resolve([]),
  ]);
  return { venueId, adapter, markets, tickers, currencies, elapsedMs: Date.now() - startedAt };
}
async function fetchBookWithRetry(
  adapter: CexAdapter,
  symbol: string,
  depth: number,
  timeoutMs: number,
): Promise<OrderBookSnapshot> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      return await withTimeout(
        adapter.fetchOrderBook(symbol, depth),
        timeoutMs,
        `${adapter.venueId} ${symbol} orderbook`,
      );
    } catch (error) {
      lastError = error;
      if (attempt < 2) await sleep(400);
    }
  }
  throw lastError;
}
function evaluateDepthGroup(
  venues: readonly CanonicalTicker[],
  books: ReadonlyMap<string, DepthBookView>,
  notionals: readonly Decimal[],
): DepthEvaluation {
  const executions: DepthExecution[] = [];
  for (const buy of venues)
    for (const sell of venues) {
      if (buy.venueId === sell.venueId) continue;
      const buyBook = books.get(depthBookKey(buy));
      const sellBook = books.get(depthBookKey(sell));
      if (!buyBook || !sellBook) continue;
      const probes: Array<Record<string, unknown>> = [];
      let maxExecutableNotionalUsd: Decimal | null = null;
      let bestNetBps: Decimal | null = null;
      let bestPnlUsd: Decimal | null = null;
      for (const notional of notionals) {
        const result = simulateDepthTrade({
          base: buy.base,
          quote: buy.quote,
          buyVenueId: buy.venueId,
          sellVenueId: sell.venueId,
          buyMarket: buy.market,
          sellMarket: sell.market,
          buyBook: buyBook.book,
          sellBook: sellBook.book,
          notionalUsd: notional,
          buyFeeBps: buy.takerFeeBps,
          sellFeeBps: sell.takerFeeBps,
        });
        if (result.ok === false) {
          probes.push({
            notionalUsd: notional.toFixed(),
            status: 'rejected',
            reason: result.reason,
          });
          continue;
        }
        probes.push({
          notionalUsd: notional.toFixed(),
          status: 'ok',
          baseAmount: result.trade.baseAmount.toFixed(),
          netBps: result.trade.netBps.toFixed(),
          pnlUsd: result.trade.pnlUsd.toFixed(),
          buyLevelsConsumed: result.trade.buyLevelsConsumed,
          sellLevelsConsumed: result.trade.sellLevelsConsumed,
        });
        maxExecutableNotionalUsd = notional;
        if (bestNetBps === null || result.trade.netBps.gt(bestNetBps)) {
          bestNetBps = result.trade.netBps;
          bestPnlUsd = result.trade.pnlUsd;
        }
      }
      executions.push({
        buyVenueId: buy.venueId as VenueId,
        sellVenueId: sell.venueId as VenueId,
        maxExecutableNotionalUsd,
        bestNetBps,
        bestPnlUsd,
        probes,
      });
    }
  let maxAnyNotionalUsd: Decimal | null = null;
  for (const execution of executions) {
    if (execution.maxExecutableNotionalUsd === null) continue;
    if (maxAnyNotionalUsd === null || execution.maxExecutableNotionalUsd.gt(maxAnyNotionalUsd))
      maxAnyNotionalUsd = execution.maxExecutableNotionalUsd;
  }
  let maxBothNotionalUsd: Decimal | null = null;
  for (const notional of notionals) {
    const both = executions.every((execution) =>
      execution.probes.some(
        (probe) => probe.notionalUsd === notional.toFixed() && probe.status === 'ok',
      ),
    );
    if (both && (maxBothNotionalUsd === null || notional.gt(maxBothNotionalUsd)))
      maxBothNotionalUsd = notional;
  }
  let bestNetBps: Decimal | null = null;
  let bestPnlUsd: Decimal | null = null;
  for (const execution of executions) {
    if (execution.bestNetBps === null) continue;
    if (bestNetBps === null || execution.bestNetBps.gt(bestNetBps)) {
      bestNetBps = execution.bestNetBps;
      bestPnlUsd = execution.bestPnlUsd;
    }
  }
  return { maxBothNotionalUsd, maxAnyNotionalUsd, bestNetBps, bestPnlUsd, executions };
}
function normalizeTrade(trade: Trade): TradePrint | null {
  let timestamp = Number(trade.timestamp);
  if (!Number.isFinite(timestamp) || timestamp <= 0) return null;
  if (timestamp < 1e11) timestamp *= 1_000;
  const price = new Decimal(String(trade.price ?? ''));
  const amount = new Decimal(String(trade.amount ?? ''));
  if (!price.isFinite() || !amount.isFinite() || price.lte(0) || amount.lte(0)) return null;
  return {
    timestamp: Math.trunc(timestamp),
    price,
    amount,
    side: trade.side === 'buy' || trade.side === 'sell' ? trade.side : null,
  };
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
export function computeMinuteGapMetrics(
  gatePrints: readonly TradePrint[],
  bitgetPrints: readonly TradePrint[],
  thresholdBps = 10,
  windowMs = Number.POSITIVE_INFINITY,
): MinuteGapMetrics {
  const latestTimestamp = Math.max(
    0,
    ...gatePrints.map((print) => print.timestamp),
    ...bitgetPrints.map((print) => print.timestamp),
  );
  const cutoff = Number.isFinite(windowMs) ? latestTimestamp - windowMs : Number.NEGATIVE_INFINITY;
  const recentGate = gatePrints.filter((print) => print.timestamp >= cutoff);
  const recentBitget = bitgetPrints.filter((print) => print.timestamp >= cutoff);
  const bucket = (prints: readonly TradePrint[]): Map<number, Decimal[]> => {
    const result = new Map<number, Decimal[]>();
    for (const print of prints) {
      const minute = Math.floor(print.timestamp / 60_000);
      const prices = result.get(minute) ?? [];
      prices.push(print.price);
      result.set(minute, prices);
    }
    return result;
  };
  const gate = bucket(recentGate);
  const bitget = bucket(recentBitget);
  const minutes = [...gate.keys()].filter((minute) => bitget.has(minute)).sort((a, b) => a - b);
  const gaps: number[] = [];
  for (const minute of minutes) {
    const gateMedian = median(gate.get(minute) ?? []);
    const bitgetMedian = median(bitget.get(minute) ?? []);
    if (!gateMedian || !bitgetMedian) continue;
    const mean = gateMedian.plus(bitgetMedian).div(2);
    if (mean.lte(0)) continue;
    const gap = gateMedian.minus(bitgetMedian).div(mean).mul(TEN_THOUSAND).toNumber();
    if (Math.abs(gap) >= thresholdBps) gaps.push(gap);
  }
  let signFlips = 0;
  for (let index = 1; index < gaps.length; index += 1)
    if (Math.sign(gaps[index]!) !== Math.sign(gaps[index - 1]!)) signFlips += 1;
  return {
    commonMinutes: minutes.length,
    deviationMinutes: gaps.length,
    deviationRate: minutes.length > 0 ? gaps.length / minutes.length : 0,
    signFlips,
  };
}
export function analyzeTradeTape(prints: readonly TradePrint[], now: number): TradeTapeMetrics {
  const sorted = [...prints].sort((left, right) => left.timestamp - right.timestamp);
  const buys = sorted.filter((trade) => trade.side === 'buy').length;
  const sells = sorted.filter((trade) => trade.side === 'sell').length;
  const sideKnown = buys + sells;
  const sideBalance = sideKnown > 0 ? (2 * Math.min(buys, sells)) / sideKnown : 0;
  const first = sorted[0];
  const last = sorted[sorted.length - 1];
  const spanMs = first && last ? Math.max(0, last.timestamp - first.timestamp) : 0;
  const tradesPerMinute = sorted.length / (Math.max(spanMs, 60_000) / 60_000);
  const recent5mTrades = sorted.filter((trade) => now - trade.timestamp <= 300_000).length;
  let notional = ZERO;
  let amount = ZERO;
  let minPrice: Decimal | null = null;
  let maxPrice: Decimal | null = null;
  let reversals = 0;
  let previousSide: 'buy' | 'sell' | null = null;
  for (const trade of sorted) {
    notional = notional.plus(trade.price.mul(trade.amount));
    amount = amount.plus(trade.amount);
    minPrice = minPrice === null || trade.price.lt(minPrice) ? trade.price : minPrice;
    maxPrice = maxPrice === null || trade.price.gt(maxPrice) ? trade.price : maxPrice;
    if (trade.side) {
      if (previousSide && trade.side !== previousSide) reversals += 1;
      previousSide = trade.side;
    }
  }
  const vwap = amount.gt(0) ? notional.div(amount) : null;
  const priceRangeBps =
    vwap && vwap.gt(0) && minPrice && maxPrice
      ? maxPrice.minus(minPrice).div(vwap).mul(TEN_THOUSAND)
      : null;
  return {
    trades: sorted.length,
    buyAggressorTrades: buys,
    sellAggressorTrades: sells,
    sideBalance,
    firstTradeAt: first?.timestamp ?? null,
    lastTradeAt: last?.timestamp ?? null,
    spanMs,
    tradesPerMinute,
    recent5mTrades,
    lastTradeAgeMs: last ? Math.max(0, now - last.timestamp) : null,
    vwap,
    priceRangeBps,
    reversalRate: sorted.length > 1 ? reversals / (sorted.length - 1) : 0,
    minuteGap: { commonMinutes: 0, deviationMinutes: 0, deviationRate: 0, signFlips: 0 },
  };
}
function emptyTapeMetrics(): TradeTapeMetrics {
  return {
    trades: 0,
    buyAggressorTrades: 0,
    sellAggressorTrades: 0,
    sideBalance: 0,
    firstTradeAt: null,
    lastTradeAt: null,
    spanMs: 0,
    tradesPerMinute: 0,
    recent5mTrades: 0,
    lastTradeAgeMs: null,
    vwap: null,
    priceRangeBps: null,
    reversalRate: 0,
    minuteGap: { commonMinutes: 0, deviationMinutes: 0, deviationRate: 0, signFlips: 0 },
  };
}
function tradePrints(trades: readonly Trade[]): TradePrint[] {
  return trades.flatMap((trade) => {
    const normalized = normalizeTrade(trade);
    return normalized ? [normalized] : [];
  });
}
function createCcxtExchange(venueId: VenueId, proxyUrl: string): Exchange {
  const exchangeId = venueId === 'gateio' ? 'gate' : 'bitget';
  const Constructor = (
    ccxt as unknown as Record<string, new (config?: Record<string, unknown>) => Exchange>
  )[exchangeId];
  if (!Constructor) throw new Error(`CCXT does not expose ${exchangeId}`);
  return new Constructor({
    enableRateLimit: true,
    timeout: 30_000,
    socksProxy: proxyUrl,
    options: {
      defaultType: 'spot',
      ...(exchangeId === 'gate' ? { fetchMarkets: { types: ['spot'] } } : {}),
    },
  });
}
async function fetchTape(
  exchange: Exchange,
  symbol: string,
  limit: number,
  timeoutMs: number,
): Promise<{ metrics: TradeTapeMetrics; prints: TradePrint[] }> {
  const trades = await withTimeout(
    exchange.fetchTrades(symbol, undefined, limit),
    timeoutMs,
    `${exchange.id} ${symbol} fetchTrades`,
  );
  const prints = tradePrints(trades);
  return { metrics: analyzeTradeTape(prints, Date.now()), prints };
}
function toMinuteVwaps(
  rows: Map<number, { amount: Decimal; notional: Decimal }>,
): Map<number, Decimal> {
  const result = new Map<number, Decimal>();
  for (const [minute, row] of rows)
    if (row.amount.gt(0)) result.set(minute, row.notional.div(row.amount));
  return result;
}
function sessionMinuteGap(
  gate: DbVenueSession | undefined,
  bitget: DbVenueSession | undefined,
  thresholdBps: number,
): MinuteGapMetrics {
  if (!gate || !bitget)
    return { commonMinutes: 0, deviationMinutes: 0, deviationRate: 0, signFlips: 0 };
  const minutes = [...gate.minuteVwaps.keys()]
    .filter((minute) => bitget.minuteVwaps.has(minute))
    .sort((a, b) => a - b);
  const gaps: number[] = [];
  for (const minute of minutes) {
    const gatePrice = gate.minuteVwaps.get(minute);
    const bitgetPrice = bitget.minuteVwaps.get(minute);
    if (!gatePrice || !bitgetPrice) continue;
    const mean = gatePrice.plus(bitgetPrice).div(2);
    if (mean.lte(0)) continue;
    const gap = gatePrice.minus(bitgetPrice).div(mean).mul(TEN_THOUSAND).toNumber();
    if (Math.abs(gap) >= thresholdBps) gaps.push(gap);
  }
  let signFlips = 0;
  for (let index = 1; index < gaps.length; index += 1)
    if (Math.sign(gaps[index]!) !== Math.sign(gaps[index - 1]!)) signFlips += 1;
  return {
    commonMinutes: minutes.length,
    deviationMinutes: gaps.length,
    deviationRate: minutes.length > 0 ? gaps.length / minutes.length : 0,
    signFlips,
  };
}
function buildDbSession(
  dbPath: string,
  base: string,
  venues: Partial<Record<VenueId, DbVenueSession>>,
  thresholdBps: number,
): DbSession | null {
  const rows = [venues.gateio, venues.bitget].filter(
    (row): row is DbVenueSession => row !== undefined,
  );
  if (rows.length === 0) return null;
  const firstAt = Math.min(...rows.map((row) => row.firstAt));
  const lastAt = Math.max(...rows.map((row) => row.lastAt));
  const durationMinutes = Math.max(0, lastAt - firstAt) / 60_000;
  const trades = rows.reduce((sum, row) => sum + row.trades, 0);
  const combinedPerMinute = trades / Math.max(durationMinutes, 1);
  const minVenuePerMinute = Math.min(
    ...rows.map((row) => row.trades / Math.max((row.lastAt - row.firstAt) / 60_000, 1)),
  );
  const sideBalance = rows
    .map((row) => {
      const known = row.buyAggressorTrades + row.sellAggressorTrades;
      return known > 0
        ? (2 * Math.min(row.buyAggressorTrades, row.sellAggressorTrades)) / known
        : 0;
    })
    .reduce((sum, value, _, array) => sum + value / array.length, 0);
  const gate = venues.gateio;
  const bitget = venues.bitget;
  const vwapGapBps =
    gate?.vwap && bitget?.vwap && gate.vwap.plus(bitget.vwap).gt(0)
      ? gate.vwap.minus(bitget.vwap).div(gate.vwap.plus(bitget.vwap).div(2)).mul(TEN_THOUSAND)
      : null;
  return {
    dbPath,
    base,
    venues,
    trades,
    durationMinutes,
    combinedPerMinute,
    minVenuePerMinute,
    sideBalance,
    vwapGapBps,
    minuteGap: sessionMinuteGap(gate, bitget, thresholdBps),
  };
}
function readActivityDatabases(
  dbPaths: readonly string[],
  bases: ReadonlySet<string>,
  thresholdBps: number,
  snapshotDir: string,
  snapshots: SqliteSnapshot[],
): Map<string, DbSession[]> {
  const sessions = new Map<string, DbSession[]>();
  for (const dbPath of dbPaths) {
    if (!existsSync(dbPath)) continue;
    let db: DatabaseSync | undefined;
    try {
      const snapshot = snapshotSqliteDatabase(dbPath, snapshotDir, 'activity');
      snapshots.push(snapshot);
      db = new DatabaseSync(snapshot.snapshotPath, { readOnly: true });
      if (
        !db
          .prepare(
            "SELECT 1 AS found FROM sqlite_master WHERE type='table' AND name='public_trades'",
          )
          .get()
      )
        continue;
      const stats = new Map<
        string,
        Map<
          VenueId,
          { counts: DbVenueSession; minutes: Map<number, { amount: Decimal; notional: Decimal }> }
        >
      >();
      const rows = db
        .prepare(
          `SELECT venue_id, base, local_received_at, price, amount, aggressor_side FROM public_trades WHERE quote='USDT'`,
        )
        .iterate() as IterableIterator<Record<string, unknown>>;
      for (const row of rows) {
        const base = String(row.base ?? '')
          .trim()
          .toUpperCase();
        if (!bases.has(base)) continue;
        const venueId = String(row.venue_id ?? '').toLowerCase();
        if (venueId !== 'gateio' && venueId !== 'bitget') continue;
        const timestamp = Number(row.local_received_at);
        const price = new Decimal(String(row.price ?? ''));
        const amount = new Decimal(String(row.amount ?? ''));
        if (
          !Number.isFinite(timestamp) ||
          !price.isFinite() ||
          !amount.isFinite() ||
          timestamp <= 0 ||
          price.lte(0) ||
          amount.lte(0)
        )
          continue;
        const venueStats =
          stats.get(base) ??
          new Map<
            VenueId,
            { counts: DbVenueSession; minutes: Map<number, { amount: Decimal; notional: Decimal }> }
          >();
        const current = venueStats.get(venueId) ?? {
          counts: {
            venueId,
            trades: 0,
            buyAggressorTrades: 0,
            sellAggressorTrades: 0,
            firstAt: timestamp,
            lastAt: timestamp,
            vwap: null,
            minuteVwaps: new Map<number, Decimal>(),
          },
          minutes: new Map<number, { amount: Decimal; notional: Decimal }>(),
        };
        current.counts.trades += 1;
        current.counts.firstAt = Math.min(current.counts.firstAt, timestamp);
        current.counts.lastAt = Math.max(current.counts.lastAt, timestamp);
        if (row.aggressor_side === 'buy') current.counts.buyAggressorTrades += 1;
        if (row.aggressor_side === 'sell') current.counts.sellAggressorTrades += 1;
        const minute = Math.floor(timestamp / 60_000);
        const minuteCurrent = current.minutes.get(minute) ?? { amount: ZERO, notional: ZERO };
        minuteCurrent.amount = minuteCurrent.amount.plus(amount);
        minuteCurrent.notional = minuteCurrent.notional.plus(price.mul(amount));
        current.minutes.set(minute, minuteCurrent);
        venueStats.set(venueId, current);
        stats.set(base, venueStats);
      }
      for (const [base, venueStats] of stats) {
        const venues: Partial<Record<VenueId, DbVenueSession>> = {};
        for (const [venueId, data] of venueStats) {
          let totalAmount = ZERO;
          let totalNotional = ZERO;
          for (const minute of data.minutes.values()) {
            totalAmount = totalAmount.plus(minute.amount);
            totalNotional = totalNotional.plus(minute.notional);
          }
          venues[venueId] = {
            ...data.counts,
            vwap: totalAmount.gt(0) ? totalNotional.div(totalAmount) : null,
            minuteVwaps: toMinuteVwaps(data.minutes),
          };
        }
        const session = buildDbSession(dbPath, base, venues, thresholdBps);
        if (!session) continue;
        const list = sessions.get(base) ?? [];
        list.push(session);
        sessions.set(base, list);
      }
    } catch {
      // Locked or partially written databases are skipped.
    } finally {
      db?.close();
    }
  }
  for (const list of sessions.values())
    list.sort(
      (left, right) =>
        Number(Boolean(right.venues.gateio && right.venues.bitget)) -
          Number(Boolean(left.venues.gateio && left.venues.bitget)) ||
        right.minVenuePerMinute - left.minVenuePerMinute ||
        right.trades - left.trades,
    );
  return sessions;
}
function historicalActivityFor(sessions: readonly DbSession[]): {
  sessionsObserved: number;
  bestBothSession: DbSession | null;
  bestAnySession: DbSession | null;
} {
  const both = sessions.filter((session) => session.venues.gateio && session.venues.bitget);
  return {
    sessionsObserved: sessions.length,
    bestBothSession: both[0] ?? null,
    bestAnySession: sessions[0] ?? null,
  };
}
function liveActivityScore(evidence: LiveTradeEvidence | null): number {
  if (!evidence) return 0;
  const gate = evidence.venues.gateio.metrics;
  const bitget = evidence.venues.bitget.metrics;
  if (gate.trades === 0 || bitget.trades === 0) return 0;
  const rate = Math.min(gate.tradesPerMinute, bitget.tradesPerMinute);
  const rateScore = clamp01(Math.log10(1 + rate) / Math.log10(31));
  const side = (gate.sideBalance + bitget.sideBalance) / 2;
  const ages = [gate.lastTradeAgeMs, bitget.lastTradeAgeMs].filter(
    (value): value is number => value !== null,
  );
  const maxAge = ages.length > 0 ? Math.max(...ages) : 86_400_000;
  const recency = Math.exp(-maxAge / 300_000);
  const recent = Math.min(gate.recent5mTrades, bitget.recent5mTrades) > 0 ? 1 : 0;
  return clamp01(rateScore * 0.48 + side * 0.23 + recency * 0.19 + recent * 0.1);
}
function historicalActivityScore(activity: { bestBothSession: DbSession | null }): number {
  const session = activity.bestBothSession;
  if (!session) return 0;
  const rateScore = clamp01(Math.log10(1 + session.minVenuePerMinute) / Math.log10(31));
  const durationScore = clamp01(session.durationMinutes / 30);
  return clamp01(rateScore * 0.58 + session.sideBalance * 0.27 + durationScore * 0.15);
}
function rotationScore(
  bboAbsBps: number,
  live: LiveTradeEvidence | null,
  historical: { bestBothSession: DbSession | null },
): number {
  const deviation = clamp01(bboAbsBps / 120);
  const liveGap = live
    ? (live.venues.gateio.metrics.minuteGap.deviationRate +
        live.venues.bitget.metrics.minuteGap.deviationRate) /
      2
    : 0;
  const liveFlips = live
    ? (live.venues.gateio.metrics.minuteGap.signFlips +
        live.venues.bitget.metrics.minuteGap.signFlips) /
      2
    : 0;
  const historyGap = historical.bestBothSession?.minuteGap.deviationRate ?? 0;
  const historyFlips = historical.bestBothSession?.minuteGap.signFlips ?? 0;
  return clamp01(
    deviation * 0.38 +
      Math.max(liveGap, historyGap) * 0.34 +
      clamp01(Math.max(liveFlips, historyFlips) / 4) * 0.18 +
      (Math.max(liveGap, historyGap) > 0 ? 0.1 : 0),
  );
}
function buildReasons(candidate: CandidateResult): string[] {
  const reasons: string[] = ['verified_same_chain_and_contract'];
  if (candidate.execution.maxExecutableBothNotionalUsd === '20')
    reasons.push('two_way_20usd_depth');
  else if (candidate.execution.maxExecutableBothNotionalUsd !== null)
    reasons.push(`two_way_${candidate.execution.maxExecutableBothNotionalUsd}usd_depth`);
  const minNotional = Object.values(candidate.markets)
    .map((market) => Number(market.minNotional ?? Number.NaN))
    .filter(Number.isFinite);
  if (minNotional.some((value) => value <= 3)) reasons.push('low_min_notional');
  const live = candidate.liveTrades;
  if (
    live &&
    live.venues.gateio.status === 'ok' &&
    live.venues.bitget.status === 'ok' &&
    live.venues.gateio.metrics.trades > 0 &&
    live.venues.bitget.metrics.trades > 0
  ) {
    reasons.push('live_public_trades_both_venues');
    if (
      Math.min(live.venues.gateio.metrics.sideBalance, live.venues.bitget.metrics.sideBalance) >=
      0.4
    )
      reasons.push('live_two_sided_aggressors');
  }
  const history = candidate.historicalActivity.bestBothSession;
  if (history) reasons.push('historical_ws_activity_both_venues');
  const bboAbs = Number(candidate.bbo.absBestNetBps);
  if (bboAbs >= 10 && bboAbs <= 800) reasons.push('moderate_cross_venue_bbo_gap');
  const gapRate =
    history?.minuteGap.deviationRate ??
    (live && live.venues.gateio.metrics.minuteGap.commonMinutes > 0
      ? live.venues.gateio.metrics.minuteGap.deviationRate
      : 0);
  if (gapRate >= 0.25) reasons.push('frequent_minute_price_gap');
  if (candidate.priorPool) reasons.push(`already_in_${candidate.priorPool}`);
  return reasons;
}
function toCsv(candidates: readonly CandidateResult[]): string {
  const header = [
    'rank',
    'base',
    'chain',
    'contract',
    'minVolumeUsd',
    'bboNetBps',
    'maxBothUsd',
    'depthNetBps',
    'gateTrades',
    'bitgetTrades',
    'gatePerMin',
    'bitgetPerMin',
    'historicalBestBothPerMin',
    'minuteGapRate',
    'totalScore',
    'priorPool',
    'reasons',
  ];
  const rows = candidates.map((candidate) => [
    candidate.rank,
    candidate.base,
    candidate.identity.chain,
    candidate.identity.contract,
    candidate.volume.minVenueQuoteVolume24hUsd,
    candidate.bbo.bestNetBps,
    candidate.execution.maxExecutableBothNotionalUsd ?? '',
    candidate.execution.bestDepthNetBps ?? '',
    candidate.liveTrades?.venues.gateio.metrics.trades ?? '',
    candidate.liveTrades?.venues.bitget.metrics.trades ?? '',
    candidate.liveTrades?.venues.gateio.metrics.tradesPerMinute.toFixed(3) ?? '',
    candidate.liveTrades?.venues.bitget.metrics.tradesPerMinute.toFixed(3) ?? '',
    candidate.historicalActivity.bestBothSession?.minVenuePerMinute.toFixed(3) ?? '',
    candidate.historicalActivity.bestBothSession?.minuteGap.deviationRate.toFixed(3) ?? '',
    candidate.scores.total.toFixed(6),
    candidate.priorPool ?? '',
    candidate.reasons.join(';'),
  ]);
  return [header, ...rows]
    .map((row) => row.map((value) => `"${String(value).replaceAll('"', '""')}"`).join(','))
    .join('\n');
}
function markdownReport(input: {
  generatedAt: string;
  params: Record<string, unknown>;
  universe: Record<string, unknown>;
  candidates: readonly CandidateResult[];
  recommended: readonly CandidateResult[];
  reserve: readonly CandidateResult[];
  activityDbs: readonly string[];
}): string {
  const lines = [
    '# Strict-K Next Pool',
    '',
    `Generated: ${input.generatedAt}`,
    '',
    'Public REST/WS research only. No order, account, balance, or transfer API is used.',
    '',
    '## Parameters',
    '',
  ];
  for (const [key, value] of Object.entries(input.params))
    lines.push(`- ${key}: ${JSON.stringify(value)}`);
  lines.push('', '## Universe', '');
  for (const [key, value] of Object.entries(input.universe))
    lines.push(`- ${key}: ${JSON.stringify(value)}`);
  lines.push(
    '',
    '## Recommended batch',
    '',
    input.recommended.map((candidate) => candidate.base).join(', ') || '(none)',
    '',
    '## Reserve',
    '',
    input.reserve.map((candidate) => candidate.base).join(', ') || '(none)',
    '',
    '## Ranked candidates',
    '',
    '| # | Base | Chain | Min vol USD | BBO net bps | Both depth USD | Gate/min | Bitget/min | Hist both/min | Gap rate | Score | Reasons |',
    '|---:|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---|',
  );
  for (const candidate of input.candidates) {
    const best = candidate.historicalActivity.bestBothSession;
    lines.push(
      `| ${candidate.rank} | ${candidate.base} | ${candidate.identity.chain} | ${candidate.volume.minVenueQuoteVolume24hUsd} | ${candidate.bbo.bestNetBps} | ${candidate.execution.maxExecutableBothNotionalUsd ?? '-'} | ${candidate.liveTrades?.venues.gateio.metrics.tradesPerMinute.toFixed(2) ?? '-'} | ${candidate.liveTrades?.venues.bitget.metrics.tradesPerMinute.toFixed(2) ?? '-'} | ${best?.minVenuePerMinute.toFixed(2) ?? '-'} | ${best?.minuteGap.deviationRate.toFixed(2) ?? '-'} | ${candidate.scores.total.toFixed(4)} | ${candidate.reasons.join('; ')} |`,
    );
  }
  lines.push('', '## Existing public-trade databases', '');
  for (const db of input.activityDbs) lines.push(`- ${db}`);
  lines.push(
    '',
    '## Caveats',
    '',
    '- Per-minute public-trade price gaps use the configured recent live window and are a rotation proxy, not L2 arbitrage proof.',
    '- Contract identity is verified from public Gate/Bitget currency metadata; transferability and account fee tier remain separate checks.',
    '- Extreme one-way quotes are rejected rather than treated as profit. Collection must still prove two-way fills, depth, and terminal liquidation.',
    '',
  );
  return `${lines.join('\n')}\n`;
}
async function main(): Promise<void> {
  const startedAt = Date.now();
  const quote = arg('--quote', 'USDT').trim().toUpperCase();
  if (quote !== 'USDT') throw new Error('this research script currently supports USDT only');
  const proxyUrl = arg('--proxy', process.env.ARB_SOCKS_PROXY ?? 'socks5://127.0.0.1:10808');
  const outDir = resolve(arg('--out-dir', 'data/backtests/strict-k-next-pool'));
  const captureDir = resolve(arg('--capture-dir', 'data/ticks/strict-k-next-pool'));
  const snapshotDir = resolve(arg('--snapshot-dir', '.audit-tmp/ds-k-next-pool-snapshots'));
  const minVolume = decimalArg('--min-volume', '1000');
  const maxVolume = decimalArg('--max-volume', '50000000');
  const minVenueVolumeUsd = decimalArg('--min-venue-volume-usd', '50000');
  const minVenueTradesPerMinute = decimalArg('--min-venue-trades-per-minute', '1');
  const minTopOfBookNotionalUsd = decimalArg('--min-top-of-book-notional-usd', '50');
  const maxTickerAgeMs = integerArg('--max-ticker-age-ms', 900_000, 1_000);
  const maxOwnSpreadBps = decimalArg('--max-own-spread-bps', '500');
  const maxAbsBboBps = decimalArg('--max-abs-bbo-bps', '800');
  const maxMinNotionalUsd = decimalArg('--max-min-notional-usd', '10');
  const minExecutableNotionalUsd = decimalArg('--min-executable-notional-usd', '5');
  const notionals = decimalListArg('--notionals', '3,5,10,20');
  const depth = integerArg('--depth', 20, 1, 100);
  const maxDepthCandidates = integerArg('--max-depth-candidates', 200, 1, 250);
  const top = integerArg('--top', 32, 16, 64);
  const batchSize = integerArg('--batch-size', 24, 16, 32);
  const tradeCandidateLimit = integerArg('--trade-candidate-limit', 96, 1, 250);
  const tradeLimit = integerArg('--trade-limit', 1000, 1, 1000);
  const requestsPerSecond = integerArg('--rps', 3, 1, 20);
  const timeoutMs = integerArg('--timeout-ms', 30_000, 1_000);
  const minuteGapThresholdBps = integerArg('--minute-gap-threshold-bps', 10, 1, 1_000);
  const liveGapWindowMs = integerArg('--live-gap-window-ms', 86_400_000, 60_000);
  const skipLiveTrades = process.argv.includes('--skip-live-trades');
  const dryRun = process.argv.includes('--dry-run');
  const feeOverrides = feeOverrideArg(arg('--fee-bps', 'gateio=2.97,bitget=2'));
  const excludeBases = new Set(upperListArg('--exclude-bases', DEFAULT_EXCLUDE.join(',')));
  const priorBases = new Set(upperListArg('--prior-bases', PRIOR_BASES.join(',')));
  const activityDbs = listArg('--activity-dbs', DEFAULT_ACTIVITY_DBS.join(','));
  const bases = new Set(excludeBases);
  mkdirSync(outDir, { recursive: true });
  console.log(
    JSON.stringify({ event: 'start', outDir, quote, proxyUrl, excludeBases: [...excludeBases] }),
  );

  const loadResults = await Promise.all(
    VENUES.map((venueId) => loadVenue(venueId, proxyUrl, requestsPerSecond, timeoutMs)),
  );
  for (const result of loadResults)
    console.log(
      JSON.stringify({
        event: 'venue_loaded',
        venueId: result.venueId,
        markets: result.markets.length,
        tickers: result.tickers.length,
        currencies: result.currencies.length,
        elapsedMs: result.elapsedMs,
      }),
    );
  const adapterByVenue = new Map(loadResults.map((result) => [result.venueId, result.adapter]));
  const currenciesByVenue = new Map(
    loadResults.map((result) => [result.venueId, result.currencies]),
  );
  const inputs = loadResults.flatMap(tickerInputs);
  const analysis = buildSpotIdentityAnalysis(inputs, {
    quotes: [quote],
    now: Date.now(),
    maxTickerAgeMs,
    currenciesByVenue,
    feeOverrides,
  });
  for (const group of analysis.verifiedGroups) bases.add(group.base.trim().toUpperCase());

  const preliminary: PreliminaryCandidate[] = [];
  const rejectionCounts = new Map<string, number>();
  const rejectionExamples: Array<{ base: string; reason: string }> = [];
  const reject = (base: string, reason: string): void => {
    rejectionCounts.set(reason, (rejectionCounts.get(reason) ?? 0) + 1);
    if (rejectionExamples.length < 80) rejectionExamples.push({ base, reason });
  };
  for (const group of analysis.verifiedGroups) {
    const base = group.base.trim().toUpperCase();
    if (excludeBases.has(base)) {
      reject(base, 'already_in_active_or_completed_study');
      continue;
    }
    if (!group.contract) {
      reject(base, 'missing_contract_identity');
      continue;
    }
    const venues: CanonicalTicker[] = [];
    let reason: string | undefined;
    for (const venueId of VENUES) {
      const ticker = group.venues.find((row) => row.venueId === venueId);
      if (!ticker) {
        reason = `missing_venue:${venueId}`;
        break;
      }
      if (ticker.base.trim().toUpperCase() !== base) {
        reason = `base_name_mismatch:${venueId}`;
        break;
      }
      if (!ticker.market.amountStep || !ticker.market.priceStep || !ticker.market.minNotional) {
        reason = `missing_precision_or_min_notional:${venueId}`;
        break;
      }
      if (ticker.market.minNotional.gt(maxMinNotionalUsd)) {
        reason = `min_notional_too_high:${venueId}`;
        break;
      }
      venues.push(ticker);
    }
    if (reason) {
      reject(base, reason);
      continue;
    }
    const volumes = venues
      .map((venue) => venue.quoteVolume)
      .filter((value): value is Decimal => value !== undefined && value.isFinite());
    if (volumes.length !== venues.length) {
      reject(base, 'missing_quote_volume');
      continue;
    }
    const minVolumeUsd = volumes.reduce(
      (minimum, value) => (value.lt(minimum) ? value : minimum),
      volumes[0]!,
    );
    const sumVolumeUsd = volumes.reduce((sum, value) => sum.plus(value), ZERO);
    if (minVolumeUsd.lt(minVolume)) {
      reject(base, 'below_min_venue_volume');
      continue;
    }
    if (maxVolume.gt(0) && minVolumeUsd.gt(maxVolume)) {
      reject(base, 'above_max_venue_volume');
      continue;
    }
    const venueVolumeFailure = screenVenueTradability(
      venues.map((venue) => ({
        venueId: venue.venueId,
        quoteVolumeUsd: venue.quoteVolume ?? null,
      })),
      { minVenueVolumeUsd },
    );
    if (venueVolumeFailure) {
      reject(base, venueVolumeFailure.reason);
      continue;
    }
    const avgOwnSpreadBps = venues
      .map(ownSpreadBps)
      .reduce((sum, value) => sum.plus(value), ZERO)
      .div(venues.length);
    if (avgOwnSpreadBps.gt(maxOwnSpreadBps)) {
      reject(base, 'own_spread_too_wide');
      continue;
    }
    const rows = bboRows(venues);
    const bestBbo = rows[0];
    if (!bestBbo) {
      reject(base, 'missing_bbo');
      continue;
    }
    if (bestBbo.netBps.abs().gt(maxAbsBboBps)) {
      reject(base, 'extreme_or_segmented_bbo');
      continue;
    }
    const stepsPer5Usd = stepsAt5Usd(venues);
    if (stepsPer5Usd !== null && stepsPer5Usd.lt(1)) {
      reject(base, 'amount_step_cannot_trade_5_usd');
      continue;
    }
    const longtail = clamp01(
      1 -
        Math.log10(Math.max(1, minVolumeUsd.toNumber())) /
          Math.log10(Math.max(10_000, maxVolume.toNumber())),
    );
    const tightness = clamp01(
      1 - avgOwnSpreadBps.toNumber() / Math.max(1, maxOwnSpreadBps.toNumber()),
    );
    const deviation = clamp01(
      bestBbo.netBps.abs().toNumber() / Math.max(1, maxAbsBboBps.toNumber()),
    );
    preliminary.push({
      group: group as SpotGroup & { contract: NonNullable<SpotGroup['contract']> },
      venues,
      minVolumeUsd,
      sumVolumeUsd,
      avgOwnSpreadBps,
      bestBbo,
      stepsPer5Usd,
      commonAmountStep: commonAmountStep(venues.map((venue) => venue.market.amountStep)),
      preliminaryScore:
        longtail * 0.44 + tightness * 0.26 + deviation * 0.22 + (stepsPer5Usd ? 0.08 : 0),
    });
  }
  preliminary.sort(
    (left, right) =>
      right.preliminaryScore - left.preliminaryScore ||
      right.minVolumeUsd.comparedTo(left.minVolumeUsd) ||
      left.group.base.localeCompare(right.group.base),
  );
  const depthTargets = preliminary.slice(0, maxDepthCandidates);
  console.log(JSON.stringify({ event: 'depth_targets', count: depthTargets.length }));
  const evaluated: PreliminaryCandidate[] = [];
  const depthByBase = new Map<string, DepthEvaluation>();
  const bookCache = new Map<string, Promise<OrderBookSnapshot>>();
  const fetchErrors: Array<{ base: string; venueId: string; error: string }> = [];
  for (const [index, row] of depthTargets.entries()) {
    const books = new Map<string, DepthBookView>();
    await Promise.all(
      row.venues.map(async (venue) => {
        const adapter = adapterByVenue.get(venue.venueId as VenueId);
        if (!adapter) return;
        const key = depthBookKey(venue);
        try {
          let pending = bookCache.get(key);
          if (!pending) {
            pending = fetchBookWithRetry(adapter, venue.exchangeSymbol, depth, timeoutMs);
            bookCache.set(key, pending);
          }
          const rawBook = await pending;
          books.set(key, { rawBook, book: normalizeBookForMarket(rawBook, venue.market) });
        } catch (error) {
          bookCache.delete(key);
          fetchErrors.push({
            base: row.group.base,
            venueId: venue.venueId,
            error: errorMessage(error),
          });
        }
      }),
    );
    if (books.size !== row.venues.length) {
      reject(row.group.base, 'orderbook_fetch_failed');
      continue;
    }
    const topOfBookFailure = screenVenueTradability(
      row.venues.map((venue) => {
        const topOfBook = topOfBookNotionalUsd(books.get(depthBookKey(venue))?.book);
        return {
          venueId: venue.venueId,
          bestBidNotionalUsd: topOfBook.bestBidNotionalUsd,
          bestAskNotionalUsd: topOfBook.bestAskNotionalUsd,
        };
      }),
      { minTopOfBookNotionalUsd },
    );
    if (topOfBookFailure) {
      reject(row.group.base, topOfBookFailure.reason);
      continue;
    }
    const depthResult = evaluateDepthGroup(row.venues, books, notionals);
    if (depthResult.bestNetBps === null) {
      reject(row.group.base, 'no_executable_depth');
      continue;
    }
    if (
      depthResult.maxBothNotionalUsd === null ||
      depthResult.maxBothNotionalUsd.lt(minExecutableNotionalUsd)
    ) {
      reject(row.group.base, 'insufficient_two_way_depth');
      continue;
    }
    evaluated.push(row);
    depthByBase.set(row.group.base, depthResult);
    if ((index + 1) % 20 === 0 || index + 1 === depthTargets.length)
      console.log(
        JSON.stringify({
          event: 'depth_progress',
          completed: index + 1,
          total: depthTargets.length,
        }),
      );
  }
  evaluated.sort((left, right) => right.preliminaryScore - left.preliminaryScore);
  const tradeTargets = evaluated.slice(0, tradeCandidateLimit);
  const liveTrades = new Map<string, LiveTradeEvidence>();
  if (!skipLiveTrades && !dryRun) {
    const exchanges = new Map<VenueId, Exchange>();
    try {
      for (const venueId of VENUES) exchanges.set(venueId, createCcxtExchange(venueId, proxyUrl));
      for (const [index, candidate] of tradeTargets.entries()) {
        const fetchedAt = Date.now();
        const venueEvidence: Partial<Record<VenueId, VenueTradeTape>> = {};
        const candidatePrints: { gateio: TradePrint[]; bitget: TradePrint[] } = {
          gateio: [],
          bitget: [],
        };
        for (const venue of candidate.venues) {
          const venueId = venue.venueId as VenueId;
          const exchange = exchanges.get(venueId);
          if (!exchange) {
            venueEvidence[venueId] = {
              venueId,
              status: 'error',
              error: 'exchange_unavailable',
              metrics: emptyTapeMetrics(),
            };
            continue;
          }
          try {
            if (!exchange.markets || Object.keys(exchange.markets).length === 0)
              await withTimeout(exchange.loadMarkets(), timeoutMs, `${venueId} loadMarkets`);
            const tape = await fetchTape(
              exchange,
              venue.market.exchangeSymbol,
              tradeLimit,
              timeoutMs,
            );
            candidatePrints[venueId] = tape.prints;
            venueEvidence[venueId] = { venueId, status: 'ok', error: null, metrics: tape.metrics };
          } catch (error) {
            venueEvidence[venueId] = {
              venueId,
              status: 'error',
              error: errorMessage(error),
              metrics: emptyTapeMetrics(),
            };
          }
        }
        if (venueEvidence.gateio?.status === 'ok' && venueEvidence.bitget?.status === 'ok') {
          const minuteGap = computeMinuteGapMetrics(
            candidatePrints.gateio,
            candidatePrints.bitget,
            minuteGapThresholdBps,
            liveGapWindowMs,
          );
          venueEvidence.gateio.metrics.minuteGap = minuteGap;
          venueEvidence.bitget.metrics.minuteGap = minuteGap;
        }
        liveTrades.set(candidate.group.base, {
          fetchedAt,
          venues: {
            gateio: venueEvidence.gateio ?? {
              venueId: 'gateio',
              status: 'error',
              error: 'missing_gate_evidence',
              metrics: emptyTapeMetrics(),
            },
            bitget: venueEvidence.bitget ?? {
              venueId: 'bitget',
              status: 'error',
              error: 'missing_bitget_evidence',
              metrics: emptyTapeMetrics(),
            },
          },
        });
        if ((index + 1) % 10 === 0 || index + 1 === tradeTargets.length)
          console.log(
            JSON.stringify({
              event: 'trade_progress',
              completed: index + 1,
              total: tradeTargets.length,
            }),
          );
      }
    } finally {
      for (const exchange of exchanges.values()) {
        try {
          await exchange.close();
        } catch {
          /* best-effort public shutdown */
        }
      }
    }
  }

  const activitySnapshots: SqliteSnapshot[] = [];
  const historySessions = readActivityDatabases(
    activityDbs,
    bases,
    minuteGapThresholdBps,
    snapshotDir,
    activitySnapshots,
  );
  const candidates: CandidateResult[] = [];
  for (const row of evaluated) {
    const base = row.group.base;
    const depthResult = depthByBase.get(base);
    if (!depthResult) continue;
    const live = liveTrades.get(base) ?? null;
    const historical = historicalActivityFor(historySessions.get(base) ?? []);
    const tradeFrequencyFailure = screenVenueTradability(
      row.venues.map((venue) => {
        const venueId = venue.venueId as VenueId;
        const liveEvidence = live?.venues[venueId];
        const historicalVenue = historical.bestBothSession?.venues[venueId];
        return {
          venueId,
          liveTradesPerMinute:
            liveEvidence?.status === 'ok'
              ? measuredTradeRate(liveEvidence.metrics.tradesPerMinute)
              : null,
          historicalTradesPerMinute: historicalVenue
            ? historicalVenue.trades /
              Math.max((historicalVenue.lastAt - historicalVenue.firstAt) / 60_000, 1)
            : null,
        };
      }),
      { minVenueTradesPerMinute },
    );
    if (tradeFrequencyFailure) {
      reject(base, tradeFrequencyFailure.reason);
      continue;
    }
    const activity = Math.max(liveActivityScore(live), historicalActivityScore(historical) * 0.92);
    const bboAbs = row.bestBbo.netBps.abs().toNumber();
    const rotation = rotationScore(bboAbs, live, historical);
    const depthScore = clamp01((depthResult.maxBothNotionalUsd?.toNumber() ?? 0) / 20);
    const tightness = clamp01(
      1 - row.avgOwnSpreadBps.toNumber() / Math.max(1, maxOwnSpreadBps.toNumber()),
    );
    const longtail = clamp01(
      1 -
        Math.log10(Math.max(1, row.minVolumeUsd.toNumber())) /
          Math.log10(Math.max(10_000, maxVolume.toNumber())),
    );
    const total =
      clamp01(
        activity * 0.34 + rotation * 0.23 + depthScore * 0.18 + tightness * 0.1 + longtail * 0.15,
      ) * 100;
    const priorPool =
      Object.entries(STRICT_SETS).find(([, values]) => values.includes(base))?.[0] ?? null;
    const partial: CandidateResult = {
      rank: 0,
      base,
      quote: row.group.quote,
      priorPool: priorBases.has(base) ? priorPool : null,
      identity: {
        status: 'verified',
        chain: row.group.contract.chain,
        contract: row.group.contract.address,
      },
      markets: Object.fromEntries(
        row.venues.map((venue) => [
          venue.venueId,
          {
            exchangeSymbol: venue.exchangeSymbol,
            unifiedSymbol: venue.market.unifiedSymbol,
            bid: venue.bid.toFixed(),
            ask: venue.ask.toFixed(),
            ownSpreadBps: ownSpreadBps(venue).toFixed(),
            quoteVolume24hUsd: venue.quoteVolume?.toFixed() ?? null,
            priceStep: venue.market.priceStep?.toFixed() ?? null,
            amountStep: venue.market.amountStep?.toFixed() ?? null,
            minAmount: venue.market.minAmount?.toFixed() ?? null,
            minNotional: venue.market.minNotional?.toFixed() ?? null,
            takerFeeBps: venue.takerFeeBps.toFixed(),
            feeSource: venue.feeSource,
          },
        ]),
      ),
      volume: {
        minVenueQuoteVolume24hUsd: row.minVolumeUsd.toFixed(),
        sumQuoteVolume24hUsd: row.sumVolumeUsd.toFixed(),
        longtailScore: longtail,
      },
      bbo: {
        bestDirection: `${row.bestBbo.buyVenueId}->${row.bestBbo.sellVenueId}`,
        bestNetBps: row.bestBbo.netBps.toFixed(),
        bestGrossBps: row.bestBbo.grossBps.toFixed(),
        absBestNetBps: row.bestBbo.netBps.abs().toFixed(),
      },
      execution: {
        probeNotionalUsd: notionals.map((value) => value.toFixed()),
        depth,
        commonAmountStep: row.commonAmountStep?.toFixed() ?? null,
        stepsPer5Usd: row.stepsPer5Usd?.toFixed() ?? null,
        maxExecutableBothNotionalUsd: depthResult.maxBothNotionalUsd?.toFixed() ?? null,
        maxExecutableAnyNotionalUsd: depthResult.maxAnyNotionalUsd?.toFixed() ?? null,
        bestDepthNetBps: depthResult.bestNetBps?.toFixed() ?? null,
        bestDepthPnlUsd: depthResult.bestPnlUsd?.toFixed() ?? null,
        directions: depthResult.executions,
      },
      liveTrades: live,
      historicalActivity: historical,
      scores: { activity, rotation, depth: depthScore, tightness, longtail, total },
      reasons: [],
    };
    partial.reasons = buildReasons(partial);
    candidates.push(partial);
  }
  const eligible = candidates.filter(
    (candidate) =>
      candidate.scores.activity >= 0.08 &&
      candidate.execution.maxExecutableBothNotionalUsd !== null,
  );
  eligible.sort(
    (left, right) => right.scores.total - left.scores.total || right.base.localeCompare(left.base),
  );
  const topCandidates = eligible.slice(0, top);
  topCandidates.forEach((candidate, index) => {
    candidate.rank = index + 1;
  });
  const fresh = topCandidates.filter((candidate) => candidate.priorPool === null);
  const prior = topCandidates.filter((candidate) => candidate.priorPool !== null);
  const recommended = [
    ...fresh.slice(0, batchSize),
    ...prior.slice(0, Math.max(0, batchSize - fresh.length)),
  ].slice(0, batchSize);
  const reserve = topCandidates
    .filter((candidate) => !recommended.includes(candidate))
    .slice(0, Math.max(0, top - recommended.length));
  const baseArg = recommended.map((candidate) => candidate.base).join(',');
  const captureMetadataPath = resolve(outDir, 'market-metadata.json');
  const proxyArg = proxyUrl.trim() === '' ? '' : ` --proxy ${proxyUrl.trim()}`;
  const wsDbPath = resolve(captureDir, 'ws-ticks.sqlite');
  const tradesDbPath = resolve(captureDir, 'public-trades.sqlite');
  const report = {
    schemaVersion: 3,
    generatedAt: new Date().toISOString(),
    researchOnly: true,
    doesNotPlaceOrders: true,
    returnClaim: 'NONE',
    mode: 'strict-k-next-pool-public-research',
    params: {
      venues: [...VENUES],
      quote,
      proxyUrl,
      minVolumeUsd: minVolume.toFixed(),
      maxVolumeUsd: maxVolume.toFixed(),
      minVenueVolumeUsd: minVenueVolumeUsd.toFixed(),
      minVenueTradesPerMinute: minVenueTradesPerMinute.toFixed(),
      minTopOfBookNotionalUsd: minTopOfBookNotionalUsd.toFixed(),
      maxTickerAgeMs,
      maxOwnSpreadBps: maxOwnSpreadBps.toFixed(),
      maxAbsBboBps: maxAbsBboBps.toFixed(),
      maxMinNotionalUsd: maxMinNotionalUsd.toFixed(),
      minExecutableNotionalUsd: minExecutableNotionalUsd.toFixed(),
      probeNotionalUsd: notionals.map((value) => value.toFixed()),
      depth,
      maxDepthCandidates,
      top,
      batchSize,
      tradeCandidateLimit,
      tradeLimit,
      minuteGapThresholdBps,
      liveGapWindowMs,
      captureDir,
      snapshotDir,
      feeBps: Object.fromEntries(
        Object.entries(feeOverrides).map(([venue, value]) => [venue, value.toFixed()]),
      ),
      feePolicy:
        'account fee assumption for research only; public metadata remains the source of precision and min notional',
      excludeBases: [...excludeBases].sort(),
      priorBases: [...priorBases].sort(),
      activityDbs,
      activitySnapshots,
    },
    evidencePolicy: {
      publicDataOnly: true,
      placesNoOrders: true,
      minuteGapIsExecutionEvidence: false,
      depthSnapshotIsNotAFill: true,
      activityDatabasesAreSnapshotted: true,
      snapshotMethod: 'sqlite_vacuum_into',
    },
    identityPolicy: {
      requiresExplicitContractAddress: true,
      requiresSameNormalizedChainAndAddress: true,
      unknownIdentity: 'excluded',
      symbolOnlyMatch: 'excluded',
    },
    universe: {
      verifiedContractGroupCount: analysis.verifiedGroups.length,
      unknownIdentityPairCount: analysis.unknownIdentityPairs.length,
      identityConflictCount: analysis.identityConflicts.length,
      identityAmbiguousCount: analysis.identityAmbiguous.length,
      preliminaryCandidateCount: preliminary.length,
      depthEvaluatedCount: evaluated.length,
      tradeEvaluatedCount: liveTrades.size,
      eligibleCount: eligible.length,
      selectedCount: topCandidates.length,
      recommendedCount: recommended.length,
      reserveCount: reserve.length,
      rejectionCounts: Object.fromEntries([...rejectionCounts.entries()].sort()),
      rejectionExamples,
      orderbookFetchErrors: fetchErrors,
    },
    recommended: {
      bases: recommended.map((candidate) => candidate.base),
      candidates: recommended,
      reserveBases: reserve.map((candidate) => candidate.base),
      reserve,
    },
    candidates: topCandidates,
    historicalReference: Object.fromEntries(
      [...historySessions.entries()]
        .filter(([base]) => excludeBases.has(base) || priorBases.has(base))
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([base, sessions]) => [
          base,
          sessions.slice(0, 3).map((session) => ({
            dbPath: session.dbPath,
            trades: session.trades,
            durationMinutes: session.durationMinutes,
            combinedPerMinute: session.combinedPerMinute,
            minVenuePerMinute: session.minVenuePerMinute,
            vwapGapBps: session.vwapGapBps?.toFixed() ?? null,
            minuteGap: session.minuteGap,
          })),
        ]),
    ),
    capturePlan: {
      durationMs: 10_800_000,
      bases: recommended.map((candidate) => candidate.base),
      wsTicks: `npx tsx scripts/capture-ws-ticks.ts --venues gateio,bitget --bases ${baseArg} --duration-ms 10800000 --coalesce-ms 250 --depth 20 --rps 2 --db ${wsDbPath}${proxyArg}`,
      publicTrades: `npx tsx scripts/capture-public-trades.ts --venues gateio,bitget --bases ${baseArg} --duration-ms 10800000 --db ${tradesDbPath}${proxyArg}`,
      marketMetadata: `npx tsx scripts/capture-market-metadata.ts --venues gateio,bitget --symbols ${recommended.map((candidate) => `${candidate.base}/USDT`).join(',')} --taker-fees gateio=2.97 --taker-fees bitget=2 --out ${captureMetadataPath}${proxyArg}`,
      replay: `npx tsx scripts/replay-taker-inventory.ts --db ${wsDbPath} --trades-db ${tradesDbPath} --symbol <BASE>/USDT --snapshot-start <START_AT> --snapshot-end <END_AT> --market-metadata ${captureMetadataPath} --train-fraction 0.5 --trade-notional-usd 5 --min-executable-net-bps 1 --out ${resolve(outDir, '<base>.json')}`,
      note: 'Use one shared --bases list for both venues. Capture into a new directory; do not read the running strict-i/j/k/l databases directly.',
    },
    elapsedMs: Date.now() - startedAt,
  };
  writeFileSync(
    resolve(outDir, 'next-pool.json'),
    `${JSON.stringify(jsonSafe(report), null, 2)}\n`,
    'utf8',
  );
  writeFileSync(resolve(outDir, 'next-pool.csv'), `${toCsv(topCandidates)}\n`, 'utf8');
  writeFileSync(resolve(outDir, 'recommended-bases.txt'), `${baseArg}\n`, 'utf8');
  writeFileSync(
    resolve(outDir, 'capture-commands.txt'),
    [
      report.capturePlan.marketMetadata,
      report.capturePlan.wsTicks,
      report.capturePlan.publicTrades,
      report.capturePlan.replay,
      '',
    ].join('\n'),
    'utf8',
  );
  writeFileSync(
    resolve(outDir, 'report.md'),
    markdownReport({
      generatedAt: report.generatedAt,
      params: report.params as Record<string, unknown>,
      universe: {
        verifiedContractGroupCount: report.universe.verifiedContractGroupCount,
        unknownIdentityPairCount: report.universe.unknownIdentityPairCount,
        identityConflictCount: report.universe.identityConflictCount,
        identityAmbiguousCount: report.universe.identityAmbiguousCount,
        preliminaryCandidateCount: report.universe.preliminaryCandidateCount,
        depthEvaluatedCount: report.universe.depthEvaluatedCount,
        eligibleCount: report.universe.eligibleCount,
        recommendedCount: report.universe.recommendedCount,
      },
      candidates: topCandidates,
      recommended,
      reserve,
      activityDbs,
    }),
    'utf8',
  );
  console.log(
    JSON.stringify({
      event: 'complete',
      outDir,
      selected: topCandidates.length,
      recommended: recommended.map((candidate) => candidate.base),
      reserve: reserve.map((candidate) => candidate.base),
      eligibleCount: eligible.length,
      elapsedMs: Date.now() - startedAt,
    }),
  );
  await Promise.allSettled(loadResults.map(async (result) => result.adapter.close?.()));
}

const invokedPath = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : '';
if (import.meta.url === invokedPath) {
  main().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
}
