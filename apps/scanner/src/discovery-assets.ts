import { matchAssetAcrossVenues, type AssetMatchKind, type CurrencyMetadata } from '@arb/core';

export interface DiscoveryAssetAssessment {
  status: AssetMatchKind;
  reason: string;
}

export function assessDiscoveryAsset(input: {
  symbol: string;
  buyVenue: string;
  sellVenue: string;
  currenciesByVenue: ReadonlyMap<string, readonly CurrencyMetadata[]>;
}): DiscoveryAssetAssessment {
  const result = matchAssetAcrossVenues({
    symbol: input.symbol,
    left: input.currenciesByVenue.get(input.buyVenue) ?? [],
    right: input.currenciesByVenue.get(input.sellVenue) ?? [],
  });
  return {
    status: result.kind,
    reason:
      result.kind === 'same-asset' ? 'shared_chain_and_address' : (result.reasons[0] ?? 'unknown'),
  };
}
