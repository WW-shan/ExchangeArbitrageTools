import { describe, expect, it } from 'vitest';
import type { CurrencyMetadata } from '@arb/core';
import { assessDiscoveryAsset } from '../src/discovery-assets.js';

const RAVE = '0x17205fab260a7a6383a81452ce6315a39370db97';
const AI_GATE = '0xbda011d7f8ec00f66c1923b049b94c67d148d8b2';
const AI_WEEX = '0x4d7078ddd6ccfed2f85db5b7d3ff16828d378d48';

function currency(
  venueId: string,
  code: string,
  network: string,
  address?: string,
): CurrencyMetadata {
  return {
    venueId,
    code,
    networks: [
      {
        network,
        nativeName: network,
        ...(address === undefined ? {} : { address }),
        withdrawEnabled: true,
        depositEnabled: true,
        canArriveQuickly: false,
      },
    ],
  };
}

function currencies(
  left: CurrencyMetadata[],
  right: CurrencyMetadata[],
): ReadonlyMap<string, readonly CurrencyMetadata[]> {
  return new Map([
    ['gateio', left],
    ['weex', right],
  ]);
}

describe('discovery asset identity', () => {
  it('accepts the same contract across venues', () => {
    const result = assessDiscoveryAsset({
      symbol: 'RAVE',
      buyVenue: 'gateio',
      sellVenue: 'weex',
      currenciesByVenue: currencies(
        [currency('gateio', 'RAVE', 'ETH', RAVE)],
        [currency('weex', 'RAVE', 'ETH', RAVE)],
      ),
    });
    expect(result.status).toBe('same-asset');
  });

  it('rejects the same ticker when the contracts differ', () => {
    const result = assessDiscoveryAsset({
      symbol: 'AI',
      buyVenue: 'gateio',
      sellVenue: 'weex',
      currenciesByVenue: currencies(
        [currency('gateio', 'AI', 'BSC', AI_GATE)],
        [currency('weex', 'AI', 'ETH', AI_WEEX)],
      ),
    });
    expect(result.status).toBe('different-asset');
    expect(result.reason).toBe('no_shared_chain_and_address');
  });

  it('keeps missing contract metadata unknown instead of guessing', () => {
    const result = assessDiscoveryAsset({
      symbol: 'CC',
      buyVenue: 'gateio',
      sellVenue: 'weex',
      currenciesByVenue: currencies(
        [currency('gateio', 'CC', 'CC')],
        [currency('weex', 'CC', 'CC')],
      ),
    });
    expect(result.status).toBe('unknown');
  });
});
