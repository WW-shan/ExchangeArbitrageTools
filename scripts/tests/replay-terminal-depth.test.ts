import { describe, expect, it } from 'vitest';
import { Decimal } from '@arb/core';
import { liquidateTakerTerminalInventory } from '../lib/taker-replay-audit.js';
import { unconsumedBookLevels } from '../replay-taker-inventory.js';

describe('terminal liquidation depth ownership', () => {
  it('does not sell the same displayed bid depth twice', () => {
    const bids = unconsumedBookLevels({
      ledger: new Map([['bitget|AAA/USDT|bids|1.1', new Decimal('1')]]),
      venueId: 'bitget',
      symbol: 'AAA/USDT',
      side: 'bids',
      levels: [{ price: new Decimal('1.1'), amount: new Decimal('1') }],
    });
    const result = liquidateTakerTerminalInventory({
      cashUsd: new Decimal('5'),
      baseQty: new Decimal('1'),
      bids,
      constraint: {
        amountStep: new Decimal('0.001'),
        minAmount: new Decimal('0.001'),
        minNotional: new Decimal('0'),
      },
      feeBps: new Decimal('0'),
    });
    expect(result.soldBaseQty.toFixed()).toBe('0');
    expect(result.residualBaseQty.toFixed()).toBe('1');
    expect(result.complete).toBe(false);
    expect(result.reasons).toEqual(['insufficient_end_depth']);
  });
});
