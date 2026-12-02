import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Decimal, type MarketMetadata, type OrderBookSnapshot } from '@arb/core';
import type { SpotGroup, TickerMetadataFreshness } from '../discover-multivenue-live.js';
import { CaptureWriteError, CaptureWritePath } from './capture-write-path.js';
import { simulateWalkTrade, type BookLevel, type TickBook } from './tick-backtest.js';

const TEN_THOUSAND = new Decimal(10_000);
const ZERO = new Decimal(0);
const ONE = new Decimal(1);

export const DEFAULT_TWO_WAY_QUOTE = 'USDT';
export const DEFAULT_TWO_WAY_VENUES = ['gateio', 'bitget', 'kucoin'] as const;
export const DEFAULT_TWO_WAY_CLIP_USD = new Decimal(5);
export const DEFAULT_TWO_WAY_DEPTH = 20;
export const DEFAULT_TWO_WAY_EVAL_MS = 1_000;
export const DEFAULT_TWO_WAY_MAX_BOOK_AGE_MS = 5_000;
export const DEFAULT_TWO_WAY_MAX_PAIR_SKEW_MS = 1_500;
export const DEFAULT_TWO_WAY_MIN_VOLUME_USD = new Decimal(50_000);
export const DEFAULT_TWO_WAY_MAX_VENUE_SPREAD_BPS = new Decimal(300);
export const DEFAULT_TWO_WAY_MAX_PRICE_SCALE_RATIO = new Decimal(5);
export const DEFAULT_TWO_WAY_MAX_CANDIDATES = 6;
export const DEFAULT_TWO_WAY_ACTIVITY_WINDOW_MS = 60_000;
export const DEFAULT_TWO_WAY_EPISODE_GAP_MS = 10_000;
export const DEFAULT_TWO_WAY_EARLY_REJECT_MS = 30_000;
export const DEFAULT_TWO_WAY_MIN_CYCLE_OBSERVATIONS = 30;

export type TwoWayFeeSource =
  'cli' | 'account' | 'ccxt' | 'config' | 'market' | 'default' | 'unknown';

export interface TwoWayMarket {
  venueId: string;
  exchangeSymbol: string;
  unifiedSymbol: string;
  base: string;
  quote: string;
  baseMultiplier?: string;
  volumeUsd?: string;
  takerFeeBps?: string;
  feeSource: TwoWayFeeSource;
  metadataFreshness: TickerMetadataFreshness;
  metadataTimestamp?: number;
  metadataAgeMs?: number;
}

export interface TwoWayBboDirection {
  buyVenueId: string;
  sellVenueId: string;
  grossBps: string;
  netBps: string | null;
  feeStatus: 'KNOWN' | 'UNKNOWN';
}

export interface TwoWayCandidate {
  identityKey: string;
  base: string;
  quote: string;
  chain: string;
  address: string;
  venues: TwoWayMarket[];
  minVolumeUsd: string | null;
  maxVenueSpreadBps: string | null;
  maxAbsBboCrossBps: string | null;
  bboDirections: TwoWayBboDirection[];
  selectionScore: string;
  selectionReasons: string[];
  explicitBase: boolean;
  metadataWarnings: string[];
  autoExecutionEligible: boolean;
  autoExecutionBlockers: string[];
}

export interface TwoWayBookSnapshot {
  identityKey: string;
  venueId: string;
  exchangeSymbol: string;
  unifiedSymbol: string;
  base: string;
  quote: string;
  fetchedAt: number;
  receivedAt: number;
  exchangeTimestamp?: number;
  sequence?: number;
  source: 'websocket' | 'rest' | 'replay';
  bids: BookLevel[];
  asks: BookLevel[];
  takerFeeBps?: string;
  feeSource: TwoWayFeeSource;
  fingerprint: string;
}

export interface TwoWayDirectionEvaluation {
  buyVenueId: string;
  sellVenueId: string;
  executable: boolean;
  reason?: string;
  requestedNotionalUsd: string;
  baseAmount?: string;
  quoteSpent?: string;
  quoteReceived?: string;
  buyVwap?: string;
  sellVwap?: string;
  grossBps?: string;
  feeBps?: string;
  netBps?: string | null;
  grossPnlUsd?: string;
  pnlUsd?: string | null;
  buyLevelsConsumed?: number;
  sellLevelsConsumed?: number;
  buyFeeBps?: string;
  sellFeeBps?: string;
  buyFeeSource: TwoWayFeeSource;
  sellFeeSource: TwoWayFeeSource;
  feeStatus: 'KNOWN' | 'UNKNOWN';
}

export interface TwoWayActivity {
  evidence: 'BOTH_SIDES' | 'ONE_SIDE' | 'NONE' | 'UNKNOWN';
  windowMs: number;
  byVenue: Array<{
    venueId: string;
    exchangeSymbol: string;
    state: string;
    tradesPersisted: number;
    nearbyTradeCount: number;
    lastTradeReceivedAt: number | null;
  }>;
}

export interface TwoWayObservation {
  identityKey: string;
  observedAt: number;
  fingerprint: string;
  status: 'VALID' | 'MISSING_BOOK' | 'STALE_BOOK' | 'PAIR_SKEW' | 'INVALID_BOOK';
  reason?: string;
  pairSkewMs: number | null;
  exchangeSkewMs: number | null;
  directions: TwoWayDirectionEvaluation[];
  bestDirection: string | null;
  positiveDirections: string[];
  bothPositive: boolean;
  activity: TwoWayActivity;
}

export interface TwoWayEpisode {
  identityKey: string;
  direction: string;
  buyVenueId: string;
  sellVenueId: string;
  startedAt: number;
  endedAt: number;
  samples: number;
  peakNetBps: string;
  meanNetBps: string;
  firstNetBps: string;
  lastNetBps: string;
}

export interface TwoWayDirectionReport {
  direction: string;
  positiveSamples: number;
  knownFeeSamples: number;
  unknownFeeSamples: number;
  positiveEpisodes: number;
  positiveDurationMs: number;
  maxPositiveEpisodeMs: number;
  peakNetBps: string | null;
  latestNetBps: string | null;
}

export interface TwoWayIdentityReport {
  identityKey: string;
  base: string;
  quote: string;
  venues: string[];
  observationCount: number;
  duplicateEvaluations: number;
  validObservationCount: number;
  priceCrossings: number;
  bothPositiveObservations: number;
  directions: TwoWayDirectionReport[];
  episodes: TwoWayEpisode[];
  activity: TwoWayActivity;
  activityTradesPerMinute: string | null;
  cycleStatus:
    | 'BIDIRECTIONAL_REGRESSION'
    | 'BIDIRECTIONAL_NO_CROSS'
    | 'ONE_WAY_ONLY'
    | 'NO_POSITIVE_EDGE'
    | 'UNKNOWN_FEES'
    | 'INSUFFICIENT_DATA';
  earlyRejection: boolean;
  earlyRejectionReason: string | null;
  rankingScore: string;
  metadataFreshness: TickerMetadataFreshness;
  metadataWarnings: string[];
  autoExecutionEligible: boolean;
  autoExecutionBlockers: string[];
  researchOnly: true;
}

export interface TwoWaySessionReport {
  sessionId: string;
  startedAt: number;
  endedAt: number;
  quote: string;
  clipUsd: string;
  candidates: TwoWayIdentityReport[];
}

export interface SelectTwoWayCandidatesOptions {
  venues: readonly string[];
  bases?: readonly string[];
  quote?: string;
  minVolumeUsd?: Decimal;
  maxVenueSpreadBps?: Decimal;
  maxCandidates?: number;
  feeOverrides?: Readonly<Record<string, Decimal>>;
}

export interface EvaluateTwoWayObservationOptions {
  clipUsd: Decimal;
  maxBookAgeMs: number;
  maxPairSkewMs: number;
  maxFutureSkewMs?: number;
  activity: TwoWayActivity;
}

export interface BuildTwoWayReportOptions {
  episodeGapMs?: number;
  earlyRejectMs?: number;
  minCycleObservations?: number;
  endAt: number;
}

function normalizeCode(value: string): string {
  return value.trim().toUpperCase();
}

function positiveInteger(value: number, label: string): number {
  if (!Number.isInteger(value) || value <= 0) throw new Error(`${label} must be positive`);
  return value;
}

function safeDecimal(value: string | undefined): Decimal | undefined {
  if (value === undefined) return undefined;
  const parsed = new Decimal(value);
  return parsed.isFinite() ? parsed : undefined;
}

function baseMultiplier(market: TwoWayMarket): Decimal {
  const multiplier = safeDecimal(market.baseMultiplier) ?? ONE;
  if (multiplier.lte(0)) throw new Error(`invalid base multiplier for ${market.venueId}`);
  return multiplier;
}

function levelFingerprint(levels: readonly BookLevel[]): string {
  return levels.map((level) => `${level.price.toFixed()}:${level.amount.toFixed()}`).join(',');
}

export function bookFingerprint(book: {
  venueId: string;
  exchangeSymbol: string;
  bids: readonly BookLevel[];
  asks: readonly BookLevel[];
}): string {
  const hash = createHash('sha256');
  hash.update(book.venueId);
  hash.update('|');
  hash.update(book.exchangeSymbol);
  hash.update('|');
  hash.update(levelFingerprint(book.bids));
  hash.update('|');
  hash.update(levelFingerprint(book.asks));
  return hash.digest('hex');
}

export function normalizeTwoWayBook(
  book: OrderBookSnapshot,
  market: TwoWayMarket,
  identityKey: string,
): TwoWayBookSnapshot | undefined {
  const fetchedAt = Number(book.fetchedAt);
  const receivedAt = Number(book.receivedAt ?? book.fetchedAt);
  if (!Number.isFinite(fetchedAt) || fetchedAt <= 0) return undefined;
  if (!Number.isFinite(receivedAt) || receivedAt <= 0) return undefined;
  const multiplier = baseMultiplier(market);
  const normalize = (levels: readonly { price: Decimal; amount: Decimal }[]): BookLevel[] =>
    levels
      .filter(
        (level) =>
          level.price.isFinite() &&
          level.price.gt(0) &&
          level.amount.isFinite() &&
          level.amount.gt(0),
      )
      .map((level) => ({
        price: level.price.div(multiplier),
        amount: level.amount.mul(multiplier),
      }))
      .filter((level) => level.price.isFinite() && level.amount.isFinite())
      .sort((left, right) => right.price.comparedTo(left.price));
  const bids = normalize(book.bids);
  const asks = normalize(book.asks);
  if (bids.length === 0 || asks.length === 0) return undefined;
  asks.sort((left, right) => left.price.comparedTo(right.price));
  const snapshot: TwoWayBookSnapshot = {
    identityKey,
    venueId: market.venueId,
    exchangeSymbol: market.exchangeSymbol,
    unifiedSymbol: market.unifiedSymbol,
    base: market.base,
    quote: market.quote,
    fetchedAt,
    receivedAt,
    source: book.source,
    bids,
    asks,
    feeSource: market.feeSource,
    ...(market.takerFeeBps !== undefined ? { takerFeeBps: market.takerFeeBps } : {}),
    ...(book.exchangeTimestamp !== undefined && Number.isFinite(book.exchangeTimestamp)
      ? { exchangeTimestamp: Math.trunc(book.exchangeTimestamp) }
      : {}),
    ...(book.sequence !== undefined && Number.isFinite(book.sequence)
      ? { sequence: Math.trunc(book.sequence) }
      : {}),
    fingerprint: '',
  };
  snapshot.fingerprint = bookFingerprint(snapshot);
  return snapshot;
}

export function resolveTwoWayFee(
  market: MarketMetadata,
  overrides: Readonly<Record<string, Decimal>> = {},
): { bps?: Decimal; source: TwoWayFeeSource } {
  const override = overrides[market.venueId];
  if (override !== undefined) {
    if (!override.isFinite() || override.lt(0))
      throw new Error(`invalid fee for ${market.venueId}`);
    return { bps: override, source: 'cli' };
  }
  if (market.feeTakerBps?.isFinite() && market.feeTakerBps.gte(0)) {
    if (market.feeProvenance === 'account') return { bps: market.feeTakerBps, source: 'account' };
    if (market.feeProvenance === 'ccxt') return { bps: market.feeTakerBps, source: 'ccxt' };
    if (market.feeProvenance === 'config') return { bps: market.feeTakerBps, source: 'config' };
    return { bps: market.feeTakerBps, source: 'market' };
  }
  return { source: 'unknown' };
}

function marketFromTicker(
  group: SpotGroup,
  venueId: string,
  feeOverrides: Readonly<Record<string, Decimal>>,
): TwoWayMarket | undefined {
  const ticker = group.venues.find((venue) => venue.venueId === venueId);
  if (!ticker) return undefined;
  const fee = resolveTwoWayFee(ticker.market, feeOverrides);
  return {
    venueId: ticker.venueId,
    exchangeSymbol: ticker.exchangeSymbol,
    unifiedSymbol: ticker.market.unifiedSymbol,
    base: ticker.base,
    quote: ticker.quote,
    ...(ticker.market.baseMultiplier
      ? { baseMultiplier: ticker.market.baseMultiplier.toFixed() }
      : {}),
    ...(ticker.quoteVolume?.isFinite() ? { volumeUsd: ticker.quoteVolume.toFixed() } : {}),
    ...(fee.bps ? { takerFeeBps: fee.bps.toFixed() } : {}),
    feeSource: fee.source,
    metadataFreshness: ticker.metadataFreshness ?? 'unknown',
    metadataTimestamp: ticker.timestamp,
    ...(ticker.metadataAgeMs !== undefined ? { metadataAgeMs: ticker.metadataAgeMs } : {}),
  };
}

function metadataWarningsForVenue(market: TwoWayMarket): string[] {
  if (market.metadataFreshness === 'stale') {
    return [`stale_ticker_metadata:${market.venueId}:${market.metadataAgeMs ?? 'unknown'}ms`];
  }
  if (market.metadataFreshness === 'unknown') {
    return [`unknown_ticker_metadata_freshness:${market.venueId}`];
  }
  return [];
}

function autoExecutionBlockersForVenue(market: TwoWayMarket): string[] {
  return [
    ...metadataWarningsForVenue(market),
    ...(market.feeSource === 'unknown' ? [`unknown_taker_fee:${market.venueId}`] : []),
  ];
}

function aggregateMetadataFreshness(venues: readonly TwoWayMarket[]): TickerMetadataFreshness {
  if (venues.some((venue) => venue.metadataFreshness === 'stale')) return 'stale';
  if (venues.some((venue) => venue.metadataFreshness === 'unknown')) return 'unknown';
  return 'fresh';
}

function bboDirections(
  venues: readonly TwoWayMarket[],
  group: SpotGroup,
  clipUsd: Decimal,
): TwoWayBboDirection[] {
  const result: TwoWayBboDirection[] = [];
  for (const buy of venues) {
    for (const sell of venues) {
      if (buy.venueId === sell.venueId) continue;
      const buyTicker = group.venues.find((row) => row.venueId === buy.venueId);
      const sellTicker = group.venues.find((row) => row.venueId === sell.venueId);
      if (!buyTicker || !sellTicker) continue;
      const buyBook: TickBook = {
        id: 0,
        venueId: buy.venueId,
        unifiedSymbol: buy.unifiedSymbol,
        fetchedAt: buyTicker.timestamp,
        bids: [{ price: buyTicker.bid, amount: clipUsd.div(buyTicker.ask) }],
        asks: [{ price: buyTicker.ask, amount: clipUsd.div(buyTicker.ask) }],
      };
      const sellBook: TickBook = {
        id: 0,
        venueId: sell.venueId,
        unifiedSymbol: sell.unifiedSymbol,
        fetchedAt: sellTicker.timestamp,
        bids: [{ price: sellTicker.bid, amount: clipUsd.div(buyTicker.ask) }],
        asks: [{ price: sellTicker.ask, amount: clipUsd.div(buyTicker.ask) }],
      };
      const buyFee = safeDecimal(buy.takerFeeBps);
      const sellFee = safeDecimal(sell.takerFeeBps);
      const feeKnown = buyFee !== undefined && sellFee !== undefined;
      const simulated = simulateWalkTrade({
        buyBook,
        sellBook,
        notional: clipUsd,
        buyFeeBps: buyFee ?? ZERO,
        sellFeeBps: sellFee ?? ZERO,
      });
      if (!simulated.ok) continue;
      result.push({
        buyVenueId: buy.venueId,
        sellVenueId: sell.venueId,
        grossBps: simulated.trade.grossBps.toFixed(),
        netBps: feeKnown ? simulated.trade.netBps.toFixed() : null,
        feeStatus: feeKnown ? 'KNOWN' : 'UNKNOWN',
      });
    }
  }
  return result;
}

function candidateScore(minVolumeUsd: Decimal | null, maxVenueSpread: Decimal | null): Decimal {
  const volumeScore =
    minVolumeUsd && minVolumeUsd.gt(0)
      ? minVolumeUsd.plus(1).ln().div(new Decimal(10).ln()).mul(100)
      : ZERO;
  const spreadPenalty = maxVenueSpread
    ? Decimal.min(new Decimal(1_000), maxVenueSpread.abs()).mul(new Decimal('0.1'))
    : ZERO;
  return volumeScore.minus(spreadPenalty);
}

function maxVenueSpreadBps(group: SpotGroup, venues: readonly TwoWayMarket[]): Decimal | null {
  const spreads = venues.map((venue) => {
    const ticker = group.venues.find((row) => row.venueId === venue.venueId);
    if (!ticker) return undefined;
    const mid = ticker.bid.plus(ticker.ask).div(2);
    if (!mid.isFinite() || mid.lte(0)) return undefined;
    return ticker.ask.minus(ticker.bid).div(mid).mul(TEN_THOUSAND);
  });
  if (spreads.some((spread) => spread === undefined)) return null;
  let maximum = ZERO;
  for (const spread of spreads) {
    if (spread === undefined) return null;
    maximum = Decimal.max(maximum, spread);
  }
  return maximum;
}

export function buildTwoWayCandidate(
  group: SpotGroup,
  options: SelectTwoWayCandidatesOptions,
): TwoWayCandidate | undefined {
  if (!group.contract || group.venues.length < 2) return undefined;
  const allowed = new Set(options.venues.map((venue) => venue.toLowerCase()));
  const venues = group.venues
    .filter((ticker) => allowed.has(ticker.venueId.toLowerCase()))
    .map((ticker) => marketFromTicker(group, ticker.venueId, options.feeOverrides ?? {}))
    .filter((market): market is TwoWayMarket => market !== undefined)
    .sort((left, right) => left.venueId.localeCompare(right.venueId));
  if (venues.length < 2) return undefined;
  const quote = normalizeCode(options.quote ?? DEFAULT_TWO_WAY_QUOTE);
  if (normalizeCode(group.quote) !== quote) return undefined;
  const volumes = venues
    .map((venue) => safeDecimal(venue.volumeUsd))
    .filter((value): value is Decimal => value !== undefined);
  const minVolumeUsd =
    volumes.length === venues.length
      ? volumes.reduce((minimum, value) => (value.lt(minimum) ? value : minimum), volumes[0]!)
      : null;
  const directions = bboDirections(venues, group, DEFAULT_TWO_WAY_CLIP_USD);
  const venueSpread = maxVenueSpreadBps(group, venues);
  const metadataWarnings = venues.flatMap(metadataWarningsForVenue);
  const autoExecutionBlockers = venues.flatMap(autoExecutionBlockersForVenue);
  const maxAbsCrossBps =
    directions.length === 0
      ? null
      : directions.reduce(
          (maximum, direction) => Decimal.max(maximum, new Decimal(direction.grossBps).abs()),
          ZERO,
        );
  return {
    identityKey: `${group.contract.chain}:${group.contract.address}`,
    base: normalizeCode(group.base),
    quote,
    chain: group.contract.chain,
    address: group.contract.address,
    venues,
    minVolumeUsd: minVolumeUsd?.toFixed() ?? null,
    maxVenueSpreadBps: venueSpread?.toFixed() ?? null,
    maxAbsBboCrossBps: maxAbsCrossBps?.toFixed() ?? null,
    bboDirections: directions,
    selectionScore: candidateScore(minVolumeUsd, venueSpread).toFixed(),
    selectionReasons: ['verified_same_contract'],
    explicitBase: false,
    metadataWarnings,
    autoExecutionEligible: autoExecutionBlockers.length === 0,
    autoExecutionBlockers,
  };
}

export function selectTwoWayCandidates(
  groups: readonly SpotGroup[],
  options: SelectTwoWayCandidatesOptions,
): TwoWayCandidate[] {
  const bases = new Set((options.bases ?? []).map(normalizeCode));
  const minVolume = options.minVolumeUsd ?? DEFAULT_TWO_WAY_MIN_VOLUME_USD;
  const maxVenueSpread = options.maxVenueSpreadBps ?? DEFAULT_TWO_WAY_MAX_VENUE_SPREAD_BPS;
  const maxCandidates = positiveInteger(
    options.maxCandidates ?? DEFAULT_TWO_WAY_MAX_CANDIDATES,
    'maxCandidates',
  );
  const candidates: TwoWayCandidate[] = [];
  for (const group of groups) {
    const candidate = buildTwoWayCandidate(group, options);
    if (!candidate) continue;
    const explicit = bases.has(normalizeCode(candidate.base));
    const volumeOk =
      candidate.minVolumeUsd !== null && new Decimal(candidate.minVolumeUsd).gte(minVolume);
    const spreadOk =
      candidate.maxVenueSpreadBps !== null &&
      new Decimal(candidate.maxVenueSpreadBps).lte(maxVenueSpread);
    if (bases.size > 0 && !explicit) continue;
    if (!explicit && (!volumeOk || !spreadOk)) continue;
    candidate.explicitBase = explicit;
    candidate.selectionReasons = explicit
      ? ['verified_same_contract', 'explicit_base']
      : [
          'verified_same_contract',
          volumeOk ? 'min_volume_ok' : 'min_volume_unknown',
          spreadOk ? 'venue_bbo_spread_within_bound' : 'venue_bbo_spread_above_bound',
        ];
    candidates.push(candidate);
  }
  return candidates
    .sort(
      (left, right) =>
        new Decimal(right.selectionScore).comparedTo(new Decimal(left.selectionScore)) ||
        left.identityKey.localeCompare(right.identityKey),
    )
    .slice(0, maxCandidates);
}

function feeForVenue(
  candidate: TwoWayCandidate,
  venueId: string,
): { bps?: Decimal; source: TwoWayFeeSource } {
  const market = candidate.venues.find((venue) => venue.venueId === venueId);
  if (!market) return { source: 'unknown' };
  const bps = safeDecimal(market.takerFeeBps);
  return bps !== undefined ? { bps, source: market.feeSource } : { source: market.feeSource };
}

function tickBookFromSnapshot(book: TwoWayBookSnapshot): TickBook {
  return {
    id: 0,
    venueId: book.venueId,
    unifiedSymbol: book.unifiedSymbol,
    fetchedAt: book.receivedAt,
    bids: book.bids,
    asks: book.asks,
  };
}

function evaluateDirection(
  candidate: TwoWayCandidate,
  buyBook: TwoWayBookSnapshot,
  sellBook: TwoWayBookSnapshot,
  clipUsd: Decimal,
): TwoWayDirectionEvaluation {
  const buyFee = feeForVenue(candidate, buyBook.venueId);
  const sellFee = feeForVenue(candidate, sellBook.venueId);
  const feeKnown = buyFee.bps !== undefined && sellFee.bps !== undefined;
  const simulated = simulateWalkTrade({
    buyBook: tickBookFromSnapshot(buyBook),
    sellBook: tickBookFromSnapshot(sellBook),
    notional: clipUsd,
    buyFeeBps: buyFee.bps ?? ZERO,
    sellFeeBps: sellFee.bps ?? ZERO,
  });
  const base = {
    buyVenueId: buyBook.venueId,
    sellVenueId: sellBook.venueId,
    requestedNotionalUsd: clipUsd.toFixed(),
    buyFeeSource: buyFee.source,
    sellFeeSource: sellFee.source,
    feeStatus: feeKnown ? ('KNOWN' as const) : ('UNKNOWN' as const),
  };
  if (!simulated.ok) {
    return {
      ...base,
      executable: false,
      reason: simulated.reason,
    };
  }
  return {
    ...base,
    executable: true,
    baseAmount: simulated.trade.baseAmount.toFixed(),
    quoteSpent: simulated.trade.quoteSpent.toFixed(),
    quoteReceived: simulated.trade.quoteReceived.toFixed(),
    buyVwap: simulated.trade.quoteSpent.div(simulated.trade.baseAmount).toFixed(),
    sellVwap: simulated.trade.quoteReceived.div(simulated.trade.baseAmount).toFixed(),
    grossBps: simulated.trade.grossBps.toFixed(),
    ...(feeKnown ? { feeBps: simulated.trade.feesBps.toFixed() } : {}),
    netBps: feeKnown ? simulated.trade.netBps.toFixed() : null,
    grossPnlUsd: simulated.trade.pnlUsd.toFixed(),
    pnlUsd: feeKnown ? simulated.trade.pnlUsd.toFixed() : null,
    buyLevelsConsumed: simulated.trade.buyLevelsConsumed,
    sellLevelsConsumed: simulated.trade.sellLevelsConsumed,
    ...(buyFee.bps ? { buyFeeBps: buyFee.bps.toFixed() } : {}),
    ...(sellFee.bps ? { sellFeeBps: sellFee.bps.toFixed() } : {}),
  };
}

function directionKey(direction: TwoWayDirectionEvaluation): string {
  return `${direction.buyVenueId}->${direction.sellVenueId}`;
}

export function evaluateTwoWayObservation(
  candidate: TwoWayCandidate,
  books: ReadonlyMap<string, TwoWayBookSnapshot>,
  now: number,
  options: EvaluateTwoWayObservationOptions,
): TwoWayObservation {
  const maxFutureSkewMs = options.maxFutureSkewMs ?? 5_000;
  const snapshots: TwoWayBookSnapshot[] = [];
  for (const venue of candidate.venues) {
    const book = books.get(venue.venueId);
    if (!book) {
      return {
        identityKey: candidate.identityKey,
        observedAt: now,
        fingerprint: `${candidate.identityKey}|missing|${venue.venueId}`,
        status: 'MISSING_BOOK',
        reason: `missing_book:${venue.venueId}`,
        pairSkewMs: null,
        exchangeSkewMs: null,
        directions: [],
        bestDirection: null,
        positiveDirections: [],
        bothPositive: false,
        activity: options.activity,
      };
    }
    snapshots.push(book);
  }
  const fingerprint = `${candidate.identityKey}|${snapshots
    .map((book) => `${book.venueId}:${book.fingerprint}`)
    .sort()
    .join('|')}`;
  const stale = snapshots.find((book) => now - book.receivedAt > options.maxBookAgeMs);
  if (stale) {
    return {
      identityKey: candidate.identityKey,
      observedAt: now,
      fingerprint,
      status: 'STALE_BOOK',
      reason: `stale_book:${stale.venueId}:${now - stale.receivedAt}ms`,
      pairSkewMs: pairSkew(snapshots),
      exchangeSkewMs: exchangeSkew(snapshots),
      directions: [],
      bestDirection: null,
      positiveDirections: [],
      bothPositive: false,
      activity: options.activity,
    };
  }
  const future = snapshots.find((book) => book.receivedAt - now > maxFutureSkewMs);
  if (future) {
    return {
      identityKey: candidate.identityKey,
      observedAt: now,
      fingerprint,
      status: 'INVALID_BOOK',
      reason: `future_book:${future.venueId}:${future.receivedAt - now}ms`,
      pairSkewMs: pairSkew(snapshots),
      exchangeSkewMs: exchangeSkew(snapshots),
      directions: [],
      bestDirection: null,
      positiveDirections: [],
      bothPositive: false,
      activity: options.activity,
    };
  }
  const receivedSkew = pairSkew(snapshots);
  if (receivedSkew !== null && receivedSkew > options.maxPairSkewMs) {
    return {
      identityKey: candidate.identityKey,
      observedAt: now,
      fingerprint,
      status: 'PAIR_SKEW',
      reason: `pair_skew:${receivedSkew}ms`,
      pairSkewMs: receivedSkew,
      exchangeSkewMs: exchangeSkew(snapshots),
      directions: [],
      bestDirection: null,
      positiveDirections: [],
      bothPositive: false,
      activity: options.activity,
    };
  }
  const directions: TwoWayDirectionEvaluation[] = [];
  for (const buy of snapshots) {
    for (const sell of snapshots) {
      if (buy.venueId === sell.venueId) continue;
      directions.push(evaluateDirection(candidate, buy, sell, options.clipUsd));
    }
  }
  const known = directions.filter(
    (direction) =>
      direction.executable && direction.netBps !== null && direction.netBps !== undefined,
  );
  const best = known.reduce<TwoWayDirectionEvaluation | undefined>((current, direction) => {
    if (!current) return direction;
    return new Decimal(direction.netBps!).gt(new Decimal(current.netBps!)) ? direction : current;
  }, undefined);
  const positiveDirections = known
    .filter((direction) => new Decimal(direction.netBps!).gt(0))
    .map(directionKey);
  return {
    identityKey: candidate.identityKey,
    observedAt: now,
    fingerprint,
    status: 'VALID',
    pairSkewMs: receivedSkew,
    exchangeSkewMs: exchangeSkew(snapshots),
    directions,
    bestDirection: best ? directionKey(best) : null,
    positiveDirections,
    bothPositive: positiveDirections.length >= 2,
    activity: options.activity,
  };
}

function pairSkew(books: readonly TwoWayBookSnapshot[]): number | null {
  if (books.length < 2) return null;
  const times = books.map((book) => book.receivedAt);
  return Math.max(...times) - Math.min(...times);
}

function exchangeSkew(books: readonly TwoWayBookSnapshot[]): number | null {
  const times = books
    .map((book) => book.exchangeTimestamp)
    .filter((value): value is number => value !== undefined && Number.isFinite(value));
  if (times.length < books.length) return null;
  return Math.max(...times) - Math.min(...times);
}

function directionNet(observation: TwoWayObservation, key: string): Decimal | null {
  const direction = observation.directions.find((row) => directionKey(row) === key);
  if (!direction || direction.netBps === null || direction.netBps === undefined) return null;
  return new Decimal(direction.netBps);
}

function buildEpisodes(
  identityKey: string,
  observations: readonly TwoWayObservation[],
  gapMs: number,
): TwoWayEpisode[] {
  const episodes: TwoWayEpisode[] = [];
  const open = new Map<string, TwoWayEpisode & { nets: Decimal[] }>();
  for (const observation of observations) {
    if (observation.status !== 'VALID') continue;
    const present = new Set<string>();
    for (const direction of observation.directions) {
      if (!direction.executable || direction.netBps === null || direction.netBps === undefined)
        continue;
      const key = directionKey(direction);
      const net = new Decimal(direction.netBps);
      if (net.lte(0)) continue;
      present.add(key);
      const current = open.get(key);
      if (current && observation.observedAt - current.endedAt <= gapMs) {
        current.endedAt = observation.observedAt;
        current.samples += 1;
        current.nets.push(net);
        if (net.gt(new Decimal(current.peakNetBps))) current.peakNetBps = net.toFixed();
        current.lastNetBps = net.toFixed();
      } else {
        if (current) episodes.push(finalizeEpisode(current));
        open.set(key, {
          identityKey,
          direction: key,
          buyVenueId: direction.buyVenueId,
          sellVenueId: direction.sellVenueId,
          startedAt: observation.observedAt,
          endedAt: observation.observedAt,
          samples: 1,
          peakNetBps: net.toFixed(),
          meanNetBps: net.toFixed(),
          firstNetBps: net.toFixed(),
          lastNetBps: net.toFixed(),
          nets: [net],
        });
      }
    }
    for (const [key, current] of [...open.entries()]) {
      if (present.has(key)) continue;
      episodes.push(finalizeEpisode(current));
      open.delete(key);
    }
  }
  for (const current of open.values()) episodes.push(finalizeEpisode(current));
  return episodes.sort(
    (left, right) =>
      left.startedAt - right.startedAt || left.direction.localeCompare(right.direction),
  );
}

function finalizeEpisode(episode: TwoWayEpisode & { nets: Decimal[] }): TwoWayEpisode {
  const mean = episode.nets.reduce((sum, net) => sum.plus(net), ZERO).div(episode.nets.length);
  return {
    identityKey: episode.identityKey,
    direction: episode.direction,
    buyVenueId: episode.buyVenueId,
    sellVenueId: episode.sellVenueId,
    startedAt: episode.startedAt,
    endedAt: episode.endedAt,
    samples: episode.samples,
    peakNetBps: episode.peakNetBps,
    meanNetBps: mean.toFixed(),
    firstNetBps: episode.firstNetBps,
    lastNetBps: episode.lastNetBps,
  };
}

function directionReports(
  candidate: TwoWayCandidate,
  observations: readonly TwoWayObservation[],
  episodes: readonly TwoWayEpisode[],
): TwoWayDirectionReport[] {
  const keys = candidate.venues.flatMap((buy) =>
    candidate.venues
      .filter((sell) => sell.venueId !== buy.venueId)
      .map((sell) => `${buy.venueId}->${sell.venueId}`),
  );
  return keys.map((direction) => {
    const positiveSamples = observations.reduce(
      (count, observation) =>
        count +
        (observation.directions.some(
          (row) =>
            directionKey(row) === direction &&
            row.executable &&
            row.netBps !== null &&
            row.netBps !== undefined &&
            new Decimal(row.netBps).gt(0),
        )
          ? 1
          : 0),
      0,
    );
    const knownFeeSamples = observations.reduce(
      (count, observation) =>
        count +
        (observation.directions.some(
          (row) => directionKey(row) === direction && row.feeStatus === 'KNOWN',
        )
          ? 1
          : 0),
      0,
    );
    const unknownFeeSamples = observations.reduce(
      (count, observation) =>
        count +
        (observation.directions.some(
          (row) => directionKey(row) === direction && row.feeStatus === 'UNKNOWN',
        )
          ? 1
          : 0),
      0,
    );
    const matching = episodes.filter((episode) => episode.direction === direction);
    const positiveDurationMs = matching.reduce(
      (sum, episode) => sum + Math.max(0, episode.endedAt - episode.startedAt),
      0,
    );
    const maxPositiveEpisodeMs = matching.reduce(
      (maximum, episode) => Math.max(maximum, episode.endedAt - episode.startedAt),
      0,
    );
    const peakNetBps = matching.reduce<string | null>((peak, episode) => {
      if (peak === null) return episode.peakNetBps;
      return new Decimal(episode.peakNetBps).gt(new Decimal(peak)) ? episode.peakNetBps : peak;
    }, null);
    const latestNetBps =
      observations.length === 0
        ? null
        : (() => {
            for (let index = observations.length - 1; index >= 0; index -= 1) {
              const net = directionNet(observations[index]!, direction);
              if (net !== null) return net.toFixed();
            }
            return null;
          })();
    return {
      direction,
      positiveSamples,
      knownFeeSamples,
      unknownFeeSamples,
      positiveEpisodes: matching.length,
      positiveDurationMs,
      maxPositiveEpisodeMs,
      peakNetBps,
      latestNetBps,
    };
  });
}

function countCrossings(observations: readonly TwoWayObservation[]): number {
  let crossings = 0;
  let previous: string | null = null;
  for (const observation of observations) {
    if (observation.status !== 'VALID') continue;
    const positive = observation.positiveDirections;
    if (positive.length !== 1) {
      previous = null;
      continue;
    }
    const current = positive[0]!;
    if (previous !== null && previous !== current) crossings += 1;
    previous = current;
  }
  return crossings;
}

function classifyCycle(
  directions: readonly TwoWayDirectionReport[],
  crossings: number,
  observations: number,
  minCycleObservations: number,
  unknownFees: boolean,
): TwoWayIdentityReport['cycleStatus'] {
  if (observations < minCycleObservations) return 'INSUFFICIENT_DATA';
  const positive = directions.filter((direction) => direction.positiveSamples > 0);
  if (positive.length === 0 && unknownFees) return 'UNKNOWN_FEES';
  if (positive.length === 0) return 'NO_POSITIVE_EDGE';
  if (positive.length === 1) return 'ONE_WAY_ONLY';
  return crossings > 0 ? 'BIDIRECTIONAL_REGRESSION' : 'BIDIRECTIONAL_NO_CROSS';
}

function activityTradesPerMinute(activity: TwoWayActivity, durationMs: number): Decimal | null {
  const trades = activity.byVenue.reduce((sum, venue) => sum + venue.tradesPersisted, 0);
  if (durationMs <= 0) return null;
  return new Decimal(trades).div(durationMs).mul(60_000);
}

export function buildTwoWayIdentityReport(
  candidate: TwoWayCandidate,
  observations: readonly TwoWayObservation[],
  activity: TwoWayActivity,
  duplicateEvaluations: number,
  options: BuildTwoWayReportOptions,
): TwoWayIdentityReport {
  const gapMs = options.episodeGapMs ?? DEFAULT_TWO_WAY_EPISODE_GAP_MS;
  const episodes = buildEpisodes(candidate.identityKey, observations, gapMs);
  const directions = directionReports(candidate, observations, episodes);
  const crossings = countCrossings(observations);
  const validObservationCount = observations.filter((row) => row.status === 'VALID').length;
  const bothPositiveObservations = observations.filter((row) => row.bothPositive).length;
  const unknownFees = directions.every(
    (direction) => direction.knownFeeSamples === 0 && direction.unknownFeeSamples > 0,
  );
  const cycleStatus = classifyCycle(
    directions,
    crossings,
    validObservationCount,
    options.minCycleObservations ?? DEFAULT_TWO_WAY_MIN_CYCLE_OBSERVATIONS,
    unknownFees,
  );
  const activityPerMinute =
    observations.length === 0
      ? null
      : activityTradesPerMinute(activity, Math.max(1, options.endAt - observations[0]!.observedAt));
  const minPositiveDuration = directions.reduce(
    (minimum, direction) => Math.min(minimum, direction.positiveDurationMs),
    Number.POSITIVE_INFINITY,
  );
  const rankingScore = new Decimal(Number.isFinite(minPositiveDuration) ? minPositiveDuration : 0)
    .div(1_000)
    .plus(crossings * 100)
    .plus(bothPositiveObservations * 10)
    .plus(activityPerMinute ?? ZERO);
  const oneWay = directions.find((direction) => direction.positiveSamples > 0);
  const reverse = oneWay
    ? directions.find((direction) => direction.direction !== oneWay.direction)
    : undefined;
  const earlyRejection =
    oneWay !== undefined &&
    reverse !== undefined &&
    oneWay.positiveSamples > 0 &&
    reverse.positiveSamples === 0 &&
    oneWay.positiveDurationMs >= (options.earlyRejectMs ?? DEFAULT_TWO_WAY_EARLY_REJECT_MS) &&
    validObservationCount >= 2;
  return {
    identityKey: candidate.identityKey,
    base: candidate.base,
    quote: candidate.quote,
    venues: candidate.venues.map((venue) => venue.venueId),
    observationCount: observations.length,
    duplicateEvaluations,
    validObservationCount,
    priceCrossings: crossings,
    bothPositiveObservations,
    directions,
    episodes,
    activity,
    activityTradesPerMinute: activityPerMinute?.toFixed(2) ?? null,
    cycleStatus,
    earlyRejection,
    earlyRejectionReason: earlyRejection
      ? `one_way_positive_for_${oneWay.positiveDurationMs}ms_without_reverse_positive_evidence`
      : null,
    rankingScore: rankingScore.toFixed(6),
    metadataFreshness: aggregateMetadataFreshness(candidate.venues),
    metadataWarnings: candidate.metadataWarnings,
    autoExecutionEligible: candidate.autoExecutionEligible,
    autoExecutionBlockers: candidate.autoExecutionBlockers,
    researchOnly: true,
  };
}

const TWO_WAY_BOOK_INSERT_SQL = `
  INSERT INTO two_way_books(
    session_id, identity_key, venue_id, exchange_symbol, fetched_at, received_at,
    exchange_timestamp, sequence, source, bids_json, asks_json, taker_fee_bps,
    fee_source, fingerprint
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`;

export const TWO_WAY_SCHEMA = `
  CREATE TABLE IF NOT EXISTS two_way_sessions (
    session_id TEXT PRIMARY KEY,
    started_at INTEGER NOT NULL,
    ended_at INTEGER,
    status TEXT NOT NULL DEFAULT 'CAPTURING',
    config_json TEXT NOT NULL,
    research_only INTEGER NOT NULL DEFAULT 1
  );
  CREATE TABLE IF NOT EXISTS two_way_candidates (
    session_id TEXT NOT NULL,
    identity_key TEXT NOT NULL,
    base TEXT NOT NULL,
    quote TEXT NOT NULL,
    chain TEXT NOT NULL,
    address TEXT NOT NULL,
    venues_json TEXT NOT NULL,
    min_volume_usd TEXT,
    max_abs_bbo_cross_bps TEXT,
    bbo_directions_json TEXT NOT NULL,
    selection_score TEXT NOT NULL,
    selection_reasons_json TEXT NOT NULL,
    explicit_base INTEGER NOT NULL,
    PRIMARY KEY (session_id, identity_key)
  );
  CREATE TABLE IF NOT EXISTS two_way_books (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL,
    identity_key TEXT NOT NULL,
    venue_id TEXT NOT NULL,
    exchange_symbol TEXT NOT NULL,
    fetched_at INTEGER NOT NULL,
    received_at INTEGER NOT NULL,
    exchange_timestamp INTEGER,
    sequence INTEGER,
    source TEXT NOT NULL,
    bids_json TEXT NOT NULL,
    asks_json TEXT NOT NULL,
    taker_fee_bps TEXT,
    fee_source TEXT NOT NULL,
    fingerprint TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS two_way_books_identity_time_idx
    ON two_way_books(session_id, identity_key, received_at);
  CREATE TABLE IF NOT EXISTS two_way_observations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL,
    identity_key TEXT NOT NULL,
    observed_at INTEGER NOT NULL,
    fingerprint TEXT NOT NULL,
    status TEXT NOT NULL,
    reason TEXT,
    pair_skew_ms INTEGER,
    exchange_skew_ms INTEGER,
    directions_json TEXT NOT NULL,
    activity_json TEXT NOT NULL,
    best_direction TEXT,
    both_positive INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS two_way_observations_identity_time_idx
    ON two_way_observations(session_id, identity_key, observed_at);
  CREATE TABLE IF NOT EXISTS two_way_episodes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL,
    identity_key TEXT NOT NULL,
    direction TEXT NOT NULL,
    buy_venue_id TEXT NOT NULL,
    sell_venue_id TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    ended_at INTEGER NOT NULL,
    samples INTEGER NOT NULL,
    peak_net_bps TEXT NOT NULL,
    mean_net_bps TEXT NOT NULL,
    first_net_bps TEXT NOT NULL,
    last_net_bps TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS two_way_report (
    session_id TEXT NOT NULL,
    identity_key TEXT NOT NULL,
    report_json TEXT NOT NULL,
    PRIMARY KEY (session_id, identity_key)
  );
  CREATE TABLE IF NOT EXISTS two_way_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL,
    identity_key TEXT,
    observed_at INTEGER NOT NULL,
    event TEXT NOT NULL,
    message TEXT,
    details_json TEXT
  );
`;

export interface TwoWayCandidateStoreOptions {
  sessionId?: string;
  database?: DatabaseSync;
  databasePath?: string;
  jsonlPath?: string;
  clock?: () => number;
}

function jsonLevels(levels: readonly BookLevel[]): string {
  return JSON.stringify(levels.map((level) => [level.price.toFixed(), level.amount.toFixed()]));
}

function jsonValue(value: unknown): string {
  return JSON.stringify(value);
}

export class TwoWayCandidateStore {
  readonly sessionId: string;
  readonly #database: DatabaseSync | undefined;
  readonly #writePath: CaptureWritePath;
  readonly #jsonlPath: string | undefined;
  readonly #clock: () => number;
  readonly #insertBook: ReturnType<DatabaseSync['prepare']> | undefined;
  readonly #insertObservation: ReturnType<DatabaseSync['prepare']> | undefined;

  constructor(options: TwoWayCandidateStoreOptions) {
    this.sessionId = options.sessionId ?? `two-way-${Date.now()}`;
    this.#database = options.database;
    this.#writePath = new CaptureWritePath(
      options.databasePath ? { databasePath: options.databasePath } : {},
    );
    this.#jsonlPath = options.jsonlPath;
    this.#clock = options.clock ?? Date.now;
    if (!this.#database && !this.#jsonlPath) {
      throw new Error('two-way store requires a database or jsonlPath');
    }
    if (this.#database) {
      this.#database.exec(TWO_WAY_SCHEMA);
      this.#insertBook = this.#database.prepare(TWO_WAY_BOOK_INSERT_SQL);
      this.#insertObservation = this.#database.prepare(`
        INSERT INTO two_way_observations(
          session_id, identity_key, observed_at, fingerprint, status, reason, pair_skew_ms,
          exchange_skew_ms, directions_json, activity_json, best_direction, both_positive
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
    }
    if (this.#jsonlPath) {
      mkdirSync(dirname(this.#jsonlPath), { recursive: true });
    }
  }

  writeHealth(): ReturnType<CaptureWritePath['health']> {
    return this.#writePath.health();
  }

  recordSession(config: Record<string, unknown>, startedAt = this.#clock()): void {
    this.#database
      ?.prepare(
        `INSERT OR REPLACE INTO two_way_sessions(session_id, started_at, ended_at, config_json, research_only)
       VALUES (?, ?, NULL, ?, 1)`,
      )
      .run(this.sessionId, startedAt, jsonValue(config));
    this.#append({
      kind: 'session',
      sessionId: this.sessionId,
      startedAt,
      config,
      researchOnly: true,
    });
  }

  finishSession(endedAt = this.#clock(), status: 'COMPLETED' | 'DEGRADED' = 'COMPLETED'): void {
    this.#database
      ?.prepare(`UPDATE two_way_sessions SET ended_at = ?, status = ? WHERE session_id = ?`)
      .run(endedAt, status, this.sessionId);
    this.#append({ kind: 'session_end', sessionId: this.sessionId, endedAt, status });
  }

  recordCandidate(candidate: TwoWayCandidate): void {
    this.#database
      ?.prepare(
        `INSERT OR REPLACE INTO two_way_candidates(
         session_id, identity_key, base, quote, chain, address, venues_json, min_volume_usd,
         max_abs_bbo_cross_bps, bbo_directions_json, selection_score, selection_reasons_json,
         explicit_base
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        this.sessionId,
        candidate.identityKey,
        candidate.base,
        candidate.quote,
        candidate.chain,
        candidate.address,
        jsonValue(candidate.venues),
        candidate.minVolumeUsd,
        candidate.maxAbsBboCrossBps,
        jsonValue(candidate.bboDirections),
        candidate.selectionScore,
        jsonValue(candidate.selectionReasons),
        candidate.explicitBase ? 1 : 0,
      );
    this.#append({ kind: 'candidate', sessionId: this.sessionId, candidate });
  }

  recordBook(book: TwoWayBookSnapshot): void {
    if (this.#insertBook) {
      const context = {
        operation: 'two_way_books.insert',
        sql: TWO_WAY_BOOK_INSERT_SQL,
        row: {
          identityKey: book.identityKey,
          venueId: book.venueId,
          exchangeSymbol: book.exchangeSymbol,
          receivedAt: book.receivedAt,
          fingerprint: book.fingerprint,
        },
      } as const;
      const result = this.#writePath.run(context, () =>
        this.#insertBook!.run(
          this.sessionId,
          book.identityKey,
          book.venueId,
          book.exchangeSymbol,
          book.fetchedAt,
          book.receivedAt,
          book.exchangeTimestamp ?? null,
          book.sequence ?? null,
          book.source,
          jsonLevels(book.bids),
          jsonLevels(book.asks),
          book.takerFeeBps ?? null,
          book.feeSource,
          book.fingerprint,
        ),
      );
      if (Number(result.changes) !== 1) {
        throw new CaptureWriteError(context, new Error(`inserted ${String(result.changes)} rows`));
      }
    }
    this.#append({
      kind: 'book',
      sessionId: this.sessionId,
      identityKey: book.identityKey,
      venueId: book.venueId,
      exchangeSymbol: book.exchangeSymbol,
      fetchedAt: book.fetchedAt,
      receivedAt: book.receivedAt,
      exchangeTimestamp: book.exchangeTimestamp ?? null,
      sequence: book.sequence ?? null,
      source: book.source,
      bids: book.bids.map((level) => [level.price.toFixed(), level.amount.toFixed()]),
      asks: book.asks.map((level) => [level.price.toFixed(), level.amount.toFixed()]),
      takerFeeBps: book.takerFeeBps ?? null,
      feeSource: book.feeSource,
      fingerprint: book.fingerprint,
    });
  }

  recordObservation(observation: TwoWayObservation): void {
    this.#insertObservation?.run(
      this.sessionId,
      observation.identityKey,
      observation.observedAt,
      observation.fingerprint,
      observation.status,
      observation.reason ?? null,
      observation.pairSkewMs,
      observation.exchangeSkewMs,
      jsonValue(observation.directions),
      jsonValue(observation.activity),
      observation.bestDirection,
      observation.bothPositive ? 1 : 0,
    );
    this.#append({ kind: 'observation', sessionId: this.sessionId, observation });
  }

  recordEpisodes(identityKey: string, episodes: readonly TwoWayEpisode[]): void {
    const insert = this.#database?.prepare(
      `INSERT INTO two_way_episodes(
         session_id, identity_key, direction, buy_venue_id, sell_venue_id, started_at, ended_at,
         samples, peak_net_bps, mean_net_bps, first_net_bps, last_net_bps
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const episode of episodes) {
      insert?.run(
        this.sessionId,
        identityKey,
        episode.direction,
        episode.buyVenueId,
        episode.sellVenueId,
        episode.startedAt,
        episode.endedAt,
        episode.samples,
        episode.peakNetBps,
        episode.meanNetBps,
        episode.firstNetBps,
        episode.lastNetBps,
      );
      this.#append({ kind: 'episode', sessionId: this.sessionId, identityKey, episode });
    }
  }

  recordReport(report: TwoWayIdentityReport): void {
    this.#database
      ?.prepare(
        `INSERT OR REPLACE INTO two_way_report(session_id, identity_key, report_json)
       VALUES (?, ?, ?)`,
      )
      .run(this.sessionId, report.identityKey, jsonValue(report));
    this.#append({ kind: 'report', sessionId: this.sessionId, report });
  }

  recordEvent(
    event: string,
    message?: string,
    identityKey?: string,
    details?: unknown,
    observedAt = this.#clock(),
  ): void {
    this.#database
      ?.prepare(
        `INSERT INTO two_way_events(session_id, identity_key, observed_at, event, message, details_json)
       VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        this.sessionId,
        identityKey ?? null,
        observedAt,
        event,
        message ?? null,
        details === undefined ? null : jsonValue(details),
      );
    this.#append({
      kind: 'event',
      sessionId: this.sessionId,
      identityKey: identityKey ?? null,
      observedAt,
      event,
      message: message ?? null,
      details: details ?? null,
    });
  }

  #append(value: Record<string, unknown>): void {
    if (!this.#jsonlPath) return;
    appendFileSync(this.#jsonlPath, `${jsonValue(value)}\n`, 'utf8');
  }
}
