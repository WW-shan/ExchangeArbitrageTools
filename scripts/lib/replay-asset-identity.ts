import { isUsableAddress, normalizeAddress, normalizeChain } from '@arb/core';

export interface ReplayAssetIdentityResult {
  symbol: string;
  verified: boolean;
  chain: string | null;
  contract: string | null;
  reasons: string[];
}

/**
 * Ticker equality alone is not cross-venue asset identity. This inspects the
 * public currency-network evidence captured alongside the market metadata.
 * It does not assert transfer availability or exchange account permissions.
 */
export function inspectReplayAssetIdentity(
  raw: unknown,
  venues: readonly string[],
  symbol: string,
): ReplayAssetIdentityResult {
  const normalizedSymbol = symbol.trim().toUpperCase();
  const normalizedVenues = [
    ...new Set(venues.map((venue) => venue.trim().toLowerCase()).filter(Boolean)),
  ].sort();
  const container =
    typeof raw === 'object' && raw !== null && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};
  const rows = Array.isArray(container.markets) ? container.markets : [];
  const byVenue = new Map<string, Record<string, unknown>>();
  for (const row of rows) {
    if (typeof row !== 'object' || row === null || Array.isArray(row)) continue;
    const market = row as Record<string, unknown>;
    const venueId = String(market.venueId ?? '')
      .trim()
      .toLowerCase();
    if (
      String(market.unifiedSymbol ?? '')
        .trim()
        .toUpperCase() !== normalizedSymbol
    )
      continue;
    if (byVenue.has(venueId)) {
      byVenue.set(venueId, { venueId, duplicate: true });
    } else {
      byVenue.set(venueId, market);
    }
  }
  const reasons: string[] = [];
  let expectedChain: string | null = null;
  let expectedContract: string | null = null;
  for (const venueId of normalizedVenues) {
    const market = byVenue.get(venueId);
    if (market === undefined) {
      reasons.push(`missing_market:${venueId}`);
      continue;
    }
    if (market.duplicate === true) {
      reasons.push(`duplicate_market:${venueId}`);
      continue;
    }
    const rawEvidence = market.contractEvidence;
    if (typeof rawEvidence !== 'object' || rawEvidence === null || Array.isArray(rawEvidence)) {
      reasons.push(`missing_contract_evidence:${venueId}`);
      continue;
    }
    const evidence = rawEvidence as Record<string, unknown>;
    const rawContract = String(evidence.contract ?? '').trim();
    const chain = normalizeChain(String(evidence.chain ?? ''));
    const contract = normalizeAddress(rawContract, chain);
    if (
      chain.trim() === '' ||
      chain === 'unknown' ||
      !isUsableAddress(rawContract) ||
      contract.trim() === '' ||
      contract === 'unknown' ||
      contract === 'null'
    ) {
      reasons.push(`missing_contract_evidence:${venueId}`);
      continue;
    }
    if (expectedChain === null && expectedContract === null) {
      expectedChain = chain;
      expectedContract = contract;
    } else if (chain !== expectedChain) {
      reasons.push(`chain_mismatch:${venueId}`);
    } else if (contract !== expectedContract) {
      reasons.push(`contract_mismatch:${venueId}`);
    }
  }
  if (normalizedVenues.length < 2) reasons.push('fewer_than_two_venues');
  if (expectedChain === null || expectedContract === null) reasons.push('identity_unavailable');
  return {
    symbol: normalizedSymbol,
    verified: reasons.length === 0,
    chain: expectedChain,
    contract: expectedContract,
    reasons,
  };
}
