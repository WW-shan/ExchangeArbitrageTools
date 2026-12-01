import { describe, expect, it } from 'vitest';
import { Decimal } from '@arb/core';
import {
  buildBuyAndHoldBenchmark,
  comparePortfolioToBuyHold,
  type PortfolioBenchmarkComparablePoint,
  type PortfolioBenchmarkInput,
  type PortfolioBenchmarkPoint,
} from '../lib/portfolio-benchmark.js';
import type { BookLevel, TickBook } from '../lib/tick-backtest.js';

const D = (value: string | number): Decimal => new Decimal(value);

function levels(entries: ReadonlyArray<readonly [string, string]>): BookLevel[] {
  return entries.map(([price, amount]) => ({ price: D(price), amount: D(amount) }));
}

function book(
  id: number,
  venueId: string,
  fetchedAt: number,
  bids: ReadonlyArray<readonly [string, string]>,
): TickBook {
  return {
    id,
    venueId,
    unifiedSymbol: 'WARD/USDT',
    fetchedAt,
    asks: levels([['101', '100']]),
    bids: levels(bids),
  };
}

function inventory(usdt: string, base: string, costBasisUsd: string) {
  return { usdt: D(usdt), base: D(base), costBasisUsd: D(costBasisUsd) };
}

function baselinePoint(
  timestamp: number,
  equityUsd: string,
  initialCostUsd: string,
  totalPnlUsd: string,
  drawdownUsd = '0',
): PortfolioBenchmarkPoint {
  return {
    timestamp,
    equityUsd: D(equityUsd),
    initialCostUsd: D(initialCostUsd),
    totalPnlUsd: D(totalPnlUsd),
    drawdownUsd: D(drawdownUsd),
    complete: true,
    missingVenues: [],
  };
}

function strategyPoint(
  timestamp: number,
  equityUsd: string,
  totalPnlUsd: string,
): PortfolioBenchmarkComparablePoint {
  return { timestamp, equityUsd: D(equityUsd), totalPnlUsd: D(totalPnlUsd) };
}

describe('portfolio buy-and-hold benchmark', () => {
  it('marks a falling base price and records drawdown from an explicit initial point', () => {
    const input: PortfolioBenchmarkInput = {
      initialAt: 900,
      timeline: [900, 1_000],
      initialInventories: {
        gateio: inventory('0', '2', '200'),
        bitget: inventory('100', '0', '0'),
      },
      books: {
        gateio: [book(1, 'gateio', 900, [['100', '2']]), book(2, 'gateio', 1_000, [['90', '2']])],
        bitget: [book(3, 'bitget', 1_000, [['1', '100']])],
      },
      feeBps: { gateio: D(0), bitget: D(0) },
    };

    const points = buildBuyAndHoldBenchmark(input);

    expect(points).toHaveLength(2);
    expect(points[0]!.timestamp).toBe(900);
    expect(points[0]!.equityUsd?.toFixed()).toBe('300');
    expect(points[0]!.totalPnlUsd?.toFixed()).toBe('0');
    expect(points[1]!.equityUsd?.toFixed()).toBe('280');
    expect(points[1]!.initialCostUsd.toFixed()).toBe('300');
    expect(points[1]!.totalPnlUsd?.toFixed()).toBe('-20');
    expect(points[1]!.drawdownUsd?.toFixed()).toBe('20');
  });

  it('deducts quote fees from executable bid depth', () => {
    const points = buildBuyAndHoldBenchmark({
      initialAt: 900,
      timeline: [1_000],
      initialInventories: {
        gateio: inventory('0', '2', '200'),
      },
      books: {
        gateio: [
          book(1, 'gateio', 900, [
            ['100', '1'],
            ['90', '1'],
          ]),
          book(2, 'gateio', 1_000, [
            ['100', '1'],
            ['90', '1'],
          ]),
        ],
      },
      feeBps: { gateio: D(100) },
    });

    expect(points).toHaveLength(2);
    expect(points[1]!.equityUsd?.toFixed()).toBe('188.1');
    expect(points[1]!.totalPnlUsd?.toFixed()).toBe('-11.9');
  });

  it('uses only books known at each timestamp and never future data', () => {
    const points = buildBuyAndHoldBenchmark({
      initialAt: 900,
      timeline: [900, 1_000, 1_100],
      initialInventories: {
        gateio: inventory('0', '2', '200'),
        bitget: inventory('100', '0', '0'),
      },
      books: {
        gateio: [book(1, 'gateio', 900, [['100', '2']]), book(2, 'gateio', 1_100, [['50', '2']])],
        bitget: [book(3, 'bitget', 1_000, [['1', '100']])],
      },
      feeBps: { gateio: D(0), bitget: D(0) },
    });

    expect(points.map((entry) => entry.timestamp)).toEqual([900, 1_000, 1_100]);
    expect(points[1]!.equityUsd?.toFixed()).toBe('300');
    expect(points[1]!.totalPnlUsd?.toFixed()).toBe('0');
    expect(points[2]!.equityUsd?.toFixed()).toBe('200');
    expect(points[2]!.totalPnlUsd?.toFixed()).toBe('-100');
  });

  it('marks an execution timestamp with the latest at-or-before book', () => {
    const points = buildBuyAndHoldBenchmark({
      initialAt: 1_000,
      timeline: [1_000, 1_250, 2_000],
      initialInventories: {
        gateio: inventory('0', '2', '200'),
        bitget: inventory('100', '0', '0'),
      },
      books: {
        gateio: [book(1, 'gateio', 1_000, [['90', '2']]), book(2, 'gateio', 2_000, [['50', '2']])],
        bitget: [book(3, 'bitget', 1_000, [['1', '100']])],
      },
      feeBps: { gateio: D(0), bitget: D(0) },
    });

    expect(points.find((entry) => entry.timestamp === 1_250)?.equityUsd?.toFixed()).toBe('280');
    expect(points.find((entry) => entry.timestamp === 2_000)?.equityUsd?.toFixed()).toBe('200');
  });

  it('keeps an initial cost-basis point but reports incomplete when a base venue has no book yet', () => {
    const benchmark = buildBuyAndHoldBenchmark({
      initialAt: 500,
      timeline: [500, 1_000],
      initialInventories: {
        gateio: inventory('0', '2', '200'),
        bitget: inventory('100', '0', '0'),
      },
      books: {
        gateio: [book(1, 'gateio', 1_000, [['90', '2']])],
        bitget: [book(2, 'bitget', 1_000, [['1', '100']])],
      },
      feeBps: { gateio: D(0), bitget: D(0) },
    });
    const comparison = comparePortfolioToBuyHold(
      [
        { timestamp: 500, equityUsd: D('300'), totalPnlUsd: D('0') },
        { timestamp: 1_000, equityUsd: D('280'), totalPnlUsd: D('-20') },
      ],
      benchmark,
    );

    expect(benchmark[0]!.timestamp).toBe(500);
    expect(benchmark[0]!.equityUsd?.toFixed()).toBe('300');
    expect(benchmark[0]!.complete).toBe(false);
    expect(comparison.initialComplete).toBe(false);
    expect(comparison.complete).toBe(false);
    expect(comparison.missingBaselineTimestamps).toContain(500);
  });

  it('retains an explicit unknown final point when the strategy end cannot be priced', () => {
    const benchmark = buildBuyAndHoldBenchmark({
      initialAt: 1_000,
      timeline: [1_000, 2_000],
      initialInventories: {
        gateio: inventory('0', '2', '200'),
        bitget: inventory('100', '0', '0'),
      },
      books: {
        gateio: [],
        bitget: [book(2, 'bitget', 1_000, [['1', '100']])],
      },
      feeBps: { gateio: D(0), bitget: D(0) },
    });
    const comparison = comparePortfolioToBuyHold(
      [
        { timestamp: 1_000, equityUsd: D('300'), totalPnlUsd: D('0') },
        { timestamp: 2_000, equityUsd: D('200'), totalPnlUsd: D('-100') },
      ],
      benchmark,
    );

    const finalPoint = benchmark.at(-1)!;
    expect(finalPoint.timestamp).toBe(2_000);
    expect(finalPoint.complete).toBe(false);
    expect(finalPoint.equityUsd).toBeNull();
    expect(comparison.finalComplete).toBe(false);
    expect(comparison.baselineLastAt).toBe(2_000);
    expect(comparison.baselineLastKnownAt).toBeNull();
    expect(comparison.complete).toBe(false);
  });

  it('distinguishes the comparison interval end from the last known baseline point', () => {
    const comparison = comparePortfolioToBuyHold(
      [strategyPoint(900, '200', '0'), strategyPoint(2_000, '220', '20')],
      [baselinePoint(900, '180', '200', '-20')],
    );

    expect(comparison.baselineFirstAt).toBe(900);
    expect(comparison.baselineLastAt).toBe(2_000);
    expect(comparison.baselineFirstKnownAt).toBe(900);
    expect(comparison.baselineLastKnownAt).toBe(900);
    expect(comparison.finalComplete).toBe(false);
    expect(comparison.complete).toBe(false);
    expect(comparison.missingBaselineTimestamps).toEqual([2_000]);
  });

  it('compares strategy and baseline pnl only at matching timestamps', () => {
    const strategy = [strategyPoint(1_000, '195', '-5'), strategyPoint(2_000, '230', '30')];
    const baseline = [
      baselinePoint(1_000, '180', '200', '-20'),
      baselinePoint(2_000, '210', '200', '10'),
    ];

    const comparison = comparePortfolioToBuyHold(strategy, baseline);

    expect(comparison.complete).toBe(true);
    expect(comparison.initialComplete).toBe(true);
    expect(comparison.finalComplete).toBe(true);
    expect(comparison.strategyFirstAt).toBe(1_000);
    expect(comparison.strategyLastAt).toBe(2_000);
    expect(comparison.baselineFirstAt).toBe(1_000);
    expect(comparison.baselineLastAt).toBe(2_000);
    expect(comparison.baselineFirstKnownAt).toBe(1_000);
    expect(comparison.baselineLastKnownAt).toBe(2_000);
    expect(comparison.missingBaselineTimestamps).toEqual([]);
    expect(comparison.points).toHaveLength(2);
    expect(comparison.points[0]!.strategyGainVsBuyHoldUsd.toFixed()).toBe('15');
    expect(comparison.points[1]!.strategyGainVsBuyHoldUsd.toFixed()).toBe('20');
  });

  it('merges duplicate strategy timestamps instead of throwing', () => {
    const comparison = comparePortfolioToBuyHold(
      [strategyPoint(1_000, '195', '-5'), strategyPoint(1_000, '203', '3')],
      [baselinePoint(1_000, '180', '200', '-20')],
    );

    expect(comparison.complete).toBe(true);
    expect(comparison.points).toHaveLength(1);
    expect(comparison.points[0]!.strategyTotalPnlUsd.toFixed()).toBe('3');
    expect(comparison.points[0]!.strategyGainVsBuyHoldUsd.toFixed()).toBe('23');
  });

  it('does not fabricate a gain when the baseline point is missing', () => {
    const comparison = comparePortfolioToBuyHold(
      [strategyPoint(1_000, '195', '-5'), strategyPoint(1_500, '220', '20')],
      [baselinePoint(1_000, '180', '200', '-20')],
    );

    expect(comparison.complete).toBe(false);
    expect(comparison.baselineLastAt).toBe(1_500);
    expect(comparison.baselineLastKnownAt).toBe(1_000);
    expect(comparison.missingBaselineTimestamps).toEqual([1_500]);
    expect(comparison.points).toHaveLength(1);
    expect(comparison.points[0]!.timestamp).toBe(1_000);
    expect(comparison.points.some((entry) => entry.timestamp === 1_500)).toBe(false);
  });
});
