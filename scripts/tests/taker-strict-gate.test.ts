import { describe, expect, it } from 'vitest';
import type { TransferabilityResult } from '@arb/core';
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

function transferabilityEvidence(
  verdict: TransferabilityResult['verdict'] = 'transferable',
): TransferabilityResult {
  return {
    symbol: 'WLFI',
    verdict,
    reasons: [],
    routes:
      verdict === 'transferable'
        ? [
            { chain: 'ethereum', from: 'gateio', to: 'bitget' },
            { chain: 'ethereum', from: 'bitget', to: 'gateio' },
          ]
        : [],
  };
}

function strictInput(continuous: TakerStrictSplitEvidence = split()) {
  return {
    train: split(),
    test: split(),
    continuous,
    feeCurrencyVerified: true,
    assetIdentityVerified: true,
  };
}

function evaluate(
  continuous: TakerStrictSplitEvidence = split(),
  transferability: TransferabilityResult | null = transferabilityEvidence(),
): ReturnType<typeof evaluateTakerStrictReadiness> {
  return evaluateTakerStrictReadiness({
    ...strictInput(continuous),
    transferability,
  });
}

describe('taker strict gate continuous lifecycle', () => {
  it('passes only when train, test and continuous evidence all satisfy the same gates', () => {
    const result = evaluate();
    expect(result.strictReady).toBe(true);
    expect(result.strictPositiveReturn).toBe(true);
    expect(result.reasons).toEqual([]);
  });

  it('fails closed when round-trip transferability is missing or indeterminate', () => {
    const missing = evaluateTakerStrictReadiness(strictInput());
    expect(missing.strictReady).toBe(false);
    expect(missing.strictPositiveReturn).toBe(false);
    expect(missing.checks.transferabilityVerified).toBe(false);
    expect(missing.reasons).toContain('transferability_not_round_trip');

    const indeterminate = evaluate(split(), null);
    expect(indeterminate.strictReady).toBe(false);
    expect(indeterminate.strictPositiveReturn).toBe(false);
    expect(indeterminate.checks.transferabilityVerified).toBe(false);
    expect(indeterminate.reasons).toContain('transferability_not_round_trip');
  });

  it('rejects one-way, blocked and unknown transferability verdicts', () => {
    for (const verdict of ['one-way', 'blocked', 'unknown'] as const) {
      const result = evaluate(split(), transferabilityEvidence(verdict));
      expect(result.strictReady).toBe(false);
      expect(result.strictPositiveReturn).toBe(false);
      expect(result.checks.transferabilityVerified).toBe(false);
      expect(result.reasons).toContain('transferability_not_round_trip');
    }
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

  it('keeps genuine market unknowns fail-closed', () => {
    for (const reason of ['missing_end_depth', 'stale_reference_book']) {
      const result = evaluate(split({ unknown: [reason] }));
      expect(result.strictReady).toBe(false);
      expect(result.checks.unknownFree).toBe(false);
      expect(result.checks.continuousUnknownFree).toBe(false);
      expect(result.checks.replayerDefectFree).toBe(true);
      expect(result.reasons).toContain('unknown_present');
    }
  });
});
