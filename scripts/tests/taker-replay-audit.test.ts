import { describe, expect, it } from 'vitest';
import { Decimal, type MarketMetadata } from '@arb/core';
import {
  buildTakerNetValueCurve,
  commonTakerOrderConstraint,
  fitTakerQuantity,
  floorLiquidationQuantity,
  liquidateTakerTerminalInventory,
  requireTakerOrderConstraint,
} from '../lib/taker-replay-audit.js';

function constraint(step: string, minAmount: string | null, minNotional: string | null) {
  return {
    amountStep: new Decimal(step),
    minAmount: minAmount === null ? null : new Decimal(minAmount),
    minNotional: minNotional === null ? null : new Decimal(minNotional),
  };
}

describe('taker replay audit', () => {
  it('rejects a venue without known amount step or minimum notional', () => {
    const market = {
      venueId: 'gateio',
      unifiedSymbol: 'ABC/USDT',
      amountStep: new Decimal('1'),
    } as MarketMetadata;
    expect(() => requireTakerOrderConstraint(market)).toThrow('incomplete executable');
  });

  it('rounds both sides to a common executable quantity', () => {
    expect(
      fitTakerQuantity(
        new Decimal('10.19'),
        new Decimal('8.99'),
        constraint('1', '1', '3'),
        new Decimal('0.5'),
      )?.toFixed(),
    ).toBe('8');
    expect(
      fitTakerQuantity(
        new Decimal('0.9'),
        new Decimal('1'),
        constraint('1', '1', '3'),
        new Decimal('2'),
      ),
    ).toBeNull();
    expect(
      fitTakerQuantity(
        new Decimal('1'),
        new Decimal('1'),
        constraint('1', '1', '3'),
        new Decimal('2'),
      ),
    ).toBeNull();
  });

  it('measures drawdown from the initial point through terminal liquidation', () => {
    const curve = buildTakerNetValueCurve([
      { at: 1, equityPnlUsd: new Decimal('0') },
      { at: 2, equityPnlUsd: new Decimal('2') },
      { at: 3, equityPnlUsd: new Decimal('-1') },
      { at: 4, equityPnlUsd: new Decimal('1') },
    ]);
    expect(curve.maxDrawdownUsd.toFixed()).toBe('3');
    expect(curve.points.map((point) => point.drawdownUsd.toFixed())).toEqual(['0', '0', '3', '1']);
    expect(() =>
      buildTakerNetValueCurve([
        { at: 2, equityPnlUsd: new Decimal(0) },
        { at: 1, equityPnlUsd: new Decimal(0) },
      ]),
    ).toThrow('ordered');
  });

  it('uses a common multiple instead of a maximum for non-divisible venue steps', () => {
    const common = commonTakerOrderConstraint(
      constraint('0.2', '0.2', '1'),
      constraint('0.3', '0.3', '1'),
    );
    expect(common.amountStep.toFixed()).toBe('0.6');
    expect(
      fitTakerQuantity(new Decimal('1.1'), new Decimal('1.1'), common, new Decimal('2'))?.toFixed(),
    ).toBe('0.6');
  });

  it('rejects terminal residuals below the actual order amount step', () => {
    expect(floorLiquidationQuantity(new Decimal('0.9'), constraint('1', '1', '3'))).toBeNull();
    expect(floorLiquidationQuantity(new Decimal('0.2'), constraint('1', '1', '3'))).toBeNull();
  });

  it('does not sell Gate BARD when one 1 BARD order is worth less than minNotional', () => {
    const cash = new Decimal('5');
    const result = liquidateTakerTerminalInventory({
      cashUsd: cash,
      baseQty: new Decimal('1'),
      bids: [{ price: new Decimal('0.08315'), amount: new Decimal('1') }],
      constraint: constraint('1', '1', '3'),
      feeBps: new Decimal('2.97'),
    });
    expect(result.complete).toBe(false);
    expect(result.reasons).toContain('below_liquidation_notional');
    expect(result.soldBaseQty.isZero()).toBe(true);
    expect(result.grossProceedsUsd.isZero()).toBe(true);
    expect(result.feeUsd.isZero()).toBe(true);
    expect(result.cashAfterUsd.eq(cash)).toBe(true);
    expect(result.residualBaseQty.toFixed()).toBe('1');
  });

  it('records only the actual fill when terminal book depth is partial', () => {
    const result = liquidateTakerTerminalInventory({
      cashUsd: new Decimal('10'),
      baseQty: new Decimal('3'),
      bids: [{ price: new Decimal('2'), amount: new Decimal('2') }],
      constraint: constraint('1', '1', '3'),
      feeBps: new Decimal('0'),
    });
    expect(result.soldBaseQty.toFixed()).toBe('2');
    expect(result.grossProceedsUsd.toFixed()).toBe('4');
    expect(result.cashAfterUsd.toFixed()).toBe('14');
    expect(result.residualBaseQty.toFixed()).toBe('1');
    expect(result.complete).toBe(false);
    expect(result.reasons).toContain('insufficient_end_depth');
  });

  it('does not submit a terminal order below the venue minimum amount', () => {
    const cash = new Decimal('10');
    const result = liquidateTakerTerminalInventory({
      cashUsd: cash,
      baseQty: new Decimal('0.5'),
      bids: [{ price: new Decimal('5'), amount: new Decimal('5') }],
      constraint: constraint('1', '1', '3'),
      feeBps: new Decimal('0'),
    });
    expect(result.complete).toBe(false);
    expect(result.reasons).toContain('below_liquidation_amount');
    expect(result.cashAfterUsd.eq(cash)).toBe(true);
    expect(result.residualBaseQty.toFixed()).toBe('0.5');
  });

  it('reports step rounding as an incomplete residual after a valid aligned fill', () => {
    const result = liquidateTakerTerminalInventory({
      cashUsd: new Decimal('10'),
      baseQty: new Decimal('1.5'),
      bids: [{ price: new Decimal('4'), amount: new Decimal('2') }],
      constraint: constraint('1', '1', '3'),
      feeBps: new Decimal('0'),
    });
    expect(result.soldBaseQty.toFixed()).toBe('1');
    expect(result.grossProceedsUsd.toFixed()).toBe('4');
    expect(result.residualBaseQty.toFixed()).toBe('0.5');
    expect(result.complete).toBe(false);
    expect(result.reasons).toContain('residual_liquidation_rounding');
  });

  it('rejects a terminal sale that exceeds the unconsumed bid depth', () => {
    const result = liquidateTakerTerminalInventory({
      cashUsd: new Decimal('5'),
      baseQty: new Decimal('2'),
      bids: [{ price: new Decimal('1.1'), amount: new Decimal('1') }],
      constraint: constraint('0.001', '0.001', '0'),
      feeBps: new Decimal('0'),
    });

    expect(result.complete).toBe(false);
    expect(result.soldBaseQty.toFixed()).toBe('1');
    expect(result.residualBaseQty.toFixed()).toBe('1');
    expect(result.reasons).toContain('insufficient_end_depth');
  });

  it('conserves cash and base through a valid full terminal liquidation', () => {
    const cashBefore = new Decimal('10');
    const baseBefore = new Decimal('2');
    const result = liquidateTakerTerminalInventory({
      cashUsd: cashBefore,
      baseQty: baseBefore,
      bids: [{ price: new Decimal('5'), amount: new Decimal('2') }],
      constraint: constraint('1', '1', '3'),
      feeBps: new Decimal('2.97'),
    });
    expect(result.soldBaseQty.toFixed()).toBe('2');
    expect(result.grossProceedsUsd.toFixed()).toBe('10');
    expect(result.feeUsd.toFixed()).toBe('0.00297');
    expect(result.cashAfterUsd.eq(cashBefore.plus(result.netProceedsUsd))).toBe(true);
    expect(result.residualBaseQty.eq(baseBefore.minus(result.soldBaseQty))).toBe(true);
    expect(result.residualBaseQty.isZero()).toBe(true);
    expect(result.complete).toBe(true);
    expect(result.reasons).toEqual([]);
  });

  it('uses the same executable terminal accounting for buy-hold inventory', () => {
    const result = liquidateTakerTerminalInventory({
      cashUsd: new Decimal('5'),
      baseQty: new Decimal('1'),
      bids: [{ price: new Decimal('0.08315'), amount: new Decimal('1') }],
      constraint: constraint('1', '1', '3'),
      feeBps: new Decimal('2.97'),
    });
    expect(result.complete).toBe(false);
    expect(result.cashAfterUsd.toFixed()).toBe('5');
    expect(result.residualBaseQty.toFixed()).toBe('1');
  });
});
