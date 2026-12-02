import { describe, expect, it } from 'vitest';
import { Decimal } from '@arb/core';
import {
  DGAI_CONSTRAINTS,
  DGAI_FEES_BPS,
  buildInitialDgaiInventory,
  computeDgaiTrainingCutoff,
  selectDgaiTrainingParameters,
  simulateDgaiInventoryRun,
  simulateDgaiLiquidationSale,
  type DgaiSelectionCandidate,
  type DgaiTrainingWindow,
} from '../lib/dgai-training.js';
import type { BookLevel, TickBook } from '../lib/tick-backtest.js';

const D = (value: string | number): Decimal => new Decimal(value);

function levels(entries: ReadonlyArray<readonly [string, string]>): BookLevel[] {
  return entries.map(([price, amount]) => ({ price: D(price), amount: D(amount) }));
}

function book(input: {
  id: number;
  venueId: 'gateio' | 'bitget';
  fetchedAt: number;
  bids: ReadonlyArray<readonly [string, string]>;
  asks: ReadonlyArray<readonly [string, string]>;
}): TickBook {
  return {
    id: input.id,
    venueId: input.venueId,
    unifiedSymbol: 'DGAI/USDT',
    fetchedAt: input.fetchedAt,
    bids: levels(input.bids),
    asks: levels(input.asks),
  };
}

function windowOf(books: TickBook[], cutoffAt = 2_000): DgaiTrainingWindow {
  return {
    dbPath: ':memory:',
    captureStartAt: 0,
    cutoffAt,
    windowMs: cutoffAt,
    books: [...books].sort((left, right) => left.fetchedAt - right.fetchedAt || left.id - right.id),
    rowsRead: books.length,
    venueBookCounts: {
      gateio: books.filter((entry) => entry.venueId === 'gateio').length,
      bitget: books.filter((entry) => entry.venueId === 'bitget').length,
    },
    firstAt: Math.min(...books.map((entry) => entry.fetchedAt)),
    lastAt: Math.max(...books.map((entry) => entry.fetchedAt)),
  };
}

function completeTradeBooks(): TickBook[] {
  return [
    book({
      id: 1,
      venueId: 'gateio',
      fetchedAt: 0,
      bids: [['0.99', '100']],
      asks: [['1.00', '100']],
    }),
    book({
      id: 2,
      venueId: 'bitget',
      fetchedAt: 0,
      bids: [['1.00', '100']],
      asks: [['1.0200', '100']],
    }),
    book({
      id: 4,
      venueId: 'gateio',
      fetchedAt: 1_000,
      bids: [['0.99', '100']],
      asks: [['1.00', '100']],
    }),
    book({
      id: 5,
      venueId: 'gateio',
      fetchedAt: 1_250,
      bids: [['0.95', '100']],
      asks: [['0.96', '10']],
    }),
    book({
      id: 6,
      venueId: 'bitget',
      fetchedAt: 1_250,
      bids: [['1.04', '10']],
      asks: [['1.05', '100']],
    }),
    book({
      id: 7,
      venueId: 'gateio',
      fetchedAt: 1_900,
      bids: [['0.99', '100']],
      asks: [['1.00', '100']],
    }),
    book({
      id: 8,
      venueId: 'bitget',
      fetchedAt: 1_900,
      bids: [['0.99', '100']],
      asks: [['1.00', '100']],
    }),
  ];
}

describe('DGAI fixed training window', () => {
  it('computes exactly capture start plus 35 minutes', () => {
    expect(computeDgaiTrainingCutoff(1_796_187_360_093)).toBe(1_796_189_460_093);
    expect(new Date(computeDgaiTrainingCutoff(1_796_187_360_093)).toISOString()).toBe(
      '2026-12-02T05:31:00.093Z',
    );
  });

  it('builds 5+5 USDT inventory with venue amount steps', () => {
    const books = completeTradeBooks();
    const built = buildInitialDgaiInventory({
      venueId: 'gateio',
      book: books[0]!,
      initialUsdt: D(5),
      initialBaseUsd: D(5),
      feeBps: DGAI_FEES_BPS.gateio,
      constraint: DGAI_CONSTRAINTS.gateio,
    });
    expect(built.ok).toBe(true);
    if (built.ok === false) return;
    expect(built.value.record.baseQty.toFixed()).toBe('4.9');
    expect(built.value.record.buildQuoteSpentUsd.toFixed()).toBe('4.9');
    expect(built.value.record.usdtAfterBuildUsd.gte(5)).toBe(true);
  });
});

describe('DGAI executable inventory replay', () => {
  it('walks a profitable two-leg trade and conserves cash through terminal liquidation', () => {
    const result = simulateDgaiInventoryRun(windowOf(completeTradeBooks()), {
      clipUsd: D(5),
      minNetBps: D(0),
      inventoryPolicy: 'none',
    });
    expect(result.trades).toHaveLength(1);
    expect(result.trades[0]!.buyVenueId).toBe('gateio');
    expect(result.trades[0]!.sellVenueId).toBe('bitget');
    expect(result.trades[0]!.baseAmount.toFixed()).toBe('4.9');
    expect(result.metrics.completeLiquidation).toBe(true);
    expect(result.metrics.strategyPnlUsd).not.toBeNull();
    expect(result.metrics.strategyPnlUsd!.gt(0)).toBe(true);
    expect(result.cashConservation.balanced).toBe(true);
    expect(result.cashConservation.preLiquidationCashIdentityResidualUsd.abs().lt(D('1e-18'))).toBe(
      true,
    );
    expect(result.cashConservation.finalCashIdentityResidualUsd.abs().lt(D('1e-18'))).toBe(true);
    expect(result.cashConservation.pnlIdentityResidualUsd.abs().lt(D('1e-18'))).toBe(true);
    expect(result.liquidation.residualBaseQty.toFixed()).toBe('0');
  });

  it('rejects a trade that would leave 0.2 DGAI dust below Gate minimum notional', () => {
    const books = [
      book({
        id: 1,
        venueId: 'gateio',
        fetchedAt: 0,
        bids: [['1.00', '100']],
        asks: [['1.0635', '100']],
      }),
      book({
        id: 2,
        venueId: 'bitget',
        fetchedAt: 0,
        bids: [['0.99', '100']],
        asks: [['1.0200', '100']],
      }),
      book({
        id: 4,
        venueId: 'gateio',
        fetchedAt: 1_000,
        bids: [['1.05', '100']],
        asks: [['1.06', '100']],
      }),
      book({
        id: 5,
        venueId: 'gateio',
        fetchedAt: 1_250,
        bids: [['1.05', '100']],
        asks: [['1.06', '100']],
      }),
      book({
        id: 6,
        venueId: 'bitget',
        fetchedAt: 1_250,
        bids: [['0.99', '100']],
        asks: [['1.00', '4.5']],
      }),
      book({
        id: 7,
        venueId: 'gateio',
        fetchedAt: 1_900,
        bids: [['0.99', '100']],
        asks: [['1.00', '100']],
      }),
      book({
        id: 8,
        venueId: 'bitget',
        fetchedAt: 1_900,
        bids: [['0.99', '100']],
        asks: [['1.00', '100']],
      }),
    ];
    const baseline = simulateDgaiInventoryRun(windowOf(books), {
      clipUsd: D('4.5'),
      minNetBps: D(0),
      inventoryPolicy: 'none',
    });
    expect(baseline.trades).toHaveLength(1);
    expect(baseline.metrics.completeLiquidation).toBe(false);
    expect(baseline.liquidation.venues.gateio!.residualBaseQty.toFixed()).toBe('0.2');
    expect(baseline.unknown).toContain('below_liquidation_notional:gateio');
    expect(baseline.metrics.strategyPnlUsd).toBeNull();

    const guarded = simulateDgaiInventoryRun(windowOf(books), {
      clipUsd: D('4.5'),
      minNetBps: D(0),
      inventoryPolicy: 'liquidatable_residual_guard',
    });
    expect(guarded.trades).toHaveLength(0);
    expect(guarded.rejections.unsafe_residual_inventory).toBeGreaterThan(0);
    expect(guarded.metrics.completeLiquidation).toBe(true);
    expect(guarded.liquidation.residualBaseQty.toFixed()).toBe('0');
  });

  it('counts an identical execution book pair only once', () => {
    const books = [
      book({
        id: 1,
        venueId: 'gateio',
        fetchedAt: 0,
        bids: [['0.99', '100']],
        asks: [['1.00', '100']],
      }),
      book({
        id: 2,
        venueId: 'bitget',
        fetchedAt: 0,
        bids: [['1.00', '100']],
        asks: [['1.0204', '100']],
      }),
      book({
        id: 4,
        venueId: 'gateio',
        fetchedAt: 1_000,
        bids: [['0.99', '100']],
        asks: [['1.00', '100']],
      }),
      book({
        id: 5,
        venueId: 'gateio',
        fetchedAt: 1_100,
        bids: [['0.99', '100']],
        asks: [['1.00', '100']],
      }),
      book({
        id: 6,
        venueId: 'gateio',
        fetchedAt: 1_250,
        bids: [['0.95', '100']],
        asks: [['0.96', '10']],
      }),
      book({
        id: 7,
        venueId: 'bitget',
        fetchedAt: 1_250,
        bids: [['1.04', '10']],
        asks: [['1.05', '100']],
      }),
      book({
        id: 8,
        venueId: 'gateio',
        fetchedAt: 1_350,
        bids: [['0.95', '100']],
        asks: [['0.96', '10']],
      }),
      book({
        id: 9,
        venueId: 'bitget',
        fetchedAt: 1_350,
        bids: [['1.04', '10']],
        asks: [['1.05', '100']],
      }),
      book({
        id: 10,
        venueId: 'gateio',
        fetchedAt: 1_900,
        bids: [['0.99', '100']],
        asks: [['1.00', '100']],
      }),
      book({
        id: 11,
        venueId: 'bitget',
        fetchedAt: 1_900,
        bids: [['0.99', '100']],
        asks: [['1.00', '100']],
      }),
    ];
    const result = simulateDgaiInventoryRun(windowOf(books), {
      clipUsd: D(5),
      minNetBps: D(0),
      inventoryPolicy: 'none',
      initialBaseUsd: D(12),
      initialUsdt: D(10),
    });
    expect(result.trades).toHaveLength(1);
    expect(result.eventAudit.duplicateExecutionKeysRejected).toBeGreaterThan(0);
    expect(result.eventAudit.uniqueAcceptedKeys).toBe(1);
    expect(result.cashConservation.balanced).toBe(true);
  });
});

describe('DGAI terminal liquidation', () => {
  it('walks each bid level and never improves the bid', () => {
    const sale = simulateDgaiLiquidationSale({
      quantity: D(8),
      book: book({
        id: 1,
        venueId: 'gateio',
        fetchedAt: 1_000,
        bids: [
          ['1.00', '5'],
          ['0.99', '3'],
        ],
        asks: [['1.01', '100']],
      }),
      constraint: DGAI_CONSTRAINTS.gateio,
      feeBps: new Decimal(0),
      label: 'gateio',
    });
    expect(sale.complete).toBe(true);
    expect(sale.soldBaseQty.toFixed()).toBe('8');
    expect(sale.grossProceedsUsd.toFixed()).toBe('7.97');
    expect(sale.residualBaseQty.toFixed()).toBe('0');
  });
});

const selectionBase: DgaiSelectionCandidate = {
  id: 'candidate',
  clipUsd: D(5),
  minNetBps: D(0),
  inventoryPolicy: 'none',
  durationMs: 35 * 60 * 1_000,
  tradeCount: 1,
  directionCount: 2,
  completeLiquidation: true,
  strategyPnlUsd: D('0.01'),
  buyHoldLiquidationPnlUsd: D('-0.01'),
  cashBalanced: true,
  unknown: [],
};

describe('DGAI training selection', () => {
  it('never selects a complete positive candidate below 50 trades', () => {
    const selection = selectDgaiTrainingParameters(
      [{ ...selectionBase, id: 'eight-trades', tradeCount: 8 }],
      { minTrainingTrades: 50, minDirections: 2, minDurationMs: 30 * 60 * 1_000 },
    );
    expect(selection.status).toBe('REJECTED_INSUFFICIENT_TRAINING_TRADES');
    expect(selection.selected).toBeNull();
    expect(selection.bestObserved?.id).toBe('eight-trades');
  });

  it('selects only a candidate that meets the fixed 50-trade gate', () => {
    const selection = selectDgaiTrainingParameters(
      [{ ...selectionBase, id: 'fifty-trades', tradeCount: 50 }],
      { minTrainingTrades: 50, minDirections: 2, minDurationMs: 30 * 60 * 1_000 },
    );
    expect(selection.status).toBe('SELECTED_FOR_FORWARD_TEST');
    expect(selection.selected?.id).toBe('fifty-trades');
  });
});
