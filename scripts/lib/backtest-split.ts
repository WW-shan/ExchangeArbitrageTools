import type { Decimal } from '@arb/core';
import {
  buildEquityCurve,
  type EquityCurvePoint,
  type TickBacktestTrade,
} from './tick-backtest.js';

export type SplitName = 'train' | 'test';

export type SplitStatus = 'NO_EDGE' | 'INSUFFICIENT_SAMPLE' | 'DISCOVERY_POSITIVE_UPPER_BOUND';

export interface TimedObservation {
  fetchedAt: number;
}

export interface ObservationTimeSplit<T extends TimedObservation> {
  cutoffAt: number | null;
  train: T[];
  test: T[];
  trainStart: number | null;
  trainEnd: number | null;
  testStart: number | null;
  testEnd: number | null;
}

export interface SplitMetrics {
  observations: number;
  samplesEvaluated: number;
  samplesRejected: number;
  tradeCount: number;
  totalPnl: Decimal;
}

export interface SplitStatusDecision {
  status: SplitStatus;
  reasons: string[];
}

export const SPLIT_STATUS_CRITERIA = {
  minTrainTrades: 1,
  minTestTradesForPositiveStatus: 1,
  requireTrainPositivePnl: true,
  requireTestPositivePnl: true,
} as const;

function assertTrainFraction(value: number): void {
  if (!Number.isFinite(value) || value <= 0 || value >= 1) {
    throw new Error('trainFraction must be greater than 0 and less than 1');
  }
}

export function parseTrainFraction(raw: string): number {
  const value = Number(raw.trim());
  assertTrainFraction(value);
  return value;
}

function rangeOf<T extends TimedObservation>(
  items: readonly T[],
): {
  start: number | null;
  end: number | null;
} {
  if (items.length === 0) return { start: null, end: null };
  let start = Number.POSITIVE_INFINITY;
  let end = Number.NEGATIVE_INFINITY;
  for (const item of items) {
    if (!Number.isFinite(item.fetchedAt)) {
      throw new Error('fetchedAt must be finite');
    }
    if (item.fetchedAt < start) start = item.fetchedAt;
    if (item.fetchedAt > end) end = item.fetchedAt;
  }
  return { start, end };
}

export function splitByObservationTime<T extends TimedObservation>(
  items: readonly T[],
  trainFraction: number,
): ObservationTimeSplit<T> {
  assertTrainFraction(trainFraction);
  const allRange = rangeOf(items);
  if (allRange.start === null || allRange.end === null) {
    return {
      cutoffAt: null,
      train: [],
      test: [],
      trainStart: null,
      trainEnd: null,
      testStart: null,
      testEnd: null,
    };
  }
  const cutoffAt = allRange.start + Math.floor((allRange.end - allRange.start) * trainFraction);
  const train = items.filter((item) => item.fetchedAt <= cutoffAt);
  const test = items.filter((item) => item.fetchedAt > cutoffAt);
  const trainRange = rangeOf(train);
  const testRange = rangeOf(test);
  return {
    cutoffAt,
    train,
    test,
    trainStart: trainRange.start,
    trainEnd: trainRange.end,
    testStart: testRange.start,
    testEnd: testRange.end,
  };
}

export function determineSplitStatus(train: SplitMetrics, test: SplitMetrics): SplitStatusDecision {
  const insufficientReasons: string[] = [];
  if (train.observations === 0) insufficientReasons.push('train_empty');
  if (train.samplesEvaluated === 0) insufficientReasons.push('train_no_samples');
  if (train.tradeCount < SPLIT_STATUS_CRITERIA.minTrainTrades) {
    insufficientReasons.push('train_insufficient_trades');
  }
  if (test.observations === 0) insufficientReasons.push('test_empty');
  if (test.samplesEvaluated === 0) insufficientReasons.push('test_no_samples');
  if (insufficientReasons.length > 0) {
    return { status: 'INSUFFICIENT_SAMPLE', reasons: insufficientReasons };
  }
  if (test.tradeCount === 0) {
    return { status: 'NO_EDGE', reasons: ['test_no_trades'] };
  }
  if (test.tradeCount < SPLIT_STATUS_CRITERIA.minTestTradesForPositiveStatus) {
    return { status: 'INSUFFICIENT_SAMPLE', reasons: ['test_insufficient_trades'] };
  }
  if (SPLIT_STATUS_CRITERIA.requireTestPositivePnl && test.totalPnl.lte(0)) {
    return { status: 'NO_EDGE', reasons: ['test_pnl_not_positive'] };
  }
  if (SPLIT_STATUS_CRITERIA.requireTrainPositivePnl && train.totalPnl.lte(0)) {
    return { status: 'NO_EDGE', reasons: ['train_pnl_not_positive'] };
  }
  return { status: 'DISCOVERY_POSITIVE_UPPER_BOUND', reasons: [] };
}

export interface SplitEquityPoint extends EquityCurvePoint {
  split: SplitName;
}

export function buildIndependentSplitEquity(input: {
  train: readonly TickBacktestTrade[];
  test: readonly TickBacktestTrade[];
}): SplitEquityPoint[] {
  return (['train', 'test'] as const).flatMap((split) =>
    buildEquityCurve(input[split]).map((point) => ({ split, ...point })),
  );
}

function csvCell(value: string | number): string {
  const text = String(value);
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

export const SPLIT_EQUITY_CSV_HEADER =
  'split,closed_at,unified_symbol,direction,notional,gross_bps,fees_bps,net_bps,pnl_usd,equity_usd,drawdown_usd,buy_book_age_ms,sell_book_age_ms,gap_ms';

export function buildSplitEquityCsv(points: readonly SplitEquityPoint[]): string {
  const rows = points.map((point) =>
    [
      point.split,
      point.trade.closedAt,
      point.trade.unifiedSymbol,
      point.trade.direction,
      point.trade.notional.toFixed(),
      point.trade.grossBps.toFixed(6),
      point.trade.feesBps.toFixed(6),
      point.trade.netBps.toFixed(6),
      point.trade.pnlUsd.toFixed(10),
      point.equityUsd.toFixed(10),
      point.drawdownUsd.toFixed(10),
      point.trade.buyBookAgeMs,
      point.trade.sellBookAgeMs,
      point.trade.gapMs,
    ]
      .map(csvCell)
      .join(','),
  );
  return `${[SPLIT_EQUITY_CSV_HEADER, ...rows].join('\n')}\n`;
}
