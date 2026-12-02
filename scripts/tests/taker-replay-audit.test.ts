import { describe, expect, it } from 'vitest';
import { Decimal, type MarketMetadata } from '@arb/core';
import {
  buildTakerNetValueCurve,
  commonTakerOrderConstraint,
  fitTakerQuantity,
  floorLiquidationQuantity,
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
});
