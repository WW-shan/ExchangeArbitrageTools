import { describe, expect, it } from 'vitest';
import { transferabilityFromMetadataDocument } from '../lib/transfer-metadata.js';

function network(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    network: 'BEP20',
    nativeName: 'BNB Smart Chain (BEP20)',
    withdrawEnabled: true,
    depositEnabled: true,
    withdrawFee: '0.5',
    minWithdrawAmount: '4',
    minDepositAmount: '1',
    estimatedArrivalMs: 60_000,
    ...overrides,
  };
}

function document(
  input: {
    leftNetworks?: Array<Record<string, unknown>>;
    rightNetworks?: Array<Record<string, unknown>>;
    leftOk?: boolean;
    rightOk?: boolean;
    leftCode?: string;
    rightCode?: string;
  } = {},
): Record<string, unknown> {
  return {
    generatedAt: '2026-12-04T00:00:00.000Z',
    source: 'public_ccxt_fetchCurrencies',
    venues: {
      gateio: {
        ok: input.leftOk ?? true,
        selected: {
          [input.leftCode ?? '10SET']: {
            code: input.leftCode ?? '10SET',
            networks: input.leftNetworks ?? [network()],
          },
        },
      },
      bitget: {
        ok: input.rightOk ?? true,
        selected: {
          [input.rightCode ?? '10SET']: {
            code: input.rightCode ?? '10SET',
            networks: input.rightNetworks ?? [network()],
          },
        },
      },
    },
  };
}

const SYMBOL = '10SET/USDT';
const VENUES = ['gateio', 'bitget'] as const;

function assess(raw: unknown, venues: readonly string[] = VENUES, symbol = SYMBOL) {
  return transferabilityFromMetadataDocument({ raw, venues, symbol });
}

describe('transfer metadata → transferability', () => {
  it('returns transferable only when both directions can withdraw and deposit', () => {
    const result = assess(document());
    expect(result.verdict).toBe('transferable');
    expect(result.symbol).toBe('10SET');
    expect(result.routes).toHaveLength(2);
    expect(result.routes.map((route) => `${route.from}->${route.to}`).sort()).toEqual([
      'bitget->gateio',
      'gateio->bitget',
    ]);
    expect(result.routes[0]?.withdrawFee).toBe('0.5');
    expect(result.routes[0]?.minWithdrawAmount).toBe('4');
  });

  it('is case-insensitive for the symbol and the selected currency code', () => {
    const result = assess(
      document({ leftCode: '10set', rightCode: '10set' }),
      VENUES,
      '10set/usdt',
    );
    expect(result.verdict).toBe('transferable');
    expect(result.symbol).toBe('10SET');
  });

  it('returns one-way when the right venue cannot withdraw', () => {
    const result = assess(document({ rightNetworks: [network({ withdrawEnabled: false })] }));
    expect(result.verdict).toBe('one-way');
    expect(result.reasons).toContain('cannot_return_from_right');
  });

  it('returns blocked when no direction can move the asset', () => {
    const result = assess(
      document({
        leftNetworks: [network({ withdrawEnabled: false })],
        rightNetworks: [network({ withdrawEnabled: false })],
      }),
    );
    expect(result.verdict).toBe('blocked');
    expect(result.reasons).toContain('withdrawal_or_deposit_disabled');
  });

  it('returns blocked when the venues share no chain', () => {
    const result = assess(document({ rightNetworks: [network({ network: 'ERC20' })] }));
    expect(result.verdict).toBe('blocked');
    expect(result.reasons).toContain('no_shared_chain');
  });

  it('fails closed with unknown when a venue does not list the asset', () => {
    const result = assess(document({ rightCode: 'SOMETHING_ELSE' }));
    expect(result.verdict).toBe('unknown');
    expect(result.reasons).toContain('bitget_does_not_list_asset');
  });

  it('fails closed with unknown when a venue block is unavailable', () => {
    const result = assess(document({ rightOk: false }));
    expect(result.verdict).toBe('unknown');
    expect(result.reasons).toContain('transfer_metadata_venue_unavailable:bitget');
  });

  it('fails closed with unknown on a malformed document', () => {
    for (const raw of [null, undefined, 'nope', [], 3]) {
      const result = assess(raw);
      expect(result.verdict).toBe('unknown');
      expect(result.routes).toEqual([]);
      expect(result.reasons.length).toBeGreaterThan(0);
    }
  });

  it('fails closed with unknown when the venue pair is not exactly two venues', () => {
    const result = assess(document(), ['gateio']);
    expect(result.verdict).toBe('unknown');
    expect(result.reasons).toContain('transfer_metadata_requires_two_venues');
  });

  it('fails closed with unknown when a venue has no networks for the asset', () => {
    const result = assess(document({ leftNetworks: [] }));
    expect(result.verdict).toBe('unknown');
    expect(result.reasons.length).toBeGreaterThan(0);
  });

  it('never reports transferable when withdraw/deposit flags are absent', () => {
    const missingFlags = (): Record<string, unknown> => ({
      network: 'BEP20',
      nativeName: 'BNB Smart Chain (BEP20)',
    });
    const result = assess(
      document({ leftNetworks: [missingFlags()], rightNetworks: [missingFlags()] }),
    );
    expect(result.verdict).not.toBe('transferable');
  });
});
