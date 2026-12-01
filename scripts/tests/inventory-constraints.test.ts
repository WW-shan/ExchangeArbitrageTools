import { describe, expect, it } from 'vitest';
import { Decimal } from '@arb/core';
import {
  buildInventoryMarkToMarket,
  constrainLedgerToPreseedInventory,
  type EvaluatedMakerFill,
  type MakerOrderLedger,
  type MakerQueueBook,
  type PreseedInventoryEntry,
} from '../lib/maker-queue.js';
import { allocateSharedQueueFills } from '../lib/shared-queue-allocation.js';

const D = (value: string | number): Decimal => new Decimal(value);

function mark(): EvaluatedMakerFill['markouts']['1s'] {
  return {
    status: 'OK',
    at: 0,
    bookAt: 0,
    mid: D('100'),
    bps: D('0'),
    usd: D('0'),
    reason: null,
  };
}

function fill(input: {
  at?: number;
  quantity: string;
  price?: string;
  hedgeQuantity?: string;
  hedgePrice?: string;
  makerFeeUsd?: string;
  hedgeFeeUsd?: string;
  hedgeStatus?: 'hedged' | 'partially_hedged' | 'unhedged' | 'unknown';
  residualQuantity?: string;
}): EvaluatedMakerFill {
  const at = input.at ?? 1_000;
  const quantity = D(input.quantity);
  const price = D(input.price ?? '100');
  const hedgeQuantity = D(input.hedgeQuantity ?? input.quantity);
  const hedgePrice = D(input.hedgePrice ?? '101');
  const hedgeStatus = input.hedgeStatus ?? 'hedged';
  const hedgeExecuted = hedgeStatus === 'hedged' || hedgeStatus === 'partially_hedged';
  const residualQuantity = D(
    input.residualQuantity ??
      (hedgeExecuted ? quantity.minus(hedgeQuantity).toFixed() : quantity.toFixed()),
  );
  const makerFeeUsd = D(input.makerFeeUsd ?? '0');
  const hedgeFeeUsd = D(input.hedgeFeeUsd ?? '0');
  return {
    fill: {
      at,
      exchangeTimestamp: at,
      tradeId: 1,
      quantity,
      price,
    },
    makerFeeUsd,
    makerCashUsd: price.mul(quantity).plus(makerFeeUsd),
    hedge: {
      status: hedgeStatus,
      venueId: 'bitget',
      latencyMs: 250,
      executionAt: at + 250,
      bookAt: hedgeExecuted ? at : null,
      bookGap: null,
      targetQuantity: quantity,
      hedgedQuantity: hedgeQuantity,
      residualQuantity,
      averagePrice: hedgeExecuted ? hedgePrice : null,
      topPrice: hedgeExecuted ? hedgePrice : null,
      slippageBps: hedgeExecuted ? D('0') : null,
      notionalUsd: hedgeExecuted ? hedgePrice.mul(hedgeQuantity) : D('0'),
      feeUsd: hedgeFeeUsd,
      extraSlippageUsd: D('0'),
      reason: hedgeStatus === 'unknown' ? 'missing_synchronized_reference_l2' : null,
    },
    realizedPnlUsd: hedgeExecuted ? D('0') : null,
    markouts: {
      '1s': mark(),
      '10s': mark(),
      '60s': mark(),
    },
    buyHoldPnlUsd: D('0'),
    inventoryMarkoutUsd: residualQuantity.gt(0) ? D('0') : D('0'),
  };
}

function order(input: {
  orderId: string;
  side: 'buy' | 'sell';
  venueId?: string;
  referenceVenueId?: string;
  filledQuantity: string;
  fills: EvaluatedMakerFill[];
  placedAt?: number;
}): MakerOrderLedger {
  const filledQuantity = D(input.filledQuantity);
  return {
    orderId: input.orderId,
    scope: 'two_leg',
    split: 'train',
    model: 'risk_averse',
    venueId: input.venueId ?? 'gateio',
    referenceVenueId: input.referenceVenueId ?? 'bitget',
    symbol: 'ABC/USDT',
    side: input.side,
    price: D('100'),
    requestedQuantity: filledQuantity,
    queueAheadAtPlacement: D('0'),
    placedAt: input.placedAt ?? 1_000,
    expiresAt: (input.placedAt ?? 1_000) + 30_000,
    hedgeLatencyMs: 250,
    status: 'filled',
    reason: null,
    filledQuantity,
    fillRatio: D('1'),
    timeToFirstFillMs: 0,
    timeToFullFillMs: 0,
    makerFeeUsd: D('0'),
    hedgeStatus: 'hedged',
    hedgeQuantity: filledQuantity,
    hedgeTargetQuantity: filledQuantity,
    residualQuantity: D('0'),
    hedgeNotionalUsd: D('0'),
    hedgeFeeUsd: D('0'),
    hedgeSlippageBps: D('0'),
    realizedPnlUsd: D('0'),
    inventoryMarkoutUsd: D('0'),
    netPnlUsd: D('0'),
    markout1sBps: D('0'),
    markout1sUsd: D('0'),
    markout10sBps: D('0'),
    markout10sUsd: D('0'),
    markout60sBps: D('0'),
    markout60sUsd: D('0'),
    buyHoldPnlUsd: D('0'),
    netVsBuyHoldUsd: null,
    pnlUnknownReason: null,
    fills: input.fills,
  };
}

function seed(entries: Record<string, PreseedInventoryEntry>): Map<string, PreseedInventoryEntry> {
  return new Map(Object.entries(entries));
}

function endBook(): MakerQueueBook {
  return {
    id: 99,
    venueId: 'gateio',
    exchangeSymbol: 'ABC/USDT',
    symbol: 'ABC/USDT',
    availableAt: 100_000,
    exchangeTimestamp: 100_000,
    source: 'websocket',
    bids: [{ price: D('90'), amount: D('1000') }],
    asks: [{ price: D('91'), amount: D('1000') }],
  };
}

describe('preseed inventory constraints', () => {
  it('fully rejects a maker sell when no base inventory is preseeding the maker venue', () => {
    const result = constrainLedgerToPreseedInventory({
      ledger: [
        order({
          orderId: 'sell-no-seed',
          side: 'sell',
          filledQuantity: '1',
          fills: [fill({ quantity: '1' })],
        }),
      ],
      initialInventory: seed({
        'gateio|ABC/USDT': {
          baseQuantity: D('0'),
          costBasisUsd: D('0'),
          usdtBalanceUsd: D('100.1'),
        },
        'bitget|ABC/USDT': { baseQuantity: D('1'), costBasisUsd: D('100'), usdtBalanceUsd: D('0') },
      }),
    });
    expect(result.ledger[0]?.filledQuantity.toFixed()).toBe('0');
    expect(result.ledger[0]?.reason).toBe('inventory_constrained');
    expect(result.audit.makerSellInventoryBlocked).toBe(1);
  });

  it('caps a maker fill and its hedge, preserves residual inventory and marks the order constrained', () => {
    const result = constrainLedgerToPreseedInventory({
      ledger: [
        order({
          orderId: 'buy-partial',
          side: 'buy',
          filledQuantity: '2',
          fills: [
            fill({
              quantity: '2',
              price: '100',
              hedgeQuantity: '2',
              hedgePrice: '101',
              makerFeeUsd: '0.2',
              hedgeFeeUsd: '0.2',
            }),
          ],
        }),
      ],
      initialInventory: seed({
        'gateio|ABC/USDT': {
          baseQuantity: D('0'),
          costBasisUsd: D('0'),
          usdtBalanceUsd: D('100.1'),
        },
        'bitget|ABC/USDT': {
          baseQuantity: D('0.5'),
          costBasisUsd: D('50'),
          usdtBalanceUsd: D('0'),
        },
      }),
    });
    const adjusted = result.ledger[0]!;
    expect(adjusted.filledQuantity.toFixed()).toBe('1');
    expect(adjusted.hedgeQuantity.toFixed()).toBe('0.5');
    expect(adjusted.residualQuantity.toFixed()).toBe('0.5');
    expect(adjusted.reason).toBe('inventory_constrained');
    expect(adjusted.fills[0]?.hedge.reason).toBe('inventory_constrained');
    expect(result.audit.hedgeSellInventoryBlocked).toBe(1);
    expect(Object.values(result.audit.minimumCashByMarket).every((value) => value.gte(0))).toBe(
      true,
    );
    expect(Object.values(result.audit.minimumBaseByMarket).every((value) => value.gte(0))).toBe(
      true,
    );

    const benchmark = buildInventoryMarkToMarket({
      ledger: result.ledger,
      endAt: 100_000,
      booksByMarket: new Map([
        ['gateio|ABC/USDT', [endBook()]],
        ['bitget|ABC/USDT', [endBook()]],
      ]),
      maxBookAgeMs: 20_000,
      initialCapitalUsd: D('150.1'),
      initialInventory: seed({
        'gateio|ABC/USDT': {
          baseQuantity: D('0'),
          costBasisUsd: D('0'),
          usdtBalanceUsd: D('100.1'),
        },
        'bitget|ABC/USDT': {
          baseQuantity: D('0.5'),
          costBasisUsd: D('50'),
          usdtBalanceUsd: D('0'),
        },
      }),
    });
    expect(benchmark.requiresBorrow).toBe(false);
    expect(benchmark.positions.every((position) => position.minimumBaseQuantity.gte(0))).toBe(true);
    expect(benchmark.inventoryBaseQuantity?.toFixed()).toBe('1');
  });

  it('preserves UNKNOWN when hedge data is missing', () => {
    const unknownFill = fill({
      quantity: '1',
      hedgeQuantity: '0',
      hedgeStatus: 'unknown',
    });
    const result = constrainLedgerToPreseedInventory({
      ledger: [
        order({ orderId: 'unknown-hedge', side: 'buy', filledQuantity: '1', fills: [unknownFill] }),
      ],
      initialInventory: seed({
        'gateio|ABC/USDT': {
          baseQuantity: D('0'),
          costBasisUsd: D('0'),
          usdtBalanceUsd: D('1000'),
        },
        'bitget|ABC/USDT': { baseQuantity: D('0'), costBasisUsd: D('0'), usdtBalanceUsd: D('0') },
      }),
    });
    expect(result.ledger[0]?.status).toBe('filled');
    expect(result.ledger[0]?.pnlUnknownReason).toContain('hedge_unknown');
  });

  it('allocates same-timestamp fills deterministically by order placement time', () => {
    const result = constrainLedgerToPreseedInventory({
      ledger: [
        order({
          orderId: 'earlier',
          side: 'buy',
          filledQuantity: '1',
          placedAt: 900,
          fills: [fill({ at: 5_000, quantity: '1' })],
        }),
        order({
          orderId: 'later',
          side: 'buy',
          filledQuantity: '1',
          placedAt: 950,
          fills: [fill({ at: 5_000, quantity: '1' })],
        }),
      ],
      initialInventory: seed({
        'gateio|ABC/USDT': { baseQuantity: D('0'), costBasisUsd: D('0'), usdtBalanceUsd: D('100') },
        'bitget|ABC/USDT': { baseQuantity: D('2'), costBasisUsd: D('100'), usdtBalanceUsd: D('0') },
      }),
    });
    expect(result.ledger[0]?.filledQuantity.toFixed()).toBe('1');
    expect(result.ledger[1]?.filledQuantity.toFixed()).toBe('0');
    expect(result.audit.fillsKept).toBe(1);
  });

  it('keeps unexecuted UNKNOWN hedge fills visible in order status and audit counts', () => {
    const result = constrainLedgerToPreseedInventory({
      ledger: [
        order({
          orderId: 'unknown-dropped',
          side: 'buy',
          filledQuantity: '1',
          fills: [fill({ quantity: '1', hedgeQuantity: '0', hedgeStatus: 'unknown' })],
        }),
      ],
      initialInventory: seed({
        'gateio|ABC/USDT': { baseQuantity: D('0'), costBasisUsd: D('0'), usdtBalanceUsd: D('0') },
        'bitget|ABC/USDT': { baseQuantity: D('0'), costBasisUsd: D('0'), usdtBalanceUsd: D('0') },
      }),
    });
    expect(result.ledger[0]?.status).toBe('unknown');
    expect(result.ledger[0]?.pnlUnknownReason).toContain('hedge_unknown');
    expect(result.audit.unknownFillsDropped).toBe(1);
    expect(result.audit.unknownOrdersWithDroppedFills).toBe(1);
  });
});

describe('shared public trade budget', () => {
  it('does not reuse the same public trade volume across overlapping maker orders', () => {
    const events = [
      {
        kind: 'trade' as const,
        at: 2_000,
        trade: {
          id: 1,
          venueId: 'gateio',
          exchangeSymbol: 'ABC/USDT',
          symbol: 'ABC/USDT',
          availableAt: 2_000,
          exchangeTimestamp: 2_000,
          price: D('100'),
          quantity: D('3'),
          aggressorSide: 'sell' as const,
        },
      },
    ];
    const plan = (orderId: string) => ({
      orderId,
      venueId: 'gateio',
      symbol: 'ABC/USDT',
      side: 'buy' as const,
      price: D('100'),
      quantity: D('2'),
      placedAt: 1_000,
      expiresAt: 31_000,
      queueAheadAtPlacement: D('0'),
      visibleAtPlacement: D('0'),
    });
    const result = allocateSharedQueueFills({
      orders: [plan('a'), plan('b')],
      events,
      model: 'touch_fill',
    });
    const total = result.results.reduce((sum, entry) => sum.plus(entry.filledQuantity), D('0'));
    expect(total.toFixed()).toBe('3');
    expect(result.results.every((entry) => entry.filledQuantity.lte(2))).toBe(true);
  });
});
