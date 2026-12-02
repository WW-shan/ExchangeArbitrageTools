import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { Decimal, TEN_THOUSAND, canonicalMarketForEvaluation, floorToStep } from '@arb/core';
import { makerMarketKey, parseMarketMetadataBundle } from './lib/maker-queue.js';
import {
  commonTakerOrderConstraint,
  fitTakerQuantity,
  liquidateTakerTerminalInventory,
  requireTakerOrderConstraint,
  type TakerOrderConstraint,
} from './lib/taker-replay-audit.js';
import {
  claimTakerExecutionOpportunity,
  takerBuyQuoteBudget,
  takerExecutionNetBps,
  takerExecutionOpportunityKey,
  type TakerExecutionTradeActivity,
} from './lib/taker-fill-budget.js';
import { type BookLevel, type TickBook } from './lib/tick-backtest.js';
import { STRICT_MIN_SPLIT_MS, STRICT_MIN_TRADES_PER_SPLIT } from './replay-new-candidate-pool.js';

export type Json = Record<string, any>;
export type FunnelStatus = 'STRUCTURAL_PASS' | 'FAIL' | 'UNKNOWN' | 'INSUFFICIENT_SAMPLE';
type RawLevel = [string, string];

export interface RawBook {
  id: number;
  venueId: string;
  exchangeSymbol: string;
  fetchedAt: number;
  bids: RawLevel[];
  asks: RawLevel[];
  topBid: Decimal | null;
  topAsk: Decimal | null;
}

export interface VenueCoverage {
  venueId: string;
  totalRows: number;
  validRows: number;
  errorRows: number;
  nonWebsocketRows: number;
  firstAt: number | null;
  lastAt: number | null;
}

export interface CoverageWindow {
  startAt: number;
  endAt: number;
  durationMs: number;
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

export interface DepthWalk {
  baseAmount: Decimal;
  quoteAmount: Decimal;
  levelsConsumed: number;
  filled: boolean;
}

export interface DepthProbeResult {
  ok: boolean;
  reason:
    | 'empty_buy_book'
    | 'empty_sell_book'
    | 'insufficient_buy_depth'
    | 'insufficient_sell_depth'
    | 'below_net_threshold'
    | null;
  baseAmount: Decimal;
  buyQuoteUsd: Decimal;
  sellQuoteUsd: Decimal;
  grossBps: Decimal | null;
  netBps: Decimal | null;
  buyLevelsConsumed: number;
  sellLevelsConsumed: number;
}

export interface ConstraintClassification {
  ok: boolean;
  quantity: Decimal | null;
  reason:
    | 'below_amount_step'
    | 'below_min_amount'
    | 'below_min_notional'
    | 'below_order_constraints'
    | null;
}

export interface StageCounts {
  grossSignalEvents: number;
  netPositiveEvents: number;
  constraintOrderableEvents: number;
  orderableEvents: number;
  dedupFillEvents: number;
  completeFillEvents: number;
  liquidationComplete: boolean;
}

export interface FunnelVerdict {
  status: FunnelStatus;
  reasons: string[];
}

export interface FunnelConfig {
  datasets: string[];
  rootDir: string;
  outDir: string;
  venues: string[];
  latencyMs: number;
  maxBookAgeMs: number;
  depth: number;
  tradeNotionalUsd: Decimal;
  initialUsdt: Decimal;
  initialBaseUsd: Decimal;
  minGrossBps: Decimal;
  minNetBps: Decimal;
  fees: Readonly<Record<string, Decimal>>;
  minWindowMs: number;
  minCompleteFills: number;
  snapshotDir: string;
  snapshotStartAt: number | null;
  snapshotEndAt: number | null;
}

export interface RejectionCounter {
  [reason: string]: number;
}

export interface DirectionFunnel {
  direction: string;
  buyVenueId: string;
  sellVenueId: string;
  triggerEvaluations: number;
  referenceMissing: number;
  grossSignalEvents: number;
  grossSignalMeanBps: number | null;
  grossSignalMaxBps: number | null;
  netProbeAttempts: number;
  netPositiveEvents: number;
  netPositiveMeanBps: number | null;
  constraintOrderableEvents: number;
  orderableEvents: number;
  dedupFillEvents: number;
  completeFillEvents: number;
  actualNetMeanBps: number | null;
  actualCashFlowUsd: number;
  rejections: RejectionCounter;
}

export interface TradePrefix {
  times: number[];
  buyCounts: number[];
  sellCounts: number[];
  buyQuantities: Decimal[];
  sellQuantities: Decimal[];
}

export interface TradeActivity {
  buyVenueBuyAggressorCount: number;
  sellVenueSellAggressorCount: number;
  buyVenueBuyAggressorBaseQty: Decimal;
  sellVenueSellAggressorBaseQty: Decimal;
}

export interface CoinFunnelResult {
  dataset: string;
  base: string;
  symbol: string;
  status: FunnelStatus;
  reasons: string[];
  unknown: string[];
  window: {
    startAt: number | null;
    endAt: number | null;
    durationMs: number;
    startIso: string | null;
    endIso: string | null;
  };
  coverage: VenueCoverage[];
  metadata: {
    ok: boolean;
    issues: string[];
    constraints: Record<
      string,
      { amountStep: string; minAmount: string | null; minNotional: string | null }
    >;
  };
  stages: StageCounts;
  directions: DirectionFunnel[];
  initial: {
    ok: boolean;
    venueState: Record<string, Record<string, string | number | null>>;
    initialNavUsd: number | null;
  };
  inventory: {
    actualDirectionCount: number;
    twoWay: boolean;
    recyclable: boolean;
    minimumBalances: Record<string, { minUsdtUsd: number | null; minBaseQty: string | null }>;
    finalBaseQty: Record<string, string>;
    directionSequence: string[];
  };
  liquidation: {
    complete: boolean;
    residualBaseQty: string | null;
    grossProceedsUsd: number | null;
    feeUsd: number | null;
    strategyPnlUsd: number | null;
    cashConservation: {
      expectedFinalCashUsd: string | null;
      actualFinalCashUsd: string | null;
      differenceUsd: string | null;
      balanced: boolean | null;
    };
    venues: Record<string, unknown>;
  };
  sample: {
    durationMs: number;
    durationReady: boolean;
    completeFills: number;
    fillReady: boolean;
    sampleReady: boolean;
    firstHalf: { durationMs: number; completeFills: number };
    secondHalf: { durationMs: number; completeFills: number };
    splitPreviewReady: boolean;
  };
  rejections: RejectionCounter;
  topFailureReasons: Array<{ reason: string; count: number }>;
}

export interface DatasetSummary {
  dataset: string;
  db: string;
  tradesDb: string;
  metadataPath: string;
  coins: number;
  statusCounts: Record<FunnelStatus, number>;
  coinsWithGrossSignal: number;
  coinsWithNetPositive: number;
  coinsWithConstraintOrderable: number;
  coinsWithOrderable: number;
  coinsWithDedupFill: number;
  coinsWithCompleteFill: number;
  coinsWithCompleteLiquidation: number;
  totalGrossSignalEvents: number;
  totalNetPositiveEvents: number;
  totalConstraintOrderableEvents: number;
  totalOrderableEvents: number;
  totalDedupFillEvents: number;
  totalCompleteFillEvents: number;
  durationReadyCoins: number;
  fillReadyCoins: number;
  sampleReadyCoins: number;
}

export const FUNNEL_REJECTION_REASONS = [
  'no_reference_book',
  'stale_reference_book',
  'empty_gross_book',
  'execution_book_missing',
  'execution_book_stale',
  'execution_gap_exceeded',
  'empty_execution_book',
  'insufficient_buy_depth',
  'insufficient_sell_depth',
  'below_net_threshold',
  'below_amount_step',
  'below_min_amount',
  'below_min_notional',
  'below_order_constraints_after_inventory',
  'buy_venue_no_usdt',
  'sell_venue_no_base',
  'buy_venue_no_depth',
  'sell_venue_no_depth',
  'actual_below_executable_net',
  'duplicate_execution_opportunity',
  'matched_zero',
] as const;

export function emptyRejections(): RejectionCounter {
  return Object.fromEntries(FUNNEL_REJECTION_REASONS.map((reason) => [reason, 0]));
}

function increment(rejections: RejectionCounter, reason: string): void {
  rejections[reason] = (rejections[reason] ?? 0) + 1;
}
export function decimalJson(value: Decimal): string {
  if (!value.isFinite()) throw new Error('cannot serialize a non-finite Decimal');
  return value.toFixed();
}

export function numberJson(value: Decimal, digits = 12): number {
  const parsed = Number(value.toFixed(digits));
  return Object.is(parsed, -0) ? 0 : parsed;
}

function meanDecimal(values: readonly Decimal[]): Decimal | null {
  if (values.length === 0) return null;
  return values.reduce((sum, value) => sum.plus(value), new Decimal(0)).div(values.length);
}

function maxDecimal(values: readonly Decimal[]): Decimal | null {
  if (values.length === 0) return null;
  return values.reduce((best, value) => (value.gt(best) ? value : best), values[0]!);
}
function readJson(path: string): Json {
  return JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, '')) as Json;
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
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
function csvCell(value: unknown): string {
  const text = value === null || value === undefined ? '' : String(value);
  const quote = String.fromCharCode(34);
  if (
    text.includes(quote) ||
    text.includes(',') ||
    text.includes(String.fromCharCode(10)) ||
    text.includes(String.fromCharCode(13))
  ) {
    return quote + text.replaceAll(quote, quote + quote) + quote;
  }
  return text;
}

export function computeCoverageWindow(
  coverage: readonly Pick<VenueCoverage, 'venueId' | 'firstAt' | 'lastAt'>[],
  venues: readonly string[],
  requestedWindow?: { startAt: number; endAt: number },
): CoverageWindow | null {
  if (venues.length < 2) return null;
  const byVenue = new Map(coverage.map((row) => [row.venueId, row]));
  let startAt = Number.NEGATIVE_INFINITY;
  let endAt = Number.POSITIVE_INFINITY;
  for (const venueId of venues) {
    const row = byVenue.get(venueId);
    if (row === undefined || row.firstAt === null || row.lastAt === null) return null;
    startAt = Math.max(startAt, row.firstAt);
    endAt = Math.min(endAt, row.lastAt);
  }
  if (!Number.isFinite(startAt) || !Number.isFinite(endAt) || endAt <= startAt) return null;
  if (requestedWindow !== undefined) {
    if (
      !Number.isInteger(requestedWindow.startAt) ||
      !Number.isInteger(requestedWindow.endAt) ||
      requestedWindow.endAt <= requestedWindow.startAt ||
      requestedWindow.startAt < startAt ||
      requestedWindow.endAt > endAt
    ) {
      return null;
    }
    return {
      startAt: requestedWindow.startAt,
      endAt: requestedWindow.endAt,
      durationMs: requestedWindow.endAt - requestedWindow.startAt,
    };
  }
  return { startAt, endAt, durationMs: endAt - startAt };
}

export function parseRawLevels(raw: unknown, label: string): RawLevel[] {
  if (!Array.isArray(raw) || raw.length === 0)
    throw new Error(label + ' must be a non-empty array');
  const levels: RawLevel[] = [];
  for (const entry of raw) {
    if (!Array.isArray(entry) || entry.length < 2) throw new Error(label + ' has an invalid level');
    levels.push([String(entry[0]), String(entry[1])]);
  }
  return levels;
}

export function rawTopPrice(levels: readonly RawLevel[]): Decimal | null {
  const best = levels[0];
  if (best === undefined) return null;
  const price = new Decimal(best[0]);
  const amount = new Decimal(best[1]);
  if (!price.isFinite() || price.lte(0) || !amount.isFinite() || amount.lte(0)) return null;
  return price;
}
export function walkRawBuyAsks(asks: readonly RawLevel[], maxQuoteUsd: Decimal): DepthWalk {
  if (!maxQuoteUsd.isFinite() || maxQuoteUsd.lte(0)) {
    return {
      baseAmount: new Decimal(0),
      quoteAmount: new Decimal(0),
      levelsConsumed: 0,
      filled: false,
    };
  }
  let remainingQuote = maxQuoteUsd;
  let baseAmount = new Decimal(0);
  let quoteAmount = new Decimal(0);
  let levelsConsumed = 0;
  for (const level of asks) {
    if (remainingQuote.lte(0)) break;
    const price = new Decimal(level[0]);
    const amount = new Decimal(level[1]);
    if (!price.isFinite() || price.lte(0) || !amount.isFinite() || amount.lte(0)) break;
    const levelQuote = price.mul(amount);
    const spend = remainingQuote.lt(levelQuote) ? remainingQuote : levelQuote;
    baseAmount = baseAmount.plus(spend.div(price));
    quoteAmount = quoteAmount.plus(spend);
    remainingQuote = remainingQuote.minus(spend);
    levelsConsumed += 1;
  }
  return { baseAmount, quoteAmount, levelsConsumed, filled: remainingQuote.lte(0) };
}

export function walkRawSellBids(bids: readonly RawLevel[], requestedBase: Decimal): DepthWalk {
  if (!requestedBase.isFinite() || requestedBase.lte(0)) {
    return {
      baseAmount: new Decimal(0),
      quoteAmount: new Decimal(0),
      levelsConsumed: 0,
      filled: false,
    };
  }
  let remainingBase = requestedBase;
  let baseAmount = new Decimal(0);
  let quoteAmount = new Decimal(0);
  let levelsConsumed = 0;
  for (const level of bids) {
    if (remainingBase.lte(0)) break;
    const price = new Decimal(level[0]);
    const amount = new Decimal(level[1]);
    if (!price.isFinite() || price.lte(0) || !amount.isFinite() || amount.lte(0)) break;
    const take = remainingBase.lt(amount) ? remainingBase : amount;
    baseAmount = baseAmount.plus(take);
    quoteAmount = quoteAmount.plus(take.mul(price));
    remainingBase = remainingBase.minus(take);
    levelsConsumed += 1;
  }
  return { baseAmount, quoteAmount, levelsConsumed, filled: remainingBase.lte(0) };
}
export function walkRawBuyBaseWithinQuote(
  asks: readonly RawLevel[],
  requestedBase: Decimal,
  maxQuoteUsd: Decimal,
): DepthWalk {
  if (!requestedBase.isFinite() || requestedBase.lte(0)) {
    return {
      baseAmount: new Decimal(0),
      quoteAmount: new Decimal(0),
      levelsConsumed: 0,
      filled: false,
    };
  }
  let remainingBase = requestedBase;
  let remainingQuote = maxQuoteUsd;
  let baseAmount = new Decimal(0);
  let quoteAmount = new Decimal(0);
  let levelsConsumed = 0;
  for (const level of asks) {
    if (remainingBase.lte(0) || remainingQuote.lte(0)) break;
    const price = new Decimal(level[0]);
    const amount = new Decimal(level[1]);
    if (!price.isFinite() || price.lte(0) || !amount.isFinite() || amount.lte(0)) break;
    let take = remainingBase.lt(amount) ? remainingBase : amount;
    let spend = take.mul(price);
    if (spend.gte(remainingQuote)) {
      spend = remainingQuote;
      take = spend.div(price);
      if (take.gt(remainingBase)) take = remainingBase;
    }
    if (take.lte(0)) break;
    baseAmount = baseAmount.plus(take);
    quoteAmount = quoteAmount.plus(spend);
    remainingBase = remainingBase.minus(take);
    remainingQuote = remainingQuote.minus(spend);
    levelsConsumed += 1;
  }
  return {
    baseAmount,
    quoteAmount,
    levelsConsumed,
    filled: remainingBase.lte(0) && quoteAmount.lte(maxQuoteUsd),
  };
}

export function evaluateDepthProbe(input: {
  buyBook: Pick<RawBook, 'bids' | 'asks'>;
  sellBook: Pick<RawBook, 'bids' | 'asks'>;
  requestedQuoteUsd: Decimal;
  buyFeeBps: Decimal;
  sellFeeBps: Decimal;
  minNetBps: Decimal;
}): DepthProbeResult {
  const empty = (reason: DepthProbeResult['reason']): DepthProbeResult => ({
    ok: false,
    reason,
    baseAmount: new Decimal(0),
    buyQuoteUsd: new Decimal(0),
    sellQuoteUsd: new Decimal(0),
    grossBps: null,
    netBps: null,
    buyLevelsConsumed: 0,
    sellLevelsConsumed: 0,
  });
  if (input.buyBook.asks.length === 0) return empty('empty_buy_book');
  if (input.sellBook.bids.length === 0) return empty('empty_sell_book');
  const buy = walkRawBuyAsks(input.buyBook.asks, input.requestedQuoteUsd);
  if (!buy.filled || buy.baseAmount.lte(0)) return empty('insufficient_buy_depth');
  const sell = walkRawSellBids(input.sellBook.bids, buy.baseAmount);
  if (!sell.filled || sell.baseAmount.lt(buy.baseAmount)) return empty('insufficient_sell_depth');
  const buyFee = buy.quoteAmount.mul(input.buyFeeBps).div(TEN_THOUSAND);
  const sellFee = sell.quoteAmount.mul(input.sellFeeBps).div(TEN_THOUSAND);
  const netQuote = sell.quoteAmount.minus(sellFee).minus(buy.quoteAmount).minus(buyFee);
  const grossBps = sell.quoteAmount.minus(buy.quoteAmount).div(buy.quoteAmount).mul(TEN_THOUSAND);
  const netBps = netQuote.div(buy.quoteAmount).mul(TEN_THOUSAND);
  const passes = netBps.isFinite() && input.minNetBps.isFinite() && netBps.gt(input.minNetBps);
  return {
    ok: passes,
    reason: passes ? null : 'below_net_threshold',
    baseAmount: buy.baseAmount,
    buyQuoteUsd: buy.quoteAmount,
    sellQuoteUsd: sell.quoteAmount,
    grossBps,
    netBps,
    buyLevelsConsumed: buy.levelsConsumed,
    sellLevelsConsumed: sell.levelsConsumed,
  };
}
export function classifyOrderConstraint(input: {
  targetBase: Decimal;
  constraint: TakerOrderConstraint;
  referencePrice: Decimal;
}): ConstraintClassification {
  if (!input.targetBase.isFinite() || input.targetBase.lte(0)) {
    return { ok: false, quantity: null, reason: 'below_amount_step' };
  }
  const quantity = fitTakerQuantity(
    input.targetBase,
    input.targetBase,
    input.constraint,
    input.referencePrice,
  );
  if (quantity !== null) return { ok: true, quantity, reason: null };
  const floored = floorToStep(input.targetBase, input.constraint.amountStep);
  if (floored.lte(0)) return { ok: false, quantity: null, reason: 'below_amount_step' };
  if (input.constraint.minAmount !== null && floored.lt(input.constraint.minAmount)) {
    return { ok: false, quantity: null, reason: 'below_min_amount' };
  }
  if (
    input.constraint.minNotional !== null &&
    floored.mul(input.referencePrice).lt(input.constraint.minNotional)
  ) {
    return { ok: false, quantity: null, reason: 'below_min_notional' };
  }
  return { ok: false, quantity: null, reason: 'below_order_constraints' };
}

export function deriveFunnelVerdict(input: {
  stages: StageCounts;
  actualDirectionCount: number;
  sampleReady: boolean;
  unknown: readonly string[];
}): FunnelVerdict {
  if (input.unknown.length > 0) return { status: 'UNKNOWN', reasons: ['UNKNOWN_PRESENT'] };
  const reasons: string[] = [];
  if (input.stages.grossSignalEvents === 0) reasons.push('NO_GROSS_SIGNAL');
  if (input.stages.grossSignalEvents > 0 && input.stages.netPositiveEvents === 0) {
    reasons.push('NO_250MS_NET_POSITIVE');
  }
  if (input.stages.netPositiveEvents > 0 && input.stages.orderableEvents === 0) {
    reasons.push('NO_BOTH_LEGS_ORDERABLE');
  }
  if (input.stages.orderableEvents > 0 && input.stages.dedupFillEvents === 0) {
    reasons.push('NO_DEDUP_FILL');
  }
  if (input.stages.dedupFillEvents > 0 && input.stages.completeFillEvents === 0) {
    reasons.push('NO_COMPLETE_FILL');
  }
  if (input.stages.dedupFillEvents > 0 && !input.stages.liquidationComplete) {
    reasons.push('LIQUIDATION_INCOMPLETE');
  }
  if (input.stages.completeFillEvents > 0 && input.actualDirectionCount < 2) {
    reasons.push('ONE_WAY_ONLY');
  }
  if (reasons.length > 0) return { status: 'FAIL', reasons };
  if (!input.sampleReady) {
    return { status: 'INSUFFICIENT_SAMPLE', reasons: ['SAMPLE_BELOW_30M_OR_50_FILL'] };
  }
  return { status: 'STRUCTURAL_PASS', reasons: [] };
}

export function rankCoinResults(results: readonly CoinFunnelResult[]): CoinFunnelResult[] {
  const statusRank: Record<FunnelStatus, number> = {
    STRUCTURAL_PASS: 0,
    INSUFFICIENT_SAMPLE: 1,
    FAIL: 2,
    UNKNOWN: 3,
  };
  const stageRank = (result: CoinFunnelResult): number => {
    if (
      result.stages.completeFillEvents > 0 &&
      result.stages.liquidationComplete &&
      result.inventory.actualDirectionCount >= 2
    ) {
      return 5;
    }
    if (result.stages.dedupFillEvents > 0) return 4;
    if (result.stages.orderableEvents > 0) return 3;
    if (result.stages.netPositiveEvents > 0) return 2;
    if (result.stages.grossSignalEvents > 0) return 1;
    return 0;
  };
  return [...results].sort((left, right) => {
    const stageDiff = stageRank(right) - stageRank(left);
    if (stageDiff !== 0) return stageDiff;
    const directionDiff =
      right.inventory.actualDirectionCount - left.inventory.actualDirectionCount;
    if (directionDiff !== 0) return directionDiff;
    const completeFillDiff = right.stages.completeFillEvents - left.stages.completeFillEvents;
    if (completeFillDiff !== 0) return completeFillDiff;
    const dedupFillDiff = right.stages.dedupFillEvents - left.stages.dedupFillEvents;
    if (dedupFillDiff !== 0) return dedupFillDiff;
    const statusDiff = statusRank[left.status] - statusRank[right.status];
    if (statusDiff !== 0) return statusDiff;
    const orderableDiff = right.stages.orderableEvents - left.stages.orderableEvents;
    if (orderableDiff !== 0) return orderableDiff;
    const netDiff = right.stages.netPositiveEvents - left.stages.netPositiveEvents;
    if (netDiff !== 0) return netDiff;
    const grossDiff = right.stages.grossSignalEvents - left.stages.grossSignalEvents;
    if (grossDiff !== 0) return grossDiff;
    return (left.dataset + ':' + left.base).localeCompare(right.dataset + ':' + right.base);
  });
}

function loadCoverage(dbPath: string, venueId: string, symbol: string): VenueCoverage {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 15000');
    const row = db
      .prepare(
        `SELECT COUNT(*) AS total_rows,
                SUM(CASE WHEN source = 'websocket' AND (error IS NULL OR TRIM(error) = '') THEN 1 ELSE 0 END) AS valid_rows,
                SUM(CASE WHEN error IS NOT NULL AND TRIM(error) <> '' THEN 1 ELSE 0 END) AS error_rows,
                SUM(CASE WHEN source IS NULL OR TRIM(source) <> 'websocket' THEN 1 ELSE 0 END) AS non_ws_rows,
                MIN(CASE WHEN source = 'websocket' AND (error IS NULL OR TRIM(error) = '') THEN fetched_at END) AS first_at,
                MAX(CASE WHEN source = 'websocket' AND (error IS NULL OR TRIM(error) = '') THEN fetched_at END) AS last_at
         FROM tick_books WHERE venue_id = ? AND unified_symbol = ?`,
      )
      .get(venueId, symbol) as Json;
    return {
      venueId,
      totalRows: Number(row.total_rows ?? 0),
      validRows: Number(row.valid_rows ?? 0),
      errorRows: Number(row.error_rows ?? 0),
      nonWebsocketRows: Number(row.non_ws_rows ?? 0),
      firstAt: row.first_at === null || row.first_at === undefined ? null : Number(row.first_at),
      lastAt: row.last_at === null || row.last_at === undefined ? null : Number(row.last_at),
    };
  } finally {
    db.close();
  }
}

function loadTradePrefix(
  tradesDbPath: string,
  venueId: string,
  exchangeSymbol: string,
): TradePrefix {
  const prefix: TradePrefix = {
    times: [],
    buyCounts: [],
    sellCounts: [],
    buyQuantities: [],
    sellQuantities: [],
  };
  if (!existsSync(tradesDbPath)) return prefix;
  const db = new DatabaseSync(tradesDbPath, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 15000');
    const rows = db
      .prepare(
        `SELECT local_received_at, price, amount, aggressor_side
         FROM public_trades
         WHERE venue_id = ? AND exchange_symbol = ?
         ORDER BY local_received_at, id`,
      )
      .all(venueId, exchangeSymbol) as Json[];
    let buyCount = 0;
    let sellCount = 0;
    let buyQuantity = new Decimal(0);
    let sellQuantity = new Decimal(0);
    for (const row of rows) {
      const side = String(row.aggressor_side ?? '')
        .trim()
        .toLowerCase();
      if (side !== 'buy' && side !== 'sell') continue;
      const quantity = new Decimal(String(row.amount));
      if (!quantity.isFinite() || quantity.lte(0)) continue;
      if (side === 'buy') {
        buyCount += 1;
        buyQuantity = buyQuantity.plus(quantity);
      } else {
        sellCount += 1;
        sellQuantity = sellQuantity.plus(quantity);
      }
      prefix.times.push(Number(row.local_received_at));
      prefix.buyCounts.push(buyCount);
      prefix.sellCounts.push(sellCount);
      prefix.buyQuantities.push(buyQuantity);
      prefix.sellQuantities.push(sellQuantity);
    }
    return prefix;
  } finally {
    db.close();
  }
}

function tradeActivityAt(prefix: TradePrefix, at: number): TradeActivity {
  let low = 0;
  let high = prefix.times.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (prefix.times[middle]! <= at) low = middle + 1;
    else high = middle;
  }
  const index = low - 1;
  if (index < 0) {
    return {
      buyVenueBuyAggressorCount: 0,
      sellVenueSellAggressorCount: 0,
      buyVenueBuyAggressorBaseQty: new Decimal(0),
      sellVenueSellAggressorBaseQty: new Decimal(0),
    };
  }
  return {
    buyVenueBuyAggressorCount: prefix.buyCounts[index]!,
    sellVenueSellAggressorCount: prefix.sellCounts[index]!,
    buyVenueBuyAggressorBaseQty: prefix.buyQuantities[index]!,
    sellVenueSellAggressorBaseQty: prefix.sellQuantities[index]!,
  };
}

function tradeProvenance(tradesDbPath: string, venueId: string, exchangeSymbol: string): boolean {
  if (!existsSync(tradesDbPath)) return false;
  const db = new DatabaseSync(tradesDbPath, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 15000');
    const row = db
      .prepare(
        `SELECT COUNT(*) AS n FROM public_trade_stream_events
         WHERE event = 'watch_started' AND venue_id = ? AND exchange_symbol = ?`,
      )
      .get(venueId, exchangeSymbol) as Json;
    return Number(row.n ?? 0) > 0;
  } finally {
    db.close();
  }
}

interface VenueState {
  usdt: Decimal;
  base: Decimal;
  initialBase: Decimal;
  lastMid: Decimal;
  minUsdt: Decimal;
  minBase: Decimal;
}

interface PendingSignal {
  executionAt: number;
  triggerAt: number;
  triggerId: number;
  buyVenueId: string;
  sellVenueId: string;
  direction: string;
  signalGrossBps: Decimal;
}

interface MutableDirectionAudit {
  buyVenueId: string;
  sellVenueId: string;
  triggerEvaluations: number;
  referenceMissing: number;
  grossSignalBps: Decimal[];
  netProbeAttempts: number;
  netPositiveBps: Decimal[];
  constraintOrderableEvents: number;
  orderableEvents: number;
  dedupFillEvents: number;
  completeFillEvents: number;
  actualNetBps: Decimal[];
  actualCashFlowUsd: Decimal;
  rejections: RejectionCounter;
}

interface ReplayTrade {
  at: number;
  direction: string;
  complete: boolean;
  netBps: Decimal;
  cashFlowUsd: Decimal;
}

interface BookStream {
  venueId: string;
  db: DatabaseSync;
  iterator: IterableIterator<Record<string, unknown>>;
  currentBook: RawBook | null;
  done: boolean;
  invalidRows: number;
}

function parseBookRow(row: Json, depth: number): RawBook | null {
  const id = Number(row.id);
  const fetchedAt = Number(row.received_at);
  if (!Number.isInteger(id) || !Number.isInteger(fetchedAt)) return null;
  try {
    const bids = parseRawLevels(JSON.parse(String(row.bids_json)), 'bids').slice(0, depth);
    const asks = parseRawLevels(JSON.parse(String(row.asks_json)), 'asks').slice(0, depth);
    return {
      id,
      venueId: String(row.venue_id).trim().toLowerCase(),
      exchangeSymbol: String(row.exchange_symbol),
      fetchedAt,
      bids,
      asks,
      topBid: rawTopPrice(bids),
      topAsk: rawTopPrice(asks),
    };
  } catch {
    return null;
  }
}

function rawToBookLevels(levels: readonly RawLevel[]): BookLevel[] {
  return levels.map((level) => {
    const price = new Decimal(level[0]);
    const amount = new Decimal(level[1]);
    if (!price.isFinite() || price.lte(0) || !amount.isFinite() || amount.lte(0)) {
      throw new Error('invalid raw book level');
    }
    return { price, amount };
  });
}

function tickBookFromRaw(book: RawBook, symbol: string): TickBook {
  return {
    id: book.id,
    venueId: book.venueId,
    exchangeSymbol: book.exchangeSymbol,
    unifiedSymbol: symbol,
    fetchedAt: book.fetchedAt,
    bids: rawToBookLevels(book.bids),
    asks: rawToBookLevels(book.asks),
  };
}

function midPriceFromRaw(book: RawBook): Decimal | null {
  if (book.topBid === null || book.topAsk === null) return null;
  return book.topBid.plus(book.topAsk).div(2);
}

function createDirectionAudits(venues: readonly string[]): Map<string, MutableDirectionAudit> {
  const audits = new Map<string, MutableDirectionAudit>();
  for (const buyVenueId of venues) {
    for (const sellVenueId of venues) {
      if (buyVenueId === sellVenueId) continue;
      audits.set(buyVenueId + '->' + sellVenueId, {
        buyVenueId,
        sellVenueId,
        triggerEvaluations: 0,
        referenceMissing: 0,
        grossSignalBps: [],
        netProbeAttempts: 0,
        netPositiveBps: [],
        constraintOrderableEvents: 0,
        orderableEvents: 0,
        dedupFillEvents: 0,
        completeFillEvents: 0,
        actualNetBps: [],
        actualCashFlowUsd: new Decimal(0),
        rejections: emptyRejections(),
      });
    }
  }
  return audits;
}

function buildInitialStates(input: {
  symbol: string;
  venues: readonly string[];
  latest: ReadonlyMap<string, RawBook>;
  startAt: number;
  maxBookAgeMs: number;
  fees: Readonly<Record<string, Decimal>>;
  constraints: ReadonlyMap<string, TakerOrderConstraint>;
  initialUsdt: Decimal;
  initialBaseUsd: Decimal;
  unknown: string[];
}): {
  states: Map<string, VenueState>;
  venueState: Record<string, Record<string, string | number | null>>;
  initialNavUsd: Decimal;
  cashAfterInitialBuild: Decimal;
} {
  const states = new Map<string, VenueState>();
  const venueState: Record<string, Record<string, string | number | null>> = {};
  let initialNavUsd = new Decimal(0);
  for (const venueId of input.venues) {
    const markBook = input.latest.get(venueId);
    if (markBook === undefined || input.startAt - markBook.fetchedAt > input.maxBookAgeMs) {
      input.unknown.push('missing_initial_book:' + venueId);
      continue;
    }
    const mark = midPriceFromRaw(markBook);
    if (mark === null || mark.lte(0) || markBook.topAsk === null) {
      input.unknown.push('invalid_initial_mark:' + venueId);
      continue;
    }
    const feeBps = input.fees[venueId] ?? new Decimal(0);
    const constraint = input.constraints.get(venueId);
    if (constraint === undefined) {
      input.unknown.push('missing_constraint:' + venueId);
      continue;
    }
    const startingCashUsd = input.initialUsdt.plus(input.initialBaseUsd);
    const buildQuoteBudget = input.initialBaseUsd.mul(TEN_THOUSAND).div(TEN_THOUSAND.plus(feeBps));
    const rawBuild = walkRawBuyAsks(markBook.asks, buildQuoteBudget);
    const buildQuantity = fitTakerQuantity(
      rawBuild.baseAmount,
      rawBuild.baseAmount,
      constraint,
      markBook.topAsk,
    );
    if (buildQuantity === null) {
      input.unknown.push('initial_build_below_constraints:' + venueId);
      continue;
    }
    const build = walkRawBuyBaseWithinQuote(markBook.asks, buildQuantity, buildQuoteBudget);
    if (!build.filled || build.baseAmount.lt(buildQuantity)) {
      input.unknown.push('insufficient_initial_depth:' + venueId);
      continue;
    }
    const floorQty = floorToStep(build.baseAmount, constraint.amountStep);
    if (
      floorQty.lt(build.baseAmount) ||
      (constraint.minAmount !== null && floorQty.lt(constraint.minAmount))
    ) {
      input.unknown.push('initial_inventory_not_liquidatable:' + venueId);
      continue;
    }
    const sellCheck = walkRawSellBids(markBook.bids, build.baseAmount);
    if (
      !sellCheck.filled ||
      (constraint.minNotional !== null && sellCheck.quoteAmount.lt(constraint.minNotional))
    ) {
      input.unknown.push('initial_inventory_not_liquidatable:' + venueId);
      continue;
    }
    const buildFee = build.quoteAmount.mul(feeBps).div(TEN_THOUSAND);
    const cashAfterBuild = startingCashUsd.minus(build.quoteAmount).minus(buildFee);
    states.set(venueId, {
      usdt: cashAfterBuild,
      base: build.baseAmount,
      initialBase: build.baseAmount,
      lastMid: mark,
      minUsdt: cashAfterBuild,
      minBase: build.baseAmount,
    });
    initialNavUsd = initialNavUsd.plus(startingCashUsd);
    venueState[venueId] = {
      buildBookReceivedAt: markBook.fetchedAt,
      startingCashUsd: numberJson(startingCashUsd),
      buildQuoteSpentUsd: numberJson(build.quoteAmount),
      buildFeeUsd: numberJson(buildFee),
      usdtUsd: numberJson(cashAfterBuild),
      baseQty: decimalJson(build.baseAmount),
      baseMarkPrice: numberJson(mark),
    };
  }
  let cashAfterInitialBuild = new Decimal(0);
  for (const state of states.values())
    cashAfterInitialBuild = cashAfterInitialBuild.plus(state.usdt);
  return { states, venueState, initialNavUsd, cashAfterInitialBuild };
}

interface ReplayRuntime {
  symbol: string;
  venues: readonly string[];
  fees: Readonly<Record<string, Decimal>>;
  constraints: ReadonlyMap<string, TakerOrderConstraint>;
  states: Map<string, VenueState>;
  audits: Map<string, MutableDirectionAudit>;
  trades: ReplayTrade[];
  unknown: string[];
  rejections: RejectionCounter;
  claimed: Map<string, TakerExecutionTradeActivity>;
  tradePrefixes: ReadonlyMap<string, TradePrefix>;
  cumulativeCashFlow: Decimal;
  directionSequence: string[];
  pending: PendingSignal[];
  pendingHead: number;
  tradeNotionalUsd: Decimal;
  minNetBps: Decimal;
  maxBookAgeMs: number;
}

function rejectDirection(
  runtime: ReplayRuntime,
  audit: MutableDirectionAudit,
  reason: string,
): void {
  increment(runtime.rejections, reason);
  increment(audit.rejections, reason);
}

function evaluatePendingSignal(
  runtime: ReplayRuntime,
  signal: PendingSignal,
  latest: ReadonlyMap<string, RawBook>,
): void {
  const buyVenueId = signal.buyVenueId;
  const sellVenueId = signal.sellVenueId;
  const audit = runtime.audits.get(signal.direction);
  if (audit === undefined) throw new Error('missing direction audit: ' + signal.direction);
  const buyBook = latest.get(buyVenueId);
  const sellBook = latest.get(sellVenueId);
  if (buyBook === undefined || sellBook === undefined) {
    rejectDirection(runtime, audit, 'execution_book_missing');
    return;
  }
  const buyAge = signal.executionAt - buyBook.fetchedAt;
  const sellAge = signal.executionAt - sellBook.fetchedAt;
  if (buyAge > runtime.maxBookAgeMs || sellAge > runtime.maxBookAgeMs) {
    rejectDirection(runtime, audit, 'execution_book_stale');
    return;
  }
  if (Math.abs(buyBook.fetchedAt - sellBook.fetchedAt) > runtime.maxBookAgeMs) {
    rejectDirection(runtime, audit, 'execution_gap_exceeded');
    return;
  }
  const buyFeeBps = runtime.fees[buyVenueId] ?? new Decimal(0);
  const sellFeeBps = runtime.fees[sellVenueId] ?? new Decimal(0);
  const probe = evaluateDepthProbe({
    buyBook,
    sellBook,
    requestedQuoteUsd: runtime.tradeNotionalUsd,
    buyFeeBps,
    sellFeeBps,
    minNetBps: runtime.minNetBps,
  });
  audit.netProbeAttempts += 1;
  if (!probe.ok) {
    rejectDirection(runtime, audit, probe.reason ?? 'below_net_threshold');
    return;
  }
  audit.netPositiveBps.push(probe.netBps!);
  const buyConstraint = runtime.constraints.get(buyVenueId);
  const sellConstraint = runtime.constraints.get(sellVenueId);
  if (buyConstraint === undefined || sellConstraint === undefined) {
    runtime.unknown.push('missing_constraint:' + buyVenueId + ':' + sellVenueId);
    return;
  }
  const commonConstraint = commonTakerOrderConstraint(buyConstraint, sellConstraint);
  if (buyBook.topAsk === null || sellBook.topBid === null) {
    rejectDirection(runtime, audit, 'empty_execution_book');
    return;
  }
  const referencePrice = Decimal.min(buyBook.topAsk, sellBook.topBid);
  const classification = classifyOrderConstraint({
    targetBase: probe.baseAmount,
    constraint: commonConstraint,
    referencePrice,
  });
  if (!classification.ok) {
    rejectDirection(
      runtime,
      audit,
      classification.reason ?? 'below_order_constraints_after_inventory',
    );
    return;
  }
  audit.constraintOrderableEvents += 1;
  const buyState = runtime.states.get(buyVenueId);
  const sellState = runtime.states.get(sellVenueId);
  if (buyState === undefined || sellState === undefined) {
    runtime.unknown.push('missing_initial_state:' + buyVenueId + ':' + sellVenueId);
    return;
  }
  const spendableQuote = takerBuyQuoteBudget(buyState.usdt, buyFeeBps);
  const buyBudget = spendableQuote.lt(runtime.tradeNotionalUsd)
    ? spendableQuote
    : runtime.tradeNotionalUsd;
  if (buyBudget.lte(0)) {
    rejectDirection(runtime, audit, 'buy_venue_no_usdt');
    return;
  }
  if (sellState.base.lte(0)) {
    rejectDirection(runtime, audit, 'sell_venue_no_base');
    return;
  }
  const buyAtBudget = walkRawBuyAsks(buyBook.asks, buyBudget);
  if (buyAtBudget.baseAmount.lte(0)) {
    rejectDirection(runtime, audit, 'buy_venue_no_depth');
    return;
  }
  const sellAtInventory = walkRawSellBids(sellBook.bids, sellState.base);
  if (sellAtInventory.baseAmount.lte(0)) {
    rejectDirection(runtime, audit, 'sell_venue_no_depth');
    return;
  }
  const targetBase = buyAtBudget.baseAmount.lt(sellAtInventory.baseAmount)
    ? buyAtBudget.baseAmount
    : sellAtInventory.baseAmount;
  const quantity = fitTakerQuantity(targetBase, sellState.base, commonConstraint, referencePrice);
  if (quantity === null || quantity.lte(0)) {
    rejectDirection(runtime, audit, 'below_order_constraints_after_inventory');
    return;
  }
  audit.orderableEvents += 1;
  const buy = walkRawBuyBaseWithinQuote(buyBook.asks, quantity, buyBudget);
  if (buy.baseAmount.lt(quantity)) {
    rejectDirection(runtime, audit, 'matched_zero');
    return;
  }
  const sell = walkRawSellBids(sellBook.bids, buy.baseAmount);
  if (sell.baseAmount.lt(buy.baseAmount)) {
    rejectDirection(runtime, audit, 'matched_zero');
    return;
  }
  const buyFee = buy.quoteAmount.mul(buyFeeBps).div(TEN_THOUSAND);
  const sellFee = sell.quoteAmount.mul(sellFeeBps).div(TEN_THOUSAND);
  const cashFlow = sell.quoteAmount.minus(sellFee).minus(buy.quoteAmount).minus(buyFee);
  const actualNetBps = takerExecutionNetBps({
    buyQuoteUsd: buy.quoteAmount,
    buyFeeUsd: buyFee,
    sellQuoteUsd: sell.quoteAmount,
    sellFeeUsd: sellFee,
  });
  if (!actualNetBps.gt(runtime.minNetBps)) {
    rejectDirection(runtime, audit, 'actual_below_executable_net');
    return;
  }
  const buyTickBook = tickBookFromRaw(buyBook, runtime.symbol);
  const sellTickBook = tickBookFromRaw(sellBook, runtime.symbol);
  const opportunityKey =
    signal.direction +
    ':' +
    takerExecutionOpportunityKey({ buyBook: buyTickBook, sellBook: sellTickBook });
  const emptyPrefix: TradePrefix = {
    times: [],
    buyCounts: [],
    sellCounts: [],
    buyQuantities: [],
    sellQuantities: [],
  };
  const buyActivity = tradeActivityAt(
    runtime.tradePrefixes.get(buyVenueId) ?? emptyPrefix,
    signal.executionAt,
  );
  const sellActivity = tradeActivityAt(
    runtime.tradePrefixes.get(sellVenueId) ?? emptyPrefix,
    signal.executionAt,
  );
  const claimed = claimTakerExecutionOpportunity(runtime.claimed, opportunityKey, {
    buyVenueBuyAggressorCount: buyActivity.buyVenueBuyAggressorCount,
    sellVenueSellAggressorCount: sellActivity.sellVenueSellAggressorCount,
    buyVenueBuyAggressorBaseQty: buyActivity.buyVenueBuyAggressorBaseQty,
    sellVenueSellAggressorBaseQty: sellActivity.sellVenueSellAggressorBaseQty,
    requiredBuyVenueBuyBaseQty: buy.baseAmount,
    requiredSellVenueSellBaseQty: sell.baseAmount,
  });
  if (!claimed) {
    rejectDirection(runtime, audit, 'duplicate_execution_opportunity');
    return;
  }
  const partialReasons: string[] = [];
  if (buyBudget.lt(runtime.tradeNotionalUsd)) partialReasons.push('buy_cash');
  if (sellState.base.lt(buyAtBudget.baseAmount)) partialReasons.push('sell_inventory');
  if (!buyAtBudget.filled) partialReasons.push('buy_depth');
  if (!sellAtInventory.filled) partialReasons.push('sell_depth');
  const nextBuyUsdt = buyState.usdt.minus(buy.quoteAmount).minus(buyFee);
  const nextSellUsdt = sellState.usdt.plus(sell.quoteAmount).minus(sellFee);
  const nextBuyBase = buyState.base.plus(buy.baseAmount);
  const nextSellBase = sellState.base.minus(sell.baseAmount);
  if (nextBuyUsdt.lt(0) || nextSellUsdt.lt(0) || nextBuyBase.lt(0) || nextSellBase.lt(0)) {
    runtime.unknown.push(
      'inventory_invariant_violation:' + signal.direction + ':' + signal.triggerAt,
    );
    return;
  }
  buyState.usdt = nextBuyUsdt;
  buyState.base = nextBuyBase;
  sellState.usdt = nextSellUsdt;
  sellState.base = nextSellBase;
  if (buyState.usdt.lt(buyState.minUsdt)) buyState.minUsdt = buyState.usdt;
  if (buyState.base.lt(buyState.minBase)) buyState.minBase = buyState.base;
  if (sellState.usdt.lt(sellState.minUsdt)) sellState.minUsdt = sellState.usdt;
  if (sellState.base.lt(sellState.minBase)) sellState.minBase = sellState.base;
  const buyMid = midPriceFromRaw(buyBook);
  const sellMid = midPriceFromRaw(sellBook);
  if (buyMid !== null) buyState.lastMid = buyMid;
  if (sellMid !== null) sellState.lastMid = sellMid;
  runtime.cumulativeCashFlow = runtime.cumulativeCashFlow.plus(cashFlow);
  const complete = partialReasons.length === 0;
  runtime.trades.push({
    at: signal.executionAt,
    direction: signal.direction,
    complete,
    netBps: actualNetBps,
    cashFlowUsd: cashFlow,
  });
  audit.dedupFillEvents += 1;
  if (complete) audit.completeFillEvents += 1;
  audit.actualNetBps.push(actualNetBps);
  audit.actualCashFlowUsd = audit.actualCashFlowUsd.plus(cashFlow);
  runtime.directionSequence.push(signal.direction);
}

function scheduleGrossSignals(
  runtime: ReplayRuntime,
  trigger: RawBook,
  latest: ReadonlyMap<string, RawBook>,
  minGrossBps: Decimal,
  latencyMs: number,
): void {
  const referenceVenueId = runtime.venues.find((venueId) => venueId !== trigger.venueId);
  if (referenceVenueId === undefined)
    throw new Error('trigger venue not configured: ' + trigger.venueId);
  const reference = latest.get(referenceVenueId);
  const directions: Array<{
    direction: string;
    buyVenueId: string;
    sellVenueId: string;
    buyPrice: Decimal | null;
    sellPrice: Decimal | null;
  }> = [
    {
      direction: referenceVenueId + '->' + trigger.venueId,
      buyVenueId: referenceVenueId,
      sellVenueId: trigger.venueId,
      buyPrice: reference?.topAsk ?? null,
      sellPrice: trigger.topBid,
    },
    {
      direction: trigger.venueId + '->' + referenceVenueId,
      buyVenueId: trigger.venueId,
      sellVenueId: referenceVenueId,
      buyPrice: trigger.topAsk,
      sellPrice: reference?.topBid ?? null,
    },
  ];
  for (const direction of directions) {
    const audit = runtime.audits.get(direction.direction);
    if (audit === undefined) throw new Error('missing direction audit: ' + direction.direction);
    audit.triggerEvaluations += 1;
    if (reference === undefined) {
      audit.referenceMissing += 1;
      rejectDirection(runtime, audit, 'no_reference_book');
      continue;
    }
    if (trigger.fetchedAt - reference.fetchedAt > runtime.maxBookAgeMs) {
      audit.referenceMissing += 1;
      rejectDirection(runtime, audit, 'stale_reference_book');
      continue;
    }
    if (direction.buyPrice === null || direction.sellPrice === null) {
      rejectDirection(runtime, audit, 'empty_gross_book');
      continue;
    }
    if (direction.buyPrice.lte(0)) {
      rejectDirection(runtime, audit, 'empty_gross_book');
      continue;
    }
    const grossBps = direction.sellPrice
      .minus(direction.buyPrice)
      .div(direction.buyPrice)
      .mul(TEN_THOUSAND);
    if (!grossBps.gt(minGrossBps)) continue;
    audit.grossSignalBps.push(grossBps);
    runtime.pending.push({
      executionAt: trigger.fetchedAt + latencyMs,
      triggerAt: trigger.fetchedAt,
      triggerId: trigger.id,
      buyVenueId: direction.buyVenueId,
      sellVenueId: direction.sellVenueId,
      direction: direction.direction,
      signalGrossBps: grossBps,
    });
  }
}

function processPendingUntil(
  runtime: ReplayRuntime,
  latest: ReadonlyMap<string, RawBook>,
  time: number,
  inclusive: boolean,
): void {
  while (runtime.pendingHead < runtime.pending.length) {
    const signal = runtime.pending[runtime.pendingHead]!;
    if (signal.executionAt > time || (!inclusive && signal.executionAt === time)) break;
    runtime.pendingHead += 1;
    evaluatePendingSignal(runtime, signal, latest);
  }
}

function createBookStream(input: {
  dbPath: string;
  venueId: string;
  symbol: string;
  fromAt: number;
  toAt: number;
  depth: number;
}): BookStream {
  const db = new DatabaseSync(input.dbPath, { readOnly: true });
  db.exec('PRAGMA busy_timeout = 15000');
  const statement = db.prepare(
    `SELECT id, venue_id, exchange_symbol, received_at, bids_json, asks_json
     FROM tick_books
     WHERE venue_id = ? AND unified_symbol = ? AND fetched_at >= ? AND fetched_at <= ?
       AND source = 'websocket' AND (error IS NULL OR TRIM(error) = '')
     ORDER BY fetched_at, id`,
  );
  const stream: BookStream = {
    venueId: input.venueId,
    db,
    iterator: statement.iterate(input.venueId, input.symbol, input.fromAt, input.toAt),
    currentBook: null,
    done: false,
    invalidRows: 0,
  };
  advanceBookStream(stream, input.depth);
  return stream;
}

function advanceBookStream(stream: BookStream, depth: number): void {
  while (true) {
    const next = stream.iterator.next();
    if (next.done === true) {
      stream.done = true;
      stream.currentBook = null;
      return;
    }
    const book = parseBookRow(next.value as Json, depth);
    if (book === null || book.venueId !== stream.venueId) {
      stream.invalidRows += 1;
      continue;
    }
    stream.currentBook = book;
    return;
  }
}

function emptyStageCounts(): StageCounts {
  return {
    grossSignalEvents: 0,
    netPositiveEvents: 0,
    constraintOrderableEvents: 0,
    orderableEvents: 0,
    dedupFillEvents: 0,
    completeFillEvents: 0,
    liquidationComplete: false,
  };
}

function makeCoinResultBase(dataset: string, base: string, symbol: string): CoinFunnelResult {
  return {
    dataset,
    base,
    symbol,
    status: 'UNKNOWN',
    reasons: [],
    unknown: [],
    window: {
      startAt: null,
      endAt: null,
      durationMs: 0,
      startIso: null,
      endIso: null,
    },
    coverage: [],
    metadata: { ok: false, issues: [], constraints: {} },
    stages: emptyStageCounts(),
    directions: [],
    initial: { ok: false, venueState: {}, initialNavUsd: null },
    inventory: {
      actualDirectionCount: 0,
      twoWay: false,
      recyclable: false,
      minimumBalances: {},
      finalBaseQty: {},
      directionSequence: [],
    },
    liquidation: {
      complete: false,
      residualBaseQty: null,
      grossProceedsUsd: null,
      feeUsd: null,
      strategyPnlUsd: null,
      cashConservation: {
        expectedFinalCashUsd: null,
        actualFinalCashUsd: null,
        differenceUsd: null,
        balanced: null,
      },
      venues: {},
    },
    sample: {
      durationMs: 0,
      durationReady: false,
      completeFills: 0,
      fillReady: false,
      sampleReady: false,
      firstHalf: { durationMs: 0, completeFills: 0 },
      secondHalf: { durationMs: 0, completeFills: 0 },
      splitPreviewReady: false,
    },
    rejections: emptyRejections(),
    topFailureReasons: [],
  };
}

function finalizeReplay(input: {
  result: CoinFunnelResult;
  runtime: ReplayRuntime;
  latest: ReadonlyMap<string, RawBook>;
  window: CoverageWindow;
  initialNav: Decimal;
  cashAfterInitialBuild: Decimal;
  config: FunnelConfig;
}): void {
  const { result, runtime, latest, window, config } = input;
  let grossSignalEvents = 0;
  let netPositiveEvents = 0;
  let constraintOrderableEvents = 0;
  let orderableEvents = 0;
  let dedupFillEvents = 0;
  let completeFillEvents = 0;
  const directionRows: DirectionFunnel[] = [];
  for (const audit of runtime.audits.values()) {
    grossSignalEvents += audit.grossSignalBps.length;
    netPositiveEvents += audit.netPositiveBps.length;
    constraintOrderableEvents += audit.constraintOrderableEvents;
    orderableEvents += audit.orderableEvents;
    dedupFillEvents += audit.dedupFillEvents;
    completeFillEvents += audit.completeFillEvents;
    const grossMean = meanDecimal(audit.grossSignalBps);
    const netMean = meanDecimal(audit.netPositiveBps);
    const actualMean = meanDecimal(audit.actualNetBps);
    const grossMax = maxDecimal(audit.grossSignalBps);
    directionRows.push({
      direction: audit.buyVenueId + '->' + audit.sellVenueId,
      buyVenueId: audit.buyVenueId,
      sellVenueId: audit.sellVenueId,
      triggerEvaluations: audit.triggerEvaluations,
      referenceMissing: audit.referenceMissing,
      grossSignalEvents: audit.grossSignalBps.length,
      grossSignalMeanBps: grossMean === null ? null : numberJson(grossMean),
      grossSignalMaxBps: grossMax === null ? null : numberJson(grossMax),
      netProbeAttempts: audit.netProbeAttempts,
      netPositiveEvents: audit.netPositiveBps.length,
      netPositiveMeanBps: netMean === null ? null : numberJson(netMean),
      constraintOrderableEvents: audit.constraintOrderableEvents,
      orderableEvents: audit.orderableEvents,
      dedupFillEvents: audit.dedupFillEvents,
      completeFillEvents: audit.completeFillEvents,
      actualNetMeanBps: actualMean === null ? null : numberJson(actualMean),
      actualCashFlowUsd: numberJson(audit.actualCashFlowUsd),
      rejections: audit.rejections,
    });
  }
  directionRows.sort((left, right) => left.direction.localeCompare(right.direction));
  result.directions = directionRows;
  result.rejections = { ...runtime.rejections };
  const liquidationVenues: Record<string, unknown> = {};
  let totalResidual = new Decimal(0);
  let totalProceeds = new Decimal(0);
  let totalFees = new Decimal(0);
  let liquidationComplete = runtime.states.size === config.venues.length;
  let finalBooksComplete = true;
  for (const venueId of config.venues) {
    const state = runtime.states.get(venueId);
    const record: Record<string, unknown> = {};
    if (state === undefined) {
      liquidationComplete = false;
      finalBooksComplete = false;
      record.unknown = 'missing_initial_state';
      liquidationVenues[venueId] = record;
      continue;
    }
    const finalBook = latest.get(venueId);
    if (finalBook === undefined || window.endAt - finalBook.fetchedAt > config.maxBookAgeMs) {
      liquidationComplete = false;
      finalBooksComplete = false;
      runtime.unknown.push('missing_final_book:' + venueId);
      record.unknown = 'missing_final_book';
      liquidationVenues[venueId] = record;
      totalResidual = totalResidual.plus(state.base);
      continue;
    }
    const constraint = runtime.constraints.get(venueId);
    if (constraint === undefined) {
      liquidationComplete = false;
      finalBooksComplete = false;
      runtime.unknown.push('missing_constraint:' + venueId);
      record.unknown = 'missing_constraint';
      liquidationVenues[venueId] = record;
      totalResidual = totalResidual.plus(state.base);
      continue;
    }
    const terminal = liquidateTakerTerminalInventory({
      cashUsd: state.usdt,
      baseQty: state.base,
      bids: rawToBookLevels(finalBook.bids),
      constraint,
      feeBps: runtime.fees[venueId] ?? new Decimal(0),
    });
    state.base = terminal.residualBaseQty;
    state.usdt = terminal.cashAfterUsd;
    totalResidual = totalResidual.plus(terminal.residualBaseQty);
    totalProceeds = totalProceeds.plus(terminal.grossProceedsUsd);
    totalFees = totalFees.plus(terminal.feeUsd);
    if (!terminal.complete) liquidationComplete = false;
    for (const reason of terminal.reasons) {
      runtime.unknown.push(reason + ':' + venueId);
    }
    record.soldBaseQty = decimalJson(terminal.soldBaseQty);
    record.grossProceedsUsd = numberJson(terminal.grossProceedsUsd);
    record.feeUsd = numberJson(terminal.feeUsd);
    record.residualBaseQty = decimalJson(terminal.residualBaseQty);
    record.complete = terminal.complete;
    liquidationVenues[venueId] = record;
  }
  let finalCash = new Decimal(0);
  for (const state of runtime.states.values()) finalCash = finalCash.plus(state.usdt);
  const expectedFinalCash = input.cashAfterInitialBuild
    .plus(runtime.cumulativeCashFlow)
    .plus(totalProceeds)
    .minus(totalFees);
  const difference = finalCash.minus(expectedFinalCash);
  const balanced =
    runtime.states.size === config.venues.length &&
    difference.abs().lte(new Decimal('0.000000000001'));
  const strategyPnl =
    finalBooksComplete && runtime.states.size === config.venues.length
      ? finalCash.minus(input.initialNav)
      : null;
  const minimumBalances: Record<string, { minUsdtUsd: number | null; minBaseQty: string | null }> =
    {};
  const finalBaseQty: Record<string, string> = {};
  for (const venueId of config.venues) {
    const state = runtime.states.get(venueId);
    if (state === undefined) {
      minimumBalances[venueId] = { minUsdtUsd: null, minBaseQty: null };
      finalBaseQty[venueId] = '0';
      continue;
    }
    minimumBalances[venueId] = {
      minUsdtUsd: numberJson(state.minUsdt),
      minBaseQty: decimalJson(state.minBase),
    };
    finalBaseQty[venueId] = decimalJson(state.base);
  }
  const actualDirectionCount = directionRows.filter((row) => row.completeFillEvents > 0).length;
  const completeTrades = runtime.trades.filter((trade) => trade.complete);
  const durationMs = window.durationMs;
  const cutoffAt = window.startAt + Math.floor(durationMs / 2);
  const firstHalfFills = completeTrades.filter((trade) => trade.at < cutoffAt).length;
  const secondHalfFills = completeTrades.filter((trade) => trade.at >= cutoffAt).length;
  const durationReady = durationMs >= STRICT_MIN_SPLIT_MS;
  const fillReady = completeFillEvents >= STRICT_MIN_TRADES_PER_SPLIT;
  const sampleReady = durationReady && fillReady;
  const splitPreviewReady =
    durationReady &&
    firstHalfFills >= STRICT_MIN_TRADES_PER_SPLIT &&
    secondHalfFills >= STRICT_MIN_TRADES_PER_SPLIT;
  const liquidationStageComplete = liquidationComplete && dedupFillEvents > 0;
  result.stages = {
    grossSignalEvents,
    netPositiveEvents,
    constraintOrderableEvents,
    orderableEvents,
    dedupFillEvents,
    completeFillEvents,
    liquidationComplete: liquidationStageComplete,
  };
  result.liquidation = {
    complete: liquidationComplete,
    residualBaseQty: decimalJson(totalResidual),
    grossProceedsUsd: numberJson(totalProceeds),
    feeUsd: numberJson(totalFees),
    strategyPnlUsd: strategyPnl === null ? null : numberJson(strategyPnl),
    cashConservation: {
      expectedFinalCashUsd: decimalJson(expectedFinalCash),
      actualFinalCashUsd: decimalJson(finalCash),
      differenceUsd: decimalJson(difference),
      balanced,
    },
    venues: liquidationVenues,
  };
  result.inventory = {
    actualDirectionCount,
    twoWay: actualDirectionCount >= 2,
    recyclable:
      actualDirectionCount >= 2 &&
      completeFillEvents > 0 &&
      liquidationComplete &&
      totalResidual.isZero() &&
      balanced,
    minimumBalances,
    finalBaseQty,
    directionSequence: [...runtime.directionSequence],
  };
  result.sample = {
    durationMs,
    durationReady,
    completeFills: completeFillEvents,
    fillReady,
    sampleReady,
    firstHalf: {
      durationMs: Math.min(durationMs, Math.floor(durationMs / 2)),
      completeFills: firstHalfFills,
    },
    secondHalf: {
      durationMs: Math.max(0, durationMs - Math.floor(durationMs / 2)),
      completeFills: secondHalfFills,
    },
    splitPreviewReady,
  };
  result.initial.ok = runtime.states.size === config.venues.length && input.initialNav.gt(0);
  result.initial.initialNavUsd = input.initialNav.gt(0) ? numberJson(input.initialNav) : null;
  result.unknown = [...new Set(runtime.unknown)];
  const verdict = deriveFunnelVerdict({
    stages: result.stages,
    actualDirectionCount,
    sampleReady,
    unknown: result.unknown,
  });
  result.status = verdict.status;
  result.reasons = verdict.reasons;
  result.topFailureReasons = Object.entries(result.rejections)
    .filter(([, count]) => count > 0)
    .sort((left, right) => right[1] - left[1])
    .slice(0, 8)
    .map(([reason, count]) => ({ reason, count }));
}

function runCoinFunnel(input: {
  dataset: string;
  base: string;
  symbol: string;
  dbPath: string;
  tradesDbPath: string;
  metadata: ReadonlyMap<
    string,
    { market: any; constraint: TakerOrderConstraint; exchangeSymbol: string }
  >;
  config: FunnelConfig;
}): CoinFunnelResult {
  const result = makeCoinResultBase(input.dataset, input.base, input.symbol);
  result.coverage = input.config.venues.map((venueId) =>
    loadCoverage(input.dbPath, venueId, input.symbol),
  );
  const commonWindow = computeCoverageWindow(result.coverage, input.config.venues);
  if (commonWindow === null) {
    result.unknown.push('no_two_venue_overlap');
    result.status = 'UNKNOWN';
    result.reasons = ['UNKNOWN_PRESENT'];
    return result;
  }
  const requestedWindow =
    input.config.snapshotStartAt !== null && input.config.snapshotEndAt !== null
      ? { startAt: input.config.snapshotStartAt, endAt: input.config.snapshotEndAt }
      : undefined;
  const window = computeCoverageWindow(result.coverage, input.config.venues, requestedWindow);
  if (window === null) {
    result.unknown.push('requested_snapshot_window_not_covered');
    result.status = 'UNKNOWN';
    result.reasons = ['UNKNOWN_PRESENT'];
    return result;
  }
  result.window = {
    startAt: window.startAt,
    endAt: window.endAt,
    durationMs: window.durationMs,
    startIso: new Date(window.startAt).toISOString(),
    endIso: new Date(window.endAt).toISOString(),
  };
  const issues: string[] = [];
  for (const venueId of input.config.venues) {
    const entry = input.metadata.get(venueId);
    if (entry === undefined) {
      result.unknown.push('missing_market_metadata:' + venueId);
      continue;
    }
    const marketIssues = Array.isArray((entry.market as Json).issues)
      ? ((entry.market as Json).issues as unknown[]).map((value) => String(value))
      : [];
    for (const issue of marketIssues) issues.push(venueId + ':' + issue);
    if (marketIssues.includes('missing_requested_contract_evidence')) {
      result.unknown.push('identity_unknown:' + venueId);
    }
    result.metadata.constraints[venueId] = {
      amountStep: entry.constraint.amountStep.toFixed(),
      minAmount: entry.constraint.minAmount === null ? null : entry.constraint.minAmount.toFixed(),
      minNotional:
        entry.constraint.minNotional === null ? null : entry.constraint.minNotional.toFixed(),
    };
  }
  result.metadata = {
    ok: result.unknown.length === 0,
    issues,
    constraints: result.metadata.constraints,
  };
  if (result.unknown.length > 0) {
    result.status = 'UNKNOWN';
    result.reasons = ['UNKNOWN_PRESENT'];
    return result;
  }
  const tradePrefixes = new Map<string, TradePrefix>();
  for (const venueId of input.config.venues) {
    const entry = input.metadata.get(venueId)!;
    tradePrefixes.set(venueId, loadTradePrefix(input.tradesDbPath, venueId, entry.exchangeSymbol));
    if (!tradeProvenance(input.tradesDbPath, venueId, entry.exchangeSymbol)) {
      result.unknown.push('public_trade_provenance_missing:' + venueId);
    }
  }
  const runtime: ReplayRuntime = {
    symbol: input.symbol,
    venues: input.config.venues,
    fees: input.config.fees,
    constraints: new Map(
      input.config.venues.map((venueId) => [venueId, input.metadata.get(venueId)!.constraint]),
    ),
    states: new Map(),
    audits: createDirectionAudits(input.config.venues),
    trades: [],
    unknown: [...result.unknown],
    rejections: emptyRejections(),
    claimed: new Map(),
    tradePrefixes,
    pending: [],
    pendingHead: 0,
    cumulativeCashFlow: new Decimal(0),
    directionSequence: [],
    tradeNotionalUsd: input.config.tradeNotionalUsd,
    minNetBps: input.config.minNetBps,
    maxBookAgeMs: input.config.maxBookAgeMs,
  };
  const streams = input.config.venues.map((venueId) =>
    createBookStream({
      dbPath: input.dbPath,
      venueId,
      symbol: input.symbol,
      fromAt: window.startAt - input.config.maxBookAgeMs,
      toAt: window.endAt,
      depth: input.config.depth,
    }),
  );
  const latest = new Map<string, RawBook>();
  let initialized = false;
  let initialNav = new Decimal(0);
  let cashAfterInitialBuild = new Decimal(0);
  let venueState: Record<string, Record<string, string | number | null>> = {};
  try {
    while (streams.some((stream) => stream.currentBook !== null)) {
      let groupAt = Number.POSITIVE_INFINITY;
      for (const stream of streams) {
        if (stream.currentBook !== null && stream.currentBook.fetchedAt < groupAt) {
          groupAt = stream.currentBook.fetchedAt;
        }
      }
      if (!Number.isFinite(groupAt)) break;
      processPendingUntil(runtime, latest, groupAt, false);
      const group: RawBook[] = [];
      for (const stream of streams) {
        while (stream.currentBook !== null && stream.currentBook.fetchedAt === groupAt) {
          group.push(stream.currentBook);
          advanceBookStream(stream, input.config.depth);
        }
      }
      for (const book of group) latest.set(book.venueId, book);
      if (!initialized && groupAt >= window.startAt) {
        const built = buildInitialStates({
          symbol: input.symbol,
          venues: input.config.venues,
          latest,
          startAt: window.startAt,
          maxBookAgeMs: input.config.maxBookAgeMs,
          fees: runtime.fees,
          constraints: runtime.constraints,
          initialUsdt: input.config.initialUsdt,
          initialBaseUsd: input.config.initialBaseUsd,
          unknown: runtime.unknown,
        });
        runtime.states = built.states;
        initialNav = built.initialNavUsd;
        cashAfterInitialBuild = built.cashAfterInitialBuild;
        venueState = built.venueState;
        initialized = true;
      }
      if (initialized && groupAt >= window.startAt) {
        for (const book of group) {
          scheduleGrossSignals(
            runtime,
            book,
            latest,
            input.config.minGrossBps,
            input.config.latencyMs,
          );
        }
      }
      processPendingUntil(runtime, latest, groupAt, true);
    }
    processPendingUntil(runtime, latest, Number.POSITIVE_INFINITY, true);
  } finally {
    for (const stream of streams) stream.db.close();
  }
  for (const stream of streams) {
    if (stream.invalidRows > 0)
      runtime.unknown.push('invalid_book_rows:' + stream.venueId + ':' + stream.invalidRows);
  }
  result.initial = {
    ok: runtime.states.size === input.config.venues.length,
    venueState,
    initialNavUsd: null,
  };
  finalizeReplay({
    result,
    runtime,
    latest,
    window,
    initialNav,
    cashAfterInitialBuild,
    config: input.config,
  });
  return result;
}

export interface DatasetDefinition {
  id: string;
  db: string;
  tradesDb: string;
  metadataPath: string;
}

export const DATASET_DEFINITIONS: Record<string, DatasetDefinition> = {
  'strict-i': {
    id: 'strict-i',
    db: 'data/ticks/strict-i/ws-ticks.sqlite',
    tradesDb: 'data/ticks/strict-i/public-trades.sqlite',
    metadataPath: 'data/backtests/strict-h/market-metadata.json',
  },
  'strict-j': {
    id: 'strict-j',
    db: 'data/ticks/strict-j/ws-ticks.sqlite',
    tradesDb: 'data/ticks/strict-j/public-trades.sqlite',
    metadataPath: 'data/backtests/strict-h/market-metadata.json',
  },
  'strict-k': {
    id: 'strict-k',
    db: 'data/ticks/strict-k/ws-ticks.sqlite',
    tradesDb: 'data/ticks/strict-k/public-trades.sqlite',
    metadataPath: 'data/backtests/strict-k/market-metadata.json',
  },
  'strict-l-capture': {
    id: 'strict-l-capture',
    db: 'data/ticks/strict-l-capture/ws-ticks.sqlite',
    tradesDb: 'data/ticks/strict-l-capture/public-trades.sqlite',
    metadataPath: 'data/backtests/strict-l-capture/market-metadata.json',
  },
};

function discoverSymbols(
  dbPath: string,
  venues: readonly string[],
): Array<{ base: string; symbol: string }> {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 15000');
    const placeholders = venues.map(() => '?').join(', ');
    const rows = db
      .prepare(
        `SELECT base, unified_symbol, COUNT(DISTINCT venue_id) AS venue_count
         FROM tick_books WHERE venue_id IN (${placeholders})
         GROUP BY base, unified_symbol HAVING COUNT(DISTINCT venue_id) >= ?
         ORDER BY base, unified_symbol`,
      )
      .all(...venues, venues.length) as Json[];
    return rows.map((row) => ({
      base: String(row.base).trim().toUpperCase(),
      symbol: String(row.unified_symbol).trim().toUpperCase(),
    }));
  } finally {
    db.close();
  }
}

function loadMarketEntries(
  metadataPath: string,
  venues: readonly string[],
  symbols: readonly string[],
): Map<
  string,
  Map<string, { market: any; constraint: TakerOrderConstraint; exchangeSymbol: string }>
> {
  const raw = readJson(metadataPath);
  const bundle = parseMarketMetadataBundle(raw, venues, symbols);
  const bySymbol = new Map<
    string,
    Map<string, { market: any; constraint: TakerOrderConstraint; exchangeSymbol: string }>
  >();
  for (const symbol of symbols) {
    const entries = new Map<
      string,
      { market: any; constraint: TakerOrderConstraint; exchangeSymbol: string }
    >();
    for (const venueId of venues) {
      const market = bundle.get(makerMarketKey(venueId, symbol));
      if (market === undefined) continue;
      try {
        const canonical = canonicalMarketForEvaluation(market);
        const constraint = requireTakerOrderConstraint(canonical);
        const exchangeSymbol = String((market as Json).exchangeSymbol ?? symbol);
        entries.set(venueId, { market, constraint, exchangeSymbol });
      } catch {
        continue;
      }
    }
    bySymbol.set(symbol, entries);
  }
  return bySymbol;
}

function runDataset(
  definition: DatasetDefinition,
  config: FunnelConfig,
  onlyBases: ReadonlySet<string>,
): CoinFunnelResult[] {
  if (!existsSync(definition.db)) {
    throw new Error('missing tick database: ' + definition.db);
  }
  const discovered = discoverSymbols(definition.db, config.venues);
  const symbols = discovered.filter((row) => onlyBases.size === 0 || onlyBases.has(row.base));
  const marketEntries = loadMarketEntries(
    definition.metadataPath,
    config.venues,
    symbols.map((row) => row.symbol),
  );
  const results: CoinFunnelResult[] = [];
  for (const row of symbols) {
    process.stderr.write(`[${definition.id}] ${row.base} ... `);
    const startedAt = Date.now();
    const result = runCoinFunnel({
      dataset: definition.id,
      base: row.base,
      symbol: row.symbol,
      dbPath: definition.db,
      tradesDbPath: definition.tradesDb,
      metadata: marketEntries.get(row.symbol) ?? new Map(),
      config,
    });
    results.push(result);
    process.stderr.write(
      `${result.status} gross=${result.stages.grossSignalEvents} net=${result.stages.netPositiveEvents} orderable=${result.stages.orderableEvents} fills=${result.stages.completeFillEvents} ${Date.now() - startedAt}ms\n`,
    );
  }
  return results;
}

function summarizeDataset(
  definition: DatasetDefinition,
  results: readonly CoinFunnelResult[],
): DatasetSummary {
  const statusCounts: Record<FunnelStatus, number> = {
    STRUCTURAL_PASS: 0,
    FAIL: 0,
    UNKNOWN: 0,
    INSUFFICIENT_SAMPLE: 0,
  };
  for (const result of results) statusCounts[result.status] += 1;
  return {
    dataset: definition.id,
    db: definition.db,
    tradesDb: definition.tradesDb,
    metadataPath: definition.metadataPath,
    coins: results.length,
    statusCounts,
    coinsWithGrossSignal: results.filter((result) => result.stages.grossSignalEvents > 0).length,
    coinsWithNetPositive: results.filter((result) => result.stages.netPositiveEvents > 0).length,
    coinsWithConstraintOrderable: results.filter(
      (result) => result.stages.constraintOrderableEvents > 0,
    ).length,
    coinsWithOrderable: results.filter((result) => result.stages.orderableEvents > 0).length,
    coinsWithDedupFill: results.filter((result) => result.stages.dedupFillEvents > 0).length,
    coinsWithCompleteFill: results.filter((result) => result.stages.completeFillEvents > 0).length,
    coinsWithCompleteLiquidation: results.filter((result) => result.stages.liquidationComplete)
      .length,
    totalGrossSignalEvents: results.reduce(
      (sum, result) => sum + result.stages.grossSignalEvents,
      0,
    ),
    totalNetPositiveEvents: results.reduce(
      (sum, result) => sum + result.stages.netPositiveEvents,
      0,
    ),
    totalConstraintOrderableEvents: results.reduce(
      (sum, result) => sum + result.stages.constraintOrderableEvents,
      0,
    ),
    totalOrderableEvents: results.reduce((sum, result) => sum + result.stages.orderableEvents, 0),
    totalDedupFillEvents: results.reduce((sum, result) => sum + result.stages.dedupFillEvents, 0),
    totalCompleteFillEvents: results.reduce(
      (sum, result) => sum + result.stages.completeFillEvents,
      0,
    ),
    durationReadyCoins: results.filter((result) => result.sample.durationReady).length,
    fillReadyCoins: results.filter((result) => result.sample.fillReady).length,
    sampleReadyCoins: results.filter((result) => result.sample.sampleReady).length,
  };
}

function writeFunnelCsv(path: string, results: readonly CoinFunnelResult[]): void {
  const header = [
    'dataset',
    'base',
    'symbol',
    'status',
    'startAt',
    'endAt',
    'durationMs',
    'grossSignalEvents',
    'netPositiveEvents',
    'constraintOrderableEvents',
    'orderableEvents',
    'dedupFillEvents',
    'completeFillEvents',
    'actualDirectionCount',
    'liquidationComplete',
    'residualBaseQty',
    'strategyPnlUsd',
    'cashBalanced',
    'sampleReady',
    'reasons',
    'topFailureReasons',
    'unknown',
  ];
  const rows = results.map((result) =>
    [
      result.dataset,
      result.base,
      result.symbol,
      result.status,
      result.window.startAt,
      result.window.endAt,
      result.window.durationMs,
      result.stages.grossSignalEvents,
      result.stages.netPositiveEvents,
      result.stages.constraintOrderableEvents,
      result.stages.orderableEvents,
      result.stages.dedupFillEvents,
      result.stages.completeFillEvents,
      result.inventory.actualDirectionCount,
      result.stages.liquidationComplete,
      result.liquidation.residualBaseQty,
      result.liquidation.strategyPnlUsd,
      result.liquidation.cashConservation.balanced,
      result.sample.sampleReady,
      result.reasons.join('|'),
      result.topFailureReasons.map((row) => row.reason + ':' + row.count).join('|'),
      result.unknown.join('|'),
    ]
      .map(csvCell)
      .join(','),
  );
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, [header.join(','), ...rows].join('\n') + '\n', 'utf8');
}

function writeDirectionsCsv(path: string, results: readonly CoinFunnelResult[]): void {
  const header = [
    'dataset',
    'base',
    'direction',
    'triggerEvaluations',
    'referenceMissing',
    'grossSignalEvents',
    'grossSignalMeanBps',
    'grossSignalMaxBps',
    'netProbeAttempts',
    'netPositiveEvents',
    'netPositiveMeanBps',
    'constraintOrderableEvents',
    'orderableEvents',
    'dedupFillEvents',
    'completeFillEvents',
    'actualNetMeanBps',
    'actualCashFlowUsd',
    'topRejections',
  ];
  const rows: string[] = [];
  for (const result of results) {
    for (const direction of result.directions) {
      const topRejections = Object.entries(direction.rejections)
        .filter(([, count]) => count > 0)
        .sort((left, right) => right[1] - left[1])
        .slice(0, 8)
        .map(([reason, count]) => reason + ':' + count)
        .join('|');
      rows.push(
        [
          result.dataset,
          result.base,
          direction.direction,
          direction.triggerEvaluations,
          direction.referenceMissing,
          direction.grossSignalEvents,
          direction.grossSignalMeanBps,
          direction.grossSignalMaxBps,
          direction.netProbeAttempts,
          direction.netPositiveEvents,
          direction.netPositiveMeanBps,
          direction.constraintOrderableEvents,
          direction.orderableEvents,
          direction.dedupFillEvents,
          direction.completeFillEvents,
          direction.actualNetMeanBps,
          direction.actualCashFlowUsd,
          topRejections,
        ]
          .map(csvCell)
          .join(','),
      );
    }
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, [header.join(','), ...rows].join('\n') + '\n', 'utf8');
}

function writeRejectionsCsv(path: string, results: readonly CoinFunnelResult[]): void {
  const rows = ['dataset,base,reason,count'];
  for (const result of results) {
    for (const [reason, count] of Object.entries(result.rejections)) {
      if (count > 0) rows.push([result.dataset, result.base, reason, count].map(csvCell).join(','));
    }
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, rows.join('\n') + '\n', 'utf8');
}

function buildReport(input: {
  generatedAt: string;
  config: FunnelConfig;
  summaries: readonly DatasetSummary[];
  results: readonly CoinFunnelResult[];
  top10: readonly CoinFunnelResult[];
}): string {
  const lines: string[] = [];
  lines.push('# DS-L Signal Funnel');
  lines.push('');
  lines.push('Generated: ' + input.generatedAt);
  lines.push('');
  lines.push(
    'Research only. Reads captured public L2 books and public trades; places no order and changes no production state.',
  );
  lines.push(
    'Return claim: NONE. `STRUCTURAL_PASS` is not a profitability claim and does not assert a positive return.',
  );
  lines.push(
    'Input policy: each database is copied with SQLite `VACUUM INTO` before analysis, so an active capture cannot create cross-query sampling drift.',
  );
  lines.push(
    'Window policy: source bounds are inclusive; train is `[startAt, cutoffAt)` and test is `[cutoffAt, endAt]`. ' +
      'Requested window: ' +
      (input.config.snapshotStartAt === null || input.config.snapshotEndAt === null
        ? 'observed coverage (not pre-registered)'
        : '`' + input.config.snapshotStartAt + '..' + input.config.snapshotEndAt + '`'),
  );
  lines.push('');
  lines.push('## Stage Legend');
  lines.push('');
  lines.push(
    '1. gross signal: top-of-book cross-venue spread > 0 using the latest reference book at trigger time.',
  );
  lines.push(
    '2. 250ms positive net: at trigger + 250 ms, walk actual 20-level depth for 5 USDT and charge Gate 2.97 bps / Bitget 2 bps; net must be > 0 bps.',
  );
  lines.push(
    '3. both legs orderable: common amount step, minimum amount and minimum notional fit, then buy USDT and sell base inventory are available.',
  );
  lines.push(
    '4. deduplicated fill: repeated identical executable depth is suppressed until both relevant public trade sides replenish; actual fill net must remain > 0 bps.',
  );
  lines.push(
    '5. complete liquidation: terminal book must sell all residual base at real bids under step/minimum constraints; residual or missing terminal book is UNKNOWN.',
  );
  lines.push('');
  lines.push('## Dataset Summary');
  lines.push('');
  lines.push(
    '| Dataset | Coins | Gross events | 250ms net+ | Constraint-orderable | Inventory-orderable | Dedup fills | Complete fills | Complete liquidation coins | Sample-ready coins |',
  );
  lines.push('|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
  for (const summary of input.summaries) {
    lines.push(
      '| ' +
        summary.dataset +
        ' | ' +
        summary.coins +
        ' | ' +
        summary.totalGrossSignalEvents +
        ' | ' +
        summary.totalNetPositiveEvents +
        ' | ' +
        summary.totalConstraintOrderableEvents +
        ' | ' +
        summary.totalOrderableEvents +
        ' | ' +
        summary.totalDedupFillEvents +
        ' | ' +
        summary.totalCompleteFillEvents +
        ' | ' +
        summary.coinsWithCompleteLiquidation +
        ' | ' +
        summary.sampleReadyCoins +
        ' |',
    );
  }
  lines.push('');
  lines.push('## Top 10');
  lines.push('');
  lines.push(
    '| # | Dataset/Base | Duration | Gross | 250ms net+ | Constraint-orderable | Inventory-orderable | Dedup fills | Complete fills | Directions | Liquidation | Status |',
  );
  lines.push('|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|---|---|');
  input.top10.forEach((result, index) => {
    lines.push(
      '| ' +
        (index + 1) +
        ' | ' +
        result.dataset +
        '/' +
        result.base +
        ' | ' +
        Math.round(result.window.durationMs / 1000) +
        's | ' +
        result.stages.grossSignalEvents +
        ' | ' +
        result.stages.netPositiveEvents +
        ' | ' +
        result.stages.constraintOrderableEvents +
        ' | ' +
        result.stages.orderableEvents +
        ' | ' +
        result.stages.dedupFillEvents +
        ' | ' +
        result.stages.completeFillEvents +
        ' | ' +
        result.inventory.actualDirectionCount +
        ' | ' +
        (result.stages.liquidationComplete
          ? 'complete'
          : result.unknown.length > 0
            ? 'UNKNOWN'
            : 'incomplete') +
        ' | ' +
        result.status +
        ' |',
    );
  });
  lines.push('');
  lines.push('## Top 10 Failure Detail');
  lines.push('');
  input.top10.forEach((result, index) => {
    const rejections = result.topFailureReasons
      .map((row) => row.reason + '=' + row.count)
      .join(', ');
    lines.push('### ' + (index + 1) + '. ' + result.dataset + '/' + result.base);
    lines.push('');
    lines.push(
      '- Funnel: gross ' +
        result.stages.grossSignalEvents +
        ' -> 250ms-net ' +
        result.stages.netPositiveEvents +
        ' -> constraint-orderable ' +
        result.stages.constraintOrderableEvents +
        ' -> inventory-orderable ' +
        result.stages.orderableEvents +
        ' -> dedup fills ' +
        result.stages.dedupFillEvents +
        ' (complete ' +
        result.stages.completeFillEvents +
        ').',
    );
    lines.push(
      '- Direction fills: ' +
        result.directions
          .map((row) => row.direction + '=' + row.completeFillEvents + '/' + row.dedupFillEvents)
          .join(', ') +
        '.',
    );
    lines.push(
      '- Liquidation: complete=' +
        result.liquidation.complete +
        ', residual=' +
        (result.liquidation.residualBaseQty ?? 'null') +
        ', strategyPnl=' +
        (result.liquidation.strategyPnlUsd ?? 'null') +
        ', cashBalanced=' +
        result.liquidation.cashConservation.balanced +
        '.',
    );
    lines.push(
      '- Sample: duration=' +
        Math.round(result.sample.durationMs / 1000) +
        's, completeFills=' +
        result.sample.completeFills +
        ', durationReady=' +
        result.sample.durationReady +
        ', fillReady=' +
        result.sample.fillReady +
        '.',
    );
    lines.push('- Top rejections: ' + (rejections || 'none') + '.');
    lines.push(
      '- Reasons: ' + (result.reasons.length > 0 ? result.reasons.join(', ') : 'none') + '.',
    );
    if (result.unknown.length > 0) lines.push('- UNKNOWN: ' + result.unknown.join(', ') + '.');
    lines.push('');
  });
  lines.push('## Sample Gate Diagnosis');
  lines.push('');
  const durationReady = input.results.filter((result) => result.sample.durationReady).length;
  const fillReady = input.results.filter((result) => result.sample.fillReady).length;
  const sampleReady = input.results.filter((result) => result.sample.sampleReady).length;
  lines.push('- Coins with >= 30 minutes: ' + durationReady + ' / ' + input.results.length + '.');
  lines.push(
    '- Coins with >= 50 complete fills: ' + fillReady + ' / ' + input.results.length + '.',
  );
  lines.push('- Coins with both: ' + sampleReady + ' / ' + input.results.length + '.');
  const short = input.results.filter((result) => !result.sample.durationReady);
  if (short.length > 0) {
    lines.push(
      '- Duration shortfall: ' +
        short
          .map(
            (result) =>
              result.dataset +
              '/' +
              result.base +
              '(' +
              Math.round(result.sample.durationMs / 1000) +
              's)',
          )
          .join(', ') +
        '.',
    );
  }
  lines.push('');
  lines.push('## UNKNOWN Coins');
  lines.push('');
  const unknown = input.results.filter((result) => result.status === 'UNKNOWN');
  if (unknown.length === 0) lines.push('- none');
  else {
    for (const result of unknown) {
      lines.push('- ' + result.dataset + '/' + result.base + ': ' + result.unknown.join(', '));
    }
  }
  lines.push('');
  lines.push('## Config');
  lines.push('');
  lines.push(
    '- Latency: ' +
      input.config.latencyMs +
      ' ms; max book age: ' +
      input.config.maxBookAgeMs +
      ' ms; depth: ' +
      input.config.depth +
      '.',
  );
  lines.push(
    '- Trade notional: ' +
      input.config.tradeNotionalUsd.toFixed() +
      ' USDT; initial USDT/base per venue: ' +
      input.config.initialUsdt.toFixed() +
      '/' +
      input.config.initialBaseUsd.toFixed() +
      ' USDT.',
  );
  lines.push(
    '- Fees: ' +
      Object.entries(input.config.fees)
        .map(([venue, fee]) => venue + '=' + fee.toFixed() + 'bps')
        .join(', ') +
      '.',
  );
  lines.push(
    '- Sample gate: duration >= ' +
      Math.round(input.config.minWindowMs / 60000) +
      ' min and complete fills >= ' +
      input.config.minCompleteFills +
      '.',
  );
  lines.push(
    '- UNKNOWN never passes. STRUCTURAL_PASS is structural evidence only; PnL is diagnostic and no positive-return claim is made.',
  );
  lines.push('');
  return lines.join('\n');
}

function arg(name: string, fallback: string): string {
  const index = process.argv.indexOf(name);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1]! : fallback;
}

function listArg(name: string, fallback: string): string[] {
  return arg(name, fallback)
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
}

function parseDecimalArg(name: string, fallback: string): Decimal {
  const value = new Decimal(arg(name, fallback));
  if (!value.isFinite() || value.lt(0))
    throw new Error(name + ' must be a non-negative finite number');
  return value;
}

function optionalIntegerArg(name: string, minimum: number): number | null {
  const index = process.argv.indexOf(name);
  if (index < 0) return null;
  const raw = process.argv[index + 1];
  if (raw === undefined || raw.startsWith('--'))
    throw new Error(name + ' requires an integer value');
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < minimum || !Number.isSafeInteger(parsed)) {
    throw new Error(name + ' must be a safe integer >= ' + minimum);
  }
  return parsed;
}

function parseFees(raw: string): Record<string, Decimal> {
  const fees: Record<string, Decimal> = {};
  for (const entry of raw.split(',')) {
    const text = entry.trim();
    if (text === '') continue;
    const equals = text.indexOf('=');
    if (equals <= 0 || equals === text.length - 1) throw new Error('invalid fee entry: ' + text);
    const venueId = text.slice(0, equals).trim().toLowerCase();
    const fee = new Decimal(text.slice(equals + 1).trim());
    if (!fee.isFinite() || fee.lt(0)) throw new Error('invalid fee for ' + venueId);
    fees[venueId] = fee;
  }
  return fees;
}

function parseConfig(): FunnelConfig {
  const snapshotStartAt = optionalIntegerArg('--snapshot-start', 0);
  const snapshotEndAt = optionalIntegerArg('--snapshot-end', 1);
  if ((snapshotStartAt === null) !== (snapshotEndAt === null)) {
    throw new Error('--snapshot-start and --snapshot-end must be supplied together');
  }
  if (snapshotStartAt !== null && snapshotEndAt !== null && snapshotEndAt <= snapshotStartAt) {
    throw new Error('--snapshot-end must be greater than --snapshot-start');
  }
  return {
    datasets: listArg('--datasets', 'strict-i,strict-j,strict-k,strict-l-capture'),
    rootDir: resolve(arg('--root-dir', '.')),
    outDir: resolve(arg('--out', 'data/backtests/ds-l-signal-funnel')),
    venues: listArg('--venues', 'gateio,bitget').map((venue) => venue.toLowerCase()),
    latencyMs: Number(arg('--latency-ms', '250')),
    maxBookAgeMs: Number(arg('--max-book-age-ms', '5000')),
    depth: Number(arg('--depth', '20')),
    tradeNotionalUsd: parseDecimalArg('--trade-notional-usd', '5'),
    initialUsdt: parseDecimalArg('--initial-usdt', '5'),
    initialBaseUsd: parseDecimalArg('--initial-base-usd', '5'),
    minGrossBps: parseDecimalArg('--min-gross-bps', '0'),
    minNetBps: parseDecimalArg('--min-net-bps', '0'),
    fees: parseFees(arg('--fees', 'gateio=2.97,bitget=2')),
    minWindowMs: Number(arg('--min-window-ms', String(STRICT_MIN_SPLIT_MS))),
    minCompleteFills: Number(arg('--min-complete-fills', String(STRICT_MIN_TRADES_PER_SPLIT))),
    snapshotDir: resolve(arg('--snapshot-dir', '.audit-tmp/ds-l-signal-funnel-snapshots')),
    snapshotStartAt,
    snapshotEndAt,
  };
}

function configJson(config: FunnelConfig): Json {
  return {
    datasets: config.datasets,
    venues: config.venues,
    latencyMs: config.latencyMs,
    maxBookAgeMs: config.maxBookAgeMs,
    depth: config.depth,
    tradeNotionalUsd: config.tradeNotionalUsd.toFixed(),
    initialUsdt: config.initialUsdt.toFixed(),
    initialBaseUsd: config.initialBaseUsd.toFixed(),
    minGrossBps: config.minGrossBps.toFixed(),
    minNetBps: config.minNetBps.toFixed(),
    feesBps: Object.fromEntries(
      Object.entries(config.fees).map(([venueId, fee]) => [venueId, fee.toFixed()]),
    ),
    minWindowMs: config.minWindowMs,
    minCompleteFills: config.minCompleteFills,
    snapshotDir: resolve(config.snapshotDir),
    snapshotStartAt: config.snapshotStartAt,
    snapshotEndAt: config.snapshotEndAt,
  };
}

function runFunnel(config: FunnelConfig): void {
  const summaries: DatasetSummary[] = [];
  const results: CoinFunnelResult[] = [];
  const sourceSnapshots: Record<
    string,
    {
      sourceDb: string;
      sourceTradesDb: string;
      metadataPath: string;
      metadataSha256: string;
      ticks: SqliteSnapshot;
      trades: SqliteSnapshot;
    }
  > = {};
  const snapshotCache = new Map<string, SqliteSnapshot>();
  const snapshotFor = (path: string, label: string): SqliteSnapshot => {
    const key = resolve(path);
    const cached = snapshotCache.get(key);
    if (cached !== undefined) return cached;
    const created = snapshotSqliteDatabase(path, config.snapshotDir, label);
    snapshotCache.set(key, created);
    return created;
  };
  for (const datasetId of config.datasets) {
    const definition = DATASET_DEFINITIONS[datasetId];
    if (definition === undefined) throw new Error('unknown dataset: ' + datasetId);
    const ticks = snapshotFor(definition.db, datasetId + '-ticks');
    const trades =
      resolve(definition.tradesDb) === resolve(definition.db)
        ? ticks
        : snapshotFor(definition.tradesDb, datasetId + '-trades');
    sourceSnapshots[datasetId] = {
      sourceDb: definition.db,
      sourceTradesDb: definition.tradesDb,
      metadataPath: definition.metadataPath,
      metadataSha256: sha256FileSync(definition.metadataPath),
      ticks,
      trades,
    };
    const snapshotDefinition: DatasetDefinition = {
      ...definition,
      db: ticks.snapshotPath,
      tradesDb: trades.snapshotPath,
    };
    const datasetResults = runDataset(snapshotDefinition, config, new Set());
    summaries.push(summarizeDataset(definition, datasetResults));
    results.push(...datasetResults);
  }
  const ranked = rankCoinResults(results);
  const top10 = ranked.slice(0, 10);
  const top10ByDataset: Record<string, CoinFunnelResult[]> = {};
  for (const datasetId of config.datasets) {
    top10ByDataset[datasetId] = ranked
      .filter((result) => result.dataset === datasetId)
      .slice(0, 10);
  }
  const generatedAt = new Date().toISOString();
  mkdirSync(config.outDir, { recursive: true });
  writeJson(resolve(config.outDir, 'funnel.json'), {
    generatedAt,
    researchOnly: true,
    simulationOnly: true,
    executionModel: 'actual_received_l2_walk_250ms_latency',
    returnClaim: 'NONE',
    structuralPassIsProfitability: false,
    config: configJson(config),
    dataSnapshotPolicy: {
      method: 'sqlite_vacuum_into',
      sourceMayBeWritten: true,
      evaluationUsesOnlySingletonSnapshot: true,
      snapshotDir: resolve(config.snapshotDir),
    },
    windowPolicy: {
      sourceBoundsInclusive: true,
      requestedStartAt: config.snapshotStartAt,
      requestedEndAt: config.snapshotEndAt,
      cutoffAt:
        config.snapshotStartAt !== null && config.snapshotEndAt !== null
          ? config.snapshotStartAt + Math.floor((config.snapshotEndAt - config.snapshotStartAt) / 2)
          : null,
      train: '[startAt, cutoffAt)',
      test: '[cutoffAt, endAt]',
      note: 'The requested window is rejected unless both venue coverages fully contain it.',
    },
    sourceSnapshots,
    datasetDefinitions: Object.fromEntries(
      config.datasets.map((datasetId) => [datasetId, DATASET_DEFINITIONS[datasetId]]),
    ),
    summaries,
    top10,
    top10ByDataset,
    results,
    caveats: [
      'Public L2 snapshots only; no private fill, queue position or exchange FOK response.',
      'Initial inventory is bought from the first fresh book on each venue using 5 USDT base notional per venue.',
      'A complete fill requires both legs fully filled within the fixed 5 USDT trade notional and current cash/base inventory.',
      'UNKNOWN includes missing terminal books, residual liquidation, identity gaps and replay integrity failures; UNKNOWN never passes.',
      'PnL is reported for diagnosis only and is not a pass condition.',
      'STRUCTURAL_PASS means the sampled public-data funnel stages were reached; it is not a positive-return claim.',
      'Each dataset database is frozen with SQLite VACUUM INTO before any coverage or replay query.',
    ],
  });
  writeFunnelCsv(resolve(config.outDir, 'funnel.csv'), results);
  writeDirectionsCsv(resolve(config.outDir, 'directions.csv'), results);
  writeRejectionsCsv(resolve(config.outDir, 'rejections.csv'), results);
  writeFileSync(
    resolve(config.outDir, 'report.md'),
    buildReport({ generatedAt, config, summaries, results, top10 }) + '\n',
    'utf8',
  );
  process.stdout.write('DS-L signal funnel\n');
  for (const summary of summaries) {
    process.stdout.write(
      summary.dataset +
        ': coins=' +
        summary.coins +
        ' gross=' +
        summary.totalGrossSignalEvents +
        ' net=' +
        summary.totalNetPositiveEvents +
        ' orderable=' +
        summary.totalOrderableEvents +
        ' fills=' +
        summary.totalCompleteFillEvents +
        ' sampleReady=' +
        summary.sampleReadyCoins +
        '\n',
    );
  }
  process.stdout.write('Top 10:\n');
  top10.forEach((result, index) => {
    process.stdout.write(
      String(index + 1).padStart(2, ' ') +
        '. ' +
        result.dataset +
        '/' +
        result.base +
        ' ' +
        result.status +
        ' gross=' +
        result.stages.grossSignalEvents +
        ' net=' +
        result.stages.netPositiveEvents +
        ' orderable=' +
        result.stages.orderableEvents +
        ' fills=' +
        result.stages.completeFillEvents +
        ' directions=' +
        result.inventory.actualDirectionCount +
        ' liquidation=' +
        result.stages.liquidationComplete +
        ' reasons=' +
        result.reasons.join('|') +
        '\n',
    );
  });
}

const isMain =
  process.argv[1] !== undefined && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  try {
    runFunnel(parseConfig());
  } catch (error) {
    process.stderr.write(
      (error instanceof Error ? (error.stack ?? error.message) : String(error)) + '\n',
    );
    process.exitCode = 1;
  }
}
