import { Decimal, type OhlcvCandle } from '@arb/core';
import { describe, expect, it } from 'vitest';
import {
  analyzeInventoryCycle,
  isInventoryCycleRecommendable,
  type InventoryCycleOptions,
} from '../src/inventory-cycle-backtest.js';

const start = 1_700_000_000_000;
const timeframeMs = 60_000;

function candle(timestamp: number, price: number): OhlcvCandle {
  return {
    timestamp,
    open: new Decimal(price),
    high: new Decimal(price + 0.001),
    low: new Decimal(price - 0.001),
    close: new Decimal(price),
    volume: new Decimal(10_000),
    quoteVolume: new Decimal(100_000),
  };
}

function options(
  a: readonly OhlcvCandle[],
  b: readonly OhlcvCandle[],
  overrides: Partial<InventoryCycleOptions> = {},
): InventoryCycleOptions {
  return {
    base: 'TEST',
    quote: 'USDT',
    venues: ['a', 'b'],
    candlesByVenue: { a, b },
    rulesByVenue: {
      a: {
        feeBps: new Decimal(0),
        buyFeeCharge: 'base',
        sellFeeCharge: 'quote',
        amountStep: new Decimal(1),
      },
      b: {
        feeBps: new Decimal(0),
        buyFeeCharge: 'base',
        sellFeeCharge: 'quote',
        amountStep: new Decimal(1),
      },
    },
    initialBalances: {
      a: { base: new Decimal(0), quote: new Decimal(10) },
      b: { base: new Decimal(10), quote: new Decimal(0) },
    },
    entryBuyVenue: 'a',
    entrySellVenue: 'b',
    timeframeMs,
    notional: new Decimal(10),
    sizingMode: 'notional',
    extraSlippageBps: new Decimal(0),
    safetyBufferBps: new Decimal(0),
    minCandleQuoteVolumeUsd: new Decimal(1),
    minProfitUsd: new Decimal(0),
    entryThresholdBps: new Decimal(1000),
    recoveryMinNetBps: new Decimal(0),
    minCycleNetBps: new Decimal(0),
    maxHoldMs: 10 * timeframeMs,
    maxUnhedgedBaseUsd: new Decimal('0.01'),
    ...overrides,
  };
}

describe('inventory recommendation', () => {
  it('rejects a clean completed result whose account PnL is still negative', () => {
    expect(
      isInventoryCycleRecommendable(
        {
          clean: true,
          completedCycles: 7,
          accountPnlUsd: new Decimal('-1.5626'),
        },
        2,
      ),
    ).toBe(false);
    expect(
      isInventoryCycleRecommendable(
        {
          clean: true,
          completedCycles: 7,
          accountPnlUsd: new Decimal('0.01'),
        },
        2,
      ),
    ).toBe(true);
  });
});

describe('inventory-aware cycle backtest', () => {
  it('sizes from both actual venue balances without a fixed notional cap', () => {
    const a = [
      candle(start, 1),
      candle(start + timeframeMs, 1),
      candle(start + 2 * timeframeMs, 1.2),
      candle(start + 3 * timeframeMs, 1.2),
    ];
    const b = [
      candle(start, 1.2),
      candle(start + timeframeMs, 1.2),
      candle(start + 2 * timeframeMs, 1),
      candle(start + 3 * timeframeMs, 1),
    ];
    const result = analyzeInventoryCycle(
      options(a, b, {
        sizingMode: 'balances',
        notional: new Decimal(0),
        entryThresholdBps: new Decimal(0),
        entryBuyBalance: { base: new Decimal(0), quote: new Decimal(100) },
        entrySellBalance: { base: new Decimal(40), quote: new Decimal(0) },
        initialBalances: {
          a: { base: new Decimal(0), quote: new Decimal(100) },
          b: { base: new Decimal(40), quote: new Decimal(0) },
        },
        rulesByVenue: {
          a: {
            feeBps: new Decimal(0),
            buyFeeCharge: 'base',
            sellFeeCharge: 'quote',
            amountStep: new Decimal('0.01'),
          },
          b: {
            feeBps: new Decimal(0),
            buyFeeCharge: 'base',
            sellFeeCharge: 'quote',
            amountStep: new Decimal('0.01'),
          },
        },
      }),
    );

    expect(result.entrySignals).toBe(1);
    expect(result.completedTrades).toHaveLength(1);
    expect(result.completedTrades[0]!.entry[0]!.grossBase.toFixed(2)).toBe('40.00');
    expect(result.completedTrades[0]!.entry[1]!.grossBase.toFixed(2)).toBe('40.00');
    expect(result.completedTrades[0]!.recoveries[0]![0]!.grossBase.toFixed(2)).toBe('40.00');
    expect(result.completedTrades[0]!.recoveries[0]![1]!.grossBase.toFixed(2)).toBe('40.00');
    expect(result.finalBalances.a!.base.toFixed(2)).toBe('0.00');
    expect(result.finalBalances.b!.base.toFixed(2)).toBe('40.00');
    expect(result.finalBalances.a!.quote.toFixed(2)).toBe('108.00');
    expect(result.finalBalances.b!.quote.toFixed(2)).toBe('8.00');
  });

  it('balances the final inventory proportionally when the sell inventory is fully exhausted', () => {
    const a = [
      candle(start, 1),
      candle(start + timeframeMs, 1),
      candle(start + 2 * timeframeMs, 1.2),
      candle(start + 3 * timeframeMs, 1.2),
    ];
    const b = [
      candle(start, 1.2),
      candle(start + timeframeMs, 1.2),
      candle(start + 2 * timeframeMs, 1),
      candle(start + 3 * timeframeMs, 1),
    ];
    const result = analyzeInventoryCycle(
      options(a, b, {
        sizingMode: 'balances',
        notional: new Decimal(0),
        entryThresholdBps: new Decimal(0),
        entryBuyBalance: { base: new Decimal(0), quote: new Decimal(100) },
        entrySellBalance: { base: new Decimal(40), quote: new Decimal(0) },
        initialBalances: {
          a: { base: new Decimal(0), quote: new Decimal(100) },
          b: { base: new Decimal(40), quote: new Decimal(0) },
        },
      }),
    );

    expect(result.completedCycles).toBe(1);
    expect(result.completedTrades[0]!.entry[0]!.grossBase.toFixed(2)).toBe('40.00');
    expect(result.completedTrades[0]!.entry[1]!.grossBase.toFixed(2)).toBe('40.00');
    expect(result.completedTrades[0]!.recoveries[0]![0]!.grossBase.toFixed(2)).toBe('40.00');
    expect(result.completedTrades[0]!.recoveries[0]![1]!.grossBase.toFixed(2)).toBe('40.00');
    expect(result.finalBalances.a!.base.toFixed(2)).toBe('0.00');
    expect(result.finalBalances.a!.quote.toFixed(2)).toBe('108.00');
    expect(result.finalBalances.b!.base.toFixed(2)).toBe('40.00');
    expect(result.finalBalances.b!.quote.toFixed(2)).toBe('8.00');
  });

  it('caps the buy leg at the entry buy venue actual quote capacity', () => {
    const a = [
      candle(start, 1),
      candle(start + timeframeMs, 1),
      candle(start + 2 * timeframeMs, 1.2),
      candle(start + 3 * timeframeMs, 1.2),
    ];
    const b = [
      candle(start, 1.2),
      candle(start + timeframeMs, 1.2),
      candle(start + 2 * timeframeMs, 1),
      candle(start + 3 * timeframeMs, 1),
    ];
    const result = analyzeInventoryCycle(
      options(a, b, {
        sizingMode: 'balances',
        notional: new Decimal(0),
        entryThresholdBps: new Decimal(0),
        entryBuyBalance: { base: new Decimal(0), quote: new Decimal(10) },
        entrySellBalance: { base: new Decimal(100), quote: new Decimal(0) },
        initialBalances: {
          a: { base: new Decimal(0), quote: new Decimal(10) },
          b: { base: new Decimal(100), quote: new Decimal(0) },
        },
        rulesByVenue: {
          a: {
            feeBps: new Decimal(0),
            buyFeeCharge: 'base',
            sellFeeCharge: 'quote',
            amountStep: new Decimal('0.01'),
          },
          b: {
            feeBps: new Decimal(0),
            buyFeeCharge: 'base',
            sellFeeCharge: 'quote',
            amountStep: new Decimal('0.01'),
          },
        },
      }),
    );

    expect(result.completedCycles).toBe(1);
    expect(result.completedTrades[0]!.entry[0]!.grossBase.toFixed(2)).toBe('10.00');
    expect(result.completedTrades[0]!.entry[1]!.grossBase.toFixed(2)).toBe('10.00');
  });

  it('caps the sell leg at the entry buy venue actual base capacity', () => {
    const a = [
      candle(start, 1),
      candle(start + timeframeMs, 1),
      candle(start + 2 * timeframeMs, 1.2),
      candle(start + 3 * timeframeMs, 1.2),
    ];
    const b = [
      candle(start, 1.2),
      candle(start + timeframeMs, 1.2),
      candle(start + 2 * timeframeMs, 1),
      candle(start + 3 * timeframeMs, 1),
    ];
    const result = analyzeInventoryCycle(
      options(a, b, {
        initialBalances: {
          a: { base: new Decimal(0), quote: new Decimal(10) },
          b: { base: new Decimal(100), quote: new Decimal(0) },
        },
        notional: new Decimal(10),
      }),
    );

    expect(result.completedCycles).toBe(1);
    expect(result.completedTrades[0]!.entry[1]!.grossBase.toFixed()).toBe('10');
  });
  it('restores the seeded two-venue inventory with an opposite trade', () => {
    const a = [
      candle(start, 1),
      candle(start + timeframeMs, 1),
      candle(start + 2 * timeframeMs, 1.2),
      candle(start + 3 * timeframeMs, 1.2),
    ];
    const b = [
      candle(start, 1.2),
      candle(start + timeframeMs, 1.2),
      candle(start + 2 * timeframeMs, 1),
      candle(start + 3 * timeframeMs, 1),
    ];
    const result = analyzeInventoryCycle(options(a, b));

    expect(result.completedCycles).toBe(1);
    expect(result.openEntries).toBe(0);
    expect(result.completedTrades[0]!.cyclePnlUsd?.toFixed()).toBe('4');
    expect(result.completedTrades[0]!.unhedgedBaseUsd.toFixed()).toBe('0');
    expect(result.finalBalances.a!.quote.toFixed()).toBe('12');
    expect(result.finalBalances.b!.base.toFixed()).toBe('10');
    expect(result.finalBalances.b!.quote.toFixed()).toBe('2');
    expect(result.initialInventoryValueUsd.toFixed()).toBe('22');
    expect(result.finalInventoryValueUsd.toFixed()).toBe('24');
    expect(result.spreadCapturePnlUsd.toFixed()).toBe('4');
    expect(result.accountPnlUsd.toFixed()).toBe('2');
    expect(result.spreadReturnOnInventoryBps.toFixed(2)).toBe('1818.18');
    expect(result.returnOnInventoryBps.toFixed(2)).toBe('909.09');
    expect(result.tradingFeesPaidUsd.toFixed()).toBe('0');
    expect(result.withdrawalFeesPaidUsd.toFixed()).toBe('0');
    expect(result.sellVenueBaseDeficitUsd.toFixed()).toBe('0');
    expect(result.totalBaseResidualUsd.toFixed()).toBe('0');
  });

  it('deducts a buy fee in base and a sell fee in quote from the ledger', () => {
    const a = [
      candle(start, 1),
      candle(start + timeframeMs, 1),
      candle(start + 2 * timeframeMs, 1.2),
      candle(start + 3 * timeframeMs, 1.2),
    ];
    const b = [
      candle(start, 1.2),
      candle(start + timeframeMs, 1.2),
      candle(start + 2 * timeframeMs, 1),
      candle(start + 3 * timeframeMs, 1),
    ];
    const result = analyzeInventoryCycle(
      options(a, b, {
        rulesByVenue: {
          a: {
            feeBps: new Decimal(100),
            buyFeeCharge: 'base',
            sellFeeCharge: 'quote',
            amountStep: new Decimal('0.01'),
          },
          b: {
            feeBps: new Decimal(100),
            buyFeeCharge: 'base',
            sellFeeCharge: 'quote',
            amountStep: new Decimal('0.01'),
          },
        },
      }),
    );

    expect(result.entrySignals).toBe(1);
    expect(result.completedTrades[0]!.entry[0]!.feeBase.toFixed()).toBe('0.1');
    expect(result.completedTrades[0]!.entry[1]!.feeQuote.toFixed()).toBe('0.1188');
    expect(result.completedTrades[0]!.entry[0]!.netBase.toFixed()).toBe('9.9');
  });

  it('restores inventory through transfers and charges withdrawal fees', () => {
    const a = [
      candle(start, 1),
      candle(start + timeframeMs, 1),
      candle(start + 2 * timeframeMs, 1),
    ];
    const b = [
      candle(start, 1.2),
      candle(start + timeframeMs, 1.2),
      candle(start + 2 * timeframeMs, 1.2),
    ];
    const result = analyzeInventoryCycle(
      options(a, b, {
        rebalanceMode: 'transfer',
        transferPlan: {
          base: {
            asset: 'base',
            fromVenue: 'a',
            toVenue: 'b',
            withdrawFee: new Decimal('0.01'),
          },
          quote: {
            asset: 'quote',
            fromVenue: 'b',
            toVenue: 'a',
            withdrawFee: new Decimal('0.01'),
          },
          latencyMs: timeframeMs,
        },
        maxUnhedgedBaseUsd: new Decimal('0.1'),
      }),
    );

    expect(result.completedCycles).toBe(1);
    expect(result.completedTrades[0]!.transfers).toHaveLength(2);
    expect(result.completedTrades[0]!.transfers?.[0]!.fee.toFixed()).toBe('0.01');
    expect(result.finalBalances.a!.base.toFixed()).toBe('0');
    expect(result.finalBalances.a!.quote.toFixed()).toBe('11.99');
    expect(result.finalBalances.b!.base.toFixed()).toBe('9.99');
    expect(result.withdrawalFeesPaidUsd.toFixed()).toBe('0.022');
  });

  it('does not open a cycle when the seeded quote cannot cover the requested notional', () => {
    const a = [candle(start, 2), candle(start + timeframeMs, 2)];
    const b = [candle(start, 2.4), candle(start + timeframeMs, 2.4)];
    const result = analyzeInventoryCycle(
      options(a, b, {
        initialBalances: {
          a: { base: new Decimal(0), quote: new Decimal(5) },
          b: { base: new Decimal(10), quote: new Decimal(0) },
        },
        rulesByVenue: {
          a: {
            feeBps: new Decimal(0),
            buyFeeCharge: 'base',
            sellFeeCharge: 'quote',
            amountStep: new Decimal(1),
            minNotional: new Decimal(5),
          },
          b: {
            feeBps: new Decimal(0),
            buyFeeCharge: 'base',
            sellFeeCharge: 'quote',
            amountStep: new Decimal(1),
            minNotional: new Decimal(5),
          },
        },
      }),
    );

    expect(result.entrySignals).toBe(0);
    expect(result.completedCycles).toBe(0);
  });

  it('charges the configured price buffer on both legs before entry', () => {
    const a = [
      candle(start, 1),
      candle(start + timeframeMs, 1),
      candle(start + 2 * timeframeMs, 1.05),
      candle(start + 3 * timeframeMs, 1.05),
    ];
    const b = [
      candle(start, 1.002),
      candle(start + timeframeMs, 1.002),
      candle(start + 2 * timeframeMs, 0.95),
      candle(start + 3 * timeframeMs, 0.95),
    ];
    const result = analyzeInventoryCycle(
      options(a, b, {
        initialBalances: {
          a: { base: new Decimal(0), quote: new Decimal(10) },
          b: { base: new Decimal(10), quote: new Decimal(0) },
        },
        rulesByVenue: {
          a: {
            feeBps: new Decimal(0),
            buyFeeCharge: 'base',
            sellFeeCharge: 'quote',
            amountStep: new Decimal('0.01'),
          },
          b: {
            feeBps: new Decimal(0),
            buyFeeCharge: 'base',
            sellFeeCharge: 'quote',
            amountStep: new Decimal(1),
          },
        },
        entryThresholdBps: new Decimal(5),
        extraSlippageBps: new Decimal(10),
      }),
    );

    expect(result.entrySignals).toBe(0);
    expect(result.completedCycles).toBe(0);
  });

  it('allows a loss-limited inventory recovery when net edge clears the recovery floor', () => {
    const a = [
      candle(start, 100),
      candle(start + timeframeMs, 100),
      candle(start + 2 * timeframeMs, 100.1),
      candle(start + 3 * timeframeMs, 100.1),
    ];
    const b = [
      candle(start, 110),
      candle(start + timeframeMs, 110),
      candle(start + 2 * timeframeMs, 100.1),
      candle(start + 3 * timeframeMs, 100.1),
    ];
    // The recovery signal is a 10 bps negative gross spread. After 20 bps of
    // round-trip trading fees it is still inside the configured -50 bps floor.
    b[1] = { ...b[1]!, close: new Decimal(100.1) };
    const result = analyzeInventoryCycle(
      options(a, b, {
        rulesByVenue: {
          a: {
            feeBps: new Decimal(10),
            buyFeeCharge: 'base',
            sellFeeCharge: 'quote',
            amountStep: new Decimal('0.01'),
          },
          b: {
            feeBps: new Decimal(10),
            buyFeeCharge: 'base',
            sellFeeCharge: 'quote',
            amountStep: new Decimal('0.01'),
          },
        },
        entryThresholdBps: new Decimal(50),
        recoveryMinNetBps: new Decimal(-50),
        maxUnhedgedBaseUsd: new Decimal(3),
      }),
    );

    expect(result.entrySignals).toBe(1);
    expect(result.completedCycles).toBe(1);
    expect(result.pendingTrades).toHaveLength(0);
  });

  it('reports expired inventory residuals in USD rather than base units', () => {
    const a = [
      candle(start, 1),
      candle(start + timeframeMs, 1),
      candle(start + 2 * timeframeMs, 1),
      candle(start + 3 * timeframeMs, 1),
    ];
    const b = [
      candle(start, 1.2),
      candle(start + timeframeMs, 1.2),
      candle(start + 2 * timeframeMs, 1.2),
      candle(start + 3 * timeframeMs, 1.2),
    ];
    const result = analyzeInventoryCycle(
      options(a, b, {
        rulesByVenue: {
          a: {
            feeBps: new Decimal(100),
            buyFeeCharge: 'base',
            sellFeeCharge: 'quote',
            amountStep: new Decimal('0.01'),
          },
          b: {
            feeBps: new Decimal(0),
            buyFeeCharge: 'base',
            sellFeeCharge: 'quote',
            amountStep: new Decimal(1),
          },
        },
        entryThresholdBps: new Decimal(1000),
        recoveryMinNetBps: new Decimal(-50),
        maxHoldMs: timeframeMs,
      }),
    );

    expect(result.expiredEntries).toBe(1);
    expect(result.pendingTrades[0]!.residualBaseUsd.toFixed()).toBe('1.08');
  });

  it('does not execute a recovery whose projected cycle net misses the cycle floor', () => {
    const a = [
      candle(start, 1),
      candle(start + timeframeMs, 1),
      candle(start + 2 * timeframeMs, 1),
      candle(start + 3 * timeframeMs, 1),
    ];
    const b = [
      candle(start, 1.01),
      candle(start + timeframeMs, 1.01),
      candle(start + 2 * timeframeMs, 1.007),
      candle(start + 3 * timeframeMs, 1.007),
    ];
    const result = analyzeInventoryCycle(
      options(a, b, {
        rulesByVenue: {
          a: {
            feeBps: new Decimal(0),
            buyFeeCharge: 'base',
            sellFeeCharge: 'quote',
            amountStep: new Decimal('0.01'),
          },
          b: {
            feeBps: new Decimal(0),
            buyFeeCharge: 'base',
            sellFeeCharge: 'quote',
            amountStep: new Decimal('0.01'),
          },
        },
        entryThresholdBps: new Decimal(50),
        recoveryMinNetBps: new Decimal(-100),
        minCycleNetBps: new Decimal(50),
        maxHoldMs: 3 * timeframeMs,
      }),
    );

    expect(result.completedCycles).toBe(0);
    expect(result.finalBalances.a!.base.gt(1)).toBe(true);
    expect(result.finalBalances.b!.quote.gt(1)).toBe(true);
  });

  it('does not transfer inventory before the projected transfer cycle clears its floor', () => {
    const a = [
      candle(start, 1),
      candle(start + timeframeMs, 1),
      candle(start + 2 * timeframeMs, 1),
    ];
    const b = [
      candle(start, 1.2),
      candle(start + timeframeMs, 1.2),
      candle(start + 2 * timeframeMs, 1.2),
    ];
    const result = analyzeInventoryCycle(
      options(a, b, {
        rebalanceMode: 'transfer',
        transferPlan: {
          base: {
            asset: 'base',
            fromVenue: 'a',
            toVenue: 'b',
            withdrawFee: new Decimal('0.01'),
          },
          quote: {
            asset: 'quote',
            fromVenue: 'b',
            toVenue: 'a',
            withdrawFee: new Decimal('0.01'),
          },
          latencyMs: timeframeMs,
        },
        minCycleNetBps: new Decimal(5000),
        maxUnhedgedBaseUsd: new Decimal(100),
      }),
    );

    expect(result.completedCycles).toBe(0);
    expect(result.finalBalances.a!.base.toFixed()).toBe('10');
    expect(result.finalBalances.b!.quote.toFixed()).toBe('12');
  });
});
