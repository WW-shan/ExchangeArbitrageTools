import { describe, expect, it } from 'vitest';
import {
  evaluateTakerStrictReadiness,
  type TakerStrictSplitEvidence,
} from '../lib/taker-strict-gate.js';

const REPLAYER_DEFECT_REASONS = [
  'missing_initial_book:gateio',
  'missing_final_mark:gateio',
  'missing_final_book:gateio',
  'residual_liquidation_rounding:gateio',
  'buyhold_residual_liquidation_rounding:gateio',
  'below_liquidation_amount:gateio',
  'missing_initial_state:gateio:bitget',
] as const;

function split(unknown: readonly string[] = []): TakerStrictSplitEvidence {
  return {
    startAt: 0,
    endAt: 30 * 60 * 1_000,
    trades: [],
    unknown,
    minimumBalances: {
      gateio: { minUsdtUsd: 1, minBaseQty: 1 },
      bitget: { minUsdtUsd: 1, minBaseQty: 1 },
    },
    cashConservation: { balanced: true },
    liquidation: { strategyPnlUsd: 1, complete: true },
    buyHold: { liquidationPnlUsd: 0, complete: true },
  };
}

describe('taker replayer defect classification', () => {
  it('records local-data and rounding failures as replayer defects that fail unknownFree', () => {
    const result = evaluateTakerStrictReadiness({
      train: split(REPLAYER_DEFECT_REASONS),
      test: split(),
      continuous: split(),
      feeCurrencyVerified: true,
      assetIdentityVerified: true,
    });

    expect(result.checks.replayerDefects).toEqual(REPLAYER_DEFECT_REASONS);
    expect(result.checks.replayerDefectFree).toBe(false);
    expect(result.checks.unknownFree).toBe(false);
    expect(result.reasons).toContain('replayer_defect_present');
  });
});
