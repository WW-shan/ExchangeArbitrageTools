import { describe, expect, it } from 'vitest';
import { inspectReplayAssetIdentity } from '../lib/replay-asset-identity.js';

const evidence = (chain: string, contract: string) => ({
  chain,
  contract,
  network: chain.toUpperCase(),
  currencyCode: 'AAA',
  source: 'public currency networks',
});

function metadata(contracts: readonly [string, string]) {
  return {
    markets: ['gateio', 'bitget'].map((venueId, index) => ({
      venueId,
      unifiedSymbol: 'AAA/USDT',
      contractEvidence: evidence('bsc', contracts[index]!),
    })),
  };
}

describe('strict replay asset identity', () => {
  it('requires the same chain and contract on every selected venue', () => {
    const valid = inspectReplayAssetIdentity(
      metadata(['0xabc', '0xabc']),
      ['bitget', 'gateio'],
      'AAA/USDT',
    );
    expect(valid.verified).toBe(true);
    expect(valid.chain).toBe('bsc');
    expect(valid.contract).toBe('0xabc');
    expect(valid.reasons).toEqual([]);

    const conflict = inspectReplayAssetIdentity(
      metadata(['0xabc', '0xdef']),
      ['bitget', 'gateio'],
      'AAA/USDT',
    );
    expect(conflict.verified).toBe(false);
    expect(conflict.reasons).toContain('contract_mismatch:gateio');
  });

  it('rejects placeholder contract identities even when both venues repeat them', () => {
    const placeholder = inspectReplayAssetIdentity(
      metadata(['UNKNOWN', 'UNKNOWN']),
      ['gateio', 'bitget'],
      'AAA/USDT',
    );
    expect(placeholder.verified).toBe(false);
    expect(placeholder.reasons).toContain('missing_contract_evidence:gateio');
  });

  it('fails closed when a venue or public contract evidence is missing', () => {
    const missingVenue = inspectReplayAssetIdentity(
      { markets: [] },
      ['gateio', 'bitget'],
      'AAA/USDT',
    );
    expect(missingVenue.verified).toBe(false);
    expect(missingVenue.reasons).toContain('missing_market:gateio');
    expect(missingVenue.reasons).toContain('missing_market:bitget');

    const missingEvidence = inspectReplayAssetIdentity(
      { markets: [{ venueId: 'gateio', unifiedSymbol: 'AAA/USDT' }] },
      ['gateio'],
      'AAA/USDT',
    );
    expect(missingEvidence.verified).toBe(false);
    expect(missingEvidence.reasons).toContain('missing_contract_evidence:gateio');
  });
});
