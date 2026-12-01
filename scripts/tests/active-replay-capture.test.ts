import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Decimal } from '@arb/core';
import {
  applySharedCapitalConstraints,
  canonicalIdentityKey,
  canonicalVenuePair,
  isValuationTailSufficient,
  parseActiveReplaySelection,
  validateActiveReplayGroups,
  type ActiveReplayGroupPlan,
  type ActiveReplaySelectionFile,
} from '../lib/active-replay-capture.js';

const options = {
  outDir: 'data/ticks',
  durationMs: 1_920_000,
  depth: 50,
  coalesceMs: 250,
  requestsPerSecond: 2,
};

function plan(overrides: Partial<ActiveReplayGroupPlan> = {}): ActiveReplayGroupPlan {
  return {
    base: 'WLFI',
    chain: 'ethereum',
    contract: '0xda5e1988097297dcdc1f90d4dfe7909e847cbef6',
    identityKey: 'ethereum:0xda5e1988097297dcdc1f90d4dfe7909e847cbef6',
    venues: ['gateio', 'bitget'],
    venuePair: 'bitget:gateio',
    quote: 'USDT',
    dbPath: resolve('data/ticks/wlfi.sqlite'),
    durationMs: 1_920_000,
    depth: 50,
    coalesceMs: 250,
    requestsPerSecond: 2,
    ...overrides,
  };
}

describe('active replay identity selection', () => {
  it('keeps the same symbol on different chains as different identities', () => {
    const eth = canonicalIdentityKey('ethereum', '0xda5e1988097297dcdc1f90d4dfe7909e847cbef6');
    const bsc = canonicalIdentityKey('bsc', '0x47474747477b199288bf72a1d702f7fe0fb1deea');
    expect(eth).toBe('ethereum:0xda5e1988097297dcdc1f90d4dfe7909e847cbef6');
    expect(eth).not.toBe(bsc);
  });

  it('canonicalizes venue pairs independent of listing order', () => {
    expect(canonicalVenuePair(['gateio', 'bitget'])).toBe('bitget:gateio');
    expect(canonicalVenuePair(['kucoin', 'bitget'])).toBe('bitget:kucoin');
  });

  it('parses two groups into separate databases with stable identities', () => {
    const selection: ActiveReplaySelectionFile = {
      quote: 'USDT',
      groups: [
        {
          base: 'WLFI',
          chain: 'ethereum',
          contract: '0xda5e1988097297dcdc1f90d4dfe7909e847cbef6',
          venues: ['gateio', 'bitget'],
          venuePair: 'bitget:gateio',
        },
        {
          base: 'JCT',
          chain: 'bsc',
          contract: '0xea37a8de1de2d9d10772eeb569e28bfa5cb17707',
          venues: ['bitget', 'kucoin'],
          venuePair: 'bitget:kucoin',
        },
      ],
    };
    const plans = parseActiveReplaySelection(selection, options);
    expect(plans).toHaveLength(2);
    expect(plans[0]?.dbPath).toBe(resolve('data/ticks/active-replay-wlfi-20261202.sqlite'));
    expect(plans[1]?.dbPath).toBe(resolve('data/ticks/active-replay-jct-20261202.sqlite'));
    expect(plans[1]?.identityKey).toBe('bsc:0xea37a8de1de2d9d10772eeb569e28bfa5cb17707');
  });

  it('parses two identities on the same venue pair into separate databases', () => {
    const wardContract = '0xf5cb7cc90040aa717a16887c8b7d7c10a7c60984';
    const babySharkContract = '0x2222222222222222222222222222222222222222';
    const selection: ActiveReplaySelectionFile = {
      quote: 'USDT',
      groups: [
        {
          base: 'WARD',
          chain: 'bsc',
          contract: wardContract,
          venues: ['gateio', 'bitget'],
          venuePair: 'bitget:gateio',
        },
        {
          base: 'BABYSHARK',
          chain: 'bsc',
          contract: babySharkContract,
          venues: ['gateio', 'bitget'],
          venuePair: 'bitget:gateio',
        },
      ],
    };
    const plans = parseActiveReplaySelection(selection, options);
    expect(plans).toHaveLength(2);
    expect(plans[0]?.identityKey).toBe(`bsc:${wardContract}`);
    expect(plans[1]?.identityKey).toBe(`bsc:${babySharkContract}`);
    expect(plans[0]?.venuePair).toBe('bitget:gateio');
    expect(plans[1]?.venuePair).toBe('bitget:gateio');
    expect(plans[0]?.dbPath).toBe(resolve('data/ticks/active-replay-ward-20261202.sqlite'));
    expect(plans[1]?.dbPath).toBe(resolve('data/ticks/active-replay-babyshark-20261202.sqlite'));
    expect(plans[0]?.dbPath).not.toBe(plans[1]?.dbPath);
  });

  it('rejects duplicate identities, bases, and database paths', () => {
    expect(() => validateActiveReplayGroups([plan(), plan()])).toThrow(/duplicate identity/);
    expect(() =>
      validateActiveReplayGroups([
        plan(),
        plan({
          base: 'WLFI',
          chain: 'bsc',
          contract: '0xf5cb7cc90040aa717a16887c8b7d7c10a7c60984',
          identityKey: 'bsc:0xf5cb7cc90040aa717a16887c8b7d7c10a7c60984',
          venues: ['gateio', 'bitget'],
          venuePair: 'bitget:gateio',
          dbPath: resolve('data/ticks/wlfi-bsc.sqlite'),
        }),
      ]),
    ).toThrow(/duplicate base/);
    expect(() =>
      validateActiveReplayGroups([
        plan(),
        plan({
          base: 'JCT',
          chain: 'bsc',
          contract: '0xea37a8de1de2d9d10772eeb569e28bfa5cb17707',
          identityKey: 'bsc:0xea37a8de1de2d9d10772eeb569e28bfa5cb17707',
          venues: ['gateio', 'bitget'],
          venuePair: 'bitget:gateio',
          dbPath: resolve('data/ticks/wlfi.sqlite'),
        }),
      ]),
    ).toThrow(/dbPath must be unique/);
  });
});

describe('valuation tail', () => {
  it('requires both a 60s synchronized reference after the last fill and a 90s capture tail', () => {
    expect(
      isValuationTailSufficient({
        lastFillAt: 1_000_000,
        lastReferenceBookAt: 1_060_000,
        captureEndedAt: 1_090_000,
      }),
    ).toBe(true);
    expect(
      isValuationTailSufficient({
        lastFillAt: 1_000_000,
        lastReferenceBookAt: 1_050_000,
        captureEndedAt: 1_090_000,
      }),
    ).toBe(false);
    expect(
      isValuationTailSufficient({
        lastFillAt: 1_000_000,
        lastReferenceBookAt: 1_060_000,
        captureEndedAt: 1_089_999,
      }),
    ).toBe(false);
  });
});

describe('shared portfolio capital', () => {
  it('allows two five-dollar markets under a ten-dollar portfolio cap', () => {
    const allocation = applySharedCapitalConstraints(
      [
        {
          orderId: 'wlfi',
          marketKey: 'gateio|WLFI/USDT',
          placedAt: 1_000,
          expiresAt: 31_000,
          notionalUsd: new Decimal(5),
        },
        {
          orderId: 'jct',
          marketKey: 'bitget|JCT/USDT',
          placedAt: 2_000,
          expiresAt: 32_000,
          notionalUsd: new Decimal(5),
        },
      ],
      { capitalUsd: new Decimal(10) },
    );
    expect(allocation.selected.map((order) => order.orderId)).toEqual(['wlfi', 'jct']);
    expect(allocation.rejected).toEqual([]);
    expect(allocation.peakConcurrentNotionalUsd.toFixed()).toBe('10');
  });

  it('rejects overlapping capacity and duplicate occupancy of one market', () => {
    const orders = [
      {
        orderId: 'first',
        marketKey: 'gateio|WLFI/USDT',
        placedAt: 1_000,
        expiresAt: 31_000,
        notionalUsd: new Decimal(5),
      },
      {
        orderId: 'same-market',
        marketKey: 'gateio|WLFI/USDT',
        placedAt: 2_000,
        expiresAt: 32_000,
        notionalUsd: new Decimal(5),
      },
      {
        orderId: 'second-market',
        marketKey: 'bitget|JCT/USDT',
        placedAt: 3_000,
        expiresAt: 33_000,
        notionalUsd: new Decimal(5),
      },
      {
        orderId: 'after-expiry',
        marketKey: 'gateio|WLFI/USDT',
        placedAt: 31_001,
        expiresAt: 61_001,
        notionalUsd: new Decimal(5),
      },
    ];
    const allocation = applySharedCapitalConstraints(orders, {
      capitalUsd: new Decimal(10),
    });
    expect(allocation.selected.map((order) => order.orderId)).toEqual([
      'first',
      'second-market',
      'after-expiry',
    ]);
    expect(allocation.rejected).toEqual([
      {
        orderId: 'same-market',
        marketKey: 'gateio|WLFI/USDT',
        placedAt: 2_000,
        reason: 'same_market_overlap',
      },
    ]);
  });

  it('rejects a second market when the shared cap is only five dollars', () => {
    const allocation = applySharedCapitalConstraints(
      [
        {
          orderId: 'wlfi',
          marketKey: 'gateio|WLFI/USDT',
          placedAt: 1_000,
          expiresAt: 31_000,
          notionalUsd: new Decimal(5),
        },
        {
          orderId: 'jct',
          marketKey: 'bitget|JCT/USDT',
          placedAt: 2_000,
          expiresAt: 32_000,
          notionalUsd: new Decimal(5),
        },
      ],
      { capitalUsd: new Decimal(5) },
    );
    expect(allocation.selected.map((order) => order.orderId)).toEqual(['wlfi']);
    expect(allocation.rejected[0]?.reason).toBe('capital_limit');
  });
});
