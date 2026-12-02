import { describe, expect, it } from 'vitest';
import { Decimal } from '@arb/core';
import {
  assessStrictResult,
  planMakerMakerPairs,
  planMakerTakerOrders,
  simulateStrictScenario,
  type BookQualityOptions,
  type StrictConfig,
  type StrictInventorySeed,
  type StrictWindow,
} from '../strict-a-lib.js';
import type {
  MakerQueueBook,
  MakerQueueTrade,
  MarketConstraints,
  VenueFees,
} from '../lib/maker-queue.js';

const D = (value: string | number): Decimal => new Decimal(value);
const FEES: VenueFees = { makerBps: D(0), takerBps: D(0) };
const CONSTRAINTS: MarketConstraints = {
  priceStep: D('0.01'),
  amountStep: D('0.01'),
  minAmount: D('0.01'),
  minNotional: D('1'),
};
const QUALITY: BookQualityOptions = {
  maxBookAgeMs: 5_000,
  maxCrossVenueGapMs: 1_000,
  maxBookSpreadBps: D('5000'),
  maxMidDeviationBps: D('1500'),
  maxLevelDeviationBps: D('1000'),
};
const WINDOW: StrictWindow = { start: 1_000, end: 10_000 };
const CONFIG: StrictConfig = {
  orderIntervalMs: 1_000,
  orderTtlMs: 5_000,
  notionalUsd: D('10'),
  minEdgeBps: D('0'),
  hedgeLatencyMs: 250,
};

function book(input: {
  id: number;
  at: number;
  venue: string;
  bid: string;
  ask: string;
  bidQty?: string;
  askQty?: string;
}): MakerQueueBook {
  return {
    id: input.id,
    venueId: input.venue,
    exchangeSymbol: 'ABC/USDT',
    symbol: 'ABC/USDT',
    availableAt: input.at,
    exchangeTimestamp: input.at,
    source: 'websocket',
    bids: [{ price: D(input.bid), amount: D(input.bidQty ?? '10') }],
    asks: [{ price: D(input.ask), amount: D(input.askQty ?? '10') }],
  };
}

function trade(input: {
  id: number;
  at: number;
  venue: string;
  side: 'buy' | 'sell';
  price: string;
  quantity: string;
}): MakerQueueTrade {
  return {
    id: input.id,
    venueId: input.venue,
    exchangeSymbol: 'ABC/USDT',
    symbol: 'ABC/USDT',
    availableAt: input.at,
    exchangeTimestamp: input.at,
    price: D(input.price),
    quantity: D(input.quantity),
    aggressorSide: input.side,
  };
}

function seed(input: {
  gateCash: string;
  gateBase: string;
  bitgetCash: string;
  bitgetBase: string;
  capital: string;
}): StrictInventorySeed {
  return {
    accounts: new Map([
      [
        'gateio',
        { cashUsd: D(input.gateCash), baseQuantity: D(input.gateBase), costBasisUsd: D('0') },
      ],
      [
        'bitget',
        { cashUsd: D(input.bitgetCash), baseQuantity: D(input.bitgetBase), costBasisUsd: D('0') },
      ],
    ]),
    initialCapitalUsd: D(input.capital),
    complete: true,
    reason: null,
  };
}

describe('strict-a maker/taker direction', () => {
  it('places a maker buy only when the reference bid is above the maker bid', () => {
    const books = new Map<string, MakerQueueBook[]>([
      ['bitget', [book({ id: 1, at: 1_000, venue: 'bitget', bid: '99', ask: '100' })]],
      ['gateio', [book({ id: 2, at: 1_000, venue: 'gateio', bid: '101', ask: '102' })]],
    ]);
    const orders = planMakerTakerOrders({
      makerVenueId: 'bitget',
      referenceVenueId: 'gateio',
      symbol: 'ABC/USDT',
      booksByVenue: books,
      window: WINDOW,
      config: { ...CONFIG, orderIntervalMs: 10_000 },
      makerConstraints: CONSTRAINTS,
      referenceConstraints: CONSTRAINTS,
      makerFees: FEES,
      referenceFees: FEES,
      quality: QUALITY,
      split: 'train',
    });
    expect(orders).toHaveLength(1);
    expect(orders[0]!.side).toBe('buy');
  });

  it('places a maker sell only when the maker ask is above the reference ask', () => {
    const books = new Map<string, MakerQueueBook[]>([
      ['bitget', [book({ id: 1, at: 1_000, venue: 'bitget', bid: '99', ask: '100' })]],
      ['gateio', [book({ id: 2, at: 1_000, venue: 'gateio', bid: '97', ask: '98' })]],
    ]);
    const orders = planMakerTakerOrders({
      makerVenueId: 'bitget',
      referenceVenueId: 'gateio',
      symbol: 'ABC/USDT',
      booksByVenue: books,
      window: WINDOW,
      config: { ...CONFIG, orderIntervalMs: 10_000 },
      makerConstraints: CONSTRAINTS,
      referenceConstraints: CONSTRAINTS,
      makerFees: FEES,
      referenceFees: FEES,
      quality: QUALITY,
      split: 'train',
    });
    expect(orders).toHaveLength(1);
    expect(orders[0]!.side).toBe('sell');
  });

  it('fills a maker buy only on sell-aggressor trades and hedges with a sell', () => {
    const books = new Map<string, MakerQueueBook[]>([
      ['bitget', [book({ id: 1, at: 1_000, venue: 'bitget', bid: '100', ask: '101' })]],
      ['gateio', [book({ id: 2, at: 1_000, venue: 'gateio', bid: '101', ask: '102' })]],
    ]);
    const trades = new Map<string, MakerQueueTrade[]>([
      [
        'bitget',
        [
          trade({ id: 1, at: 2_000, venue: 'bitget', side: 'buy', price: '100', quantity: '5' }),
          trade({ id: 2, at: 3_000, venue: 'bitget', side: 'sell', price: '100', quantity: '2' }),
        ],
      ],
      ['gateio', []],
    ]);
    const orders = [
      {
        orderId: 'o1',
        pairId: null,
        venueId: 'bitget',
        symbol: 'ABC/USDT',
        side: 'buy' as const,
        price: D('100'),
        quantity: D('1'),
        placedAt: 1_000,
        expiresAt: 5_000,
        queueAheadAtPlacement: D('0'),
        visibleAtPlacement: D('0'),
        signalBps: D('10'),
        direction: 'buy_maker_sell_hedge',
      },
    ];
    const result = simulateStrictScenario({
      mode: 'maker_taker',
      orders,
      booksByVenue: books,
      tradesByVenue: trades,
      fees: new Map([
        ['bitget', FEES],
        ['gateio', FEES],
      ]),
      seed: seed({
        gateCash: '100',
        gateBase: '100',
        bitgetCash: '100',
        bitgetBase: '100',
        capital: '200',
      }),
      window: { start: 1_000, end: 6_000 },
      quality: QUALITY,
      hedgeLatencyMs: 250,
      segment: 'train',
    });
    expect(result.summary.fillCount).toBe(1);
    expect(result.fills[0]!.side).toBe('buy');
    expect(result.fills[0]!.appliedQuantity.toFixed()).toBe('1');
    expect(result.hedges[0]!.side).toBe('sell');
    expect(result.hedges[0]!.executedQuantity.toFixed()).toBe('1');
  });
});

describe('strict-a maker/maker pairing', () => {
  it('counts a paired fill only when both passive legs fill', () => {
    const books = new Map<string, MakerQueueBook[]>([
      [
        'gateio',
        [
          book({
            id: 1,
            at: 1_000,
            venue: 'gateio',
            bid: '100',
            ask: '101',
            bidQty: '0.1',
            askQty: '0.1',
          }),
        ],
      ],
      [
        'bitget',
        [
          book({
            id: 2,
            at: 1_000,
            venue: 'bitget',
            bid: '99',
            ask: '100.5',
            bidQty: '0.1',
            askQty: '0.1',
          }),
        ],
      ],
    ]);
    const trades = new Map<string, MakerQueueTrade[]>([
      [
        'gateio',
        [trade({ id: 1, at: 2_000, venue: 'gateio', side: 'buy', price: '101', quantity: '1' })],
      ],
      [
        'bitget',
        [trade({ id: 2, at: 2_100, venue: 'bitget', side: 'sell', price: '99', quantity: '1' })],
      ],
    ]);
    const pairs = planMakerMakerPairs({
      venueA: 'gateio',
      venueB: 'bitget',
      symbol: 'ABC/USDT',
      booksByVenue: books,
      window: WINDOW,
      config: { ...CONFIG, orderIntervalMs: 10_000 },
      constraintsA: CONSTRAINTS,
      constraintsB: CONSTRAINTS,
      makerFeesA: FEES,
      makerFeesB: FEES,
      quality: QUALITY,
      split: 'train',
    });
    expect(pairs).toHaveLength(1);
    expect(pairs[0]!.direction).toBe('sell_gateio_buy_bitget');
    const result = simulateStrictScenario({
      mode: 'maker_maker',
      orders: pairs.flatMap((pair) => [pair.sellOrder, pair.buyOrder]),
      pairs,
      booksByVenue: books,
      tradesByVenue: trades,
      fees: new Map([
        ['gateio', FEES],
        ['bitget', FEES],
      ]),
      seed: seed({
        gateCash: '0',
        gateBase: '1',
        bitgetCash: '100',
        bitgetBase: '0',
        capital: '200',
      }),
      window: { start: 1_000, end: 6_000 },
      quality: QUALITY,
      hedgeLatencyMs: 250,
      segment: 'train',
    });
    expect(result.summary.twoLegFilledOrders).toBe(1);
    expect(result.summary.directionCounts['sell_gateio_buy_bitget']).toBe(1);
  });

  it('rejects a pair whose venue mids differ by more than the sanity band', () => {
    const books = new Map<string, MakerQueueBook[]>([
      [
        'gateio',
        [
          book({
            id: 1,
            at: 1_000,
            venue: 'gateio',
            bid: '100',
            ask: '101',
            bidQty: '0.1',
            askQty: '0.1',
          }),
        ],
      ],
      ['bitget', [book({ id: 2, at: 1_000, venue: 'bitget', bid: '79', ask: '80' })]],
    ]);
    const pairs = planMakerMakerPairs({
      venueA: 'gateio',
      venueB: 'bitget',
      symbol: 'ABC/USDT',
      booksByVenue: books,
      window: WINDOW,
      config: { ...CONFIG, orderIntervalMs: 10_000 },
      constraintsA: CONSTRAINTS,
      constraintsB: CONSTRAINTS,
      makerFeesA: FEES,
      makerFeesB: FEES,
      quality: QUALITY,
      split: 'train',
    });
    expect(pairs).toHaveLength(0);
  });
});

describe('strict-a assessment', () => {
  it('rejects a curve without both directions and sample depth', () => {
    const base = {
      segment: 'train' as const,
      startAt: 0,
      endAt: 1_800_001,
      durationMs: 1_800_001,
      orders: 100,
      makerFilledOrders: 20,
      twoLegFilledOrders: 20,
      fullFills: 20,
      partialFills: 0,
      expiredOrders: 80,
      unknownOrders: 0,
      unknownReasons: {},
      directionCounts: { buy_maker_sell_hedge: 20 },
      makerFeeUsd: D('0.1'),
      hedgeFeeUsd: D('0.1'),
      totalFeeUsd: D('0.2'),
      initialCapitalUsd: D('20'),
      finalCashUsd: D('20.1'),
      strategyPnlUsd: D('0.1'),
      buyHoldFinalCashUsd: D('20'),
      buyHoldPnlUsd: D('0'),
      netVsBuyHoldUsd: D('0.1'),
      terminalLiquidationComplete: true,
      terminalLiquidationReason: null,
      negativeBalanceEvents: 0,
      accounts: [],
      fillCount: 20,
      hedgeCount: 20,
      reducedFillCount: 0,
      blockedFillCount: 0,
      curve: [],
    };
    const checks = assessStrictResult({
      train: base,
      test: { ...base, segment: 'test' },
      continuous: { ...base, segment: 'continuous' },
      minTwoLegFillsPerSplit: 50,
      minSplitDurationMs: 1_800_000,
    });
    expect(checks.strictPass).toBe(false);
    expect(checks.reasons).toContain('train_two_leg_fills');
    expect(checks.reasons).toContain('train_two_directions');
  });
});
