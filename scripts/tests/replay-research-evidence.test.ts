import { describe, expect, it } from 'vitest';
import { replayResearchVerdict } from '../lib/replay-research-evidence.js';

describe('replay research verdict mapping', () => {
  it('keeps strict success, no-edge and insufficient-sample outcomes distinct', () => {
    expect(
      replayResearchVerdict({ strictReady: true, strictPositiveReturn: true, reasons: [] }),
    ).toBe('STRICT_PASS');
    expect(
      replayResearchVerdict({ strictReady: true, strictPositiveReturn: false, reasons: [] }),
    ).toBe('NO_EDGE');
    expect(
      replayResearchVerdict({
        strictReady: false,
        strictPositiveReturn: false,
        reasons: ['trade_count_below_min_per_split'],
      }),
    ).toBe('INSUFFICIENT_SAMPLE');
  });

  it('fails technical uncertainty closed instead of reporting no edge', () => {
    expect(
      replayResearchVerdict({
        strictReady: false,
        strictPositiveReturn: false,
        reasons: ['unknown_present'],
      }),
    ).toBe('UNKNOWN_TECHNICAL');
    expect(
      replayResearchVerdict({
        strictReady: false,
        strictPositiveReturn: false,
        reasons: ['replayer_defect_present'],
      }),
    ).toBe('UNKNOWN_TECHNICAL');
    expect(replayResearchVerdict(null)).toBe('UNKNOWN_TECHNICAL');
  });

  it('classifies complete but non-positive evidence as no edge', () => {
    expect(
      replayResearchVerdict({
        strictReady: false,
        strictPositiveReturn: false,
        reasons: ['test_pnl_not_positive', 'test_not_better_than_buyhold_liquidation'],
      }),
    ).toBe('NO_EDGE');
  });
});

describe('F6: proven-losing must be distinguishable from unproven', () => {
  it('maps every proven-loss reason to NO_EDGE', () => {
    for (const reason of [
      'train_not_positive_or_below_buyhold',
      'test_pnl_not_positive',
      'test_not_better_than_buyhold_liquidation',
      'continuous_not_positive_or_below_buyhold',
    ]) {
      expect(
        replayResearchVerdict({
          strictReady: false,
          strictPositiveReturn: false,
          reasons: [reason],
        }),
      ).toBe('NO_EDGE');
    }
  });

  it('fails unexpected or future check failures closed instead of claiming no edge', () => {
    expect(
      replayResearchVerdict({
        strictReady: false,
        strictPositiveReturn: false,
        reasons: ['some_future_check_failed'],
      }),
    ).toBe('UNKNOWN_TECHNICAL');
    expect(
      replayResearchVerdict({
        strictReady: false,
        strictPositiveReturn: false,
        reasons: ['test_pnl_not_positive', 'some_future_check_failed'],
      }),
    ).toBe('UNKNOWN_TECHNICAL');
  });

  it('treats unverified transferability as technical uncertainty, never NO_EDGE', () => {
    expect(
      replayResearchVerdict({
        strictReady: false,
        strictPositiveReturn: false,
        reasons: ['transferability_not_round_trip'],
      }),
    ).toBe('UNKNOWN_TECHNICAL');
  });

  it('lets technical and sample uncertainty override a proven loss', () => {
    expect(
      replayResearchVerdict({
        strictReady: false,
        strictPositiveReturn: false,
        reasons: ['test_pnl_not_positive', 'unknown_present'],
      }),
    ).toBe('UNKNOWN_TECHNICAL');
    expect(
      replayResearchVerdict({
        strictReady: false,
        strictPositiveReturn: false,
        reasons: ['test_pnl_not_positive', 'trade_count_below_min_per_split'],
      }),
    ).toBe('INSUFFICIENT_SAMPLE');
  });
});
