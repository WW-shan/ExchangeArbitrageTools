import { describe, expect, it } from 'vitest';
import { Decimal } from '@arb/core';
import {
  runPortfolioBacktest,
  type PortfolioBacktestInput,
  type PortfolioVenueBalance,
} from '../lib/portfolio-backtest.js';
import type { BookLevel, TickBook } from '../lib/tick-backtest.js';

const D = (value: string | number): Decimal => new Decimal(value);

function levels(entries: ReadonlyArray<readonly [string, string]>): BookLevel[] {
  return entries.map(([price, amount]) => ({ price: D(price), amount: D(amount) }));
}

function book(
  id: number,
  venueId: 'gateio' | 'bitget',
  fetchedAt: number,
  asks: ReadonlyArray<readonly [string, string]>,
  bids: ReadonlyArray<readonly [string, string]>,
): TickBook {
  return {
    id,
    venueId,
    unifiedSymbol: 'WARD/USDT',
    fetchedAt,
    asks: levels(asks),
    bids: levels(bids),
  };
}

function balance(usdt: string, base: string, costBasisUsd: string): PortfolioVenueBalance {
  return { usdt: D(usdt), base: D(base), costBasisUsd: D(costBasisUsd) };
}

function input(overrides: Partial<PortfolioBacktestInput> = {}): PortfolioBacktestInput {
  return {
    executionMode: 'parallel_fok',
    symbol: 'WARD/USDT',
    books: { gateio: [], bitget: [] },
    initialBalances: {
      gateio: balance('1000', '10', '1000'),
      bitget: balance('0', '10', '1000'),
    },
    markets: {
      gateio: { priceStep: D('0.00000001'), amountStep: D('0.00000001') },
      bitget: { priceStep: D('0.00000001'), amountStep: D('0.00000001') },
    },
    feeBps: { gateio: D(0), bitget: D(0) },
    executionLatencyMs: 0,
    maxGapMs: 250,
    minNetBps: D(0),
    notionalCapUsd: D(100),
    ...overrides,
  };
}

describe('parallel_fok portfolio ledger', () => {
  it('sells pre-positioned base at sellVenue and keeps net bought base at buyVenue', () => {
    const result = runPortfolioBacktest(
      input({
        books: {
          gateio: [book(1, 'gateio', 1_000, [['100', '10']], [['99', '10']])],
          bitget: [book(2, 'bitget', 1_000, [['102', '10']], [['101', '10']])],
        },
        initialBalances: {
          gateio: balance('1000', '2', '200'),
          bitget: balance('0', '3', '303'),
        },
      }),
    );

    expect(result.batches).toHaveLength(1);
    const batch = result.batches[0]!;
    expect(batch.plannedBaseAmount.toFixed()).toBe('1');
    expect(batch.buyBaseAmount.toFixed()).toBe('1');
    expect(batch.buyBaseNetAmount.toFixed()).toBe('1');
    expect(batch.soldBaseAmount.toFixed()).toBe('1');
    expect(result.finalVenues.gateio.base.toFixed()).toBe('3');
    expect(result.finalVenues.bitget.base.toFixed()).toBe('2');
    expect(result.finalVenues.gateio.usdt.toFixed()).toBe('900');
    expect(result.finalVenues.bitget.usdt.toFixed()).toBe('101');
  });

  it('sells the newly bought base on buyVenue when the sell leg fails', () => {
    const result = runPortfolioBacktest(
      input({
        books: {
          gateio: [
            book(1, 'gateio', 1_000, [['100', '10']], [['99', '10']]),
            book(4, 'gateio', 1_100, [['120', '10']], [['108', '10']]),
          ],
          bitget: [
            book(2, 'bitget', 1_000, [['120', '10']], [['110', '10']]),
            book(3, 'bitget', 1_050, [['120', '10']], [['110', '10']]),
          ],
        },
        initialBalances: {
          gateio: balance('1000', '0', '0'),
          bitget: balance('0', '2', '200'),
        },
        singleLegFailure: { failOnBatch: 1, failedLeg: 'sell' },
      }),
    );

    expect(result.batches).toHaveLength(1);
    const batch = result.batches[0]!;
    expect(batch.status).toBe('hedged');
    expect(batch.hedgeMode).toBe('sell_bought_base');
    expect(batch.hedgeVenueId).toBe('gateio');
    expect(batch.hedgeBookId).toBe(4);
    expect(batch.netPnlUsd.toFixed()).toBe('8');
    expect(result.finalVenues.gateio.base.toFixed()).toBe('0');
    expect(result.finalVenues.bitget.base.toFixed()).toBe('2');
    expect(result.rejectionReasons.batch_in_progress).toBeGreaterThanOrEqual(1);
  });

  it('enumerates non-convex depth breakpoints and maximizes PnL instead of notional', () => {
    const result = runPortfolioBacktest(
      input({
        books: {
          gateio: [
            book(
              1,
              'gateio',
              1_000,
              [
                ['100', '1'],
                ['200', '1'],
              ],
              [['99', '1']],
            ),
          ],
          bitget: [
            book(
              2,
              'bitget',
              1_000,
              [['110', '1']],
              [
                ['105', '1'],
                ['102', '2'],
              ],
            ),
          ],
        },
        initialBalances: {
          gateio: balance('1000', '10', '1000'),
          bitget: balance('0', '3', '300'),
        },
        notionalCapUsd: D(300),
        minNetBps: D(-100_000),
      }),
    );

    expect(result.batches).toHaveLength(1);
    const batch = result.batches[0]!;
    expect(batch.plannedBaseAmount.toFixed()).toBe('1');
    expect(batch.buyQuoteSpent.toFixed()).toBe('100');
    expect(batch.netPnlUsd.toFixed()).toBe('5');
  });

  it('caps planned base by sellVenue free inventory, never by newly bought base', () => {
    const result = runPortfolioBacktest(
      input({
        books: {
          gateio: [book(1, 'gateio', 1_000, [['100', '10']], [['99', '10']])],
          bitget: [book(2, 'bitget', 1_000, [['102', '10']], [['101', '10']])],
        },
        initialBalances: {
          gateio: balance('1000', '0', '0'),
          bitget: balance('0', '0.25', '25.25'),
        },
      }),
    );
    expect(result.batches).toHaveLength(1);
    expect(result.batches[0]!.plannedBaseAmount.toFixed()).toBe('0.25');
    expect(result.batches[0]!.buyQuoteSpent.toFixed()).toBe('25');
    expect(result.finalVenues.gateio.base.toFixed()).toBe('0.25');
    expect(result.finalVenues.bitget.base.toFixed()).toBe('0');

    const noInventory = runPortfolioBacktest(
      input({
        books: {
          gateio: [book(1, 'gateio', 1_000, [['100', '10']], [['99', '10']])],
          bitget: [book(2, 'bitget', 1_000, [['102', '10']], [['101', '10']])],
        },
        initialBalances: {
          gateio: balance('1000', '0', '0'),
          bitget: balance('0', '0', '0'),
        },
      }),
    );
    expect(noInventory.batches).toHaveLength(0);
    expect(noInventory.rejectionReasons.insufficient_sell_inventory).toBe(1);
  });

  it('preserves initial cost basis and final liquidation accounting', () => {
    const result = runPortfolioBacktest(
      input({
        initialBalances: {
          gateio: balance('100', '10', '80'),
          bitget: balance('100', '5', '100'),
        },
        exitBooks: {
          gateio: book(90, 'gateio', 5_000, [], [['10', '100']]),
          bitget: book(91, 'bitget', 5_000, [], [['20', '100']]),
        },
      }),
    );

    expect(result.initialEquityUsd.toFixed()).toBe('380');
    expect(result.finalLiquidationValueUsd.toFixed()).toBe('400');
    expect(result.realizedPnlUsd.toFixed()).toBe('0');
    expect(result.unrealizedPnlUsd.toFixed()).toBe('20');
    expect(result.totalPnlUsd.toFixed()).toBe('20');
    expect(result.finalVenues.gateio.usdt.toFixed()).toBe('100');
    expect(result.finalVenues.gateio.base.toFixed()).toBe('10');
  });

  it('buys back sold base at sellVenue when the buy leg fails', () => {
    const result = runPortfolioBacktest(
      input({
        books: {
          gateio: [book(1, 'gateio', 1_000, [['100', '10']], [['99', '10']])],
          bitget: [
            book(2, 'bitget', 1_000, [['120', '10']], [['110', '10']]),
            book(3, 'bitget', 1_100, [['111', '10']], [['99', '10']]),
          ],
        },
        initialBalances: {
          gateio: balance('1000', '0', '0'),
          bitget: balance('10', '1', '100'),
        },
        singleLegFailure: { failOnBatch: 1, failedLeg: 'buy' },
      }),
    );

    expect(result.batches).toHaveLength(1);
    const batch = result.batches[0]!;
    expect(batch.status).toBe('hedged');
    expect(batch.hedgeMode).toBe('buy_back_sold_base');
    expect(batch.hedgeVenueId).toBe('bitget');
    expect(batch.buyBaseAmount.toFixed()).toBe('0');
    expect(batch.hedgeQuoteSpent.toFixed()).toBe('111');
    expect(batch.netPnlUsd.toFixed()).toBe('-1');
    expect(result.finalVenues.bitget.base.toFixed()).toBe('1');
  });

  it('does not reuse a consumed book on the same venue and side', () => {
    const result = runPortfolioBacktest(
      input({
        books: {
          gateio: [
            book(1, 'gateio', 1_000, [['100', '10']], [['99', '10']]),
            book(3, 'gateio', 1_020, [['100', '10']], [['99', '10']]),
          ],
          bitget: [
            book(2, 'bitget', 1_000, [['102', '10']], [['101', '10']]),
            book(4, 'bitget', 1_010, [['102', '10']], [['101', '10']]),
          ],
        },
      }),
    );

    expect(result.batches).toHaveLength(2);
    expect(result.rejectionReasons.book_already_used).toBe(1);
  });

  it('floors planned base down to the buy venue amount step', () => {
    const result = runPortfolioBacktest(
      input({
        books: {
          gateio: [book(1, 'gateio', 1_000, [['100', '10']], [['99', '10']])],
          bitget: [book(2, 'bitget', 1_000, [['102', '10']], [['101', '10']])],
        },
        markets: {
          gateio: { priceStep: D('0.1'), amountStep: D('0.1') },
          bitget: { priceStep: D('0.05'), amountStep: D('0.05') },
        },
        notionalCapUsd: D(255),
      }),
    );

    expect(result.batches).toHaveLength(1);
    expect(result.batches[0]!.plannedBaseAmount.toFixed()).toBe('2.5');
    expect(result.batches[0]!.buyBaseAmount.toFixed()).toBe('2.5');
    expect(result.batches[0]!.soldBaseAmount.toFixed()).toBe('2.5');
  });

  it('uses the common amount-step grid when the two venues have different steps', () => {
    const result = runPortfolioBacktest(
      input({
        books: {
          gateio: [book(1, 'gateio', 1_000, [['100', '10']], [['99', '10']])],
          bitget: [book(2, 'bitget', 1_000, [['102', '10']], [['101', '10']])],
        },
        initialBalances: {
          gateio: balance('1000', '0', '0'),
          bitget: balance('0', '1', '101'),
        },
        markets: {
          gateio: { priceStep: D('0.1'), amountStep: D('0.3') },
          bitget: { priceStep: D('0.1'), amountStep: D('0.2') },
        },
      }),
    );

    expect(result.batches).toHaveLength(1);
    expect(result.batches[0]!.plannedBaseAmount.toFixed()).toBe('0.6');
  });

  it('rejects the signal when only a sub-minimum amount is available', () => {
    const result = runPortfolioBacktest(
      input({
        books: {
          gateio: [book(1, 'gateio', 1_000, [['100', '10']], [['99', '10']])],
          bitget: [book(2, 'bitget', 1_000, [['102', '10']], [['101', '10']])],
        },
        initialBalances: {
          gateio: balance('1000', '0', '0'),
          bitget: balance('0', '0.5', '50'),
        },
        markets: {
          gateio: { priceStep: D('0.1'), amountStep: D('0.1'), minAmount: D('1') },
          bitget: { priceStep: D('0.1'), amountStep: D('0.1'), minAmount: D('0.5') },
        },
      }),
    );

    expect(result.batches).toHaveLength(0);
    expect(result.rejectionReasons.below_min_amount).toBeGreaterThanOrEqual(1);
  });

  it('rejects buy and sell legs below their venue minimum notional', () => {
    const books = {
      gateio: [book(1, 'gateio', 1_000, [['100', '10']], [['99', '10']])],
      bitget: [book(2, 'bitget', 1_000, [['102', '10']], [['101', '10']])],
    };
    const buyMinimum = runPortfolioBacktest(
      input({
        books,
        initialBalances: {
          gateio: balance('1000', '0', '0'),
          bitget: balance('0', '0.5', '50'),
        },
        markets: {
          gateio: { priceStep: D('0.1'), amountStep: D('0.1'), minNotional: D('150') },
          bitget: { priceStep: D('0.1'), amountStep: D('0.1') },
        },
      }),
    );
    const sellMinimum = runPortfolioBacktest(
      input({
        books,
        initialBalances: {
          gateio: balance('1000', '0', '0'),
          bitget: balance('0', '1', '101'),
        },
        markets: {
          gateio: { priceStep: D('0.1'), amountStep: D('0.1') },
          bitget: { priceStep: D('0.1'), amountStep: D('0.1'), minNotional: D('150') },
        },
      }),
    );

    expect(buyMinimum.batches).toHaveLength(0);
    expect(buyMinimum.rejectionReasons.below_min_notional).toBeGreaterThanOrEqual(1);
    expect(sellMinimum.batches).toHaveLength(0);
    expect(sellMinimum.rejectionReasons.below_min_notional).toBeGreaterThanOrEqual(1);
  });

  it('keeps the buy-fee residual step-aligned for later orders', () => {
    const result = runPortfolioBacktest(
      input({
        books: {
          gateio: [book(1, 'gateio', 1_000, [['100', '10']], [['99', '10']])],
          bitget: [book(2, 'bitget', 1_000, [['105', '10']], [['102', '10']])],
        },
        initialBalances: {
          gateio: balance('1000', '0', '0'),
          bitget: balance('0', '1.23', '125.46'),
        },
        feeBps: { gateio: D(100), bitget: D(0) },
        notionalCapUsd: D(1000),
        markets: {
          gateio: { priceStep: D('0.0001'), amountStep: D('0.0001') },
          bitget: { priceStep: D('0.0001'), amountStep: D('0.0001') },
        },
      }),
    );

    expect(result.batches).toHaveLength(1);
    const batch = result.batches[0]!;
    expect(batch.plannedBaseAmount.toFixed()).toBe('1.23');
    expect(batch.soldBaseAmount.toFixed()).toBe('1.23');
    expect(batch.buyBaseFeeAmount.toFixed()).toBe('0.0123');
    expect(batch.buyBaseNetAmount.toFixed()).toBe('1.2177');
    expect(result.finalVenues.gateio.base.div('0.0001').isInteger()).toBe(true);
  });

  it('does not create a phantom small-cap order when the lot exceeds available depth', () => {
    const result = runPortfolioBacktest(
      input({
        books: {
          gateio: [book(1, 'gateio', 1_000, [['0.001', '500']], [['0.0009', '500']])],
          bitget: [book(2, 'bitget', 1_000, [['0.002', '500']], [['0.0019', '500']])],
        },
        initialBalances: {
          gateio: balance('1000', '0', '0'),
          bitget: balance('0', '500', '0.95'),
        },
        markets: {
          gateio: { priceStep: D('0.0001'), amountStep: D('1'), minAmount: D('1000') },
          bitget: { priceStep: D('0.0001'), amountStep: D('1'), minAmount: D('1000') },
        },
        notionalCapUsd: D(1000),
      }),
    );

    expect(result.batches).toHaveLength(0);
    expect(result.rejectionReasons.below_min_amount).toBeGreaterThanOrEqual(1);
  });

  it('uses actual depth prices for FOK fills instead of snapping to priceStep', () => {
    const result = runPortfolioBacktest(
      input({
        books: {
          gateio: [book(1, 'gateio', 1_000, [['100.4', '10']], [['99.1', '10']])],
          bitget: [book(2, 'bitget', 1_000, [['105.9', '10']], [['101.9', '10']])],
        },
        initialBalances: {
          gateio: balance('1000', '0', '0'),
          bitget: balance('0', '1', '101.9'),
        },
        notionalCapUsd: D(1000),
        markets: {
          gateio: { priceStep: D('1'), amountStep: D('0.1') },
          bitget: { priceStep: D('1'), amountStep: D('0.1') },
        },
      }),
    );

    expect(result.batches).toHaveLength(1);
    expect(result.batches[0]!.buyQuoteSpent.toFixed()).toBe('100.4');
    expect(result.batches[0]!.sellGrossQuoteUsd.toFixed()).toBe('101.9');
  });

  it.each([2, 3])(
    'keeps the final point and every batch timestamp with maxEquityPoints=%i',
    (maxEquityPoints) => {
      const gateBooks: TickBook[] = [];
      const bitgetBooks: TickBook[] = [];
      for (let index = 0; index < 5; index += 1) {
        const at = 1_000 + index * 100;
        gateBooks.push(book(index * 2 + 1, 'gateio', at, [['100', '10']], [['99', '10']]));
        bitgetBooks.push(book(index * 2 + 2, 'bitget', at, [['102', '10']], [['101', '10']]));
      }
      const result = runPortfolioBacktest({
        executionMode: 'parallel_fok',
        symbol: 'WARD/USDT',
        books: { gateio: gateBooks, bitget: bitgetBooks },
        initialBalances: {
          gateio: balance('1000', '0', '0'),
          bitget: balance('1000', '10', '1000'),
        },
        markets: {
          gateio: { priceStep: D('0.01'), amountStep: D('0.01') },
          bitget: { priceStep: D('0.01'), amountStep: D('0.01') },
        },
        feeBps: { gateio: D('0'), bitget: D('0') },
        executionLatencyMs: 0,
        maxGapMs: 250,
        minNetBps: D('0'),
        notionalCapUsd: D('100'),
        maxEquityPoints,
      });

      expect(result.batches).toHaveLength(5);
      const batchTimestamps = result.batches.flatMap((batch) =>
        batch.closedAt === null ? [batch.executedAt] : [batch.executedAt, batch.closedAt],
      );
      expect(result.equityCurve[0]?.at).toBe(1_000);
      expect(result.equityCurve.at(-1)?.at).toBe(1_400);
      expect(new Set(result.equityCurve.map((point) => point.at)).size).toBe(
        result.equityCurve.length,
      );
      for (const at of batchTimestamps) {
        expect(result.equityCurve.some((point) => point.at === at)).toBe(true);
      }
      expect(result.equityCurve.length).toBeGreaterThan(maxEquityPoints);
      expect(result.equityCurveSampling).toMatchObject({
        sampledPoints: result.equityCurve.length,
        batchPoints: 5,
        maxEquityPoints,
      });
    },
  );

  it('bounds long-history background storage while retaining endpoints and extrema buckets', () => {
    const gateBooks: TickBook[] = [];
    const bitgetBooks: TickBook[] = [];
    for (let index = 0; index < 3_000; index += 1) {
      const at = 1_000 + index;
      const gateBid = index % 2 === 0 ? '80' : '120';
      gateBooks.push(book(index * 2 + 1, 'gateio', at, [['200', '10']], [[gateBid, '10']]));
      bitgetBooks.push(book(index * 2 + 2, 'bitget', at, [['200', '10']], [['100', '10']]));
    }
    const result = runPortfolioBacktest({
      executionMode: 'parallel_fok',
      symbol: 'WARD/USDT',
      books: { gateio: gateBooks, bitget: bitgetBooks },
      initialBalances: {
        gateio: balance('0', '1', '100'),
        bitget: balance('0', '1', '100'),
      },
      markets: {
        gateio: { priceStep: D('0.01'), amountStep: D('0.01') },
        bitget: { priceStep: D('0.01'), amountStep: D('0.01') },
      },
      feeBps: { gateio: D('0'), bitget: D('0') },
      executionLatencyMs: 0,
      maxGapMs: 250,
      minNetBps: D('5'),
      notionalCapUsd: D('100'),
      maxEquityPoints: 5,
    });

    expect(result.batches).toHaveLength(0);
    expect(result.equityCurveSampling.totalPoints).toBeGreaterThan(1_000);
    expect(result.equityCurveSampling.sampledPoints).toBeLessThanOrEqual(5);
    expect(result.equityCurve.length).toBe(result.equityCurveSampling.sampledPoints);
    expect(result.equityCurveSampling.backgroundBuckets).toBeLessThanOrEqual(2);
    expect(result.equityCurveSampling.omittedBackgroundPoints).toBeGreaterThan(0);
    expect(result.equityCurveSampling.truncated).toBe(true);
    expect(result.equityCurve[0]?.at).toBe(1_000);
    expect(result.equityCurve.at(-1)?.at).toBe(3_999);
    expect(new Set(result.equityCurve.map((point) => point.at)).size).toBe(
      result.equityCurve.length,
    );
  });
});
