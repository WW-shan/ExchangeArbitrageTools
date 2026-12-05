import { describe, expect, it } from 'vitest';
import { Decimal } from '@arb/core';
import {
  BookLiquidityLedger,
  assessLifecycleGates,
  buildBuyHoldBenchmark,
  computeMaxDrawdown,
  consumeLifecycleTrade,
  executeHedgeAtBook,
  liquidateBaseAtBook,
  queueAheadAmount,
  seedInventoryAtBook,
  selectTrainCandidate,
  simulateMakerLifecycle,
  visibleQueueAmount,
  type LifecycleOrder,
  type TrainCandidateMetrics,
} from '../lib/maker-lifecycle.js';
import type {
  MakerQueueBook,
  MakerQueueTrade,
  MarketConstraints,
  VenueFees,
} from '../lib/maker-queue.js';

function dec(value: string | number): Decimal {
  return new Decimal(value);
}

function bookAt(input: {
  id: number;
  at: number;
  venueId?: string;
  bids?: Array<[string, string]>;
  asks?: Array<[string, string]>;
}): MakerQueueBook {
  return {
    id: input.id,
    venueId: input.venueId ?? 'gateio',
    exchangeSymbol: 'ABC/USDT',
    symbol: 'ABC/USDT',
    availableAt: input.at,
    exchangeTimestamp: input.at,
    source: 'websocket',
    bids: (input.bids ?? []).map(([price, amount]) => ({ price: dec(price), amount: dec(amount) })),
    asks: (input.asks ?? []).map(([price, amount]) => ({ price: dec(price), amount: dec(amount) })),
  };
}

function tradeAt(input: {
  id: number;
  at: number;
  price: string | number;
  quantity: string | number;
  aggressorSide: 'buy' | 'sell';
  venueId?: string;
  symbol?: string;
}): MakerQueueTrade {
  return {
    id: input.id,
    venueId: input.venueId ?? 'gateio',
    exchangeSymbol: input.symbol ?? 'ABC/USDT',
    symbol: input.symbol ?? 'ABC/USDT',
    availableAt: input.at,
    exchangeTimestamp: input.at,
    price: dec(input.price),
    quantity: dec(input.quantity),
    aggressorSide: input.aggressorSide,
  };
}

function order(side: 'buy' | 'sell', queue = '100', quantity = '10'): LifecycleOrder {
  const price = dec('100');
  return {
    plan: {
      orderId: 'test',
      venueId: 'gateio',
      symbol: 'ABC/USDT',
      side,
      price,
      quantity: dec(quantity),
      placedAt: 1000,
      expiresAt: 9000,
      queueAheadAtPlacement: dec(queue),
      visibleAtPlacement: dec(queue),
    },
    remaining: dec(quantity),
    queueAhead: dec(queue),
    cancelAt: null,
  };
}

const constraints: MarketConstraints = {
  priceStep: dec('0.01'),
  amountStep: dec('1'),
  minAmount: null,
  minNotional: null,
};

const zeroFees: VenueFees = { makerBps: dec('0'), takerBps: dec('0') };

describe('public-trade queue conservatism', () => {
  it('counts all better price levels in queue ahead while visible amount stays exact-level', () => {
    const book = bookAt({
      id: 1,
      at: 1000,
      bids: [
        ['100', '10'],
        ['99', '5'],
        ['98', '7'],
      ],
      asks: [
        ['101', '4'],
        ['102', '6'],
        ['103', '8'],
      ],
    });
    expect(queueAheadAmount(book, 'buy', dec('99')).toFixed()).toBe('15');
    expect(queueAheadAmount(book, 'buy', dec('100')).toFixed()).toBe('10');
    expect(queueAheadAmount(book, 'buy', dec('98')).toFixed()).toBe('22');
    expect(queueAheadAmount(book, 'sell', dec('101')).toFixed()).toBe('4');
    expect(queueAheadAmount(book, 'sell', dec('102')).toFixed()).toBe('10');
    expect(visibleQueueAmount(book, 'buy', dec('99')).toFixed()).toBe('5');
    expect(visibleQueueAmount(book, 'buy', dec('97')).isZero()).toBe(true);
  });

  it('only lets same-price opposing prints fill after queue ahead is exhausted', () => {
    const current = order('buy', '100');
    expect(
      consumeLifecycleTrade(
        current,
        tradeAt({ id: 1, at: 2000, price: '99', quantity: '500', aggressorSide: 'sell' }),
      ),
    ).toBeNull();
    expect(current.queueAhead.toFixed()).toBe('100');
    expect(
      consumeLifecycleTrade(
        current,
        tradeAt({ id: 2, at: 2000, price: '100', quantity: '80', aggressorSide: 'sell' }),
      ),
    ).toBeNull();
    expect(current.queueAhead.toFixed()).toBe('20');
    const fill = consumeLifecycleTrade(
      current,
      tradeAt({ id: 3, at: 2001, price: '100', quantity: '35', aggressorSide: 'sell' }),
    );
    expect(fill?.quantity.toFixed()).toBe('10');
    expect(fill?.queueAheadConsumed?.toFixed()).toBe('20');
    expect(fill?.tradeRemainderAfter?.toFixed()).toBe('5');
    expect(current.remaining.isZero()).toBe(true);
  });

  it('rejects wrong aggressor, wrong venue, and same-millisecond prints', () => {
    const current = order('buy', '0');
    expect(
      consumeLifecycleTrade(
        current,
        tradeAt({ id: 1, at: 2000, price: '100', quantity: '100', aggressorSide: 'buy' }),
      ),
    ).toBeNull();
    expect(
      consumeLifecycleTrade(
        current,
        tradeAt({
          id: 2,
          at: 2000,
          price: '100',
          quantity: '100',
          aggressorSide: 'sell',
          venueId: 'bitget',
        }),
      ),
    ).toBeNull();
    expect(
      consumeLifecycleTrade(
        current,
        tradeAt({ id: 3, at: 1000, price: '100', quantity: '100', aggressorSide: 'sell' }),
      ),
    ).toBeNull();
  });

  it('does not fill a trade at or after effective cancellation', () => {
    const current = order('sell', '0', '10');
    current.cancelAt = 1500;
    const before = consumeLifecycleTrade(
      current,
      tradeAt({ id: 1, at: 1499, price: '100', quantity: '5', aggressorSide: 'buy' }),
    );
    expect(before?.quantity.toFixed()).toBe('5');
    expect(
      consumeLifecycleTrade(
        current,
        tradeAt({ id: 2, at: 1500, price: '100', quantity: '5', aggressorSide: 'buy' }),
      ),
    ).toBeNull();
  });
});

describe('delayed execution and liquidity', () => {
  it('executes the hedge at fillAt+250ms against the then-current book, not the fill book', () => {
    const referenceBooks = [
      bookAt({
        id: 11,
        at: 1000,
        venueId: 'bitget',
        bids: [['99', '10']],
        asks: [['101', '10']],
      }),
      bookAt({
        id: 12,
        at: 1250,
        venueId: 'bitget',
        bids: [['98.5', '10']],
        asks: [['102', '10']],
      }),
    ];
    const hedge = executeHedgeAtBook({
      makerSide: 'buy',
      fillQuantity: dec('5'),
      fillAt: 1000,
      referenceVenueId: 'bitget',
      referenceBooks,
      constraints,
      fees: zeroFees,
      maxBookAgeMs: 1000,
      latencyMs: 250,
      windowEndAt: 5000,
      liquidity: new BookLiquidityLedger(),
    });
    expect(hedge.status).toBe('hedged');
    expect(hedge.executionAt).toBe(1250);
    expect(hedge.bookAt).toBe(1250);
    expect(hedge.bookId).toBe(12);
    expect(hedge.averagePrice?.toFixed()).toBe('98.5');
  });

  it('does not reuse the same snapshot liquidity for a second hedge', () => {
    const referenceBooks = [
      bookAt({
        id: 21,
        at: 1000,
        venueId: 'bitget',
        bids: [
          ['99', '3'],
          ['98', '2'],
        ],
        asks: [['101', '10']],
      }),
    ];
    const ledger = new BookLiquidityLedger();
    const first = executeHedgeAtBook({
      makerSide: 'buy',
      fillQuantity: dec('3'),
      fillAt: 1000,
      referenceVenueId: 'bitget',
      referenceBooks,
      constraints,
      fees: zeroFees,
      maxBookAgeMs: 5000,
      latencyMs: 0,
      windowEndAt: 5000,
      liquidity: ledger,
    });
    const second = executeHedgeAtBook({
      makerSide: 'buy',
      fillQuantity: dec('3'),
      fillAt: 1000,
      referenceVenueId: 'bitget',
      referenceBooks,
      constraints,
      fees: zeroFees,
      maxBookAgeMs: 5000,
      latencyMs: 0,
      windowEndAt: 5000,
      liquidity: ledger,
    });
    expect(first.status).toBe('hedged');
    expect(first.hedgedQuantity.toFixed()).toBe('3');
    expect(second.status).toBe('partially_hedged');
    expect(second.hedgedQuantity.toFixed()).toBe('2');
    expect(first.hedgedQuantity.plus(second.hedgedQuantity).toFixed()).toBe('5');
  });

  it('rejects a stale post-latency book instead of assuming a fill', () => {
    const hedge = executeHedgeAtBook({
      makerSide: 'buy',
      fillQuantity: dec('1'),
      fillAt: 1000,
      referenceVenueId: 'bitget',
      referenceBooks: [
        bookAt({
          id: 31,
          at: 1000,
          venueId: 'bitget',
          bids: [['99', '10']],
          asks: [['101', '10']],
        }),
      ],
      constraints,
      fees: zeroFees,
      maxBookAgeMs: 100,
      latencyMs: 250,
      windowEndAt: 5000,
      liquidity: new BookLiquidityLedger(),
    });
    expect(hedge.status).toBe('unknown');
    expect(hedge.reason).toBe('missing_execution_book_after_latency');
  });
});

describe('liquidation and accounting', () => {
  it('liquidates level by level and reports remaining depth', () => {
    const book = bookAt({
      id: 41,
      at: 1000,
      bids: [
        ['100', '2'],
        ['90', '3'],
      ],
      asks: [['101', '10']],
    });
    const partial = liquidateBaseAtBook({
      quantity: dec('6'),
      book,
      feeBps: dec('10'),
    });
    expect(partial.complete).toBe(false);
    expect(partial.proceeds.toFixed()).toBe('469.53');
    expect(partial.fee.toFixed()).toBe('0.47');
    expect(partial.remaining.toFixed()).toBe('1');
    expect(partial.levelsUsed.map((level) => level.quantity.toFixed())).toEqual(['2', '3']);
    const full = liquidateBaseAtBook({ quantity: dec('5'), book, feeBps: dec('10') });
    expect(full.complete).toBe(true);
    expect(full.proceeds.toFixed()).toBe('469.53');
    expect(full.remaining.isZero()).toBe(true);
  });

  it('seeds inventory without spending more than capital and marks incomplete books', () => {
    const book = bookAt({
      id: 51,
      at: 1000,
      asks: [
        ['1', '50'],
        ['2', '60'],
      ],
      bids: [['0.9', '100']],
    });
    const seeded = seedInventoryAtBook({
      venueId: 'gateio',
      symbol: 'ABC/USDT',
      book,
      capitalUsd: dec('1000'),
      baseBudgetUsd: dec('100'),
      feeBps: dec('0'),
      amountStep: dec('1'),
    });
    expect(seeded.audit.complete).toBe(true);
    expect(seeded.audit.baseQuantity.toFixed()).toBe('75');
    expect(seeded.audit.spentUsd.toFixed()).toBe('100');
    expect(seeded.entry.usdtBalanceUsd.toFixed()).toBe('900');
    expect(seeded.entry.costBasisUsd.toFixed()).toBe('100');
    expect(() =>
      seedInventoryAtBook({
        venueId: 'gateio',
        symbol: 'ABC/USDT',
        book,
        capitalUsd: dec('50'),
        baseBudgetUsd: dec('100'),
        feeBps: dec('0'),
        amountStep: dec('1'),
      }),
    ).toThrow('initial seed exceeds capital');
  });

  it('computes max drawdown with Decimal arithmetic', () => {
    const drawdown = computeMaxDrawdown([
      { at: 1, equityUsd: dec('100') },
      { at: 2, equityUsd: dec('120') },
      { at: 3, equityUsd: dec('90') },
      { at: 4, equityUsd: dec('110') },
    ]);
    expect(drawdown.maxDrawdownUsd.toFixed()).toBe('30');
    expect(drawdown.maxDrawdownPct.toFixed()).toBe('25');
    expect(drawdown.peakEquityUsd?.toFixed()).toBe('120');
    expect(drawdown.troughEquityUsd?.toFixed()).toBe('90');
  });

  it('builds a buy-and-hold benchmark from the exact same seeded inventory', () => {
    const initialInventory = new Map([
      [
        'gateio|ABC/USDT',
        { baseQuantity: dec('10'), costBasisUsd: dec('50'), usdtBalanceUsd: dec('50') },
      ],
      [
        'bitget|ABC/USDT',
        { baseQuantity: dec('20'), costBasisUsd: dec('40'), usdtBalanceUsd: dec('50') },
      ],
    ]);
    const booksByMarket = new Map<string, MakerQueueBook[]>([
      [
        'gateio|ABC/USDT',
        [
          bookAt({
            id: 61,
            at: 2000,
            venueId: 'gateio',
            bids: [['9', '100']],
            asks: [['10', '100']],
          }),
        ],
      ],
      [
        'bitget|ABC/USDT',
        [
          bookAt({
            id: 62,
            at: 2000,
            venueId: 'bitget',
            bids: [['8', '100']],
            asks: [['9', '100']],
          }),
        ],
      ],
    ]);
    const benchmark = buildBuyHoldBenchmark({
      initialInventory,
      booksByMarket,
      endAt: 2000,
      maxBookAgeMs: 1000,
      takerFeeBpsByMarket: new Map([
        ['gateio|ABC/USDT', dec('0')],
        ['bitget|ABC/USDT', dec('0')],
      ]),
    });
    expect(benchmark.complete).toBe(true);
    expect(benchmark.initialNavUsd.toFixed()).toBe('190');
    expect(benchmark.finalCashUsd?.toFixed()).toBe('350');
    expect(benchmark.pnlUsd?.toFixed()).toBe('160');
  });
});

describe('strict gates and frozen parameter selection', () => {
  const gateBase = {
    seedComplete: true,
    liquidationComplete: true,
    buyHoldComplete: true,
    equityComplete: true,
    minimumCashUsdByMarket: { 'gateio|ABC/USDT': dec('1'), 'bitget|ABC/USDT': dec('1') },
    minimumBaseQuantityByMarket: { 'gateio|ABC/USDT': dec('0'), 'bitget|ABC/USDT': dec('0') },
    effectiveBuyFills: 10,
    effectiveSellFills: 10,
    unknownHedge: false,
    netPnlUsd: dec('1'),
    buyHoldPnlUsd: dec('0'),
    maxDrawdownPct: dec('5'),
    windowDurationMs: 20 * 60_000,
    minWindowMs: 10 * 60_000,
    minTotalEffectiveFills: 20,
    minEffectiveFillsPerSide: 5,
    maxDrawdownLimitPct: dec('20'),
  } as const;

  it('passes only when both directions have effective two-leg fills and all accounting gates hold', () => {
    const pass = assessLifecycleGates({ ...gateBase });
    expect(pass.strictPass).toBe(true);
    expect(pass.reasons).toEqual([]);
    const oneSided = assessLifecycleGates({ ...gateBase, effectiveSellFills: 0 });
    expect(oneSided.strictPass).toBe(false);
    expect(
      oneSided.reasons.some((reason) => reason.startsWith('insufficient_effective_two_leg_sides')),
    ).toBe(true);
  });

  it('truthfully rejects sparse public-trade fill evidence instead of assuming fills', () => {
    const sparse = assessLifecycleGates({
      ...gateBase,
      effectiveBuyFills: 0,
      effectiveSellFills: 0,
    });
    expect(sparse.strictPass).toBe(false);
    expect(sparse.reasons).toContain('insufficient_public_fill_evidence:total=0<20');
    expect(
      sparse.reasons.some((reason) => reason.startsWith('insufficient_effective_two_leg_sides')),
    ).toBe(true);
  });

  it('fails a test result whose train selection was not valid', () => {
    const result = assessLifecycleGates({ ...gateBase, trainSelectionValid: false });
    expect(result.strictPass).toBe(false);
    expect(result.reasons).toContain('train_selection_invalid');
  });

  it('selects by training strictness before raw training PnL', () => {
    const candidates: TrainCandidateMetrics[] = [
      {
        minSignalBps: dec('0'),
        strictPass: false,
        failureReasons: ['insufficient_public_fill_evidence:total=3<20'],
        netPnlUsd: dec('100'),
        buyHoldPnlUsd: dec('0'),
        effectiveFills: 3,
        effectiveBuyFills: 3,
        effectiveSellFills: 0,
      },
      {
        minSignalBps: dec('5'),
        strictPass: true,
        failureReasons: [],
        netPnlUsd: dec('1'),
        buyHoldPnlUsd: dec('0'),
        effectiveFills: 20,
        effectiveBuyFills: 10,
        effectiveSellFills: 10,
      },
      {
        minSignalBps: dec('10'),
        strictPass: true,
        failureReasons: [],
        netPnlUsd: dec('2'),
        buyHoldPnlUsd: dec('0'),
        effectiveFills: 22,
        effectiveBuyFills: 11,
        effectiveSellFills: 11,
      },
    ];
    const selection = selectTrainCandidate(candidates);
    expect(selection.selectedIndex).toBe(2);
    expect(selection.selected.minSignalBps.toFixed()).toBe('10');
    expect(selection.trainSelectionValid).toBe(true);
  });
});

describe('continuous lifecycle simulation', () => {
  it('classifies each non-viable maker book without changing rejected signal accounting', () => {
    const makerBooks = [1000, 2000, 3000, 4000].map((at, index) =>
      bookAt({
        id: 100 - index,
        at,
        bids: [['100', '10']],
        asks: [['101', '10']],
      }),
    );
    const referenceBooks = [
      bookAt({
        id: 201,
        at: 1100,
        venueId: 'bitget',
        bids: [['100', '1000']],
        asks: [['101', '1000']],
      }),
      bookAt({ id: 202, at: 3000, venueId: 'bitget', bids: [], asks: [] }),
      bookAt({
        id: 203,
        at: 4000,
        venueId: 'bitget',
        bids: [['100', '1000']],
        asks: [['101', '1000']],
      }),
    ];
    const initialInventory = new Map([
      [
        'gateio|ABC/USDT',
        { baseQuantity: dec('0'), costBasisUsd: dec('0'), usdtBalanceUsd: dec('1000') },
      ],
      [
        'bitget|ABC/USDT',
        { baseQuantity: dec('1'), costBasisUsd: dec('102'), usdtBalanceUsd: dec('1000') },
      ],
    ]);
    const result = simulateMakerLifecycle({
      makerVenueId: 'gateio',
      hedgeVenueId: 'bitget',
      symbol: 'ABC/USDT',
      makerBooks,
      makerTrades: [],
      referenceBooks,
      makerConstraints: constraints,
      hedgeConstraints: constraints,
      makerFees: zeroFees,
      hedgeFees: zeroFees,
      initialInventory,
      windowStart: 1000,
      windowEnd: 4000,
      parameters: {
        notionalUsd: dec('100'),
        minSignalBps: dec('1'),
        cancelLatencyMs: 100,
        hedgeLatencyMs: 250,
        maxBookAgeMs: 5000,
        maxReferenceBookAgeMs: 2000,
        maxCrossVenueGapMs: 500,
        extraSlippageBps: dec('0'),
      },
      liquidity: new BookLiquidityLedger(),
    });
    const expected = {
      referenceMissing: 1,
      referenceGapExceeded: 1,
      referencePriceUnavailable: 1,
      signalBelowFloor: 1,
    };
    expect(result.stats.buy.rejectionReasons).toEqual(expected);
    expect(result.stats.sell.rejectionReasons).toEqual(expected);
    expect(result.stats.buy.rejectedSignals).toBe(4);
    expect(result.stats.sell.rejectedSignals).toBe(4);
  });

  function runScenario(options: { makerCash?: string } = {}) {
    const makerBooks = [
      bookAt({ id: 101, at: 1000, bids: [['100', '10']], asks: [['101', '10']] }),
      bookAt({ id: 102, at: 1500, bids: [['100', '1']], asks: [['101', '10']] }),
      bookAt({ id: 103, at: 2500, bids: [['100', '10']], asks: [['101', '10']] }),
      bookAt({ id: 104, at: 4000, bids: [['100', '10']], asks: [['101', '10']] }),
    ];
    const referenceBooks = [
      bookAt({
        id: 201,
        at: 1000,
        venueId: 'bitget',
        bids: [['102', '1000']],
        asks: [['103', '1000']],
      }),
      bookAt({
        id: 203,
        at: 2500,
        venueId: 'bitget',
        bids: [['102', '1000']],
        asks: [['103', '1000']],
      }),
      bookAt({
        id: 202,
        at: 4000,
        venueId: 'bitget',
        bids: [['102', '1000']],
        asks: [['103', '1000']],
      }),
    ];
    const trades = [
      tradeAt({ id: 301, at: 2000, price: '100', quantity: '5', aggressorSide: 'sell' }),
      tradeAt({ id: 302, at: 3000, price: '100', quantity: '10', aggressorSide: 'sell' }),
    ];
    const initialInventory = new Map([
      [
        'gateio|ABC/USDT',
        {
          baseQuantity: dec('0'),
          costBasisUsd: dec('0'),
          usdtBalanceUsd: dec(options.makerCash ?? '1000'),
        },
      ],
      [
        'bitget|ABC/USDT',
        {
          baseQuantity: dec('1'),
          costBasisUsd: dec('102'),
          usdtBalanceUsd: dec('1000'),
        },
      ],
    ]);
    return simulateMakerLifecycle({
      makerVenueId: 'gateio',
      hedgeVenueId: 'bitget',
      symbol: 'ABC/USDT',
      makerBooks,
      makerTrades: trades,
      referenceBooks,
      makerConstraints: constraints,
      hedgeConstraints: constraints,
      makerFees: zeroFees,
      hedgeFees: zeroFees,
      initialInventory,
      windowStart: 1000,
      windowEnd: 5000,
      parameters: {
        notionalUsd: dec('100'),
        minSignalBps: dec('0'),
        cancelLatencyMs: 100,
        hedgeLatencyMs: 250,
        maxBookAgeMs: 5000,
        maxReferenceBookAgeMs: 2000,
        maxCrossVenueGapMs: 1000,
        extraSlippageBps: dec('0'),
      },
      liquidity: new BookLiquidityLedger(),
    });
  }

  it('never resets queue ahead from a later shrunken book snapshot', () => {
    const result = runScenario();
    expect(result.fills).toHaveLength(1);
    expect(result.fills[0]!.tradeAt).toBe(3000);
    expect(result.fills[0]!.quantity.toFixed()).toBe('1');
    expect(result.fills[0]!.hedge.status).toBe('hedged');
    expect(result.fills[0]!.hedge.executionAt).toBe(3250);
    expect(result.fills[0]!.hedge.bookAt).toBe(2500);
    expect(result.endingCashUsdByMarket['gateio|ABC/USDT']?.toFixed()).toBe('900');
    expect(result.endingCashUsdByMarket['bitget|ABC/USDT']?.toFixed()).toBe('1102');
    expect(result.endingBaseQuantityByMarket['gateio|ABC/USDT']?.toFixed()).toBe('1');
    expect(result.endingBaseQuantityByMarket['bitget|ABC/USDT']?.toFixed()).toBe('0');
    expect(result.netPnlUsd).toBeInstanceOf(Decimal);
    expect(result.liquidationComplete).toBe(true);
  });

  it('blocks an unfunded maker buy instead of allowing negative cash', () => {
    const result = runScenario({ makerCash: '0.5' });
    expect(result.fills).toHaveLength(0);
    expect(result.stats.buy.placements).toBe(0);
    // Every fresh book at 1000/1500/2500/4000 is a valid signal, so each one
    // attempts a placement and is rejected for insufficient cash.
    expect(result.stats.buy.rejectedInventory).toBe(4);
    expect(result.minimumCashUsdByMarket['gateio|ABC/USDT']?.toFixed()).toBe('0.5');
    expect(result.endingCashUsdByMarket['gateio|ABC/USDT']?.toFixed()).toBe('0.5');
  });

  it('resets queue ahead only when a repriced order is actually replaced', () => {
    const makerBooks = [
      bookAt({ id: 401, at: 1000, bids: [['100', '10']], asks: [['101', '10']] }),
      bookAt({ id: 402, at: 1500, bids: [['99', '7']], asks: [['101', '10']] }),
      bookAt({ id: 403, at: 2000, bids: [['99', '7']], asks: [['101', '10']] }),
      bookAt({ id: 404, at: 4000, bids: [['99', '7']], asks: [['101', '10']] }),
    ];
    const referenceBooks = [
      bookAt({
        id: 501,
        at: 1000,
        venueId: 'bitget',
        bids: [['102', '1000']],
        asks: [['103', '1000']],
      }),
      bookAt({
        id: 502,
        at: 2000,
        venueId: 'bitget',
        bids: [['102', '1000']],
        asks: [['103', '1000']],
      }),
      bookAt({
        id: 503,
        at: 4000,
        venueId: 'bitget',
        bids: [['102', '1000']],
        asks: [['103', '1000']],
      }),
    ];
    const initialInventory = new Map([
      [
        'gateio|ABC/USDT',
        { baseQuantity: dec('0'), costBasisUsd: dec('0'), usdtBalanceUsd: dec('1000') },
      ],
      [
        'bitget|ABC/USDT',
        { baseQuantity: dec('1'), costBasisUsd: dec('102'), usdtBalanceUsd: dec('1000') },
      ],
    ]);
    const result = simulateMakerLifecycle({
      makerVenueId: 'gateio',
      hedgeVenueId: 'bitget',
      symbol: 'ABC/USDT',
      makerBooks,
      makerTrades: [],
      referenceBooks,
      makerConstraints: constraints,
      hedgeConstraints: constraints,
      makerFees: zeroFees,
      hedgeFees: zeroFees,
      initialInventory,
      windowStart: 1000,
      windowEnd: 5000,
      parameters: {
        notionalUsd: dec('100'),
        minSignalBps: dec('0'),
        cancelLatencyMs: 100,
        hedgeLatencyMs: 250,
        maxBookAgeMs: 5000,
        maxReferenceBookAgeMs: 2000,
        maxCrossVenueGapMs: 1000,
        extraSlippageBps: dec('0'),
      },
      liquidity: new BookLiquidityLedger(),
    });
    const buyOrders = result.orders.filter((entry) => entry.side === 'buy');
    expect(buyOrders).toHaveLength(2);
    expect(buyOrders[0]!.placedAt).toBe(1000);
    expect(buyOrders[0]!.queueAheadAtPlacement.toFixed()).toBe('10');
    expect(buyOrders[0]!.status).toBe('cancelled');
    expect(buyOrders[0]!.cancelReason).toBe('reprice');
    expect(buyOrders[1]!.placedAt).toBe(2000);
    expect(buyOrders[1]!.queueAheadAtPlacement.toFixed()).toBe('7');
  });
});
