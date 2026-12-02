import { describe, expect, it } from 'vitest';
import { Decimal } from '@arb/core';
import {
  BARD_TRAINING_WINDOW,
  BARD_VENUE_SPECS,
  adjustSellQuantityForDust,
  assessBardTrainingCandidate,
  assertWithinTrainingWindow,
  liquidateTerminalBase,
  minimumSellableBaseAtPrice,
  planInventoryAwareTrade,
  simulateBardTraining,
  type BardBook,
  type BardSimulationResult,
} from '../lib/bard-training.js';

const D = (value: string | number): Decimal => new Decimal(value);

function levels(entries: ReadonlyArray<readonly [price: string, amount: string]>) {
  return entries.map(([price, amount]) => ({ price: D(price), amount: D(amount) }));
}

function book(input: {
  id: number;
  venueId: 'gateio' | 'bitget';
  at: number;
  bid: string;
  ask: string;
  bidAmount?: string;
  askAmount?: string;
}): BardBook {
  return {
    id: input.id,
    venueId: input.venueId,
    unifiedSymbol: 'BARD/USDT',
    fetchedAt: input.at,
    bids: levels([[input.bid, input.bidAmount ?? '1000']]),
    asks: levels([[input.ask, input.askAmount ?? '1000']]),
  };
}

describe('BARD training window', () => {
  it('binds the exact Singapore 13:23:45 to 13:50:45 interval as UTC epochs', () => {
    expect(new Date(BARD_TRAINING_WINDOW.startAt).toISOString()).toBe('2026-12-02T05:23:45.000Z');
    expect(new Date(BARD_TRAINING_WINDOW.endAt).toISOString()).toBe('2026-12-02T05:50:45.000Z');
    expect(() => assertWithinTrainingWindow(BARD_TRAINING_WINDOW.endAt)).not.toThrow();
    expect(() => assertWithinTrainingWindow(BARD_TRAINING_WINDOW.endAt + 1)).toThrow(
      'outside immutable',
    );
  });
});

describe('minimum sell and residual coordination', () => {
  it('computes the executable minimum for Gate and Bitget without floating point', () => {
    expect(
      minimumSellableBaseAtPrice({
        price: D('0.08'),
        amountStep: D('1'),
        minAmount: D('1'),
        minNotional: D('3'),
      }).toFixed(),
    ).toBe('38');
    expect(
      minimumSellableBaseAtPrice({
        price: D('0.08'),
        amountStep: D('0.01'),
        minAmount: D('0.01'),
        minNotional: D('1'),
      }).toFixed(),
    ).toBe('12.5');
  });

  it('rejects a sale that would strand an untouchable dust balance', () => {
    expect(
      adjustSellQuantityForDust({
        quantity: D('50'),
        balance: D('59'),
        minSellBase: D('38'),
        step: D('1'),
      }),
    ).toBeNull();
    expect(
      adjustSellQuantityForDust({
        quantity: D('59'),
        balance: D('59'),
        minSellBase: D('38'),
        step: D('1'),
      })?.toFixed(),
    ).toBe('59');
    expect(
      adjustSellQuantityForDust({
        quantity: D('50'),
        balance: D('80'),
        minSellBase: D('38'),
        step: D('1'),
      })?.toFixed(),
    ).toBe('42');
  });

  it('sizes from both cash and inventory and adjusts the sell leg to leave a legal residual', () => {
    const result = planInventoryAwareTrade({
      desiredClipUsd: D('4'),
      minSellUsd: D('3'),
      cashUsd: D('10'),
      baseQty: D('80'),
      buyBook: book({ id: 1, venueId: 'gateio', at: 1_000, bid: '0.079', ask: '0.08' }),
      sellBook: book({ id: 2, venueId: 'bitget', at: 1_000, bid: '0.081', ask: '0.082' }),
      buyFeeBps: D('2.97'),
      sellFeeBps: D('2'),
      buyAmountStep: D('1'),
      buyMinAmount: D('1'),
      buyMinNotional: D('3'),
      sellAmountStep: D('0.01'),
      sellMinAmount: D('0.01'),
      sellMinNotional: D('1'),
      commonStep: D('1'),
      dustGuard: true,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.plan.baseAmount.toFixed()).toBe('42');
    expect(result.plan.residualSellBaseQty.toFixed()).toBe('38');
    expect(result.plan.sellQuoteUsd.gt(0)).toBe(true);
    expect(result.plan.actualNetBps.gt(0)).toBe(true);
  });

  it('does not discard a below-minimum residual during terminal book liquidation', () => {
    const belowMinimum = liquidateTerminalBase({
      baseQty: D('20'),
      bids: levels([['0.08', '100']]),
      amountStep: D('1'),
      minAmount: D('1'),
      minNotional: D('3'),
      feeBps: D('2.97'),
    });
    expect(belowMinimum.complete).toBe(false);
    expect(belowMinimum.reason).toBe('below_liquidation_notional');
    expect(belowMinimum.soldBaseQty.toFixed()).toBe('0');
    expect(belowMinimum.residualBaseQty.toFixed()).toBe('20');

    const stepDust = liquidateTerminalBase({
      baseQty: D('50.005'),
      bids: levels([['0.08', '1000']]),
      amountStep: D('1'),
      minAmount: D('1'),
      minNotional: D('3'),
      feeBps: D('2.97'),
    });
    expect(stepDust.complete).toBe(false);
    expect(stepDust.reason).toBe('residual_step_dust');
    expect(stepDust.residualBaseQty.toFixed()).toBe('0.005');
  });
});

describe('BARD training simulation', () => {
  it('conserves cash and fully liquidates a synthetic two-leg cycle', () => {
    const gate = [
      book({ id: 1, venueId: 'gateio', at: 1_000, bid: '0.079', ask: '0.08' }),
      book({ id: 2, venueId: 'gateio', at: 2_000, bid: '0.079', ask: '0.08' }),
      book({ id: 3, venueId: 'gateio', at: 2_250, bid: '0.079', ask: '0.08' }),
      book({ id: 4, venueId: 'gateio', at: 3_000, bid: '0.08', ask: '0.081' }),
    ];
    const bitget = [
      book({ id: 5, venueId: 'bitget', at: 1_000, bid: '0.0805', ask: '0.081' }),
      book({ id: 6, venueId: 'bitget', at: 2_000, bid: '0.0855', ask: '0.086' }),
      book({ id: 7, venueId: 'bitget', at: 2_250, bid: '0.0855', ask: '0.086' }),
      book({ id: 8, venueId: 'bitget', at: 3_000, bid: '0.084', ask: '0.085' }),
    ];
    const result = simulateBardTraining({
      booksByVenue: new Map([
        ['gateio', gate],
        ['bitget', bitget],
      ]),
      publicTradesByVenue: new Map([
        [
          'gateio',
          [{ venueId: 'gateio', availableAt: 1_900, aggressorSide: 'buy', quantity: D(100) }],
        ],
        [
          'bitget',
          [{ venueId: 'bitget', availableAt: 1_900, aggressorSide: 'sell', quantity: D(100) }],
        ],
      ]),
      startAt: 1_000,
      endAt: 3_100,
      latencyMs: 250,
      maxBookAgeMs: 1_000,
      initialCashUsd: D('5'),
      initialBaseUsd: D('5'),
      parameters: {
        label: 'synthetic',
        commonStep: D('1'),
        clipUsd: D('5'),
        minSellUsd: D('3'),
        minNetBps: D('1'),
        initialInventoryRounding: 'common_step',
        dustGuard: true,
      },
      recordCurve: true,
    });

    expect(result.initializationComplete).toBe(true);
    expect(result.trades).toHaveLength(1);
    expect(result.trades[0]!.buyVenueId).toBe('gateio');
    expect(result.trades[0]!.sellVenueId).toBe('bitget');
    expect(result.cashConservation.ok).toBe(true);
    expect(result.liquidationComplete).toBe(true);
    expect(result.strategyLiquidationPnlUsd).not.toBeNull();
    expect(result.terminal.every((venue) => venue.residualBaseQty.eq(0))).toBe(true);
    expect(result.curve?.length).toBeGreaterThan(0);
  });

  it('keeps liquidation PnL UNKNOWN when a terminal residual cannot be sold', () => {
    const gate = [
      book({ id: 1, venueId: 'gateio', at: 1_000, bid: '0.039', ask: '0.04' }),
      book({ id: 2, venueId: 'gateio', at: 2_000, bid: '0.023', ask: '0.024' }),
    ];
    const bitget = [
      book({ id: 3, venueId: 'bitget', at: 1_000, bid: '0.049', ask: '0.05' }),
      book({ id: 4, venueId: 'bitget', at: 2_000, bid: '0.023', ask: '0.024' }),
    ];
    const result = simulateBardTraining({
      booksByVenue: new Map([
        ['gateio', gate],
        ['bitget', bitget],
      ]),
      publicTradesByVenue: new Map([
        ['gateio', []],
        ['bitget', []],
      ]),
      startAt: 1_000,
      endAt: 2_250,
      latencyMs: 250,
      maxBookAgeMs: 1_000,
      initialCashUsd: D('5'),
      initialBaseUsd: D('5'),
      parameters: {
        label: 'dust-unknown',
        commonStep: D('1'),
        clipUsd: D('3'),
        minSellUsd: D('3'),
        minNetBps: D('1'),
        initialInventoryRounding: 'common_step',
        dustGuard: true,
      },
      recordCurve: false,
    });

    expect(result.initializationComplete).toBe(true);
    expect(result.liquidationComplete).toBe(false);
    expect(result.strategyLiquidationPnlUsd).toBeNull();
    expect(result.terminalReasons.join('|')).toContain('below_liquidation_notional');
  });

  it('requires at least 50 two-leg fills, two directions and positive liquidation before freezing', () => {
    const base = {
      parameters: {
        label: 'assessment',
        commonStep: D('1'),
        clipUsd: D('5'),
        minSellUsd: D('3'),
        minNetBps: D('1'),
        initialInventoryRounding: 'common_step',
        dustGuard: true,
      },
      startAt: 0,
      endAt: 1,
      initializationAt: 0,
      initializationComplete: true,
      initializationReasons: [],
      initialNavUsd: D('20'),
      accounts: [],
      trades: [],
      directions: {
        'gateio->bitget': {
          buyVenueId: 'gateio',
          sellVenueId: 'bitget',
          triggerEvaluations: 1,
          positiveSignals: 1,
          candidatePlans: 1,
          actualTradeCount: 25,
          actualNetBps: [],
        },
        'bitget->gateio': {
          buyVenueId: 'bitget',
          sellVenueId: 'gateio',
          triggerEvaluations: 1,
          positiveSignals: 1,
          candidatePlans: 1,
          actualTradeCount: 25,
          actualNetBps: [],
        },
      },
      rejections: {},
      skippedAfterFill: 0,
      strategyMarkPnlUsd: D('0.02'),
      strategyLiquidationPnlUsd: D('0.01'),
      buyHoldMarkPnlUsd: D('0'),
      buyHoldLiquidationPnlUsd: D('0'),
      excessOverBuyHoldLiquidationUsd: D('0.01'),
      maxDrawdownUsd: D('0.005'),
      buyHoldMaxDrawdownUsd: D('0.005'),
      maxDrawdownBps: D('2.5'),
      liquidationComplete: true,
      buyHoldComplete: true,
      terminal: [],
      buyHoldTerminal: [],
      terminalReasons: [],
      cashConservation: {
        expectedFinalCashUsd: D('20.01'),
        actualFinalCashUsd: D('20.01'),
        differenceUsd: D('0'),
        ok: true,
      },
      negativeBalanceObserved: false,
      curve: null,
    };

    const fortyNine = {
      ...base,
      trades: Array.from({ length: 49 }, () => ({})),
    } as unknown as BardSimulationResult;
    expect(assessBardTrainingCandidate(fortyNine).reasons).toContain('trade_count_below_fifty');

    const fifty = {
      ...base,
      trades: Array.from({ length: 50 }, () => ({})),
    } as unknown as BardSimulationResult;
    expect(assessBardTrainingCandidate(fifty).qualified).toBe(true);

    const oneDirection = {
      ...fifty,
      directions: {
        ...fifty.directions,
        'bitget->gateio': { ...fifty.directions['bitget->gateio']!, actualTradeCount: 0 },
      },
    };
    expect(assessBardTrainingCandidate(oneDirection).reasons).toContain(
      'two_way_direction_missing',
    );

    const noKnownLiquidation = {
      ...fifty,
      liquidationComplete: false,
      strategyLiquidationPnlUsd: null,
    };
    const assessment = assessBardTrainingCandidate(noKnownLiquidation);
    expect(assessment.qualified).toBe(false);
    expect(assessment.reasons).toContain('terminal_liquidation_incomplete');
    expect(assessment.reasons).toContain('strategy_pnl_not_positive');
  });

  it('uses the requested exchange constraints and common integer step', () => {
    expect(BARD_VENUE_SPECS.gateio.amountStep.toFixed()).toBe('1');
    expect(BARD_VENUE_SPECS.gateio.minNotional.toFixed()).toBe('3');
    expect(BARD_VENUE_SPECS.bitget.amountStep.toFixed()).toBe('0.01');
    expect(BARD_VENUE_SPECS.bitget.minNotional.toFixed()).toBe('1');
  });
});
