import { describe, expect, it } from 'vitest';
import { Decimal } from '@arb/core';
import {
  DEFAULT_QUEUE_PARAMETERS,
  assessLedger,
  buildInventoryMarkToMarket,
  buildQueueEventStream,
  evaluateMarkout,
  evaluationBookContext,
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

describe('split-boundary as-of evaluation', () => {
  it('includes only causal lookback/lookahead books for a split', () => {
    const window = { name: 'train' as const, start: 1_000, end: 2_000 };
    const books = [
      book({ id: 1, at: 899 }),
      book({ id: 2, at: 900 }),
      book({ id: 3, at: 1_000 }),
      book({ id: 4, at: 2_000 }),
      book({ id: 5, at: 2_100 }),
      book({ id: 6, at: 2_100, bid: '101', ask: '102' }),
      book({ id: 7, at: 2_200 }),
    ];
    expect(evaluationBookContext(books, window, 100, 100).map((entry) => entry.id)).toEqual([
      2, 3, 4, 5, 6,
    ]);
  });

  it('never selects a book received after the as-of timestamp', () => {
    const books = [
      book({ id: 1, at: 1_500, bid: '100', ask: '101' }),
      book({ id: 2, at: 2_001, bid: '200', ask: '201' }),
    ];
    expect(latestBookAtOrBefore(books, 2_000, 1_000)?.id).toBe(1);
    expect(latestBookAtOrBefore(books, 2_000, 100)).toBeNull();
  });

  it('uses the book at the 60s fill horizon and ignores later books', () => {
    const at = 1_000_000;
    const horizonBook = book({
      id: 1,
      at: at + 60_000,
      bid: '103',
      ask: '104',
    });
    const futureBook = book({
      id: 2,
      at: at + 60_100,
      bid: '150',
      ask: '151',
    });
    const result = evaluateMarkout({
      orders: [horizonBook, futureBook],
      afterAt: at,
      horizon: '60s',
      side: 'buy',
      fillQuantity: D('1'),
      fillPrice: D('100'),
      maxBookAgeMs: 100,
    });
    expect(result.status).toBe('OK');
    expect(result.bookAt).toBe(at + 60_000);
    expect(result.mid?.toFixed()).toBe('103.5');
    const missing = evaluateMarkout({
      orders: [futureBook],
      afterAt: at,
      horizon: '60s',
      side: 'buy',
      fillQuantity: D('1'),
      fillPrice: D('100'),
      maxBookAgeMs: 100,
    });
    expect(missing.status).toBe('UNKNOWN');
    expect(missing.bookAt).toBeNull();
  });
});

describe('split inventory mark-to-market', () => {
  it('produces a complete same-inventory buy-hold benchmark and reconciles cash plus inventory', () => {
    const ledger: MakerOrderLedger[] = [
      {
        orderId: 'buy-1',
        scope: 'two_leg',
        split: 'train',
        model: 'risk_averse',
        venueId: 'bitget',
        referenceVenueId: 'gateio',
        symbol: 'ABC/USDT',
        side: 'buy',
        price: D('100'),
        requestedQuantity: D('1'),
        queueAheadAtPlacement: D('0'),
        placedAt: 1_000,
        expiresAt: 31_000,
        status: 'partial',
        reason: null,
        filledQuantity: D('1'),
        fillRatio: D('1'),
        timeToFirstFillMs: 0,
        timeToFullFillMs: null,
        makerFeeUsd: D('0'),
        hedgeStatus: 'partially_hedged',
        hedgeQuantity: D('0.5'),
        hedgeTargetQuantity: D('0.5'),
        residualQuantity: D('0.5'),
        hedgeNotionalUsd: D('50.5'),
        hedgeFeeUsd: D('0'),
        hedgeSlippageBps: D('0'),
        realizedPnlUsd: null,
        inventoryMarkoutUsd: null,
        netPnlUsd: null,
        markout1sBps: null,
        markout1sUsd: null,
        markout10sBps: null,
        markout10sUsd: null,
        markout60sBps: null,
        markout60sUsd: null,
        buyHoldPnlUsd: null,
        netVsBuyHoldUsd: null,
        pnlUnknownReason: 'diagnostic_per_order_markout_missing',
        fills: [
          {
            fill: {
              at: 1_100,
              exchangeTimestamp: 1_100,
              tradeId: 1,
              quantity: D('1'),
              price: D('100'),
            },
            makerFeeUsd: D('0'),
            makerCashUsd: D('100'),
            hedge: {
              status: 'partially_hedged',
              venueId: 'gateio',
              bookAt: 1_100,
              targetQuantity: D('0.5'),
              hedgedQuantity: D('0.5'),
              residualQuantity: D('0.5'),
              averagePrice: D('101'),
              topPrice: D('101'),
              slippageBps: D('0'),
              notionalUsd: D('50.5'),
              feeUsd: D('0'),
              extraSlippageUsd: D('0'),
              reason: 'partial_hedge_or_amount_step_residual',
            },
            realizedPnlUsd: D('0.5'),
            markouts: {
              '1s': {
                status: 'UNKNOWN',
                at: 2_100,
                bookAt: null,
                mid: null,
                bps: null,
                usd: null,
                reason: 'missing_mark_book',
              },
              '10s': {
                status: 'UNKNOWN',
                at: 11_100,
                bookAt: null,
                mid: null,
                bps: null,
                usd: null,
                reason: 'missing_mark_book',
              },
              '60s': {
                status: 'UNKNOWN',
                at: 61_100,
                bookAt: null,
                mid: null,
                bps: null,
                usd: null,
                reason: 'missing_mark_book',
              },
            },
            buyHoldPnlUsd: null,
            inventoryMarkoutUsd: null,
          },
        ],
      },
      {
        orderId: 'buy-2',
        scope: 'two_leg',
        split: 'train',
        model: 'risk_averse',
        venueId: 'bitget',
        referenceVenueId: 'gateio',
        symbol: 'ABC/USDT',
        side: 'buy',
        price: D('102'),
        requestedQuantity: D('0.5'),
        queueAheadAtPlacement: D('0'),
        placedAt: 2_000,
        expiresAt: 32_000,
        status: 'filled',
        reason: null,
        filledQuantity: D('0.5'),
        fillRatio: D('1'),
        timeToFirstFillMs: 0,
        timeToFullFillMs: 0,
        makerFeeUsd: D('0'),
        hedgeStatus: 'unhedged',
        hedgeQuantity: D('0'),
        hedgeTargetQuantity: D('0'),
        residualQuantity: D('0.5'),
        hedgeNotionalUsd: D('0'),
        hedgeFeeUsd: D('0'),
        hedgeSlippageBps: null,
        realizedPnlUsd: null,
        inventoryMarkoutUsd: null,
        netPnlUsd: null,
        markout1sBps: null,
        markout1sUsd: null,
        markout10sBps: null,
        markout10sUsd: null,
        markout60sBps: null,
        markout60sUsd: null,
        buyHoldPnlUsd: null,
        netVsBuyHoldUsd: null,
        pnlUnknownReason: 'hedge_unknown:missing_synchronized_reference_l2',
        fills: [
          {
            fill: {
              at: 2_100,
              exchangeTimestamp: 2_100,
              tradeId: 2,
              quantity: D('0.5'),
              price: D('102'),
            },
            makerFeeUsd: D('0'),
            makerCashUsd: D('51'),
            hedge: {
              status: 'unknown',
              venueId: 'gateio',
              bookAt: null,
              targetQuantity: D('0.5'),
              hedgedQuantity: D('0'),
              residualQuantity: D('0.5'),
              averagePrice: null,
              topPrice: null,
              slippageBps: null,
              notionalUsd: D('0'),
              feeUsd: D('0'),
              extraSlippageUsd: D('0'),
              reason: 'missing_synchronized_reference_l2',
            },
            realizedPnlUsd: null,
            markouts: {
              '1s': {
                status: 'UNKNOWN',
                at: 3_100,
                bookAt: null,
                mid: null,
                bps: null,
                usd: null,
                reason: 'missing_mark_book',
              },
              '10s': {
                status: 'UNKNOWN',
                at: 12_100,
                bookAt: null,
                mid: null,
                bps: null,
                usd: null,
                reason: 'missing_mark_book',
              },
              '60s': {
                status: 'UNKNOWN',
                at: 62_100,
                bookAt: null,
                mid: null,
                bps: null,
                usd: null,
                reason: 'missing_mark_book',
              },
            },
            buyHoldPnlUsd: null,
            inventoryMarkoutUsd: null,
          },
        ],
      },
    ];
    const result = buildInventoryMarkToMarket({
      ledger,
      endAt: 100_000,
      booksByMarket: new Map([
        ['bitget|ABC/USDT', [book({ id: 10, at: 90_000, bid: '103', ask: '104' })]],
        ['bitget|JCT/USDT', [book({ id: 11, at: 90_000, bid: '1', ask: '2', symbol: 'JCT/USDT' })]],
      ]),
      maxBookAgeMs: 20_000,
      initialCapitalUsd: D('200'),
    });
    expect(result.status).toBe('OK');
    expect(result.inventoryBaseQuantity?.toFixed()).toBe('1');
    expect(result.buyHoldPnlUsd?.toFixed()).toBe('2');
    expect(result.realizedPnlUsd?.toFixed()).toBe('0.5');
    expect(result.finalEquityUsd?.toFixed()).toBe('202.5');
    expect(result.cashBalanceUsd?.toFixed()).toBe('99.5');
    expect(result.inventoryValueUsd?.toFixed()).toBe('103');
    expect(result.reconciles).toBe(true);
    expect(result.perOrderBuyHoldUnknownOrders).toBe(2);
    expect(result.perOrderBuyHoldKnownSubtotalUsd).toBeNull();
  });

  it('does not assume borrowed inventory for an uncovered short', () => {
    const ledger: MakerOrderLedger[] = [
      {
        orderId: 'sell-uncovered',
        scope: 'two_leg',
        split: 'train',
        model: 'risk_averse',
        venueId: 'bitget',
        referenceVenueId: 'gateio',
        symbol: 'ABC/USDT',
        side: 'sell',
        price: D('100'),
        requestedQuantity: D('1'),
        queueAheadAtPlacement: D('0'),
        placedAt: 1_000,
        expiresAt: 31_000,
        status: 'filled',
        reason: null,
        filledQuantity: D('1'),
        fillRatio: D('1'),
        timeToFirstFillMs: 0,
        timeToFullFillMs: 0,
        makerFeeUsd: D('0'),
        hedgeStatus: 'unhedged',
        hedgeQuantity: D('0'),
        hedgeTargetQuantity: D('0'),
        residualQuantity: D('1'),
        hedgeNotionalUsd: D('0'),
        hedgeFeeUsd: D('0'),
        hedgeSlippageBps: null,
        realizedPnlUsd: null,
        inventoryMarkoutUsd: null,
        netPnlUsd: null,
        markout1sBps: null,
        markout1sUsd: null,
        markout10sBps: null,
        markout10sUsd: null,
        markout60sBps: null,
        markout60sUsd: null,
        buyHoldPnlUsd: null,
        netVsBuyHoldUsd: null,
        pnlUnknownReason: 'hedge_unknown:missing_synchronized_reference_l2',
        fills: [
          {
            fill: {
              at: 1_100,
              exchangeTimestamp: 1_100,
              tradeId: 1,
              quantity: D('1'),
              price: D('100'),
            },
            makerFeeUsd: D('0'),
            makerCashUsd: D('100'),
            hedge: {
              status: 'unknown',
              venueId: 'gateio',
              bookAt: null,
              targetQuantity: D('1'),
              hedgedQuantity: D('0'),
              residualQuantity: D('1'),
              averagePrice: null,
              topPrice: null,
              slippageBps: null,
              notionalUsd: D('0'),
              feeUsd: D('0'),
              extraSlippageUsd: D('0'),
              reason: 'missing_synchronized_reference_l2',
            },
            realizedPnlUsd: null,
            markouts: {
              '1s': {
                status: 'UNKNOWN',
                at: 2_100,
                bookAt: null,
                mid: null,
                bps: null,
                usd: null,
                reason: 'missing_mark_book',
              },
              '10s': {
                status: 'UNKNOWN',
                at: 11_100,
                bookAt: null,
                mid: null,
                bps: null,
                usd: null,
                reason: 'missing_mark_book',
              },
              '60s': {
                status: 'UNKNOWN',
                at: 61_100,
                bookAt: null,
                mid: null,
                bps: null,
                usd: null,
                reason: 'missing_mark_book',
              },
            },
            buyHoldPnlUsd: null,
            inventoryMarkoutUsd: null,
          },
        ],
      },
    ];
    const result = buildInventoryMarkToMarket({
      ledger,
      endAt: 100_000,
      booksByMarket: new Map([
        ['bitget|ABC/USDT', [book({ id: 10, at: 90_000, bid: '100', ask: '101' })]],
      ]),
      maxBookAgeMs: 20_000,
      initialCapitalUsd: D('100'),
    });
    expect(result.status).toBe('UNKNOWN');
    expect(result.reason).toBe('negative_inventory_requires_borrow');
    expect(result.requiresBorrow).toBe(true);
    expect(result.buyHoldPnlUsd).toBeNull();
  });
});

describe('inventory cash-solvency guard', () => {
  it('marks negative cash as UNKNOWN instead of assuming financing', () => {
    const ledger: MakerOrderLedger[] = [
      {
        orderId: 'cash-negative',
        scope: 'two_leg',
        split: 'train',
        model: 'risk_averse',
        venueId: 'bitget',
        referenceVenueId: 'gateio',
        symbol: 'ABC/USDT',
        side: 'buy',
        price: D('100'),
        requestedQuantity: D('1'),
        queueAheadAtPlacement: D('0'),
        placedAt: 1_000,
        expiresAt: 31_000,
        status: 'filled',
        reason: null,
        filledQuantity: D('1'),
        fillRatio: D('1'),
        timeToFirstFillMs: 0,
        timeToFullFillMs: 0,
        makerFeeUsd: D('0'),
        hedgeStatus: 'unhedged',
        hedgeQuantity: D('0'),
        hedgeTargetQuantity: D('0'),
        residualQuantity: D('1'),
        hedgeNotionalUsd: D('0'),
        hedgeFeeUsd: D('0'),
        hedgeSlippageBps: null,
        realizedPnlUsd: null,
        inventoryMarkoutUsd: null,
        netPnlUsd: null,
        markout1sBps: null,
        markout1sUsd: null,
        markout10sBps: null,
        markout10sUsd: null,
        markout60sBps: null,
        markout60sUsd: null,
        buyHoldPnlUsd: null,
        netVsBuyHoldUsd: null,
        pnlUnknownReason: 'hedge_unknown:missing_synchronized_reference_l2',
        fills: [
          {
            fill: {
              at: 1_100,
              exchangeTimestamp: 1_100,
              tradeId: 1,
              quantity: D('1'),
              price: D('100'),
            },
            makerFeeUsd: D('0'),
            makerCashUsd: D('100'),
            hedge: {
              status: 'unknown',
              venueId: 'gateio',
              bookAt: null,
              targetQuantity: D('1'),
              hedgedQuantity: D('0'),
              residualQuantity: D('1'),
              averagePrice: null,
              topPrice: null,
              slippageBps: null,
              notionalUsd: D('0'),
              feeUsd: D('0'),
              extraSlippageUsd: D('0'),
              reason: 'missing_synchronized_reference_l2',
            },
            realizedPnlUsd: null,
            markouts: {
              '1s': {
                status: 'UNKNOWN',
                at: 2_100,
                bookAt: null,
                mid: null,
                bps: null,
                usd: null,
                reason: 'missing_mark_book',
              },
              '10s': {
                status: 'UNKNOWN',
                at: 11_100,
                bookAt: null,
                mid: null,
                bps: null,
                usd: null,
                reason: 'missing_mark_book',
              },
              '60s': {
                status: 'UNKNOWN',
                at: 61_100,
                bookAt: null,
                mid: null,
                bps: null,
                usd: null,
                reason: 'missing_mark_book',
              },
            },
            buyHoldPnlUsd: null,
            inventoryMarkoutUsd: null,
          },
        ],
      },
    ];
    const result = buildInventoryMarkToMarket({
      ledger,
      endAt: 100_000,
      booksByMarket: new Map([
        ['bitget|ABC/USDT', [book({ id: 10, at: 90_000, bid: '103', ask: '104' })]],
      ]),
      maxBookAgeMs: 20_000,
      initialCapitalUsd: D('50'),
    });
    expect(result.status).toBe('UNKNOWN');
    expect(result.reason).toBe('negative_cash_requires_borrow');
    expect(result.requiresBorrow).toBe(true);
    expect(result.cashBalanceUsd).toBeNull();
    expect(result.finalEquityUsd).toBeNull();
  });
});
