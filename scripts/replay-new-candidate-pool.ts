import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { Decimal } from '@arb/core';
import { inspectReplayAssetIdentity } from './lib/replay-asset-identity.js';
import { isTakerReplayDefectReason } from './lib/taker-strict-gate.js';

export type Json = Record<string, any>;
export type RunMode = 'DIAGNOSTIC' | 'FINAL';
export type CoinStatus = 'STRICT_POSITIVE_CANDIDATE' | 'FAIL' | 'DIAGNOSTIC_ONLY' | 'UNKNOWN';

export interface MarketConfig {
  base: string;
  quote: string;
  symbol: string;
  venues: string[];
}

export interface SelectionCandidate {
  name: string;
  clipUsd: string;
  minNetBps: string;
  path: string;
  error: string | null;
  train: Json | null;
}

export interface SelectionResult {
  selected: SelectionCandidate | null;
  eligibleCount: number;
  reason: string;
}

export interface TestRecord {
  base: string;
  symbol: string;
  mode: RunMode;
  snapshotStartAt: number;
  snapshotEndAt: number;
  testStartAt: number;
  testEndAt: number;
  clipUsd: string;
  minNetBps: string;
  executionFingerprint: string;
  frozenPayloadSha256: string | null;
  ok: boolean;
  outputPath: string | null;
  createdAt: string;
}

export type TestRecordAction =
  { action: 'run' } | { action: 'reuse' } | { action: 'reject'; reason: string };

export type TestRecordRequest = Omit<
  TestRecord,
  'ok' | 'outputPath' | 'createdAt' | 'frozenPayloadSha256'
>;

export const DEFAULT_CLIPS = ['3', '5'] as const;
export const DEFAULT_MIN_NET_BPS = ['0', '1'] as const;
export const STRICT_MIN_TRADES_PER_SPLIT = 50;
export const STRICT_MIN_SPLIT_MS = 30 * 60 * 1_000;

const DEFAULT_DB = 'data/ticks/strict-i/ws-ticks.sqlite';
const DEFAULT_TRADES_DB = 'data/ticks/strict-i/public-trades.sqlite';
const DEFAULT_OUT = 'data/backtests/strict-i';
const DEFAULT_METADATA = 'data/backtests/strict-h/market-metadata.json';
const DEFAULT_FEES = 'gateio=2.97,bitget=2';
const MAIN_REPLAY = resolve('scripts/replay-taker-inventory.ts');
const ENGINE_SOURCES = [
  MAIN_REPLAY,
  resolve('scripts/lib/maker-queue.ts'),
  resolve('scripts/lib/taker-replay-audit.ts'),
  resolve('scripts/lib/taker-fill-budget.ts'),
  resolve('scripts/lib/tick-backtest.ts'),
  resolve('scripts/lib/spot-fee-model.ts'),
  resolve('scripts/lib/replay-asset-identity.ts'),
  resolve('packages/core/src/asset-identity.ts'),
  resolve('packages/core/src/market-units.ts'),
  resolve('packages/core/src/precision.ts'),
  resolve('packages/core/src/money.ts'),
  resolve('packages/core/src/types.ts'),
] as const;
const TSX_CLI = resolve('node_modules/tsx/dist/cli.mjs');
const SCRIPT_PATH = resolve('scripts/replay-new-candidate-pool.ts');
const TRAIN_ONLY_FRACTION = '0.999999999999';

function option(args: readonly string[], name: string, fallback?: string): string | undefined {
  const index = args.indexOf(name);
  if (index < 0) return fallback;
  const value = args[index + 1];
  if (value === undefined || value.startsWith('--')) throw new Error(`${name} requires a value`);
  return value;
}

function requiredOption(args: readonly string[], name: string): string {
  const value = option(args, name);
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function list(raw: string): string[] {
  return raw
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
}

function numberArg(raw: string, label: string, minimum = 0): number {
  const value = Number(raw);
  if (!Number.isFinite(value) || value < minimum) throw new Error(`${label} must be >= ${minimum}`);
  return value;
}

export function numberValue(value: unknown, fallback = 0): number {
  if (typeof value === 'string' && value.trim() !== '') {
    const exact = new Decimal(value);
    if (exact.isFinite()) return exact.toNumber();
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export function nullableNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function sha256(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

export function sha256File(path: string): string {
  return sha256(readFileSync(path));
}

export function replayEngineSha256(): string {
  const hash = createHash('sha256');
  for (const path of ENGINE_SOURCES) {
    hash.update(resolve(path).replaceAll('\\', '/'));
    hash.update('\0');
    hash.update(readFileSync(path));
    hash.update('\0');
  }
  return hash.digest('hex');
}

function canonicalDecimalIdentity(raw: string, label: string): string {
  const value = new Decimal(raw.trim());
  if (!value.isFinite() || value.lt(0)) throw new Error(`${label} must be non-negative and finite`);
  return value.toFixed();
}

function canonicalFeeIdentity(raw: string): string {
  const fees = new Map<string, string>();
  for (const entry of raw.split(',')) {
    const value = entry.trim();
    if (!value) continue;
    const equals = value.indexOf('=');
    if (equals <= 0 || equals === value.length - 1) {
      throw new Error(`invalid --fees entry ${value}; expected venue=bps`);
    }
    const venueId = value.slice(0, equals).trim().toLowerCase();
    const fee = canonicalDecimalIdentity(value.slice(equals + 1), `fee for ${venueId}`);
    fees.set(venueId, fee);
  }
  return [...fees.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([venueId, fee]) => `${venueId}=${fee}`)
    .join(',');
}

export function computeExecutionFingerprint(input: {
  symbol: string;
  venues: readonly string[];
  fees: string;
  initialUsdt: string;
  initialBaseUsd: string;
  latencyMs: number;
  maxBookAgeMs: number;
  depth: number;
  metadataSha256: string;
  feeEvidenceSha256: string | null;
  booksSha256: string;
  tradesSha256: string;
  feeCurrencyPolicy: string;
  engineSha256: string;
}): string {
  return sha256(
    JSON.stringify({
      schemaVersion: 4,
      symbol: input.symbol.trim().toUpperCase(),
      venues: [...new Set(input.venues.map((venue) => venue.trim().toLowerCase()))].sort(),
      fees: canonicalFeeIdentity(input.fees),
      initialUsdt: canonicalDecimalIdentity(input.initialUsdt, 'initialUsdt'),
      initialBaseUsd: canonicalDecimalIdentity(input.initialBaseUsd, 'initialBaseUsd'),
      latencyMs: input.latencyMs,
      maxBookAgeMs: input.maxBookAgeMs,
      depth: input.depth,
      metadataSha256: input.metadataSha256,
      feeEvidenceSha256: input.feeEvidenceSha256,
      booksSha256: input.booksSha256,
      tradesSha256: input.tradesSha256,
      feeCurrencyPolicy: input.feeCurrencyPolicy,
      engineSha256: input.engineSha256,
    }),
  );
}

function readJson(path: string): Json {
  return JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, '')) as Json;
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(resolve(path, '..'), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function csvCell(value: unknown): string {
  const text = value === null || value === undefined ? '' : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

function sqlString(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function sqlPath(path: string): string {
  return resolve(path).replaceAll('\\', '/').replaceAll("'", "''");
}

export function computeCutoffAt(firstAt: number, lastAt: number, trainFraction: number): number {
  if (!Number.isInteger(firstAt) || !Number.isInteger(lastAt) || lastAt < firstAt) {
    throw new Error('invalid snapshot boundaries');
  }
  if (!Number.isFinite(trainFraction) || trainFraction <= 0 || trainFraction >= 1) {
    throw new Error('trainFraction must be between 0 and 1');
  }
  return firstAt + Math.floor((lastAt - firstAt) * trainFraction);
}

export interface FixedReplayWindow {
  snapshotStartAt: number;
  snapshotEndAt: number;
  cutoffAt: number;
  trainDurationMs: number;
  testDurationMs: number;
}

export function computeFixedReplayWindow(
  snapshotStartAt: number,
  snapshotEndAt: number,
  trainFraction: number,
): FixedReplayWindow {
  const cutoffAt = computeCutoffAt(snapshotStartAt, snapshotEndAt, trainFraction);
  return {
    snapshotStartAt,
    snapshotEndAt,
    cutoffAt,
    trainDurationMs: cutoffAt - snapshotStartAt,
    testDurationMs: snapshotEndAt - cutoffAt,
  };
}

export interface WindowCoverage {
  tickRows: number;
  venueCount: number;
}

export function windowCoverageReasons(full: WindowCoverage, train: WindowCoverage): string[] {
  const reasons: string[] = [];
  if (full.tickRows <= 0) reasons.push('WINDOW_HAS_NO_BOOK_TICKS');
  if (full.venueCount < 2) reasons.push('WINDOW_HAS_LESS_THAN_TWO_VENUES');
  if (train.tickRows <= 0) reasons.push('TRAIN_WINDOW_HAS_NO_BOOK_TICKS');
  if (train.venueCount < 2) reasons.push('TRAIN_WINDOW_HAS_LESS_THAN_TWO_VENUES');
  return reasons;
}

export function nonNegativeBalances(split: Json | null): boolean {
  const balances = split?.minimumBalances;
  const rows = balances && typeof balances === 'object' ? Object.values(balances as Json) : [];
  if (rows.length === 0 || split?.cashConservation?.balanced !== true) return false;
  return rows.every((value) => {
    if (!value || typeof value !== 'object') return false;
    const row = value as Json;
    return numberValue(row.minUsdtUsd, -1) >= 0 && numberValue(row.minBaseQty, -1) >= 0;
  });
}

export function summarizeSplit(split: Json | null, name: 'train' | 'test' | 'continuous'): Json {
  if (!split) return { name, available: false };
  const directions = Object.entries((split.directions ?? {}) as Json).map(([direction, raw]) => {
    const value = (raw ?? {}) as Json;
    return {
      direction,
      actualTradeCount: numberValue(value.actualTradeCount),
      actualNetMeanBps: nullableNumber(value.actualNetMeanBps),
      actualCashFlowUsd: nullableNumber(value.actualCashFlowUsd),
    };
  });
  const startAt = nullableNumber(split.startAt);
  const endAt = nullableNumber(split.endAt);
  const trades = Array.isArray(split.trades) ? split.trades : [];
  const completeTrades = trades.filter((trade) => trade.partial === false);
  const splitUnknown = Array.isArray(split.unknown) ? split.unknown : [];
  const buyHoldUnknown = Array.isArray(split.buyHold?.unknown) ? split.buyHold.unknown : [];
  const observedReasons = [...new Set([...splitUnknown, ...buyHoldUnknown])];
  const venueReplayerDefects = [split.liquidation?.venues, split.buyHold?.venues].flatMap(
    (venues) => {
      if (typeof venues !== 'object' || venues === null || Array.isArray(venues)) return [];
      return Object.values(venues).flatMap((venue) => {
        if (typeof venue !== 'object' || venue === null || Array.isArray(venue)) return [];
        const record = venue as Json;
        return [
          ...(typeof record.replayerDefect === 'string' ? [record.replayerDefect] : []),
          ...(Array.isArray(record.replayerDefects) ? record.replayerDefects : []),
        ];
      });
    },
  );
  const replayerDefects = [
    ...new Set([
      ...(Array.isArray(split.replayerDefects) ? split.replayerDefects : []),
      ...venueReplayerDefects,
      ...observedReasons.filter((reason) => isTakerReplayDefectReason(String(reason))),
    ]),
  ];
  const unknown = observedReasons.filter((reason) => !isTakerReplayDefectReason(String(reason)));
  const actualDirectionCount = directions.filter((row) =>
    trades.some(
      (trade) =>
        trade.partial === false && `${trade.buyVenueId}->${trade.sellVenueId}` === row.direction,
    ),
  ).length;
  return {
    name,
    available: true,
    startAt,
    endAt,
    durationMs: startAt !== null && endAt !== null ? endAt - startAt : null,
    triggers: numberValue(split.triggerCount),
    signals: numberValue(split.signals),
    tradeCount: trades.length,
    completeTradeCount: completeTrades.length,
    actualDirectionCount,
    bidirectional: actualDirectionCount >= 2,
    strategyPnlUsd: nullableNumber(split.liquidation?.strategyPnlUsd),
    buyHoldMarkPnlUsd: nullableNumber(split.buyHold?.markToMarketPnlUsd),
    buyHoldLiquidationPnlUsd: nullableNumber(split.buyHold?.liquidationPnlUsd),
    strategyVsBuyHoldLiquidationPnlUsd: nullableNumber(split.strategyVsBuyHoldLiquidationPnlUsd),
    maxDrawdownUsd: nullableNumber(split.curve?.maxDrawdownUsd),
    unknown,
    replayerDefects,
    buyHoldUnknown: buyHoldUnknown.filter(
      (reason: unknown) => !isTakerReplayDefectReason(String(reason)),
    ),
    liquidationComplete: split.liquidation?.complete === true,
    buyHoldComplete: split.buyHold?.complete === true,
    cashConservation: split.cashConservation ?? null,
    residualBaseQty: split.liquidation?.residualBaseQty ?? null,
    directions,
    validity: split.validity ?? null,
  };
}

export function selectTrainRun(candidates: readonly SelectionCandidate[]): SelectionResult {
  const eligible = candidates.filter((candidate) => {
    if (candidate.error !== null || !candidate.train) return false;
    const train = candidate.train;
    const summary = summarizeSplit(train, 'train');
    return (
      summary.completeTradeCount >= STRICT_MIN_TRADES_PER_SPLIT &&
      numberValue(train.durationMs, summary.durationMs ?? -1) >= STRICT_MIN_SPLIT_MS &&
      summary.actualDirectionCount >= 2 &&
      summary.strategyPnlUsd !== null &&
      summary.strategyPnlUsd > 0 &&
      summary.buyHoldLiquidationPnlUsd !== null &&
      summary.strategyPnlUsd > summary.buyHoldLiquidationPnlUsd &&
      train.cashConservation?.balanced === true &&
      train.buyHold?.complete === true &&
      summary.unknown.length === 0 &&
      summary.replayerDefects.length === 0 &&
      nullableNumber(train.liquidation?.strategyPnlUsd) !== null &&
      train.liquidation?.complete === true &&
      nonNegativeBalances(train)
    );
  });
  if (eligible.length === 0)
    return { selected: null, eligibleCount: 0, reason: 'NO_ELIGIBLE_TRAIN_RUN' };
  eligible.sort((left, right) => {
    const leftPnl = numberValue(left.train?.liquidation?.strategyPnlUsd, Number.NEGATIVE_INFINITY);
    const rightPnl = numberValue(
      right.train?.liquidation?.strategyPnlUsd,
      Number.NEGATIVE_INFINITY,
    );
    if (rightPnl !== leftPnl) return rightPnl - leftPnl;
    const leftTrades = Array.isArray(left.train?.trades) ? left.train.trades.length : 0;
    const rightTrades = Array.isArray(right.train?.trades) ? right.train.trades.length : 0;
    if (rightTrades !== leftTrades) return rightTrades - leftTrades;
    const netDiff = numberValue(left.minNetBps) - numberValue(right.minNetBps);
    if (netDiff !== 0) return netDiff;
    return numberValue(left.clipUsd) - numberValue(right.clipUsd);
  });
  return {
    selected: eligible[0]!,
    eligibleCount: eligible.length,
    reason: 'MAX_TRAIN_LIQUIDATION_PNL_ONLY',
  };
}

export function trainEvidenceIsUnknown(candidates: readonly SelectionCandidate[]): boolean {
  return candidates.some((candidate) => {
    if (candidate.error !== null || !candidate.train) return true;
    const train = summarizeSplit(candidate.train, 'train');
    return (
      train.unknown.length > 0 ||
      train.replayerDefects.length > 0 ||
      train.liquidationComplete !== true ||
      train.buyHoldComplete !== true ||
      train.strategyPnlUsd === null ||
      train.buyHoldLiquidationPnlUsd === null
    );
  });
}

export function decideTestRecordAction(
  previous: TestRecord | undefined,
  request: TestRecordRequest,
): TestRecordAction {
  if (!previous || previous.ok === false) return { action: 'run' };
  const sameWindow =
    previous.mode === request.mode &&
    previous.snapshotStartAt === request.snapshotStartAt &&
    previous.snapshotEndAt === request.snapshotEndAt &&
    previous.testStartAt === request.testStartAt &&
    previous.testEndAt === request.testEndAt &&
    numberValue(previous.clipUsd) === numberValue(request.clipUsd) &&
    numberValue(previous.minNetBps) === numberValue(request.minNetBps);
  if (sameWindow) {
    if (
      typeof previous.executionFingerprint !== 'string' ||
      previous.executionFingerprint.trim() === ''
    ) {
      return { action: 'reject', reason: 'TEST_RECORD_INCOMPATIBLE' };
    }
    if (previous.executionFingerprint !== request.executionFingerprint) {
      return { action: 'reject', reason: 'TEST_EXECUTION_FINGERPRINT_MISMATCH' };
    }
    return { action: 'reuse' };
  }
  const overlap =
    previous.testStartAt <= request.testEndAt && request.testStartAt <= previous.testEndAt;
  return overlap
    ? { action: 'reject', reason: 'TEST_WINDOW_ALREADY_EVALUATED' }
    : { action: 'run' };
}

export function evaluateVerdict(input: {
  mode: RunMode;
  selected: boolean;
  replayError: string | null;
  feeCurrencyVerified: boolean;
  assetIdentityVerified: boolean;
  train: Json | null;
  test: Json | null;
  continuous: Json | null;
}): { status: CoinStatus; strictPositive: boolean; reasons: string[]; checks: Json } {
  const reasons = new Set<string>();
  if (input.replayError !== null) reasons.add('REPLAY_ERROR');
  if (!input.selected) reasons.add('NO_ELIGIBLE_TRAIN_RUN');
  if (!input.train || !input.test || !input.continuous) {
    reasons.add('RESULT_MISSING');
    return { status: 'UNKNOWN', strictPositive: false, reasons: [...reasons], checks: {} };
  }
  const train = summarizeSplit(input.train, 'train');
  const test = summarizeSplit(input.test, 'test');
  const continuous = summarizeSplit(input.continuous, 'continuous');
  const sampleReady =
    numberValue(train.completeTradeCount, -1) >= STRICT_MIN_TRADES_PER_SPLIT &&
    numberValue(test.completeTradeCount, -1) >= STRICT_MIN_TRADES_PER_SPLIT &&
    numberValue(train.durationMs, -1) >= STRICT_MIN_SPLIT_MS &&
    numberValue(test.durationMs, -1) >= STRICT_MIN_SPLIT_MS;
  const continuousSampleReady =
    numberValue(continuous.completeTradeCount, -1) >= STRICT_MIN_TRADES_PER_SPLIT &&
    numberValue(continuous.durationMs, -1) >= STRICT_MIN_SPLIT_MS;
  const trainBidirectional = train.actualDirectionCount >= 2;
  const testBidirectional = test.actualDirectionCount >= 2;
  const continuousBidirectional = continuous.actualDirectionCount >= 2;
  const trainBuyHoldComplete = train.buyHoldComplete;
  const testBuyHoldComplete = test.buyHoldComplete;
  const continuousBuyHoldComplete = continuous.buyHoldComplete;
  const trainPnlPositive = train.strategyPnlUsd !== null && train.strategyPnlUsd > 0;
  const testPnlPositive = test.strategyPnlUsd !== null && test.strategyPnlUsd > 0;
  const continuousPnlPositive = continuous.strategyPnlUsd !== null && continuous.strategyPnlUsd > 0;
  const trainBeatsBuyHold =
    train.strategyPnlUsd !== null &&
    train.buyHoldLiquidationPnlUsd !== null &&
    train.strategyPnlUsd > train.buyHoldLiquidationPnlUsd;
  const testBeatsBuyHold =
    test.strategyPnlUsd !== null &&
    test.buyHoldLiquidationPnlUsd !== null &&
    test.strategyPnlUsd > test.buyHoldLiquidationPnlUsd;
  const continuousBeatsBuyHold =
    continuous.strategyPnlUsd !== null &&
    continuous.buyHoldLiquidationPnlUsd !== null &&
    continuous.strategyPnlUsd > continuous.buyHoldLiquidationPnlUsd;
  const unknownFree =
    train.unknown.length === 0 &&
    test.unknown.length === 0 &&
    continuous.unknown.length === 0 &&
    train.replayerDefects.length === 0 &&
    test.replayerDefects.length === 0 &&
    continuous.replayerDefects.length === 0;
  const replayerDefectFree =
    train.replayerDefects.length === 0 &&
    test.replayerDefects.length === 0 &&
    continuous.replayerDefects.length === 0;
  const nonNegative =
    nonNegativeBalances(input.train) &&
    nonNegativeBalances(input.test) &&
    nonNegativeBalances(input.continuous);
  if (train.unknown.length || test.unknown.length) reasons.add('UNKNOWN_PRESENT');
  if (continuous.unknown.length) reasons.add('CONTINUOUS_UNKNOWN_PRESENT');
  if (!replayerDefectFree) reasons.add('REPLAYER_DEFECT_PRESENT');
  if (!input.feeCurrencyVerified) reasons.add('FEE_CURRENCY_UNVERIFIED');
  if (!input.assetIdentityVerified) reasons.add('ASSET_IDENTITY_UNVERIFIED');
  if (!trainPnlPositive) reasons.add('TRAIN_PNL_NOT_POSITIVE');
  if (!trainBeatsBuyHold) reasons.add('TRAIN_DOES_NOT_BEAT_BUY_HOLD');
  if (!testPnlPositive) reasons.add('TEST_PNL_NOT_POSITIVE');
  if (!testBeatsBuyHold) reasons.add('TEST_DOES_NOT_BEAT_BUY_HOLD');
  if (!continuousPnlPositive) reasons.add('CONTINUOUS_PNL_NOT_POSITIVE');
  if (!continuousBeatsBuyHold) reasons.add('CONTINUOUS_DOES_NOT_BEAT_BUY_HOLD');
  if (!trainBuyHoldComplete) reasons.add('TRAIN_BUY_HOLD_INCOMPLETE');
  if (!testBuyHoldComplete) reasons.add('TEST_BUY_HOLD_INCOMPLETE');
  if (!continuousBuyHoldComplete) reasons.add('CONTINUOUS_BUY_HOLD_INCOMPLETE');
  if (!train.liquidationComplete || !test.liquidationComplete)
    reasons.add('LIQUIDATION_INCOMPLETE');
  if (!continuous.liquidationComplete) reasons.add('CONTINUOUS_LIQUIDATION_INCOMPLETE');
  if (!nonNegative) reasons.add('NEGATIVE_BALANCE');
  if (numberValue(train.completeTradeCount, -1) < STRICT_MIN_TRADES_PER_SPLIT)
    reasons.add('TRAIN_TRADES_BELOW_50');
  if (numberValue(test.completeTradeCount, -1) < STRICT_MIN_TRADES_PER_SPLIT)
    reasons.add('TEST_TRADES_BELOW_50');
  if (numberValue(continuous.completeTradeCount, -1) < STRICT_MIN_TRADES_PER_SPLIT)
    reasons.add('CONTINUOUS_TRADES_BELOW_50');
  if (numberValue(train.durationMs, -1) < STRICT_MIN_SPLIT_MS)
    reasons.add('TRAIN_DURATION_BELOW_30M');
  if (numberValue(test.durationMs, -1) < STRICT_MIN_SPLIT_MS)
    reasons.add('TEST_DURATION_BELOW_30M');
  if (numberValue(continuous.durationMs, -1) < STRICT_MIN_SPLIT_MS)
    reasons.add('CONTINUOUS_DURATION_BELOW_30M');
  if (!trainBidirectional) reasons.add('TRAIN_ONE_WAY_ONLY');
  if (!testBidirectional) reasons.add('TEST_ONE_WAY_ONLY');
  if (!continuousBidirectional) reasons.add('CONTINUOUS_ONE_WAY_ONLY');
  const checks = {
    sampleReady,
    continuousSampleReady,
    trainBidirectional,
    testBidirectional,
    continuousBidirectional,
    unknownFree,
    replayerDefectFree,
    feeCurrencyVerified: input.feeCurrencyVerified,
    assetIdentityVerified: input.assetIdentityVerified,
    nonNegative,
    trainBuyHoldComplete,
    testBuyHoldComplete,
    continuousBuyHoldComplete,
    trainPnlPositive,
    testPnlPositive,
    continuousPnlPositive,
    trainBeatsBuyHold,
    testBeatsBuyHold,
    continuousBeatsBuyHold,
    trainPnlUsd: train.strategyPnlUsd,
    testPnlUsd: test.strategyPnlUsd,
    trainBuyHoldLiquidationPnlUsd: train.buyHoldLiquidationPnlUsd,
    testBuyHoldLiquidationPnlUsd: test.buyHoldLiquidationPnlUsd,
    continuousPnlUsd: continuous.strategyPnlUsd,
    continuousBuyHoldLiquidationPnlUsd: continuous.buyHoldLiquidationPnlUsd,
    trainDirections: train.actualDirectionCount,
    testDirections: test.actualDirectionCount,
    continuousDirections: continuous.actualDirectionCount,
    trainTrades: train.tradeCount,
    testTrades: test.tradeCount,
    continuousTrades: continuous.tradeCount,
    trainCompleteTrades: train.completeTradeCount,
    testCompleteTrades: test.completeTradeCount,
    continuousCompleteTrades: continuous.completeTradeCount,
    trainMaxDrawdownUsd: train.maxDrawdownUsd,
    testMaxDrawdownUsd: test.maxDrawdownUsd,
    continuousMaxDrawdownUsd: continuous.maxDrawdownUsd,
  };
  const unknownFailure =
    !unknownFree ||
    !input.feeCurrencyVerified ||
    !input.assetIdentityVerified ||
    !trainBuyHoldComplete ||
    !testBuyHoldComplete ||
    !continuousBuyHoldComplete ||
    train.strategyPnlUsd === null ||
    train.buyHoldLiquidationPnlUsd === null ||
    test.strategyPnlUsd === null ||
    test.buyHoldLiquidationPnlUsd === null ||
    continuous.strategyPnlUsd === null ||
    continuous.buyHoldLiquidationPnlUsd === null;
  if (unknownFailure)
    return { status: 'UNKNOWN', strictPositive: false, reasons: [...reasons], checks };
  const strictReady =
    sampleReady &&
    continuousSampleReady &&
    trainBidirectional &&
    testBidirectional &&
    continuousBidirectional &&
    unknownFree &&
    input.feeCurrencyVerified &&
    input.assetIdentityVerified &&
    nonNegative &&
    trainPnlPositive &&
    testPnlPositive &&
    continuousPnlPositive &&
    trainBeatsBuyHold &&
    testBeatsBuyHold &&
    continuousBeatsBuyHold;
  if (input.mode === 'DIAGNOSTIC' || !sampleReady || !continuousSampleReady)
    return { status: 'DIAGNOSTIC_ONLY', strictPositive: false, reasons: [...reasons], checks };
  if (!strictReady) return { status: 'FAIL', strictPositive: false, reasons: [...reasons], checks };
  return { status: 'STRICT_POSITIVE_CANDIDATE', strictPositive: true, reasons: [], checks };
}

export function discoverMarkets(
  dbPath: string,
  venues: readonly string[],
  requestedSymbols: 'all' | readonly string[],
): MarketConfig[] {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 15000');
    const venuePlaceholders = venues.map(() => '?').join(', ');
    const filters: string[] = ["AND UPPER(quote) = 'USDT'"];
    const params: string[] = [...venues];
    if (requestedSymbols !== 'all') {
      filters.push(
        `AND UPPER(base || '/' || quote) IN (${requestedSymbols.map(() => '?').join(', ')})`,
      );
      params.push(...requestedSymbols);
    }
    const rows = db
      .prepare(
        `SELECT base, quote, COUNT(*) AS rows_read, COUNT(DISTINCT venue_id) AS venue_count
         FROM tick_books WHERE venue_id IN (${venuePlaceholders}) ${filters.join(' ')}
         GROUP BY base, quote HAVING COUNT(DISTINCT venue_id) >= ?
         ORDER BY base, quote`,
      )
      .all(...params, venues.length) as Json[];
    return rows.map((row) => {
      const base = String(row.base).trim().toUpperCase();
      const quote = String(row.quote).trim().toUpperCase();
      return { base, quote, symbol: `${base}/${quote}`, venues: [...venues] };
    });
  } finally {
    db.close();
  }
}

function snapshotRange(
  dbPath: string,
  venues: readonly string[],
): { firstAt: number; lastAt: number } {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 15000');
    const row = db
      .prepare(
        `SELECT MIN(received_at) AS first_at, MAX(received_at) AS last_at
         FROM tick_books WHERE venue_id IN (${venues.map(() => '?').join(', ')})`,
      )
      .get(...venues) as Json;
    return { firstAt: numberValue(row.first_at), lastAt: numberValue(row.last_at) };
  } finally {
    db.close();
  }
}

function coinWindow(
  dbPath: string,
  market: MarketConfig,
  snapshotStartAt: number,
  snapshotEndAt: number,
): { firstAt: number; lastAt: number; tickRows: number; venueCount: number } {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 15000');
    const row = db
      .prepare(
        `SELECT MIN(received_at) AS first_at, MAX(received_at) AS last_at,
                COUNT(*) AS tick_rows, COUNT(DISTINCT venue_id) AS venue_count
         FROM tick_books
         WHERE base = ? AND quote = ? AND venue_id IN (${market.venues.map(() => '?').join(', ')})
           AND received_at >= ? AND received_at <= ?`,
      )
      .get(market.base, market.quote, ...market.venues, snapshotStartAt, snapshotEndAt) as Json;
    return {
      firstAt: numberValue(row.first_at),
      lastAt: numberValue(row.last_at),
      tickRows: numberValue(row.tick_rows),
      venueCount: numberValue(row.venue_count),
    };
  } finally {
    db.close();
  }
}

function removeSqliteFiles(path: string): void {
  for (const suffix of ['', '-wal', '-shm']) {
    const target = `${path}${suffix}`;
    if (existsSync(target)) rmSync(target);
  }
}

export function freezeSqliteSnapshot(
  sourcePath: string,
  destinationPath: string,
): {
  path: string;
  sha256: string;
} {
  if (!existsSync(sourcePath)) throw new Error(`snapshot source missing: ${sourcePath}`);
  mkdirSync(resolve(destinationPath, '..'), { recursive: true });
  const temporary = `${destinationPath}.${process.pid}.${Date.now()}.tmp`;
  removeSqliteFiles(temporary);
  const source = new DatabaseSync(sourcePath, { readOnly: true });
  try {
    source.exec('PRAGMA busy_timeout = 30000');
    source.exec(`VACUUM INTO ${sqlString(temporary)}`);
  } finally {
    source.close();
  }
  const digest = sha256File(temporary);
  const finalPath = `${destinationPath}.${digest}`;
  if (!existsSync(finalPath)) renameSync(temporary, finalPath);
  else removeSqliteFiles(temporary);
  return { path: finalPath, sha256: digest };
}

function prepareMarketDatabase(input: {
  destPath: string;
  wsDbPath: string;
  tradesDbPath: string;
  market: MarketConfig;
  startAt: number;
  endAt: number;
}): { path: string; tickRows: number; tradeRows: number } {
  mkdirSync(resolve(input.destPath, '..'), { recursive: true });
  removeSqliteFiles(input.destPath);
  const db = new DatabaseSync(input.destPath);
  try {
    db.exec('PRAGMA journal_mode = OFF');
    db.exec('PRAGMA synchronous = OFF');
    db.exec('PRAGMA busy_timeout = 15000');
    db.exec(`ATTACH DATABASE '${sqlPath(input.wsDbPath)}' AS source`);
    db.exec(`
      CREATE TABLE tick_books AS
      SELECT * FROM source.tick_books
      WHERE base = ${sqlString(input.market.base)} AND quote = ${sqlString(input.market.quote)}
        AND venue_id IN (${input.market.venues.map(sqlString).join(', ')})
        AND received_at >= ${input.startAt} AND received_at <= ${input.endAt}
      ORDER BY received_at, id;
      CREATE INDEX idx_tick_books_lookup ON tick_books(venue_id, unified_symbol, received_at);
    `);
    db.exec('DETACH DATABASE source');
    db.exec(`ATTACH DATABASE '${sqlPath(input.tradesDbPath)}' AS trades`);
    db.exec(`
      CREATE TABLE public_trades AS
      SELECT * FROM trades.public_trades
      WHERE base = ${sqlString(input.market.base)} AND quote = ${sqlString(input.market.quote)}
        AND venue_id IN (${input.market.venues.map(sqlString).join(', ')})
        AND local_received_at >= ${input.startAt} AND local_received_at <= ${input.endAt}
      ORDER BY local_received_at, id;
      CREATE TABLE public_trade_stream_events AS
      SELECT * FROM trades.public_trade_stream_events
      WHERE venue_id IN (${input.market.venues.map(sqlString).join(', ')})
        AND (unified_symbol IS NULL OR UPPER(unified_symbol) = ${sqlString(input.market.symbol)})
        AND (event = 'watch_started' OR (observed_at >= ${input.startAt} AND observed_at <= ${input.endAt}))
      ORDER BY observed_at, id;
    `);
    db.exec('DETACH DATABASE trades');
    const tickRows = numberValue(
      (db.prepare('SELECT COUNT(*) AS n FROM tick_books').get() as Json).n,
    );
    const tradeRows = numberValue(
      (db.prepare('SELECT COUNT(*) AS n FROM public_trades').get() as Json).n,
    );
    return { path: input.destPath, tickRows, tradeRows };
  } finally {
    db.close();
  }
}

interface RunResult {
  ok: boolean;
  code: number | null;
  stdout: string;
  stderr: string;
}

export function decideTestRecordHistoryAction(
  history: readonly TestRecord[],
  request: TestRecordRequest,
): TestRecordAction {
  for (const previous of history) {
    if (previous.ok === false) continue;
    const sameWindow =
      previous.mode === request.mode &&
      previous.snapshotStartAt === request.snapshotStartAt &&
      previous.snapshotEndAt === request.snapshotEndAt &&
      previous.testStartAt === request.testStartAt &&
      previous.testEndAt === request.testEndAt &&
      numberValue(previous.clipUsd) === numberValue(request.clipUsd) &&
      numberValue(previous.minNetBps) === numberValue(request.minNetBps);
    if (sameWindow) {
      if (
        typeof previous.executionFingerprint !== 'string' ||
        previous.executionFingerprint.trim() === ''
      ) {
        return { action: 'reject', reason: 'TEST_RECORD_INCOMPATIBLE' };
      }
      if (previous.executionFingerprint !== request.executionFingerprint) {
        return { action: 'reject', reason: 'TEST_EXECUTION_FINGERPRINT_MISMATCH' };
      }
      return { action: 'reuse' };
    }
    if (previous.testStartAt <= request.testEndAt && request.testStartAt <= previous.testEndAt) {
      return { action: 'reject', reason: 'TEST_WINDOW_ALREADY_EVALUATED' };
    }
  }
  return { action: 'run' };
}

function runProcess(command: string, args: readonly string[]): Promise<RunResult> {
  return new Promise((resolvePromise) => {
    const child = spawn(command, [...args], {
      cwd: resolve('.'),
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.on('error', (error) =>
      resolvePromise({ ok: false, code: null, stdout, stderr: String(error) }),
    );
    child.on('close', (code) => resolvePromise({ ok: code === 0, code, stdout, stderr }));
  });
}

function replayArgs(input: {
  dbPath: string;
  market: MarketConfig;
  metadataPath: string;
  feeEvidencePath: string | null;
  fees: string;
  latencyMs: number;
  maxBookAgeMs: number;
  trainFraction: string;
  initialUsdt: string;
  initialBaseUsd: string;
  clipUsd: string;
  minNetBps: string;
  depth: number;
  outPath: string;
  snapshotStartAt: number;
  snapshotEndAt: number;
  cutoffAt: number;
}): string[] {
  return [
    '--db',
    input.dbPath,
    '--venues',
    input.market.venues.join(','),
    '--symbol',
    input.market.symbol,
    '--latency-ms',
    String(input.latencyMs),
    '--max-book-age-ms',
    String(input.maxBookAgeMs),
    '--train-fraction',
    input.trainFraction,
    '--snapshot-start',
    String(input.snapshotStartAt),
    '--snapshot-end',
    String(input.snapshotEndAt),
    '--cutoff-at',
    String(input.cutoffAt),
    '--initial-usdt',
    input.initialUsdt,
    '--initial-base-usd',
    input.initialBaseUsd,
    '--trade-notional-usd',
    input.clipUsd,
    '--min-executable-net-bps',
    input.minNetBps,
    '--fees',
    input.fees,
    '--depth',
    String(input.depth),
    '--market-metadata',
    input.metadataPath,
    ...(input.feeEvidencePath === null ? [] : ['--fee-evidence', input.feeEvidencePath]),
    '--out',
    input.outPath,
  ];
}

async function runMainReplay(
  input: Parameters<typeof replayArgs>[0],
): Promise<RunResult & { payload: Json | null }> {
  const result = await runProcess(process.execPath, [TSX_CLI, MAIN_REPLAY, ...replayArgs(input)]);
  if (!result.ok || !existsSync(input.outPath)) return { ...result, payload: null };
  try {
    return { ...result, payload: readJson(input.outPath) };
  } catch (error) {
    return { ...result, ok: false, payload: null, stderr: `${result.stderr} ${String(error)}` };
  }
}

function writeCurveCsv(split: Json | null, path: string): void {
  const rows = ['at,equity_pnl_usd,equity_nav_usd,drawdown_usd'];
  if (split && Array.isArray(split.curve?.points)) {
    const initialNav = numberValue(split.initialNavUsd, 0);
    for (const point of split.curve.points as Json[]) {
      const at = nullableNumber(point.at);
      const pnl = nullableNumber(point.equityPnlUsd);
      const drawdown = nullableNumber(point.drawdownUsd);
      if (at !== null && pnl !== null && drawdown !== null)
        rows.push([at, pnl, initialNav + pnl, drawdown].map(csvCell).join(','));
    }
  }
  writeFileSync(path, `${rows.join('\n')}\n`, 'utf8');
}

function coinSlug(base: string): string {
  return base.toLowerCase().replaceAll(/[^a-z0-9_-]/g, '_');
}

async function workerMain(args: readonly string[]): Promise<Json> {
  const base = requiredOption(args, '--base').trim().toUpperCase();
  const symbol = option(args, '--symbol', `${base}/USDT`)!.trim().toUpperCase();
  const dbPath = resolve(option(args, '--db', DEFAULT_DB)!);
  const tradesDbPath = resolve(option(args, '--trades-db', DEFAULT_TRADES_DB)!);
  const outDir = resolve(option(args, '--out', DEFAULT_OUT)!);
  const metadataPath = resolve(option(args, '--market-metadata', DEFAULT_METADATA)!);
  const fees = option(args, '--fees', DEFAULT_FEES)!;
  const venues = list(option(args, '--venues', 'gateio,bitget')!).map((venue) =>
    venue.toLowerCase(),
  );
  const latencyMs = numberArg(option(args, '--latency-ms', '250')!, '--latency-ms');
  const maxBookAgeMs = numberArg(option(args, '--max-book-age-ms', '5000')!, '--max-book-age-ms');
  const trainFraction = numberArg(option(args, '--train-fraction', '0.7')!, '--train-fraction');
  if (trainFraction <= 0 || trainFraction >= 1)
    throw new Error('--train-fraction must be between 0 and 1');
  const initialUsdt = option(args, '--initial-usdt', '5')!;
  const initialBaseUsd = option(args, '--initial-base-usd', '5')!;
  const depth = numberArg(option(args, '--depth', '20')!, '--depth', 1);
  const clips = list(option(args, '--clips', DEFAULT_CLIPS.join(','))!);
  const minNetBps = list(option(args, '--min-net-bps', DEFAULT_MIN_NET_BPS.join(','))!);
  const snapshotStartAt = Math.trunc(
    numberArg(requiredOption(args, '--snapshot-start'), '--snapshot-start'),
  );
  const snapshotEndAt = Math.trunc(
    numberArg(requiredOption(args, '--snapshot-end'), '--snapshot-end'),
  );
  const runMode = option(args, '--run-mode', 'DIAGNOSTIC')!.toUpperCase() as RunMode;
  const market: MarketConfig = { base, quote: symbol.split('/')[1] ?? 'USDT', symbol, venues };
  const workerRunId = requiredOption(args, '--worker-run-id');
  const booksSnapshotSha256 = requiredOption(args, '--books-sha256');
  const tradesSnapshotSha256 = requiredOption(args, '--trades-sha256');
  const feeCurrencyPolicy = option(args, '--fee-currency-policy', 'received_asset')!;
  const feeEvidencePathRaw = option(args, '--fee-evidence', '');
  const feeEvidencePath = feeEvidencePathRaw ? resolve(feeEvidencePathRaw) : null;
  if (
    sha256File(dbPath) !== booksSnapshotSha256 ||
    sha256File(tradesDbPath) !== tradesSnapshotSha256
  ) {
    throw new Error('worker input snapshot hash mismatch');
  }
  if (market.quote !== 'USDT') throw new Error(`only USDT-quoted markets are supported: ${symbol}`);
  const coinDir = resolve(outDir, 'coins', coinSlug(base));
  const workDir = resolve(coinDir, 'work');
  mkdirSync(coinDir, { recursive: true });
  const keepWork = args.includes('--keep-work');
  const finish = (result: Json): Json => {
    const summary = {
      workerRunId,
      base,
      symbol,
      window: {
        snapshotStartAt,
        snapshotEndAt,
      },
      ...result,
    };
    writeJson(resolve(coinDir, 'summary.json'), summary);
    if (!keepWork) rmSync(workDir, { recursive: true, force: true });
    return summary;
  };
  const assetIdentity = inspectReplayAssetIdentity(readJson(metadataPath), venues, symbol);
  const fixedWindow = computeFixedReplayWindow(snapshotStartAt, snapshotEndAt, trainFraction);
  const cutoffAt = fixedWindow.cutoffAt;
  const window = coinWindow(dbPath, market, snapshotStartAt, snapshotEndAt);
  const trainWindow = coinWindow(dbPath, market, snapshotStartAt, cutoffAt);
  const coverageReasons = windowCoverageReasons(window, trainWindow);
  if (coverageReasons.length > 0) {
    return finish({
      base,
      symbol,
      status: 'UNKNOWN',
      strictPositive: false,
      reasons: coverageReasons,
      window: {
        snapshotStartAt,
        snapshotEndAt,
        firstAt: window.firstAt,
        lastAt: window.lastAt,
        cutoffAt,
        trainDurationMs: fixedWindow.trainDurationMs,
        testDurationMs: fixedWindow.testDurationMs,
        trainFirstAt: trainWindow.firstAt,
        trainLastAt: trainWindow.lastAt,
        fullTickRows: window.tickRows,
        trainTickRows: trainWindow.tickRows,
      },
      selection: null,
      frozenTest: null,
    });
  }
  const fullDb = prepareMarketDatabase({
    destPath: resolve(workDir, 'full.sqlite'),
    wsDbPath: dbPath,
    tradesDbPath,
    market,
    startAt: snapshotStartAt,
    endAt: snapshotEndAt,
  });
  const trainDb = prepareMarketDatabase({
    destPath: resolve(workDir, 'train.sqlite'),
    wsDbPath: dbPath,
    tradesDbPath,
    market,
    startAt: snapshotStartAt,
    endAt: cutoffAt,
  });
  const candidates: SelectionCandidate[] = [];
  for (const clip of clips) {
    for (const minNet of minNetBps) {
      const name = `${base.toLowerCase()}-clip${clip}-min${minNet}`;
      const outPath = resolve(coinDir, `selection-${name}.json`);
      const result = await runMainReplay({
        dbPath: trainDb.path,
        market,
        metadataPath,
        feeEvidencePath,
        fees,
        latencyMs,
        maxBookAgeMs,
        trainFraction: TRAIN_ONLY_FRACTION,
        initialUsdt,
        initialBaseUsd,
        clipUsd: clip,
        minNetBps: minNet,
        depth,
        outPath,
        snapshotStartAt,
        snapshotEndAt: cutoffAt,
        cutoffAt,
      });
      if (!result.payload) {
        candidates.push({
          name,
          clipUsd: clip,
          minNetBps: minNet,
          path: outPath,
          error: (result.stderr || result.stdout || `exit ${result.code}`)
            .trim()
            .split(/\r?\n/)
            .slice(0, 6)
            .join(' | '),
          train: null,
        });
        continue;
      }
      const lastAt = nullableNumber(result.payload.data?.lastAt);
      if (lastAt === null || lastAt > cutoffAt) {
        candidates.push({
          name,
          clipUsd: clip,
          minNetBps: minNet,
          path: outPath,
          error: `TRAIN_DB_LEAKS_TEST_DATA:${lastAt}>${cutoffAt}`,
          train: null,
        });
        continue;
      }
      candidates.push({
        name,
        clipUsd: clip,
        minNetBps: minNet,
        path: outPath,
        error: null,
        train: result.payload.splits?.train ?? null,
      });
    }
  }
  const selection = selectTrainRun(candidates);
  const selectionSummary = {
    reason: selection.reason,
    eligibleCount: selection.eligibleCount,
    usesTestForSelection: false,
    selected: selection.selected
      ? {
          name: selection.selected.name,
          clipUsd: selection.selected.clipUsd,
          minNetBps: selection.selected.minNetBps,
          train: summarizeSplit(selection.selected.train, 'train'),
        }
      : null,
    candidates: candidates.map((candidate) => ({
      name: candidate.name,
      clipUsd: candidate.clipUsd,
      minNetBps: candidate.minNetBps,
      error: candidate.error,
      train: summarizeSplit(candidate.train, 'train'),
    })),
  };
  if (!selection.selected) {
    const unknownEvidence = trainEvidenceIsUnknown(candidates);
    return finish({
      base,
      symbol,
      status: unknownEvidence ? 'UNKNOWN' : 'FAIL',
      strictPositive: false,
      reasons: unknownEvidence
        ? ['TRAIN_EVIDENCE_UNKNOWN', 'NO_ELIGIBLE_TRAIN_RUN']
        : ['NO_ELIGIBLE_TRAIN_RUN'],
      window: {
        snapshotStartAt,
        snapshotEndAt,
        firstAt: window.firstAt,
        lastAt: window.lastAt,
        cutoffAt,
        trainDurationMs: fixedWindow.trainDurationMs,
        testDurationMs: fixedWindow.testDurationMs,
        trainFirstAt: trainWindow.firstAt,
        trainLastAt: trainWindow.lastAt,
        fullTickRows: window.tickRows,
        trainTickRows: trainWindow.tickRows,
      },
      selection: selectionSummary,
      assetIdentity,
      frozenTest: null,
    });
  }
  const selected = selection.selected;
  const testRecordPath = resolve(coinDir, 'test-record.json');
  const frozenTestPath = resolve(coinDir, 'frozen-test.json');
  const executionFingerprint = computeExecutionFingerprint({
    symbol,
    venues,
    fees,
    initialUsdt,
    initialBaseUsd,
    latencyMs,
    maxBookAgeMs,
    depth,
    metadataSha256: sha256File(metadataPath),
    feeEvidenceSha256: feeEvidencePath === null ? null : sha256File(feeEvidencePath),
    booksSha256: booksSnapshotSha256,
    tradesSha256: tradesSnapshotSha256,
    feeCurrencyPolicy,
    engineSha256: replayEngineSha256(),
  });
  const request = {
    base,
    symbol,
    mode: runMode,
    snapshotStartAt,
    snapshotEndAt,
    testStartAt: cutoffAt,
    testEndAt: snapshotEndAt,
    clipUsd: selected.clipUsd,
    minNetBps: selected.minNetBps,
    executionFingerprint,
  };
  const manifestPath = resolve(outDir, 'frozen-tests.json');
  const history = existsSync(manifestPath) ? readJson(manifestPath) : { records: [] };
  const historicalRecords = Array.isArray(history.records)
    ? (history.records as TestRecord[]).filter((record) => record.base === base)
    : [];
  const previous = historicalRecords.find(
    (record) =>
      record.mode === request.mode &&
      record.snapshotStartAt === request.snapshotStartAt &&
      record.snapshotEndAt === request.snapshotEndAt &&
      record.testStartAt === request.testStartAt &&
      record.testEndAt === request.testEndAt &&
      numberValue(record.clipUsd) === numberValue(request.clipUsd) &&
      numberValue(record.minNetBps) === numberValue(request.minNetBps),
  );
  const action = decideTestRecordHistoryAction(historicalRecords, request);
  if (action.action === 'reject') {
    return finish({
      base,
      symbol,
      status: 'UNKNOWN',
      strictPositive: false,
      reasons: [action.reason],
      selection: selectionSummary,
      assetIdentity,
      frozenTest: null,
    });
  }
  let payload: Json | null = null;
  let reused = false;
  let completedTestRecord: TestRecord | null = null;
  if (action.action === 'reuse' && !existsSync(frozenTestPath)) {
    return finish({
      base,
      symbol,
      status: 'UNKNOWN',
      strictPositive: false,
      reasons: ['FROZEN_TEST_PAYLOAD_MISSING'],
      selection: selectionSummary,
      assetIdentity,
      frozenTest: null,
    });
  }
  if (action.action === 'reuse' && existsSync(frozenTestPath)) {
    const frozenPayloadSha256 = sha256File(frozenTestPath);
    if (previous?.frozenPayloadSha256 !== frozenPayloadSha256) {
      return finish({
        base,
        symbol,
        status: 'UNKNOWN',
        strictPositive: false,
        reasons: ['FROZEN_TEST_PAYLOAD_HASH_MISMATCH'],
        selection: selectionSummary,
        frozenTest: null,
      });
    }
    payload = readJson(frozenTestPath);
    reused = true;
    completedTestRecord = previous ?? null;
  } else {
    const run = await runMainReplay({
      dbPath: fullDb.path,
      market,
      metadataPath,
      feeEvidencePath,
      fees,
      latencyMs,
      maxBookAgeMs,
      trainFraction: String(trainFraction),
      initialUsdt,
      initialBaseUsd,
      clipUsd: selected.clipUsd,
      minNetBps: selected.minNetBps,
      depth,
      outPath: frozenTestPath,
      snapshotStartAt,
      snapshotEndAt,
      cutoffAt,
    });
    payload = run.payload;
    const frozenPayloadSha256 = payload ? sha256File(frozenTestPath) : null;
    const record: TestRecord = {
      ...request,
      frozenPayloadSha256,
      ok: payload !== null,
      outputPath: payload ? frozenTestPath : null,
      createdAt: new Date().toISOString(),
    };
    writeJson(testRecordPath, record);
    completedTestRecord = record;
    if (!payload) {
      return finish({
        base,
        symbol,
        status: 'UNKNOWN',
        strictPositive: false,
        reasons: [
          `REPLAY_ERROR:${(run.stderr || run.stdout || `exit ${run.code}`).trim().split(/\r?\n/).slice(0, 4).join(' | ')}`,
        ],
        selection: selectionSummary,
        frozenTest: null,
      });
    }
  }
  const train = payload.splits?.train ?? null;
  const test = payload.splits?.test ?? null;
  const continuous = payload.continuous ?? null;
  const verdict = evaluateVerdict({
    mode: runMode,
    selected: true,
    replayError: null,
    feeCurrencyVerified: payload.feeModel?.strictEligible === true,
    assetIdentityVerified: assetIdentity.verified,
    train,
    test,
    continuous,
  });
  const curvePath = resolve(coinDir, 'continuous-curve.csv');
  writeCurveCsv(continuous, curvePath);
  const summary = {
    status: verdict.status,
    strictPositive: verdict.strictPositive,
    reasons: verdict.reasons,
    checks: verdict.checks,
    assetIdentity,
    window: {
      snapshotStartAt,
      snapshotEndAt,
      firstAt: window.firstAt,
      lastAt: window.lastAt,
      cutoffAt,
      trainDurationMs: fixedWindow.trainDurationMs,
      testDurationMs: fixedWindow.testDurationMs,
      trainFirstAt: trainWindow.firstAt,
      trainLastAt: trainWindow.lastAt,
      fullTickRows: window.tickRows,
      trainTickRows: trainWindow.tickRows,
    },
    selection: selectionSummary,
    frozenTest: {
      reused,
      path: frozenTestPath,
      csv: frozenTestPath.replace(/\.json$/i, '.csv'),
      continuousCsv: frozenTestPath.replace(/\.json$/i, '.continuous.csv'),
      curveCsv: curvePath,
      train: summarizeSplit(train, 'train'),
      test: summarizeSplit(test, 'test'),
      continuous: summarizeSplit(continuous, 'continuous'),
    },
    testRecord: completedTestRecord ?? {
      ...request,
      frozenPayloadSha256: payload ? sha256File(frozenTestPath) : null,
      ok: payload !== null,
      outputPath: payload ? frozenTestPath : null,
      createdAt: new Date().toISOString(),
    },
  };
  writeJson(resolve(coinDir, 'summary.json'), summary);
  if (!keepWork) rmSync(workDir, { recursive: true, force: true });
  return summary;
}

function parseMode(raw: string | undefined): 'diagnostic' | 'final' | 'auto' {
  const value = (raw ?? 'auto').toLowerCase();
  if (value !== 'diagnostic' && value !== 'final' && value !== 'auto')
    throw new Error('--mode must be diagnostic, final or auto');
  return value;
}

async function masterMain(args: readonly string[]): Promise<void> {
  const dbPath = resolve(option(args, '--db', DEFAULT_DB)!);
  const tradesDbPath = resolve(option(args, '--trades-db', DEFAULT_TRADES_DB)!);
  const outDir = resolve(option(args, '--out', DEFAULT_OUT)!);
  const metadataPath = resolve(option(args, '--market-metadata', DEFAULT_METADATA)!);
  const fees = option(args, '--fees', DEFAULT_FEES)!;
  const venues = list(option(args, '--venues', 'gateio,bitget')!).map((venue) =>
    venue.toLowerCase(),
  );
  const symbolsRaw = option(args, '--symbols', 'all')!;
  const symbols =
    symbolsRaw.toLowerCase() === 'all'
      ? ('all' as const)
      : list(symbolsRaw).map((value) => {
          const upper = value.toUpperCase();
          return upper.includes('/') ? upper : `${upper}/USDT`;
        });
  const latencyMs = numberArg(option(args, '--latency-ms', '250')!, '--latency-ms');
  const maxBookAgeMs = numberArg(option(args, '--max-book-age-ms', '5000')!, '--max-book-age-ms');
  const trainFraction = numberArg(option(args, '--train-fraction', '0.7')!, '--train-fraction');
  if (trainFraction <= 0 || trainFraction >= 1)
    throw new Error('--train-fraction must be between 0 and 1');
  const initialUsdt = option(args, '--initial-usdt', '5')!;
  const initialBaseUsd = option(args, '--initial-base-usd', '5')!;
  const depth = numberArg(option(args, '--depth', '20')!, '--depth', 1);
  const clips = list(option(args, '--clips', DEFAULT_CLIPS.join(','))!);
  const minNetBps = list(option(args, '--min-net-bps', DEFAULT_MIN_NET_BPS.join(','))!);
  const parallel = numberArg(option(args, '--parallel', '6')!, '--parallel', 1);
  const feeCurrencyPolicy = option(args, '--fee-currency-policy', 'received_asset')!;
  const feeEvidencePathRaw = option(args, '--fee-evidence', '');
  const feeEvidencePath = feeEvidencePathRaw ? resolve(feeEvidencePathRaw) : null;
  const requestedMode = parseMode(option(args, '--mode', 'auto'));
  if (!existsSync(dbPath)) throw new Error(`database missing: ${dbPath}`);
  if (!existsSync(tradesDbPath)) throw new Error(`trades database missing: ${tradesDbPath}`);
  if (!existsSync(metadataPath)) throw new Error(`metadata missing: ${metadataPath}`);
  if (!existsSync(TSX_CLI)) throw new Error(`tsx CLI missing: ${TSX_CLI}`);
  const snapshotDir = resolve(option(args, '--snapshot-dir', resolve(outDir, '.snapshots'))!);
  const books = freezeSqliteSnapshot(dbPath, resolve(snapshotDir, 'books.sqlite'));
  const trades = freezeSqliteSnapshot(tradesDbPath, resolve(snapshotDir, 'trades.sqlite'));
  const workerRunId = createHash('sha256')
    .update(`${process.pid}:${Date.now()}:${Math.random()}`)
    .digest('hex');
  const range = snapshotRange(books.path, venues);
  const snapshotStartAt =
    option(args, '--snapshot-start') !== undefined
      ? Math.trunc(numberArg(option(args, '--snapshot-start')!, '--snapshot-start'))
      : range.firstAt;
  const snapshotEndAt =
    option(args, '--snapshot-end') !== undefined
      ? Math.trunc(numberArg(option(args, '--snapshot-end')!, '--snapshot-end'))
      : range.lastAt;
  if (snapshotStartAt >= snapshotEndAt) throw new Error('snapshot start must be before end');
  const markets = discoverMarkets(books.path, venues, symbols);
  if (markets.length === 0) throw new Error('no shared markets found');
  const fixedWindow = computeFixedReplayWindow(snapshotStartAt, snapshotEndAt, trainFraction);
  const windows = markets.map((market) => {
    const window = coinWindow(books.path, market, snapshotStartAt, snapshotEndAt);
    const trainWindow = coinWindow(books.path, market, snapshotStartAt, fixedWindow.cutoffAt);
    return {
      market,
      ...window,
      trainWindow,
      coverageReasons: windowCoverageReasons(window, trainWindow),
      cutoffAt: fixedWindow.cutoffAt,
      trainDurationMs: fixedWindow.trainDurationMs,
      testDurationMs: fixedWindow.testDurationMs,
    };
  });
  const registeredWindowBlockers =
    fixedWindow.trainDurationMs < STRICT_MIN_SPLIT_MS ||
    fixedWindow.testDurationMs < STRICT_MIN_SPLIT_MS
      ? ['REGISTERED_WINDOW_BELOW_30M_PER_SPLIT']
      : [];
  const coverageBlockers = windows
    .filter((window) => window.coverageReasons.length > 0)
    .map((window) => window.market.base);
  let effectiveMode: RunMode;
  if (requestedMode === 'diagnostic') effectiveMode = 'DIAGNOSTIC';
  else if (requestedMode === 'final') {
    if (registeredWindowBlockers.length > 0)
      throw new Error(
        `final mode requires >=30m train and test in the registered window; blockers=${registeredWindowBlockers.join(',')}`,
      );
    effectiveMode = 'FINAL';
  } else effectiveMode = registeredWindowBlockers.length === 0 ? 'FINAL' : 'DIAGNOSTIC';
  mkdirSync(outDir, { recursive: true });
  const results = new Map<string, Json>();
  let nextIndex = 0;
  const workerCount = Math.min(Math.trunc(parallel), markets.length);
  const loop = async (): Promise<void> => {
    while (true) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= markets.length) return;
      const market = markets[index]!;
      const childArgs = [
        SCRIPT_PATH,
        '--worker',
        '--base',
        market.base,
        '--symbol',
        market.symbol,
        '--db',
        books.path,
        '--trades-db',
        trades.path,
        '--out',
        outDir,
        '--market-metadata',
        metadataPath,
        '--fees',
        fees,
        '--venues',
        venues.join(','),
        '--latency-ms',
        String(latencyMs),
        '--max-book-age-ms',
        String(maxBookAgeMs),
        '--train-fraction',
        String(trainFraction),
        '--initial-usdt',
        initialUsdt,
        '--initial-base-usd',
        initialBaseUsd,
        '--depth',
        String(depth),
        '--clips',
        clips.join(','),
        '--min-net-bps',
        minNetBps.join(','),
        '--snapshot-start',
        String(snapshotStartAt),
        '--snapshot-end',
        String(snapshotEndAt),
        '--run-mode',
        effectiveMode,
        '--worker-run-id',
        workerRunId,
        '--books-sha256',
        books.sha256,
        '--trades-sha256',
        trades.sha256,
        '--fee-currency-policy',
        'received_asset',
        ...(feeEvidencePath === null ? [] : ['--fee-evidence', feeEvidencePath]),
        ...(args.includes('--keep-work') ? ['--keep-work'] : []),
      ];
      const result = await runProcess(process.execPath, [TSX_CLI, ...childArgs]);
      const summaryPath = resolve(outDir, 'coins', coinSlug(market.base), 'summary.json');
      if (result.ok && existsSync(summaryPath)) {
        try {
          const summary = readJson(summaryPath);
          if (
            summary.workerRunId === workerRunId &&
            summary.base === market.base &&
            summary.window?.snapshotStartAt === snapshotStartAt &&
            summary.window?.snapshotEndAt === snapshotEndAt
          ) {
            results.set(market.base, summary);
            continue;
          }
        } catch {
          // fall through
        }
      }
      results.set(market.base, {
        base: market.base,
        symbol: market.symbol,
        status: 'UNKNOWN',
        strictPositive: false,
        reasons: [
          `WORKER_ERROR:${(result.stderr || result.stdout || `exit ${result.code}`).trim().split(/\r?\n/).slice(0, 4).join(' | ')}`,
        ],
        checks: {},
        selection: null,
        frozenTest: null,
      });
    }
  };
  await Promise.all(Array.from({ length: workerCount }, loop));
  const coins = markets.map((market) => results.get(market.base)!).filter(Boolean);
  const statusCounts: Record<string, number> = {
    STRICT_POSITIVE_CANDIDATE: 0,
    FAIL: 0,
    DIAGNOSTIC_ONLY: 0,
    UNKNOWN: 0,
  };
  for (const coin of coins)
    statusCounts[String(coin.status)] = (statusCounts[String(coin.status)] ?? 0) + 1;
  const payload = {
    generatedAt: new Date().toISOString(),
    researchOnly: true,
    simulationOnly: true,
    mode: effectiveMode,
    source: {
      db: books.path,
      tradesDb: trades.path,
      originalDb: dbPath,
      originalTradesDb: tradesDbPath,
      booksSha256: books.sha256,
      tradesSha256: trades.sha256,
      snapshotPolicy: 'single_sqlite_vacuum_into_before_any_market_query',
      feeCurrencyPolicy,
      marketMetadata: metadataPath,
      feeEvidencePath,
      feeEvidenceSha256: feeEvidencePath === null ? null : sha256File(feeEvidencePath),
      mainReplay: MAIN_REPLAY,
      mainReplaySha256: createHash('sha256').update(readFileSync(MAIN_REPLAY)).digest('hex'),
      engineSha256: replayEngineSha256(),
      executionFingerprintSchemaVersion: 4,
    },
    snapshot: {
      startAt: snapshotStartAt,
      endAt: snapshotEndAt,
      durationMs: snapshotEndAt - snapshotStartAt,
      startIso: new Date(snapshotStartAt).toISOString(),
      endIso: new Date(snapshotEndAt).toISOString(),
    },
    constraints: {
      venues,
      latencyMs,
      maxBookAgeMs,
      depth,
      trainFraction,
      initialUsdtPerVenue: initialUsdt,
      initialBaseUsdPerVenue: initialBaseUsd,
      clipsUsd: clips,
      minNetBps,
      fees,
      trainSelection: 'MAX_TRAIN_LIQUIDATION_PNL_ONLY',
      testPolicy: 'SINGLE_FROZEN_TEST_PER_COIN_PER_WINDOW',
      unknownPolicy: 'UNKNOWN_IS_NOT_MARKET_ELIMINATION',
      strictMinimum: {
        tradesPerSplit: STRICT_MIN_TRADES_PER_SPLIT,
        splitDurationMs: STRICT_MIN_SPLIT_MS,
        bothDirections: true,
      },
    },
    sampleGate: {
      mode: effectiveMode,
      finalModeRequiresTrainAndTestEachAtLeast30m: true,
      blockers: registeredWindowBlockers,
      coverageBlockers,
      coveragePolicy: 'UNKNOWN_DOES_NOT_ELIMINATE_MARKET',
    },
    aggregate: {
      markets: markets.length,
      completed: coins.length,
      statusCounts,
      strictPositiveMarkets: statusCounts.STRICT_POSITIVE_CANDIDATE ?? 0,
      unknownMarkets: statusCounts.UNKNOWN ?? 0,
      diagnosticOnlyMarkets: statusCounts.DIAGNOSTIC_ONLY ?? 0,
      verdict:
        effectiveMode === 'DIAGNOSTIC'
          ? 'DIAGNOSTIC_ONLY'
          : (statusCounts.STRICT_POSITIVE_CANDIDATE ?? 0) > 0
            ? 'STRICT_POSITIVE_FOUND'
            : 'NO_STRICT_POSITIVE_RETURN',
    },
    coins: Object.fromEntries(coins.map((coin) => [String(coin.base), coin])),
  };
  writeJson(resolve(outDir, 'replay-new-candidate-pool.json'), payload);
  const header = [
    'market',
    'symbol',
    'status',
    'selected_clip_usd',
    'selected_min_net_bps',
    'train_trades',
    'test_trades',
    'train_duration_ms',
    'test_duration_ms',
    'train_pnl_usd',
    'test_pnl_usd',
    'test_buy_hold_liquidation_pnl_usd',
    'test_vs_buy_hold_usd',
    'test_max_drawdown_usd',
    'continuous_trades',
    'continuous_pnl_usd',
    'continuous_buy_hold_liquidation_pnl_usd',
    'continuous_vs_buy_hold_usd',
    'continuous_max_drawdown_usd',
    'train_directions',
    'test_directions',
    'continuous_directions',
    'unknown',
    'reasons',
  ];
  const csv = [header.join(',')];
  const curve = ['market,at,equity_pnl_usd,equity_nav_usd,drawdown_usd'];
  for (const coin of coins) {
    const selected = coin.selection?.selected as Json | null;
    const frozen = coin.frozenTest as Json | null;
    const train = frozen?.train as Json | null;
    const test = frozen?.test as Json | null;
    const continuous = frozen?.continuous as Json | null;
    const unknown = [
      ...(Array.isArray(train?.unknown) ? train.unknown : []),
      ...(Array.isArray(test?.unknown) ? test.unknown : []),
      ...(Array.isArray(continuous?.unknown) ? continuous.unknown : []),
    ];
    csv.push(
      [
        coin.base,
        coin.symbol,
        coin.status,
        selected?.clipUsd ?? null,
        selected?.minNetBps ?? null,
        train?.tradeCount ?? null,
        test?.tradeCount ?? null,
        train?.durationMs ?? null,
        test?.durationMs ?? null,
        train?.strategyPnlUsd ?? null,
        test?.strategyPnlUsd ?? null,
        test?.buyHoldLiquidationPnlUsd ?? null,
        test?.strategyVsBuyHoldLiquidationPnlUsd ?? null,
        test?.maxDrawdownUsd ?? null,
        continuous?.tradeCount ?? null,
        continuous?.strategyPnlUsd ?? null,
        continuous?.buyHoldLiquidationPnlUsd ?? null,
        continuous?.strategyVsBuyHoldLiquidationPnlUsd ?? null,
        continuous?.maxDrawdownUsd ?? null,
        train?.actualDirectionCount ?? null,
        test?.actualDirectionCount ?? null,
        continuous?.actualDirectionCount ?? null,
        unknown.join('|'),
        (coin.reasons ?? []).join('|'),
      ]
        .map(csvCell)
        .join(','),
    );
    const curvePath = frozen?.curveCsv;
    if (typeof curvePath === 'string' && existsSync(curvePath)) {
      for (const line of readFileSync(curvePath, 'utf8').trim().split(/\r?\n/).slice(1))
        if (line.trim()) curve.push(`${csvCell(coin.base)},${line}`);
    }
  }
  writeFileSync(resolve(outDir, 'replay-new-candidate-pool.csv'), `${csv.join('\n')}\n`, 'utf8');
  writeFileSync(
    resolve(outDir, 'replay-new-candidate-pool.curve.csv'),
    `${curve.join('\n')}\n`,
    'utf8',
  );
  const manifestPath = resolve(outDir, 'frozen-tests.json');
  const prior = existsSync(manifestPath) ? readJson(manifestPath) : { version: 1, records: [] };
  const records = Array.isArray(prior.records) ? (prior.records as TestRecord[]) : [];
  for (const coin of coins) {
    const record = coin.testRecord as TestRecord | null;
    if (!record || typeof record !== 'object') continue;
    const index = records.findIndex(
      (entry) =>
        entry.base === record.base &&
        entry.snapshotStartAt === record.snapshotStartAt &&
        entry.snapshotEndAt === record.snapshotEndAt &&
        entry.testStartAt === record.testStartAt &&
        entry.testEndAt === record.testEndAt &&
        entry.clipUsd === record.clipUsd &&
        entry.minNetBps === record.minNetBps &&
        entry.executionFingerprint === record.executionFingerprint,
    );
    if (index < 0) records.push(record);
  }
  writeJson(manifestPath, { version: 2, updatedAt: new Date().toISOString(), records });
  for (const coin of coins)
    console.log(
      JSON.stringify({
        base: coin.base,
        status: coin.status,
        selected: coin.selection?.selected
          ? {
              clipUsd: coin.selection.selected.clipUsd,
              minNetBps: coin.selection.selected.minNetBps,
              trainTrades: coin.selection.selected.train?.tradeCount ?? null,
              trainPnlUsd: coin.selection.selected.train?.strategyPnlUsd ?? null,
            }
          : null,
        test: coin.frozenTest?.test
          ? {
              trades: coin.frozenTest.test.tradeCount,
              pnlUsd: coin.frozenTest.test.strategyPnlUsd,
              buyHoldLiquidationPnlUsd: coin.frozenTest.test.buyHoldLiquidationPnlUsd,
              vsBuyHoldUsd: coin.frozenTest.test.strategyVsBuyHoldLiquidationPnlUsd,
              maxDrawdownUsd: coin.frozenTest.test.maxDrawdownUsd,
              directions: coin.frozenTest.test.actualDirectionCount,
              unknown: coin.frozenTest.test.unknown,
            }
          : null,
        continuous: coin.frozenTest?.continuous
          ? {
              trades: coin.frozenTest.continuous.tradeCount,
              pnlUsd: coin.frozenTest.continuous.strategyPnlUsd,
              buyHoldLiquidationPnlUsd: coin.frozenTest.continuous.buyHoldLiquidationPnlUsd,
              vsBuyHoldUsd: coin.frozenTest.continuous.strategyVsBuyHoldLiquidationPnlUsd,
              maxDrawdownUsd: coin.frozenTest.continuous.maxDrawdownUsd,
              directions: coin.frozenTest.continuous.actualDirectionCount,
              unknown: coin.frozenTest.continuous.unknown,
            }
          : null,
        reasons: coin.reasons,
      }),
    );
  console.log(
    JSON.stringify({
      out: resolve(outDir, 'replay-new-candidate-pool.json'),
      csv: resolve(outDir, 'replay-new-candidate-pool.csv'),
      curveCsv: resolve(outDir, 'replay-new-candidate-pool.curve.csv'),
      mode: effectiveMode,
      snapshot: payload.snapshot,
      aggregate: payload.aggregate,
    }),
  );
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes('--worker')) {
    const result = await workerMain(args);
    console.log(JSON.stringify(result));
    return;
  }
  await masterMain(args);
}

const invokedPath = process.argv[1];
if (invokedPath !== undefined && import.meta.url === pathToFileURL(resolve(invokedPath)).href) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
