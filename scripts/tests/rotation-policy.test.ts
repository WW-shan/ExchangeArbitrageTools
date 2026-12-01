import { describe, expect, it } from 'vitest';
import { Decimal } from '@arb/core';
import {
  computeBuyAndHoldBaseline,
  fitRotationPolicyFromTrain,
  planRotation,
  type RotationPolicyInput,
  type RotationPolicyTargets,
  type RotationVenueId,
  type RotationVenueInventory,
} from '../lib/rotation-policy.js';
import type { BookLevel, TickBook } from '../lib/tick-backtest.js';

const D = (value: string | number): Decimal => new Decimal(value);

function levels(entries: ReadonlyArray<readonly [string, string]>): BookLevel[] {
  return entries.map(([price, amount]) => ({ price: D(price), amount: D(amount) }));
}

function book(
  id: number,
  venueId: RotationVenueId,
  fetchedAt: number,
  asks: ReadonlyArray<readonly [string, string]>,
  bids: ReadonlyArray<readonly [string, string]>,
): TickBook {
  return {
    id,
    venueId,
    unifiedSymbol: 'CUDIS/USDT',
    fetchedAt,
    asks: levels(asks),
    bids: levels(bids),
  };
}

function inventory(usdt: string, base: string, costBasisUsd: string): RotationVenueInventory {
  return { usdt: D(usdt), base: D(base), costBasisUsd: D(costBasisUsd) };
}

function targets(overrides: Partial<RotationPolicyTargets> = {}): RotationPolicyTargets {
  return {
    targetBaseRatio: D('0.5'),
    maxDeviationRatio: D('0.15'),
    minUsdtReserveUsd: D('5'),
    targetUsdtReserveUsd: D('20'),
    maxInventoryAgeMs: 60_000,
    maxBookAgeMs: 5_000,
    minArbitrageCashPnlUsd: D('0.01'),
    minEconomicPnlUsd: D(0),
    exitCoverageRatio: D(1),
    notionalCapUsd: D(50),
    ...overrides,
  };
}

function policyInput(overrides: Partial<RotationPolicyInput> = {}): RotationPolicyInput {
  return {
    symbol: 'CUDIS/USDT',
    decisionAt: 1_000,
    books: {
      gateio: book(1, 'gateio', 1_000, [['1.000', '1000']], [['0.999', '1000']]),
      bitget: book(2, 'bitget', 1_000, [['1.001', '1000']], [['1.000', '1000']]),
    },
    inventories: {
      gateio: inventory('100', '100', '100'),
      bitget: inventory('100', '100', '100'),
    },
    markets: {
      gateio: { amountStep: D('0.01'), minAmount: D('0.01'), minNotional: D('1') },
      bitget: { amountStep: D('0.01'), minAmount: D('0.01'), minNotional: D('1') },
    },
    fees: { gateio: D(10), bitget: D(10) },
    inventoryAgeMs: { gateio: 0, bitget: 0 },
    targets: targets(),
    ...overrides,
  };
}

describe('rotation policy', () => {
  it('fits the inventory band from train observations only', () => {
    const observations = [
      {
        venues: {
          gateio: inventory('50', '50', '50'),
          bitget: inventory('50', '50', '50'),
        },
        referencePriceUsd: D(1),
      },
      {
        venues: {
          gateio: inventory('40', '60', '60'),
          bitget: inventory('60', '40', '40'),
        },
        referencePriceUsd: D(1),
      },
      {
        venues: {
          gateio: inventory('30', '70', '70'),
          bitget: inventory('70', '30', '30'),
        },
        referencePriceUsd: D(1),
      },
    ];
    const fit = fitRotationPolicyFromTrain(observations, {
      deviationQuantile: 0.5,
      minDeviationRatio: D('0.01'),
      maxDeviationRatioCap: D('0.3'),
    });
    expect(fit.fitScope).toBe('train_only');
    expect(fit.sampleCount).toBe(6);
    expect(fit.targetBaseRatio.toFixed()).toBe('0.5');
    expect(fit.maxDeviationRatio.toFixed()).toBe('0.1');
  });

  it('takes arbitrage only when cash edge covers executable inventory exit cost', () => {
    const result = planRotation(
      policyInput({
        books: {
          gateio: book(1, 'gateio', 1_000, [['0.90', '1000']], [['0.899', '1000']]),
          bitget: book(2, 'bitget', 1_000, [['1.101', '1000']], [['1.10', '1000']]),
        },
        targets: targets({ notionalCapUsd: D(5) }),
      }),
    );
    expect(result.action).toBe('ARBITRAGE');
    expect(result.plan?.kind).toBe('arbitrage');
    expect(result.plan?.direction).toEqual({ buyVenueId: 'gateio', sellVenueId: 'bitget' });
    expect(result.bestArbitrage?.accepted).toBe(true);
    expect(result.plan?.batchCashPnlUsd.gt(0)).toBe(true);
    expect(result.plan?.coveragePnlUsd.gt(0)).toBe(true);
    expect(result.plan?.executableEquityDeltaUsd.lt(0)).toBe(true);
    expect(result.plan?.proceedsUsd.gt(0)).toBe(true);
    expect(result.plan?.realizedPnlUsd.minus(result.plan?.proceedsUsd).lt(0)).toBe(true);
  });

  it('rejects a cash-positive batch when its acquired inventory exit cost is larger', () => {
    const result = planRotation(
      policyInput({
        books: {
          gateio: book(1, 'gateio', 1_000, [['1.000', '1000']], [['0.900', '1000']]),
          bitget: book(2, 'bitget', 1_000, [['1.006', '1000']], [['1.005', '1000']]),
        },
        fees: { gateio: D(5), bitget: D(5) },
        targets: targets({ notionalCapUsd: D(5), minArbitrageCashPnlUsd: D('0.001') }),
      }),
    );
    expect(result.action).not.toBe('ARBITRAGE');
    expect(result.bestArbitrage?.accepted).toBe(false);
    expect(result.bestArbitrage?.rejectionReasons).toContain('arbitrage_below_exit_coverage');
    expect(result.bestArbitrage?.acquiredInventoryExitCostUsd.gt(0)).toBe(true);
  });

  it('restores USDT on a cash-starved venue by selling base, without calling proceeds pnl', () => {
    const result = planRotation(
      policyInput({
        inventories: {
          gateio: inventory('0.1', '100', '100'),
          bitget: inventory('100', '100', '100'),
        },
      }),
    );
    expect(result.action).toBe('REBALANCE');
    expect(result.plan?.kind).toBe('raise_cash');
    expect(result.plan?.sellLegs[0]?.venueId).toBe('gateio');
    expect(result.plan?.proceedsUsd.gt(0)).toBe(true);
    expect(result.plan?.batchCashPnlUsd.eq(0)).toBe(true);
    expect(result.plan?.realizedPnlUsd.lt(0)).toBe(true);
    expect(result.plan?.realizedPnlUsd.eq(result.plan?.proceedsUsd)).toBe(false);
    expect(result.plan?.executableEquityDeltaUsd.abs().lt(D('1e-9'))).toBe(true);
  });

  it('rotates toward a reverse opportunity instead of stacking the previous direction', () => {
    const result = planRotation(
      policyInput({
        inventories: {
          gateio: inventory('80', '120', '120'),
          bitget: inventory('120', '80', '80'),
        },
        books: {
          gateio: book(1, 'gateio', 1_000, [['1.101', '1000']], [['1.100', '1000']]),
          bitget: book(2, 'bitget', 1_000, [['0.900', '1000']], [['0.899', '1000']]),
        },
        previousBatch: {
          direction: { buyVenueId: 'gateio', sellVenueId: 'bitget' },
          executedAt: 900,
        },
        targets: targets({ notionalCapUsd: D(5), maxDeviationRatio: D('0.2') }),
      }),
    );
    expect(result.action).toBe('ARBITRAGE');
    expect(result.plan?.direction).toEqual({ buyVenueId: 'bitget', sellVenueId: 'gateio' });
    expect(result.bestArbitrage?.reversalOfPrevious).toBe(true);
    expect(result.bestArbitrage?.accepted).toBe(true);
  });

  it('CUDIS-style reversion reduces excess inventory instead of chasing the reversion', () => {
    const result = planRotation(
      policyInput({
        inventories: {
          gateio: inventory('60', '140', '140'),
          bitget: inventory('140', '60', '60'),
        },
      }),
    );
    expect(result.action).toBe('REBALANCE');
    expect(result.plan?.kind).toBe('reduce_inventory');
    expect(result.plan?.sellLegs[0]?.venueId).toBe('gateio');
    expect(result.bestArbitrage?.accepted).not.toBe(true);
  });

  it('does not wait forever: max-age liquidation is explicit and realizes a real loss', () => {
    const result = planRotation(
      policyInput({
        inventories: {
          gateio: inventory('60', '140', '140'),
          bitget: inventory('140', '60', '60'),
        },
        inventoryAgeMs: { gateio: 120_000, bitget: 120_000 },
        targets: targets({ maxInventoryAgeMs: 60_000, liquidateOnMaxAge: true }),
      }),
    );
    expect(result.action).toBe('LIQUIDATE');
    expect(result.reasonCode).toBe('inventory_age_exceeded');
    expect(result.plan?.sellLegs).toHaveLength(2);
    expect(result.plan?.proceedsUsd.gt(0)).toBe(true);
    expect(result.plan?.realizedPnlUsd.lt(0)).toBe(true);
    expect(result.plan?.batchCashPnlUsd.eq(0)).toBe(true);
    expect(result.plan?.executableEquityDeltaUsd.abs().lt(D('1e-9'))).toBe(true);
  });

  it('full inventory exit never counts sell proceeds as profit', () => {
    const result = planRotation(
      policyInput({
        inventories: {
          gateio: inventory('100', '100', '200'),
          bitget: inventory('100', '50', '100'),
        },
        forceFullLiquidation: true,
      }),
    );
    expect(result.action).toBe('LIQUIDATE');
    const plan = result.plan!;
    expect(plan.batchCashPnlUsd.eq(0)).toBe(true);
    expect(plan.coveragePnlUsd.eq(0)).toBe(true);
    expect(plan.proceedsUsd.gt(0)).toBe(true);
    expect(plan.realizedPnlUsd.lt(0)).toBe(true);
    expect(plan.realizedPnlUsd.toFixed()).toBe(plan.proceedsUsd.minus(300).toFixed());
    expect(plan.realizedPnlUsd.eq(plan.proceedsUsd)).toBe(false);
    expect(plan.executableEquityDeltaUsd.abs().lt(D('1e-9'))).toBe(true);
  });

  it('blocks a below-minimum excess sale instead of fabricating an order', () => {
    const result = planRotation(
      policyInput({
        inventories: {
          gateio: inventory('50', '100', '100'),
          bitget: inventory('150', '100', '100'),
        },
        markets: {
          gateio: { amountStep: D('0.01'), minAmount: D('10'), minNotional: D('1') },
          bitget: { amountStep: D('0.01'), minAmount: D('10'), minNotional: D('1') },
        },
      }),
    );
    expect(result.action).toBe('WAIT');
    expect(result.reasonCode).toBe('minimum_size_blocked');
    expect(result.plan).toBeNull();
    expect(result.arbitrageRejections.below_min_amount).toBeGreaterThan(0);
  });

  it('reports a buy-and-hold baseline on the same initial inventory and executable books', () => {
    const initial = {
      gateio: inventory('100', '100', '100'),
      bitget: inventory('100', '100', '100'),
    };
    const current = {
      gateio: inventory('95', '110', '110'),
      bitget: inventory('105', '90', '90'),
    };
    const books = {
      gateio: book(1, 'gateio', 1_000, [['1.201', '1000']], [['1.200', '1000']]),
      bitget: book(2, 'bitget', 1_000, [['0.801', '1000']], [['0.800', '1000']]),
    };
    const result = planRotation(
      policyInput({
        books,
        inventories: current,
        buyHoldInitialInventories: initial,
      }),
    );
    const baseline = computeBuyAndHoldBaseline({
      symbol: 'CUDIS/USDT',
      inventories: initial,
      books,
      fees: { gateio: D(10), bitget: D(10) },
    });
    expect(result.snapshot).not.toBeNull();
    expect(result.snapshot!.buyHoldEquityUsd?.toFixed()).toBe(baseline.equityUsd.toFixed());
    expect(result.snapshot!.strategyGainVsBuyHoldUsd?.toFixed()).toBe(
      result.snapshot!.totalExecutableEquityUsd.minus(baseline.equityUsd).toFixed(),
    );
    expect(result.snapshot!.strategyGainVsBuyHoldUsd!.gt(0)).toBe(true);
    const worseCurrent = {
      gateio: inventory('95', '90', '90'),
      bitget: inventory('105', '110', '110'),
    };
    const worse = planRotation(
      policyInput({
        books,
        inventories: worseCurrent,
        buyHoldInitialInventories: initial,
      }),
    );
    expect(worse.snapshot!.strategyGainVsBuyHoldUsd!.lt(0)).toBe(true);
  });

  it('fails closed on future book data', () => {
    const result = planRotation(
      policyInput({
        books: {
          gateio: book(1, 'gateio', 1_001, [['1.000', '1000']], [['0.999', '1000']]),
          bitget: book(2, 'bitget', 1_000, [['1.001', '1000']], [['1.000', '1000']]),
        },
      }),
    );
    expect(result.action).toBe('WAIT');
    expect(result.reasonCode).toBe('stale_or_future_book');
    expect(result.snapshot).toBeNull();
    expect(result.plan).toBeNull();
  });
});
