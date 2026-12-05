import {
  Decimal,
  assessTransferability,
  type CurrencyMetadata,
  type CurrencyNetwork,
  type TransferabilityResult,
} from '@arb/core';

/**
 * Parse the public transfer-metadata document produced by
 * `scripts/ds-group-g-transfer-metadata.ts` into a `TransferabilityResult`.
 *
 * The producer captures per-venue currency networks from public CCXT
 * `fetchCurrencies()` calls, including `withdrawEnabled` / `depositEnabled`.
 * That is the only evidence this parser trusts. Anything missing, malformed or
 * unavailable resolves to `unknown`. A `transferable` verdict requires an
 * explicit true withdrawal flag on each side and an explicit true deposit flag
 * on the receiving side, on a shared chain with a matching contract.
 */
export function transferabilityFromMetadataDocument(input: {
  raw: unknown;
  venues: readonly string[];
  symbol: string;
}): TransferabilityResult {
  const symbol = input.symbol.trim().toUpperCase();
  const base = symbol.split('/')[0]?.trim().toUpperCase() ?? '';
  if (input.venues.length !== 2) {
    return unknownResult(symbol, 'transfer_metadata_requires_two_venues');
  }
  if (base === '') return unknownResult(symbol, 'transfer_metadata_symbol_missing');

  const container = asRecord(input.raw);
  const venueMap = asRecord(container?.venues);
  if (venueMap === null) return unknownResult(symbol, 'transfer_metadata_invalid_document');

  const [leftVenue, rightVenue] = input.venues as [string, string];
  const left = venueCurrencies(venueMap, leftVenue, base);
  if (!left.ok) return unknownResult(symbol, left.reason);
  const right = venueCurrencies(venueMap, rightVenue, base);
  if (!right.ok) return unknownResult(symbol, right.reason);

  // `assessTransferability` matches against currency codes, not pair symbols.
  return assessTransferability({
    symbol: base,
    leftVenue: leftVenue.trim().toLowerCase(),
    rightVenue: rightVenue.trim().toLowerCase(),
    left: left.currencies,
    right: right.currencies,
  });
}

function unknownResult(symbol: string, reason: string): TransferabilityResult {
  return { symbol, verdict: 'unknown', reasons: [reason], routes: [] };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function venueCurrencies(
  venueMap: Record<string, unknown>,
  venueId: string,
  base: string,
): { ok: true; currencies: CurrencyMetadata[] } | { ok: false; reason: string } {
  const normalizedVenue = venueId.trim().toLowerCase();
  const entryKey = Object.keys(venueMap).find(
    (key) => key.trim().toLowerCase() === normalizedVenue,
  );
  const venueBlock = entryKey === undefined ? null : asRecord(venueMap[entryKey]);
  if (venueBlock === null) {
    return { ok: false, reason: `transfer_metadata_missing_venue:${normalizedVenue}` };
  }
  if (venueBlock.ok !== true) {
    return { ok: false, reason: `transfer_metadata_venue_unavailable:${normalizedVenue}` };
  }
  const selected = asRecord(venueBlock.selected);
  if (selected === null) {
    return { ok: false, reason: `${normalizedVenue}_does_not_list_asset` };
  }
  const currencyKey = Object.keys(selected)
    .sort()
    .find((key) => {
      if (key.trim().toUpperCase() === base) return true;
      const currency = asRecord(selected[key]);
      const code = typeof currency?.code === 'string' ? currency.code.trim().toUpperCase() : '';
      return code === base;
    });
  if (currencyKey === undefined) {
    return { ok: false, reason: `${normalizedVenue}_does_not_list_asset` };
  }
  const currency = asRecord(selected[currencyKey]);
  const rows = Array.isArray(currency?.networks) ? (currency.networks as unknown[]) : [];
  const networks: CurrencyNetwork[] = [];
  for (const row of rows) {
    const network = networkFrom(row);
    if (network !== null) networks.push(network);
  }
  if (networks.length === 0) {
    return { ok: false, reason: `${normalizedVenue}_networks_empty_or_unverified` };
  }
  return { ok: true, currencies: [{ venueId: normalizedVenue, code: base, networks }] };
}

function networkFrom(value: unknown): CurrencyNetwork | null {
  const row = asRecord(value);
  if (row === null) return null;
  const network = typeof row.network === 'string' ? row.network.trim() : '';
  if (network === '') return null;
  // Absent or non-boolean capability flags are not evidence of a working route.
  if (typeof row.withdrawEnabled !== 'boolean' || typeof row.depositEnabled !== 'boolean') {
    return null;
  }
  const nativeName =
    typeof row.nativeName === 'string' && row.nativeName.trim() !== ''
      ? row.nativeName.trim()
      : network;
  const withdrawFee = decimalOrUndefined(row.withdrawFee);
  const minWithdrawAmount = decimalOrUndefined(row.minWithdrawAmount);
  const minDepositAmount = decimalOrUndefined(row.minDepositAmount);
  return {
    network,
    nativeName,
    withdrawEnabled: row.withdrawEnabled,
    depositEnabled: row.depositEnabled,
    ...(withdrawFee === undefined ? {} : { withdrawFee }),
    ...(minWithdrawAmount === undefined ? {} : { minWithdrawAmount }),
    ...(minDepositAmount === undefined ? {} : { minDepositAmount }),
    ...(typeof row.estimatedArrivalMs === 'number' &&
    Number.isFinite(row.estimatedArrivalMs) &&
    row.estimatedArrivalMs >= 0
      ? { estimatedArrivalMs: row.estimatedArrivalMs }
      : {}),
    // Arrival speed is not captured by this producer; do not claim it.
    canArriveQuickly: false,
  };
}

function decimalOrUndefined(value: unknown): Decimal | undefined {
  if (value === null || value === undefined || value === '') return undefined;
  if (typeof value !== 'string' && typeof value !== 'number') return undefined;
  const parsed = new Decimal(String(value));
  return parsed.isFinite() && parsed.gte(0) ? parsed : undefined;
}
