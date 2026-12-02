import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

type Json = Record<string, any>;

interface CoverageEvent {
  at: number;
  venueId: string;
}

export interface CoverageSegment {
  startAt: number;
  endAt: number;
  durationMs: number;
}

interface CoverageThresholdSummary {
  maxContinuousMs: number;
  totalCoveredMs: number;
  segments: number;
  segment: CoverageSegment | null;
}

interface MarketCoverage {
  base: string;
  file: string;
  venues: string[];
  rowsByVenue: Record<string, number>;
  firstAt: number;
  lastAt: number;
  coverage: Record<string, CoverageThresholdSummary>;
}

interface DatabaseAudit {
  path: string;
  sizeBytes: number;
  sourceCounts: Array<{ venueId: string; source: string | null; rows: number }>;
  wsRows: number;
  markets: MarketCoverage[];
  error: string | null;
}

export interface MetricSummary {
  available: boolean;
  startAt: number | null;
  endAt: number | null;
  durationMs: number | null;
  trades: number;
  actualDirectionCount: number;
  directions: Record<
    string,
    { actualTradeCount: number; actualNetMeanBps: number | null; actualCashFlowUsd: number | null }
  >;
  actualNetMeanBps: number | null;
  strategyPnlUsd: number | null;
  buyHoldLiquidationPnlUsd: number | null;
  strategyVsBuyHoldLiquidationPnlUsd: number | null;
  maxDrawdownUsd: number | null;
  feesUsd: number | null;
  liquidationComplete: boolean;
  buyHoldComplete: boolean;
  unknown: string[];
  minimumBalances: Json;
  trade50Pass: boolean;
  twoWayPass: boolean;
  duration30mPass: boolean;
  validity: Json | null;
}

export interface SelectionRun {
  label: string;
  clipUsd: string;
  minNetBps: string;
  train: Pick<
    MetricSummary,
    | 'trades'
    | 'actualDirectionCount'
    | 'durationMs'
    | 'strategyPnlUsd'
    | 'liquidationComplete'
    | 'unknown'
  > & { nonNegativeBalances: boolean };
  test?: { strategyPnlUsd: number | null };
}

interface ReplayRun {
  label: string;
  clipUsd: string;
  minNetBps: string;
  path: string;
  error: string | null;
  payload: Json | null;
  train: MetricSummary | null;
  test: MetricSummary | null;
  continuous: MetricSummary | null;
}

interface CandidateMarket {
  base: string;
  symbol: string;
  sourceDb: string;
  sourceWindow: { startAt: number; endAt: number; durationMs: number };
  best30s: CoverageThresholdSummary;
  coverage5s: CoverageThresholdSummary;
  rowsByVenue: Record<string, number>;
  identityKey: string;
  identityEvidence: string;
  metadata: { generatedAt: string | null; venueConstraints: Record<string, Json> };
}

interface RunResult {
  ok: boolean;
  code: number | null;
  stdout: string;
  stderr: string;
}

const ROOT = resolve('.');
const DEFAULT_TICKS_DIR = 'data/ticks';
const DEFAULT_OUT = 'data/backtests/strict-h/historical-sweep.json';
const DEFAULT_MARKET_METADATA = 'data/backtests/dislocation-markets.json';
const REPLAY_SCRIPT = resolve('scripts/replay-taker-inventory.ts');
const TSX_CLI = resolve('node_modules/tsx/dist/cli.mjs');
const DEFAULT_TEMP_DIR = resolve('.audit-tmp/historical-sweep');

const DEFAULT_EXCLUDED_SIX = ['AEON', 'IR', 'KAT', 'KNC', 'LIGHT', 'RLS'];
const COVERAGE_THRESHOLDS = [5_000, 10_000, 30_000, 60_000] as const;
const FEES = 'gateio=2.97,bitget=2';
const LATENCY_MS = 250;
const MAX_BOOK_AGE_MS = 5_000;
const TRAIN_FRACTION = 0.7;
const INITIAL_USDT = '5';
const INITIAL_BASE_USD = '5';
const MIN_TRADES_PER_SPLIT = 50;
const MIN_SPLIT_DURATION_MS = 30 * 60 * 1_000;
const MIN_CONTINUOUS_MS = 30 * 60 * 1_000;

const IDENTITY_EVIDENCE: Record<string, { identityKey: string; source: string }> = {
  KOR: {
    identityKey: 'base:0xd3679306360705ba3580bc4130b56460fb4e6926',
    source:
      'data/ticks/candidate-pool-research.sqlite; data/backtests/strict-h/shared-discovery.json',
  },
  LIT: {
    identityKey: 'ethereum:0x232ce3bd40fcd6f80f3d55a522d03f25df784ee2',
    source:
      'data/ticks/candidate-pool-research.sqlite; data/backtests/independent-discovery-20261202/selection.json',
  },
  RAVE: {
    identityKey: 'ethereum:0x17205fab260a7a6383a81452ce6315a39370db97',
    source: 'data/backtests/independent-discovery-20261202/selection.json',
  },
  EGL1: {
    identityKey: 'bsc:0xf4b385849f2e817e92bffbfb9aeb48f950ff4444',
    source: 'data/backtests/independent-discovery-20261202/selection.json',
  },
  CUDIS: {
    identityKey: 'bsc:0xc1353d3ee02fdbd4f65f92eee543cfd709049cb1',
    source: 'data/backtests/strict-h/shared-discovery.json',
  },
};

const IDENTITY_CONFLICTS: Record<string, { reason: string; source: string }> = {
  UP: {
    reason:
      'DIFFERENT_ASSET: Bitget UP is base:0x5b2193... while Gate UP is bsc:0x000008d2...; no shared chain/address',
    source: 'data/backtests/strict-h/shared-discovery.json identityConflicts',
  },
};

const PRIOR_REJECTIONS: Record<string, { reason: string; source: string }> = {
  BLUAI: {
    reason: 'PRIOR_REJECT: permanent dislocation with no true reverse exit',
    source: 'docs/strict-inventory-replay-20261202.md',
  },
  WLFI: {
    reason: 'PRIOR_STRICT_FAILURE with the same 5+5 USDT inventory and 2.97/2 bps fee assumption',
    source: 'docs/strict-inventory-replay-20261202.md',
  },
  WARD: {
    reason: 'PRIOR_REJECT: one-way sample, negative continuous PnL, and worse than buy-hold',
    source: 'docs/strict-inventory-replay-20261202.md',
  },
};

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

function integerArg(name: string, fallback: number): number {
  const raw = arg(name, String(fallback));
  const value = Number(raw);
  if (!Number.isInteger(value)) throw new Error(`${name} must be an integer`);
  return value;
}

function numberValue(value: unknown, fallback = 0): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function asRecord(value: unknown): Json | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Json)
    : null;
}

function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.length > 2_000 ? `${message.slice(0, 2_000)}...` : message;
}

function sqlString(value: string): string {
  return `'${value.replace(/'/g, '')}'`;
}

function listSqliteFiles(dir: string): string[] {
  const result: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    const stats = statSync(path);
    if (stats.isDirectory()) {
      result.push(...listSqliteFiles(path));
    } else if (stats.isFile() && name.endsWith('.sqlite') && stats.size > 0) {
      result.push(path);
    }
  }
  return result.sort();
}

export function buildCoverageSegments(
  events: readonly CoverageEvent[],
  maxAgeMs: number,
): CoverageSegment[] {
  if (!Number.isFinite(maxAgeMs) || maxAgeMs < 0) throw new Error('maxAgeMs must be non-negative');
  const sorted = [...events].sort((left, right) => left.at - right.at);
  const lastSeen = new Map<string, number>();
  const segments: CoverageSegment[] = [];
  let segmentStart: number | null = null;
  let segmentEnd: number | null = null;
  for (const event of sorted) {
    if (!Number.isInteger(event.at) || event.at < 0) throw new Error('event.at must be an integer');
    lastSeen.set(event.venueId, event.at);
    const gateAt = lastSeen.get('gateio');
    const bitgetAt = lastSeen.get('bitget');
    const covered =
      gateAt !== undefined &&
      bitgetAt !== undefined &&
      gateAt >= event.at - maxAgeMs &&
      bitgetAt >= event.at - maxAgeMs;
    if (covered) {
      if (segmentStart === null) segmentStart = event.at;
      segmentEnd = event.at;
    } else if (segmentStart !== null && segmentEnd !== null) {
      segments.push({
        startAt: segmentStart,
        endAt: segmentEnd,
        durationMs: segmentEnd - segmentStart,
      });
      segmentStart = null;
      segmentEnd = null;
    }
  }
  if (segmentStart !== null && segmentEnd !== null) {
    segments.push({
      startAt: segmentStart,
      endAt: segmentEnd,
      durationMs: segmentEnd - segmentStart,
    });
  }
  return segments;
}

function summarizeCoverage(
  events: readonly CoverageEvent[],
  maxAgeMs: number,
): CoverageThresholdSummary {
  const segments = buildCoverageSegments(events, maxAgeMs);
  let best: CoverageSegment | null = null;
  let total = 0;
  for (const segment of segments) {
    total += segment.durationMs;
    if (best === null || segment.durationMs > best.durationMs) best = segment;
  }
  return {
    maxContinuousMs: best?.durationMs ?? 0,
    totalCoveredMs: total,
    segments: segments.length,
    segment: best,
  };
}
function scanDatabase(path: string): DatabaseAudit {
  const sizeBytes = statSync(path).size;
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    const table = db
      .prepare("SELECT 1 AS found FROM sqlite_master WHERE type='table' AND name='tick_books'")
      .get();
    if (!table) {
      return { path, sizeBytes, sourceCounts: [], wsRows: 0, markets: [], error: null };
    }
    const columns = db
      .prepare('PRAGMA table_info(tick_books)')
      .all()
      .map((row) => String((row as Json).name));
    for (const required of ['base', 'quote', 'venue_id', 'received_at', 'source']) {
      if (!columns.includes(required)) {
        return {
          path,
          sizeBytes,
          sourceCounts: [],
          wsRows: 0,
          markets: [],
          error: `tick_books missing column ${required}`,
        };
      }
    }
    const sourceCounts = db
      .prepare(
        `SELECT venue_id, source, COUNT(*) AS rows
         FROM tick_books
         GROUP BY venue_id, source
         ORDER BY venue_id, source`,
      )
      .all()
      .map((row) => {
        const record = row as Json;
        return {
          venueId: String(record.venue_id),
          source: record.source === null ? null : String(record.source),
          rows: Number(record.rows),
        };
      });
    const wsRows = Number(
      (
        db
          .prepare(
            `SELECT COUNT(*) AS n
             FROM tick_books
             WHERE venue_id IN ('gateio', 'bitget')
               AND quote = 'USDT'
               AND source = 'websocket'
               AND received_at IS NOT NULL
               AND (error IS NULL OR error = '')
               AND bids_json IS NOT NULL
               AND asks_json IS NOT NULL`,
          )
          .get() as Json
      ).n,
    );
    if (wsRows === 0) {
      return { path, sizeBytes, sourceCounts, wsRows: 0, markets: [], error: null };
    }
    const rows = db
      .prepare(
        `SELECT base, venue_id, received_at
         FROM tick_books
         WHERE venue_id IN ('gateio', 'bitget')
           AND quote = 'USDT'
           AND source = 'websocket'
           AND received_at IS NOT NULL
           AND (error IS NULL OR error = '')
           AND bids_json IS NOT NULL
           AND asks_json IS NOT NULL
         ORDER BY base ASC, received_at ASC, id ASC`,
      )
      .all() as Json[];
    const byBase = new Map<string, Map<string, number[]>>();
    for (const row of rows) {
      const base = String(row.base).toUpperCase();
      const venueId = String(row.venue_id).toLowerCase();
      const at = Number(row.received_at);
      if (!Number.isFinite(at)) continue;
      let venues = byBase.get(base);
      if (venues === undefined) {
        venues = new Map();
        byBase.set(base, venues);
      }
      let times = venues.get(venueId);
      if (times === undefined) {
        times = [];
        venues.set(venueId, times);
      }
      times.push(at);
    }
    const markets: MarketCoverage[] = [];
    for (const [base, venues] of [...byBase.entries()].sort(([left], [right]) =>
      left.localeCompare(right),
    )) {
      const venueList = [...venues.keys()].sort();
      const events: CoverageEvent[] = [];
      const rowsByVenue: Record<string, number> = {};
      let firstAt = Number.POSITIVE_INFINITY;
      let lastAt = 0;
      for (const [venueId, times] of venues) {
        rowsByVenue[venueId] = times.length;
        for (const at of times) {
          events.push({ at, venueId });
          if (at < firstAt) firstAt = at;
          if (at > lastAt) lastAt = at;
        }
      }
      if (!Number.isFinite(firstAt)) continue;
      const coverage: Record<string, CoverageThresholdSummary> = {};
      for (const threshold of COVERAGE_THRESHOLDS) {
        coverage[String(threshold)] = summarizeCoverage(events, threshold);
      }
      markets.push({
        base,
        file: relative(ROOT, path),
        venues: venueList,
        rowsByVenue,
        firstAt,
        lastAt,
        coverage,
      });
    }
    return { path, sizeBytes, sourceCounts, wsRows, markets, error: null };
  } catch (error) {
    return {
      path,
      sizeBytes,
      sourceCounts: [],
      wsRows: 0,
      markets: [],
      error: errorMessage(error),
    };
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close failures from read-only SQLite handles
    }
  }
}

function bestCoverageByBase(databases: readonly DatabaseAudit[]): Map<string, MarketCoverage[]> {
  const result = new Map<string, MarketCoverage[]>();
  for (const database of databases) {
    for (const market of database.markets) {
      if (market.venues.length < 2) continue;
      if (!market.venues.includes('gateio') || !market.venues.includes('bitget')) continue;
      const rows = result.get(market.base) ?? [];
      rows.push(market);
      result.set(market.base, rows);
    }
  }
  return result;
}

function compareCoverage(left: MarketCoverage, right: MarketCoverage): number {
  const leftFresh = left.coverage['5000']?.maxContinuousMs ?? 0;
  const rightFresh = right.coverage['5000']?.maxContinuousMs ?? 0;
  if (rightFresh !== leftFresh) return rightFresh - leftFresh;
  const leftMax = left.coverage['30000']?.maxContinuousMs ?? 0;
  const rightMax = right.coverage['30000']?.maxContinuousMs ?? 0;
  if (rightMax !== leftMax) return rightMax - leftMax;
  const leftRows = Object.values(left.rowsByVenue).reduce((sum, value) => sum + value, 0);
  const rightRows = Object.values(right.rowsByVenue).reduce((sum, value) => sum + value, 0);
  if (rightRows !== leftRows) return rightRows - leftRows;
  return left.file.localeCompare(right.file);
}

function bestMarketCoverage(candidates: readonly MarketCoverage[]): MarketCoverage {
  return [...candidates].sort(compareCoverage)[0]!;
}

function chooseWindow(
  market: MarketCoverage,
  windowMs: number,
): { startAt: number; endAt: number; durationMs: number } {
  const segment = market.coverage['30000']?.segment;
  if (!segment) throw new Error(`no 30s coverage segment for ${market.base}`);
  const endAt = Math.min(segment.endAt, segment.startAt + windowMs);
  return { startAt: segment.startAt, endAt, durationMs: endAt - segment.startAt };
}
function chooseExclusion(
  base: string,
  market: MarketCoverage,
  excludedSix: ReadonlySet<string>,
): { reason: string; source: string } | null {
  if (excludedSix.has(base)) {
    return {
      reason: 'TASK_EXCLUDED: one of the six already-proven-negative coins',
      source: '.audit-tmp/ds-group-n.json',
    };
  }
  const conflict = IDENTITY_CONFLICTS[base];
  if (conflict) return conflict;
  const prior = PRIOR_REJECTIONS[base];
  if (prior) return prior;
  if ((market.coverage['30000']?.maxContinuousMs ?? 0) < MIN_CONTINUOUS_MS) {
    return {
      reason: `INSUFFICIENT_CONTINUOUS_COVERAGE: best 30s-fresh dual-book segment is ${
        Math.round(((market.coverage['30000']?.maxContinuousMs ?? 0) / 60_000) * 10) / 10
      } min`,
      source: 'coverage audit at coverageMaxAgeMs=30000',
    };
  }
  if (IDENTITY_EVIDENCE[base] === undefined) {
    return {
      reason:
        'IDENTITY_UNVERIFIED: no existing Gate/Bitget shared-contract evidence in this repository',
      source: 'identity evidence audit',
    };
  }
  return null;
}

function compactCoverage(market: MarketCoverage): Json {
  const byThreshold: Json = {};
  for (const threshold of COVERAGE_THRESHOLDS) {
    const value = market.coverage[String(threshold)] ?? {
      maxContinuousMs: 0,
      totalCoveredMs: 0,
      segments: 0,
      segment: null,
    };
    byThreshold[String(threshold)] = {
      maxContinuousMs: value.maxContinuousMs,
      totalCoveredMs: value.totalCoveredMs,
      segments: value.segments,
      segmentStartAt: value.segment?.startAt ?? null,
      segmentEndAt: value.segment?.endAt ?? null,
    };
  }
  return {
    sourceDb: market.file,
    rowsByVenue: market.rowsByVenue,
    firstAt: market.firstAt,
    lastAt: market.lastAt,
    coverage: byThreshold,
  };
}

function loadMetadata(path: string, bases: readonly string[]): Json {
  const payload = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, '')) as Json;
  const wanted = new Set(bases);
  const markets = Array.isArray(payload.markets)
    ? payload.markets.filter(
        (market: Json) =>
          wanted.has(String(market.base).toUpperCase()) &&
          String(market.quote).toUpperCase() === 'USDT',
      )
    : [];
  return { generatedAt: payload.generatedAt ?? null, source: payload.source ?? null, markets };
}

function metadataForBase(metadata: Json, base: string): Record<string, Json> {
  const result: Record<string, Json> = {};
  for (const market of metadata.markets as Json[]) {
    if (String(market.base).toUpperCase() !== base) continue;
    if (String(market.quote).toUpperCase() !== 'USDT') continue;
    result[String(market.venueId).toLowerCase()] = market;
  }
  return result;
}
function splitMetricSummary(split: Json | null): MetricSummary | null {
  if (!split) return null;
  const directionsRaw = asRecord(split.directions) ?? {};
  const directions: MetricSummary['directions'] = {};
  for (const [key, raw] of Object.entries(directionsRaw)) {
    const direction = asRecord(raw) ?? {};
    directions[key] = {
      actualTradeCount: numberValue(direction.actualTradeCount),
      actualNetMeanBps: numberOrNull(direction.actualNetMeanBps),
      actualCashFlowUsd: numberOrNull(direction.actualCashFlowUsd),
    };
  }
  const actualDirectionCount = Object.values(directions).filter(
    (direction) => direction.actualTradeCount > 0,
  ).length;
  const trades = Array.isArray(split.trades) ? (split.trades as Json[]) : [];
  const actualNetValues = trades
    .map((trade) => numberOrNull(trade.actualNetBps))
    .filter((value): value is number => value !== null);
  const actualNetMeanBps =
    actualNetValues.length > 0
      ? actualNetValues.reduce((sum, value) => sum + value, 0) / actualNetValues.length
      : null;
  const startAt = numberOrNull(split.startAt);
  const endAt = numberOrNull(split.endAt);
  const durationMs = startAt !== null && endAt !== null ? endAt - startAt : null;
  const curve = asRecord(split.curve);
  let maxDrawdownUsd = numberOrNull(curve?.maxDrawdownUsd);
  if (maxDrawdownUsd === null) {
    let peak = 0;
    let best = 0;
    for (const trade of trades) {
      const equity = numberOrNull(trade.equityPnlUsd);
      if (equity !== null) {
        peak = Math.max(peak, equity);
        best = Math.max(best, peak - equity);
      }
    }
    const finalPnl = numberOrNull(asRecord(split.liquidation)?.strategyPnlUsd);
    if (finalPnl !== null) {
      peak = Math.max(peak, finalPnl);
      best = Math.max(best, peak - finalPnl);
    }
    maxDrawdownUsd = best;
  }
  const liquidation = asRecord(split.liquidation) ?? {};
  const buyHold = asRecord(split.buyHold) ?? {};
  const fees = asRecord(split.fees) ?? {};
  return {
    available: true,
    startAt,
    endAt,
    durationMs,
    trades: trades.length,
    actualDirectionCount,
    directions,
    actualNetMeanBps,
    strategyPnlUsd: numberOrNull(liquidation.strategyPnlUsd),
    buyHoldLiquidationPnlUsd: numberOrNull(buyHold.liquidationPnlUsd),
    strategyVsBuyHoldLiquidationPnlUsd: numberOrNull(split.strategyVsBuyHoldLiquidationPnlUsd),
    maxDrawdownUsd,
    feesUsd: numberOrNull(fees.totalFeeUsd),
    liquidationComplete: liquidation.complete === true,
    buyHoldComplete: buyHold.complete === true,
    unknown: Array.isArray(split.unknown) ? split.unknown.map(String) : [],
    minimumBalances: asRecord(split.minimumBalances) ?? {},
    trade50Pass: trades.length >= MIN_TRADES_PER_SPLIT,
    twoWayPass: actualDirectionCount >= 2,
    duration30mPass: durationMs !== null && durationMs >= MIN_SPLIT_DURATION_MS,
    validity: asRecord(split.validity),
  };
}

function nonNegativeBalances(metrics: MetricSummary): boolean {
  const entries = Object.values(metrics.minimumBalances);
  if (entries.length === 0) return false;
  return entries.every((value) => {
    const row = asRecord(value);
    if (!row) return false;
    return numberValue(row.minUsdtUsd, -1) >= 0 && numberValue(row.minBaseQty, -1) >= 0;
  });
}
export function selectTrainingRun(
  runs: readonly SelectionRun[],
  minTrades = MIN_TRADES_PER_SPLIT,
  minDurationMs = MIN_SPLIT_DURATION_MS,
): {
  selected: SelectionRun | null;
  eligibleCount: number;
  mode: 'STRICT_TRAIN_SAMPLE' | 'FALLBACK_TRAIN_PNL' | 'NONE';
  reason: string;
} {
  const valid = runs.filter(
    (run) =>
      run.train.unknown.length === 0 &&
      run.train.liquidationComplete &&
      run.train.nonNegativeBalances &&
      run.train.strategyPnlUsd !== null &&
      run.train.strategyPnlUsd !== undefined,
  );
  const strict = valid.filter(
    (run) =>
      run.train.trades >= minTrades &&
      run.train.actualDirectionCount >= 2 &&
      (run.train.durationMs ?? 0) >= minDurationMs,
  );
  const pool = strict.length > 0 ? strict : valid.filter((run) => run.train.trades > 0);
  const compare = (left: SelectionRun, right: SelectionRun): number => {
    const leftPnl = left.train.strategyPnlUsd ?? Number.NEGATIVE_INFINITY;
    const rightPnl = right.train.strategyPnlUsd ?? Number.NEGATIVE_INFINITY;
    if (rightPnl !== leftPnl) return rightPnl - leftPnl;
    if (right.train.trades !== left.train.trades) return right.train.trades - left.train.trades;
    if (numberValue(left.minNetBps) !== numberValue(right.minNetBps)) {
      return numberValue(left.minNetBps) - numberValue(right.minNetBps);
    }
    return numberValue(left.clipUsd) - numberValue(right.clipUsd);
  };
  const sorted = [...pool].sort(compare);
  if (sorted.length === 0) {
    return { selected: null, eligibleCount: 0, mode: 'NONE', reason: 'NO_ELIGIBLE_TRAIN_RUN' };
  }
  return {
    selected: sorted[0]!,
    eligibleCount: strict.length,
    mode: strict.length > 0 ? 'STRICT_TRAIN_SAMPLE' : 'FALLBACK_TRAIN_PNL',
    reason:
      strict.length > 0
        ? 'MAX_TRAIN_LIQUIDATION_PNL_AMONG_50_TRADE_TWO_WAY_RUNS'
        : 'MAX_TRAIN_LIQUIDATION_PNL_FALLBACK_INSUFFICIENT_SAMPLE',
  };
}

function strictVerdict(
  train: MetricSummary | null,
  test: MetricSummary | null,
  continuous: MetricSummary | null,
): Json {
  const reasons: string[] = [];
  if (!train || !test || !continuous) return { strictPositive: false, reasons: ['RESULT_MISSING'] };
  for (const [name, metrics] of [
    ['train', train],
    ['test', test],
    ['continuous', continuous],
  ] as const) {
    if (metrics.unknown.length > 0) reasons.push(`${name.toUpperCase()}_UNKNOWN_PRESENT`);
    if (!metrics.liquidationComplete) reasons.push(`${name.toUpperCase()}_LIQUIDATION_INCOMPLETE`);
    if (!nonNegativeBalances(metrics)) reasons.push(`${name.toUpperCase()}_NEGATIVE_BALANCE`);
  }
  if (!train.trade50Pass) reasons.push('TRAIN_TRADES_BELOW_50');
  if (!test.trade50Pass) reasons.push('TEST_TRADES_BELOW_50');
  if (!train.twoWayPass) reasons.push('TRAIN_ONE_WAY_ONLY');
  if (!test.twoWayPass) reasons.push('TEST_ONE_WAY_ONLY');
  if (!train.duration30mPass) reasons.push('TRAIN_DURATION_BELOW_30M');
  if (!test.duration30mPass) reasons.push('TEST_DURATION_BELOW_30M');
  const testPnl = test.strategyPnlUsd;
  const testBuyHold = test.buyHoldLiquidationPnlUsd;
  if (testPnl === null || testPnl <= 0) reasons.push('TEST_PNL_NOT_POSITIVE');
  if (testPnl === null || testBuyHold === null || testPnl <= testBuyHold) {
    reasons.push('TEST_DOES_NOT_BEAT_BUY_HOLD');
  }
  const continuousPnl = continuous.strategyPnlUsd;
  const continuousBuyHold = continuous.buyHoldLiquidationPnlUsd;
  if (continuousPnl === null || continuousPnl <= 0) reasons.push('CONTINUOUS_PNL_NOT_POSITIVE');
  if (continuousPnl === null || continuousBuyHold === null || continuousPnl <= continuousBuyHold) {
    reasons.push('CONTINUOUS_DOES_NOT_BEAT_BUY_HOLD');
  }
  return {
    strictPositive: reasons.length === 0,
    reasons,
    checks: {
      trainTrades: train.trades,
      testTrades: test.trades,
      trainDirections: train.actualDirectionCount,
      testDirections: test.actualDirectionCount,
      trainDurationMs: train.durationMs,
      testDurationMs: test.durationMs,
      testPnlUsd: testPnl,
      testBuyHoldLiquidationPnlUsd: testBuyHold,
      continuousPnlUsd: continuousPnl,
      continuousBuyHoldLiquidationPnlUsd: continuousBuyHold,
      continuousMaxDrawdownUsd: continuous.maxDrawdownUsd,
    },
  };
}
function runExternal(command: string, args: string[], timeoutMs: number): Promise<RunResult> {
  return new Promise((resolvePromise) => {
    const child = spawn(command, args, {
      cwd: ROOT,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        NODE_OPTIONS: [process.env.NODE_OPTIONS ?? '', '--max-old-space-size=3072']
          .filter(Boolean)
          .join(' '),
      },
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
      resolvePromise({
        ok: false,
        code: null,
        stdout,
        stderr: `${stderr}\nTIMEOUT_${timeoutMs}MS`,
      });
    }, timeoutMs);
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      resolvePromise({
        ok: false,
        code: null,
        stdout,
        stderr: `${stderr}\n${errorMessage(error)}`,
      });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolvePromise({ ok: code === 0, code, stdout, stderr });
    });
  });
}

function prepareWindowDb(input: { market: CandidateMarket; tempDir: string }): string {
  mkdirSync(input.tempDir, { recursive: true });
  const outPath = join(input.tempDir, `${input.market.base.toLowerCase()}-window.sqlite`);
  rmSync(outPath, { force: true });
  const db = new DatabaseSync(outPath);
  try {
    db.exec(`ATTACH DATABASE ${sqlString(resolve(input.market.sourceDb))} AS source`);
    const { startAt, endAt } = input.market.sourceWindow;
    db.exec(`
      CREATE TABLE tick_books AS
      SELECT *
      FROM source.tick_books
      WHERE base = ${sqlString(input.market.base)}
        AND quote = 'USDT'
        AND unified_symbol = ${sqlString(input.market.symbol)}
        AND venue_id IN ('gateio', 'bitget')
        AND source = 'websocket'
        AND received_at BETWEEN ${startAt} AND ${endAt}
        AND (error IS NULL OR error = '')
        AND bids_json IS NOT NULL
        AND asks_json IS NOT NULL
    `);
  } finally {
    db.close();
  }
  return outPath;
}
async function runCombos(input: {
  market: CandidateMarket;
  windowDb: string;
  tempDir: string;
  clips: readonly string[];
  minNets: readonly string[];
  marketMetadata: string;
}): Promise<ReplayRun[]> {
  const runs: ReplayRun[] = [];
  for (const clipUsd of input.clips) {
    for (const minNetBps of input.minNets) {
      const label = `${input.market.base.toLowerCase()}-clip${clipUsd}-min${minNetBps}`;
      const outPath = join(input.tempDir, `${label}.json`);
      const result = await runExternal(
        process.execPath,
        [
          TSX_CLI,
          REPLAY_SCRIPT,
          '--db',
          input.windowDb,
          '--venues',
          'gateio,bitget',
          '--symbol',
          input.market.symbol,
          '--latency-ms',
          String(LATENCY_MS),
          '--max-book-age-ms',
          String(MAX_BOOK_AGE_MS),
          '--train-fraction',
          String(TRAIN_FRACTION),
          '--initial-usdt',
          INITIAL_USDT,
          '--initial-base-usd',
          INITIAL_BASE_USD,
          '--trade-notional-usd',
          clipUsd,
          '--min-executable-net-bps',
          minNetBps,
          '--fees',
          FEES,
          '--depth',
          '20',
          '--market-metadata',
          input.marketMetadata,
          '--out',
          outPath,
        ],
        30 * 60 * 1_000,
      );
      if (!result.ok || !existsSync(outPath)) {
        runs.push({
          label,
          clipUsd,
          minNetBps,
          path: outPath,
          error: (result.stderr || result.stdout || `exit ${result.code}`)
            .trim()
            .split(/\r?\n/)
            .slice(-8)
            .join(' | '),
          payload: null,
          train: null,
          test: null,
          continuous: null,
        });
        continue;
      }
      const payload = JSON.parse(readFileSync(outPath, 'utf8')) as Json;
      runs.push({
        label,
        clipUsd,
        minNetBps,
        path: outPath,
        error: null,
        payload,
        train: splitMetricSummary(payload.splits?.train ?? null),
        test: splitMetricSummary(payload.splits?.test ?? null),
        continuous: splitMetricSummary(payload.continuous ?? null),
      });
    }
  }
  return runs;
}

function compactRun(run: ReplayRun): Json {
  return {
    label: run.label,
    clipUsd: run.clipUsd,
    minNetBps: run.minNetBps,
    error: run.error,
    train: run.train,
    test: run.test,
    continuous: run.continuous,
  };
}

function buildSelectionInput(runs: readonly ReplayRun[]): SelectionRun[] {
  return runs
    .filter((run) => run.train !== null)
    .map((run) => ({
      label: run.label,
      clipUsd: run.clipUsd,
      minNetBps: run.minNetBps,
      train: {
        trades: run.train!.trades,
        actualDirectionCount: run.train!.actualDirectionCount,
        durationMs: run.train!.durationMs,
        strategyPnlUsd: run.train!.strategyPnlUsd,
        liquidationComplete: run.train!.liquidationComplete,
        unknown: run.train!.unknown,
        nonNegativeBalances: nonNegativeBalances(run.train!),
      },
      test: { strategyPnlUsd: run.test?.strategyPnlUsd ?? null },
    }));
}
async function main(): Promise<void> {
  const ticksDir = resolve(arg('--ticks-dir', DEFAULT_TICKS_DIR));
  const outPath = resolve(arg('--out', DEFAULT_OUT));
  const marketMetadataPath = resolve(arg('--market-metadata', DEFAULT_MARKET_METADATA));
  const tempDir = resolve(arg('--temp-dir', DEFAULT_TEMP_DIR));
  const clips = listArg('--clip-grid', '3,4,5');
  const minNets = listArg('--min-net-bps-grid', '0,1,2');
  const windowMs = integerArg('--window-ms', 2 * 60 * 60 * 1_000);
  const coverageMaxAgeMs = integerArg('--coverage-max-age-ms', 30_000);
  const maxMarkets = integerArg('--max-markets', 0);
  if (!existsSync(REPLAY_SCRIPT)) throw new Error(`missing replay script: ${REPLAY_SCRIPT}`);
  if (!existsSync(TSX_CLI)) throw new Error(`missing tsx CLI: ${TSX_CLI}`);
  if (!existsSync(marketMetadataPath))
    throw new Error(`missing market metadata: ${marketMetadataPath}`);
  mkdirSync(tempDir, { recursive: true });
  mkdirSync(dirname(outPath), { recursive: true });
  rmSync(tempDir, { recursive: true, force: true });
  mkdirSync(tempDir, { recursive: true });

  const files = listSqliteFiles(ticksDir);
  const databases: DatabaseAudit[] = [];
  for (const file of files) {
    const audit = scanDatabase(file);
    if (audit.markets.length > 0 || audit.sourceCounts.length > 0 || audit.error !== null) {
      databases.push(audit);
    }
  }
  const candidatesByBase = bestCoverageByBase(databases);
  const excludedSix = new Set(DEFAULT_EXCLUDED_SIX);
  const excluded: Json[] = [];
  const candidateMarkets: CandidateMarket[] = [];

  for (const [base, markets] of [...candidatesByBase.entries()].sort(([left], [right]) =>
    left.localeCompare(right),
  )) {
    const best = bestMarketCoverage(markets);
    const exclusion = chooseExclusion(base, best, excludedSix);
    if (exclusion !== null) {
      excluded.push({
        base,
        reason: exclusion.reason,
        source: exclusion.source,
        bestCoverage: compactCoverage(best),
      });
      continue;
    }
    const identity = IDENTITY_EVIDENCE[base];
    if (!identity) {
      excluded.push({
        base,
        reason: 'IDENTITY_UNVERIFIED',
        source: 'identity evidence audit',
        bestCoverage: compactCoverage(best),
      });
      continue;
    }
    const metadata = loadMetadata(marketMetadataPath, [base]);
    const venueConstraints = metadataForBase(metadata, base);
    if (!venueConstraints.gateio || !venueConstraints.bitget) {
      excluded.push({
        base,
        reason: 'MARKET_METADATA_MISSING',
        source: marketMetadataPath,
        bestCoverage: compactCoverage(best),
      });
      continue;
    }
    const window = chooseWindow(best, windowMs);
    candidateMarkets.push({
      base,
      symbol: `${base}/USDT`,
      sourceDb: best.file,
      sourceWindow: window,
      best30s: best.coverage['30000']!,
      coverage5s: best.coverage['5000']!,
      rowsByVenue: best.rowsByVenue,
      identityKey: identity.identityKey,
      identityEvidence: identity.source,
      metadata: { generatedAt: metadata.generatedAt, venueConstraints },
    });
  }

  const selectedCandidates =
    maxMarkets > 0 ? candidateMarkets.slice(0, maxMarkets) : candidateMarkets;
  const markets: Json = {};
  let totalRuns = 0;
  let runsWithError = 0;
  let selectedCount = 0;
  let strictPositiveCount = 0;

  for (const market of selectedCandidates) {
    process.stdout.write(`historical-sweep: preparing ${market.base} from ${market.sourceDb}\n`);
    const windowDb = prepareWindowDb({ market, tempDir });
    const runs = await runCombos({
      market,
      windowDb,
      tempDir,
      clips,
      minNets,
      marketMetadata: marketMetadataPath,
    });
    totalRuns += runs.length;
    runsWithError += runs.filter((run) => run.error !== null).length;
    const selection = selectTrainingRun(buildSelectionInput(runs));
    const selectedRun = selection.selected
      ? (runs.find((run) => run.label === selection.selected!.label) ?? null)
      : null;
    if (selectedRun) selectedCount += 1;
    const verdict = strictVerdict(
      selectedRun?.train ?? null,
      selectedRun?.test ?? null,
      selectedRun?.continuous ?? null,
    );
    if (verdict.strictPositive === true) strictPositiveCount += 1;
    markets[market.base] = {
      symbol: market.symbol,
      identity: {
        status: 'VERIFIED',
        identityKey: market.identityKey,
        evidence: market.identityEvidence,
      },
      sourceDb: market.sourceDb,
      sourceWindow: market.sourceWindow,
      coverage: {
        coverageMaxAgeMs,
        max5sContinuousMs: market.coverage5s.maxContinuousMs,
        max30sContinuousMs: market.best30s.maxContinuousMs,
        total30sCoveredMs: market.best30s.totalCoveredMs,
        rowsByVenue: market.rowsByVenue,
      },
      metadata: {
        generatedAt: market.metadata.generatedAt,
        constraints: market.metadata.venueConstraints,
      },
      parameterGrid: { clipsUsd: clips, minNetBps: minNets },
      runs: runs.map(compactRun),
      selection: {
        mode: selection.mode,
        reason: selection.reason,
        eligibleCount: selection.eligibleCount,
        selectedLabel: selection.selected?.label ?? null,
        usedTestMetrics: false,
      },
      selectedRun: selectedRun ? compactRun(selectedRun) : null,
      strictVerdict: verdict,
    };
    process.stdout.write(
      `historical-sweep: ${market.base} selected=${selection.selected?.label ?? 'none'} strict=${String(
        verdict.strictPositive,
      )}\n`,
    );
  }
  const wsDatabases = databases.filter((database) => database.wsRows > 0);
  const restOnlyDatabases = databases.filter((database) => {
    if (database.wsRows > 0) return false;
    return database.sourceCounts.some((row) => row.source === 'rest');
  });
  const payload = {
    generatedAt: new Date().toISOString(),
    researchOnly: true,
    simulationOnly: true,
    objective:
      'Find non-six Gate/Bitget shared coins with at least 30 minutes continuous historical WS dual-book coverage and strictly evaluate them out of sample',
    feeAssumption: {
      gateioTakerBps: 2.97,
      bitgetTakerBps: 2,
      status: 'HISTORICAL_ACCOUNT_FEE_ASSUMPTION_NOT_CURRENT_PRIVATE_PROOF',
      warning:
        'These fee rates are historical account assumptions used for research, not freshly proven current private fee schedules.',
    },
    constraints: {
      venues: ['gateio', 'bitget'],
      latencyMs: LATENCY_MS,
      maxBookAgeMs: MAX_BOOK_AGE_MS,
      trainFraction: TRAIN_FRACTION,
      initialUsdtPerVenue: INITIAL_USDT,
      initialBaseUsdPerVenue: INITIAL_BASE_USD,
      depthLevels: 20,
      parameterGrid: { clipsUsd: clips, minNetBps: minNets },
      selectionPolicy: 'train-only; test is frozen and never used for selection or tie-break',
      minTradesPerSplit: MIN_TRADES_PER_SPLIT,
      minSplitDurationMs: MIN_SPLIT_DURATION_MS,
      minContinuousCoverageMs: MIN_CONTINUOUS_MS,
      coverageMaxAgeMs,
      actualMinAmountAndNotionalEnforcedByReplay: true,
      exactTakerWalk: true,
      nonNegativeInventory: true,
      terminalLiquidation:
        'walk final bids with taker fees; residual below order constraints remains UNKNOWN',
      buyHoldBenchmark: 'same initial inventory and terminal liquidation',
    },
    dataAudit: {
      ticksDir,
      sqliteFilesScanned: files.length,
      tickDatabases: databases.length,
      wsDatabases: wsDatabases.length,
      restOnlyDatabases: restOnlyDatabases.map((database) => ({
        path: database.path,
        sourceCounts: database.sourceCounts,
      })),
      wsDatabaseRows: wsDatabases.reduce((sum, database) => sum + database.wsRows, 0),
      basesWithDualWsBooks: [...candidatesByBase.keys()].sort(),
      databases: databases.map((database) => ({
        path: database.path,
        wsRows: database.wsRows,
        sourceCounts: database.sourceCounts,
        error: database.error,
        markets: database.markets.map((market) => ({
          base: market.base,
          venues: market.venues,
          rowsByVenue: market.rowsByVenue,
          max5sContinuousMs: market.coverage['5000']?.maxContinuousMs ?? 0,
          max30sContinuousMs: market.coverage['30000']?.maxContinuousMs ?? 0,
          max60sContinuousMs: market.coverage['60000']?.maxContinuousMs ?? 0,
        })),
      })),
    },
    discovery: {
      excluded,
      candidates: selectedCandidates.map((market) => ({
        base: market.base,
        symbol: market.symbol,
        sourceDb: market.sourceDb,
        sourceWindow: market.sourceWindow,
        identityKey: market.identityKey,
        identityEvidence: market.identityEvidence,
        rowsByVenue: market.rowsByVenue,
        max5sContinuousMs: market.coverage5s.maxContinuousMs,
        max30sContinuousMs: market.best30s.maxContinuousMs,
        total30sCoveredMs: market.best30s.totalCoveredMs,
        metadata: market.metadata,
      })),
    },
    aggregate: {
      candidateMarkets: selectedCandidates.length,
      runs: totalRuns,
      runsWithReplayError: runsWithError,
      marketsWithSelectedRun: selectedCount,
      strictPositiveMarkets: strictPositiveCount,
      verdict: strictPositiveCount > 0 ? 'STRICT_POSITIVE_FOUND' : 'NO_STRICT_POSITIVE_RETURN',
    },
    markets,
  };
  writeFileSync(outPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  process.stdout.write(`historical-sweep: wrote ${outPath}\n`);
}

const isMain =
  process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((error) => {
    console.error(errorMessage(error));
    process.exitCode = 1;
  });
}
