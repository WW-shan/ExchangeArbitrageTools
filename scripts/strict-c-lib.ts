import ccxt, {
  type ConstructorArgs,
  type Exchange,
  type MarketInterface,
  type OHLCV,
  type Ticker,
} from 'ccxt';

export const DAY_MS = 86_400_000;
export const HOUR_MS = 3_600_000;
export const STRICT_C_SCHEMA_VERSION = 1 as const;

export type VenueId = 'gateio' | 'bitget';
export type MarketType = 'spot' | 'swap';

export interface VenueDefinition {
  venue: VenueId;
  ccxtId: 'gate' | 'bitget';
  label: string;
}

export const VENUE_DEFINITIONS: Record<VenueId, VenueDefinition> = {
  gateio: { venue: 'gateio', ccxtId: 'gate', label: 'Gate' },
  bitget: { venue: 'bitget', ccxtId: 'bitget', label: 'Bitget' },
};

export interface MarketSpec {
  venue: VenueId;
  base: string;
  spotSymbol: string;
  perpSymbol: string;
  spotMarketId: string;
  perpMarketId: string;
  spotTakerBps: number;
  spotMakerBps: number;
  perpTakerBps: number;
  perpMakerBps: number;
  spotMinCostUsd: number | null;
  spotMinAmount: number | null;
  spotAmountStep: number | null;
  perpMinCostUsd: number | null;
  perpMinAmount: number | null;
  perpAmountStep: number | null;
  perpAmountUnit: 'contract' | 'base';
  perpContractSize: number;
  perpMaxLeverage: number;
  perpFundingIntervalHours: number | null;
  spotQuoteVolume24hUsd: number | null;
  collectedAt: string;
}

export interface FundingPoint {
  timestamp: number;
  rate: number;
  source: 'gate-funding-rate-history' | 'bitget-history-fund-rate';
}

export interface Candle {
  timestamp: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface DatasetCoverage {
  fundingStart: number | null;
  fundingEnd: number | null;
  spotStart: number | null;
  spotEnd: number | null;
  markStart: number | null;
  markEnd: number | null;
  fundingRows: number;
  spotCandles: number;
  markCandles: number;
  fundingIntervalHours: number | null;
  expectedFundingRows: number | null;
  fundingCoverageRatio: number | null;
  spotCoverageRatio: number | null;
  markCoverageRatio: number | null;
}

export interface StrictCDataset {
  schemaVersion: typeof STRICT_C_SCHEMA_VERSION;
  venue: VenueId;
  base: string;
  spec: MarketSpec;
  funding: FundingPoint[];
  spotCandles: Candle[];
  markCandles: Candle[];
  coverage: DatasetCoverage;
  warnings: string[];
  collectedAt: string;
}

export interface UniverseCandidate {
  venue: VenueId;
  base: string;
  spotMarket: MarketInterface;
  perpMarket: MarketInterface;
  spotQuoteVolume24hUsd: number;
}

export interface CollectionSummaryEntry {
  venue: VenueId;
  base: string;
  status: 'ok' | 'partial' | 'error' | 'resumed';
  fundingRows: number;
  spotCandles: number;
  markCandles: number;
  coverageDays: number | null;
  fundingIntervalHours: number | null;
  fundingCoverageRatio: number | null;
  error: string | null;
}

export interface CollectionSummary {
  mode: 'READ_ONLY_STRICT_C_FUNDING_HISTORY_COLLECTION';
  generatedAt: string;
  proxy: string | null;
  days: number;
  venues: VenueId[];
  universe: Array<{
    venue: VenueId;
    base: string;
    spotSymbol: string;
    perpSymbol: string;
    spotQuoteVolume24hUsd: number;
  }>;
  entries: CollectionSummaryEntry[];
  dataNotes: string[];
}

export function createExchange(
  venue: VenueId,
  marketType: MarketType,
  proxyUrl: string,
  timeoutMs = 30_000,
): Exchange {
  const definition = VENUE_DEFINITIONS[venue];
  const Constructor = (
    ccxt as unknown as Record<string, new (config?: ConstructorArgs) => Exchange>
  )[definition.ccxtId];
  if (!Constructor) throw new Error(`unknown CCXT exchange: ${definition.ccxtId}`);
  const config: ConstructorArgs = {
    enableRateLimit: true,
    timeout: timeoutMs,
    options: {
      defaultType: marketType,
      adjustForTimeDifference: definition.ccxtId !== 'bitget',
      ...(definition.ccxtId === 'gate'
        ? { fetchMarkets: { types: [marketType === 'spot' ? 'spot' : 'swap'] } }
        : {}),
    },
    ...(proxyUrl.trim() !== '' ? { socksProxy: proxyUrl } : {}),
  };
  return new Constructor(config);
}

export function numberValue(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

export function positiveNumber(value: unknown): number | undefined {
  const parsed = numberValue(value);
  return parsed !== undefined && parsed > 0 ? parsed : undefined;
}

export function precisionStep(precision: unknown): number | undefined {
  if (typeof precision === 'number' && Number.isFinite(precision) && precision >= 0) {
    return 10 ** -Math.floor(precision);
  }
  if (typeof precision === 'string' && precision.trim() !== '') {
    const parsed = numberValue(precision);
    return parsed !== undefined && parsed > 0 ? parsed : undefined;
  }
  return undefined;
}

function infoRecord(market: MarketInterface): Record<string, unknown> {
  return (market.info ?? {}) as Record<string, unknown>;
}

function rateFromMarket(market: MarketInterface, keys: readonly string[]): number | undefined {
  const info = infoRecord(market);
  for (const key of keys) {
    const value = numberValue(info[key]);
    if (value !== undefined && value >= 0) return value;
  }
  const marketRate = numberValue((market as unknown as Record<string, unknown>)['taker']);
  if (marketRate !== undefined && marketRate >= 0) return marketRate;
  return undefined;
}

function makerFromMarket(market: MarketInterface): number | undefined {
  const info = infoRecord(market);
  for (const key of ['makerFeeRate', 'maker_fee_rate']) {
    const value = numberValue(info[key]);
    if (value !== undefined) return value;
  }
  const marketRate = numberValue((market as unknown as Record<string, unknown>)['maker']);
  if (marketRate !== undefined) return marketRate;
  return undefined;
}

function limitValue(
  market: MarketInterface,
  section: 'amount' | 'cost' | 'leverage',
  field: 'min' | 'max',
): number | undefined {
  return numberValue(market.limits?.[section]?.[field]);
}

export function buildMarketSpec(
  venue: VenueId,
  spotMarket: MarketInterface,
  perpMarket: MarketInterface,
  spotQuoteVolume24hUsd: number,
): MarketSpec {
  const spotInfo = infoRecord(spotMarket);
  const perpInfo = infoRecord(perpMarket);
  const spotTakerRate = rateFromMarket(spotMarket, ['takerFeeRate', 'taker_fee_rate']);
  const perpTakerRate = rateFromMarket(perpMarket, ['takerFeeRate', 'taker_fee_rate', 'taker']);
  const spotMakerRate = makerFromMarket(spotMarket);
  const perpMakerRate = makerFromMarket(perpMarket);
  const spotMinCost =
    limitValue(spotMarket, 'cost', 'min') ??
    positiveNumber(spotInfo['min_quote_amount']) ??
    positiveNumber(spotInfo['minTradeUSDT']);
  const spotMinAmount =
    limitValue(spotMarket, 'amount', 'min') ??
    positiveNumber(spotInfo['min_base_amount']) ??
    positiveNumber(spotInfo['minTradeAmount']);
  const perpMinCost =
    limitValue(perpMarket, 'cost', 'min') ?? positiveNumber(perpInfo['minTradeUSDT']);
  const perpMinAmount =
    limitValue(perpMarket, 'amount', 'min') ??
    positiveNumber(perpInfo['minTradeNum']) ??
    positiveNumber(perpInfo['order_size_min']);
  const perpAmountUnit: 'contract' | 'base' = venue === 'gateio' ? 'contract' : 'base';
  const perpAmountStep =
    venue === 'gateio'
      ? 1
      : (positiveNumber(perpInfo['sizeMultiplier']) ??
        precisionStep(perpMarket.precision?.amount) ??
        null);
  const contractSize = positiveNumber(perpMarket.contractSize) ?? 1;
  const maxLeverage =
    limitValue(perpMarket, 'leverage', 'max') ??
    positiveNumber(perpInfo['leverage_max']) ??
    positiveNumber(perpInfo['maxLever']) ??
    1;
  const fundingIntervalSeconds = positiveNumber(perpInfo['funding_interval']);
  const fundingIntervalHours =
    venue === 'gateio'
      ? fundingIntervalSeconds !== undefined
        ? fundingIntervalSeconds / 3600
        : null
      : positiveNumber(perpInfo['fundInterval']);

  return {
    venue,
    base: String(spotMarket.base ?? '').toUpperCase(),
    spotSymbol: String(spotMarket.symbol),
    perpSymbol: String(perpMarket.symbol),
    spotMarketId: String(spotMarket.id),
    perpMarketId: String(perpMarket.id),
    spotTakerBps: (spotTakerRate ?? 0.002) * 10_000,
    spotMakerBps: (spotMakerRate ?? spotTakerRate ?? 0.002) * 10_000,
    perpTakerBps: (perpTakerRate ?? 0.0006) * 10_000,
    perpMakerBps: (perpMakerRate ?? perpTakerRate ?? 0.0006) * 10_000,
    spotMinCostUsd: spotMinCost ?? null,
    spotMinAmount: spotMinAmount ?? null,
    spotAmountStep: precisionStep(spotMarket.precision?.amount) ?? null,
    perpMinCostUsd: perpMinCost ?? null,
    perpMinAmount: perpMinAmount ?? null,
    perpAmountStep,
    perpAmountUnit,
    perpContractSize: contractSize,
    perpMaxLeverage: maxLeverage,
    perpFundingIntervalHours: fundingIntervalHours ?? null,
    spotQuoteVolume24hUsd,
    collectedAt: new Date().toISOString(),
  };
}

function quoteVolume(ticker: Ticker | undefined): number {
  const direct = numberValue(ticker?.quoteVolume);
  if (direct !== undefined && direct > 0) return direct;
  const baseVolume = numberValue(ticker?.baseVolume);
  const last = numberValue(ticker?.last);
  if (baseVolume !== undefined && last !== undefined && baseVolume > 0 && last > 0) {
    return baseVolume * last;
  }
  return 0;
}

const STABLE_BASES = new Set([
  'USDT',
  'USDC',
  'USDE',
  'USD1',
  'DAI',
  'TUSD',
  'FDUSD',
  'BUSD',
  'USDD',
  'PYUSD',
  'EURT',
]);

export function selectUniverse(input: {
  venue: VenueId;
  spotMarkets: Record<string, MarketInterface>;
  swapMarkets: Record<string, MarketInterface>;
  spotTickers: Record<string, Ticker>;
  maxBases: number;
  minSpotVolumeUsd: number;
  bases?: readonly string[];
}): UniverseCandidate[] {
  const perpByBase = new Map<string, MarketInterface>();
  for (const market of Object.values(input.swapMarkets)) {
    if (!market) continue;
    if (market.swap !== true || market.linear !== true || market.active === false) continue;
    if (String(market.quote ?? '').toUpperCase() !== 'USDT') continue;
    const base = String(market.base ?? '').toUpperCase();
    if (base === '' || STABLE_BASES.has(base)) continue;
    const existing = perpByBase.get(base);
    if (
      !existing ||
      Number(market.limits?.leverage?.max ?? 0) > Number(existing.limits?.leverage?.max ?? 0)
    ) {
      perpByBase.set(base, market);
    }
  }

  const spotByBase = new Map<string, { market: MarketInterface; volume: number }>();
  for (const market of Object.values(input.spotMarkets)) {
    if (!market) continue;
    if (market.spot !== true || market.active === false) continue;
    if (String(market.quote ?? '').toUpperCase() !== 'USDT') continue;
    const base = String(market.base ?? '').toUpperCase();
    if (base === '' || STABLE_BASES.has(base)) continue;
    if (!perpByBase.has(base)) continue;
    const volume = quoteVolume(input.spotTickers[market.symbol]);
    if (volume < input.minSpotVolumeUsd) continue;
    const existing = spotByBase.get(base);
    if (!existing || volume > existing.volume) spotByBase.set(base, { market, volume });
  }

  if (input.bases && input.bases.length > 0) {
    const selected: UniverseCandidate[] = [];
    for (const rawBase of input.bases) {
      const base = rawBase.trim().toUpperCase();
      if (base === '') continue;
      const spot = spotByBase.get(base);
      const perp = perpByBase.get(base);
      if (!spot || !perp) continue;
      selected.push({
        venue: input.venue,
        base,
        spotMarket: spot.market,
        perpMarket: perp,
        spotQuoteVolume24hUsd: spot.volume,
      });
    }
    return selected;
  }

  return [...spotByBase.entries()]
    .sort((left, right) => right[1].volume - left[1].volume || left[0].localeCompare(right[0]))
    .slice(0, input.maxBases)
    .map(([base, spot]) => {
      const perp = perpByBase.get(base);
      if (!perp) throw new Error(`missing perp market for ${base}`);
      return {
        venue: input.venue,
        base,
        spotMarket: spot.market,
        perpMarket: perp,
        spotQuoteVolume24hUsd: spot.volume,
      };
    });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function candleFromRow(row: OHLCV): Candle | undefined {
  const timestamp = numberValue(row[0]);
  const open = positiveNumber(row[1]);
  const high = positiveNumber(row[2]);
  const low = positiveNumber(row[3]);
  const close = positiveNumber(row[4]);
  const volume = numberValue(row[5]) ?? 0;
  if (timestamp === undefined || open === undefined || close === undefined) return undefined;
  if (high === undefined || low === undefined) return undefined;
  return { timestamp, open, high, low, close, volume };
}

async function collectGateFunding(
  exchange: Exchange,
  symbol: string,
  start: number,
  end: number,
): Promise<FundingPoint[]> {
  const rows = new Map<number, number>();
  let cursor = Math.max(start, end - 180 * DAY_MS);
  for (let page = 0; page < 60 && cursor < end; page += 1) {
    const until = Math.min(cursor + 30 * DAY_MS, end);
    const batch = await exchange.fetchFundingRateHistory(symbol, cursor, 1000, { until });
    if (batch.length === 0) break;
    let maxTimestamp = cursor;
    for (const item of batch) {
      const timestamp = numberValue(item.timestamp);
      const rate = numberValue(item.fundingRate);
      if (timestamp !== undefined && rate !== undefined && Number.isFinite(rate)) {
        rows.set(timestamp, rate);
        if (timestamp > maxTimestamp) maxTimestamp = timestamp;
      }
    }
    if (maxTimestamp <= cursor) break;
    cursor = maxTimestamp + 1;
    await sleep(80);
  }
  return [...rows.entries()]
    .sort((left, right) => left[0] - right[0])
    .map(([timestamp, rate]) => ({
      timestamp,
      rate,
      source: 'gate-funding-rate-history' as const,
    }));
}

interface BitgetFundingEntry {
  fundingTime?: string | number;
  fundingRate?: string | number;
}

async function collectBitgetFunding(
  exchange: Exchange,
  marketId: string,
  start: number,
  end: number,
): Promise<FundingPoint[]> {
  const rows = new Map<number, number>();
  for (let page = 1; page <= 30; page += 1) {
    const response = (await exchange.publicMixGetV2MixMarketHistoryFundRate({
      symbol: marketId,
      productType: 'USDT-FUTURES',
      startTime: start,
      endTime: end,
      pageSize: 100,
      pageNo: page,
    })) as unknown as { data?: BitgetFundingEntry[] };
    const batch = Array.isArray(response.data) ? response.data : [];
    if (batch.length === 0) break;
    for (const item of batch) {
      const timestamp = numberValue(item.fundingTime);
      const rate = numberValue(item.fundingRate);
      if (timestamp !== undefined && rate !== undefined && Number.isFinite(rate)) {
        rows.set(timestamp, rate);
      }
    }
    if (batch.length < 100) break;
    await sleep(80);
  }
  return [...rows.entries()]
    .sort((left, right) => left[0] - right[0])
    .map(([timestamp, rate]) => ({
      timestamp,
      rate,
      source: 'bitget-history-fund-rate' as const,
    }));
}

export async function collectFundingHistory(
  venue: VenueId,
  exchange: Exchange,
  market: MarketInterface,
  start: number,
  end: number,
): Promise<FundingPoint[]> {
  return venue === 'gateio'
    ? collectGateFunding(exchange, String(market.symbol), start, end)
    : collectBitgetFunding(exchange, String(market.id), start, end);
}

function timeframeMs(timeframe: string): number {
  const match = /^(\d+)([mhd])$/i.exec(timeframe.trim());
  if (!match) throw new Error(`unsupported timeframe: ${timeframe}`);
  const value = Number(match[1]);
  const unit = (match[2] ?? '').toLowerCase();
  if (unit === 'm') return value * 60_000;
  if (unit === 'h') return value * HOUR_MS;
  return value * DAY_MS;
}

async function fetchOhlcvPage(
  exchange: Exchange,
  symbol: string,
  timeframe: string,
  since: number,
  limit: number,
  until: number,
  markPrice: boolean,
): Promise<OHLCV[]> {
  const params = { until };
  return markPrice
    ? exchange.fetchMarkOHLCV(symbol, timeframe, since, limit, params)
    : exchange.fetchOHLCV(symbol, timeframe, since, limit, params);
}

export async function collectCandles(input: {
  exchange: Exchange;
  symbol: string;
  timeframe: string;
  start: number;
  end: number;
  pageLimit: number;
  markPrice: boolean;
}): Promise<Candle[]> {
  const duration = timeframeMs(input.timeframe);
  const rows = new Map<number, Candle>();
  let cursorEnd = input.end;
  let previousFirst = Number.POSITIVE_INFINITY;
  for (let page = 0; page < 80 && cursorEnd > input.start; page += 1) {
    const pageStart = Math.max(input.start, cursorEnd - input.pageLimit * duration);
    const batch = await fetchOhlcvPage(
      input.exchange,
      input.symbol,
      input.timeframe,
      pageStart,
      input.pageLimit,
      cursorEnd,
      input.markPrice,
    );
    if (batch.length === 0) break;
    for (const row of batch) {
      const candle = candleFromRow(row);
      if (candle) rows.set(candle.timestamp, candle);
    }
    const firstTimestamp = numberValue(batch[0]?.[0]);
    if (firstTimestamp === undefined) break;
    if (firstTimestamp >= cursorEnd || firstTimestamp >= previousFirst) break;
    previousFirst = firstTimestamp;
    cursorEnd = firstTimestamp - 1;
    await sleep(80);
  }
  return [...rows.values()].sort((left, right) => left.timestamp - right.timestamp);
}

export function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? (sorted[middle] ?? null)
    : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
}

export function inferFundingIntervalHours(funding: readonly FundingPoint[]): number | null {
  if (funding.length < 2) return null;
  const diffs: number[] = [];
  for (let index = 1; index < funding.length; index += 1) {
    const previous = funding[index - 1];
    const current = funding[index];
    if (!previous || !current) continue;
    const diff = (current.timestamp - previous.timestamp) / HOUR_MS;
    if (diff > 0 && diff <= 24 * 7) diffs.push(diff);
  }
  const value = median(diffs);
  return value !== null && value >= 1 ? value : null;
}

export function buildCoverage(
  funding: readonly FundingPoint[],
  spotCandles: readonly Candle[],
  markCandles: readonly Candle[],
  start: number,
  end: number,
): DatasetCoverage {
  const intervalHours = inferFundingIntervalHours(funding);
  const fundingStart = funding[0]?.timestamp ?? null;
  const fundingEnd = funding[funding.length - 1]?.timestamp ?? null;
  const spotStart = spotCandles[0]?.timestamp ?? null;
  const spotEnd = spotCandles[spotCandles.length - 1]?.timestamp ?? null;
  const markStart = markCandles[0]?.timestamp ?? null;
  const markEnd = markCandles[markCandles.length - 1]?.timestamp ?? null;
  const expectedFundingRows =
    intervalHours !== null && intervalHours > 0
      ? Math.floor((end - start) / (intervalHours * HOUR_MS)) + 1
      : null;
  const expectedHourlyRows = Math.floor((end - start) / HOUR_MS) + 1;
  return {
    fundingStart,
    fundingEnd,
    spotStart,
    spotEnd,
    markStart,
    markEnd,
    fundingRows: funding.length,
    spotCandles: spotCandles.length,
    markCandles: markCandles.length,
    fundingIntervalHours: intervalHours,
    expectedFundingRows,
    fundingCoverageRatio:
      expectedFundingRows !== null && expectedFundingRows > 0
        ? Math.min(1, funding.length / expectedFundingRows)
        : null,
    spotCoverageRatio:
      expectedHourlyRows > 0 ? Math.min(1, spotCandles.length / expectedHourlyRows) : null,
    markCoverageRatio:
      expectedHourlyRows > 0 ? Math.min(1, markCandles.length / expectedHourlyRows) : null,
  };
}

export function iso(timestamp: number | null | undefined): string | null {
  return timestamp !== null && timestamp !== undefined && Number.isFinite(timestamp)
    ? new Date(timestamp).toISOString()
    : null;
}

export function errorText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/\s+/g, ' ').slice(0, 500);
}

export function parseVenues(value: string): VenueId[] {
  const venues = value
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter((item): item is VenueId => item === 'gateio' || item === 'bitget');
  return [...new Set(venues)];
}

export function redactProxy(value: string): string | null {
  if (value.trim() === '') return null;
  try {
    const parsed = new URL(value);
    parsed.username = '';
    parsed.password = '';
    return parsed.toString();
  } catch {
    return '<configured>';
  }
}
