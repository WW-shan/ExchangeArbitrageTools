import { existsSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { Decimal, isUsableAddress, normalizeAddress, normalizeChain } from '@arb/core';
import type {
  ActiveReplayGroupSelection,
  ActiveReplaySelectionFile,
} from './active-replay-capture.js';

export const ACTIVE_CANDIDATE_VENUES = ['gateio', 'bitget'] as const;
export type ActiveCandidateVenue = (typeof ACTIVE_CANDIDATE_VENUES)[number];

const DEFAULT_LOOKBACK_MS = 300_000;
const DEFAULT_MIN_TRADES_PER_VENUE = 5;
const DEFAULT_MIN_KNOWN_AGGRESSOR_RATIO = 0.95;
const DEFAULT_MIN_VALID_L2_EVENTS = 2;
const DEFAULT_MIN_BOTH_SIDES_EVENTS = 1;
const DEFAULT_MIN_TRANSIENT_EPISODES = 1;
const DEFAULT_MIN_REVERSE_EXECUTABLE_EPISODES = 0;
const DEFAULT_MAX_BOOK_AGE_MS = 5_000;
const DEFAULT_MAX_PAIR_SKEW_MS = 1_500;
const DEFAULT_MAX_ACTIVITY_AGE_MS = 180_000;
const DEFAULT_MIN_EXECUTABLE_USD = new Decimal(5);
const ZERO = new Decimal(0);

export interface ActiveCandidateSelectionOptions {
  lookbackMs?: number;
  now?: number;
  minTradesPerVenue?: number;
  minKnownAggressorRatio?: number;
  minValidL2Events?: number;
  minBothSidesEvents?: number;
  minTransientEpisodes?: number;
  minReverseExecutableEpisodes?: number;
  maxBookAgeMs?: number;
  maxPairSkewMs?: number;
  maxActivityAgeMs?: number;
  minExecutableUsd?: Decimal;
}

export interface ActiveCandidateMarket {
  venueId: ActiveCandidateVenue;
  exchangeSymbol: string;
  unifiedSymbol: string;
  base: string;
  quote: string;
  volumeUsd: string | null;
  selectionObservations: number;
  firstSelectedAt: number;
  lastSelectedAt: number;
  identityKeyCount: number;
}

export interface ActiveCandidateVenueTrades {
  venueId: ActiveCandidateVenue;
  exchangeSymbol: string | null;
  tradeCount: number;
  knownAggressorCount: number;
  buyAggressorCount: number;
  sellAggressorCount: number;
  unknownAggressorCount: number;
  knownAggressorRatio: number | null;
  firstTradeAt: number | null;
  lastTradeAt: number | null;
}

export interface ActiveCandidateL2Evidence {
  eventCount: number;
  validEventCount: number;
  bothSidesEventCount: number;
  identityVerifiedEventCount: number;
  executableEventCount: number;
  firstEventAt: number | null;
  lastEventAt: number | null;
  minNetBps: string | null;
  maxNetBps: string | null;
  directions: Array<{ buyVenueId: string; sellVenueId: string; count: number }>;
}

export interface ActiveCandidateEpisodeEvidence {
  episodeCount: number;
  transientEpisodeCount: number;
  persistentEpisodeCount: number;
  closedEpisodeCount: number;
  openEpisodeCount: number;
  gapEpisodeCount: number;
  bothSidesEpisodeCount: number;
  reverseExecutableEpisodeCount: number;
  firstEpisodeAt: number | null;
  lastEpisodeAt: number | null;
  maxDurationMs: number;
  minEpisodeMaxNetBps: string | null;
  maxEpisodeMaxNetBps: string | null;
}

export interface ActiveCandidateGroupEvidence {
  rank: number;
  identityKey: string;
  chain: string;
  contract: string;
  base: string;
  venues: [ActiveCandidateVenue, ActiveCandidateVenue];
  markets: ActiveCandidateMarket[];
  selectionObservations: number;
  firstSelectedAt: number;
  lastSelectedAt: number;
  lastActivityAt: number | null;
  activityAgeMs: number | null;
  trades: ActiveCandidateVenueTrades[];
  l2: ActiveCandidateL2Evidence;
  episodes: ActiveCandidateEpisodeEvidence;
  score: number;
  eligible: boolean;
  failures: string[];
  warnings: string[];
  reasons: string[];
  executionEvidence: {
    makerQueue: 'UNKNOWN';
    actualHedgeFill: 'UNKNOWN';
    publicAggressorTrades: boolean;
    observableDualBook: boolean;
  };
}

export interface ActiveCandidateReport {
  schemaVersion: 1;
  generatedAt: string;
  source: {
    discoveryDb: string;
    discoveryJsonl: string;
    sessionIds: string[];
  };
  analysisWindow: {
    start: number;
    end: number;
    lookbackMs: number;
  };
  options: {
    minTradesPerVenue: number;
    minKnownAggressorRatio: number;
    minValidL2Events: number;
    minBothSidesEvents: number;
    minTransientEpisodes: number;
    minReverseExecutableEpisodes: number;
    maxBookAgeMs: number;
    maxPairSkewMs: number;
    maxActivityAgeMs: number;
    minExecutableUsd: string;
  };
  groupCount: number;
  eligibleGroupCount: number;
  groups: ActiveCandidateGroupEvidence[];
}

export interface ActiveCandidateSelectionFile extends ActiveReplaySelectionFile {
  source?: Record<string, unknown>;
  selectionBasis?: string;
}

interface IdentityParts {
  identityKey: string;
  chain: string;
  contract: string;
}

interface JsonlSelectionGroup {
  identityKey: string;
  base: string;
  venues: ActiveCandidateVenue[];
  observedAt: number;
  sessionId: string;
}

interface JsonlSelectedMarket {
  venueId: ActiveCandidateVenue;
  exchangeSymbol: string;
  unifiedSymbol: string;
  base: string;
  quote: string;
  identityKeys: string[];
  volumeUsd: string | null;
}

interface MarketAccumulator {
  venueId: ActiveCandidateVenue;
  exchangeSymbol: string;
  unifiedSymbol: string;
  base: string;
  quote: string;
  volumeUsd: string | null;
  selectionObservations: number;
  firstSelectedAt: number;
  lastSelectedAt: number;
  identityKeyCount: number;
}

export interface GroupAccumulator {
  identityKey: string;
  chain: string;
  contract: string;
  base: string;
  venues: ActiveCandidateVenue[];
  selectionObservations: number;
  firstSelectedAt: number;
  lastSelectedAt: number;
  markets: Map<ActiveCandidateVenue, MarketAccumulator>;
}

export interface JsonlParseResult {
  groups: Map<string, GroupAccumulator>;
  sessionIds: Set<string>;
  latestObservedAt: number | null;
  malformedLines: number;
}

interface RawTradeAggregate {
  trade_count: number;
  known_count: number;
  buy_count: number;
  sell_count: number;
  unknown_count: number;
  first_at: number | null;
  last_at: number | null;
}

interface RawCandidateEvent {
  identity_key: string;
  base: string;
  buy_venue_id: string;
  buy_symbol: string;
  sell_venue_id: string;
  sell_symbol: string;
  detected_at: number;
  buy_book_age_ms: number;
  sell_book_age_ms: number;
  pair_skew_ms: number;
  executable_notional_usd: string;
  net_bps: string;
  identity_match_json: string;
  data_source: string;
  payload_json: string;
}

interface RawEpisodeAggregate {
  episode_count: number;
  transient_count: number;
  persistent_count: number;
  closed_count: number;
  open_count: number;
  gap_count: number;
  both_sides_count: number;
  reverse_count: number;
  first_at: number | null;
  last_at: number | null;
  max_duration_ms: number;
  min_max_net_bps: string | null;
  max_max_net_bps: string | null;
}

interface CandidateEventEvidence {
  valid: boolean;
  bothSides: boolean;
  identityVerified: boolean;
  executable: boolean;
  buyVenueId: string;
  sellVenueId: string;
  netBps: Decimal;
}

function positiveInteger(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value <= 0) throw new Error('window thresholds must be positive');
  return value;
}

function nonNegativeInteger(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 0)
    throw new Error('window thresholds must be non-negative');
  return value;
}

function ratio(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isFinite(value) || value < 0 || value > 1)
    throw new Error('ratio must be within 0..1');
  return value;
}

function venueSet(group: JsonlSelectionGroup): Set<string> {
  return new Set(group.venues);
}

function parseIdentityKey(raw: string): IdentityParts | null {
  const separator = raw.indexOf(':');
  if (separator <= 0 || separator === raw.length - 1) return null;
  const rawChain = raw.slice(0, separator);
  const rawContract = raw.slice(separator + 1);
  if (!isUsableAddress(rawContract)) return null;
  const chain = normalizeChain(rawChain);
  const contract = normalizeAddress(rawContract, chain);
  if (chain.length === 0 || contract.length === 0) return null;
  return { identityKey: `${chain}:${contract}`, chain, contract };
}

function numberOrNull(value: unknown): number | null {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function decimalOrNull(value: unknown): Decimal | null {
  try {
    const parsed = new Decimal(String(value));
    return parsed.isFinite() ? parsed : null;
  } catch {
    return null;
  }
}

function parseJson(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'string' || value.trim().length === 0) return null;
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed !== null && typeof parsed === 'object'
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function normalizedBase(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const base = value.trim().toUpperCase();
  if (!/^[A-Z0-9]{1,30}$/.test(base)) return null;
  return base;
}

function normalizedVenue(value: unknown): ActiveCandidateVenue | null {
  if (typeof value !== 'string') return null;
  const venue = value.trim().toLowerCase();
  return venue === 'gateio' || venue === 'bitget' ? venue : null;
}

function selectedMarketFromRaw(value: unknown): JsonlSelectedMarket | null {
  if (value === null || typeof value !== 'object') return null;
  const market = value as Record<string, unknown>;
  const venueId = normalizedVenue(market.venueId);
  const exchangeSymbol = typeof market.symbol === 'string' ? market.symbol.trim() : '';
  const base = normalizedBase(market.base);
  const slash = exchangeSymbol.indexOf('/');
  if (!venueId || !base || slash <= 0) return null;
  const quote = exchangeSymbol
    .slice(slash + 1)
    .trim()
    .toUpperCase();
  if (quote !== 'USDT') return null;
  const identityKeys = Array.isArray(market.identityKeys)
    ? market.identityKeys.filter((item): item is string => typeof item === 'string')
    : [];
  return {
    venueId,
    exchangeSymbol,
    unifiedSymbol: `${base}/${quote}`,
    base,
    quote,
    identityKeys,
    volumeUsd: market.volumeUsd === undefined ? null : String(market.volumeUsd),
  };
}

function selectionGroupsFromRaw(value: unknown): JsonlSelectionGroup[] {
  if (!Array.isArray(value)) return [];
  const output: JsonlSelectionGroup[] = [];
  for (const item of value) {
    if (item === null || typeof item !== 'object') continue;
    const group = item as Record<string, unknown>;
    const identity =
      typeof group.identityKey === 'string' ? parseIdentityKey(group.identityKey) : null;
    const base = normalizedBase(group.base);
    if (!identity || !base) continue;
    const venues = Array.isArray(group.venues)
      ? [
          ...new Set(
            group.venues
              .map(normalizedVenue)
              .filter((venue): venue is ActiveCandidateVenue => venue !== null),
          ),
        ]
      : [];
    if (!ACTIVE_CANDIDATE_VENUES.every((venue) => venues.includes(venue))) continue;
    output.push({
      identityKey: identity.identityKey,
      base,
      venues: [ACTIVE_CANDIDATE_VENUES[0], ACTIVE_CANDIDATE_VENUES[1]],
      observedAt: 0,
      sessionId: '',
    });
  }
  return output;
}

function groupKey(identityKey: string, base: string): string {
  return `${identityKey}|${base}`;
}

function upsertMarket(
  group: GroupAccumulator,
  market: JsonlSelectedMarket,
  observedAt: number,
): void {
  const existing = group.markets.get(market.venueId);
  if (existing === undefined) {
    group.markets.set(market.venueId, {
      venueId: market.venueId,
      exchangeSymbol: market.exchangeSymbol,
      unifiedSymbol: market.unifiedSymbol,
      base: market.base,
      quote: market.quote,
      volumeUsd: market.volumeUsd,
      selectionObservations: 1,
      firstSelectedAt: observedAt,
      lastSelectedAt: observedAt,
      identityKeyCount: market.identityKeys.length,
    });
    return;
  }
  if (existing.exchangeSymbol !== market.exchangeSymbol) {
    const current = existing.exchangeSymbol.localeCompare(market.exchangeSymbol);
    if (current > 0) return;
  }
  existing.unifiedSymbol = market.unifiedSymbol;
  existing.base = market.base;
  existing.quote = market.quote;
  existing.volumeUsd = market.volumeUsd;
  existing.selectionObservations += 1;
  existing.firstSelectedAt = Math.min(existing.firstSelectedAt, observedAt);
  existing.lastSelectedAt = Math.max(existing.lastSelectedAt, observedAt);
  existing.identityKeyCount = Math.max(existing.identityKeyCount, market.identityKeys.length);
}

export function parseDiscoverySelectionJsonl(path: string): JsonlParseResult {
  const lines = readFileSync(path, 'utf8')
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/);
  const groups = new Map<string, GroupAccumulator>();
  const sessionIds = new Set<string>();
  let latestObservedAt: number | null = null;
  let malformedLines = 0;
  for (const line of lines) {
    if (line.trim().length === 0) continue;
    let record: Record<string, unknown>;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (parsed === null || typeof parsed !== 'object') {
        malformedLines += 1;
        continue;
      }
      record = parsed as Record<string, unknown>;
    } catch {
      malformedLines += 1;
      continue;
    }
    const sessionId = typeof record.sessionId === 'string' ? record.sessionId : '';
    if (sessionId) sessionIds.add(sessionId);
    if (record.recordType !== 'status' || record.status !== 'subscriptions_selected') continue;
    const observedAt = numberOrNull(record.observedAt);
    if (observedAt === null) continue;
    latestObservedAt =
      latestObservedAt === null ? observedAt : Math.max(latestObservedAt, observedAt);
    const details = record.details;
    if (details === null || typeof details !== 'object') continue;
    const detailsRecord = details as Record<string, unknown>;
    const rawGroups = selectionGroupsFromRaw(detailsRecord.groups);
    const markets = Array.isArray(detailsRecord.selectedMarkets)
      ? detailsRecord.selectedMarkets
          .map(selectedMarketFromRaw)
          .filter((market): market is JsonlSelectedMarket => market !== null)
      : [];
    const localKeys = new Set<string>();
    for (const rawGroup of rawGroups) {
      const key = groupKey(rawGroup.identityKey, rawGroup.base);
      if (localKeys.has(key)) continue;
      localKeys.add(key);
      let group = groups.get(key);
      if (group === undefined) {
        const identity = parseIdentityKey(rawGroup.identityKey);
        if (identity === null) continue;
        group = {
          identityKey: identity.identityKey,
          chain: identity.chain,
          contract: identity.contract,
          base: rawGroup.base,
          venues: rawGroup.venues,
          selectionObservations: 0,
          firstSelectedAt: observedAt,
          lastSelectedAt: observedAt,
          markets: new Map(),
        };
        groups.set(key, group);
      }
      group.selectionObservations += 1;
      group.firstSelectedAt = Math.min(group.firstSelectedAt, observedAt);
      group.lastSelectedAt = Math.max(group.lastSelectedAt, observedAt);
      const venues = venueSet(rawGroup);
      for (const market of markets) {
        if (!venues.has(market.venueId)) continue;
        if (
          !market.identityKeys.some(
            (item) => parseIdentityKey(item)?.identityKey === group!.identityKey,
          )
        ) {
          continue;
        }
        upsertMarket(group, market, observedAt);
      }
    }
  }
  return { groups, sessionIds, latestObservedAt, malformedLines };
}

function maxDatabaseTime(database: DatabaseSync): number | null {
  const checks: string[] = [];
  const tables = new Set(
    (
      database.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{
        name: string;
      }>
    ).map((row) => row.name),
  );
  if (tables.has('public_trades'))
    checks.push('SELECT MAX(local_received_at) AS value FROM public_trades');
  if (tables.has('realtime_candidate_events'))
    checks.push('SELECT MAX(detected_at) AS value FROM realtime_candidate_events');
  if (tables.has('realtime_spread_episodes'))
    checks.push('SELECT MAX(last_observed_at) AS value FROM realtime_spread_episodes');
  let latest: number | null = null;
  for (const sql of checks) {
    const value = numberOrNull((database.prepare(sql).get() as Record<string, unknown>).value);
    if (value !== null) latest = latest === null ? value : Math.max(latest, value);
  }
  return latest;
}

function tradeAggregate(
  database: DatabaseSync,
  venueId: ActiveCandidateVenue,
  exchangeSymbol: string | null,
  windowStart: number,
): ActiveCandidateVenueTrades {
  if (exchangeSymbol === null) {
    return {
      venueId,
      exchangeSymbol: null,
      tradeCount: 0,
      knownAggressorCount: 0,
      buyAggressorCount: 0,
      sellAggressorCount: 0,
      unknownAggressorCount: 0,
      knownAggressorRatio: null,
      firstTradeAt: null,
      lastTradeAt: null,
    };
  }
  const row = database
    .prepare(
      `SELECT COUNT(*) AS trade_count,
              COALESCE(SUM(CASE WHEN aggressor_side IN ('buy', 'sell') THEN 1 ELSE 0 END), 0) AS known_count,
              COALESCE(SUM(CASE WHEN aggressor_side = 'buy' THEN 1 ELSE 0 END), 0) AS buy_count,
              COALESCE(SUM(CASE WHEN aggressor_side = 'sell' THEN 1 ELSE 0 END), 0) AS sell_count,
              COALESCE(SUM(CASE WHEN aggressor_side IS NULL OR aggressor_side NOT IN ('buy', 'sell') THEN 1 ELSE 0 END), 0) AS unknown_count,
              MIN(local_received_at) AS first_at,
              MAX(local_received_at) AS last_at
         FROM public_trades
        WHERE venue_id = ? AND exchange_symbol = ? AND local_received_at >= ?`,
    )
    .get(venueId, exchangeSymbol, windowStart) as unknown as RawTradeAggregate;
  const tradeCount = Number(row.trade_count ?? 0);
  const knownAggressorCount = Number(row.known_count ?? 0);
  return {
    venueId,
    exchangeSymbol,
    tradeCount,
    knownAggressorCount,
    buyAggressorCount: Number(row.buy_count ?? 0),
    sellAggressorCount: Number(row.sell_count ?? 0),
    unknownAggressorCount: Number(row.unknown_count ?? 0),
    knownAggressorRatio: tradeCount === 0 ? null : knownAggressorCount / tradeCount,
    firstTradeAt: numberOrNull(row.first_at),
    lastTradeAt: numberOrNull(row.last_at),
  };
}

function eventEvidence(row: RawCandidateEvent, options: RequiredByOptions): CandidateEventEvidence {
  const payload = parseJson(row.payload_json);
  const identity = parseJson(row.identity_match_json);
  const arrays = [payload?.buyBids, payload?.buyAsks, payload?.sellBids, payload?.sellAsks];
  const dualBook = arrays.every((value) => Array.isArray(value) && value.length > 0);
  const netBps = decimalOrNull(row.net_bps) ?? ZERO;
  const executable = decimalOrNull(row.executable_notional_usd) ?? ZERO;
  return {
    valid:
      row.data_source === 'websocket_l2' &&
      dualBook &&
      Number(row.buy_book_age_ms) <= options.maxBookAgeMs &&
      Number(row.sell_book_age_ms) <= options.maxBookAgeMs &&
      Number(row.pair_skew_ms) <= options.maxPairSkewMs,
    bothSides: payload?.tradeEvidence === 'BOTH_SIDES',
    identityVerified: identity?.kind === 'same-asset',
    executable: executable.gte(options.minExecutableUsd),
    buyVenueId: row.buy_venue_id,
    sellVenueId: row.sell_venue_id,
    netBps,
  };
}

interface RequiredByOptions {
  maxBookAgeMs: number;
  maxPairSkewMs: number;
  minExecutableUsd: Decimal;
}

function eventAggregate(
  database: DatabaseSync,
  identityKey: string,
  windowStart: number,
  options: RequiredByOptions,
): ActiveCandidateL2Evidence {
  const rows = database
    .prepare(
      `SELECT identity_key, base, buy_venue_id, buy_symbol, sell_venue_id, sell_symbol,
              detected_at, buy_book_age_ms, sell_book_age_ms, pair_skew_ms,
              executable_notional_usd, net_bps, identity_match_json, data_source, payload_json
         FROM realtime_candidate_events
        WHERE identity_key = ? AND detected_at >= ?
        ORDER BY detected_at ASC`,
    )
    .all(identityKey, windowStart) as unknown as RawCandidateEvent[];
  const directions = new Map<string, number>();
  let validEventCount = 0;
  let bothSidesEventCount = 0;
  let identityVerifiedEventCount = 0;
  let executableEventCount = 0;
  let minNetBps: Decimal | null = null;
  let maxNetBps: Decimal | null = null;
  let firstEventAt: number | null = null;
  let lastEventAt: number | null = null;
  for (const row of rows) {
    const evidence = eventEvidence(row, options);
    if (!evidence.valid) continue;
    validEventCount += 1;
    if (evidence.bothSides) bothSidesEventCount += 1;
    if (evidence.identityVerified) identityVerifiedEventCount += 1;
    if (evidence.executable) executableEventCount += 1;
    const directionKey = `${evidence.buyVenueId}->${evidence.sellVenueId}`;
    directions.set(directionKey, (directions.get(directionKey) ?? 0) + 1);
    minNetBps = minNetBps === null || evidence.netBps.lt(minNetBps) ? evidence.netBps : minNetBps;
    maxNetBps = maxNetBps === null || evidence.netBps.gt(maxNetBps) ? evidence.netBps : maxNetBps;
    firstEventAt =
      firstEventAt === null ? row.detected_at : Math.min(firstEventAt, row.detected_at);
    lastEventAt = lastEventAt === null ? row.detected_at : Math.max(lastEventAt, row.detected_at);
  }
  return {
    eventCount: rows.length,
    validEventCount,
    bothSidesEventCount,
    identityVerifiedEventCount,
    executableEventCount,
    firstEventAt,
    lastEventAt,
    minNetBps: minNetBps?.toFixed() ?? null,
    maxNetBps: maxNetBps?.toFixed() ?? null,
    directions: [...directions.entries()]
      .map(([key, count]) => {
        const [buyVenueId, sellVenueId] = key.split('->');
        return {
          buyVenueId: buyVenueId ?? 'UNKNOWN',
          sellVenueId: sellVenueId ?? 'UNKNOWN',
          count,
        };
      })
      .sort(
        (left, right) =>
          right.count - left.count || left.buyVenueId.localeCompare(right.buyVenueId),
      ),
  };
}

function episodeAggregate(
  database: DatabaseSync,
  identityKey: string,
  windowStart: number,
): ActiveCandidateEpisodeEvidence {
  const row = database
    .prepare(
      `SELECT COUNT(*) AS episode_count,
              COALESCE(SUM(CASE WHEN transient = 1 THEN 1 ELSE 0 END), 0) AS transient_count,
              COALESCE(SUM(CASE WHEN transient = 0 THEN 1 ELSE 0 END), 0) AS persistent_count,
              COALESCE(SUM(CASE WHEN state = 'CLOSED' THEN 1 ELSE 0 END), 0) AS closed_count,
              COALESCE(SUM(CASE WHEN state = 'OPEN' THEN 1 ELSE 0 END), 0) AS open_count,
              COALESCE(SUM(CASE WHEN state = 'UNKNOWN_DUE_TO_GAP' THEN 1 ELSE 0 END), 0) AS gap_count,
              COALESCE(SUM(CASE WHEN trade_evidence = 'BOTH_SIDES' THEN 1 ELSE 0 END), 0) AS both_sides_count,
              COALESCE(SUM(CASE WHEN reverse_executable_seen = 1 THEN 1 ELSE 0 END), 0) AS reverse_count,
              MIN(started_at) AS first_at,
              MAX(last_observed_at) AS last_at,
              COALESCE(MAX(duration_ms), 0) AS max_duration_ms,
              MIN(max_net_bps) AS min_max_net_bps,
              MAX(max_net_bps) AS max_max_net_bps
         FROM realtime_spread_episodes
        WHERE identity_key = ? AND last_observed_at >= ?`,
    )
    .get(identityKey, windowStart) as unknown as RawEpisodeAggregate;
  return {
    episodeCount: Number(row.episode_count ?? 0),
    transientEpisodeCount: Number(row.transient_count ?? 0),
    persistentEpisodeCount: Number(row.persistent_count ?? 0),
    closedEpisodeCount: Number(row.closed_count ?? 0),
    openEpisodeCount: Number(row.open_count ?? 0),
    gapEpisodeCount: Number(row.gap_count ?? 0),
    bothSidesEpisodeCount: Number(row.both_sides_count ?? 0),
    reverseExecutableEpisodeCount: Number(row.reverse_count ?? 0),
    firstEpisodeAt: numberOrNull(row.first_at),
    lastEpisodeAt: numberOrNull(row.last_at),
    maxDurationMs: Number(row.max_duration_ms ?? 0),
    minEpisodeMaxNetBps: row.min_max_net_bps === null ? null : String(row.min_max_net_bps),
    maxEpisodeMaxNetBps: row.max_max_net_bps === null ? null : String(row.max_max_net_bps),
  };
}

function scoreGroup(input: {
  trades: readonly ActiveCandidateVenueTrades[];
  l2: ActiveCandidateL2Evidence;
  episodes: ActiveCandidateEpisodeEvidence;
  activityAgeMs: number | null;
}): number {
  const venueCounts = input.trades.map((trade) => trade.tradeCount);
  const minimumVenueTrades = venueCounts.length === 0 ? 0 : Math.min(...venueCounts);
  const bothSideVenueCount = input.trades.filter(
    (trade) => trade.buyAggressorCount > 0 && trade.sellAggressorCount > 0,
  ).length;
  const recencyBonus =
    input.activityAgeMs === null ? 0 : Math.max(0, 60 - Math.ceil(input.activityAgeMs / 1_000));
  return (
    Math.min(minimumVenueTrades, 50) * 4 +
    Math.min(input.l2.bothSidesEventCount, 20) * 12 +
    Math.min(input.episodes.transientEpisodeCount, 10) * 18 +
    Math.min(input.episodes.reverseExecutableEpisodeCount, 5) * 80 +
    bothSideVenueCount * 25 +
    recencyBonus -
    Math.max(0, 2 - bothSideVenueCount) * 35 -
    Math.min(input.episodes.persistentEpisodeCount, 10) * 8
  );
}

function evaluateGroup(input: {
  group: GroupAccumulator;
  database: DatabaseSync;
  windowStart: number;
  now: number;
  options: RequiredByOptions & {
    minTradesPerVenue: number;
    minKnownAggressorRatio: number;
    minValidL2Events: number;
    minBothSidesEvents: number;
    minTransientEpisodes: number;
    minReverseExecutableEpisodes: number;
    maxActivityAgeMs: number;
  };
}): ActiveCandidateGroupEvidence {
  const gateMarket = input.group.markets.get('gateio');
  const bitgetMarket = input.group.markets.get('bitget');
  const markets: ActiveCandidateMarket[] = [gateMarket, bitgetMarket]
    .filter((market): market is MarketAccumulator => market !== undefined)
    .map((market) => ({ ...market }));
  const trades = ACTIVE_CANDIDATE_VENUES.map((venueId) => {
    const market = input.group.markets.get(venueId);
    return tradeAggregate(
      input.database,
      venueId,
      market?.exchangeSymbol ?? null,
      input.windowStart,
    );
  });
  const l2 = eventAggregate(
    input.database,
    input.group.identityKey,
    input.windowStart,
    input.options,
  );
  const episodes = episodeAggregate(input.database, input.group.identityKey, input.windowStart);
  const activityTimes = [
    input.group.lastSelectedAt,
    ...trades.flatMap((trade) => (trade.lastTradeAt === null ? [] : [trade.lastTradeAt])),
    ...(l2.lastEventAt === null ? [] : [l2.lastEventAt]),
    ...(episodes.lastEpisodeAt === null ? [] : [episodes.lastEpisodeAt]),
  ];
  const lastActivityAt = activityTimes.length === 0 ? null : Math.max(...activityTimes);
  const activityAgeMs = lastActivityAt === null ? null : Math.max(0, input.now - lastActivityAt);
  const failures: string[] = [];
  const warnings: string[] = [];
  const reasons: string[] = [];
  if (gateMarket === undefined || bitgetMarket === undefined) {
    failures.push('market_symbol_missing_for_second_venue');
  }
  for (const trade of trades) {
    if (trade.tradeCount === 0) failures.push(`no_real_trades:${trade.venueId}`);
    if (trade.tradeCount > 0 && trade.tradeCount < input.options.minTradesPerVenue) {
      failures.push(`trade_count_below_min:${trade.venueId}`);
    }
    if (
      trade.knownAggressorRatio === null ||
      trade.knownAggressorRatio < input.options.minKnownAggressorRatio
    ) {
      failures.push(`unknown_aggressor_ratio_above_max:${trade.venueId}`);
    }
  }
  const buyAggressorCount = trades.reduce((sum, trade) => sum + trade.buyAggressorCount, 0);
  const sellAggressorCount = trades.reduce((sum, trade) => sum + trade.sellAggressorCount, 0);
  if (buyAggressorCount === 0) failures.push('no_buy_aggressor_trades');
  if (sellAggressorCount === 0) failures.push('no_sell_aggressor_trades');
  const bothSideVenues = trades.filter(
    (trade) => trade.buyAggressorCount > 0 && trade.sellAggressorCount > 0,
  );
  if (bothSideVenues.length === 1) {
    warnings.push(
      `one_sided_venue_trade_activity:${trades.find((trade) => !bothSideVenues.includes(trade))?.venueId ?? 'UNKNOWN'}`,
    );
  }
  if (l2.validEventCount < input.options.minValidL2Events) {
    failures.push('valid_dual_book_events_below_min');
  }
  if (l2.identityVerifiedEventCount === 0) failures.push('no_identity_verified_l2_event');
  if (l2.executableEventCount === 0) failures.push('no_executable_five_usd_l2_event');
  if (l2.bothSidesEventCount < input.options.minBothSidesEvents) {
    failures.push('both_sides_trade_evidence_below_min');
  }
  if (episodes.transientEpisodeCount < input.options.minTransientEpisodes) {
    failures.push('transient_episode_below_min');
  }
  if (episodes.reverseExecutableEpisodeCount < input.options.minReverseExecutableEpisodes) {
    failures.push('no_reverse_executable_episode');
  }
  if (episodes.persistentEpisodeCount > 0 && episodes.transientEpisodeCount === 0) {
    failures.push('persistent_spread_without_transient_evidence');
  }
  if (activityAgeMs === null || activityAgeMs > input.options.maxActivityAgeMs) {
    failures.push('stale_activity');
  }
  if (gateMarket !== undefined && gateMarket.identityKeyCount > 1) {
    warnings.push('multiple_contract_identities_share_gate_market');
  }
  if (bitgetMarket !== undefined && bitgetMarket.identityKeyCount > 1) {
    warnings.push('multiple_contract_identities_share_bitget_market');
  }
  for (const trade of trades) {
    if (trade.tradeCount > 0) reasons.push(`real_trades:${trade.venueId}:${trade.tradeCount}`);
    if (trade.knownAggressorRatio !== null) {
      reasons.push(
        `known_aggressor_ratio:${trade.venueId}:${trade.knownAggressorRatio.toFixed(4)}`,
      );
    }
  }
  if (l2.validEventCount > 0) reasons.push(`valid_l2_events:${l2.validEventCount}`);
  if (l2.bothSidesEventCount > 0) reasons.push(`both_sides_events:${l2.bothSidesEventCount}`);
  if (episodes.transientEpisodeCount > 0)
    reasons.push(`transient_episodes:${episodes.transientEpisodeCount}`);
  if (episodes.reverseExecutableEpisodeCount > 0) {
    reasons.push(`reverse_executable_episodes:${episodes.reverseExecutableEpisodeCount}`);
  }
  const score = scoreGroup({ trades, l2, episodes, activityAgeMs });
  return {
    rank: 0,
    identityKey: input.group.identityKey,
    chain: input.group.chain,
    contract: input.group.contract,
    base: input.group.base,
    venues: ['gateio', 'bitget'],
    markets,
    selectionObservations: input.group.selectionObservations,
    firstSelectedAt: input.group.firstSelectedAt,
    lastSelectedAt: input.group.lastSelectedAt,
    lastActivityAt,
    activityAgeMs,
    trades,
    l2,
    episodes,
    score,
    eligible: failures.length === 0,
    failures: [...new Set(failures)],
    warnings: [...new Set(warnings)],
    reasons,
    executionEvidence: {
      makerQueue: 'UNKNOWN',
      actualHedgeFill: 'UNKNOWN',
      publicAggressorTrades: trades.every((trade) => trade.tradeCount > 0),
      observableDualBook: l2.validEventCount > 0,
    },
  };
}

export function buildActiveCandidateReport(input: {
  database: DatabaseSync;
  discoveryDbPath: string;
  discoveryJsonlPath: string;
  jsonl: JsonlParseResult;
  options?: ActiveCandidateSelectionOptions;
}): ActiveCandidateReport {
  const lookbackMs = positiveInteger(input.options?.lookbackMs, DEFAULT_LOOKBACK_MS);
  const options = {
    minTradesPerVenue: positiveInteger(
      input.options?.minTradesPerVenue,
      DEFAULT_MIN_TRADES_PER_VENUE,
    ),
    minKnownAggressorRatio: ratio(
      input.options?.minKnownAggressorRatio,
      DEFAULT_MIN_KNOWN_AGGRESSOR_RATIO,
    ),
    minValidL2Events: positiveInteger(input.options?.minValidL2Events, DEFAULT_MIN_VALID_L2_EVENTS),
    minBothSidesEvents: positiveInteger(
      input.options?.minBothSidesEvents,
      DEFAULT_MIN_BOTH_SIDES_EVENTS,
    ),
    minTransientEpisodes: positiveInteger(
      input.options?.minTransientEpisodes,
      DEFAULT_MIN_TRANSIENT_EPISODES,
    ),
    minReverseExecutableEpisodes: nonNegativeInteger(
      input.options?.minReverseExecutableEpisodes,
      DEFAULT_MIN_REVERSE_EXECUTABLE_EPISODES,
    ),
    maxBookAgeMs: positiveInteger(input.options?.maxBookAgeMs, DEFAULT_MAX_BOOK_AGE_MS),
    maxPairSkewMs: positiveInteger(input.options?.maxPairSkewMs, DEFAULT_MAX_PAIR_SKEW_MS),
    maxActivityAgeMs: positiveInteger(input.options?.maxActivityAgeMs, DEFAULT_MAX_ACTIVITY_AGE_MS),
    minExecutableUsd: input.options?.minExecutableUsd ?? DEFAULT_MIN_EXECUTABLE_USD,
  };
  const latestDatabaseTime = maxDatabaseTime(input.database);
  const candidates = [latestDatabaseTime, input.jsonl.latestObservedAt, input.options?.now].filter(
    (value): value is number => value !== null && value !== undefined,
  );
  if (candidates.length === 0) throw new Error('discovery data has no usable timestamps');
  const now = Math.max(...candidates);
  const windowStart = now - lookbackMs;
  const groups = [...input.jsonl.groups.values()]
    .map((group) =>
      evaluateGroup({
        group,
        database: input.database,
        windowStart,
        now,
        options,
      }),
    )
    .sort((left, right) => {
      if (left.eligible !== right.eligible) return left.eligible ? -1 : 1;
      if (right.score !== left.score) return right.score - left.score;
      const leftMinimumTrades = Math.min(...left.trades.map((trade) => trade.tradeCount));
      const rightMinimumTrades = Math.min(...right.trades.map((trade) => trade.tradeCount));
      if (rightMinimumTrades !== leftMinimumTrades) return rightMinimumTrades - leftMinimumTrades;
      if (right.l2.bothSidesEventCount !== left.l2.bothSidesEventCount) {
        return right.l2.bothSidesEventCount - left.l2.bothSidesEventCount;
      }
      if (right.episodes.transientEpisodeCount !== left.episodes.transientEpisodeCount) {
        return right.episodes.transientEpisodeCount - left.episodes.transientEpisodeCount;
      }
      const baseOrder = left.base.localeCompare(right.base);
      return baseOrder !== 0 ? baseOrder : left.chain.localeCompare(right.chain);
    })
    .map((group, index) => ({ ...group, rank: index + 1 }));
  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    source: {
      discoveryDb: input.discoveryDbPath,
      discoveryJsonl: input.discoveryJsonlPath,
      sessionIds: [...input.jsonl.sessionIds].sort(),
    },
    analysisWindow: { start: windowStart, end: now, lookbackMs },
    options: {
      ...options,
      minExecutableUsd: options.minExecutableUsd.toFixed(),
    },
    groupCount: groups.length,
    eligibleGroupCount: groups.filter((group) => group.eligible).length,
    groups,
  };
}

function groupFromReport(
  group: ActiveCandidateGroupEvidence,
  report: ActiveCandidateReport,
): ActiveReplayGroupSelection {
  return {
    base: group.base,
    chain: group.chain,
    contract: group.contract,
    venues: [...group.venues],
    venuePair: 'bitget:gateio',
    activity: {
      rank: group.rank,
      identityKey: group.identityKey,
      score: group.score,
      sourceWindow: report.analysisWindow,
      markets: group.markets.map((market) => ({
        venueId: market.venueId,
        exchangeSymbol: market.exchangeSymbol,
        selectionObservations: market.selectionObservations,
      })),
      trades: group.trades,
      l2: group.l2,
      episodes: group.episodes,
      warnings: group.warnings,
      failures: group.failures,
      executionEvidence: group.executionEvidence,
    },
  };
}

export function buildActiveReplaySelectionFile(input: {
  report: ActiveCandidateReport;
  limit?: number;
}): ActiveCandidateSelectionFile {
  const limit = positiveInteger(input.limit, 2);
  const selected: ActiveCandidateGroupEvidence[] = [];
  const usedBases = new Set<string>();
  for (const group of input.report.groups.filter((candidate) => candidate.eligible)) {
    if (usedBases.has(group.base)) continue;
    selected.push(group);
    usedBases.add(group.base);
    if (selected.length >= limit) break;
  }
  return {
    generatedAt: input.report.generatedAt,
    quote: 'USDT',
    groups: selected.map((group) => groupFromReport(group, input.report)),
    source: {
      discoveryDb: input.report.source.discoveryDb,
      discoveryJsonl: input.report.source.discoveryJsonl,
      selectionReport: input.report,
    },
    selectionBasis:
      'real public aggressor trades on both venues, valid dual-book L2 events, transient episodes; spread magnitude excluded from ranking',
  };
}

export function openDiscoveryDatabase(path: string): DatabaseSync {
  if (!existsSync(path)) throw new Error(`discovery database not found: ${path}`);
  return new DatabaseSync(path, { readOnly: true });
}
