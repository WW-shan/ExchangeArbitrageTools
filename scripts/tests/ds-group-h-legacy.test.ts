import { describe, expect, it } from 'vitest';
import { classifyLegacyGroupHReplay, legacyGroupHStrictReasons } from '../ds-group-h-replay.js';

describe('DS-H legacy replay classification', () => {
  it('cannot label a quote-fee legacy report as strict positive', () => {
    const payload = { strict: { strictReady: true, strictPositiveReturn: true } };
    expect(classifyLegacyGroupHReplay(payload)).toEqual({
      strictReady: false,
      strictPositiveReturn: false,
      status: 'DIAGNOSTIC_ONLY',
      reasons: ['SUPERSEDED_QUOTE_FEE_LEDGER', 'TERMINAL_DEPTH_NOT_CONSUMPTION_BOUND'],
    });
    expect(legacyGroupHStrictReasons(payload)).toEqual([
      'SUPERSEDED_QUOTE_FEE_LEDGER',
      'TERMINAL_DEPTH_NOT_CONSUMPTION_BOUND',
    ]);
  });
});
