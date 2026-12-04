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
