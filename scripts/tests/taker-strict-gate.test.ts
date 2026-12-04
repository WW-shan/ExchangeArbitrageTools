import { describe, expect, it } from 'vitest';
import {
  TAKER_STRICT_VALIDITY,
  evaluateTakerStrictReadiness,
  type TakerStrictSplitEvidence,
} from '../lib/taker-strict-gate.js';

function completeTrades(
  count: number = TAKER_STRICT_VALIDITY.minTwoLegFilledOrdersPerSplit,
): TakerStrictSplitEvidence['trades'] {
  return Array.from({ length: count }, (_, index) => ({
    partial: false,
    buyVenueId: index % 2 === 0 ? 'gateio' : 'bitget',
    sellVenueId: index % 2 === 0 ? 'bitget' : 'gateio',
  }));
}

function split(overrides: Partial<TakerStrictSplitEvidence> = {}): TakerStrictSplitEvidence {
  return {
    startAt: 0,
    endAt: TAKER_STRICT_VALIDITY.minSplitDurationMs,
    trades: completeTrades(),
    unknown: [],
    minimumBalances: {
      gateio: { minUsdtUsd: 1, minBaseQty: 1 },
      bitget: { minUsdtUsd: 1, minBaseQty: 1 },
    },
    cashConservation: { balanced: true },
    liquidation: { strategyPnlUsd: 1, complete: true },
    buyHold: { liquidationPnlUsd: 0, complete: true },
    ...overrides,
  };
}

function evaluate(
  continuous: TakerStrictSplitEvidence = split(),
): ReturnType<typeof evaluateTakerStrictReadiness> {
  return evaluateTakerStrictReadiness({
    train: split(),
    test: split(),
    continuous,
    feeCurrencyVerified: true,
    assetIdentityVerified: true,
  });
}

describe('taker strict gate continuous lifecycle', () => {
  it('passes only when train, test and continuous evidence all satisfy the same gates', () => {
    const result = evaluate();
    expect(result.strictReady).toBe(true);
    expect(result.strictPositiveReturn).toBe(true);
    expect(result.reasons).toEqual([]);
  });

  it('fails closed when continuous buy-hold or terminal liquidation is unknown', () => {
    const result = evaluate(
      split({
        liquidation: { strategyPnlUsd: null, complete: false },
        buyHold: { liquidationPnlUsd: null, complete: false },
      }),
    );
    expect(result.strictReady).toBe(false);
    expect(result.strictPositiveReturn).toBe(false);
    expect(result.checks.continuousBuyHoldComplete).toBe(false);
    expect(result.checks.continuousLiquidationComplete).toBe(false);
    expect(result.reasons).toContain('unknown_present');
  });

  it('fails closed on continuous unknown, cash conservation or negative inventory evidence', () => {
    const unknownResult = evaluate(split({ unknown: ['missing_end_depth'] }));
    expect(unknownResult.strictReady).toBe(false);
    expect(unknownResult.checks.continuousUnknownFree).toBe(false);
    expect(unknownResult.reasons).toContain('unknown_present');

    const cashResult = evaluate(split({ cashConservation: { balanced: false } }));
    expect(cashResult.strictReady).toBe(false);
    expect(cashResult.checks.continuousCashConservation).toBe(false);
    expect(cashResult.reasons).toContain('negative_balance_present');

    const negativeResult = evaluate(
      split({
        minimumBalances: {
          gateio: { minUsdtUsd: -1, minBaseQty: 1 },
          bitget: { minUsdtUsd: 1, minBaseQty: 1 },
        },
      }),
    );
    expect(negativeResult.strictReady).toBe(false);
    expect(negativeResult.checks.continuousNonNegativeBalances).toBe(false);
    expect(negativeResult.reasons).toContain('negative_balance_present');
  });

  it('rejects a continuous lifecycle that is not positive above buy-hold', () => {
    const result = evaluate(
      split({
        liquidation: { strategyPnlUsd: 0.5, complete: true },
        buyHold: { liquidationPnlUsd: 0.75, complete: true },
      }),
    );
    expect(result.strictReady).toBe(false);
    expect(result.strictPositiveReturn).toBe(false);
    expect(result.checks.continuousPnlPositive).toBe(true);
    expect(result.checks.continuousBeatsBuyHold).toBe(false);
    expect(result.reasons).toContain('continuous_not_positive_or_below_buyhold');
  });

  it('requires continuous sample depth, duration and two-way direction evidence', () => {
    const result = evaluate(
      split({
        endAt: TAKER_STRICT_VALIDITY.minSplitDurationMs - 1,
        trades: completeTrades(1),
      }),
    );
    expect(result.strictReady).toBe(false);
    expect(result.checks.continuousSampleReady).toBe(false);
    expect(result.checks.continuousDurationReady).toBe(false);
    expect(result.checks.continuousTwoWay).toBe(false);
    expect(result.reasons).toContain('trade_count_below_min_per_split');
    expect(result.reasons).toContain('split_duration_below_min');
    expect(result.reasons).toContain('two_way_direction_evidence_missing');
  });
});
