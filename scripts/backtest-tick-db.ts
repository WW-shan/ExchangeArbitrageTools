import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Decimal } from '@arb/core';
import {
  buildIndependentSplitEquity,
  buildSplitEquityCsv,
  determineSplitStatus,
  parseTrainFraction,
  SPLIT_STATUS_CRITERIA,
  splitByObservationTime,
  type SplitMetrics,
} from './lib/backtest-split.js';
import {
  parseBookLevels,
  runTickBacktest,
  type AggregateSummary,
  type TickBacktestResult,
  type TickBacktestTrade,
  type TickBook,
} from './lib/tick-backtest.js';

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

function parseNotionals(raw: string): Decimal[] {
  const values = listArg('--notional', raw).map((value) => new Decimal(value));
  if (values.length === 0) throw new Error('--notional must contain at least one value');
  for (const value of values) {
    if (!value.isFinite() || value.lte(0)) throw new Error('--notional values must be positive');
  }
  const seen = new Set<string>();
  return values.filter((value) => {
    const key = value.toFixed();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function parseFees(raw: string): Record<string, Decimal> {
  const fees: Record<string, Decimal> = {};
  for (const entry of raw.split(',')) {
    const value = entry.trim();
    if (!value) continue;
    const equals = value.indexOf('=');
    if (equals <= 0 || equals === value.length - 1) {
      throw new Error(`invalid --fees entry ${value}; expected venue=bps`);
    }
    const venueId = value.slice(0, equals).trim().toLowerCase();
    const fee = new Decimal(value.slice(equals + 1).trim());
    if (!venueId || !fee.isFinite() || fee.lt(0)) {
      throw new Error(`invalid --fees entry ${value}; expected venue=bps`);
    }
    fees[venueId] = fee;
  }
  if (Object.keys(fees).length === 0) throw new Error('--fees must contain at least one entry');
  return fees;
}

function numberJson(value: Decimal, digits = 10): number {
  const parsed = Number(value.toFixed(digits));
  return Object.is(parsed, -0) ? 0 : parsed;
}

function serializeAggregate(summary: AggregateSummary): Record<string, number> {
  return {
    count: summary.count,
    totalPnl: numberJson(summary.totalPnl),
    meanPnl: numberJson(summary.meanPnl),
    medianPnl: numberJson(summary.medianPnl),
    winRate: summary.winRate,
    meanNetBps: numberJson(summary.meanNetBps),
  };
}

function serializeGroups(
  groups: Record<string, AggregateSummary>,
): Record<string, Record<string, number>> {
  return Object.fromEntries(
    Object.entries(groups).map(([key, summary]) => [key, serializeAggregate(summary)]),
  );
}

function serializeTrade(trade: TickBacktestTrade): Record<string, string | number> {
  return {
    closedAt: trade.closedAt,
    unifiedSymbol: trade.unifiedSymbol,
    direction: trade.direction,
    notional: trade.notional.toFixed(),
    grossBps: numberJson(trade.grossBps),
    feesBps: numberJson(trade.feesBps),
    netBps: numberJson(trade.netBps),
    pnlUsd: numberJson(trade.pnlUsd),
    buyBookAgeMs: trade.buyBookAgeMs,
    sellBookAgeMs: trade.sellBookAgeMs,
    gapMs: trade.gapMs,
  };
}

function splitMetricsOf(result: TickBacktestResult, observations: number): SplitMetrics {
  return {
    observations,
    samplesEvaluated: result.samplesEvaluated,
    samplesRejected: result.samplesRejected,
    tradeCount: result.count,
    totalPnl: result.totalPnl,
  };
}

function serializeSplitResult(
  result: TickBacktestResult,
  input: { start: number | null; end: number | null; observations: number },
): Record<string, unknown> {
  return {
    start: input.start,
    end: input.end,
    bookCount: input.observations,
    samplesEvaluated: result.samplesEvaluated,
    samplesRejected: result.samplesRejected,
    samplesAccepted: result.samplesAccepted,
    count: result.count,
    pnl: numberJson(result.totalPnl),
    drawdown: numberJson(result.maxDrawdown),
    meanPnl: numberJson(result.meanPnl),
    medianPnl: numberJson(result.medianPnl),
    p05: numberJson(result.p05),
    p50: numberJson(result.p50),
    p95: numberJson(result.p95),
    winRate: result.winRate,
    meanNetBps: numberJson(result.meanNetBps),
    maxGapObserved: result.maxGapObserved,
    trades: result.trades.map(serializeTrade),
    byPair: serializeGroups(result.byPair),
    byDirection: serializeGroups(result.byDirection),
    byNotional: serializeGroups(result.byNotional),
    rejection: {
      count: result.samplesRejected,
      reasons: result.rejectionReasons,
    },
  };
}

function resolveSplitCsvPath(raw: string, outputDir: string, stamp: string): string {
  const fileName = `tick-backtest-equity-${stamp}.csv`;
  const trimmed = raw.trim();
  if (!trimmed) return join(outputDir, fileName);
  const target = resolve(trimmed);
  return /\.csv$/i.test(trimmed) ? target : join(target, fileName);
}

interface TickRow {
  id: number;
  venue_id: string;
  exchange_symbol: string;
  unified_symbol: string;
  base: string;
  quote: string;
  fetched_at: number;
  bids_json: string;
  asks_json: string;
}

function readBooks(db: DatabaseSync, pairs: readonly string[] | 'all'): TickBook[] {
  const table = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'tick_books'")
    .get() as { name?: string } | undefined;
  if (!table?.name) throw new Error('tick_books table not found in database');

  const where: string[] = ['error IS NULL', 'bids_json IS NOT NULL', 'asks_json IS NOT NULL'];
  const parameters: string[] = [];
  if (pairs !== 'all') {
    where.push(`unified_symbol IN (${pairs.map(() => '?').join(', ')})`);
    parameters.push(...pairs);
  }
  const rows = db
    .prepare(
      `SELECT id, venue_id, exchange_symbol, unified_symbol, base, quote, fetched_at,
              bids_json, asks_json
       FROM tick_books
       WHERE ${where.join(' AND ')}
       ORDER BY unified_symbol ASC, fetched_at ASC, id ASC`,
    )
    .all(...parameters) as unknown as TickRow[];

  return rows.map((row) => {
    const fetchedAt = Number(row.fetched_at);
    if (!Number.isFinite(fetchedAt) || fetchedAt <= 0) {
      throw new Error(`tick_books row ${row.id} has an invalid fetched_at`);
    }
    return {
      id: Number(row.id),
      venueId: String(row.venue_id),
      unifiedSymbol: String(row.unified_symbol),
      fetchedAt,
      bids: parseBookLevels(String(row.bids_json), 'bids'),
      asks: parseBookLevels(String(row.asks_json), 'asks'),
    };
  });
}

function main(): void {
  const dbPath = resolve(arg('--db', 'data/ticks/backtest-ticks.sqlite'));
  if (!existsSync(dbPath)) throw new Error(`database not found: ${dbPath}`);
  const pairsArg = arg('--pairs', 'all').trim();
  const pairs: readonly string[] | 'all' =
    pairsArg.toLowerCase() === 'all'
      ? 'all'
      : listArg('--pairs', 'all').map((pair) => pair.toUpperCase());
  const maxGapMs = Number(arg('--max-gap-ms', '250'));
  if (!Number.isInteger(maxGapMs) || maxGapMs < 0) {
    throw new Error('--max-gap-ms must be a non-negative integer');
  }
  const executionLatencyMs = Number(arg('--execution-latency-ms', '0'));
  if (!Number.isInteger(executionLatencyMs) || executionLatencyMs < 0) {
    throw new Error('--execution-latency-ms must be a non-negative integer');
  }
  const minNetBps = new Decimal(arg('--min-net-bps', '5'));
  if (!minNetBps.isFinite()) throw new Error('--min-net-bps must be finite');
  const notionals = parseNotionals(arg('--notional', '3,5,10'));
  const fees = parseFees(arg('--fees', 'gateio=2.97,bitget=2,weex=10'));
  const outputDir = resolve(arg('--out', 'data/backtests'));
  const trainFraction = parseTrainFraction(arg('--train-fraction', '0.7'));
  const splitOutputArg = arg('--split-output', '');

  const db = new DatabaseSync(dbPath, { readOnly: true });
  let books: TickBook[];
  try {
    books = readBooks(db, pairs);
  } finally {
    db.close();
  }
  if (books.length === 0) throw new Error('no captured tick books matched the requested filters');

  const venueIds = [...new Set(books.map((book) => book.venueId))].sort();
  const missingFees = venueIds.filter((venueId) => !fees[venueId] && !fees[venueId.toLowerCase()]);
  if (missingFees.length > 0) {
    throw new Error(`missing taker fee for venue(s): ${missingFees.join(', ')}; pass --fees`);
  }

  const runOptions = {
    maxGapMs,
    executionLatencyMs,
    notionalSizes: notionals,
    minNetBps,
    fees,
    pairs,
  };
  const split = splitByObservationTime(books, trainFraction);
  const trainResult = runTickBacktest(split.train, runOptions);
  const testResult = runTickBacktest(split.test, runOptions);
  const statusDecision = determineSplitStatus(
    splitMetricsOf(trainResult, split.train.length),
    splitMetricsOf(testResult, split.test.length),
  );
  const trainPayload = serializeSplitResult(trainResult, {
    start: split.trainStart,
    end: split.trainEnd,
    observations: split.train.length,
  });
  const testPayload = serializeSplitResult(testResult, {
    start: split.testStart,
    end: split.testEnd,
    observations: split.test.length,
  });
  const feeAssumptions = Object.fromEntries(
    Object.keys(fees)
      .sort()
      .map((venueId) => [venueId, numberJson(fees[venueId]!)]),
  );
  const payload = {
    generatedAt: new Date().toISOString(),
    db: dbPath,
    observationCount: books.length,
    filters: {
      pairs,
      maxGapMs,
      executionLatencyMs,
      notional: notionals.map((value) => value.toFixed()),
      minNetBps: numberJson(minNetBps),
      trainFraction,
      splitMode: 'chronological_time',
    },
    feeAssumptions,
    status: statusDecision.status,
    statusReasons: statusDecision.reasons,
    statusCriteria: SPLIT_STATUS_CRITERIA,
    assessment: 'discovery_upper_bound',
    strictReady: false,
    strictBlockers: [
      'notional_sizes_are_simulated_independently',
      'inventory_and_capital_constraints_not_modeled',
      'partial_fills_and_failure_costs_not_modeled',
      'repeated_events_can_recount_persistent_opportunities',
      'independent_episode_thresholds_not_enforced',
    ],
    split: {
      mode: 'chronological_time',
      trainFraction,
      cutoffAt: split.cutoffAt,
      trainStart: split.trainStart,
      trainEnd: split.trainEnd,
      testStart: split.testStart,
      testEnd: split.testEnd,
    },
    train: trainPayload,
    test: testPayload,
  };

  mkdirSync(outputDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const jsonPath = join(outputDir, `tick-backtest-${stamp}.json`);
  const splitCsvPath = resolveSplitCsvPath(splitOutputArg, outputDir, stamp);
  writeFileSync(jsonPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  mkdirSync(dirname(splitCsvPath), { recursive: true });
  const equityPoints = buildIndependentSplitEquity({
    train: trainResult.trades,
    test: testResult.trades,
  });
  writeFileSync(splitCsvPath, buildSplitEquityCsv(equityPoints), 'utf8');
  console.log(
    JSON.stringify({
      json: jsonPath,
      equityCsv: splitCsvPath,
      status: statusDecision.status,
      statusReasons: statusDecision.reasons,
      cutoffAt: split.cutoffAt,
      train: {
        start: split.trainStart,
        end: split.trainEnd,
        count: trainResult.count,
        pnl: numberJson(trainResult.totalPnl),
      },
      test: {
        start: split.testStart,
        end: split.testEnd,
        count: testResult.count,
        pnl: numberJson(testResult.totalPnl),
      },
    }),
  );
}

try {
  main();
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
