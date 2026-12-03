import { Decimal, type OhlcvCandle } from '@arb/core';
import { describe, expect, it } from 'vitest';
import { analyzeCyclePair, type CycleBacktestOptions } from '../src/cycle-backtest.js';

const start = 1_700_000_000_000;
const timeframeMs = 60_000;

function candle(timestamp: number, open: number, close: number, quoteVolume = 10_000): OhlcvCandle {
  return {
    timestamp,
    open: new Decimal(open),
    high: new Decimal(Math.max(open, close) + 0.001),
    low: new Decimal(Math.min(open, close) - 0.001),
    close: new Decimal(close),
    volume: new Decimal(1000),
    quoteVolume: new Decimal(quoteVolume),
  };
}

function options(
  a: readonly OhlcvCandle[],
  b: readonly OhlcvCandle[],
  overrides: Partial<CycleBacktestOptions> = {},
): CycleBacktestOptions {
  return {
    base: 'TEST',
    quote: 'USDT',
    venues: ['a', 'b'],
    candlesByVenue: { a, b },
    feeBpsByVenue: { a: new Decimal(0), b: new Decimal(0) },
    timeframeMs,
    notional: new Decimal(10),
    safetyBufferBps: new Decimal(0),
    extraSlippageBps: new Decimal(0),
    minCandleQuoteVolumeUsd: new Decimal(20),
    minProfitUsd: new Decimal(0),
    entryThresholdBps: new Decimal(200),
    recoveryMinNetBps: new Decimal(0),
    minCycleNetBps: new Decimal(0),
    maxHoldMs: 10 * timeframeMs,
    ...overrides,
  };
}

function repeatedCycleCandles(): { a: OhlcvCandle[]; b: OhlcvCandle[] } {
  const aOpens = [1, 1, 1.04, 1.04, 1, 1, 1.04, 1.04];
  const bOpens = [1.02, 1.02, 1, 1, 1.02, 1.02, 1, 1];
  return {
    a: aOpens.map((open, index) => candle(start + index * timeframeMs, open, open)),
    b: bOpens.map((open, index) => candle(start + index * timeframeMs, open, open)),
  };
}

describe('completed cycle backtest', () => {
  it('counts only completed opposite-direction round trips', () => {
    const candles = repeatedCycleCandles();
    const result = analyzeCyclePair(options(candles.a, candles.b));

    expect(result.completedCycles).toBe(2);
    expect(result.openEntries).toBe(0);
    expect(result.expiredEntries).toBe(0);
    expect(result.completedTrades).toHaveLength(2);
    expect(result.completedTrades[0]!.entry.buyVenue).toBe('a');
    expect(result.completedTrades[0]!.entry.sellVenue).toBe('b');
    expect(result.completedTrades[0]!.recovery?.buyVenue).toBe('b');
    expect(result.completedTrades[0]!.recovery?.sellVenue).toBe('a');
    expect(result.completedTrades[0]!.cycleNetBps?.toFixed()).toBe('600');
    expect(result.totalNetPnlUsd.toFixed()).toBe('1.2');
  });

  it('does not reject a very large spread merely because it is above 200 bps', () => {
    const a = [
      candle(start, 1, 1),
      candle(start + timeframeMs, 1, 1),
      candle(start + 2 * timeframeMs, 1.25, 1.25),
      candle(start + 3 * timeframeMs, 1.25, 1.25),
    ];
    const b = [
      candle(start, 1.25, 1.25),
      candle(start + timeframeMs, 1.25, 1.25),
      candle(start + 2 * timeframeMs, 1, 1),
      candle(start + 3 * timeframeMs, 1, 1),
    ];
    const result = analyzeCyclePair(options(a, b));

    expect(result.completedCycles).toBe(1);
    expect(result.completedTrades[0]!.entry.executionGrossBps?.toFixed()).toBe('2500');
    expect(result.completedTrades[0]!.cycleNetBps?.toFixed()).toBe('5000');
  });

  it('does not count an entry whose inventory is not restored', () => {
    const a = [candle(start, 1, 1), candle(start + timeframeMs, 1, 1)];
    const b = [candle(start, 1.02, 1.02), candle(start + timeframeMs, 1.02, 1.02)];
    const result = analyzeCyclePair(options(a, b));

    expect(result.completedCycles).toBe(0);
    expect(result.openEntries).toBe(1);
    expect(result.totalNetPnlUsd.toFixed()).toBe('0');
  });

  it('does not stack another same-direction entry while inventory is still open', () => {
    const a = [1, 1, 1, 1, 1.06, 1.06].map((value, index) =>
      candle(start + index * timeframeMs, value, value),
    );
    const b = [1.02, 1.02, 1.03, 1.03, 1, 1].map((value, index) =>
      candle(start + index * timeframeMs, value, value),
    );
    const result = analyzeCyclePair(options(a, b));

    expect(result.entrySignals).toBe(1);
    expect(result.completedCycles).toBe(1);
    expect(result.completedTrades[0]!.recovery?.executionNetBps.toFixed()).toBe('600');
  });

  it('allows a small recovery loss when the entry edge still makes the cycle profitable', () => {
    const a = [1, 1, 1.018, 1.018].map((value, index) =>
      candle(start + index * timeframeMs, value, value),
    );
    const b = [1.04, 1.04, 1, 1].map((value, index) =>
      candle(start + index * timeframeMs, value, value),
    );
    const result = analyzeCyclePair(
      options(a, b, {
        feeBpsByVenue: { a: new Decimal(100), b: new Decimal(100) },
        entryThresholdBps: new Decimal(150),
        recoveryMinNetBps: new Decimal(-50),
      }),
    );

    expect(result.completedCycles).toBe(1);
    expect(result.completedTrades[0]!.entry.executionNetBps.toFixed()).toBe('200');
    expect(result.completedTrades[0]!.recovery?.executionNetBps.toFixed()).toBe('-20');
    expect(result.completedTrades[0]!.cycleNetBps.toFixed()).toBe('180');
  });

  it('respects the entry threshold and keeps the same inventory reset after each cycle', () => {
    const a = [candle(start, 1, 1), candle(start + timeframeMs, 1, 1)];
    const b = [candle(start, 1.015, 1.015), candle(start + timeframeMs, 1.015, 1.015)];
    const below = analyzeCyclePair(options(a, b, { entryThresholdBps: new Decimal(200) }));
    const above = analyzeCyclePair(options(a, b, { entryThresholdBps: new Decimal(100) }));

    expect(below.completedCycles).toBe(0);
    expect(below.openEntries).toBe(0);
    expect(above.completedCycles).toBe(0);
    expect(above.openEntries).toBe(1);
  });
});
