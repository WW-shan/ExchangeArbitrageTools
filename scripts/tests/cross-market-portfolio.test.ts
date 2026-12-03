import { describe, expect, it } from 'vitest';
import { Decimal, type MarketMetadata } from '@arb/core';
import type { MakerQueueBook, MakerQueueTrade } from '../lib/maker-queue.js';
import {
  buildCrossMarketPortfolioCsv,
  runCrossMarketPortfolioReplay,
  serializeCrossMarketPortfolioResult,
} from '../lib/cross-market-portfolio.js';

const D = (value: string): Decimal => new Decimal(value);

function level(price: string, amount: string): { price: Decimal; amount: Decimal } {
  return { price: D(price), amount: D(amount) };
}

function market(
  venueId: string,
  symbol: string,
  overrides: Partial<MarketMetadata> = {},
): MarketMetadata {
  const base = symbol.split('/')[0]!;
  return {
    venueId,
    exchangeSymbol: symbol.replace('/', ''),
    unifiedSymbol: symbol,
    base,
    quote: 'USDT',
    active: true,
    pricePrecision: 8,
    amountPrecision: 8,
    priceStep: D('0.000001'),
    amountStep: D('0.001'),
    minAmount: D('0.001'),
    minNotional: D('0'),
    feeTakerBps: D('0'),
    supportsIoc: true,
    supportsFok: true,
    ...overrides,
  };
}

function book(input: {
  id: number;
  venueId: string;
  symbol: string;
  at: number;
  bid: string;
  ask: string;
  amount?: string | undefined;
  bidAmount?: string;
}): MakerQueueBook {
  return {
    id: input.id,
    venueId: input.venueId,
    exchangeSymbol: input.symbol.replace('/', ''),
    symbol: input.symbol,
    availableAt: input.at,
    exchangeTimestamp: input.at,
    source: 'websocket',
    bids: [level(input.bid, input.bidAmount ?? input.amount ?? '1000')],
    asks: [level(input.ask, input.amount ?? '1000')],
  };
}

function flatBooks(input: {
  idStart: number;
  at: number;
  venues: readonly string[];
  symbols: readonly string[];
  bid?: string;
  ask?: string;
  amount?: string | undefined;
}): MakerQueueBook[] {
  const books: MakerQueueBook[] = [];
  let id = input.idStart;
  for (const venueId of input.venues) {
    for (const symbol of input.symbols) {
      books.push(
        book({
          id,
          venueId,
          symbol,
          at: input.at,
          bid: input.bid ?? '0.99',
          ask: input.ask ?? '1',
          amount: input.amount,
        }),
      );
      id += 1;
    }
  }
  return books;
}

function marketsFor(
  venues: readonly string[],
  symbols: readonly string[],
): Map<string, MarketMetadata> {
  const markets = new Map<string, MarketMetadata>();
  for (const venueId of venues) {
    for (const symbol of symbols) markets.set(`${venueId}|${symbol}`, market(venueId, symbol));
  }
  return markets;
}

function baseConfig(
  venues: readonly string[],
  symbols: readonly string[],
  quantities: Readonly<Record<string, string>>,
): Record<string, Record<string, Decimal>> {
  const result: Record<string, Record<string, Decimal>> = {};
  for (const venueId of venues) {
    result[venueId] = {};
    for (const symbol of symbols)
      result[venueId]![symbol] = D(quantities[`${venueId}|${symbol}`] ?? '0');
  }
  return result;
}

const NO_TRADES: MakerQueueTrade[] = [];

describe('cross-market shared-cash portfolio replay', () => {
  it('executes one complete two-leg fill per event after fixed latency and spends shared venue cash', () => {
    const venues = ['gateio', 'bitget'];
    const symbols = ['AAA/USDT', 'BBB/USDT'];
    const result = runCrossMarketPortfolioReplay({
      books: [
        ...flatBooks({ idStart: 1, at: 900, venues, symbols }),
        book({
          id: 10,
          venueId: 'gateio',
          symbol: 'AAA/USDT',
          at: 1_500,
          bid: '0.90',
          ask: '1.00',
        }),
        book({
          id: 11,
          venueId: 'bitget',
          symbol: 'AAA/USDT',
          at: 1_500,
          bid: '1.10',
          ask: '1.20',
        }),
        book({
          id: 12,
          venueId: 'gateio',
          symbol: 'BBB/USDT',
          at: 1_500,
          bid: '0.90',
          ask: '1.00',
        }),
        book({
          id: 13,
          venueId: 'bitget',
          symbol: 'BBB/USDT',
          at: 1_500,
          bid: '1.25',
          ask: '1.35',
        }),
        book({
          id: 14,
          venueId: 'bitget',
          symbol: 'BBB/USDT',
          at: 3_000,
          bid: '9.00',
          ask: '9.10',
        }),
      ],
      trades: NO_TRADES,
      markets: marketsFor(venues, symbols),
      venues,
      symbols,
      startAt: 1_000,
      cutoffAt: 20_000,
      endAt: 30_000,
      maxBookAgeMs: 100_000,
      latencyMs: 250,
      feesBps: { gateio: D('0'), bitget: D('0') },
      initialUsdtByVenue: { gateio: D('10'), bitget: D('1000') },
      initialBaseByVenueSymbol: baseConfig(venues, symbols, {
        'bitget|AAA/USDT': '100',
        'bitget|BBB/USDT': '100',
      }),
      clipQuoteUsd: D('10'),
      minNetBps: D('0'),
    });

    expect(result.train.fills).toHaveLength(1);
    const fill = result.train.fills[0]!;
    expect(fill.symbol).toBe('BBB/USDT');
    expect(fill.triggerAt).toBe(1_500);
    expect(fill.executionAt).toBe(1_750);
    expect(fill.buyBookAt).toBe(1_500);
    expect(fill.sellBookAt).toBe(1_500);
    expect(fill.sellQuoteUsd.gt(fill.buyQuoteUsd)).toBe(true);
    expect(fill.postCashByVenue.gateio!.eq(0)).toBe(true);
    expect(fill.postBaseByVenueSymbol.bitget!['AAA/USDT']!.eq(100)).toBe(true);
    expect(fill.postBaseByVenueSymbol.bitget!['BBB/USDT']!.lt(100)).toBe(true);
    expect(result.train.cashConservation.holds).toBe(true);
  });
  it('keeps portfolio PnL UNKNOWN when terminal liquidation leaves a residual', () => {
    const venues = ['gateio', 'bitget'];
    const symbols = ['BAD/USDT'];
    const result = runCrossMarketPortfolioReplay({
      books: flatBooks({ idStart: 1, at: 900, venues, symbols }),
      trades: NO_TRADES,
      markets: new Map([
        [
          'gateio|BAD/USDT',
          market('gateio', 'BAD/USDT', { amountStep: D('1'), minAmount: D('1') }),
        ],
        [
          'bitget|BAD/USDT',
          market('bitget', 'BAD/USDT', { amountStep: D('1'), minAmount: D('1') }),
        ],
      ]),
      venues,
      symbols,
      startAt: 1_000,
      cutoffAt: 2_000,
      endAt: 3_000,
      maxBookAgeMs: 100_000,
      latencyMs: 250,
      feesBps: { gateio: D('0'), bitget: D('0') },
      initialUsdtByVenue: { gateio: D('10'), bitget: D('0') },
      initialBaseByVenueSymbol: {
        gateio: { 'BAD/USDT': D('0') },
        bitget: { 'BAD/USDT': D('0.5') },
      },
      clipQuoteUsd: D('5'),
      minNetBps: D('0'),
    });

    expect(result.train.pnlUsd).toBeNull();
    expect(result.train.liquidation.residualBaseQty.eq('0.5')).toBe(true);
    expect(result.train.unknown.join('|')).toContain('below_liquidation_amount:bitget:BAD/USDT');
    expect(result.strict.strictPositiveReturn).toBe(false);
  });
  it('funds multi-symbol seed inventory from shared cash with exact executable entry accounting', () => {
    const venues = ['gateio', 'bitget'];
    const symbols = ['AAA/USDT', 'BBB/USDT'];
    const result = runCrossMarketPortfolioReplay({
      books: flatBooks({ idStart: 1, at: 900, venues, symbols }),
      trades: NO_TRADES,
      markets: marketsFor(venues, symbols),
      venues,
      symbols,
      startAt: 1_000,
      cutoffAt: 2_000,
      endAt: 3_000,
      maxBookAgeMs: 100_000,
      feesBps: { gateio: D('100'), bitget: D('100') },
      initialUsdtByVenue: { gateio: D('15'), bitget: D('15') },
      initialBaseByVenueSymbol: {},
      initialBaseBudgetUsd: D('5'),
      clipQuoteUsd: D('5'),
      minNetBps: D('0'),
    });
    expect(result.train.entryFills).toHaveLength(4);
    expect(result.train.initialBalances.cashByVenue.gateio!.eq('5')).toBe(true);
    expect(result.train.initialBalances.baseByVenueSymbol.gateio!['AAA/USDT']!.eq('4.95')).toBe(
      true,
    );
    expect(result.train.entryFills[0]!.grossBaseQty.eq('5')).toBe(true);
    expect(result.train.entryFills[0]!.buyFeeBaseQty.eq('0.05')).toBe(true);
    expect(result.train.entryFills[0]!.netBaseQty.eq('4.95')).toBe(true);
    expect(result.train.entryFills[0]!.feeUsd.eq('0.05')).toBe(true);
    expect(result.train.initialNavUsd!.eq('30')).toBe(true);
    expect(result.train.buyHold.initialNavUsd!.eq('30')).toBe(true);
    expect(result.train.cashConservation.holds).toBe(true);
    expect(result.train.pnlUsd!.lt(0)).toBe(true);
    expect(result.strict.strictPositiveReturn).toBe(false);

    expect(() =>
      runCrossMarketPortfolioReplay({
        books: flatBooks({ idStart: 1, at: 900, venues, symbols }),
        trades: NO_TRADES,
        markets: marketsFor(venues, symbols),
        venues,
        symbols,
        startAt: 1_000,
        cutoffAt: 2_000,
        endAt: 3_000,
        maxBookAgeMs: 100_000,
        feesBps: { gateio: D('0'), bitget: D('0') },
        initialUsdtByVenue: { gateio: D('9.99'), bitget: D('15') },
        initialBaseByVenueSymbol: {},
        initialBaseBudgetUsd: D('5'),
        clipQuoteUsd: D('5'),
        minNetBps: D('0'),
      }),
    ).toThrow('insufficient shared initial cash: gateio BBB/USDT');
  });

  it('allows a later terminal book but keeps PnL UNKNOWN for unsellable step dust', () => {
    const venues = ['gateio', 'bitget'];
    const symbols = ['AAA/USDT'];
    const result = runCrossMarketPortfolioReplay({
      books: [
        ...flatBooks({ idStart: 1, at: 900, venues, symbols }),
        book({ id: 10, venueId: 'gateio', symbol: 'AAA/USDT', at: 1_001, bid: '0.90', ask: '1' }),
        book({
          id: 11,
          venueId: 'bitget',
          symbol: 'AAA/USDT',
          at: 1_001,
          bid: '1.10',
          ask: '1.20',
        }),
        ...flatBooks({ idStart: 20, at: 2_999, venues, symbols, bid: '0.50', ask: '0.51' }),
      ],
      trades: NO_TRADES,
      markets: marketsFor(venues, symbols),
      venues,
      symbols,
      startAt: 1_000,
      cutoffAt: 2_000,
      endAt: 3_000,
      maxBookAgeMs: 100_000,
      feesBps: { gateio: D('2.97'), bitget: D('2') },
      initialUsdtByVenue: { gateio: D('100'), bitget: D('100') },
      initialBaseByVenueSymbol: baseConfig(venues, symbols, {
        'gateio|AAA/USDT': '10',
        'bitget|AAA/USDT': '10',
      }),
      clipQuoteUsd: D('5'),
      minNetBps: D('0'),
    });
    expect(result.continuous.fills).toHaveLength(1);
    expect(result.continuous.liquidation.rows[0]!.soldBaseQty.gt(0)).toBe(true);
    const gateDust = result.continuous.liquidation.rows.find((row) => row.venueId === 'gateio')!;
    expect(gateDust.residualBaseQty.toFixed()).toBe('0.000515');
    expect(gateDust.reasons).toContain('residual_liquidation_rounding');
    expect(result.continuous.liquidation.complete).toBe(false);
    expect(result.continuous.pnlUsd).toBeNull();
    expect(result.continuous.cashConservation.holds).toBe(true);
  });

  it('rejects an integral-step fill whose quote budget cannot fund the gross buy', () => {
    const venues = ['gateio', 'bitget'];
    const symbols = ['AAA/USDT'];
    const result = runCrossMarketPortfolioReplay({
      books: [
        book({ id: 1, venueId: 'gateio', symbol: 'AAA/USDT', at: 1_500, bid: '0.94', ask: '0.95' }),
        book({ id: 2, venueId: 'bitget', symbol: 'AAA/USDT', at: 1_500, bid: '1.05', ask: '1.06' }),
      ],
      trades: NO_TRADES,
      markets: new Map(
        [...marketsFor(venues, symbols)].map(([key, value]) => [
          key,
          market(value.venueId, value.unifiedSymbol, { amountStep: D('1'), minAmount: D('1') }),
        ]),
      ),
      venues,
      symbols,
      startAt: 1_000,
      cutoffAt: 2_000,
      endAt: 3_000,
      maxBookAgeMs: 100_000,
      feesBps: { gateio: D('2.97'), bitget: D('2') },
      initialUsdtByVenue: { gateio: D('100'), bitget: D('100') },
      initialBaseByVenueSymbol: baseConfig(venues, symbols, {
        'gateio|AAA/USDT': '1000',
        'bitget|AAA/USDT': '1000',
      }),
      clipQuoteUsd: D('1'),
      minNetBps: D('0'),
    });

    expect(result.continuous.fills).toHaveLength(0);
    expect(result.continuous.completeTwoLegFillCount).toBe(0);
    expect(result.continuous.directionKeys).toEqual([]);
    expect(result.strict.strictPositiveReturn).toBe(false);
    expect(result.continuous.cashConservation.holds).toBe(true);
  });

  it('keeps a hand-calculated nonzero-fee fill profitable when all inventory can liquidate', () => {
    const venues = ['gateio', 'bitget'];
    const symbols = ['AAA/USDT'];
    const result = runCrossMarketPortfolioReplay({
      books: [
        ...flatBooks({ idStart: 1, at: 900, venues, symbols }),
        book({ id: 10, venueId: 'gateio', symbol: 'AAA/USDT', at: 1_500, bid: '0.99', ask: '1' }),
        book({ id: 11, venueId: 'bitget', symbol: 'AAA/USDT', at: 1_500, bid: '2', ask: '2.10' }),
        ...flatBooks({
          idStart: 20,
          at: 2_999,
          venues,
          symbols,
          bid: '2',
          ask: '2.10',
          amount: '2000',
        }),
      ],
      trades: NO_TRADES,
      markets: marketsFor(venues, symbols),
      venues,
      symbols,
      startAt: 1_000,
      cutoffAt: 2_000,
      endAt: 3_000,
      maxBookAgeMs: 100_000,
      feesBps: { gateio: D('100'), bitget: D('100') },
      initialUsdtByVenue: { gateio: D('100'), bitget: D('100') },
      initialBaseByVenueSymbol: baseConfig(venues, symbols, {
        'bitget|AAA/USDT': '5',
      }),
      clipQuoteUsd: D('5'),
      minNetBps: D('0'),
    });

    const fill = result.continuous.fills[0]!;
    expect(fill.grossBuyQuantity.toFixed()).toBe('5');
    expect(fill.buyFeeBaseQuantity.toFixed()).toBe('0.05');
    expect(fill.soldQuantity.toFixed()).toBe('4.95');
    expect(fill.cashFlowUsd.toFixed()).toBe('4.801');
    expect(
      result.continuous.liquidation.complete,
      JSON.stringify({
        rows: result.continuous.liquidation.rows.map((row) => ({
          venueId: row.venueId,
          before: row.beforeBaseQty.toFixed(),
          sold: row.soldBaseQty.toFixed(),
          residual: row.residualBaseQty.toFixed(),
          reasons: row.reasons,
        })),
        unknown: result.continuous.unknown,
        buyHold: result.continuous.buyHold.unknown,
      }),
    ).toBe(true);
    expect(result.continuous.liquidation.residualBaseQty.isZero()).toBe(true);
    expect(result.continuous.pnlUsd).not.toBeNull();
    expect(result.continuous.pnlUsd!.gt(0)).toBe(true);
    expect(result.continuous.cashConservation.holds).toBe(true);
    expect(result.strict.checks.continuousPnlPositive).toBe(true);
    expect(result.strict.checks.feeCurrencyVerified).toBe(false);
    expect(result.strict.strictPositiveReturn).toBe(false);
    expect(serializeCrossMarketPortfolioResult(result).continuous).toBeDefined();
    expect(buildCrossMarketPortfolioCsv(result)).toContain('continuous,terminal_liquidation');
  });

  it('does not reuse seed liquidity for a later pair at the same displayed price', () => {
    const venues = ['gateio', 'bitget'];
    const symbols = ['AAA/USDT'];
    const result = runCrossMarketPortfolioReplay({
      books: [
        book({
          id: 1,
          venueId: 'gateio',
          symbol: 'AAA/USDT',
          at: 900,
          bid: '0.99',
          ask: '1',
          amount: '5',
        }),
        book({
          id: 2,
          venueId: 'bitget',
          symbol: 'AAA/USDT',
          at: 900,
          bid: '1.50',
          ask: '1.60',
          amount: '5',
        }),
        book({
          id: 3,
          venueId: 'gateio',
          symbol: 'AAA/USDT',
          at: 1_500,
          bid: '0.99',
          ask: '1',
          amount: '5',
        }),
        book({
          id: 4,
          venueId: 'bitget',
          symbol: 'AAA/USDT',
          at: 1_500,
          bid: '1.50',
          ask: '1.60',
          amount: '5',
        }),
      ],
      trades: NO_TRADES,
      markets: new Map(
        [...marketsFor(venues, symbols)].map(([key, value]) => [
          key,
          market(value.venueId, value.unifiedSymbol, { amountStep: D('1'), minAmount: D('1') }),
        ]),
      ),
      venues,
      symbols,
      startAt: 1_000,
      cutoffAt: 2_000,
      endAt: 3_000,
      maxBookAgeMs: 100_000,
      latencyMs: 250,
      feesBps: { gateio: D('0'), bitget: D('0') },
      initialUsdtByVenue: { gateio: D('10'), bitget: D('10') },
      initialBaseByVenueSymbol: {},
      initialBaseBudgetUsd: D('5'),
      clipQuoteUsd: D('5'),
      minNetBps: D('0'),
    });

    expect(result.continuous.entryFills).toHaveLength(2);
    expect(result.continuous.fills).toHaveLength(0);
    expect(result.continuous.completeTwoLegFillCount).toBe(0);
  });

  it('does not liquidate residual inventory against a bid consumed by the strategy', () => {
    const venues = ['gateio', 'bitget'];
    const symbols = ['AAA/USDT'];
    const books = [
      ...flatBooks({ idStart: 1, at: 900, venues, symbols }),
      book({
        id: 3,
        venueId: 'gateio',
        symbol: 'AAA/USDT',
        at: 1_500,
        bid: '0.99',
        ask: '1',
      }),
      book({
        id: 4,
        venueId: 'bitget',
        symbol: 'AAA/USDT',
        at: 1_500,
        bid: '1.10',
        ask: '1.20',
        bidAmount: '1',
      }),
    ];
    const result = runCrossMarketPortfolioReplay({
      books,
      trades: NO_TRADES,
      markets: marketsFor(venues, symbols),
      venues,
      symbols,
      startAt: 1_000,
      cutoffAt: 2_000,
      endAt: 3_000,
      maxBookAgeMs: 100_000,
      latencyMs: 250,
      feesBps: { gateio: D('2.97'), bitget: D('2') },
      initialUsdtByVenue: { gateio: D('10'), bitget: D('10') },
      initialBaseByVenueSymbol: baseConfig(venues, symbols, {
        'gateio|AAA/USDT': '2',
        'bitget|AAA/USDT': '2',
      }),
      clipQuoteUsd: D('1'),
      minNetBps: D('0'),
    });

    expect(result.continuous.fills).toHaveLength(1);
    expect(result.continuous.fills[0]!.sellVenueId).toBe('bitget');
    expect(result.continuous.liquidation.complete).toBe(false);
    expect(result.continuous.liquidation.residualBaseQty.toFixed()).toBe('1.001703');
    expect(result.continuous.pnlUsd).toBeNull();
    const bitget = result.continuous.liquidation.rows.find(
      (row) => row.venueId === 'bitget' && row.symbol === 'AAA/USDT',
    );
    expect(bitget?.soldBaseQty.toFixed()).toBe('0');
    expect(bitget?.residualBaseQty.toFixed()).toBe('1.001');
    expect(bitget?.reasons).toContain('insufficient_end_depth');
  });

  it('shares consumed ask and bid levels across all pair directions', () => {
    const venues = ['a', 'b', 'c'];
    const symbol = 'AAA/USDT';
    const result = runCrossMarketPortfolioReplay({
      books: [
        book({ id: 1, venueId: 'a', symbol, at: 900, bid: '0.99', ask: '1', amount: '1' }),
        book({ id: 2, venueId: 'b', symbol, at: 900, bid: '1.20', ask: '1.30' }),
        book({ id: 3, venueId: 'c', symbol, at: 900, bid: '1.50', ask: '1.60' }),
        book({ id: 4, venueId: 'a', symbol, at: 1_500, bid: '0.99', ask: '1', amount: '1' }),
        book({ id: 5, venueId: 'b', symbol, at: 1_500, bid: '1.20', ask: '1.30' }),
        book({ id: 6, venueId: 'c', symbol, at: 1_500, bid: '1.50', ask: '1.60' }),
        book({ id: 7, venueId: 'a', symbol, at: 3_000, bid: '0.99', ask: '1', amount: '1' }),
        book({ id: 8, venueId: 'b', symbol, at: 3_000, bid: '1.20', ask: '1.30' }),
        book({ id: 9, venueId: 'c', symbol, at: 3_000, bid: '1.50', ask: '1.60' }),
      ],
      trades: NO_TRADES,
      markets: marketsFor(venues, [symbol]),
      venues,
      symbols: [symbol],
      startAt: 1_000,
      cutoffAt: 2_000,
      endAt: 4_000,
      maxBookAgeMs: 100_000,
      latencyMs: 250,
      feesBps: { a: D('0'), b: D('0'), c: D('0') },
      initialUsdtByVenue: { a: D('100'), b: D('100'), c: D('100') },
      initialBaseByVenueSymbol: {
        a: { [symbol]: D('0') },
        b: { [symbol]: D('10') },
        c: { [symbol]: D('10') },
      },
      clipQuoteUsd: D('1'),
      minNetBps: D('0'),
    });

    expect(result.continuous.fills).toHaveLength(1);
    expect(result.continuous.completeTwoLegFillCount).toBe(1);
    expect(result.continuous.fills[0]!.buyVenueId).toBe('a');
  });

  it('marks cash-truncated fills partial and excludes them from complete counts', () => {
    const venues = ['gateio', 'bitget'];
    const symbols = ['AAA/USDT'];
    const result = runCrossMarketPortfolioReplay({
      books: [
        ...flatBooks({ idStart: 1, at: 900, venues, symbols }),
        book({
          id: 10,
          venueId: 'gateio',
          symbol: 'AAA/USDT',
          at: 1_500,
          bid: '0.99',
          ask: '1',
          amount: '1000',
        }),
        book({
          id: 11,
          venueId: 'bitget',
          symbol: 'AAA/USDT',
          at: 1_500,
          bid: '1.20',
          ask: '1.30',
          amount: '1000',
        }),
      ],
      trades: NO_TRADES,
      markets: marketsFor(venues, symbols),
      venues,
      symbols,
      startAt: 1_000,
      cutoffAt: 2_000,
      endAt: 3_000,
      maxBookAgeMs: 100_000,
      latencyMs: 250,
      feesBps: { gateio: D('0'), bitget: D('0') },
      initialUsdtByVenue: { gateio: D('0.01'), bitget: D('100') },
      initialBaseByVenueSymbol: baseConfig(venues, symbols, {
        'bitget|AAA/USDT': '10',
      }),
      clipQuoteUsd: D('5'),
      minNetBps: D('0'),
    });

    expect(result.continuous.fills).toHaveLength(1);
    const fill = result.continuous.fills[0]!;
    expect(fill.partial).toBe(true);
    expect(fill.partialReasons).toContain('buy_cash');
    expect(result.continuous.completeTwoLegFillCount).toBe(0);
    expect(result.continuous.directionKeys).toEqual([]);
    expect(fill.buyQuoteUsd.lt(D('5'))).toBe(true);
    expect(result.continuous.minimumBalances.cashByVenue.gateio!.gte(0)).toBe(true);
    expect(result.continuous.minimumBalances.baseByVenueSymbol.bitget![symbols[0]!]!.gte(0)).toBe(
      true,
    );
  });

  it('deducts buy fee from base inventory, sell fee from quote cash, and caps sells at inventory', () => {
    const venues = ['gateio', 'bitget'];
    const symbol = 'AAA/USDT';
    const result = runCrossMarketPortfolioReplay({
      books: [
        ...flatBooks({ idStart: 1, at: 900, venues, symbols: [symbol] }),
        book({
          id: 10,
          venueId: 'gateio',
          symbol,
          at: 1_500,
          bid: '0.99',
          ask: '1',
          amount: '1000',
        }),
        book({
          id: 11,
          venueId: 'bitget',
          symbol,
          at: 1_500,
          bid: '1.20',
          ask: '1.30',
          amount: '1000',
        }),
        ...flatBooks({
          idStart: 20,
          at: 3_000,
          venues,
          symbols: [symbol],
          bid: '0.90',
          ask: '0.91',
        }),
      ],
      trades: NO_TRADES,
      markets: marketsFor(venues, [symbol]),
      venues,
      symbols: [symbol],
      startAt: 1_000,
      cutoffAt: 2_000,
      endAt: 3_000,
      maxBookAgeMs: 100_000,
      latencyMs: 250,
      feesBps: { gateio: D('100'), bitget: D('50') },
      initialUsdtByVenue: { gateio: D('100'), bitget: D('0') },
      initialBaseByVenueSymbol: baseConfig(venues, [symbol], {
        'bitget|AAA/USDT': '2',
      }),
      clipQuoteUsd: D('10'),
      minNetBps: D('0'),
    });

    expect(result.train.fills).toHaveLength(1);
    const fill = result.train.fills[0]!;
    expect(fill.soldQuantity.eq(2)).toBe(true);
    expect(fill.grossBuyQuantity.gt(fill.soldQuantity)).toBe(true);
    expect(fill.netBuyQuantity.gte(fill.soldQuantity)).toBe(true);
    expect(fill.buyQuoteUsd.eq(fill.grossBuyQuantity)).toBe(true);
    expect(fill.buyFeeUsd.eq(fill.buyQuoteUsd.mul(D('0.01')))).toBe(true);
    expect(
      fill.cashFlowUsd.eq(fill.sellQuoteUsd.minus(fill.sellFeeUsd).minus(fill.buyQuoteUsd)),
    ).toBe(true);
    expect(fill.actualNetBps.eq(fill.cashFlowUsd.div(fill.buyQuoteUsd).mul(D('10000')))).toBe(true);
    expect(fill.partialReasons).toContain('sell_inventory');
    expect(fill.postCashByVenue.gateio!.eq(D('100').minus(fill.buyQuoteUsd))).toBe(true);
    expect(fill.postBaseByVenueSymbol.gateio![symbol]!.eq(fill.netBuyQuantity)).toBe(true);
    expect(fill.postBaseByVenueSymbol.bitget![symbol]!.eq(0)).toBe(true);
    expect(result.train.fees.byVenue.gateio!.tradeBuyFeeUsd.eq(fill.buyFeeUsd)).toBe(true);
    expect(
      result.train.fees.buyFeeBaseQuantityByVenueSymbol.gateio![symbol]!.eq(
        fill.buyFeeBaseQuantity,
      ),
    ).toBe(true);
    expect(result.train.cashConservation.holds).toBe(true);
    expect(result.feeModel).toMatchObject({
      feeCurrencyPolicy: 'received_asset',
      verified: true,
    });
  });
});
