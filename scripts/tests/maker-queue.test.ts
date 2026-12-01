import { describe, expect, it } from 'vitest';
import { Decimal } from '@arb/core';
import {
  DEFAULT_QUEUE_PARAMETERS,
  assessLedger,
  buildQueueEventStream,
  executeHedge,
  latestBookAtOrBefore,
  simulateQueueOrder,
  sizeMakerOrder,
  summarizeLedger,
  type MakerOrderLedger,
  type MakerQueueBook,
  type MakerQueueTrade,
  type MarketConstraints,
  type QueueOrderPlan,
  type QueueSimulationResult,
  type VenueFees,
} from '../lib/maker-queue.js';

const D = (value: string | number): Decimal => new Decimal(value);
const FEES: VenueFees = { makerBps: D(0), takerBps: D(0) };
const CONSTRAINTS: MarketConstraints = {
  priceStep: D('0.01'),
  amountStep: D('0.01'),
  minAmount: D('0.01'),
  minNotional: D('1'),
};

function book(input: {
  id: number;
  at: number;
  bid?: string;
  ask?: string;
  bidQty?: string;
  askQty?: string;
  venue?: string;
  symbol?: string;
}): MakerQueueBook {
  return {
    id: input.id,
    venueId: input.venue ?? 'bitget',
    exchangeSymbol: input.symbol ?? 'ABC/USDT',
    symbol: input.symbol ?? 'ABC/USDT',
    availableAt: input.at,
    exchangeTimestamp: input.at,
    source: 'websocket',
    bids: [{ price: D(input.bid ?? '100'), amount: D(input.bidQty ?? '10') }],
    asks: [{ price: D(input.ask ?? '101'), amount: D(input.askQty ?? '10') }],
  };
}

function trade(input: {
  id: number;
  at: number;
  side: 'buy' | 'sell';
  price?: string;
  quantity: string;
  venue?: string;
  symbol?: string;
}): MakerQueueTrade {
  return {
    id: input.id,
    venueId: input.venue ?? 'bitget',
    exchangeSymbol: input.symbol ?? 'ABC/USDT',
    symbol: input.symbol ?? 'ABC/USDT',
    availableAt: input.at,
    exchangeTimestamp: input.at,
    price: D(input.price ?? '100'),
    quantity: D(input.quantity),
    aggressorSide: input.side,
  };
}

function order(input: {
  side: 'buy' | 'sell';
  queueAhead: string;
  quantity: string;
  placedAt?: number;
  expiresAt?: number;
}): QueueOrderPlan {
  return {
    orderId: 'test-order',
    venueId: 'bitget',
    symbol: 'ABC/USDT',
    side: input.side,
    price: input.side === 'buy' ? D('100') : D('101'),
    quantity: D(input.quantity),
    placedAt: input.placedAt ?? 1_000,
    expiresAt: input.expiresAt ?? 31_000,
    queueAheadAtPlacement: D(input.queueAhead),
    visibleAtPlacement: D(input.queueAhead),
  };
}

function simulate(input: {
  plan: QueueOrderPlan;
  model: Parameters<typeof simulateQueueOrder>[2];
  books?: MakerQueueBook[];
  trades?: MakerQueueTrade[];
  random?: () => number;
}): QueueSimulationResult {
  const events = buildQueueEventStream(input.books ?? [], input.trades ?? []);
  return simulateQueueOrder(input.plan, events, input.model, {
    parameters: DEFAULT_QUEUE_PARAMETERS,
    ...(input.random === undefined ? {} : { random: input.random }),
    maxEventGapMs: 10_000,
  });
}

describe('maker queue aggressor filtering', () => {
  it('does not fill a buy maker on buy-aggressor trades', () => {
    const result = simulate({
      plan: order({ side: 'buy', queueAhead: '0', quantity: '1' }),
      model: 'risk_averse',
      books: [book({ id: 1, at: 1_000 })],
      trades: [
        trade({ id: 1, at: 2_000, side: 'buy', price: '101', quantity: '100' }),
        trade({ id: 2, at: 3_000, side: 'buy', price: '100', quantity: '100' }),
      ],
    });
    expect(result.filledQuantity.toFixed()).toBe('0');
    expect(result.status).toBe('expired');
  });

  it('does not fill a sell maker on sell-aggressor trades', () => {
    const result = simulate({
      plan: order({ side: 'sell', queueAhead: '0', quantity: '1' }),
      model: 'risk_averse',
      books: [book({ id: 1, at: 1_000 })],
      trades: [
        trade({ id: 1, at: 2_000, side: 'sell', price: '100', quantity: '100' }),
        trade({ id: 2, at: 3_000, side: 'sell', price: '101', quantity: '100' }),
      ],
    });
    expect(result.filledQuantity.toFixed()).toBe('0');
    expect(result.status).toBe('expired');
  });
});

describe('queue models', () => {
  it('risk_averse consumes visible queue before filling', () => {
    const result = simulate({
      plan: order({ side: 'buy', queueAhead: '5', quantity: '2' }),
      model: 'risk_averse',
      books: [book({ id: 1, at: 1_000 })],
      trades: [
        trade({ id: 1, at: 2_000, side: 'sell', price: '100', quantity: '3' }),
        trade({ id: 2, at: 3_000, side: 'sell', price: '100', quantity: '3' }),
      ],
    });
    expect(result.filledQuantity.toFixed()).toBe('1');
    expect(result.status).toBe('partial');
    expect(result.fills).toHaveLength(1);
  });

  it('touch_fill is an explicit zero-queue upper bound', () => {
    const result = simulate({
      plan: order({ side: 'buy', queueAhead: '100', quantity: '2' }),
      model: 'touch_fill',
      books: [book({ id: 1, at: 1_000 })],
      trades: [trade({ id: 1, at: 2_000, side: 'sell', price: '100', quantity: '0.01' })],
    });
    expect(result.filledQuantity.toFixed()).toBe('2');
    expect(result.status).toBe('filled');
  });

  it('event_taker assumes zero queue but remains trade-volume limited', () => {
    const result = simulate({
      plan: order({ side: 'buy', queueAhead: '100', quantity: '2' }),
      model: 'event_taker',
      books: [book({ id: 1, at: 1_000 })],
      trades: [
        trade({ id: 1, at: 2_000, side: 'sell', price: '100', quantity: '0.5' }),
        trade({ id: 2, at: 3_000, side: 'sell', price: '100', quantity: '0.75' }),
      ],
    });
    expect(result.filledQuantity.toFixed()).toBe('1.25');
    expect(result.status).toBe('partial');
  });

  it('records multiple partial fills without inventing volume', () => {
    const result = simulate({
      plan: order({ side: 'sell', queueAhead: '1', quantity: '2' }),
      model: 'risk_averse',
      books: [book({ id: 1, at: 1_000 })],
      trades: [
        trade({ id: 1, at: 2_000, side: 'buy', price: '101', quantity: '1.5' }),
        trade({ id: 2, at: 3_000, side: 'buy', price: '101', quantity: '0.75' }),
      ],
    });
    expect(result.fills.map((fill) => fill.quantity.toFixed())).toEqual(['0.5', '0.75']);
    expect(result.filledQuantity.toFixed()).toBe('1.25');
  });

  it('advances queue on book shrink for probabilistic models when sampled', () => {
    const result = simulate({
      plan: order({ side: 'buy', queueAhead: '10', quantity: '2' }),
      model: 'power_prob',
      books: [book({ id: 1, at: 1_000, bidQty: '10' }), book({ id: 2, at: 2_000, bidQty: '2' })],
      trades: [trade({ id: 1, at: 3_000, side: 'sell', price: '100', quantity: '4.5' })],
      random: () => 0,
    });
    expect(result.fills).toHaveLength(1);
    expect(result.filledQuantity.toFixed()).toBe('0.5');
  });
});

describe('synchronization and execution constraints', () => {
  it('never uses a future book for execution or marking', () => {
    const books = [book({ id: 1, at: 1_000 }), book({ id: 2, at: 3_000, bid: '99', ask: '100' })];
    expect(latestBookAtOrBefore(books, 2_000, 500)).toBeNull();
    expect(latestBookAtOrBefore(books, 2_000, 1_500)?.id).toBe(1);
  });

  it('marks a missing synchronized reference L2 as UNKNOWN instead of hedging', () => {
    const hedge = executeHedge({
      makerSide: 'buy',
      fillQuantity: D('1'),
      fillAt: 5_000,
      referenceVenueId: 'gateio',
      referenceBooks: [book({ id: 1, at: 1_000, venue: 'gateio', bid: '101', ask: '102' })],
      constraints: CONSTRAINTS,
      fees: FEES,
      maxBookAgeMs: 1_000,
      extraSlippageBps: D(0),
    });
    expect(hedge.status).toBe('unknown');
    expect(hedge.hedgedQuantity.toFixed()).toBe('0');
    expect(hedge.residualQuantity.toFixed()).toBe('1');
    expect(hedge.reason).toBe('missing_synchronized_reference_l2');
  });

  it('uses only the reference book known at the fill timestamp', () => {
    const hedge = executeHedge({
      makerSide: 'buy',
      fillQuantity: D('1'),
      fillAt: 5_000,
      referenceVenueId: 'gateio',
      referenceBooks: [
        book({ id: 1, at: 4_500, venue: 'gateio', bid: '101', ask: '102' }),
        book({ id: 2, at: 5_500, venue: 'gateio', bid: '120', ask: '121' }),
      ],
      constraints: CONSTRAINTS,
      fees: FEES,
      maxBookAgeMs: 1_000,
      extraSlippageBps: D(0),
    });
    expect(hedge.status).toBe('hedged');
    expect(hedge.averagePrice?.toFixed()).toBe('101');
    expect(hedge.bookAt).toBe(4_500);
  });

  it('rounds maker quantity down to the lot step and rejects below minimum notional', () => {
    const sizing = sizeMakerOrder({
      side: 'buy',
      book: book({ id: 1, at: 1_000, bid: '100', bidQty: '5', ask: '101' }),
      notionalUsd: D('10.009'),
      constraints: { ...CONSTRAINTS, amountStep: D('0.1'), priceStep: D('0.01') },
    });
    expect(sizing?.price.toFixed()).toBe('100');
    expect(sizing?.quantity.toFixed()).toBe('0.1');
    expect(
      sizeMakerOrder({
        side: 'buy',
        book: book({ id: 1, at: 1_000, bid: '100', bidQty: '5', ask: '101' }),
        notionalUsd: D('0.5'),
        constraints: CONSTRAINTS,
      }),
    ).toBeNull();
  });
});

describe('sparse data assessment', () => {
  it('returns INSUFFICIENT_DATA for a tiny sample instead of easing thresholds', () => {
    const result = simulate({
      plan: order({ side: 'buy', queueAhead: '0', quantity: '1' }),
      model: 'risk_averse',
      books: [book({ id: 1, at: 1_000 })],
      trades: [trade({ id: 1, at: 2_000, side: 'sell', price: '100', quantity: '1' })],
    });
    const ledger = [
      {
        orderId: 'x',
        scope: 'calibration' as const,
        split: 'train' as const,
        model: 'risk_averse' as const,
        venueId: 'bitget',
        referenceVenueId: null,
        symbol: 'ABC/USDT',
        side: 'buy' as const,
        price: D('100'),
        requestedQuantity: D('1'),
        queueAheadAtPlacement: D('0'),
        placedAt: 1_000,
        expiresAt: 31_000,
        status: result.status,
        reason: result.reason,
        filledQuantity: result.filledQuantity,
        fillRatio: D('1'),
        timeToFirstFillMs: 1_000,
        timeToFullFillMs: 1_000,
        makerFeeUsd: D('0'),
        hedgeStatus: 'not_applicable' as const,
        hedgeQuantity: D('0'),
        hedgeTargetQuantity: D('0'),
        residualQuantity: D('0'),
        hedgeNotionalUsd: D('0'),
        hedgeFeeUsd: D('0'),
        hedgeSlippageBps: null,
        realizedPnlUsd: null,
        inventoryMarkoutUsd: null,
        netPnlUsd: null,
        markout1sBps: D('0'),
        markout1sUsd: D('0'),
        markout10sBps: D('0'),
        markout10sUsd: D('0'),
        markout60sBps: D('0'),
        markout60sUsd: D('0'),
        buyHoldPnlUsd: D('0'),
        netVsBuyHoldUsd: null,
        pnlUnknownReason: null,
        fills: [],
      },
    ];
    const summary = summarizeLedger(ledger);
    const knownOrder: MakerOrderLedger = {
      ...ledger[0]!,
      orderId: 'known',
      realizedPnlUsd: D('1'),
      inventoryMarkoutUsd: D('1'),
      netPnlUsd: D('2'),
      netVsBuyHoldUsd: D('1'),
      pnlUnknownReason: null,
    };
    const mixedSummary = summarizeLedger([knownOrder, ledger[0]!]);
    expect(mixedSummary.netPnlUsd).toBeNull();
    expect(mixedSummary.knownNetPnlSubtotalUsd?.toFixed()).toBe('2');
    expect(mixedSummary.unknownPnlReasons['unspecified_unknown_pnl']).toBe(1);
    const decision = assessLedger({
      scope: 'calibration',
      summary,
      durationMs: 60_000,
      wsProvenanceComplete: true,
    });
    expect(decision.status).toBe('INSUFFICIENT_DATA');
    expect(decision.reasons).toContain('split_duration_below_threshold');
    expect(decision.reasons).toContain('fill_sample_below_threshold');
  });
});
