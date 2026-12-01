import { describe, expect, it } from 'vitest';
import { Decimal } from '@arb/core';
import {
  buildIndependentSplitEquity,
  buildSplitEquityCsv,
  determineSplitStatus,
  parseTrainFraction,
  SPLIT_EQUITY_CSV_HEADER,
  splitByObservationTime,
  type SplitMetrics,
} from '../lib/backtest-split.js';
import type { TickBacktestTrade } from '../lib/tick-backtest.js';

function metrics(overrides: Partial<SplitMetrics> = {}): SplitMetrics {
  return {
    observations: 10,
    samplesEvaluated: 100,
    samplesRejected: 0,
    tradeCount: 1,
    totalPnl: new Decimal(1),
    ...overrides,
  };
}

function trade(pnl: string, closedAt: number): TickBacktestTrade {
  return {
    closedAt,
    unifiedSymbol: 'WARD/USDT',
    buyVenueId: 'gateio',
    sellVenueId: 'bitget',
    direction: 'gateio->bitget',
    notional: new Decimal(5),
    grossBps: new Decimal(10),
    feesBps: new Decimal(5),
    netBps: new Decimal(5),
    pnlUsd: new Decimal(pnl),
    buyBookAgeMs: 0,
    sellBookAgeMs: 0,
    gapMs: 0,
  };
}

describe('chronological observation split', () => {
  it('splits by the full observation time range instead of shuffling', () => {
    const items = [
      { id: 'a', fetchedAt: 100 },
      { id: 'b', fetchedAt: 200 },
      { id: 'c', fetchedAt: 300 },
      { id: 'd', fetchedAt: 400 },
      { id: 'e', fetchedAt: 500 },
    ];
    const split = splitByObservationTime(items, 0.7);

    expect(split.cutoffAt).toBe(380);
    expect(split.train.map((item) => item.id)).toEqual(['a', 'b', 'c']);
    expect(split.test.map((item) => item.id)).toEqual(['d', 'e']);
    expect(split.trainEnd).toBe(300);
    expect(split.testStart).toBe(400);
  });

  it('keeps duplicate timestamps together and has no future leakage', () => {
    const items = [100, 200, 200, 300, 300, 400].map((fetchedAt, id) => ({ id, fetchedAt }));
    const split = splitByObservationTime(items, 0.5);

    expect(split.cutoffAt).toBe(250);
    expect(split.train.map((item) => item.fetchedAt)).toEqual([100, 200, 200]);
    expect(split.test.map((item) => item.fetchedAt)).toEqual([300, 300, 400]);
    expect(split.train.every((item) => item.fetchedAt <= split.cutoffAt!)).toBe(true);
    expect(split.test.every((item) => item.fetchedAt > split.cutoffAt!)).toBe(true);
    expect(split.trainEnd!).toBeLessThan(split.testStart!);
  });

  it('handles empty data and an empty test segment', () => {
    const empty = splitByObservationTime([], 0.7);
    expect(empty).toEqual({
      cutoffAt: null,
      train: [],
      test: [],
      trainStart: null,
      trainEnd: null,
      testStart: null,
      testEnd: null,
    });

    const flat = splitByObservationTime([{ fetchedAt: 100 }, { fetchedAt: 100 }], 0.7);
    expect(flat.cutoffAt).toBe(100);
    expect(flat.train).toHaveLength(2);
    expect(flat.test).toHaveLength(0);
    expect(flat.testStart).toBeNull();
  });

  it('validates the fraction and timestamps', () => {
    expect(parseTrainFraction('0.7')).toBe(0.7);
    expect(() => parseTrainFraction('0')).toThrow();
    expect(() => parseTrainFraction('1')).toThrow();
    expect(() => parseTrainFraction('not-a-number')).toThrow();
    expect(() => splitByObservationTime([{ fetchedAt: Number.NaN }], 0.7)).toThrow();
  });
});

describe('split status', () => {
  it('returns NO_EDGE when the test segment has samples but no trades', () => {
    const decision = determineSplitStatus(metrics(), metrics({ tradeCount: 0 }));
    expect(decision.status).toBe('NO_EDGE');
    expect(decision.reasons).toContain('test_no_trades');
  });

  it('returns INSUFFICIENT_SAMPLE for empty or unobserved segments', () => {
    expect(
      determineSplitStatus(
        metrics(),
        metrics({ observations: 0, samplesEvaluated: 0, tradeCount: 0 }),
      ).status,
    ).toBe('INSUFFICIENT_SAMPLE');
    expect(determineSplitStatus(metrics({ tradeCount: 0 }), metrics()).status).toBe(
      'INSUFFICIENT_SAMPLE',
    );
  });

  it('labels positive discovery results as an upper bound, never as strict', () => {
    const decision = determineSplitStatus(metrics(), metrics());
    expect(decision.status).toBe('DISCOVERY_POSITIVE_UPPER_BOUND');
    expect(decision.status).not.toContain('STRICT');
  });

  it('returns NO_EDGE for non-positive train or test pnl', () => {
    expect(determineSplitStatus(metrics(), metrics({ totalPnl: new Decimal(0) })).status).toBe(
      'NO_EDGE',
    );
    expect(determineSplitStatus(metrics({ totalPnl: new Decimal(-1) }), metrics()).status).toBe(
      'NO_EDGE',
    );
  });
});

describe('split equity csv', () => {
  it('resets equity at each split and emits the split column', () => {
    const points = buildIndependentSplitEquity({
      train: [trade('1', 1_000), trade('2', 1_100)],
      test: [trade('5', 2_000)],
    });
    expect(points.map((point) => [point.split, point.equityUsd.toFixed()])).toEqual([
      ['train', '1'],
      ['train', '3'],
      ['test', '5'],
    ]);

    const csv = buildSplitEquityCsv(points);
    const lines = csv.trimEnd().split('\n');
    expect(lines[0]).toBe(SPLIT_EQUITY_CSV_HEADER);
    expect(lines).toHaveLength(4);
    for (const line of lines) {
      expect(line.split(',')).toHaveLength(SPLIT_EQUITY_CSV_HEADER.split(',').length);
    }
    expect(lines[1]!.startsWith('train,')).toBe(true);
    expect(lines[3]!.startsWith('test,')).toBe(true);
    expect(lines[3]!.split(',')[9]).toBe('5.0000000000');
  });
});
