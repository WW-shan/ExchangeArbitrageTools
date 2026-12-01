import { describe, expect, it } from 'vitest';
import { Decimal } from '@arb/core';
import {
  runRotationRunner,
  type RotationRunnerInput,
  type RotationRunnerMarketRules,
} from '../lib/rotation-runner.js';
import type {
  RotationPolicyTargets,
  RotationVenueId,
  RotationVenueInventory,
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
  ask: string,
  bid: string,
): TickBook {
  return {
    id,
    venueId,
    unifiedSymbol: 'WARD/USDT',
    fetchedAt,
    asks: levels([[ask, '1000']]),
    bids: levels([[bid, '1000']]),
  };
}

function inventory(usdt: string, base: string, costBasisUsd: string): RotationVenueInventory {
  return { usdt: D(usdt), base: D(base), costBasisUsd: D(costBasisUsd) };
}

function markets(): Record<RotationVenueId, RotationRunnerMarketRules> {
  return {
    gateio: {
      priceStep: D('0.000001'),
      amountStep: D('0.01'),
      minAmount: D('0.01'),
      minNotional: D('1'),
    },
    bitget: {
      priceStep: D('0.000001'),
      amountStep: D('0.01'),
      minAmount: D('0.01'),
      minNotional: D('1'),
    },
  };
}

function targets(overrides: Partial<RotationPolicyTargets> = {}): RotationPolicyTargets {
  return {
    targetBaseRatio: D('0.5'),
    maxDeviationRatio: D('0.15'),
    minUsdtReserveUsd: D('5'),
    targetUsdtReserveUsd: D('20'),
    maxInventoryAgeMs: 1_000_000_000,
    maxBookAgeMs: 250,
    minArbitrageCashPnlUsd: D('0.01'),
    minEconomicPnlUsd: D('0'),
    exitCoverageRatio: D('1'),
    notionalCapUsd: D('50'),
    ...overrides,
  };
}

function runnerInput(overrides: Partial<RotationRunnerInput> = {}): RotationRunnerInput {
  return {
    symbol: 'WARD/USDT',
    books: {
      gateio: [
        book(1, 'gateio', 1_000, '1.001', '1.000'),
        book(3, 'gateio', 1_100, '1.201', '1.200'),
      ],
      bitget: [
        book(2, 'bitget', 1_000, '1.002', '1.001'),
        book(4, 'bitget', 1_100, '1.202', '1.201'),
      ],
    },
    initialInventories: {
      gateio: inventory('60', '140', '140'),
      bitget: inventory('140', '60', '60'),
    },
    markets: markets(),
    fees: { gateio: D('10'), bitget: D('10') },
    targets: targets(),
    executionLatencyMs: 100,
    maxGapMs: 250,
    equitySampleMs: 0,
    ...overrides,
  };
}

describe('rotation inventory-only runner', () => {
  it('executes a sell-only rebalance at the latency book and adopts projectedVenues', () => {
    const result = runRotationRunner(runnerInput());
    const executed = result.actions.filter((action) => action.status === 'executed');

    expect(executed).toHaveLength(1);
    expect(executed[0]!.executedAction).toBe('REBALANCE');
    expect(executed[0]!.sellBookIds).toEqual([3]);
    expect(executed[0]!.executedAt).toBe(1_100);
    expect(executed[0]!.proceedsUsd.gt(0)).toBe(true);
    expect(result.finalInventories.gateio.base.lt(result.initialInventories.gateio.base)).toBe(
      true,
    );
    expect(result.finalInventories.gateio.usdt.gt(result.initialInventories.gateio.usdt)).toBe(
      true,
    );
    expect(result.accountingInvariantOk).toBe(true);
    expect(result.realizedPnlUsd.plus(result.unrealizedPnlUsd).toFixed()).toBe(
      result.absoluteEquityPnlUsd.toFixed(),
    );
    expect(result.strategyGainVsBuyHoldUsd.toFixed()).toBe(
      result.finalExecutableEquityUsd.minus(result.buyHoldFinalEquityUsd).toFixed(),
    );
  });

  it('does not use a stale signal book when execution latency has no fresh book', () => {
    const input = runnerInput({ executionLatencyMs: 500 });
    input.books = {
      gateio: [book(1, 'gateio', 1_000, '1.001', '1.000')],
      bitget: [book(2, 'bitget', 1_000, '1.002', '1.001')],
    };
    const result = runRotationRunner(input);

    expect(result.actions).toHaveLength(1);
    expect(result.actions[0]!.status).toBe('rejected');
    expect(result.actions[0]!.rejectionReason).toBe('stale_execution_book');
    expect(result.rejectionReasons.stale_execution_book).toBe(1);
    expect(result.finalInventories.gateio.base.toFixed()).toBe(
      result.initialInventories.gateio.base.toFixed(),
    );
    expect(result.realizedPnlUsd.toFixed()).toBe('0');
  });

  it('reports arbitrage signals without faking inventory execution', () => {
    const result = runRotationRunner(
      runnerInput({
        books: {
          gateio: [book(1, 'gateio', 1_000, '0.900', '0.899')],
          bitget: [book(2, 'bitget', 1_000, '1.101', '1.100')],
        },
        initialInventories: {
          gateio: inventory('100', '100', '100'),
          bitget: inventory('100', '100', '100'),
        },
        targets: targets({ notionalCapUsd: D('5') }),
      }),
    );

    expect(result.actions).toHaveLength(1);
    expect(result.actions[0]!.signalAction).toBe('ARBITRAGE');
    expect(result.actions[0]!.status).toBe('rejected');
    expect(result.actions[0]!.rejectionReason).toBe('arbitrage_requires_core_ledger');
    expect(result.totalProceedsUsd.toFixed()).toBe('0');
    expect(result.realizedPnlUsd.toFixed()).toBe('0');
    expect(result.finalInventories.gateio.base.toFixed()).toBe('100');
    expect(result.finalInventories.bitget.base.toFixed()).toBe('100');
    expect(result.strategyGainVsBuyHoldUsd.toFixed()).toBe('0');
  });
});
