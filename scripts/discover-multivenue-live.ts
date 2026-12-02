import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  assessTransferability,
  Decimal,
  canonicalMarketForEvaluation,
  identitiesForSymbol,
  marketBaseMultiplier,
  normalizeBookForMarket,
  type CurrencyMetadata,
  type MarketMetadata,
  type OrderBookSnapshot,
  type TickerSnapshot,
} from '@arb/core';
import { createCexAdapter, createPublicRuntime, type CexAdapter } from '@arb/venues-cex';

const TEN_THOUSAND = new Decimal(10_000);

export type VenueMarketType = 'spot' | 'perp';
export type TickerMetadataFreshness = 'fresh' | 'stale' | 'unknown';

export const DEFAULT_VENUES = [
  'gateio',
  'bitget',
  'mexc',
  'weex',
  'bybit',
  'okx',
  'kucoin',
  'htx',
] as const;

export const DEFAULT_TAKER_FEE_BPS: Readonly<Record<string, string>> = {
  gateio: '9.9',
  bitget: '10',
  mexc: '10',
  weex: '10',
  bybit: '10',
  okx: '10',
  kucoin: '10',
  htx: '10',
};

export interface VenueTickerInput {
  venueId: string;
  marketType: VenueMarketType;
  market: MarketMetadata;
  ticker: TickerSnapshot;
}

export interface CanonicalTicker {
  venueId: string;
  marketType: VenueMarketType;
  market: MarketMetadata;
  exchangeSymbol: string;
  base: string;
  quote: string;
  bid: Decimal;
  ask: Decimal;
  last?: Decimal;
  quoteVolume?: Decimal;
  timestamp: number;
  metadataFreshness?: TickerMetadataFreshness;
  metadataAgeMs?: number;
  takerFeeBps: Decimal;
  feeSource: 'cli' | 'market' | 'default';
  rawTicker: TickerSnapshot;
}

export interface SpotGroup {
  key: string;
  base: string;
  baseSymbols: string[];
  quote: string;
  venues: CanonicalTicker[];
  identityStatus: AssetIdentityStatus;
  assetIdentityVerified: boolean;
  executable: boolean;
  contract?: AssetContractIdentity;
  identityReason?: string;
}

type VerifiedSpotGroup = SpotGroup & {
  identityStatus: 'verified';
  assetIdentityVerified: true;
  executable: true;
  contract: AssetContractIdentity;
};

function isVerifiedSpotGroup(group: SpotGroup): group is VerifiedSpotGroup {
  return (
    group.identityStatus === 'verified' &&
    group.assetIdentityVerified &&
    group.executable &&
    group.contract !== undefined
  );
}

export interface BuildSpotGroupsOptions {
  quotes: readonly string[];
  now: number;
  maxTickerAgeMs: number;
  allowStaleMetadataForResearch?: boolean;
  minQuoteVolumeUsd?: Decimal;
  maxQuoteVolumeUsd?: Decimal;
  maxPriceScaleRatio?: Decimal;
  feeOverrides?: Readonly<Record<string, Decimal>>;
  currenciesByVenue?: ReadonlyMap<string, readonly CurrencyMetadata[]>;
}

export type AssetIdentityStatus = 'verified' | 'unknown' | 'ambiguous';

export interface AssetContractIdentity {
  chain: string;
  address: string;
}

export interface TickerIdentity {
  venueId: string;
  exchangeSymbol: string;
  base: string;
  quote: string;
  identityStatus: AssetIdentityStatus;
  contracts: AssetContractIdentity[];
  reason?: string;
}

export interface IdentityParticipant {
  venueId: string;
  exchangeSymbol: string;
  base: string;
  quote: string;
  identityStatus: AssetIdentityStatus;
  contracts: AssetContractIdentity[];
}

export interface UnknownIdentityPair {
  kind: 'unknown';
  base: string;
  quote: string;
  leftVenueId: string;
  leftSymbol: string;
  rightVenueId: string;
  rightSymbol: string;
  left: IdentityParticipant;
  right: IdentityParticipant;
  reason: string;
  reasons: string[];
}

export interface IdentityConflict {
  kind: 'different-asset';
  base: string;
  quote: string;
  leftVenueId: string;
  leftSymbol: string;
  rightVenueId: string;
  rightSymbol: string;
  left: IdentityParticipant;
  right: IdentityParticipant;
  reason: string;
  reasons: string[];
}

export interface IdentityAmbiguous extends TickerIdentity {
  identityStatus: 'ambiguous';
  assetIdentityVerified: false;
  executable: false;
}

export interface SpotIdentityAnalysis {
  verifiedGroups: SpotGroup[];
  unknownIdentityPairs: UnknownIdentityPair[];
  identityConflicts: IdentityConflict[];
  identityAmbiguous: IdentityAmbiguous[];
  symbolOnlyResearchGroups: SpotGroup[];
}

function normalizeSymbol(value: string): string {
  return value.trim().toUpperCase();
}

function contractIdentityKey(identity: AssetContractIdentity): string {
  return `${identity.chain}|${identity.address}`;
}

function contractGroupKey(quote: string, identity: AssetContractIdentity): string {
  return `contract:${quote}:${identity.chain}:${identity.address}`;
}

function symbolGroupKey(quote: string, base: string): string {
  return `symbol:${quote}:${base}`;
}

function contractsForAsset(
  currencies: readonly CurrencyMetadata[],
  base: string,
): AssetContractIdentity[] {
  const byKey = new Map<string, AssetContractIdentity>();
  for (const row of identitiesForSymbol(currencies, normalizeSymbol(base))) {
    const identity = { chain: row.chain, address: row.address };
    byKey.set(contractIdentityKey(identity), identity);
  }
  return [...byKey.values()].sort(
    (left, right) =>
      left.chain.localeCompare(right.chain) || left.address.localeCompare(right.address),
  );
}

function tickerIdentityFor(
  ticker: CanonicalTicker,
  currencies: readonly CurrencyMetadata[],
): TickerIdentity {
  const contracts = contractsForAsset(currencies, ticker.base);
  if (contracts.length === 0) {
    return {
      venueId: ticker.venueId,
      exchangeSymbol: ticker.exchangeSymbol,
      base: ticker.base,
      quote: ticker.quote,
      identityStatus: 'unknown',
      contracts,
      reason: 'no_usable_contract_address',
    };
  }
  if (contracts.length > 1) {
    return {
      venueId: ticker.venueId,
      exchangeSymbol: ticker.exchangeSymbol,
      base: ticker.base,
      quote: ticker.quote,
      identityStatus: 'ambiguous',
      contracts,
      reason: 'multiple_normalized_contracts',
    };
  }
  return {
    venueId: ticker.venueId,
    exchangeSymbol: ticker.exchangeSymbol,
    base: ticker.base,
    quote: ticker.quote,
    identityStatus: 'verified',
    contracts,
  };
}

function identityParticipant(identity: TickerIdentity): IdentityParticipant {
  return {
    venueId: identity.venueId,
    exchangeSymbol: identity.exchangeSymbol,
    base: identity.base,
    quote: identity.quote,
    identityStatus: identity.identityStatus,
    contracts: identity.contracts,
  };
}

function canonicalSpotTickers(
  inputs: readonly VenueTickerInput[],
  options: BuildSpotGroupsOptions,
): CanonicalTicker[] {
  const quotes = new Set(options.quotes.map(normalizeSymbol));
  const perVenue = new Map<string, CanonicalTicker>();
  for (const input of inputs) {
    if (input.marketType !== 'spot') continue;
    if (!quotes.has(normalizeSymbol(input.market.quote))) continue;
    const ticker = canonicalTickerFrom(input, options.feeOverrides);
    if (!ticker) continue;
    const metadataAgeMs = options.now - ticker.timestamp;
    const metadataFreshness: TickerMetadataFreshness =
      !Number.isFinite(metadataAgeMs) || options.maxTickerAgeMs <= 0
        ? 'unknown'
        : metadataAgeMs <= options.maxTickerAgeMs
          ? 'fresh'
          : 'stale';
    if (metadataFreshness === 'stale' && !options.allowStaleMetadataForResearch) continue;
    const classifiedTicker: CanonicalTicker = {
      ...ticker,
      metadataFreshness,
      metadataAgeMs,
    };
    if (!volumeAtLeast(ticker.quoteVolume, options.minQuoteVolumeUsd)) continue;
    if (!volumeAtMost(ticker.quoteVolume, options.maxQuoteVolumeUsd)) continue;
    const key = `${ticker.venueId}|${ticker.base}|${ticker.quote}`;
    const existing = perVenue.get(key);
    perVenue.set(key, existing ? preferredTicker(existing, classifiedTicker) : classifiedTicker);
  }
  return [...perVenue.values()].sort(
    (left, right) =>
      left.venueId.localeCompare(right.venueId) ||
      left.base.localeCompare(right.base) ||
      left.quote.localeCompare(right.quote),
  );
}

function passesPriceScale(
  venues: readonly CanonicalTicker[],
  maxPriceScaleRatio: Decimal | undefined,
): boolean {
  if (!maxPriceScaleRatio || maxPriceScaleRatio.lte(1)) return true;
  const mids = venues.map((venue) => venue.bid.plus(venue.ask).div(2));
  const minimum = mids.reduce((value, mid) => (mid.lt(value) ? mid : value), mids[0]!);
  const maximum = mids.reduce((value, mid) => (mid.gt(value) ? mid : value), mids[0]!);
  return minimum.gt(0) && maximum.div(minimum).lte(maxPriceScaleRatio);
}

function buildSymbolOnlyGroupsFromCanonical(
  tickers: readonly CanonicalTicker[],
  maxPriceScaleRatio: Decimal | undefined,
): SpotGroup[] {
  const grouped = new Map<string, { base: string; quote: string; venues: CanonicalTicker[] }>();
  for (const ticker of tickers) {
    const key = symbolGroupKey(ticker.quote, ticker.base);
    const group = grouped.get(key) ?? { base: ticker.base, quote: ticker.quote, venues: [] };
    group.venues.push(ticker);
    grouped.set(key, group);
  }
  return [...grouped.entries()]
    .filter(([, group]) => group.venues.length >= 2)
    .filter(([, group]) => passesPriceScale(group.venues, maxPriceScaleRatio))
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, group]) => ({
      key,
      base: group.base,
      baseSymbols: [group.base],
      quote: group.quote,
      venues: group.venues.sort((left, right) => left.venueId.localeCompare(right.venueId)),
      identityStatus: 'unknown' as const,
      assetIdentityVerified: false as const,
      executable: false as const,
      identityReason: 'symbol_only_research',
    }));
}

export function buildSymbolOnlyResearchGroups(
  inputs: readonly VenueTickerInput[],
  options: BuildSpotGroupsOptions,
): SpotGroup[] {
  const tickers = canonicalSpotTickers(inputs, options).filter(
    (ticker) =>
      tickerIdentityFor(ticker, options.currenciesByVenue?.get(ticker.venueId) ?? [])
        .identityStatus === 'unknown',
  );
  return buildSymbolOnlyGroupsFromCanonical(tickers, options.maxPriceScaleRatio);
}

function verifiedGroupsFromIdentities(
  identities: readonly TickerIdentity[],
  tickersByKey: ReadonlyMap<string, CanonicalTicker>,
  maxPriceScaleRatio: Decimal | undefined,
): SpotGroup[] {
  type MutableVenue = { ticker: CanonicalTicker; baseSymbols: Set<string> };
  type MutableGroup = {
    key: string;
    quote: string;
    contract: AssetContractIdentity;
    byVenue: Map<string, MutableVenue>;
  };
  const grouped = new Map<string, MutableGroup>();
  for (const identity of identities) {
    if (identity.identityStatus !== 'verified' || identity.contracts.length !== 1) continue;
    const contract = identity.contracts[0]!;
    const ticker = tickersByKey.get(`${identity.venueId}|${identity.exchangeSymbol}`);
    if (!ticker) continue;
    const key = contractGroupKey(identity.quote, contract);
    const group = grouped.get(key) ?? {
      key,
      quote: identity.quote,
      contract,
      byVenue: new Map<string, MutableVenue>(),
    };
    const existing = group.byVenue.get(identity.venueId);
    if (existing) {
      existing.ticker = preferredTicker(existing.ticker, ticker);
      existing.baseSymbols.add(identity.base);
    } else {
      group.byVenue.set(identity.venueId, {
        ticker,
        baseSymbols: new Set([identity.base]),
      });
    }
    grouped.set(key, group);
  }
  return [...grouped.entries()]
    .filter(([, group]) => group.byVenue.size >= 2)
    .filter(([, group]) =>
      passesPriceScale(
        [...group.byVenue.values()].map((venue) => venue.ticker),
        maxPriceScaleRatio,
      ),
    )
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, group]) => {
      const baseSymbols = [
        ...new Set([...group.byVenue.values()].flatMap((venue) => [...venue.baseSymbols])),
      ].sort();
      return {
        key,
        base: baseSymbols[0]!,
        baseSymbols,
        quote: group.quote,
        venues: [...group.byVenue.values()]
          .map((venue) => venue.ticker)
          .sort((left, right) => left.venueId.localeCompare(right.venueId)),
        identityStatus: 'verified' as const,
        assetIdentityVerified: true as const,
        executable: true as const,
        contract: group.contract,
      };
    });
}

export function buildSpotIdentityAnalysis(
  inputs: readonly VenueTickerInput[],
  options: BuildSpotGroupsOptions,
): SpotIdentityAnalysis {
  const tickers = canonicalSpotTickers(inputs, options);
  const tickersByKey = new Map(
    tickers.map((ticker) => [`${ticker.venueId}|${ticker.exchangeSymbol}`, ticker]),
  );
  const identities = tickers.map((ticker) =>
    tickerIdentityFor(ticker, options.currenciesByVenue?.get(ticker.venueId) ?? []),
  );
  const buckets = new Map<string, TickerIdentity[]>();
  for (const identity of identities) {
    const key = `${identity.quote}|${identity.base}`;
    const rows = buckets.get(key) ?? [];
    rows.push(identity);
    buckets.set(key, rows);
  }
  const unknownIdentityPairs: UnknownIdentityPair[] = [];
  const identityConflicts: IdentityConflict[] = [];
  for (const rows of buckets.values()) {
    rows.sort((left, right) => left.venueId.localeCompare(right.venueId));
    for (let leftIndex = 0; leftIndex < rows.length; leftIndex += 1) {
      for (let rightIndex = leftIndex + 1; rightIndex < rows.length; rightIndex += 1) {
        const left = rows[leftIndex]!;
        const right = rows[rightIndex]!;
        if (left.venueId === right.venueId) continue;
        if (left.identityStatus === 'ambiguous' || right.identityStatus === 'ambiguous') continue;
        if (left.identityStatus === 'unknown' || right.identityStatus === 'unknown') {
          const reasons: string[] = [];
          if (left.identityStatus === 'unknown') {
            reasons.push('left_venue_has_no_contract_address');
          }
          if (right.identityStatus === 'unknown') {
            reasons.push('right_venue_has_no_contract_address');
          }
          unknownIdentityPairs.push({
            kind: 'unknown',
            base: left.base,
            quote: left.quote,
            leftVenueId: left.venueId,
            leftSymbol: left.exchangeSymbol,
            rightVenueId: right.venueId,
            rightSymbol: right.exchangeSymbol,
            left: identityParticipant(left),
            right: identityParticipant(right),
            reason: reasons.join(';'),
            reasons,
          });
          continue;
        }
        const leftContract = left.contracts[0]!;
        const rightContract = right.contracts[0]!;
        if (contractIdentityKey(leftContract) === contractIdentityKey(rightContract)) continue;
        const reasons = ['no_shared_chain_and_address'];
        identityConflicts.push({
          kind: 'different-asset',
          base: left.base,
          quote: left.quote,
          leftVenueId: left.venueId,
          leftSymbol: left.exchangeSymbol,
          rightVenueId: right.venueId,
          rightSymbol: right.exchangeSymbol,
          left: identityParticipant(left),
          right: identityParticipant(right),
          reason: reasons[0]!,
          reasons,
        });
      }
    }
  }
  unknownIdentityPairs.sort(
    (left, right) =>
      left.quote.localeCompare(right.quote) ||
      left.base.localeCompare(right.base) ||
      left.leftVenueId.localeCompare(right.leftVenueId) ||
      left.rightVenueId.localeCompare(right.rightVenueId),
  );
  identityConflicts.sort(
    (left, right) =>
      left.quote.localeCompare(right.quote) ||
      left.base.localeCompare(right.base) ||
      left.leftVenueId.localeCompare(right.leftVenueId) ||
      left.rightVenueId.localeCompare(right.rightVenueId),
  );
  const identityAmbiguous = identities
    .filter((identity): identity is IdentityAmbiguous => identity.identityStatus === 'ambiguous')
    .map((identity) => ({
      ...identity,
      identityStatus: 'ambiguous' as const,
      assetIdentityVerified: false as const,
      executable: false as const,
    }))
    .sort(
      (left, right) =>
        left.quote.localeCompare(right.quote) ||
        left.base.localeCompare(right.base) ||
        left.venueId.localeCompare(right.venueId),
    );
  return {
    verifiedGroups: verifiedGroupsFromIdentities(
      identities,
      tickersByKey,
      options.maxPriceScaleRatio,
    ),
    unknownIdentityPairs,
    identityConflicts,
    identityAmbiguous,
    symbolOnlyResearchGroups: buildSymbolOnlyGroupsFromCanonical(
      identities
        .filter((identity) => identity.identityStatus === 'unknown')
        .map((identity) => tickersByKey.get(`${identity.venueId}|${identity.exchangeSymbol}`))
        .filter((ticker): ticker is CanonicalTicker => ticker !== undefined),
      options.maxPriceScaleRatio,
    ),
  };
}

/**
 * Compatibility projection of the identity analysis. Verified tickers receive the
 * same single-contract group key used by the main flow; unknown and ambiguous
 * tickers receive isolated per-ticker keys and are never merged.
 */
export function buildAssetIdentityGroups(
  inputs: readonly VenueTickerInput[],
  currenciesByVenue: ReadonlyMap<string, readonly CurrencyMetadata[]>,
): ReadonlyMap<string, string> {
  const result = new Map<string, string>();
  for (const input of inputs) {
    if (input.marketType !== 'spot') continue;
    const ticker = canonicalTickerFrom(input);
    if (!ticker) continue;
    const identity = tickerIdentityFor(ticker, currenciesByVenue.get(input.venueId) ?? []);
    result.set(
      `${input.venueId}|${input.market.exchangeSymbol}`,
      identity.identityStatus === 'verified'
        ? contractGroupKey(identity.quote, identity.contracts[0]!)
        : `${identity.identityStatus}:${input.venueId}:${input.market.exchangeSymbol}`,
    );
  }
  return result;
}

export function defaultTakerFeeBps(venueId: string): Decimal {
  return new Decimal(DEFAULT_TAKER_FEE_BPS[venueId] ?? '10');
}

export function resolveTakerFeeBps(
  market: MarketMetadata,
  overrides: Readonly<Record<string, Decimal>> = {},
): { bps: Decimal; source: 'cli' | 'market' | 'default' } {
  const override = overrides[market.venueId];
  if (override !== undefined) return { bps: override, source: 'cli' };
  if (market.feeTakerBps?.isFinite() && market.feeTakerBps.gte(0)) {
    return { bps: market.feeTakerBps, source: 'market' };
  }
  return { bps: defaultTakerFeeBps(market.venueId), source: 'default' };
}

export function canonicalTickerFrom(
  input: VenueTickerInput,
  feeOverrides: Readonly<Record<string, Decimal>> = {},
): CanonicalTicker | undefined {
  const { market, ticker } = input;
  if (!market.active) return undefined;
  if (!ticker.bid || !ticker.ask) return undefined;
  if (!ticker.bid.isFinite() || !ticker.ask.isFinite()) return undefined;
  if (ticker.bid.lte(0) || ticker.ask.lte(0) || ticker.bid.gt(ticker.ask)) return undefined;
  if (!Number.isFinite(ticker.timestamp) || ticker.timestamp <= 0) return undefined;
  const multiplier = marketBaseMultiplier(market);
  const fee = resolveTakerFeeBps(market, feeOverrides);
  const bid = ticker.bid.div(multiplier);
  const ask = ticker.ask.div(multiplier);
  if (!bid.isFinite() || !ask.isFinite() || bid.lte(0) || ask.lte(0) || bid.gt(ask)) {
    return undefined;
  }
  return {
    venueId: input.venueId,
    marketType: input.marketType,
    market,
    exchangeSymbol: market.exchangeSymbol,
    base: market.base.trim().toUpperCase(),
    quote: market.quote.trim().toUpperCase(),
    bid,
    ask,
    ...(ticker.last?.isFinite() && ticker.last.gt(0) ? { last: ticker.last.div(multiplier) } : {}),
    ...(ticker.quoteVolume?.isFinite() && ticker.quoteVolume.gte(0)
      ? { quoteVolume: ticker.quoteVolume }
      : {}),
    timestamp: ticker.timestamp,
    takerFeeBps: fee.bps,
    feeSource: fee.source,
    rawTicker: ticker,
  };
}

function volumeAtLeast(value: Decimal | undefined, minimum: Decimal | undefined): boolean {
  if (!minimum || minimum.lte(0)) return true;
  return value !== undefined && value.gte(minimum);
}

function volumeAtMost(value: Decimal | undefined, maximum: Decimal | undefined): boolean {
  if (!maximum || maximum.lte(0)) return true;
  return value !== undefined && value.lte(maximum);
}

function preferredTicker(left: CanonicalTicker, right: CanonicalTicker): CanonicalTicker {
  const freshnessRank = (ticker: CanonicalTicker): number => {
    if (ticker.metadataFreshness === 'fresh') return 0;
    if (ticker.metadataFreshness === 'stale') return 2;
    return 1;
  };
  const freshness = freshnessRank(left) - freshnessRank(right);
  if (freshness !== 0) return freshness < 0 ? left : right;
  const leftVolume = left.quoteVolume ?? new Decimal(-1);
  const rightVolume = right.quoteVolume ?? new Decimal(-1);
  const compared = leftVolume.comparedTo(rightVolume);
  if (compared !== 0) return compared > 0 ? left : right;
  return left.timestamp >= right.timestamp ? left : right;
}

export function buildSpotGroups(
  inputs: readonly VenueTickerInput[],
  options: BuildSpotGroupsOptions,
): SpotGroup[] {
  return buildSpotIdentityAnalysis(inputs, options).verifiedGroups;
}

export interface TickerSpread {
  groupKey: string;
  base: string;
  quote: string;
  buyVenueId: string;
  sellVenueId: string;
  buySymbol: string;
  sellSymbol: string;
  buyBid: Decimal;
  buyAsk: Decimal;
  sellBid: Decimal;
  sellAsk: Decimal;
  buyQuoteVolumeUsd?: Decimal;
  sellQuoteVolumeUsd?: Decimal;
  grossBps: Decimal;
  buyFeeBps: Decimal;
  sellFeeBps: Decimal;
  estimatedNetBps: Decimal;
  priorityScore: Decimal;
  buyTickerTimestamp: number;
  sellTickerTimestamp: number;
  identityStatus: 'verified';
  assetIdentityVerified: true;
  contract: AssetContractIdentity;
}

export interface ScreenSpreadsOptions {
  minGrossBps: Decimal;
  minBboNetBps: Decimal;
  maxGrossBps: Decimal;
  longtailBonus: boolean;
}

export function longtailBonusBps(volume: Decimal | undefined): Decimal {
  if (!volume || !volume.isFinite() || volume.lte(0)) return new Decimal(0);
  const logVolume = volume.ln().div(new Decimal(10).ln());
  const target = new Decimal(20_000_000).ln().div(new Decimal(10).ln());
  const bonus = target.minus(logVolume).mul(2);
  return Decimal.max(0, Decimal.min(15, bonus));
}

export function screenCrossVenueSpreads(
  groups: readonly SpotGroup[],
  options: ScreenSpreadsOptions,
): TickerSpread[] {
  const spreads: TickerSpread[] = [];
  for (const group of groups) {
    if (!isVerifiedSpotGroup(group)) continue;
    for (const buy of group.venues) {
      for (const sell of group.venues) {
        if (buy.venueId === sell.venueId) continue;
        if (buy.ask.lte(0) || sell.bid.lte(0)) continue;
        const grossBps = sell.bid.minus(buy.ask).div(buy.ask).mul(TEN_THOUSAND);
        if (
          !grossBps.gt(0) ||
          grossBps.lt(options.minGrossBps) ||
          grossBps.gt(options.maxGrossBps)
        ) {
          continue;
        }
        const estimatedNetBps = grossBps.minus(buy.takerFeeBps).minus(sell.takerFeeBps);
        if (estimatedNetBps.lt(options.minBboNetBps)) continue;
        const priorityScore = options.longtailBonus
          ? estimatedNetBps
              .plus(longtailBonusBps(buy.quoteVolume))
              .plus(longtailBonusBps(sell.quoteVolume))
              .div(2)
          : estimatedNetBps;
        spreads.push({
          groupKey: group.key,
          base: group.base,
          quote: group.quote,
          buyVenueId: buy.venueId,
          sellVenueId: sell.venueId,
          buySymbol: buy.exchangeSymbol,
          sellSymbol: sell.exchangeSymbol,
          buyBid: buy.bid,
          buyAsk: buy.ask,
          sellBid: sell.bid,
          sellAsk: sell.ask,
          ...(buy.quoteVolume ? { buyQuoteVolumeUsd: buy.quoteVolume } : {}),
          ...(sell.quoteVolume ? { sellQuoteVolumeUsd: sell.quoteVolume } : {}),
          grossBps,
          buyFeeBps: buy.takerFeeBps,
          sellFeeBps: sell.takerFeeBps,
          estimatedNetBps,
          priorityScore,
          buyTickerTimestamp: buy.timestamp,
          sellTickerTimestamp: sell.timestamp,
          identityStatus: 'verified',
          assetIdentityVerified: true,
          contract: group.contract,
        });
      }
    }
  }
  return spreads.sort(
    (left, right) =>
      right.priorityScore.comparedTo(left.priorityScore) ||
      right.estimatedNetBps.comparedTo(left.estimatedNetBps) ||
      left.base.localeCompare(right.base) ||
      left.buyVenueId.localeCompare(right.buyVenueId),
  );
}

export interface RawTickerView {
  venueId: string;
  marketType: VenueMarketType;
  exchangeSymbol: string;
  base: string;
  quote: string;
  bid: string | null;
  ask: string | null;
  last: string | null;
  quoteVolume: string | null;
  timestamp: number;
}

export function rawTickerView(ticker: CanonicalTicker): RawTickerView {
  return {
    venueId: ticker.venueId,
    marketType: ticker.marketType,
    exchangeSymbol: ticker.exchangeSymbol,
    base: ticker.base,
    quote: ticker.quote,
    bid: ticker.rawTicker.bid?.toFixed() ?? null,
    ask: ticker.rawTicker.ask?.toFixed() ?? null,
    last: ticker.rawTicker.last?.toFixed() ?? null,
    quoteVolume: ticker.rawTicker.quoteVolume?.toFixed() ?? null,
    timestamp: ticker.timestamp,
  };
}

export interface IsolatedSpotSignal {
  groupKey: string;
  base: string;
  quote: string;
  venueId: string;
  side: 'spot_premium' | 'spot_discount';
  action: 'withdraw_to_sell' | 'buy_and_withdraw';
  spotMid: Decimal;
  peerMedianMid: Decimal;
  spotVsPeerMedianBps: Decimal;
  peerMaxDeviationBps: Decimal;
  perpConfirmed: boolean;
  perpVenueId?: string;
  perpMid?: Decimal;
  spotVsOwnPerpBps?: Decimal;
  score: Decimal;
  rawTickers: RawTickerView[];
  rawPerpTicker?: RawTickerView;
}

export interface IsolatedSignalOptions {
  minIsolatedBps: Decimal;
  peerMaxDeviationBps: Decimal;
  spotPerpMinDivergenceBps: Decimal;
  requirePerpConfirmation: boolean;
}

function medianDecimal(values: readonly Decimal[]): Decimal | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((left, right) => left.comparedTo(right));
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[middle]!;
  return sorted[middle - 1]!.plus(sorted[middle]!).div(2);
}

export function detectIsolatedSpotSignals(
  groups: readonly SpotGroup[],
  perpTickers: readonly CanonicalTicker[],
  options: IsolatedSignalOptions,
): IsolatedSpotSignal[] {
  const perpMap = new Map<string, CanonicalTicker>();
  for (const ticker of perpTickers) {
    if (ticker.marketType !== 'perp') continue;
    perpMap.set(`${ticker.venueId}|${ticker.base}|${ticker.quote}`, ticker);
  }
  const signals: IsolatedSpotSignal[] = [];
  for (const group of groups) {
    if (!isVerifiedSpotGroup(group)) continue;
    if (group.venues.length < 2) continue;
    const mids = group.venues.map((ticker) => ({
      ticker,
      mid: ticker.bid.plus(ticker.ask).div(2),
    }));
    for (const current of mids) {
      const peers = mids.filter((entry) => entry.ticker.venueId !== current.ticker.venueId);
      if (peers.length === 0) continue;
      const peerMedian = medianDecimal(peers.map((entry) => entry.mid));
      if (!peerMedian || !peerMedian.gt(0)) continue;
      const deviation = current.mid.minus(peerMedian).div(peerMedian).mul(TEN_THOUSAND);
      if (deviation.abs().lt(options.minIsolatedBps)) continue;
      const peerDeviations = peers.map((entry) =>
        entry.mid.minus(peerMedian).abs().div(peerMedian).mul(TEN_THOUSAND),
      );
      const peerMaxDeviation = peerDeviations.reduce(
        (maximum, value) => (value.gt(maximum) ? value : maximum),
        new Decimal(0),
      );
      if (peerMaxDeviation.gt(options.peerMaxDeviationBps)) continue;

      const perp =
        perpMap.get(`${current.ticker.venueId}|${group.base}|${group.quote}`) ??
        perpMap.get(`${current.ticker.venueId}|${group.base}|USDT`);
      const perpMid = perp ? perp.bid.plus(perp.ask).div(2) : undefined;
      const spotVsOwnPerpBps =
        perpMid && perpMid.gt(0)
          ? current.mid.minus(perpMid).div(perpMid).mul(TEN_THOUSAND)
          : undefined;
      const perpConfirmed =
        spotVsOwnPerpBps !== undefined &&
        spotVsOwnPerpBps.abs().gte(options.spotPerpMinDivergenceBps);
      if (options.requirePerpConfirmation && !perpConfirmed) continue;

      const perpBonus = perpConfirmed ? new Decimal(500) : new Decimal(0);
      const volumeBonus = longtailBonusBps(current.ticker.quoteVolume);
      signals.push({
        groupKey: group.key,
        base: group.base,
        quote: group.quote,
        venueId: current.ticker.venueId,
        side: deviation.gt(0) ? 'spot_premium' : 'spot_discount',
        action: deviation.gt(0) ? 'withdraw_to_sell' : 'buy_and_withdraw',
        spotMid: current.mid,
        peerMedianMid: peerMedian,
        spotVsPeerMedianBps: deviation,
        peerMaxDeviationBps: peerMaxDeviation,
        perpConfirmed,
        ...(perp && perpMid
          ? { perpVenueId: perp.venueId, perpMid, spotVsOwnPerpBps: spotVsOwnPerpBps! }
          : {}),
        score: deviation.abs().plus(perpBonus).plus(volumeBonus),
        rawTickers: group.venues.map(rawTickerView),
        ...(perp ? { rawPerpTicker: rawTickerView(perp) } : {}),
      });
    }
  }
  return signals.sort((left, right) => right.score.comparedTo(left.score));
}

export interface DepthTarget {
  key: string;
  base: string;
  quote: string;
  reason: 'isolated_spot' | 'spread';
  priority: Decimal;
  identityStatus: 'verified';
  assetIdentityVerified: true;
  contract: AssetContractIdentity;
}

export function selectDepthTargets(
  groups: readonly SpotGroup[],
  spreads: readonly TickerSpread[],
  signals: readonly IsolatedSpotSignal[],
  options: { topN: number; maxIsolated: number },
): DepthTarget[] {
  const groupByKey = new Map(
    groups.filter(isVerifiedSpotGroup).map((group) => [group.key, group] as const),
  );
  const selected = new Map<string, DepthTarget>();
  const isolatedByGroup = new Map<string, Decimal>();
  for (const signal of signals) {
    const key = signal.groupKey;
    const existing = isolatedByGroup.get(key);
    if (!existing || signal.score.gt(existing)) isolatedByGroup.set(key, signal.score);
  }
  const isolated = [...isolatedByGroup.entries()].sort(([, left], [, right]) =>
    right.comparedTo(left),
  );
  let isolatedSelected = 0;
  for (const [key, priority] of isolated) {
    if (isolatedSelected >= options.maxIsolated) break;
    const group = groupByKey.get(key);
    if (!group) continue;
    selected.set(key, {
      key,
      base: group.base,
      quote: group.quote,
      reason: 'isolated_spot',
      priority,
      identityStatus: 'verified',
      assetIdentityVerified: true,
      contract: group.contract,
    });
    isolatedSelected += 1;
  }
  const spreadByGroup = new Map<string, Decimal>();
  for (const spread of spreads) {
    const key = spread.groupKey;
    const existing = spreadByGroup.get(key);
    if (!existing || spread.priorityScore.gt(existing))
      spreadByGroup.set(key, spread.priorityScore);
  }
  const ranked = [...spreadByGroup.entries()].sort(([, left], [, right]) => right.comparedTo(left));
  let spreadSelected = 0;
  for (const [key, priority] of ranked) {
    if (spreadSelected >= options.topN) break;
    if (selected.has(key)) continue;
    const group = groupByKey.get(key);
    if (!group) continue;
    selected.set(key, {
      key,
      base: group.base,
      quote: group.quote,
      reason: 'spread',
      priority,
      identityStatus: 'verified',
      assetIdentityVerified: true,
      contract: group.contract,
    });
    spreadSelected += 1;
  }
  return [...selected.values()].sort((left, right) => right.priority.comparedTo(left.priority));
}

export interface DepthLevel {
  price: Decimal;
  amount: Decimal;
}

export type DepthTradeFailure =
  | 'invalid_notional'
  | 'insufficient_buy_depth'
  | 'insufficient_sell_depth'
  | 'below_min_amount'
  | 'below_min_notional';

export interface DepthTrade {
  base: string;
  quote: string;
  buyVenueId: string;
  sellVenueId: string;
  buySymbol: string;
  sellSymbol: string;
  requestedNotionalUsd: Decimal;
  baseAmount: Decimal;
  buyQuoteSpent: Decimal;
  sellQuoteReceived: Decimal;
  buyAveragePrice: Decimal;
  sellAveragePrice: Decimal;
  buyWorstPrice: Decimal;
  sellWorstPrice: Decimal;
  buyLevelsConsumed: number;
  sellLevelsConsumed: number;
  grossBps: Decimal;
  feeBps: Decimal;
  netBps: Decimal;
  pnlUsd: Decimal;
  buyFeeBps: Decimal;
  sellFeeBps: Decimal;
  buyBookFetchedAt: number;
  sellBookFetchedAt: number;
}

export interface DepthTradeInput {
  base: string;
  quote: string;
  buyVenueId: string;
  sellVenueId: string;
  buyMarket: MarketMetadata;
  sellMarket: MarketMetadata;
  buyBook: OrderBookSnapshot;
  sellBook: OrderBookSnapshot;
  notionalUsd: Decimal;
  buyFeeBps: Decimal;
  sellFeeBps: Decimal;
}

function asks(book: OrderBookSnapshot): DepthLevel[] {
  return [...book.asks].sort((left, right) => left.price.comparedTo(right.price));
}

function bids(book: OrderBookSnapshot): DepthLevel[] {
  return [...book.bids].sort((left, right) => right.price.comparedTo(left.price));
}

function walkAsksForQuote(
  levels: readonly DepthLevel[],
  requestedQuote: Decimal,
): { baseAmount: Decimal; quoteSpent: Decimal; levelsConsumed: number; filled: boolean } {
  let remaining = requestedQuote;
  let baseAmount = new Decimal(0);
  let quoteSpent = new Decimal(0);
  let levelsConsumed = 0;
  for (const level of levels) {
    if (remaining.lte(0)) break;
    const levelQuote = level.price.mul(level.amount);
    const spend = remaining.lt(levelQuote) ? remaining : levelQuote;
    baseAmount = baseAmount.plus(spend.div(level.price));
    quoteSpent = quoteSpent.plus(spend);
    remaining = remaining.minus(spend);
    levelsConsumed += 1;
  }
  return { baseAmount, quoteSpent, levelsConsumed, filled: remaining.lte(0) };
}

function walkAsksForBase(
  levels: readonly DepthLevel[],
  requestedBase: Decimal,
): { baseAmount: Decimal; quoteSpent: Decimal; levelsConsumed: number; filled: boolean } {
  let remaining = requestedBase;
  let baseAmount = new Decimal(0);
  let quoteSpent = new Decimal(0);
  let levelsConsumed = 0;
  for (const level of levels) {
    if (remaining.lte(0)) break;
    const take = remaining.lt(level.amount) ? remaining : level.amount;
    baseAmount = baseAmount.plus(take);
    quoteSpent = quoteSpent.plus(take.mul(level.price));
    remaining = remaining.minus(take);
    levelsConsumed += 1;
  }
  return { baseAmount, quoteSpent, levelsConsumed, filled: remaining.lte(0) };
}

function walkBidsForBase(
  levels: readonly DepthLevel[],
  requestedBase: Decimal,
): { baseAmount: Decimal; quoteReceived: Decimal; levelsConsumed: number; filled: boolean } {
  let remaining = requestedBase;
  let baseAmount = new Decimal(0);
  let quoteReceived = new Decimal(0);
  let levelsConsumed = 0;
  for (const level of levels) {
    if (remaining.lte(0)) break;
    const take = remaining.lt(level.amount) ? remaining : level.amount;
    baseAmount = baseAmount.plus(take);
    quoteReceived = quoteReceived.plus(take.mul(level.price));
    remaining = remaining.minus(take);
    levelsConsumed += 1;
  }
  return { baseAmount, quoteReceived, levelsConsumed, filled: remaining.lte(0) };
}

function gcdBigInt(left: bigint, right: bigint): bigint {
  let a = left < 0n ? -left : left;
  let b = right < 0n ? -right : right;
  while (b !== 0n) {
    const next = a % b;
    a = b;
    b = next;
  }
  return a;
}

export function commonAmountStep(steps: readonly (Decimal | undefined)[]): Decimal | undefined {
  const valid = steps.filter((step): step is Decimal => step !== undefined && step.gt(0));
  if (valid.length === 0) return undefined;
  const scale = Math.max(...valid.map((step) => step.decimalPlaces()));
  const scaleFactor = new Decimal(10).pow(scale);
  let common = 1n;
  for (const step of valid) {
    const units = BigInt(step.mul(scaleFactor).toFixed(0));
    if (units <= 0n) continue;
    common = (common / gcdBigInt(common, units)) * units;
  }
  return new Decimal(common.toString()).div(scaleFactor);
}

function floorToStep(value: Decimal, step: Decimal | undefined): Decimal {
  if (!step || !step.gt(0)) return value;
  return value.div(step).floor().mul(step);
}

export function simulateDepthTrade(
  input: DepthTradeInput,
): { ok: true; trade: DepthTrade } | { ok: false; reason: DepthTradeFailure } {
  if (!input.notionalUsd.isFinite() || input.notionalUsd.lte(0)) {
    return { ok: false, reason: 'invalid_notional' };
  }
  const buyMarket = canonicalMarketForEvaluation(input.buyMarket);
  const sellMarket = canonicalMarketForEvaluation(input.sellMarket);
  const buyLevels = asks(input.buyBook);
  const sellLevels = bids(input.sellBook);
  const initial = walkAsksForQuote(buyLevels, input.notionalUsd);
  if (!initial.filled) return { ok: false, reason: 'insufficient_buy_depth' };

  const step = commonAmountStep([buyMarket.amountStep, sellMarket.amountStep]);
  const executableBase = floorToStep(initial.baseAmount, step);
  if (executableBase.lte(0)) return { ok: false, reason: 'below_min_amount' };
  if (buyMarket.minAmount && executableBase.lt(buyMarket.minAmount)) {
    return { ok: false, reason: 'below_min_amount' };
  }
  if (sellMarket.minAmount && executableBase.lt(sellMarket.minAmount)) {
    return { ok: false, reason: 'below_min_amount' };
  }

  const buy = walkAsksForBase(buyLevels, executableBase);
  if (!buy.filled) return { ok: false, reason: 'insufficient_buy_depth' };
  if (buyMarket.minNotional && buy.quoteSpent.lt(buyMarket.minNotional)) {
    return { ok: false, reason: 'below_min_notional' };
  }

  const sell = walkBidsForBase(sellLevels, executableBase);
  if (!sell.filled) return { ok: false, reason: 'insufficient_sell_depth' };
  if (sellMarket.minNotional && sell.quoteReceived.lt(sellMarket.minNotional)) {
    return { ok: false, reason: 'below_min_notional' };
  }

  const grossProfit = sell.quoteReceived.minus(buy.quoteSpent);
  const buyFee = buy.quoteSpent.mul(input.buyFeeBps).div(TEN_THOUSAND);
  const sellFee = sell.quoteReceived.mul(input.sellFeeBps).div(TEN_THOUSAND);
  const totalFees = buyFee.plus(sellFee);
  const pnlUsd = grossProfit.minus(totalFees);
  const grossBps = grossProfit.div(buy.quoteSpent).mul(TEN_THOUSAND);
  const feeBps = totalFees.div(buy.quoteSpent).mul(TEN_THOUSAND);
  const netBps = pnlUsd.div(buy.quoteSpent).mul(TEN_THOUSAND);
  const buyAveragePrice = buy.quoteSpent.div(buy.baseAmount);
  const sellAveragePrice = sell.quoteReceived.div(sell.baseAmount);
  const buyWorstPrice = buyLevels[Math.max(0, buy.levelsConsumed - 1)]?.price ?? new Decimal(0);
  const sellWorstPrice = sellLevels[Math.max(0, sell.levelsConsumed - 1)]?.price ?? new Decimal(0);
  return {
    ok: true,
    trade: {
      base: input.base,
      quote: input.quote,
      buyVenueId: input.buyVenueId,
      sellVenueId: input.sellVenueId,
      buySymbol: input.buyMarket.exchangeSymbol,
      sellSymbol: input.sellMarket.exchangeSymbol,
      requestedNotionalUsd: input.notionalUsd,
      baseAmount: executableBase,
      buyQuoteSpent: buy.quoteSpent,
      sellQuoteReceived: sell.quoteReceived,
      buyAveragePrice,
      sellAveragePrice,
      buyWorstPrice,
      sellWorstPrice,
      buyLevelsConsumed: buy.levelsConsumed,
      sellLevelsConsumed: sell.levelsConsumed,
      grossBps,
      feeBps,
      netBps,
      pnlUsd,
      buyFeeBps: input.buyFeeBps,
      sellFeeBps: input.sellFeeBps,
      buyBookFetchedAt: input.buyBook.fetchedAt,
      sellBookFetchedAt: input.sellBook.fetchedAt,
    },
  };
}

export interface DepthBookView {
  rawBook: OrderBookSnapshot;
  book: OrderBookSnapshot;
}

export interface DepthOpportunity extends DepthTrade {
  buyBookAgeMs: number;
  sellBookAgeMs: number;
  buyTickerTimestamp: number;
  sellTickerTimestamp: number;
  identityStatus: 'verified';
  assetIdentityVerified: true;
  contract: AssetContractIdentity;
}

export function depthBookKey(ticker: Pick<CanonicalTicker, 'venueId' | 'exchangeSymbol'>): string {
  return `${ticker.venueId}|${ticker.exchangeSymbol}`;
}

export interface GroupDepthEvaluationOptions {
  notionals: readonly Decimal[];
  minNetBps: Decimal;
  now: number;
}

export function evaluateGroupDepth(
  group: SpotGroup,
  books: ReadonlyMap<string, DepthBookView>,
  options: GroupDepthEvaluationOptions,
): { opportunities: DepthOpportunity[]; rejectionReasons: Record<string, number> } {
  if (!isVerifiedSpotGroup(group)) {
    return { opportunities: [], rejectionReasons: {} };
  }
  const opportunities: DepthOpportunity[] = [];
  const rejectionReasons: Record<string, number> = {};
  const reject = (reason: string): void => {
    rejectionReasons[reason] = (rejectionReasons[reason] ?? 0) + 1;
  };
  for (const buy of group.venues) {
    for (const sell of group.venues) {
      if (buy.venueId === sell.venueId) continue;
      const buyBook = books.get(depthBookKey(buy));
      const sellBook = books.get(depthBookKey(sell));
      if (!buyBook || !sellBook) continue;
      for (const notional of options.notionals) {
        const result = simulateDepthTrade({
          base: group.base,
          quote: group.quote,
          buyVenueId: buy.venueId,
          sellVenueId: sell.venueId,
          buyMarket: buy.market,
          sellMarket: sell.market,
          buyBook: buyBook.book,
          sellBook: sellBook.book,
          notionalUsd: notional,
          buyFeeBps: buy.takerFeeBps,
          sellFeeBps: sell.takerFeeBps,
        });
        if (result.ok === false) {
          reject(result.reason);
          continue;
        }
        if (!result.trade.pnlUsd.gt(0)) {
          reject('negative_net');
          continue;
        }
        if (result.trade.netBps.lt(options.minNetBps)) {
          reject('below_min_net');
          continue;
        }
        opportunities.push({
          ...result.trade,
          buyBookAgeMs: Math.max(0, options.now - buyBook.book.fetchedAt),
          sellBookAgeMs: Math.max(0, options.now - sellBook.book.fetchedAt),
          buyTickerTimestamp: buy.timestamp,
          sellTickerTimestamp: sell.timestamp,
          identityStatus: 'verified',
          assetIdentityVerified: true,
          contract: group.contract,
        });
      }
    }
  }
  return {
    opportunities: opportunities.sort((left, right) => right.pnlUsd.comparedTo(left.pnlUsd)),
    rejectionReasons,
  };
}

function arg(name: string, fallback: string): string {
  const index = process.argv.indexOf(name);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1]! : fallback;
}

function listArg(name: string, fallback: string): string[] {
  return arg(name, fallback)
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
}

function decimalListArg(name: string, fallback: string): Decimal[] {
  return listArg(name, fallback).map((value) => new Decimal(value));
}

function booleanArg(name: string, fallback: boolean): boolean {
  const value = arg(name, fallback ? 'true' : 'false')
    .trim()
    .toLowerCase();
  return value === '1' || value === 'true' || value === 'yes' || value === 'on';
}

function feeOverridesArg(name: string): Record<string, Decimal> {
  const raw = arg(name, '');
  const result: Record<string, Decimal> = {};
  for (const entry of raw.split(',')) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const [venueId, value] = trimmed.split('=', 2);
    if (!venueId || !value) throw new Error(`invalid fee override: ${trimmed}`);
    const fee = new Decimal(value);
    if (!fee.isFinite() || fee.lt(0)) throw new Error(`invalid fee override: ${trimmed}`);
    result[venueId.trim()] = fee;
  }
  return result;
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => {
      const timer = setTimeout(() => reject(new Error(`${label} timeout ${ms}ms`)), ms);
      timer.unref?.();
    }),
  ]);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

async function fetchBookWithRetry(
  adapter: CexAdapter,
  symbol: string,
  depth: number,
  timeoutMs: number,
): Promise<OrderBookSnapshot> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      return await withTimeout(adapter.fetchOrderBook(symbol, depth), timeoutMs, `${symbol} book`);
    } catch (error) {
      lastError = error;
      if (attempt < 2) await sleep(400);
    }
  }
  throw lastError;
}

function jsonSafe(value: unknown): unknown {
  if (Decimal.isDecimal(value)) return value.toFixed();
  if (Array.isArray(value)) return value.map((entry) => jsonSafe(entry));
  if (value && typeof value === 'object') {
    const result: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) result[key] = jsonSafe(entry);
    return result;
  }
  return value;
}

export interface VenueLoadResult {
  venueId: string;
  marketType: VenueMarketType;
  adapter: CexAdapter | undefined;
  markets: MarketMetadata[];
  tickers: TickerSnapshot[];
  currencies: CurrencyMetadata[];
  currencyError: string | undefined;
  error: string | undefined;
  elapsedMs: number;
}

async function loadVenue(
  venueId: string,
  marketType: VenueMarketType,
  proxyUrl: string | undefined,
  requestsPerSecond: number,
  timeoutMs: number,
): Promise<VenueLoadResult> {
  const started = Date.now();
  let adapter: CexAdapter | undefined;
  try {
    adapter = createCexAdapter(venueId, createPublicRuntime(requestsPerSecond), {
      readOnly: true,
      marketType,
      ...(proxyUrl ? { proxyUrl } : {}),
    });
    const [markets, tickers, currencyResult] = await Promise.all([
      withTimeout(adapter.loadMarkets(), timeoutMs, `${venueId} ${marketType} markets`),
      adapter.fetchTickers
        ? withTimeout(adapter.fetchTickers(), timeoutMs, `${venueId} ${marketType} tickers`)
        : Promise.resolve([]),
      marketType === 'spot' && adapter.fetchCurrencies
        ? withTimeout(adapter.fetchCurrencies(), timeoutMs, `${venueId} currencies`)
            .then((currencies) => ({ currencies, error: undefined }))
            .catch((error: unknown) => ({ currencies: [], error: String(error) }))
        : Promise.resolve({ currencies: [], error: undefined }),
    ]);
    return {
      venueId,
      marketType,
      adapter,
      markets,
      tickers,
      currencies: currencyResult.currencies,
      currencyError: currencyResult.error,
      error: undefined,
      elapsedMs: Date.now() - started,
    };
  } catch (error) {
    if (adapter) {
      try {
        await withTimeout(Promise.resolve(adapter.close?.()), 3000, `${venueId} close`);
      } catch {
        // ignore close failure after a load failure
      }
    }
    return {
      venueId,
      marketType,
      adapter: undefined,
      markets: [],
      tickers: [],
      error: String(error),
      currencies: [],
      currencyError: undefined,
      elapsedMs: Date.now() - started,
    };
  }
}

function tickerInputsFrom(result: VenueLoadResult): VenueTickerInput[] {
  const markets = new Map(result.markets.map((market) => [market.exchangeSymbol, market]));
  const inputs: VenueTickerInput[] = [];
  for (const ticker of result.tickers) {
    const market = markets.get(ticker.exchangeSymbol);
    if (!market) continue;
    inputs.push({ venueId: result.venueId, marketType: result.marketType, market, ticker });
  }
  return inputs;
}

function currenciesWithCodeAlias(
  currencies: readonly CurrencyMetadata[],
  fromCode: string,
  toCode: string,
): CurrencyMetadata[] {
  const wanted = normalizeSymbol(fromCode);
  const alias = normalizeSymbol(toCode);
  return currencies
    .filter((currency) => normalizeSymbol(currency.code) === wanted)
    .map((currency) => ({ ...currency, code: alias }));
}

function rawDepthForGroup(
  group: SpotGroup,
  books: ReadonlyMap<string, DepthBookView>,
): Array<Record<string, unknown>> {
  const rows: Array<Record<string, unknown>> = [];
  for (const venue of group.venues) {
    const view = books.get(depthBookKey(venue));
    if (!view) continue;
    rows.push({
      venueId: venue.venueId,
      exchangeSymbol: venue.exchangeSymbol,
      base: venue.base,
      quote: venue.quote,
      fetchedAt: view.rawBook.fetchedAt,
      receivedAt: view.rawBook.receivedAt ?? null,
      exchangeTimestamp: view.rawBook.exchangeTimestamp ?? null,
      bids: view.rawBook.bids.map((level) => [level.price.toFixed(), level.amount.toFixed()]),
      asks: view.rawBook.asks.map((level) => [level.price.toFixed(), level.amount.toFixed()]),
    });
  }
  return rows;
}

async function main(): Promise<void> {
  const startedAt = Date.now();
  const venues = listArg('--venues', DEFAULT_VENUES.join(','));
  const perpVenueArg = arg('--perp-venues', 'bitget');
  const perpVenues = ['none', 'off', 'false'].includes(perpVenueArg.trim().toLowerCase())
    ? []
    : perpVenueArg.trim().toLowerCase() === 'all'
      ? venues
      : listArg('--perp-venues', 'bitget');
  const quotes = listArg('--quote', 'USDT');
  const proxyUrlRaw = arg('--proxy', 'socks5://127.0.0.1:10808');
  const proxyUrl =
    proxyUrlRaw.trim() === '' || proxyUrlRaw.trim().toLowerCase() === 'none'
      ? undefined
      : proxyUrlRaw.trim();
  const timeoutMs = Number(arg('--timeout-ms', '20000'));
  const requestsPerSecond = Number(arg('--rps', '3'));
  const depth = Number(arg('--depth', '10'));
  const topN = Number(arg('--top', '10'));
  const maxIsolated = Number(arg('--max-isolated', '10'));
  const notionals = decimalListArg('--notionals', '3,5,10,20');
  const minGrossBps = new Decimal(arg('--min-gross-bps', '0'));
  const minBboNetBps = new Decimal(arg('--min-bbo-net-bps', '0'));
  const maxGrossBps = new Decimal(arg('--max-gross-bps', '20000'));
  const minNetBps = new Decimal(arg('--min-net-bps', '0'));
  const minVolume = new Decimal(arg('--min-volume', '0'));
  const maxVolume = new Decimal(arg('--max-volume', '0'));
  const maxTickerAgeMs = Number(arg('--max-ticker-age-ms', '900000'));
  const maxPriceScaleRatio = new Decimal(arg('--max-price-scale-ratio', '10'));
  const isolatedMinBps = new Decimal(arg('--isolated-min-bps', '300'));
  const peerMaxDeviationBps = new Decimal(arg('--peer-max-deviation-bps', '150'));
  const spotPerpMinDivergenceBps = new Decimal(arg('--spot-perp-min-divergence-bps', '200'));
  const requirePerpConfirmation = booleanArg('--require-perp', false);
  const longtailBonus = booleanArg('--longtail-bonus', true);
  const reportSpreads = Number(arg('--report-spreads', '200'));
  const feeOverrides = feeOverridesArg('--taker-fee-bps');
  const outputPath = resolve(
    arg(
      '--out',
      `data/backtests/multivenue-live-${new Date(startedAt).toISOString().replaceAll(':', '-')}.json`,
    ),
  );

  const loadResults = await Promise.all([
    ...venues.map((venueId) => loadVenue(venueId, 'spot', proxyUrl, requestsPerSecond, timeoutMs)),
    ...perpVenues.map((venueId) =>
      loadVenue(venueId, 'perp', proxyUrl, requestsPerSecond, timeoutMs),
    ),
  ]);
  const spotResults = loadResults.filter((result) => result.marketType === 'spot');
  const perpResults = loadResults.filter((result) => result.marketType === 'perp');
  const spotInputs = spotResults.flatMap(tickerInputsFrom);
  const perpInputs = perpResults.flatMap(tickerInputsFrom);
  const currencyMap = new Map(spotResults.map((result) => [result.venueId, result.currencies]));
  const identityAnalysis = buildSpotIdentityAnalysis(spotInputs, {
    quotes,
    now: Date.now(),
    maxTickerAgeMs,
    minQuoteVolumeUsd: minVolume,
    maxQuoteVolumeUsd: maxVolume,
    maxPriceScaleRatio,
    feeOverrides,
    currenciesByVenue: currencyMap,
  });
  const groups = identityAnalysis.verifiedGroups;
  const unknownIdentityPairs = identityAnalysis.unknownIdentityPairs;
  const identityConflicts = identityAnalysis.identityConflicts;
  const identityAmbiguous = identityAnalysis.identityAmbiguous;
  const symbolOnlyResearchGroups = identityAnalysis.symbolOnlyResearchGroups;
  const spreads = screenCrossVenueSpreads(groups, {
    minGrossBps,
    minBboNetBps,
    maxGrossBps,
    longtailBonus,
  });
  const perpCanonical = perpInputs
    .map((input) => canonicalTickerFrom(input, feeOverrides))
    .filter((ticker): ticker is CanonicalTicker => ticker !== undefined);
  const isolatedSignals = detectIsolatedSpotSignals(groups, perpCanonical, {
    minIsolatedBps: isolatedMinBps,
    peerMaxDeviationBps,
    spotPerpMinDivergenceBps,
    requirePerpConfirmation,
  });
  const targets = selectDepthTargets(groups, spreads, isolatedSignals, { topN, maxIsolated });
  const groupByKey = new Map(groups.map((group) => [group.key, group]));
  const spotAdapters = new Map(
    spotResults
      .filter((result) => result.adapter !== undefined)
      .map((result) => [result.venueId, result.adapter!] as const),
  );
  const fetchErrors: Array<Record<string, unknown>> = [];
  const rawDepthByGroup = new Map<string, Array<Record<string, unknown>>>();
  const allOpportunities: DepthOpportunity[] = [];
  const executableInventoryCandidates: Array<Record<string, unknown>> = [];
  const rejectionReasons: Record<string, number> = {};
  const bookCache = new Map<string, Promise<OrderBookSnapshot>>();
  console.log(
    `loaded groups=${groups.length} depthTargets=${targets.length}; fetching bounded L2 snapshots`,
  );
  for (const [targetIndex, target] of targets.entries()) {
    const group = groupByKey.get(target.key);
    if (!group) continue;
    const books = new Map<string, DepthBookView>();
    console.log(`depth ${targetIndex + 1}/${targets.length} ${group.key}`);
    await Promise.all(
      group.venues.map(async (venue) => {
        const adapter = spotAdapters.get(venue.venueId);
        if (!adapter) return;
        const cacheKey = depthBookKey(venue);
        try {
          let pending = bookCache.get(cacheKey);
          if (!pending) {
            pending = fetchBookWithRetry(adapter, venue.exchangeSymbol, depth, timeoutMs);
            bookCache.set(cacheKey, pending);
          }
          const rawBook = await pending;
          books.set(cacheKey, {
            rawBook,
            book: normalizeBookForMarket(rawBook, venue.market),
          });
        } catch (error) {
          bookCache.delete(cacheKey);
          fetchErrors.push({
            base: group.base,
            quote: group.quote,
            venueId: venue.venueId,
            exchangeSymbol: venue.exchangeSymbol,
            error: String(error),
          });
        }
      }),
    );
    if (books.size < 2) continue;
    rawDepthByGroup.set(group.key, rawDepthForGroup(group, books));
    const evaluated = evaluateGroupDepth(group, books, {
      notionals,
      minNetBps,
      now: Date.now(),
    });
    allOpportunities.push(...evaluated.opportunities);
    for (const buy of group.venues) {
      for (const sell of group.venues) {
        if (buy.venueId === sell.venueId) continue;
        const sellCurrenciesWithBuyAlias = currenciesWithCodeAlias(
          currencyMap.get(sell.venueId) ?? [],
          sell.base,
          buy.base,
        );
        const transfer = assessTransferability({
          symbol: buy.base,
          leftVenue: buy.venueId,
          rightVenue: sell.venueId,
          left: currencyMap.get(buy.venueId) ?? [],
          right: sellCurrenciesWithBuyAlias,
        });
        const buyBook = books.get(depthBookKey(buy))?.book;
        const sellBook = books.get(depthBookKey(sell))?.book;
        if (!buyBook || !sellBook) continue;
        for (const notional of notionals) {
          const result = simulateDepthTrade({
            base: group.base,
            quote: group.quote,
            buyVenueId: buy.venueId,
            sellVenueId: sell.venueId,
            buyMarket: buy.market,
            sellMarket: sell.market,
            buyBook,
            sellBook,
            notionalUsd: notional,
            buyFeeBps: buy.takerFeeBps,
            sellFeeBps: sell.takerFeeBps,
          });
          if (!result.ok || result.trade.netBps.lt(minNetBps)) continue;
          executableInventoryCandidates.push({
            ...result.trade,
            identity: group.contract,
            identityStatus: 'verified',
            assetIdentityVerified: true,
            executable: true,
            buyBase: buy.base,
            sellBase: sell.base,
            transfer,
            mode: transfer.verdict === 'transferable' ? 'transfer_or_inventory' : 'inventory_only',
            executionStatus: 'PUBLIC_DEPTH_CANDIDATE_NOT_AN_ORDER_OR_REALIZED_PNL',
            requires:
              'Actual owned base inventory on sell venue, USDT on buy venue, fresh two-leg orderbook at submission, and fill reconciliation.',
          });
        }
      }
    }
    for (const [reason, count] of Object.entries(evaluated.rejectionReasons)) {
      rejectionReasons[reason] = (rejectionReasons[reason] ?? 0) + count;
    }
  }
  allOpportunities.sort((left, right) => right.pnlUsd.comparedTo(left.pnlUsd));
  executableInventoryCandidates.sort((left, right) =>
    new Decimal(String(right.pnlUsd)).comparedTo(new Decimal(String(left.pnlUsd))),
  );
  const signalOutput = isolatedSignals.map((signal) => {
    const depthRows = rawDepthByGroup.get(signal.groupKey);
    return {
      ...signal,
      ...(depthRows ? { spotDepth: depthRows } : {}),
    };
  });
  const report = {
    generatedAt: new Date().toISOString(),
    mode: 'multivenue-spot-scan-with-isolated-spot-signals',
    params: {
      venues,
      perpVenues,
      quotes,
      proxyUrl: proxyUrl ?? null,
      depth,
      topN,
      maxIsolated,
      notionals: notionals.map((value) => value.toFixed()),
      minGrossBps: minGrossBps.toFixed(),
      minBboNetBps: minBboNetBps.toFixed(),
      maxGrossBps: maxGrossBps.toFixed(),
      minNetBps: minNetBps.toFixed(),
      minVolume: minVolume.toFixed(),
      maxVolume: maxVolume.toFixed(),
      maxTickerAgeMs,
      maxPriceScaleRatio: maxPriceScaleRatio.toFixed(),
      isolatedMinBps: isolatedMinBps.toFixed(),
      peerMaxDeviationBps: peerMaxDeviationBps.toFixed(),
      spotPerpMinDivergenceBps: spotPerpMinDivergenceBps.toFixed(),
      requirePerpConfirmation,
      takerFeeBps: Object.fromEntries(
        Object.entries(feeOverrides).map(([venueId, fee]) => [venueId, fee.toFixed()]),
      ),
    },
    venues: loadResults.map((result) => ({
      venueId: result.venueId,
      marketType: result.marketType,
      status: result.error ? 'error' : 'ok',
      markets: result.markets.length,
      tickers: result.tickers.length,
      currencies: result.currencies.length,
      currencyError: result.currencyError ?? null,
      elapsedMs: result.elapsedMs,
      error: result.error ?? null,
    })),
    spotGroups: groups.length,
    spreadScreens: spreads.length,
    tickerPreScreenOnly: true,
    tickerPreScreenNote:
      'topSpreadScreens is a ticker bid/ask pre-screen only, not profit. Only depthOpportunities use full L2 depth after taker fees.',
    topSpreadScreens: spreads.slice(0, Math.max(0, reportSpreads)),
    depthTargets: targets,
    depthOpportunities: allOpportunities,
    depthOpportunityNote:
      'Verified contract groups only; unknown, conflict, and ambiguous asset identities are never executable.',
    unknownIdentityPairs,
    identityConflicts,
    identityAmbiguous,
    symbolOnlyResearchGroups,
    executableInventoryCandidates,
    depthRejectionReasons: rejectionReasons,
    isolatedSpotSignals: signalOutput,
    rawSpotDepth: [...rawDepthByGroup.entries()].map(([key, rows]) => ({ key, rows })),
    fetchErrors,
    elapsedMs: Date.now() - startedAt,
  };
  mkdirSync(dirname(outputPath), { recursive: true });
  writeFileSync(outputPath, `${JSON.stringify(jsonSafe(report), null, 2)}\n`, 'utf8');

  console.log('=== MULTI-VENUE LIVE SCAN ===');
  for (const result of loadResults) {
    console.log(
      `${result.marketType.padEnd(4)} ${result.venueId.padEnd(8)} ${result.error ? 'ERROR' : 'OK'} ` +
        `markets=${result.markets.length} tickers=${result.tickers.length} ` +
        `${result.error ?? ''}`,
    );
  }
  console.log(
    `groups=${groups.length} spreadScreens=${spreads.length} isolatedSignals=${isolatedSignals.length} ` +
      `depthTargets=${targets.length} depthOpportunities=${allOpportunities.length} ` +
      `symbolOnlyResearchGroups=${symbolOnlyResearchGroups.length} ` +
      `unknownIdentityPairs=${unknownIdentityPairs.length} assetConflicts=${identityConflicts.length} ` +
      `identityAmbiguous=${identityAmbiguous.length} inventoryCandidates=${executableInventoryCandidates.length}`,
  );
  console.log('--- TOP DEPTH OPPORTUNITIES (3/5/10/20 USDT, full depth, after taker fees) ---');
  for (const [index, row] of allOpportunities.slice(0, 20).entries()) {
    console.log(
      `${index + 1}. ${row.base}/${row.quote} ${row.buyVenueId}->${row.sellVenueId} ` +
        `${row.buySymbol}->${row.sellSymbol} ` +
        `notional=${row.requestedNotionalUsd.toFixed()} pnl=${row.pnlUsd.toFixed(6)} ` +
        `netBps=${row.netBps.toFixed(2)} base=${row.baseAmount.toFixed(4)} ` +
        `buy=${row.buyAveragePrice.toFixed(8)} sell=${row.sellAveragePrice.toFixed(8)} ` +
        `books=${row.buyBookAgeMs}/${row.sellBookAgeMs}ms`,
    );
  }
  console.log(
    '--- VERIFIED SAME-ASSET DEPTH CANDIDATES (inventory required, not realized PnL) ---',
  );
  for (const [index, row] of executableInventoryCandidates.slice(0, 20).entries()) {
    console.log(
      `${index + 1}. ${row.base}/${row.quote} ${row.buyVenueId}->${row.sellVenueId} ` +
        `notional=${new Decimal(String(row.requestedNotionalUsd)).toFixed()} ` +
        `modelPnl=${new Decimal(String(row.pnlUsd)).toFixed(6)} ` +
        `mode=${row.mode} transfer=${(row.transfer as { verdict: string }).verdict}`,
    );
  }
  console.log('--- TOP ISOLATED SPOT SIGNALS (spot vs own perp / other spot) ---');
  for (const [index, signal] of isolatedSignals.slice(0, 20).entries()) {
    console.log(
      `${index + 1}. ${signal.base}/${signal.quote} venue=${signal.venueId} side=${signal.side} ` +
        `peerDevBps=${signal.spotVsPeerMedianBps.toFixed(1)} ` +
        `perp=${signal.perpConfirmed ? 'confirmed' : 'not-confirmed'} ` +
        `spotVsPerpBps=${signal.spotVsOwnPerpBps?.toFixed(1) ?? '-'} ` +
        `action=${signal.action}`,
    );
  }
  console.log(`report=${outputPath}`);
}

const invokedPath = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : '';
if (import.meta.url === invokedPath) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
