import { Decimal, normalizeAddress, normalizeChain } from '@arb/core';
import { stepFromCcxt } from '@arb/venues-cex';

const UNKNOWN = 'UNKNOWN' as const;
const REQUIRED_MARKET_FIELDS = [
  'priceStep',
  'amountStep',
  'minAmount',
  'minNotional',
  'feeTakerBps',
  'makerFeeBps',
] as const;

type UnknownableDecimal = string | typeof UNKNOWN;

export type FeeBpsValue = UnknownableDecimal;

export interface CapturedFeeLayer {
  makerBps: FeeBpsValue;
  takerBps: FeeBpsValue;
}

export interface FeeOverrideInput {
  makerBps?: Readonly<Record<string, string>>;
  takerBps?: Readonly<Record<string, string>>;
}

export interface ExchangeSymbolAlias {
  venueId: string;
  exchangeSymbol: string;
  unifiedSymbol: string;
}

export interface CcxtMarketLike {
  id?: string;
  symbol?: string;
  base?: string | null;
  quote?: string | null;
  active?: boolean | null;
  precision?: {
    price?: unknown;
    amount?: unknown;
  } | null;
  limits?: {
    amount?: { min?: unknown } | null;
    cost?: { min?: unknown } | null;
  } | null;
  maker?: unknown;
  taker?: unknown;
}

export interface CcxtNetworkLike {
  id?: string;
  network?: string;
  address?: unknown;
  info?: unknown;
}

export interface CcxtCurrencyLike {
  code?: string;
  id?: string;
  networks?: Record<string, CcxtNetworkLike> | null;
}

export interface VenueMarketCaptureInput {
  precisionMode?: number;
  markets: readonly CcxtMarketLike[];
  currencies: readonly CcxtCurrencyLike[];
}

export interface ContractEvidence {
  chain: string;
  contract: string;
  network: string;
  currencyCode: string;
  source: string;
}

export interface AssetIdentityRequest {
  unifiedSymbol: string;
  chain: string;
  contract: string;
}

export interface CapturedMarketMetadata {
  venueId: string;
  marketId: string | null;
  exchangeSymbol: string;
  unifiedSymbol: string;
  base: string;
  exchangeBase: string;
  quote: string;
  active: boolean;
  pricePrecision: number | typeof UNKNOWN;
  amountPrecision: number | typeof UNKNOWN;
  priceStep: UnknownableDecimal;
  amountStep: UnknownableDecimal;
  minAmount: UnknownableDecimal;
  minNotional: UnknownableDecimal;
  feeTakerBps: UnknownableDecimal;
  makerFeeBps: UnknownableDecimal;
  feeProvenance: 'ccxt' | typeof UNKNOWN;
  publicFees: CapturedFeeLayer;
  accountFees: {
    makerBps: string | null;
    takerBps: string | null;
  };
  effectiveFees: CapturedFeeLayer;
  contractEvidence: ContractEvidence | null;
  issues: string[];
}

export interface ExcludedMarket {
  venueId: string;
  exchangeSymbol: string;
  unifiedSymbol: string;
  reason: string;
}

export interface CapturedAssetIdentity {
  unifiedSymbol: string;
  chain: string | typeof UNKNOWN;
  contract: string | typeof UNKNOWN;
  status: 'VERIFIED' | 'UNKNOWN' | 'CONFLICT';
  evidence: ContractEvidence[];
  source: string;
}

export interface MarketMetadataCaptureBundle {
  schemaVersion: 1;
  generatedAt: string;
  source: 'ccxt_load_markets_public';
  proxyUrl: string;
  requestedSymbols: readonly string[] | 'all';
  aliases: Array<
    ExchangeSymbolAlias & {
      chain: string | typeof UNKNOWN;
      contract: string | typeof UNKNOWN;
      evidence: ContractEvidence[];
      source: string;
    }
  >;
  markets: CapturedMarketMetadata[];
  excludedMarkets: ExcludedMarket[];
  assetIdentities: CapturedAssetIdentity[];
  identityRequests: AssetIdentityRequest[];
  feeOverrides: {
    source: 'cli';
    makerBps: Record<string, string>;
    takerBps: Record<string, string>;
  };
  validation: {
    canBacktest: boolean;
    failures: string[];
  };
}

function normalizedVenue(value: string): string {
  return value.trim().toLowerCase();
}

function normalizeSymbol(value: string, label: string): string {
  const symbol = value.trim().toUpperCase();
  if (symbol === '' || !symbol.includes('/')) throw new Error(`${label} must be a pair`);
  return symbol;
}

export function parseExchangeSymbolAliases(
  rawValues: readonly string[],
  allowedVenues: readonly string[],
): ExchangeSymbolAlias[] {
  const venues = new Set(allowedVenues.map(normalizedVenue).filter(Boolean));
  const aliases: ExchangeSymbolAlias[] = [];
  const seen = new Set<string>();
  for (const rawValue of rawValues) {
    for (const entry of rawValue.split(',')) {
      const text = entry.trim();
      if (text === '') continue;
      const colon = text.indexOf(':');
      const equals = text.indexOf('=', colon + 1);
      if (colon <= 0 || equals <= colon + 1 || equals === text.length - 1) {
        throw new Error(`invalid alias ${text}; expected venue:EXCHANGE_SYMBOL=UNIFIED_SYMBOL`);
      }
      const venueId = normalizedVenue(text.slice(0, colon));
      if (!venues.has(venueId)) throw new Error(`unknown alias venue: ${venueId}`);
      const exchangeSymbol = normalizeSymbol(
        text.slice(colon + 1, equals),
        `alias ${text} exchange symbol`,
      );
      const unifiedSymbol = normalizeSymbol(text.slice(equals + 1), `alias ${text} unified symbol`);
      const key = `${venueId}|${exchangeSymbol}`;
      if (seen.has(key)) throw new Error(`duplicate alias for ${venueId}:${exchangeSymbol}`);
      seen.add(key);
      aliases.push({ venueId, exchangeSymbol, unifiedSymbol });
    }
  }
  return aliases;
}

export function parseAssetIdentityRequests(rawValues: readonly string[]): AssetIdentityRequest[] {
  const requests: AssetIdentityRequest[] = [];
  const seen = new Set<string>();
  for (const rawValue of rawValues) {
    for (const entry of rawValue.split(',')) {
      const text = entry.trim();
      if (text === '') continue;
      const equals = text.indexOf('=');
      if (equals <= 0 || equals === text.length - 1) {
        throw new Error(`invalid identity ${text}; expected SYMBOL=chain:contract`);
      }
      const unifiedSymbol = normalizeSymbol(text.slice(0, equals), `identity ${text} symbol`);
      const identity = text.slice(equals + 1).trim();
      const colon = identity.indexOf(':');
      if (colon <= 0 || colon === identity.length - 1) {
        throw new Error(`invalid identity ${text}; expected SYMBOL=chain:contract`);
      }
      const chain = normalizeChain(identity.slice(0, colon));
      const contract = normalizeAddress(identity.slice(colon + 1), chain);
      if (chain === '' || contract === '') {
        throw new Error(`invalid identity ${text}; expected SYMBOL=chain:contract`);
      }
      if (seen.has(unifiedSymbol)) {
        throw new Error(`duplicate identity request for ${unifiedSymbol}`);
      }
      seen.add(unifiedSymbol);
      requests.push({ unifiedSymbol, chain, contract });
    }
  }
  return requests.sort((left, right) => left.unifiedSymbol.localeCompare(right.unifiedSymbol));
}

export function parseVenueFeeBps(
  rawValues: readonly string[],
  allowedVenues: readonly string[],
  label: string,
): Record<string, string> {
  const venues = new Set(allowedVenues.map(normalizedVenue).filter(Boolean));
  const result: Record<string, string> = {};
  for (const rawValue of rawValues) {
    for (const entry of rawValue.split(',')) {
      const text = entry.trim();
      if (text === '') continue;
      const equals = text.indexOf('=');
      if (equals <= 0 || equals === text.length - 1) {
        throw new Error(`invalid ${label} entry ${text}; expected venue=non-negative-bps`);
      }
      const venueId = normalizedVenue(text.slice(0, equals));
      if (!venues.has(venueId)) throw new Error(`unknown ${label} venue: ${venueId}`);
      if (result[venueId] !== undefined) {
        throw new Error(`duplicate ${label} entry for venue ${venueId}`);
      }
      const parsed = decimalOrUndefined(text.slice(equals + 1));
      if (parsed === undefined || parsed.lt(0)) {
        throw new Error(`invalid ${label} entry ${text}; expected venue=non-negative-bps`);
      }
      result[venueId] = parsed.toFixed();
    }
  }
  return Object.fromEntries(
    Object.entries(result).sort(([left], [right]) => left.localeCompare(right)),
  );
}

export function parseExchangeSymbolAllowlist(
  rawValues: readonly string[],
  allowedVenues: readonly string[],
): Map<string, Set<string>> {
  const venues = new Set(allowedVenues.map(normalizedVenue).filter(Boolean));
  const result = new Map<string, Set<string>>();
  for (const rawValue of rawValues) {
    for (const entry of rawValue.split(',')) {
      const text = entry.trim();
      if (text === '') continue;
      const equals = text.indexOf('=');
      if (equals <= 0 || equals === text.length - 1) {
        throw new Error(`invalid exchange symbol entry ${text}; expected venue=EXCHANGE_SYMBOL`);
      }
      const venueId = normalizedVenue(text.slice(0, equals));
      if (!venues.has(venueId)) throw new Error(`unknown exchange-symbol venue: ${venueId}`);
      if (result.has(venueId)) {
        throw new Error(`duplicate --exchange-symbols entry for venue ${venueId}`);
      }
      const symbols = text
        .slice(equals + 1)
        .split('+')
        .map((value) => normalizeSymbol(value, `--exchange-symbols ${venueId}`));
      result.set(venueId, new Set(symbols));
    }
  }
  return result;
}

export function exchangeSymbolAllowlistRecord(
  allowlist: ReadonlyMap<string, ReadonlySet<string>>,
): Record<string, string[]> {
  return Object.fromEntries(
    [...allowlist.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([venueId, symbols]) => [venueId, [...symbols].sort()]),
  );
}

/**
 * Applies explicit exchange-symbol aliases after target discovery.
 *
 * If an explicit alias creates the same venue/unified-symbol market as an
 * unaliased listing, only the aliased listing survives. This is what keeps a
 * different Gate HOLD asset out of a Gate HOLDSTATION -> HOLD alias set.
 */
export function applyExchangeSymbolAliasesToTargets<
  T extends {
    market: { venueId: string; exchangeSymbol: string; unifiedSymbol: string };
  },
>(targets: readonly T[], aliases: readonly ExchangeSymbolAlias[]): T[] {
  const aliasMap = new Map(
    aliases.map((alias) => [
      `${normalizedVenue(alias.venueId)}|${alias.exchangeSymbol.trim().toUpperCase()}`,
      alias,
    ]),
  );
  const matchedAliases = new Set<string>();
  const rewritten = targets.map((target) => {
    const venueId = normalizedVenue(target.market.venueId);
    const exchangeSymbol = target.market.exchangeSymbol.trim().toUpperCase();
    const alias = aliasMap.get(`${venueId}|${exchangeSymbol}`);
    if (alias === undefined) return { target, aliased: false };
    matchedAliases.add(`${venueId}|${exchangeSymbol}`);
    return {
      target: {
        ...target,
        market: {
          ...target.market,
          unifiedSymbol: alias.unifiedSymbol,
        },
      },
      aliased: true,
    };
  });
  for (const alias of aliases) {
    const key = `${normalizedVenue(alias.venueId)}|${alias.exchangeSymbol.trim().toUpperCase()}`;
    if (!matchedAliases.has(key)) {
      throw new Error(`alias target market not found: ${alias.venueId}:${alias.exchangeSymbol}`);
    }
  }

  const groups = new Map<string, Array<{ target: T; aliased: boolean }>>();
  for (const entry of rewritten) {
    const key = `${normalizedVenue(entry.target.market.venueId)}|${entry.target.market.unifiedSymbol
      .trim()
      .toUpperCase()}`;
    const group = groups.get(key) ?? [];
    group.push(entry);
    groups.set(key, group);
  }
  const keep = new Set<T>();
  for (const group of groups.values()) {
    if (group.length === 1) {
      keep.add(group[0]!.target);
      continue;
    }
    const aliased = group.filter((entry) => entry.aliased);
    if (aliased.length > 1) {
      throw new Error(
        `multiple explicit aliases resolve to ${group[0]!.target.market.venueId}:${group[0]!.target.market.unifiedSymbol}`,
      );
    }
    if (aliased.length === 1) keep.add(aliased[0]!.target);
  }
  return targets.filter((target) => {
    const rewrittenEntry = rewritten.find((entry) => entry.target === target);
    return rewrittenEntry !== undefined && keep.has(rewrittenEntry.target);
  });
}

function decimalOrUndefined(value: unknown): Decimal | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  try {
    const parsed = new Decimal(String(value));
    return parsed.isFinite() ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function decimalField(value: Decimal | undefined): UnknownableDecimal {
  return value === undefined || !value.isFinite() ? UNKNOWN : value.toFixed();
}

function recordOrUndefined(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function contractFromCurrency(
  currency: CcxtCurrencyLike | undefined,
  venueId: string,
  requested?: Pick<AssetIdentityRequest, 'chain' | 'contract'>,
): ContractEvidence | null {
  if (currency?.networks === undefined || currency.networks === null) return null;
  const currencyCode = String(currency.code ?? currency.id ?? '')
    .trim()
    .toUpperCase();
  const wantedChain = normalizeChain(requested?.chain ?? 'bsc');
  const wantedContract =
    requested === undefined ? null : normalizeAddress(requested.contract, wantedChain);
  for (const [networkKey, network] of Object.entries(currency.networks)) {
    const info = recordOrUndefined(network.info);
    const chainCandidates = [info?.['chain'], network.network, network.id, networkKey];
    const normalizedChains = chainCandidates
      .filter((value): value is string => typeof value === 'string' && value.trim() !== '')
      .map(normalizeChain);
    if (!normalizedChains.includes(wantedChain)) continue;
    const candidates = [
      network.address,
      info?.['addr'],
      info?.['address'],
      info?.['contractAddress'],
    ];
    for (const candidate of candidates) {
      if (typeof candidate !== 'string') continue;
      const contract = normalizeAddress(candidate, wantedChain);
      if (!/^0x[0-9a-f]{40}$/.test(contract)) continue;
      if (wantedContract !== null && contract !== wantedContract) continue;
      return {
        chain: wantedChain,
        contract,
        network: String(info?.['chain'] ?? network.network ?? networkKey),
        currencyCode,
        source: `ccxt:${venueId}:currencies[${currencyCode}].networks[${networkKey}].info`,
      };
    }
  }
  return null;
}

function captureOneMarket(input: {
  venueId: string;
  market: CcxtMarketLike;
  unifiedSymbol: string;
  precisionMode?: number;
  currency?: CcxtCurrencyLike;
  identity?: AssetIdentityRequest;
  feeOverrides?: { makerBps?: string; takerBps?: string };
}): CapturedMarketMetadata {
  const market = input.market;
  const exchangeSymbol = String(market.symbol ?? '')
    .trim()
    .toUpperCase();
  const exchangeBase = String(market.base ?? '').trim();
  const quote = String(market.quote ?? '')
    .trim()
    .toUpperCase();
  const priceStep = stepFromCcxt(market.precision?.price, input.precisionMode);
  const amountStep = stepFromCcxt(market.precision?.amount, input.precisionMode);
  const minAmount = decimalOrUndefined(market.limits?.amount?.min);
  const minNotional = decimalOrUndefined(market.limits?.cost?.min);
  const makerRate = decimalOrUndefined(market.maker);
  const takerRate = decimalOrUndefined(market.taker);
  const makerFeeBps = makerRate?.mul(10_000);
  const takerFeeBps = takerRate?.mul(10_000);
  const accountMakerFeeBps =
    input.feeOverrides?.makerBps === undefined
      ? undefined
      : new Decimal(input.feeOverrides.makerBps);
  const accountTakerFeeBps =
    input.feeOverrides?.takerBps === undefined
      ? undefined
      : new Decimal(input.feeOverrides.takerBps);
  const effectiveMakerFeeBps = accountMakerFeeBps ?? makerFeeBps;
  const effectiveTakerFeeBps = accountTakerFeeBps ?? takerFeeBps;
  const issues: string[] = [];
  const publicFees: CapturedFeeLayer = {
    makerBps: decimalField(makerFeeBps),
    takerBps: decimalField(takerFeeBps),
  };
  const effectiveFees: CapturedFeeLayer = {
    makerBps: decimalField(effectiveMakerFeeBps),
    takerBps: decimalField(effectiveTakerFeeBps),
  };
  const values = {
    priceStep: decimalField(priceStep),
    amountStep: decimalField(amountStep),
    minAmount: decimalField(minAmount),
    minNotional: decimalField(minNotional),
    feeTakerBps: publicFees.takerBps,
    makerFeeBps: publicFees.makerBps,
  };
  for (const field of REQUIRED_MARKET_FIELDS) {
    if (values[field] === UNKNOWN) issues.push(`missing_${field}`);
  }
  const contractEvidence = contractFromCurrency(input.currency, input.venueId, input.identity);
  if (input.identity !== undefined && contractEvidence === null) {
    issues.push('missing_requested_contract_evidence');
  }
  return {
    venueId: normalizedVenue(input.venueId),
    marketId: market.id === undefined ? null : String(market.id),
    exchangeSymbol,
    unifiedSymbol: input.unifiedSymbol,
    base: input.unifiedSymbol.slice(0, input.unifiedSymbol.indexOf('/')),
    exchangeBase,
    quote,
    active: market.active !== false,
    pricePrecision: priceStep === undefined ? UNKNOWN : Math.min(30, priceStep.decimalPlaces()),
    amountPrecision: amountStep === undefined ? UNKNOWN : Math.min(30, amountStep.decimalPlaces()),
    ...values,
    feeProvenance: makerFeeBps !== undefined && takerFeeBps !== undefined ? 'ccxt' : UNKNOWN,
    publicFees,
    accountFees: {
      makerBps: accountMakerFeeBps?.toFixed() ?? null,
      takerBps: accountTakerFeeBps?.toFixed() ?? null,
    },
    effectiveFees,
    contractEvidence,
    issues,
  };
}

export function buildMarketMetadataCapture(input: {
  generatedAt: string;
  proxyUrl: string;
  venues: Readonly<Record<string, VenueMarketCaptureInput>>;
  requestedSymbols: readonly string[] | 'all';
  aliases: readonly ExchangeSymbolAlias[];
  identityRequests?: readonly AssetIdentityRequest[];
  feeOverrides?: FeeOverrideInput;
}): MarketMetadataCaptureBundle {
  const normalizeFeeOverrides = (
    raw: Readonly<Record<string, string>> | undefined,
    label: string,
  ): Record<string, string> => {
    const normalized: Record<string, string> = {};
    for (const [rawVenueId, rawValue] of Object.entries(raw ?? {})) {
      const venueId = normalizedVenue(rawVenueId);
      if (input.venues[venueId] === undefined) {
        throw new Error(`unknown ${label} venue: ${rawVenueId}`);
      }
      if (normalized[venueId] !== undefined) {
        throw new Error(`duplicate ${label} entry for venue ${venueId}`);
      }
      const parsed = decimalOrUndefined(rawValue);
      if (parsed === undefined || parsed.lt(0)) {
        throw new Error(`invalid ${label} for ${rawVenueId}: ${rawValue}`);
      }
      normalized[venueId] = parsed.toFixed();
    }
    return Object.fromEntries(
      Object.entries(normalized).sort(([left], [right]) => left.localeCompare(right)),
    );
  };
  const feeOverrides = {
    makerBps: normalizeFeeOverrides(input.feeOverrides?.makerBps, 'maker fee'),
    takerBps: normalizeFeeOverrides(input.feeOverrides?.takerBps, 'taker fee'),
  };
  const requested =
    input.requestedSymbols === 'all'
      ? 'all'
      : [
          ...new Set(
            input.requestedSymbols.map((symbol) => normalizeSymbol(symbol, 'requested symbol')),
          ),
        ].sort();
  const requestedSet = requested === 'all' ? null : new Set(requested);
  const identityRequests = (input.identityRequests ?? []).map((request) => {
    const unifiedSymbol = normalizeSymbol(request.unifiedSymbol, 'identity request symbol');
    const chain = normalizeChain(request.chain);
    const contract = normalizeAddress(request.contract, chain);
    if (chain === '' || contract === '') {
      throw new Error(`invalid identity request for ${unifiedSymbol}`);
    }
    if (requestedSet !== null && !requestedSet.has(unifiedSymbol)) {
      throw new Error(`identity request symbol is not requested: ${unifiedSymbol}`);
    }
    return { unifiedSymbol, chain, contract };
  });
  const identityRequestBySymbol = new Map<string, AssetIdentityRequest>();
  for (const request of identityRequests) {
    if (identityRequestBySymbol.has(request.unifiedSymbol)) {
      throw new Error(`duplicate identity request for ${request.unifiedSymbol}`);
    }
    identityRequestBySymbol.set(request.unifiedSymbol, request);
  }
  const aliasesByExact = new Map(
    input.aliases.map((alias) => [
      `${normalizedVenue(alias.venueId)}|${alias.exchangeSymbol.trim().toUpperCase()}`,
      alias,
    ]),
  );
  const aliasesByUnified = new Map<string, ExchangeSymbolAlias[]>();
  for (const alias of input.aliases) {
    const key = `${normalizedVenue(alias.venueId)}|${alias.unifiedSymbol.toUpperCase()}`;
    const entries = aliasesByUnified.get(key) ?? [];
    entries.push(alias);
    aliasesByUnified.set(key, entries);
  }

  const markets: CapturedMarketMetadata[] = [];
  const excludedMarkets: ExcludedMarket[] = [];
  const failures: string[] = [];
  const selectedAliases = new Set<string>();
  for (const [venueIdRaw, venue] of Object.entries(input.venues)) {
    const venueId = normalizedVenue(venueIdRaw);
    const currenciesByCode = new Map(
      venue.currencies.map((currency) => [
        String(currency.code ?? currency.id ?? '')
          .trim()
          .toUpperCase(),
        currency,
      ]),
    );
    const groups = new Map<
      string,
      Array<{ market: CcxtMarketLike; exchangeSymbol: string; naturalUnified: string }>
    >();
    for (const market of venue.markets) {
      const exchangeSymbol = String(market.symbol ?? '')
        .trim()
        .toUpperCase();
      if (exchangeSymbol === '' || !exchangeSymbol.includes('/')) continue;
      const exchangeBase = String(market.base ?? '')
        .trim()
        .toUpperCase();
      const quote = String(market.quote ?? '')
        .trim()
        .toUpperCase();
      const naturalUnified = `${exchangeBase}/${quote}`;
      const alias = aliasesByExact.get(`${venueId}|${exchangeSymbol}`);
      const unifiedSymbol = alias?.unifiedSymbol ?? naturalUnified;
      if (requestedSet !== null && !requestedSet.has(unifiedSymbol)) continue;
      const key = unifiedSymbol;
      const entries = groups.get(key) ?? [];
      entries.push({ market, exchangeSymbol, naturalUnified });
      groups.set(key, entries);
    }
    for (const [unifiedSymbol, candidates] of groups.entries()) {
      const explicitAliases = aliasesByUnified.get(`${venueId}|${unifiedSymbol}`) ?? [];
      let selected = candidates;
      if (explicitAliases.length > 0) {
        const explicitSymbols = new Set(
          explicitAliases.map((alias) => alias.exchangeSymbol.toUpperCase()),
        );
        selected = candidates.filter((candidate) => explicitSymbols.has(candidate.exchangeSymbol));
        for (const candidate of candidates) {
          if (selected.includes(candidate)) continue;
          excludedMarkets.push({
            venueId,
            exchangeSymbol: candidate.exchangeSymbol,
            unifiedSymbol,
            reason: 'explicit_alias_controls_unified_symbol',
          });
        }
      } else {
        const exact = candidates.filter((candidate) => candidate.exchangeSymbol === unifiedSymbol);
        if (exact.length === 1) selected = exact;
        else if (candidates.length === 1) selected = candidates;
        else {
          failures.push(`ambiguous_exchange_symbol:${venueId}:${unifiedSymbol}`);
          selected = [];
        }
        for (const candidate of candidates) {
          if (selected.includes(candidate)) continue;
          excludedMarkets.push({
            venueId,
            exchangeSymbol: candidate.exchangeSymbol,
            unifiedSymbol,
            reason: 'not_selected_exchange_symbol',
          });
        }
      }
      for (const candidate of selected) {
        const alias = aliasesByExact.get(`${venueId}|${candidate.exchangeSymbol}`);
        if (alias !== undefined) selectedAliases.add(`${venueId}|${candidate.exchangeSymbol}`);
        const exchangeBase = String(candidate.market.base ?? '')
          .trim()
          .toUpperCase();
        const captured = captureOneMarket({
          venueId,
          market: candidate.market,
          unifiedSymbol,
          ...(venue.precisionMode === undefined ? {} : { precisionMode: venue.precisionMode }),
          ...(currenciesByCode.has(exchangeBase)
            ? { currency: currenciesByCode.get(exchangeBase)! }
            : {}),
          ...(identityRequestBySymbol.has(unifiedSymbol)
            ? { identity: identityRequestBySymbol.get(unifiedSymbol)! }
            : {}),
          ...(feeOverrides.makerBps[venueId] === undefined &&
          feeOverrides.takerBps[venueId] === undefined
            ? {}
            : {
                feeOverrides: {
                  ...(feeOverrides.makerBps[venueId] === undefined
                    ? {}
                    : { makerBps: feeOverrides.makerBps[venueId]! }),
                  ...(feeOverrides.takerBps[venueId] === undefined
                    ? {}
                    : { takerBps: feeOverrides.takerBps[venueId]! }),
                },
              }),
        });
        markets.push(captured);
        failures.push(
          ...captured.issues.map(
            (issue) => `market_metadata:${venueId}:${captured.exchangeSymbol}:${issue}`,
          ),
        );
      }
    }
  }
  for (const alias of input.aliases) {
    if (!selectedAliases.has(`${normalizedVenue(alias.venueId)}|${alias.exchangeSymbol}`)) {
      failures.push(`alias_target_not_found:${alias.venueId}:${alias.exchangeSymbol}`);
    }
  }
  if (requested !== 'all') {
    for (const symbol of requested) {
      if (!markets.some((market) => market.unifiedSymbol === symbol)) {
        failures.push(`requested_symbol_not_found:${symbol}`);
      }
    }
  }

  const aliasIdentitySymbols = input.aliases.map((alias) => alias.unifiedSymbol);
  const identitySymbols = [
    ...new Set([
      ...aliasIdentitySymbols,
      ...identityRequests.map((request) => request.unifiedSymbol),
    ]),
  ].sort();
  if (requested !== 'all') {
    for (const symbol of requested) {
      if (
        !identityRequestBySymbol.has(symbol) &&
        !aliasIdentitySymbols.some((aliasSymbol) => aliasSymbol === symbol)
      ) {
        failures.push(`asset_identity_request_missing:${symbol}`);
      }
    }
  }
  const assetIdentities: CapturedAssetIdentity[] = identitySymbols.map((unifiedSymbol) => {
    const related = markets.filter((market) => market.unifiedSymbol === unifiedSymbol);
    const request = identityRequestBySymbol.get(unifiedSymbol);
    const evidence = related
      .map((market) => market.contractEvidence)
      .filter((value): value is ContractEvidence => value !== null);
    if (related.length === 0) {
      failures.push(`identity_market_missing:${unifiedSymbol}`);
      return {
        unifiedSymbol,
        chain: UNKNOWN,
        contract: UNKNOWN,
        status: 'UNKNOWN',
        evidence: [],
        source: 'ccxt currency networks',
      };
    }
    const missingVenues = Object.keys(input.venues)
      .map(normalizedVenue)
      .filter((venueId) => !related.some((market) => market.venueId === venueId));
    if (missingVenues.length > 0) {
      failures.push(
        `identity_venue_evidence_missing:${unifiedSymbol}:${missingVenues.sort().join('+')}`,
      );
    }
    if (request !== undefined) {
      for (const market of related) {
        const marketEvidence = market.contractEvidence;
        if (
          marketEvidence === null ||
          marketEvidence.chain !== request.chain ||
          marketEvidence.contract !== request.contract
        ) {
          failures.push(
            `identity_evidence_mismatch:${unifiedSymbol}:${market.venueId}:${marketEvidence?.chain ?? UNKNOWN}:${marketEvidence?.contract ?? UNKNOWN}`,
          );
        }
      }
      const mismatch = related.some(
        (market) =>
          market.contractEvidence === null ||
          market.contractEvidence.chain !== request.chain ||
          market.contractEvidence.contract !== request.contract,
      );
      if (mismatch || missingVenues.length > 0) {
        return {
          unifiedSymbol,
          chain: request.chain,
          contract: request.contract,
          status: 'UNKNOWN',
          evidence,
          source: 'explicit identity request; incomplete venue evidence',
        };
      }
      return {
        unifiedSymbol,
        chain: request.chain,
        contract: request.contract,
        status: 'VERIFIED',
        evidence,
        source: 'ccxt:loadMarkets:currencies[].networks[].info (explicit chain+contract)',
      };
    }
    const contracts = new Set(
      related
        .map((market) => market.contractEvidence?.contract)
        .filter((value): value is string => value !== undefined),
    );
    if (related.some((market) => market.contractEvidence === null)) {
      failures.push(`missing_contract_evidence:${unifiedSymbol}`);
      return {
        unifiedSymbol,
        chain: UNKNOWN,
        contract: UNKNOWN,
        status: 'UNKNOWN',
        evidence,
        source: 'ccxt currency networks',
      };
    }
    if (contracts.size !== 1) {
      failures.push(`conflicting_contract_evidence:${unifiedSymbol}`);
      return {
        unifiedSymbol,
        chain: UNKNOWN,
        contract: UNKNOWN,
        status: 'CONFLICT',
        evidence,
        source: 'ccxt currency networks',
      };
    }
    const chains = new Set(evidence.map((item) => item.chain));
    if (chains.size !== 1) {
      failures.push(`conflicting_chain_evidence:${unifiedSymbol}`);
      return {
        unifiedSymbol,
        chain: UNKNOWN,
        contract: UNKNOWN,
        status: 'CONFLICT',
        evidence,
        source: 'ccxt currency networks',
      };
    }
    return {
      unifiedSymbol,
      chain: [...chains][0]!,
      contract: [...contracts][0]!,
      status: 'VERIFIED',
      evidence,
      source: 'ccxt:loadMarkets:currencies[].networks[].info',
    };
  });

  const identitiesBySymbol = new Map(
    assetIdentities.map((identity) => [identity.unifiedSymbol, identity]),
  );
  const aliases = input.aliases.map((alias) => {
    const identity = identitiesBySymbol.get(alias.unifiedSymbol);
    const exchangeBase = alias.exchangeSymbol.split('/')[0]!.toUpperCase();
    const relatedEvidence =
      identity?.evidence.filter((evidence) => evidence.currencyCode === exchangeBase) ?? [];
    return {
      ...alias,
      chain: identity?.chain ?? UNKNOWN,
      contract: identity?.contract ?? UNKNOWN,
      evidence: relatedEvidence,
      source: identity?.source ?? 'ccxt currency networks',
    };
  });
  return {
    schemaVersion: 1,
    generatedAt: input.generatedAt,
    source: 'ccxt_load_markets_public',
    proxyUrl: input.proxyUrl,
    requestedSymbols: requested,
    aliases,
    markets: markets.sort(
      (left, right) =>
        left.unifiedSymbol.localeCompare(right.unifiedSymbol) ||
        left.venueId.localeCompare(right.venueId) ||
        left.exchangeSymbol.localeCompare(right.exchangeSymbol),
    ),
    excludedMarkets: excludedMarkets.sort(
      (left, right) =>
        left.venueId.localeCompare(right.venueId) ||
        left.exchangeSymbol.localeCompare(right.exchangeSymbol),
    ),
    assetIdentities,
    identityRequests,
    feeOverrides: {
      source: 'cli',
      ...feeOverrides,
    },
    validation: {
      canBacktest: failures.length === 0,
      failures: [...new Set(failures)].sort(),
    },
  };
}
