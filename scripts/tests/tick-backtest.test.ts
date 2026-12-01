import { describe, expect, it } from 'vitest';
import { Decimal } from '@arb/core';
import {
  latestBookAtOrBefore,
  runTickBacktest,
  selectExecutionBooksAt,
  strictJoinBooks,
  walkBuyAsks,
  walkSellBids,
  type BookLevel,
  type TickBook,
} from '../lib/tick-backtest.js';

const zeroFees = { gateio: new Decimal(0), bitget: new Decimal(0) };

function levels(entries: ReadonlyArray<readonly [price: string, amount: string]>): BookLevel[] {
  return entries.map(([price, amount]) => ({
    price: new Decimal(price),
    amount: new Decimal(amount),
  }));
}

function book(
  id: number,
  venueId: string,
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

describe('tick backtest depth walking', () => {
  it('walks multiple ask and bid levels without binary floating point', () => {
    const buy = walkBuyAsks(
      levels([
        ['100', '1'],
        ['101', '2'],
      ]),
      new Decimal(250),
    );
    expect(buy.filled).toBe(true);
    expect(buy.quoteSpent.toFixed()).toBe('250');
    expect(buy.baseAmount.toFixed(6)).toBe('2.485149');
    expect(buy.levelsConsumed).toBe(2);

    const sell = walkSellBids(
      levels([
        ['110', '1'],
        ['109', '2'],
      ]),
      buy.baseAmount,
    );
    expect(sell.filled).toBe(true);
    expect(sell.baseAmount.toFixed()).toBe(buy.baseAmount.toFixed());
    expect(sell.quoteReceived.toFixed(4)).toBe('271.8812');
    expect(sell.levelsConsumed).toBe(2);
  });

  it('reports insufficient depth instead of pretending a partial fill is complete', () => {
    const buy = walkBuyAsks(levels([['100', '1']]), new Decimal(101));
    expect(buy.filled).toBe(false);
    expect(buy.quoteSpent.toFixed()).toBe('100');

    const sell = walkSellBids(levels([['110', '1']]), new Decimal('1.5'));
    expect(sell.filled).toBe(false);
    expect(sell.baseAmount.toFixed()).toBe('1');
  });
});

describe('strict tick joins', () => {
  it('rejects a cross-venue gap wider than max-gap-ms', () => {
    const gate = book(1, 'gateio', 1_000, [['100', '10']], [['99', '10']]);
    const bitget = book(2, 'bitget', 1_251, [['101', '10']], [['100', '10']]);

    expect(strictJoinBooks([gate], [bitget], 250)).toEqual([]);
    const result = runTickBacktest([gate, bitget], {
      maxGapMs: 250,
      executionLatencyMs: 0,
      notionalSizes: [new Decimal(5)],
      minNetBps: new Decimal(0),
      fees: zeroFees,
    });
    expect(result.samplesEvaluated).toBe(0);
    expect(result.count).toBe(0);
    expect(result.maxGapObserved).toBe(0);
  });

  it('accepts a gap exactly at max-gap-ms', () => {
    const gate = book(1, 'gateio', 1_000, [['100', '10']], [['99', '10']]);
    const bitget = book(2, 'bitget', 1_250, [['101', '10']], [['100', '10']]);
    expect(strictJoinBooks([gate], [bitget], 250)).toHaveLength(1);
  });

  it('emits one join per observation event instead of a cartesian join', () => {
    const gate = [
      book(1, 'gateio', 1_000, [['100', '10']], [['99', '10']]),
      book(2, 'gateio', 1_100, [['102', '10']], [['101', '10']]),
    ];
    const bitget = [
      book(3, 'bitget', 1_000, [['104', '10']], [['110', '10']]),
      book(4, 'bitget', 1_100, [['106', '10']], [['112', '10']]),
    ];

    const joins = strictJoinBooks(gate, bitget, 250);
    expect(joins.map((join) => [join.left.id, join.right.id])).toEqual([
      [1, 3],
      [2, 4],
    ]);

    const result = runTickBacktest([...gate, ...bitget], {
      maxGapMs: 250,
      executionLatencyMs: 0,
      notionalSizes: [new Decimal(5)],
      minNetBps: new Decimal(0),
      fees: zeroFees,
    });
    expect(result.samplesEvaluated).toBe(4);
    expect(result.count).toBe(2);
  });
});

describe('execution latency', () => {
  it('uses the nearest captured book at or before decision time + latency and never future data', () => {
    const gate = [
      book(1, 'gateio', 1_000, [['100', '10']], [['99', '10']]),
      book(2, 'gateio', 1_100, [['101', '10']], [['100', '10']]),
      book(3, 'gateio', 1_300, [['50', '100']], [['49', '100']]),
    ];
    const bitget = [
      book(4, 'bitget', 1_000, [['104', '10']], [['110', '10']]),
      book(5, 'bitget', 1_100, [['105', '10']], [['111', '10']]),
    ];

    expect(latestBookAtOrBefore(gate, 1_200)?.id).toBe(2);
    const result = runTickBacktest([...gate, ...bitget], {
      maxGapMs: 100,
      executionLatencyMs: 100,
      notionalSizes: [new Decimal(5)],
      minNetBps: new Decimal(0),
      fees: zeroFees,
    });

    expect(result.count).toBe(2);
    for (const trade of result.trades) {
      expect(trade.grossBps.lt(1_000)).toBe(true);
      expect(trade.buyBookAgeMs).toBeLessThanOrEqual(100);
      expect(trade.sellBookAgeMs).toBeLessThanOrEqual(100);
    }
  });

  it('skips when no captured book exists at or before the execution time', () => {
    const futureOnly = [book(1, 'gateio', 2_000, [['100', '1']], [['99', '1']])];
    expect(latestBookAtOrBefore(futureOnly, 1_999)).toBeUndefined();
  });

  it('selects only books known at the execution time and never future data', () => {
    const gate = [
      book(1, 'gateio', 1_000, [['100', '10']], [['99', '10']]),
      book(2, 'gateio', 2_000, [['50', '10']], [['49', '10']]),
    ];
    const bitget = [book(3, 'bitget', 1_000, [['104', '10']], [['110', '10']])];

    const selected = selectExecutionBooksAt({
      buyBooks: gate,
      sellBooks: bitget,
      executionTime: 1_000,
      maxGapMs: 250,
    });
    expect(selected.ok).toBe(true);
    if (selected.ok) {
      expect(selected.selection.buyBook.id).toBe(1);
      expect(selected.selection.sellBook.id).toBe(3);
      expect(selected.selection.buyBookAgeMs).toBe(0);
      expect(selected.selection.sellBookAgeMs).toBe(0);
    }
  });

  it('rejects execution books that are older than max-gap-ms at execution time', () => {
    const gate = [book(1, 'gateio', 1_000, [['100', '10']], [['99', '10']])];
    const bitget = [book(2, 'bitget', 1_000, [['104', '10']], [['110', '10']])];
    const result = runTickBacktest([...gate, ...bitget], {
      maxGapMs: 250,
      executionLatencyMs: 500,
      notionalSizes: [new Decimal(5)],
      minNetBps: new Decimal(0),
      fees: zeroFees,
    });

    expect(result.samplesEvaluated).toBe(2);
    expect(result.count).toBe(0);
    expect(result.rejectionReasons.stale_execution_book).toBe(2);
  });

  it('evaluates both directions once from the same decision event', () => {
    const gate = [book(1, 'gateio', 1_000, [['100', '10']], [['105', '10']])];
    const bitget = [book(2, 'bitget', 1_000, [['104', '10']], [['110', '10']])];
    const result = runTickBacktest([...gate, ...bitget], {
      maxGapMs: 250,
      executionLatencyMs: 0,
      notionalSizes: [new Decimal(5)],
      minNetBps: new Decimal(0),
      fees: zeroFees,
    });

    expect(result.samplesEvaluated).toBe(2);
    expect(result.trades.map((trade) => trade.direction).sort()).toEqual([
      'bitget->gateio',
      'gateio->bitget',
    ]);
  });
});
