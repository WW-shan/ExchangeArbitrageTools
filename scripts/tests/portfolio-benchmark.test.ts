import { describe, expect, it } from 'vitest';
import { Decimal } from '@arb/core';
import {
  buildBuyAndHoldBenchmark,
  comparePortfolioToBuyHold,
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

function point(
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
  };
}

describe('portfolio buy-and-hold benchmark', () => {
  it('marks a falling base price and records drawdown', () => {
    const input: PortfolioBenchmarkInput = {
      initialInventories: {
        gateio: inventory('0', '2', '200'),
        bitget: inventory('100', '0', '0'),
      },
      books: {
        gateio: [book(1, 'gateio', 1_000, [['90', '2']])],
        bitget: [book(2, 'bitget', 1_000, [['1', '100']])],
      },
      feeBps: { gateio: D(0), bitget: D(0) },
    };

    const points = buildBuyAndHoldBenchmark(input);

    expect(points).toHaveLength(1);
    expect(points[0]!.equityUsd.toFixed()).toBe('280');
    expect(points[0]!.initialCostUsd.toFixed()).toBe('300');
    expect(points[0]!.totalPnlUsd.toFixed()).toBe('-20');
    expect(points[0]!.drawdownUsd.toFixed()).toBe('20');
  });

  it('deducts quote fees from executable bid depth', () => {
    const points = buildBuyAndHoldBenchmark({
      initialInventories: {
        gateio: inventory('0', '2', '200'),
      },
      books: {
        gateio: [
          book(1, 'gateio', 1_000, [
            ['100', '1'],
            ['90', '1'],
          ]),
        ],
      },
      feeBps: { gateio: D(100) },
    });

    expect(points).toHaveLength(1);
    expect(points[0]!.equityUsd.toFixed()).toBe('188.1');
    expect(points[0]!.totalPnlUsd.toFixed()).toBe('-11.9');
  });

  it('uses only books known at each timestamp and never future data', () => {
    const points = buildBuyAndHoldBenchmark({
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
    expect(points[1]!.equityUsd.toFixed()).toBe('300');
    expect(points[1]!.totalPnlUsd.toFixed()).toBe('0');
    expect(points[2]!.equityUsd.toFixed()).toBe('200');
    expect(points[2]!.totalPnlUsd.toFixed()).toBe('-100');
  });

  it('compares strategy and baseline pnl only at matching timestamps', () => {
    const strategy = [point(1_000, '195', '200', '-5'), point(2_000, '230', '200', '30')];
    const baseline = [point(1_000, '180', '200', '-20'), point(2_000, '210', '200', '10')];

    const comparison = comparePortfolioToBuyHold(strategy, baseline);

    expect(comparison.complete).toBe(true);
    expect(comparison.missingBaselineTimestamps).toEqual([]);
    expect(comparison.points).toHaveLength(2);
    expect(comparison.points[0]!.strategyGainVsBuyHoldUsd.toFixed()).toBe('15');
    expect(comparison.points[1]!.strategyGainVsBuyHoldUsd.toFixed()).toBe('20');
  });

  it('does not fabricate a gain when the baseline point is missing', () => {
    const comparison = comparePortfolioToBuyHold(
      [point(1_000, '195', '200', '-5'), point(1_500, '220', '200', '20')],
      [point(1_000, '180', '200', '-20')],
    );

    expect(comparison.complete).toBe(false);
    expect(comparison.missingBaselineTimestamps).toEqual([1_500]);
    expect(comparison.points).toHaveLength(1);
    expect(comparison.points[0]!.timestamp).toBe(1_000);
    expect(comparison.points.some((entry) => entry.timestamp === 1_500)).toBe(false);
  });
});
