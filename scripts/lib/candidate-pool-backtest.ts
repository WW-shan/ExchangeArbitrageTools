import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { Decimal, TEN_THOUSAND, ZERO, ceilToStep, floorToStep, isAligned } from '@arb/core';
import type { CandidateObservation } from './candidate-pool.js';
import { walkSellBids, type BookLevel } from './tick-backtest.js';

const ONE = new Decimal(1);
const DEFAULT_FUTURE_SKEW_MS = 1_000;

type JsonRecord = Record<string, unknown>;

export interface CandidateBookSnapshot {
  venueId: string;
  exchangeSymbol: string;
  fetchedAt: number;
  receivedAt: number;
  exchangeTimestamp: number | null;
  bids: BookLevel[];
  asks: BookLevel[];
}

export interface CandidateTransferEvidence {
  symbol: string | null;
  verdict: string;
  reasons: string[];
  routes: JsonRecord[];
}

export interface CandidateRecord {
  rowId: number;
  runId: string;
  cycle: number;
  candidateKey: string;
  identityKey: string;
  base: string;
  quote: string;
  buyVenueId: string;
  sellVenueId: string;
  buySymbol: string;
  sellSymbol: string;
  observedAt: number;
  createdAt: number;
  buyFeeBps: Decimal;
  sellFeeBps: Decimal;
  books: Record<string, CandidateBookSnapshot>;
  identity: { chain: string; address: string } | null;
  transfer: CandidateTransferEvidence | null;
  mode: string | null;
  stale: boolean;
  sourceNetBps: Decimal | null;
  sourceGrossBps: Decimal | null;
}

export interface CandidateDatabaseEvidence {
  path: string;
  sha256: string;
  bytes: number;
  tables: string[];
  rowsRead: number;
  validRows: number;
  errorRows: number;
  parseErrors: number;
  runIds: string[];
  firstObservedAt: number | null;
  lastObservedAt: number | null;
}

export interface CandidateDatabaseLoad {
  records: CandidateRecord[];
  evidence: CandidateDatabaseEvidence;
}

export interface CandidateEvent {
  eventKey: string;
  candidateKey: string;
  identityKey: string;
  base: string;
  quote: string;
  venues: [string, string];
  buyVenueId: string;
  sellVenueId: string;
  buySymbol: string;
  sellSymbol: string;
  observedAt: number;
  records: CandidateRecord[];
  books: Record<string, CandidateBookSnapshot>;
}

export interface DedupeResult {
  events: CandidateEvent[];
  rawRows: number;
  duplicateRows: number;
  duplicateGroups: number;
}

export interface CandidateMarket {
  venueId: string;
  unifiedSymbol: string;
  exchangeSymbol: string;
  active: boolean;
  priceStep: Decimal;
  amountStep: Decimal;
  minAmount: Decimal;
  minNotional: Decimal;
  feeTakerBps?: Decimal;
}

export interface PositionBalance {
  amount: Decimal;
  costBasisUsd: Decimal;
}

export interface VenueBalance {
  usdt: Decimal;
  positions: Record<string, PositionBalance>;
}

export interface PortfolioState {
  venues: Record<string, VenueBalance>;
}

export interface SeedTrade {
  candidateKey: string;
  identityKey: string;
  base: string;
  venueId: string;
  at: number;
  quoteSpent: Decimal;
  grossBase: Decimal;
  feeBase: Decimal;
  netBase: Decimal;
  bookAt: number;
}

export interface SeedFailure {
  candidateKey: string;
  identityKey: string;
  base: string;
  venueId: string;
  at: number;
  reason: string;
}

export interface InitialAccountResult {
  state: PortfolioState;
  initialCapitalUsd: Decimal;
  initialInventoryPct: Decimal;
  identityCount: number;
  venueCashUsd: Record<string, Decimal>;
  seedBudgetPerIdentityUsd: Decimal;
  seedTrades: SeedTrade[];
  seedFailures: SeedFailure[];
  initialAt: number;
}

export interface CandidatePoolBacktestConfig {
  executionLatencyMs: number;
  maxBookAgeMs: number;
  maxGapMs: number;
  maxExchangeTimestampGapMs: number;
  markMaxAgeMs: number;
  minNetBps: Decimal;
  maxBatchFraction: Decimal;
  maxNotionalUsd?: Decimal;
  eventWindowMs: number;
  episodeGapMs: number;
  minIndependentEpisodes: number;
  failLeg?: 'buy' | 'sell';
}

export interface DirectionPlan {
  buyVenueId: string;
  sellVenueId: string;
  buyBookAt: number;
  sellBookAt: number;
  buyBookAgeMs: number;
  sellBookAgeMs: number;
  gapMs: number;
  quoteSpent: Decimal;
  buyGrossBase: Decimal;
  buyFeeBase: Decimal;
  buyNetBase: Decimal;
  soldBase: Decimal;
  residualBase: Decimal;
  sellGrossQuote: Decimal;
  sellFeeQuote: Decimal;
  sellNetQuote: Decimal;
  costBasisSoldUsd: Decimal;
  realizedPnlUsd: Decimal;
  netBps: Decimal;
}

export type BacktestBatchStatus = 'filled' | 'buy_leg_failed' | 'sell_leg_failed';

export interface CandidatePoolBatch extends DirectionPlan {
  batchId: number;
  candidateKey: string;
  identityKey: string;
  base: string;
  status: BacktestBatchStatus;
  signalAt: number;
  executedAt: number;
  buyBookVenueId: string;
  sellBookVenueId: string;
  residualExposureUsd: Decimal;
  oneLegRisk: boolean;
}
export interface CandidatePoolRejection {
  eventKey: string;
  candidateKey: string;
  identityKey: string;
  base: string;
  direction: string;
  at: number;
  reason: string;
  detail: string | null;
}

export interface MarkedPosition {
  amount: Decimal;
  costBasisUsd: Decimal;
  markUsd: Decimal;
  unpricedBase: Decimal;
  shortfallBase: Decimal;
}

export interface MarkedVenue {
  cashUsd: Decimal;
  inventoryMarkUsd: Decimal;
  costBasisUsd: Decimal;
  positions: Record<string, MarkedPosition>;
}

export interface AccountMark {
  at: number;
  cashUsd: Decimal;
  inventoryMarkUsd: Decimal;
  costBasisUsd: Decimal;
  equityUsd: Decimal;
  venues: Record<string, MarkedVenue>;
  unpricedPositions: string[];
  depthShortfallPositions: string[];
}

export interface BacktestEquityPoint extends AccountMark {
  initialCapitalUsd: Decimal;
  kind: 'initial' | 'batch' | 'final';
  realizedPnlUsd: Decimal;
  unrealizedPnlUsd: Decimal;
  drawdownUsd: Decimal;
  batchId: number | null;
}

export interface IndependentEpisodeSummary {
  episodeCount: number;
  candidatesWithEpisodes: number;
  maxPeakNetBps: Decimal | null;
  medianPeakNetBps: Decimal | null;
  episodes: Array<{
    identityKey: string;
    candidateKey: string;
    direction: string;
    startAt: number;
    endAt: number;
    observations: number;
    peakNetBps: Decimal;
  }>;
}

export interface CandidatePoolBacktestResult {
  name: string;
  initialEquityUsd: Decimal;
  eventsEvaluated: number;
  directionSamples: number;
  batches: CandidatePoolBatch[];
  rejections: CandidatePoolRejection[];
  rejectionReasons: Record<string, number>;
  equityCurve: BacktestEquityPoint[];
  finalMark: AccountMark;
  finalEquityUsd: Decimal;
  netPnlUsd: Decimal;
  realizedPnlUsd: Decimal;
  unrealizedPnlUsd: Decimal;
  maxDrawdownUsd: Decimal;
  oneLegRiskCount: number;
  independentEpisodes: IndependentEpisodeSummary;
}

export interface HoldBaselinePoint extends AccountMark {
  initialCapitalUsd: Decimal;
  totalPnlUsd: Decimal;
  drawdownUsd: Decimal;
}

export interface HoldBaselineResult {
  name: string;
  initialCapitalUsd: Decimal;
  points: HoldBaselinePoint[];
  finalEquityUsd: Decimal;
  netPnlUsd: Decimal;
  maxDrawdownUsd: Decimal;
}

export interface ComparisonPoint {
  at: number;
  strategyEquityUsd: Decimal;
  holdEquityUsd: Decimal;
  strategyPnlUsd: Decimal;
  holdPnlUsd: Decimal;
  deltaUsd: Decimal;
}

export interface ComparisonResult {
  points: ComparisonPoint[];
  complete: boolean;
  missingTimestamps: number[];
}

export type CandidatePoolVerdict =
  'STRICT_POSITIVE' | 'OBSERVED_UPPER_BOUND' | 'NEGATIVE' | 'SAMPLE_INSUFFICIENT';

export interface VerdictDecision {
  verdict: CandidatePoolVerdict;
  reasons: string[];
}

function asRecord(value: unknown): JsonRecord | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as JsonRecord)
    : undefined;
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

function finiteNumber(value: unknown): number | null {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function decimalOrNull(value: unknown): Decimal | null {
  if (value === null || value === undefined || value === '') return null;
  try {
    const result = new Decimal(String(value));
    return result.isFinite() ? result : null;
  } catch {
    return null;
  }
}

function normalizeLevels(value: unknown, side: 'bids' | 'asks'): BookLevel[] {
  if (!Array.isArray(value)) throw new Error(`${side} must be an array`);
  const levels = value.map((entry) => {
    if (!Array.isArray(entry) || entry.length < 2) throw new Error(`invalid ${side} level`);
    const price = new Decimal(String(entry[0]));
    const amount = new Decimal(String(entry[1]));
    if (!price.isFinite() || price.lte(0) || !amount.isFinite() || amount.lte(0)) {
      throw new Error(`non-positive ${side} level`);
    }
    return { price, amount };
  });
  levels.sort((left, right) =>
    side === 'bids' ? right.price.comparedTo(left.price) : left.price.comparedTo(right.price),
  );
  return levels;
}

function parseSerializedBook(value: unknown): CandidateBookSnapshot {
  const book = asRecord(value);
  if (!book) throw new Error('book must be an object');
  const venueId = text(book.venueId);
  const exchangeSymbol = text(book.exchangeSymbol);
  const fetchedAt = finiteNumber(book.fetchedAt);
  const receivedAt = finiteNumber(book.receivedAt ?? book.fetchedAt);
  if (!venueId || !exchangeSymbol || fetchedAt === null || receivedAt === null) {
    throw new Error('book missing venueId/exchangeSymbol/fetchedAt/receivedAt');
  }
  return {
    venueId: venueId.toLowerCase(),
    exchangeSymbol,
    fetchedAt,
    receivedAt,
    exchangeTimestamp: finiteNumber(book.exchangeTimestamp),
    bids: normalizeLevels(book.bids, 'bids'),
    asks: normalizeLevels(book.asks, 'asks'),
  };
}

function parseTransfer(value: unknown): CandidateTransferEvidence | null {
  const transfer = asRecord(value);
  if (!transfer) return null;
  return {
    symbol: text(transfer.symbol),
    verdict: text(transfer.verdict) ?? 'unknown',
    reasons: Array.isArray(transfer.reasons) ? transfer.reasons.map((item) => String(item)) : [],
    routes: Array.isArray(transfer.routes)
      ? transfer.routes.filter((item): item is JsonRecord => asRecord(item) !== undefined)
      : [],
  };
}

export const REQUIRED_CANDIDATE_POOL_COLUMNS = [
  'id',
  'run_id',
  'cycle',
  'candidate_key',
  'identity_key',
  'base',
  'quote',
  'buy_venue_id',
  'sell_venue_id',
  'notional_usd',
  'observed_at',
  'buy_fetched_at',
  'buy_received_at',
  'buy_exchange_ts',
  'sell_fetched_at',
  'sell_received_at',
  'sell_exchange_ts',
  'buy_book_age_ms',
  'sell_book_age_ms',
  'leg_gap_ms',
  'stale',
  'net_bps',
  'gross_bps',
  'research_net_pnl_usd_not_realized',
  'identity_chain',
  'identity_address',
  'transfer_verdict',
  'error',
  'payload_json',
  'created_at',
] as const;

interface RawObservationRow {
  id: number;
  run_id: string;
  cycle: number;
  candidate_key: string;
  identity_key: string;
  base: string;
  quote: string;
  buy_venue_id: string;
  sell_venue_id: string;
  notional_usd: string;
  observed_at: number;
  buy_fetched_at: number | null;
  buy_received_at: number | null;
  buy_exchange_ts: number | null;
  sell_fetched_at: number | null;
  sell_received_at: number | null;
  sell_exchange_ts: number | null;
  buy_book_age_ms: number | null;
  sell_book_age_ms: number | null;
  leg_gap_ms: number | null;
  stale: number;
  net_bps: string | null;
  gross_bps: string | null;
  research_net_pnl_usd_not_realized: string | null;
  identity_chain: string | null;
  identity_address: string | null;
  transfer_verdict: string | null;
  error: string | null;
  payload_json: string;
  created_at: number;
}

export function loadCandidatePoolDatabase(path: string): CandidateDatabaseLoad {
  if (!existsSync(path)) throw new Error(`database not found: ${path}`);
  const bytes = readFileSync(path);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const database = new DatabaseSync(path, { readOnly: true });
  try {
    const tables = (
      database
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
        .all() as Array<{ name: string }>
    ).map((row) => row.name);
    if (!tables.includes('candidate_pool_observations'))
      throw new Error(`candidate_pool_observations table not found in ${path}`);
    const columns = (
      database.prepare('PRAGMA table_info(candidate_pool_observations)').all() as Array<{
        name: string;
      }>
    ).map((row) => row.name);
    const missing = REQUIRED_CANDIDATE_POOL_COLUMNS.filter((column) => !columns.includes(column));
    if (missing.length > 0)
      throw new Error(`candidate_pool_observations missing columns: ${missing.join(', ')}`);
    const rows = database
      .prepare('SELECT * FROM candidate_pool_observations ORDER BY observed_at ASC, id ASC')
      .all() as unknown as RawObservationRow[];
    const records: CandidateRecord[] = [];
    let errorRows = 0;
    let parseErrors = 0;
    for (const row of rows) {
      if (row.error !== null) {
        errorRows += 1;
        continue;
      }
      try {
        const observation = JSON.parse(String(row.payload_json)) as CandidateObservation;
        if (
          observation.type !== 'observation' ||
          observation.schemaVersion !== 1 ||
          !asRecord(observation.buyBook) ||
          !asRecord(observation.sellBook)
        )
          throw new Error('unsupported observation payload');
        const buyBook = parseSerializedBook(observation.buyBook);
        const sellBook = parseSerializedBook(observation.sellBook);
        const buyVenueId = String(row.buy_venue_id).toLowerCase();
        const sellVenueId = String(row.sell_venue_id).toLowerCase();
        if (buyBook.venueId !== buyVenueId || sellBook.venueId !== sellVenueId)
          throw new Error('payload book venues do not match row venues');
        records.push({
          rowId: Number(row.id),
          runId: String(row.run_id),
          cycle: Number(row.cycle),
          candidateKey: String(row.candidate_key),
          identityKey: String(row.identity_key),
          base: String(row.base).trim().toUpperCase(),
          quote: String(row.quote).trim().toUpperCase(),
          buyVenueId,
          sellVenueId,
          buySymbol: observation.buySymbol,
          sellSymbol: observation.sellSymbol,
          observedAt: Number(row.observed_at),
          createdAt: Number(row.created_at),
          buyFeeBps: new Decimal(observation.fees.buyFeeBps),
          sellFeeBps: new Decimal(observation.fees.sellFeeBps),
          books: { [buyVenueId]: buyBook, [sellVenueId]: sellBook },
          identity:
            text(row.identity_chain) && text(row.identity_address)
              ? { chain: String(row.identity_chain), address: String(row.identity_address) }
              : null,
          transfer: parseTransfer(observation.transfer),
          mode: text(observation.mode),
          stale: Boolean(row.stale),
          sourceNetBps: decimalOrNull(row.net_bps),
          sourceGrossBps: decimalOrNull(row.gross_bps),
        });
      } catch {
        parseErrors += 1;
      }
    }
    const runIds = [...new Set(rows.map((row) => String(row.run_id)))].sort();
    const observed = records.map((record) => record.observedAt);
    return {
      records,
      evidence: {
        path,
        sha256,
        bytes: bytes.length,
        tables,
        rowsRead: rows.length,
        validRows: records.length,
        errorRows,
        parseErrors,
        runIds,
        firstObservedAt: observed.length > 0 ? Math.min(...observed) : null,
        lastObservedAt: observed.length > 0 ? Math.max(...observed) : null,
      },
    };
  } finally {
    database.close();
  }
}
function eventKeyOf(record: CandidateRecord, eventWindowMs: number): string {
  const venues = [record.buyVenueId, record.sellVenueId].sort().join('|');
  const bucket = Math.floor(record.observedAt / eventWindowMs);
  return `${record.identityKey}|${record.base}|${venues}|${bucket}`;
}

export function dedupeCandidateEvents(
  records: readonly CandidateRecord[],
  eventWindowMs: number,
): DedupeResult {
  if (!Number.isInteger(eventWindowMs) || eventWindowMs <= 0)
    throw new Error('eventWindowMs must be a positive integer');
  const byKey = new Map<string, CandidateRecord[]>();
  for (const record of [...records].sort(
    (left, right) => left.observedAt - right.observedAt || left.rowId - right.rowId,
  )) {
    const key = eventKeyOf(record, eventWindowMs);
    const group = byKey.get(key) ?? [];
    group.push(record);
    byKey.set(key, group);
  }
  const events: CandidateEvent[] = [];
  let duplicateRows = 0;
  let duplicateGroups = 0;
  for (const [key, group] of byKey) {
    const first = group[0]!;
    if (group.length > 1) {
      duplicateRows += group.length - 1;
      duplicateGroups += 1;
    }
    const books: Record<string, CandidateBookSnapshot> = {};
    for (const record of group)
      for (const [venue, book] of Object.entries(record.books)) books[venue] = book;
    const venues = [first.buyVenueId, first.sellVenueId].sort() as [string, string];
    events.push({
      eventKey: key,
      candidateKey: first.candidateKey,
      identityKey: first.identityKey,
      base: first.base,
      quote: first.quote,
      venues,
      buyVenueId: first.buyVenueId,
      sellVenueId: first.sellVenueId,
      buySymbol: first.buySymbol,
      sellSymbol: first.sellSymbol,
      observedAt: first.observedAt,
      records: group,
      books,
    });
  }
  events.sort(
    (left, right) =>
      left.observedAt - right.observedAt || left.eventKey.localeCompare(right.eventKey),
  );
  return { events, rawRows: records.length, duplicateRows, duplicateGroups };
}

function keyOf(venueId: string, base: string): string {
  return `${venueId.toLowerCase()}|${base.toUpperCase()}`;
}
function marketBase(market: CandidateMarket): string {
  return market.unifiedSymbol.split('/')[0]!.trim().toUpperCase();
}
export function buildMarketMap(markets: readonly CandidateMarket[]): Map<string, CandidateMarket> {
  const map = new Map<string, CandidateMarket>();
  for (const market of markets) map.set(keyOf(market.venueId, marketBase(market)), market);
  return map;
}
function feeRate(feeBps: Decimal): Decimal {
  return feeBps.div(TEN_THOUSAND);
}
class PlanFailureError extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}
function marketFor(
  markets: ReadonlyMap<string, CandidateMarket>,
  venueId: string,
  base: string,
): CandidateMarket {
  const market = markets.get(keyOf(venueId, base));
  if (!market) throw new PlanFailureError('market_metadata_missing');
  if (!market.active) throw new PlanFailureError('market_inactive');
  if (market.priceStep.lte(0) || market.amountStep.lte(0))
    throw new PlanFailureError('market_precision_missing');
  return market;
}
function ensureBookPrecision(book: CandidateBookSnapshot, market: CandidateMarket): void {
  for (const level of [...book.bids, ...book.asks])
    if (!isAligned(level.price, market.priceStep))
      throw new PlanFailureError('book_price_precision_mismatch');
}
function walkBuyBase(
  asks: readonly BookLevel[],
  requestedBase: Decimal,
): { baseAmount: Decimal; quoteSpent: Decimal; filled: boolean } {
  let remaining = requestedBase;
  let quoteSpent = ZERO;
  let baseAmount = ZERO;
  for (const level of asks) {
    if (remaining.lte(0)) break;
    const take = Decimal.min(remaining, level.amount);
    baseAmount = baseAmount.plus(take);
    quoteSpent = quoteSpent.plus(take.mul(level.price));
    remaining = remaining.minus(take);
  }
  return { baseAmount, quoteSpent, filled: remaining.lte(0) };
}
function maxBaseForQuote(asks: readonly BookLevel[], quoteCap: Decimal): Decimal {
  let remaining = quoteCap;
  let base = ZERO;
  for (const level of asks) {
    if (remaining.lte(0)) break;
    const levelQuote = level.price.mul(level.amount);
    const spend = Decimal.min(remaining, levelQuote);
    base = base.plus(spend.div(level.price));
    remaining = remaining.minus(spend);
  }
  return base;
}
export function measureBidExitCapacity(
  book: CandidateBookSnapshot,
  plannedNotionalUsd: Decimal,
): { notionalUsd: Decimal; coverageRatio: Decimal; filled: boolean } {
  const referencePrice = book.asks[0]?.price ?? book.bids[0]?.price;
  if (!referencePrice || referencePrice.lte(0) || plannedNotionalUsd.lte(0)) {
    return { notionalUsd: ZERO, coverageRatio: ZERO, filled: false };
  }
  const requestedBase = plannedNotionalUsd.div(referencePrice);
  const walk = walkSellBids(book.bids, requestedBase);
  return {
    notionalUsd: walk.quoteReceived,
    coverageRatio: walk.baseAmount.div(requestedBase),
    filled: walk.filled,
  };
}
function quoteForBase(asks: readonly BookLevel[], base: Decimal): Decimal | null {
  const walk = walkBuyBase(asks, base);
  return walk.filled ? walk.quoteSpent : null;
}
function feeForVenue(record: CandidateRecord, venueId: string): Decimal {
  return venueId === record.buyVenueId ? record.buyFeeBps : record.sellFeeBps;
}

function planDirection(input: {
  event: CandidateEvent;
  buyVenueId: string;
  sellVenueId: string;
  buyBook: CandidateBookSnapshot;
  sellBook: CandidateBookSnapshot;
  state: PortfolioState;
  markets: ReadonlyMap<string, CandidateMarket>;
  equityUsd: Decimal;
  config: CandidatePoolBacktestConfig;
}): DirectionPlan {
  const { event, buyVenueId, sellVenueId, buyBook, sellBook, state, markets, config } = input;
  if (buyBook.asks.length === 0 || sellBook.bids.length === 0)
    throw new PlanFailureError('one_sided_depth');
  const buyMarket = marketFor(markets, buyVenueId, event.base);
  const sellMarket = marketFor(markets, sellVenueId, event.base);
  const sellTopBid = sellBook.bids[0]?.price;
  const sellPositionPreview = state.venues[sellVenueId]?.positions[event.base];
  if (
    sellTopBid &&
    sellPositionPreview &&
    sellPositionPreview.amount.mul(sellTopBid).lt(sellMarket.minNotional)
  )
    throw new PlanFailureError('insufficient_inventory');
  ensureBookPrecision(buyBook, buyMarket);
  ensureBookPrecision(sellBook, sellMarket);
  const buyState = state.venues[buyVenueId];
  const sellState = state.venues[sellVenueId];
  if (!buyState || !sellState) throw new PlanFailureError('venue_ledger_missing');
  const sellPosition = sellState.positions[event.base];
  if (!sellPosition || sellPosition.amount.lte(0))
    throw new PlanFailureError('insufficient_inventory');
  let quoteCap = Decimal.min(buyState.usdt, input.equityUsd.mul(config.maxBatchFraction));
  if (config.maxNotionalUsd !== undefined) quoteCap = Decimal.min(quoteCap, config.maxNotionalUsd);
  if (quoteCap.lte(0)) throw new PlanFailureError('insufficient_usdt');
  const rawBase = maxBaseForQuote(buyBook.asks, quoteCap);
  let grossBase = floorToStep(rawBase, buyMarket.amountStep);
  const buyFeeBps = feeForVenue(event.records[0]!, buyVenueId);
  const sellFeeBps = feeForVenue(event.records[0]!, sellVenueId);
  const buyFee = feeRate(buyFeeBps);
  const maxGrossByInventory = sellPosition.amount.div(ONE.minus(buyFee));
  if (grossBase.gt(maxGrossByInventory))
    grossBase = floorToStep(maxGrossByInventory, buyMarket.amountStep);
  if (grossBase.lte(0) || grossBase.lt(buyMarket.minAmount))
    throw new PlanFailureError('below_min_amount');
  let quoteSpent = quoteForBase(buyBook.asks, grossBase);
  if (quoteSpent === null) throw new PlanFailureError('insufficient_buy_depth');
  while (quoteSpent.gt(quoteCap)) {
    grossBase = grossBase.minus(buyMarket.amountStep);
    if (grossBase.lte(0) || grossBase.lt(buyMarket.minAmount))
      throw new PlanFailureError('below_min_amount');
    quoteSpent = quoteForBase(buyBook.asks, grossBase);
    if (quoteSpent === null) throw new PlanFailureError('insufficient_buy_depth');
  }
  if (quoteSpent.lt(buyMarket.minNotional)) throw new PlanFailureError('below_min_notional');
  const buyFeeBase = buyFee.gt(0) ? ceilToStep(grossBase.mul(buyFee), buyMarket.amountStep) : ZERO;
  const buyNetBase = grossBase.minus(buyFeeBase);
  if (buyNetBase.lte(0)) throw new PlanFailureError('no_feasible_size');
  const soldBase = floorToStep(Decimal.min(buyNetBase, sellPosition.amount), sellMarket.amountStep);
  if (soldBase.lte(0) || soldBase.lt(sellMarket.minAmount))
    throw new PlanFailureError('below_min_amount');
  const sellWalk = walkSellBids(sellBook.bids, soldBase);
  if (!sellWalk.filled) throw new PlanFailureError('insufficient_sell_depth');
  if (sellWalk.quoteReceived.lt(sellMarket.minNotional))
    throw new PlanFailureError('below_min_notional');
  const sellFeeQuote = sellWalk.quoteReceived.mul(feeRate(sellFeeBps));
  const sellNetQuote = sellWalk.quoteReceived.minus(sellFeeQuote);
  const costBasisSoldUsd = quoteSpent.mul(soldBase).div(buyNetBase);
  const realizedPnlUsd = sellNetQuote.minus(costBasisSoldUsd);
  const netBps = realizedPnlUsd.div(quoteSpent).mul(TEN_THOUSAND);
  return {
    buyVenueId,
    sellVenueId,
    buyBookAt: buyBook.receivedAt,
    sellBookAt: sellBook.receivedAt,
    buyBookAgeMs: 0,
    sellBookAgeMs: 0,
    gapMs: Math.abs(buyBook.receivedAt - sellBook.receivedAt),
    quoteSpent,
    buyGrossBase: grossBase,
    buyFeeBase,
    buyNetBase,
    soldBase,
    residualBase: buyNetBase.minus(soldBase),
    sellGrossQuote: sellWalk.quoteReceived,
    sellFeeQuote,
    sellNetQuote,
    costBasisSoldUsd,
    realizedPnlUsd,
    netBps,
  };
}
function cloneState(state: PortfolioState): PortfolioState {
  const venues: Record<string, VenueBalance> = {};
  for (const [venueId, venue] of Object.entries(state.venues)) {
    const positions: Record<string, PositionBalance> = {};
    for (const [base, position] of Object.entries(venue.positions))
      positions[base] = {
        amount: new Decimal(position.amount),
        costBasisUsd: new Decimal(position.costBasisUsd),
      };
    venues[venueId] = { usdt: new Decimal(venue.usdt), positions };
  }
  return { venues };
}
function applyBuy(venue: VenueBalance, base: string, plan: DirectionPlan): void {
  venue.usdt = venue.usdt.minus(plan.quoteSpent);
  const position = venue.positions[base] ?? { amount: ZERO, costBasisUsd: ZERO };
  venue.positions[base] = {
    amount: position.amount.plus(plan.buyNetBase),
    costBasisUsd: position.costBasisUsd.plus(plan.quoteSpent),
  };
}
function applySell(
  venue: VenueBalance,
  base: string,
  amount: Decimal,
  proceeds: Decimal,
): { costBasisRemovedUsd: Decimal; realizedPnlUsd: Decimal } {
  const position = venue.positions[base];
  if (!position || position.amount.lt(amount)) throw new Error('inventory ledger underflow');
  const quantityBefore = position.amount;
  const costBasisBefore = position.costBasisUsd;
  const remainingQuantity = quantityBefore.minus(amount);
  const costBasisRemovedUsd = quantityBefore.lte(0)
    ? ZERO
    : costBasisBefore.mul(amount).div(quantityBefore);
  position.amount = remainingQuantity;
  position.costBasisUsd = quantityBefore.lte(0)
    ? ZERO
    : costBasisBefore.mul(remainingQuantity).div(quantityBefore);
  venue.usdt = venue.usdt.plus(proceeds);
  return {
    costBasisRemovedUsd,
    realizedPnlUsd: proceeds.minus(costBasisRemovedUsd),
  };
}
function buildBookHistory(events: readonly CandidateEvent[]): Map<string, CandidateBookSnapshot[]> {
  const map = new Map<string, CandidateBookSnapshot[]>();
  for (const event of events)
    for (const [venueId, book] of Object.entries(event.books)) {
      const key = keyOf(venueId, event.base);
      const list = map.get(key) ?? [];
      list.push(book);
      map.set(key, list);
    }
  for (const list of map.values())
    list.sort(
      (left, right) => left.receivedAt - right.receivedAt || left.fetchedAt - right.fetchedAt,
    );
  return map;
}
function latestBook(
  history: ReadonlyMap<string, CandidateBookSnapshot[]>,
  venueId: string,
  base: string,
  at: number,
  maxAgeMs: number,
): CandidateBookSnapshot | undefined {
  const list = history.get(keyOf(venueId, base));
  if (!list || list.length === 0) return undefined;
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const book = list[index]!;
    if (book.receivedAt <= at) return at - book.receivedAt <= maxAgeMs ? book : undefined;
  }
  return undefined;
}
function buildFeeTable(events: readonly CandidateEvent[]): Map<string, Decimal> {
  const map = new Map<string, Decimal>();
  for (const event of events)
    for (const record of event.records) {
      const buyKey = keyOf(record.buyVenueId, record.base);
      const sellKey = keyOf(record.sellVenueId, record.base);
      const maxFee = Decimal.max(record.buyFeeBps, record.sellFeeBps);
      map.set(buyKey, Decimal.max(map.get(buyKey) ?? ZERO, maxFee));
      map.set(sellKey, Decimal.max(map.get(sellKey) ?? ZERO, maxFee));
    }
  return map;
}
export function markPortfolio(input: {
  state: PortfolioState;
  at: number;
  history: ReadonlyMap<string, CandidateBookSnapshot[]>;
  feeTable: ReadonlyMap<string, Decimal>;
  maxAgeMs: number;
}): AccountMark {
  const venues: Record<string, MarkedVenue> = {};
  let cashUsd = ZERO;
  let inventoryMarkUsd = ZERO;
  let costBasisUsd = ZERO;
  const unpricedPositions: string[] = [];
  const depthShortfallPositions: string[] = [];
  for (const [venueId, venue] of Object.entries(input.state.venues)) {
    const positions: Record<string, MarkedPosition> = {};
    let venueMark = ZERO;
    let venueCost = ZERO;
    for (const [base, position] of Object.entries(venue.positions)) {
      if (position.amount.lte(0)) continue;
      venueCost = venueCost.plus(position.costBasisUsd);
      const book = latestBook(input.history, venueId, base, input.at, input.maxAgeMs);
      if (!book) {
        unpricedPositions.push(`${venueId}:${base}`);
        positions[base] = {
          amount: position.amount,
          costBasisUsd: position.costBasisUsd,
          markUsd: ZERO,
          unpricedBase: position.amount,
          shortfallBase: ZERO,
        };
        continue;
      }
      const sell = walkSellBids(book.bids, position.amount);
      const fee = input.feeTable.get(keyOf(venueId, base)) ?? ZERO;
      const mark = sell.quoteReceived.mul(ONE.minus(feeRate(fee)));
      const shortfall = position.amount.minus(sell.baseAmount);
      venueMark = venueMark.plus(mark);
      if (!sell.filled) {
        unpricedPositions.push(`${venueId}:${base}`);
        depthShortfallPositions.push(`${venueId}:${base}`);
      }
      positions[base] = {
        amount: position.amount,
        costBasisUsd: position.costBasisUsd,
        markUsd: mark,
        unpricedBase: sell.filled ? ZERO : shortfall,
        shortfallBase: shortfall,
      };
    }
    venues[venueId] = {
      cashUsd: venue.usdt,
      inventoryMarkUsd: venueMark,
      costBasisUsd: venueCost,
      positions,
    };
    cashUsd = cashUsd.plus(venue.usdt);
    inventoryMarkUsd = inventoryMarkUsd.plus(venueMark);
    costBasisUsd = costBasisUsd.plus(venueCost);
  }
  return {
    at: input.at,
    cashUsd,
    inventoryMarkUsd,
    costBasisUsd,
    equityUsd: cashUsd.plus(inventoryMarkUsd),
    venues,
    unpricedPositions,
    depthShortfallPositions,
  };
}
function validateDecisionBooks(
  event: CandidateEvent,
  config: CandidatePoolBacktestConfig,
): string | null {
  for (const book of Object.values(event.books)) {
    if (book.receivedAt > event.observedAt || book.fetchedAt > event.observedAt)
      return 'future_book_at_decision';
    if (event.observedAt - book.receivedAt > config.maxBookAgeMs) return 'stale_decision_book';
    if (
      book.exchangeTimestamp !== null &&
      book.exchangeTimestamp > book.receivedAt + DEFAULT_FUTURE_SKEW_MS
    )
      return 'future_exchange_timestamp';
  }
  const books = Object.values(event.books);
  if (books.length < 2) return 'missing_venue_book';
  if (Math.abs(books[0]!.receivedAt - books[1]!.receivedAt) > config.maxGapMs)
    return 'decision_gap_exceeded';
  if (books[0]!.asks.length === 0 || books[1]!.bids.length === 0) return 'one_sided_depth';
  return null;
}
function selectExecutionBooks(input: {
  event: CandidateEvent;
  history: ReadonlyMap<string, CandidateBookSnapshot[]>;
  buyVenueId: string;
  sellVenueId: string;
  executionTime: number;
  config: CandidatePoolBacktestConfig;
}): { buyBook: CandidateBookSnapshot; sellBook: CandidateBookSnapshot } | { reason: string } {
  const buyBook = latestBook(
    input.history,
    input.buyVenueId,
    input.event.base,
    input.executionTime,
    input.config.maxBookAgeMs,
  );
  const sellBook = latestBook(
    input.history,
    input.sellVenueId,
    input.event.base,
    input.executionTime,
    input.config.maxBookAgeMs,
  );
  if (!buyBook || !sellBook) return { reason: 'stale_execution_book' };
  if (buyBook.asks.length === 0 || sellBook.bids.length === 0) return { reason: 'one_sided_depth' };
  if (Math.abs(buyBook.receivedAt - sellBook.receivedAt) > input.config.maxGapMs)
    return { reason: 'execution_gap_exceeded' };
  for (const book of [buyBook, sellBook])
    if (
      book.exchangeTimestamp !== null &&
      book.exchangeTimestamp > book.receivedAt + DEFAULT_FUTURE_SKEW_MS
    )
      return { reason: 'future_exchange_timestamp' };
  return { buyBook, sellBook };
}
export function computeDirectionReadiness(input: {
  state: PortfolioState;
  base: string;
  venues: [string, string] | readonly string[];
  markets: readonly CandidateMarket[];
}): Record<string, { ready: boolean; reasons: string[] }> {
  const markets = buildMarketMap(input.markets);
  const result: Record<string, { ready: boolean; reasons: string[] }> = {};
  const [left, right] = input.venues;
  if (!left || !right) throw new Error('two venues are required');
  for (const [buyVenueId, sellVenueId] of [
    [left, right],
    [right, left],
  ] as Array<[string, string]>) {
    const reasons: string[] = [];
    for (const venue of [buyVenueId, sellVenueId]) {
      const ledger = input.state.venues[venue];
      if (!ledger || !ledger.usdt.gt(0)) reasons.push(venue + '_has_no_usdt');
      const position = ledger?.positions[input.base];
      if (!position || !position.amount.gt(0)) reasons.push(venue + '_has_no_base');
    }
    for (const venue of [buyVenueId, sellVenueId]) {
      const market = markets.get(keyOf(venue, input.base));
      if (!market) reasons.push(`${venue}_market_missing`);
      else if (!market.active) reasons.push(`${venue}_market_inactive`);
    }
    const key = `${buyVenueId}To${sellVenueId.charAt(0).toUpperCase()}${sellVenueId.slice(1)}`;
    result[key] = { ready: reasons.length === 0, reasons };
  }
  return result;
}
function directionKey(identityKey: string, buyVenueId: string, sellVenueId: string): string {
  return `${identityKey}|${buyVenueId}->${sellVenueId}`;
}
function indicativeNetBps(input: {
  event: CandidateEvent;
  buyVenueId: string;
  sellVenueId: string;
}): Decimal | null {
  const buyBook = input.event.books[input.buyVenueId];
  const sellBook = input.event.books[input.sellVenueId];
  if (!buyBook || !sellBook || buyBook.asks.length === 0 || sellBook.bids.length === 0) return null;
  const record = input.event.records[0]!;
  const buyFee = feeRate(feeForVenue(record, input.buyVenueId));
  const sellFee = feeRate(feeForVenue(record, input.sellVenueId));
  return ONE.minus(buyFee)
    .mul(ONE.minus(sellFee))
    .mul(sellBook.bids[0]!.price)
    .div(buyBook.asks[0]!.price)
    .minus(1)
    .mul(TEN_THOUSAND);
}
function median(values: readonly Decimal[]): Decimal | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((left, right) => left.comparedTo(right));
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[middle]!;
  return sorted[middle - 1]!.plus(sorted[middle]!).div(2);
}
export function summarizeIndependentEpisodes(input: {
  events: readonly CandidateEvent[];
  minNetBps: Decimal;
  gapMs: number;
}): IndependentEpisodeSummary {
  const byDirection = new Map<string, Array<{ event: CandidateEvent; net: Decimal }>>();
  for (const event of input.events)
    for (const [buyVenueId, sellVenueId] of [
      [event.buyVenueId, event.sellVenueId],
      [event.sellVenueId, event.buyVenueId],
    ] as Array<[string, string]>) {
      const net = indicativeNetBps({ event, buyVenueId, sellVenueId });
      if (net === null || net.lt(input.minNetBps)) continue;
      const key = directionKey(event.identityKey, buyVenueId, sellVenueId);
      const list = byDirection.get(key) ?? [];
      list.push({ event, net });
      byDirection.set(key, list);
    }
  const episodes: IndependentEpisodeSummary['episodes'] = [];
  for (const [key, observations] of byDirection) {
    observations.sort((left, right) => left.event.observedAt - right.event.observedAt);
    let current: typeof observations = [];
    const close = (): void => {
      if (current.length === 0) return;
      const first = current[0]!;
      const peak = current.reduce(
        (best, item) => (item.net.gt(best) ? item.net : best),
        current[0]!.net,
      );
      const [identityKey, direction] = key.split('|', 2) as [string, string];
      episodes.push({
        identityKey,
        candidateKey: first.event.candidateKey,
        direction,
        startAt: first.event.observedAt,
        endAt: current[current.length - 1]!.event.observedAt,
        observations: current.length,
        peakNetBps: peak,
      });
      current = [];
    };
    for (const observation of observations) {
      const last = current[current.length - 1];
      if (last && observation.event.observedAt - last.event.observedAt > input.gapMs) close();
      current.push(observation);
    }
    close();
  }
  episodes.sort(
    (left, right) => left.startAt - right.startAt || left.direction.localeCompare(right.direction),
  );
  return {
    episodeCount: episodes.length,
    candidatesWithEpisodes: new Set(episodes.map((episode) => episode.candidateKey)).size,
    maxPeakNetBps:
      episodes.length > 0 ? Decimal.max(...episodes.map((episode) => episode.peakNetBps)) : null,
    medianPeakNetBps: median(episodes.map((episode) => episode.peakNetBps)),
    episodes,
  };
}
export function prepareInitialAccount(input: {
  events: readonly CandidateEvent[];
  markets: readonly CandidateMarket[];
  initialCapitalUsd: Decimal;
  initialInventoryPct: Decimal;
  maxBookAgeMs: number;
  maxGapMs: number;
  maxExchangeTimestampGapMs: number;
}): InitialAccountResult {
  if (input.initialCapitalUsd.lte(0)) throw new Error('initialCapitalUsd must be positive');
  if (input.initialInventoryPct.lt(0) || input.initialInventoryPct.gt(1))
    throw new Error('initialInventoryPct must be between 0 and 1');
  const identityFirst = new Map<string, CandidateEvent>();
  for (const event of input.events) {
    const existing = identityFirst.get(event.identityKey);
    if (!existing || event.observedAt < existing.observedAt)
      identityFirst.set(event.identityKey, event);
  }
  const identityEvents = [...identityFirst.values()].sort(
    (left, right) =>
      left.observedAt - right.observedAt || left.identityKey.localeCompare(right.identityKey),
  );
  const venueIds = [...new Set(identityEvents.flatMap((event) => event.venues))].sort();
  if (venueIds.length === 0) throw new Error('no candidate events');
  const cashPerVenue = input.initialCapitalUsd.div(venueIds.length);
  const state: PortfolioState = { venues: {} };
  const venueCashUsd: Record<string, Decimal> = {};
  for (const venueId of venueIds) {
    state.venues[venueId] = { usdt: new Decimal(cashPerVenue), positions: {} };
    venueCashUsd[venueId] = new Decimal(cashPerVenue);
  }
  const seedBudget = input.initialCapitalUsd
    .mul(input.initialInventoryPct)
    .div(identityEvents.length);
  const markets = buildMarketMap(input.markets);
  const seedTrades: SeedTrade[] = [];
  const seedFailures: SeedFailure[] = [];
  for (const event of identityEvents) {
    const perVenueBudget = seedBudget.div(event.venues.length);
    for (const venueId of event.venues) {
      const book = event.books[venueId];
      if (!book) {
        seedFailures.push({
          candidateKey: event.candidateKey,
          identityKey: event.identityKey,
          base: event.base,
          venueId,
          at: event.observedAt,
          reason: 'missing_book',
        });
        continue;
      }
      const age = event.observedAt - book.receivedAt;
      if (book.receivedAt > event.observedAt || age > input.maxBookAgeMs) {
        seedFailures.push({
          candidateKey: event.candidateKey,
          identityKey: event.identityKey,
          base: event.base,
          venueId,
          at: event.observedAt,
          reason: 'stale_or_future_book',
        });
        continue;
      }
      const other = event.venues.find((venue) => venue !== venueId);
      const otherBook = other ? event.books[other] : undefined;
      if (otherBook && Math.abs(otherBook.receivedAt - book.receivedAt) > input.maxGapMs) {
        seedFailures.push({
          candidateKey: event.candidateKey,
          identityKey: event.identityKey,
          base: event.base,
          venueId,
          at: event.observedAt,
          reason: 'cross_venue_gap',
        });
        continue;
      }
      let market: CandidateMarket;
      try {
        market = marketFor(markets, venueId, event.base);
        ensureBookPrecision(book, market);
      } catch (error) {
        seedFailures.push({
          candidateKey: event.candidateKey,
          identityKey: event.identityKey,
          base: event.base,
          venueId,
          at: event.observedAt,
          reason: error instanceof Error ? error.message : 'market_unavailable',
        });
        continue;
      }
      if (book.asks.length === 0) {
        seedFailures.push({
          candidateKey: event.candidateKey,
          identityKey: event.identityKey,
          base: event.base,
          venueId,
          at: event.observedAt,
          reason: 'one_sided_depth',
        });
        continue;
      }
      const rawBase = maxBaseForQuote(book.asks, perVenueBudget);
      let grossBase = floorToStep(rawBase, market.amountStep);
      if (grossBase.lt(market.minAmount)) {
        seedFailures.push({
          candidateKey: event.candidateKey,
          identityKey: event.identityKey,
          base: event.base,
          venueId,
          at: event.observedAt,
          reason: 'below_min_amount',
        });
        continue;
      }
      let quoteSpent = quoteForBase(book.asks, grossBase);
      if (quoteSpent === null) {
        seedFailures.push({
          candidateKey: event.candidateKey,
          identityKey: event.identityKey,
          base: event.base,
          venueId,
          at: event.observedAt,
          reason: 'insufficient_buy_depth',
        });
        continue;
      }
      while (
        quoteSpent !== null &&
        quoteSpent.gt(perVenueBudget) &&
        grossBase.gte(market.minAmount.plus(market.amountStep))
      ) {
        grossBase = grossBase.minus(market.amountStep);
        quoteSpent = quoteForBase(book.asks, grossBase);
      }
      if (quoteSpent === null || quoteSpent.gt(perVenueBudget) || grossBase.lt(market.minAmount)) {
        seedFailures.push({
          candidateKey: event.candidateKey,
          identityKey: event.identityKey,
          base: event.base,
          venueId,
          at: event.observedAt,
          reason: 'below_min_amount',
        });
        continue;
      }
      if (quoteSpent.lt(market.minNotional)) {
        seedFailures.push({
          candidateKey: event.candidateKey,
          identityKey: event.identityKey,
          base: event.base,
          venueId,
          at: event.observedAt,
          reason: 'below_min_notional',
        });
        continue;
      }
      const buyFeeBps = feeForVenue(event.records[0]!, venueId);
      const feeBase = buyFeeBps.gt(0)
        ? ceilToStep(grossBase.mul(feeRate(buyFeeBps)), market.amountStep)
        : ZERO;
      const netBase = grossBase.minus(feeBase);
      if (netBase.lte(0)) {
        seedFailures.push({
          candidateKey: event.candidateKey,
          identityKey: event.identityKey,
          base: event.base,
          venueId,
          at: event.observedAt,
          reason: 'no_net_base',
        });
        continue;
      }
      const venue = state.venues[venueId]!;
      if (venue.usdt.lt(quoteSpent)) {
        seedFailures.push({
          candidateKey: event.candidateKey,
          identityKey: event.identityKey,
          base: event.base,
          venueId,
          at: event.observedAt,
          reason: 'insufficient_usdt',
        });
        continue;
      }
      venue.usdt = venue.usdt.minus(quoteSpent);
      const position = venue.positions[event.base] ?? { amount: ZERO, costBasisUsd: ZERO };
      venue.positions[event.base] = {
        amount: position.amount.plus(netBase),
        costBasisUsd: position.costBasisUsd.plus(quoteSpent),
      };
      seedTrades.push({
        candidateKey: event.candidateKey,
        identityKey: event.identityKey,
        base: event.base,
        venueId,
        at: event.observedAt,
        quoteSpent,
        grossBase,
        feeBase,
        netBase,
        bookAt: book.receivedAt,
      });
    }
  }
  const initialAt =
    seedTrades.length > 0
      ? Math.max(...seedTrades.map((trade) => trade.at))
      : identityEvents.length > 0
        ? Math.min(...identityEvents.map((event) => event.observedAt))
        : Date.now();
  return {
    state,
    initialCapitalUsd: input.initialCapitalUsd,
    initialInventoryPct: input.initialInventoryPct,
    identityCount: identityEvents.length,
    venueCashUsd,
    seedBudgetPerIdentityUsd: seedBudget,
    seedTrades,
    seedFailures,
    initialAt,
  };
}
function rejectionReason(
  event: CandidateEvent,
  direction: string,
  at: number,
  reason: string,
  detail?: string,
): CandidatePoolRejection {
  return {
    eventKey: event.eventKey,
    candidateKey: event.candidateKey,
    identityKey: event.identityKey,
    base: event.base,
    direction,
    at,
    reason,
    detail: detail ?? null,
  };
}

export function runCandidatePoolBacktest(input: {
  name: string;
  events: readonly CandidateEvent[];
  history: readonly CandidateEvent[];
  initialState: PortfolioState;
  initialCapitalUsd: Decimal;
  markets: readonly CandidateMarket[];
  config: CandidatePoolBacktestConfig;
  startAt: number;
  endAt: number;
  allowedDirections?: readonly string[];
}): CandidatePoolBacktestResult {
  const state = cloneState(input.initialState);
  const marketMap = buildMarketMap(input.markets);
  const history = buildBookHistory(input.history);
  const feeTable = buildFeeTable(input.history);
  const allowed = input.allowedDirections ? new Set(input.allowedDirections) : null;
  const events = [...input.events].sort(
    (left, right) =>
      left.observedAt - right.observedAt || left.eventKey.localeCompare(right.eventKey),
  );
  const batches: CandidatePoolBatch[] = [];
  const rejections: CandidatePoolRejection[] = [];
  const rejectionReasons: Record<string, number> = {};
  const equityCurve: BacktestEquityPoint[] = [];
  let realizedPnlUsd = ZERO;
  let peakEquityUsd = input.initialCapitalUsd;
  let maxDrawdownUsd = ZERO;
  let lastMark = markPortfolio({
    state,
    at: input.startAt,
    history,
    feeTable,
    maxAgeMs: input.config.markMaxAgeMs,
  });
  let currentEquityUsd = lastMark.equityUsd;
  let directionSamples = 0;
  const recordReject = (rejection: CandidatePoolRejection): void => {
    rejections.push(rejection);
    rejectionReasons[rejection.reason] = (rejectionReasons[rejection.reason] ?? 0) + 1;
  };
  const recordPoint = (
    kind: BacktestEquityPoint['kind'],
    at: number,
    batchId: number | null,
  ): void => {
    lastMark = markPortfolio({ state, at, history, feeTable, maxAgeMs: input.config.markMaxAgeMs });
    currentEquityUsd = lastMark.equityUsd;
    peakEquityUsd = Decimal.max(peakEquityUsd, currentEquityUsd);
    const drawdownUsd = Decimal.max(ZERO, peakEquityUsd.minus(currentEquityUsd));
    maxDrawdownUsd = Decimal.max(maxDrawdownUsd, drawdownUsd);
    equityCurve.push({
      ...lastMark,
      initialCapitalUsd: input.initialCapitalUsd,
      kind,
      realizedPnlUsd,
      unrealizedPnlUsd: lastMark.inventoryMarkUsd.minus(lastMark.costBasisUsd),
      drawdownUsd,
      batchId,
    });
  };
  recordPoint('initial', input.startAt, null);
  type Pending = { event: CandidateEvent; buyVenueId: string; sellVenueId: string; execAt: number };
  let pending: Pending | null = null;
  const executePending = (): void => {
    if (!pending) return;
    const current = pending;
    pending = null;
    const selected = selectExecutionBooks({
      event: current.event,
      history,
      buyVenueId: current.buyVenueId,
      sellVenueId: current.sellVenueId,
      executionTime: current.execAt,
      config: input.config,
    });
    const direction = `${current.buyVenueId}->${current.sellVenueId}`;
    if ('reason' in selected) {
      recordReject(rejectionReason(current.event, direction, current.execAt, selected.reason));
      return;
    }
    let plan: DirectionPlan;
    try {
      plan = planDirection({
        event: current.event,
        buyVenueId: current.buyVenueId,
        sellVenueId: current.sellVenueId,
        buyBook: selected.buyBook,
        sellBook: selected.sellBook,
        state,
        markets: marketMap,
        equityUsd: currentEquityUsd,
        config: input.config,
      });
    } catch (error) {
      recordReject(
        rejectionReason(
          current.event,
          direction,
          current.execAt,
          error instanceof PlanFailureError ? error.reason : 'plan_failed',
        ),
      );
      return;
    }
    plan.buyBookAgeMs = Math.max(0, current.execAt - selected.buyBook.receivedAt);
    plan.sellBookAgeMs = Math.max(0, current.execAt - selected.sellBook.receivedAt);
    plan.gapMs = Math.abs(selected.buyBook.receivedAt - selected.sellBook.receivedAt);
    if (plan.netBps.lt(input.config.minNetBps)) {
      recordReject(
        rejectionReason(current.event, direction, current.execAt, 'below_min_net_at_execution'),
      );
      return;
    }
    const buyVenue = state.venues[current.buyVenueId]!;
    const sellVenue = state.venues[current.sellVenueId]!;
    const failLeg = input.config.failLeg ?? null;
    let status: BacktestBatchStatus = 'filled';
    if (failLeg === 'buy') {
      status = 'buy_leg_failed';
      const accounting = applySell(sellVenue, current.event.base, plan.soldBase, plan.sellNetQuote);
      plan.costBasisSoldUsd = accounting.costBasisRemovedUsd;
      plan.realizedPnlUsd = accounting.realizedPnlUsd;
      realizedPnlUsd = realizedPnlUsd.plus(accounting.realizedPnlUsd);
    } else if (failLeg === 'sell') {
      status = 'sell_leg_failed';
      applyBuy(buyVenue, current.event.base, plan);
      plan.residualBase = plan.buyNetBase;
    } else {
      const accounting = applySell(sellVenue, current.event.base, plan.soldBase, plan.sellNetQuote);
      plan.costBasisSoldUsd = accounting.costBasisRemovedUsd;
      plan.realizedPnlUsd = accounting.realizedPnlUsd;
      applyBuy(buyVenue, current.event.base, plan);
      realizedPnlUsd = realizedPnlUsd.plus(accounting.realizedPnlUsd);
    }
    recordPoint('batch', current.execAt, batches.length + 1);
    const buyMark = lastMark.venues[current.buyVenueId]?.positions[current.event.base];
    const residualExposureUsd = buyMark?.markUsd ?? ZERO;
    batches.push({
      ...plan,
      batchId: batches.length + 1,
      candidateKey: current.event.candidateKey,
      identityKey: current.event.identityKey,
      base: current.event.base,
      status,
      signalAt: current.event.observedAt,
      executedAt: current.execAt,
      buyBookVenueId: current.buyVenueId,
      sellBookVenueId: current.sellVenueId,
      residualExposureUsd,
      oneLegRisk: status !== 'filled',
    });
  };
  for (const event of events) {
    if (event.observedAt < input.startAt || event.observedAt > input.endAt) continue;
    if (event.observedAt + input.config.executionLatencyMs > input.endAt) continue;
    if (pending && event.observedAt < pending.execAt) {
      recordReject(
        rejectionReason(
          event,
          `${event.buyVenueId}->${event.sellVenueId}`,
          event.observedAt,
          'batch_in_progress',
        ),
      );
      continue;
    }
    if (pending && event.observedAt >= pending.execAt) executePending();
    const invalid = validateDecisionBooks(event, input.config);
    if (invalid) {
      recordReject(
        rejectionReason(
          event,
          `${event.buyVenueId}->${event.sellVenueId}`,
          event.observedAt,
          invalid,
        ),
      );
      continue;
    }
    const directions: Array<[string, string]> = [
      [event.buyVenueId, event.sellVenueId],
      [event.sellVenueId, event.buyVenueId],
    ];
    let best: { buyVenueId: string; sellVenueId: string; plan: DirectionPlan } | null = null;
    let bestFailure: string | null = null;
    for (const [buyVenueId, sellVenueId] of directions) {
      if (allowed && !allowed.has(directionKey(event.identityKey, buyVenueId, sellVenueId)))
        continue;
      directionSamples += 1;
      const buyBook = event.books[buyVenueId];
      const sellBook = event.books[sellVenueId];
      if (!buyBook || !sellBook) {
        bestFailure ??= 'missing_venue_book';
        continue;
      }
      try {
        const plan = planDirection({
          event,
          buyVenueId,
          sellVenueId,
          buyBook,
          sellBook,
          state,
          markets: marketMap,
          equityUsd: currentEquityUsd,
          config: input.config,
        });
        if (plan.netBps.gte(input.config.minNetBps) && (!best || plan.netBps.gt(best.plan.netBps)))
          best = { buyVenueId, sellVenueId, plan };
        if (plan.netBps.lt(input.config.minNetBps)) bestFailure ??= 'below_min_net';
      } catch (error) {
        bestFailure ??= error instanceof PlanFailureError ? error.reason : 'plan_failed';
      }
    }
    if (!best) {
      recordReject(
        rejectionReason(
          event,
          `${event.buyVenueId}->${event.sellVenueId}`,
          event.observedAt,
          bestFailure ?? 'no_direction',
        ),
      );
      continue;
    }
    pending = {
      event,
      buyVenueId: best.buyVenueId,
      sellVenueId: best.sellVenueId,
      execAt: event.observedAt + input.config.executionLatencyMs,
    };
    if (pending.execAt <= event.observedAt) executePending();
  }
  executePending();
  if (input.endAt > input.startAt) recordPoint('final', input.endAt, null);
  const finalMark = markPortfolio({
    state,
    at: input.endAt,
    history,
    feeTable,
    maxAgeMs: input.config.markMaxAgeMs,
  });
  const filtered = events.filter(
    (event) => event.observedAt >= input.startAt && event.observedAt <= input.endAt,
  );
  return {
    name: input.name,
    initialEquityUsd: input.initialCapitalUsd,
    eventsEvaluated: filtered.length,
    directionSamples,
    batches,
    rejections,
    rejectionReasons,
    equityCurve,
    finalMark,
    finalEquityUsd: finalMark.equityUsd,
    netPnlUsd: finalMark.equityUsd.minus(input.initialCapitalUsd),
    realizedPnlUsd,
    unrealizedPnlUsd: finalMark.inventoryMarkUsd.minus(finalMark.costBasisUsd),
    maxDrawdownUsd,
    oneLegRiskCount: batches.filter((batch) => batch.oneLegRisk).length,
    independentEpisodes: summarizeIndependentEpisodes({
      events: filtered,
      minNetBps: input.config.minNetBps,
      gapMs: input.config.episodeGapMs,
    }),
  };
}

export function buildHoldBaseline(input: {
  name: string;
  initialState: PortfolioState;
  history: readonly CandidateEvent[];
  markets?: readonly CandidateMarket[];
  at: readonly number[];
  initialCapitalUsd: Decimal;
  markMaxAgeMs: number;
}): HoldBaselineResult {
  const state = cloneState(input.initialState);
  const history = buildBookHistory(input.history);
  const feeTable = buildFeeTable(input.history);
  const timestamps = [...new Set(input.at)].sort((left, right) => left - right);
  const points: HoldBaselinePoint[] = [];
  let peak = input.initialCapitalUsd;
  let maxDrawdown = ZERO;
  for (const at of timestamps) {
    const mark = markPortfolio({ state, at, history, feeTable, maxAgeMs: input.markMaxAgeMs });
    peak = Decimal.max(peak, mark.equityUsd);
    const drawdown = Decimal.max(ZERO, peak.minus(mark.equityUsd));
    maxDrawdown = Decimal.max(maxDrawdown, drawdown);
    points.push({
      ...mark,
      initialCapitalUsd: input.initialCapitalUsd,
      totalPnlUsd: mark.equityUsd.minus(input.initialCapitalUsd),
      drawdownUsd: drawdown,
    });
  }
  const final = points[points.length - 1];
  return {
    name: input.name,
    initialCapitalUsd: input.initialCapitalUsd,
    points,
    finalEquityUsd: final?.equityUsd ?? input.initialCapitalUsd,
    netPnlUsd: final?.totalPnlUsd ?? ZERO,
    maxDrawdownUsd: maxDrawdown,
  };
}

export function compareStrategyToHold(
  strategyPoints: readonly BacktestEquityPoint[],
  holdPoints: readonly HoldBaselinePoint[],
): ComparisonResult {
  const holdByAt = new Map<number, HoldBaselinePoint>();
  for (const point of holdPoints) holdByAt.set(point.at, point);
  const missingTimestamps: number[] = [];
  const points: ComparisonPoint[] = [];
  for (const strategy of strategyPoints) {
    const hold = holdByAt.get(strategy.at);
    if (!hold) {
      missingTimestamps.push(strategy.at);
      continue;
    }
    const strategyPnlUsd = strategy.equityUsd.minus(strategy.initialCapitalUsd);
    points.push({
      at: strategy.at,
      strategyEquityUsd: strategy.equityUsd,
      holdEquityUsd: hold.equityUsd,
      strategyPnlUsd,
      holdPnlUsd: hold.totalPnlUsd,
      deltaUsd: strategyPnlUsd.minus(hold.totalPnlUsd),
    });
  }
  return {
    points,
    complete: missingTimestamps.length === 0 && strategyPoints.length > 0,
    missingTimestamps,
  };
}
export function determineCandidatePoolVerdict(input: {
  trainIndependentEpisodes: number;
  testIndependentEpisodes: number;
  minIndependentEpisodes: number;
  trainFilledBatches: number;
  testFilledBatches: number;
  trainNetPnlUsd: Decimal;
  testNetPnlUsd: Decimal;
  testDeltaVsHoldUsd: Decimal;
  metadataComplete: boolean;
  strictExecutionEvidence: boolean;
  oneLegStressPassed: boolean;
  upperBoundEpisodeCount: number;
}): VerdictDecision {
  const reasons: string[] = [];
  if (
    input.trainIndependentEpisodes < input.minIndependentEpisodes ||
    input.testIndependentEpisodes < input.minIndependentEpisodes
  ) {
    reasons.push('insufficient_independent_episodes');
    return { verdict: 'SAMPLE_INSUFFICIENT', reasons };
  }
  if (!input.metadataComplete) reasons.push('market_metadata_incomplete');
  if (!input.strictExecutionEvidence) reasons.push('public_l2_upper_bound_only');
  if (!input.oneLegStressPassed) reasons.push('one_leg_stress_failed');
  if (reasons.length > 0)
    return {
      verdict: input.upperBoundEpisodeCount > 0 ? 'OBSERVED_UPPER_BOUND' : 'SAMPLE_INSUFFICIENT',
      reasons,
    };
  if (input.trainFilledBatches < 1 || input.testFilledBatches < 1)
    return {
      verdict: input.upperBoundEpisodeCount > 0 ? 'OBSERVED_UPPER_BOUND' : 'SAMPLE_INSUFFICIENT',
      reasons: ['insufficient_filled_batches'],
    };
  if (input.trainNetPnlUsd.gt(0) && input.testNetPnlUsd.gt(0) && input.testDeltaVsHoldUsd.gt(0))
    return { verdict: 'STRICT_POSITIVE', reasons: [] };
  return { verdict: 'NEGATIVE', reasons: ['train_test_or_hold_delta_not_positive'] };
}

export function decimalJson(value: Decimal | null, digits = 10): number | null {
  if (value === null) return null;
  const parsed = Number(value.toFixed(digits));
  return Object.is(parsed, -0) ? 0 : parsed;
}
