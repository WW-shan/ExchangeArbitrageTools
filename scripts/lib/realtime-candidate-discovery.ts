import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  Decimal,
  assessTransferability,
  identitiesForSymbol,
  matchAssetAcrossVenues,
  type CurrencyMetadata,
  type MarketMetadata,
  type OrderBookSnapshot,
  type TickerSnapshot,
  type TransferVerdict,
} from '@arb/core';
import { simulateWalkTrade, type TickBook } from './tick-backtest.js';
import type {
  MarketTradeEvidence,
  RealtimeTradeStreamManager,
  TradeEvidenceClass,
  TradeStreamGroup,
  TradeStreamReport,
} from './realtime-trade-stream.js';

export const REALTIME_WS_VENUE_IDS = ['gateio', 'bitget', 'kucoin'] as const;
export const REALTIME_PRIORITY_BASES: readonly string[] = [];
export const DEFAULT_TOP_PER_VENUE = 15;
export const DEFAULT_MAX_TOTAL_SUBSCRIPTIONS = 60;
export const DEFAULT_RESELECT_INTERVAL_MS = 60_000;
export const DEFAULT_ROTATION_START = 0;
export const DEFAULT_EVALUATION_THROTTLE_MS = 1_000;
export const DEFAULT_MAX_PAIR_SKEW_MS = 1_500;
export const DEFAULT_MAX_BOOK_AGE_MS = 5_000;
export const DEFAULT_EVENT_COOLDOWN_MS = 0;
export const DEFAULT_EPISODE_GAP_MS = 10_000;
export const DEFAULT_EPISODE_PERSISTENT_MS = 30_000;
export const DEFAULT_TRADE_NEARBY_WINDOW_MS = 2_000;
export const DEFAULT_ACTIVITY_PIN_COUNT = 0;
export const DEFAULT_ACTIVITY_WINDOW_MS = 180_000;
export const DEFAULT_ACTIVITY_PIN_TTL_MS = 240_000;
export const DEFAULT_ACTIVITY_SHORT_EPISODE_MS = 30_000;
export const DEFAULT_ACTIVITY_MAX_FUTURE_SKEW_MS = 5_000;
export const DEFAULT_MIN_VOLUME_USD = new Decimal(1_000);
export const DEFAULT_MAX_VOLUME_USD = new Decimal(20_000_000);
export const DEFAULT_DEPTH = 20;
export const DEFAULT_REALTIME_DB_PATH = 'data/ticks/realtime-candidates.sqlite';
export const DEFAULT_REALTIME_JSONL_PATH = 'data/ticks/realtime-candidates.jsonl';
export const FIXED_NOTIONAL_USD = new Decimal(5);
export const DEFAULT_TAKER_FEE_BPS = new Decimal(10);

const ZERO = new Decimal(0);

export type BookLevelTuple = [price: string, amount: string];

export interface RealtimeBook {
  venueId: string;
  exchangeSymbol: string;
  fetchedAt: number;
  receivedAt: number;
  exchangeTimestamp?: number;
  sequence?: number;
  bids: BookLevelTuple[];
  asks: BookLevelTuple[];
  source: 'websocket';
}

export interface SelectedRealtimeMarket {
  venueId: string;
  exchangeSymbol: string;
  unifiedSymbol: string;
  base: string;
  exchangeBase?: string;
  quote: string;
  identityKeys: string[];
  volumeUsd: string;
  priorityRank: number;
  takerFeeBps?: string;
}

export interface SharedRealtimeGroup {
  key: string;
  base: string;
  identityKey: string;
  chain: string;
  address: string;
  priorityRank: number;
  markets: SelectedRealtimeMarket[];
}

export interface RealtimeSelection {
  selectedMarkets: SelectedRealtimeMarket[];
  groups: SharedRealtimeGroup[];
  sharedGroupCount: number;
  eligibleMarketCount: number;
  verifiedGroupCount: number;
  subscribableGroupCount: number;
  deferredGroupCount: number;
  deferredGroupKeys: string[];
  selectionReason: 'all_groups_fit' | 'bounded_rotation';
  rotation: RealtimeSelectionRotation;
  activity?: RealtimeSelectionActivity;
}

export interface RealtimeMarketActivitySignal {
  venueId: string;
  exchangeSymbol: string;
  tradeCount: number;
  lookbackTradeCount: number;
  buyAggressorCount: number;
  sellAggressorCount: number;
  lastTradeReceivedAt: number;
}

export interface RealtimeEpisodeActivitySignal {
  identityKey: string;
  shortEpisodeCount: number;
  lastShortEpisodeAt: number | null;
  bothSidesEventCount: number;
  lastBothSidesEventAt: number | null;
}

export interface RealtimeActivitySignalSnapshot {
  now: number;
  windowMs: number;
  pinTtlMs: number;
  shortEpisodeMs: number;
  marketSignals: RealtimeMarketActivitySignal[];
  episodeSignals: RealtimeEpisodeActivitySignal[];
}

export interface RealtimeActivitySignalQueryOptions {
  now: number;
  windowMs?: number;
  pinTtlMs?: number;
  shortEpisodeMs?: number;
  maxFutureSkewMs?: number;
}

export interface RealtimeActivityPin {
  groupKey: string;
  identityKey: string;
  base: string;
  score: number;
  reasons: string[];
  tradeCount: number;
  buyAggressorTradeCount: number;
  sellAggressorTradeCount: number;
  venuesWithTrades: string[];
  bothVenuesActive: boolean;
  shortEpisodeCount: number;
  bothSidesEventCount: number;
  lastActivityAt: number;
  ageMs: number;
  expiresAt: number;
}

export interface RealtimeSelectionActivity {
  pinLimit: number;
  pinnedGroupCount: number;
  pinnedMarketCount: number;
  rotatingGroupCount: number;
  rotatingMarketCount: number;
  rotatingSelectableGroupCount: number;
  estimatedRotatingFullRotationRounds: number;
  estimatedRotatingFullRotationMs: number;
  activityWindowMs: number;
  pinTtlMs: number;
  shortEpisodeMs: number;
  pins: RealtimeActivityPin[];
}

export interface RealtimeSelectionRotation {
  offset: number;
  nextOffset: number;
  selectableGroupCount: number;
  selectedGroupCount: number;
  deferredGroupCount: number;
  estimatedFullRotationRounds: number;
  estimatedFullRotationMs: number;
}

export interface SelectRealtimeCandidatesInput {
  venues: readonly string[];
  marketsByVenue: ReadonlyMap<string, readonly MarketMetadata[]>;
  currenciesByVenue: ReadonlyMap<string, readonly CurrencyMetadata[]>;
  tickers: readonly TickerSnapshot[];
  quote?: string;
  topPerVenue?: number;
  maxTotalSubscriptions?: number;
  minVolumeUsd?: Decimal;
  maxVolumeUsd?: Decimal;
  feeOverrides?: Readonly<Record<string, Decimal>>;
  priorityBases?: readonly string[];
  rotationOffset?: number;
  rotationIntervalMs?: number;
  activityPinCount?: number;
  activitySnapshot?: RealtimeActivitySignalSnapshot;
}

interface RankedMarket {
  venueId: string;
  market: MarketMetadata;
  volumeUsd: Decimal;
  priorityRank: number;
  identityKeys: string[];
}

interface GroupDraft {
  key: string;
  base: string;
  identityKey: string;
  chain: string;
  address: string;
  priorityRank: number;
  members: Map<string, RankedMarket>;
}

export type RealtimeEventFailureReason =
  | 'book_unavailable'
  | 'invalid_book'
  | 'stale_buy_book'
  | 'stale_sell_book'
  | 'pair_skew_exceeded'
  | 'identity_mismatch'
  | 'insufficient_buy_depth'
  | 'insufficient_sell_depth'
  | 'below_min_net_bps';

export interface RealtimeCandidateIdentityMatch {
  kind: 'same-asset';
  chain: string;
  address: string;
}

export interface RealtimeCandidateEvent {
  eventId: string;
  detectedAt: number;
  base: string;
  identityKey: string;
  buyVenueId: string;
  buySymbol: string;
  sellVenueId: string;
  sellSymbol: string;
  buyReceivedAt: number;
  sellReceivedAt: number;
  buyBookAgeMs: number;
  sellBookAgeMs: number;
  pairSkewMs: number;
  requestedNotionalUsd: string;
  executableNotionalUsd: string;
  buyVwap: string;
  sellVwap: string;
  grossBps: string;
  feeBps: string;
  netBps: string;
  pnlUsd: string;
  identityMatch: RealtimeCandidateIdentityMatch;
  transferVerdict: TransferVerdict;
  inventoryMode: 'transfer_or_inventory' | 'inventory_only';
  buyBids: BookLevelTuple[];
  buyAsks: BookLevelTuple[];
  sellBids: BookLevelTuple[];
  sellAsks: BookLevelTuple[];
  dataSource: 'websocket_l2';
  researchOnly: true;
  episodeId?: string;
  episodeState?: SpreadEpisodeState;
  episodeDurationMs?: number;
  episodeTransient?: boolean;
  episodeObservations?: number;
  uniqueEconomicsFingerprintCount?: number;
  economicsFingerprint?: string;
  accountingPnlUsd?: string;
  reverseNetBps?: string | null;
  reverseExecutableSeen?: boolean;
  tradeEvidence?: TradeEvidenceClass;
  buySameSecondTradeCount?: number;
  buyNearbyTradeCount?: number;
  sellSameSecondTradeCount?: number;
  sellNearbyTradeCount?: number;
  researchPriorityClass?: string;
}

export type SpreadEpisodeState = 'OPEN' | 'CLOSED' | 'UNKNOWN_DUE_TO_GAP' | 'ROTATED_OUT';
export type SpreadEpisodeCloseReason =
  'BELOW_MIN_NET' | 'REVERSE_EXECUTABLE' | 'DATA_GAP' | 'ROTATION';

export interface SpreadEpisodeRecord {
  episodeId: string;
  sessionId: string;
  identityKey: string;
  directionKey: string;
  base: string;
  buyVenueId: string;
  buySymbol: string;
  sellVenueId: string;
  sellSymbol: string;
  state: SpreadEpisodeState;
  closeReason: SpreadEpisodeCloseReason | null;
  startedAt: number;
  lastObservedAt: number;
  endedAt: number | null;
  durationMs: number;
  observations: number;
  maxNetBps: string;
  currentNetBps: string;
  uniqueEconomicsFingerprintCount: number;
  economicsFingerprints: string[];
  countedPnlUsd: string;
  tradeEvidence: TradeEvidenceClass;
  reverseNetBps: string | null;
  reverseExecutableSeen: boolean;
  reverseObservedAt: number | null;
  transient: boolean;
}

export interface SpreadEpisodeObservationInput {
  directionKey: string;
  identityKey: string;
  base: string;
  buyVenueId: string;
  buySymbol: string;
  sellVenueId: string;
  sellSymbol: string;
  event: RealtimeCandidateEvent;
  observedAt: number;
  reverseNetBps: Decimal | null;
  reverseExecutableSeen: boolean;
  tradeEvidence: TradeEvidenceClass;
}

export interface SpreadEpisodeObservationResult {
  episode: SpreadEpisodeRecord;
  accountingPnlUsd: string;
  newEconomics: boolean;
}

export interface BuildRealtimeCandidateEventInput {
  group: SharedRealtimeGroup;
  buyMarket: SelectedRealtimeMarket;
  sellMarket: SelectedRealtimeMarket;
  buyBook: RealtimeBook;
  sellBook: RealtimeBook;
  currenciesByVenue: ReadonlyMap<string, readonly CurrencyMetadata[]>;
  detectedAt: number;
  maxPairSkewMs?: number;
  maxBookAgeMs?: number;
  minNetBps?: Decimal;
  requestedNotionalUsd?: Decimal;
  eventId?: string;
}

export type BuildRealtimeCandidateEventResult =
  | { ok: true; event: RealtimeCandidateEvent }
  | {
      ok: false;
      reason: RealtimeEventFailureReason;
      buyBookAgeMs?: number;
      sellBookAgeMs?: number;
      pairSkewMs?: number;
    };

export interface RealtimeDiscoveryAdapter {
  readonly venueId: string;
  fetchTickers?(): Promise<TickerSnapshot[]>;
  watchOrderBook?(
    symbol: string,
    depth: number,
    onBook: (book: OrderBookSnapshot) => void,
    signal?: AbortSignal,
  ): Promise<void>;
}

export interface RealtimeHostVenue {
  venueId: string;
  adapter: RealtimeDiscoveryAdapter;
  markets: readonly MarketMetadata[];
  currencies: readonly CurrencyMetadata[];
  wsSupported: boolean;
}

export interface RealtimeDiscoveryStatus {
  venueId: string;
  status: string;
  observedAt?: number;
  message?: string;
  details?: unknown;
}

export interface RealtimeCandidateStoreOptions {
  database: DatabaseSync;
  jsonlPath?: string;
  sessionId?: string;
  clock?: () => number;
}

export interface RealtimeCandidateStoreStats {
  sessionId: string;
  eventsWritten: number;
  statusesWritten: number;
  unsupportedVenues: number;
  lastEventAt: number | null;
  episodesWritten: number;
}

export interface RealtimeEpisodeStats {
  total: number;
  byState: Record<SpreadEpisodeState, number>;
  transient: number;
  persistent: number;
  reverseExecutableEpisodes: number;
  withBothSidesTradeEvidence: number;
  withOneSideTradeEvidence: number;
  withNoTradeEvidence: number;
  withUnknownTradeEvidence: number;
}

export interface RealtimeEventEvidenceStats {
  total: number;
  byEvidence: Record<TradeEvidenceClass, number>;
  byPriorityClass: Record<string, number>;
}

export const REALTIME_CANDIDATE_SCHEMA = `
  CREATE TABLE IF NOT EXISTS realtime_candidate_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    event_id TEXT NOT NULL,
    event_key TEXT NOT NULL,
    session_id TEXT NOT NULL,
    detected_at INTEGER NOT NULL,
    base TEXT NOT NULL,
    identity_key TEXT NOT NULL,
    buy_venue_id TEXT NOT NULL,
    buy_symbol TEXT NOT NULL,
    sell_venue_id TEXT NOT NULL,
    sell_symbol TEXT NOT NULL,
    buy_received_at INTEGER NOT NULL,
    sell_received_at INTEGER NOT NULL,
    buy_book_age_ms INTEGER NOT NULL,
    sell_book_age_ms INTEGER NOT NULL,
    pair_skew_ms INTEGER NOT NULL,
    requested_notional_usd TEXT NOT NULL,
    executable_notional_usd TEXT NOT NULL,
    gross_bps TEXT NOT NULL,
    fee_bps TEXT NOT NULL,
    net_bps TEXT NOT NULL,
    pnl_usd TEXT NOT NULL,
    identity_match_json TEXT NOT NULL,
    transfer_verdict TEXT NOT NULL,
    inventory_mode TEXT NOT NULL,
    buy_bids_json TEXT NOT NULL,
    buy_asks_json TEXT NOT NULL,
    sell_bids_json TEXT NOT NULL,
    sell_asks_json TEXT NOT NULL,
    data_source TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS realtime_candidate_events_identity_idx
    ON realtime_candidate_events(identity_key, detected_at);
  CREATE INDEX IF NOT EXISTS realtime_candidate_events_route_idx
    ON realtime_candidate_events(event_key, detected_at);
  CREATE TABLE IF NOT EXISTS realtime_discovery_status (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL,
    venue_id TEXT NOT NULL,
    status TEXT NOT NULL,
    observed_at INTEGER NOT NULL,
    message TEXT,
    details_json TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS realtime_discovery_status_session_idx
    ON realtime_discovery_status(session_id, observed_at);
  CREATE TABLE IF NOT EXISTS realtime_spread_episodes (
    episode_id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    identity_key TEXT NOT NULL,
    direction_key TEXT NOT NULL,
    base TEXT NOT NULL,
    buy_venue_id TEXT NOT NULL,
    buy_symbol TEXT NOT NULL,
    sell_venue_id TEXT NOT NULL,
    sell_symbol TEXT NOT NULL,
    state TEXT NOT NULL,
    close_reason TEXT,
    started_at INTEGER NOT NULL,
    last_observed_at INTEGER NOT NULL,
    ended_at INTEGER,
    duration_ms INTEGER NOT NULL,
    observations INTEGER NOT NULL,
    max_net_bps TEXT NOT NULL,
    current_net_bps TEXT NOT NULL,
    unique_economics_fingerprint_count INTEGER NOT NULL,
    economics_fingerprints_json TEXT NOT NULL,
    counted_pnl_usd TEXT NOT NULL,
    trade_evidence TEXT NOT NULL,
    reverse_net_bps TEXT,
    reverse_executable_seen INTEGER NOT NULL,
    reverse_observed_at INTEGER,
    transient INTEGER NOT NULL,
    payload_json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS realtime_spread_episodes_session_idx
    ON realtime_spread_episodes(session_id, state, last_observed_at);
  CREATE INDEX IF NOT EXISTS realtime_spread_episodes_identity_idx
    ON realtime_spread_episodes(identity_key, started_at);
`;

function numberFromSql(value: unknown): number {
  if (typeof value === 'bigint') return Number(value);
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  return 0;
}

/**
 * Load bounded activity signals from the same discovery database.
 *
 * Only public trades that arrived after a real watchTrades subscription was
 * established are eligible. This prevents REST snapshots or historical rows
 * in a mixed database from being treated as live trade activity. All times are
 * local receive/observe times; rows from the future are ignored. Episodes with
 * UNKNOWN or NONE trade evidence never contribute a pin bonus.
 */
export function loadRealtimeActivitySignals(
  database: DatabaseSync,
  options: RealtimeActivitySignalQueryOptions,
): RealtimeActivitySignalSnapshot {
  const now = positiveTimestamp(options.now, 'activity now');
  const windowMs = assertPositiveInteger(
    options.windowMs ?? DEFAULT_ACTIVITY_WINDOW_MS,
    'activityWindowMs',
  );
  const pinTtlMs = assertPositiveInteger(
    options.pinTtlMs ?? DEFAULT_ACTIVITY_PIN_TTL_MS,
    'activityPinTtlMs',
  );
  const shortEpisodeMs = assertPositiveInteger(
    options.shortEpisodeMs ?? DEFAULT_ACTIVITY_SHORT_EPISODE_MS,
    'activityShortEpisodeMs',
  );
  const maxFutureSkewMs = assertNonNegativeInteger(
    options.maxFutureSkewMs ?? DEFAULT_ACTIVITY_MAX_FUTURE_SKEW_MS,
    'activityMaxFutureSkewMs',
  );
  const upperBound = now + maxFutureSkewMs;
  const windowStart = now - windowMs;
  const lookbackStart = now - Math.max(windowMs, pinTtlMs);

  let marketSignals: RealtimeMarketActivitySignal[] = [];
  try {
    const rows = database
      .prepare(
        `SELECT t.venue_id, t.exchange_symbol,
                COUNT(*) AS lookback_trade_count,
                SUM(CASE WHEN t.local_received_at >= ? THEN 1 ELSE 0 END) AS trade_count,
                SUM(CASE WHEN t.local_received_at >= ? AND t.aggressor_side = 'buy' THEN 1 ELSE 0 END) AS buy_count,
                SUM(CASE WHEN t.local_received_at >= ? AND t.aggressor_side = 'sell' THEN 1 ELSE 0 END) AS sell_count,
                MAX(t.local_received_at) AS last_received_at
         FROM public_trades t
         WHERE t.local_received_at >= ? AND t.local_received_at <= ?
           AND t.local_received_at >= COALESCE((
             SELECT MIN(e.observed_at)
             FROM public_trade_stream_events e
             WHERE e.venue_id = t.venue_id
               AND e.exchange_symbol = t.exchange_symbol
               AND e.event = 'watch_started'
           ), 9223372036854775807)
         GROUP BY t.venue_id, t.exchange_symbol`,
      )
      .all(windowStart, windowStart, windowStart, lookbackStart, upperBound) as Array<
      Record<string, unknown>
    >;
    marketSignals = rows
      .map((row) => ({
        venueId: String(row.venue_id ?? ''),
        exchangeSymbol: String(row.exchange_symbol ?? ''),
        tradeCount: numberFromSql(row.trade_count),
        lookbackTradeCount: numberFromSql(row.lookback_trade_count),
        buyAggressorCount: numberFromSql(row.buy_count),
        sellAggressorCount: numberFromSql(row.sell_count),
        lastTradeReceivedAt: numberFromSql(row.last_received_at),
      }))
      .filter(
        (row) =>
          row.venueId !== '' &&
          row.exchangeSymbol !== '' &&
          row.lookbackTradeCount > 0 &&
          row.lastTradeReceivedAt > 0,
      );
  } catch {
    marketSignals = [];
  }

  const episodes = new Map<string, { count: number; last: number | null }>();
  try {
    const rows = database
      .prepare(
        `SELECT identity_key, COUNT(*) AS episode_count, MAX(last_observed_at) AS last_observed_at
         FROM realtime_spread_episodes
         WHERE last_observed_at >= ? AND last_observed_at <= ?
           AND duration_ms >= 0 AND duration_ms <= ?
           AND state <> 'UNKNOWN_DUE_TO_GAP'
           AND trade_evidence IN ('BOTH_SIDES', 'ONE_SIDE')
         GROUP BY identity_key`,
      )
      .all(windowStart, upperBound, shortEpisodeMs) as Array<Record<string, unknown>>;
    for (const row of rows) {
      const identityKey = String(row.identity_key ?? '');
      if (identityKey === '') continue;
      episodes.set(identityKey, {
        count: numberFromSql(row.episode_count),
        last: numberFromSql(row.last_observed_at) || null,
      });
    }
  } catch {
    episodes.clear();
  }

  const bothSidesEvents = new Map<string, { count: number; last: number | null }>();
  try {
    const rows = database
      .prepare(
        `SELECT identity_key,
                COUNT(*) AS event_count,
                MAX(detected_at) AS last_detected_at
         FROM realtime_candidate_events
         WHERE detected_at >= ? AND detected_at <= ?
           AND data_source = 'websocket_l2'
           AND json_extract(payload_json, '$.tradeEvidence') = 'BOTH_SIDES'
         GROUP BY identity_key`,
      )
      .all(windowStart, upperBound) as Array<Record<string, unknown>>;
    for (const row of rows) {
      const identityKey = String(row.identity_key ?? '');
      if (identityKey === '') continue;
      bothSidesEvents.set(identityKey, {
        count: numberFromSql(row.event_count),
        last: numberFromSql(row.last_detected_at) || null,
      });
    }
  } catch {
    bothSidesEvents.clear();
  }

  const episodeSignals: RealtimeEpisodeActivitySignal[] = [];
  for (const identityKey of new Set([...episodes.keys(), ...bothSidesEvents.keys()])) {
    const episode = episodes.get(identityKey);
    const event = bothSidesEvents.get(identityKey);
    episodeSignals.push({
      identityKey,
      shortEpisodeCount: episode?.count ?? 0,
      lastShortEpisodeAt: episode?.last ?? null,
      bothSidesEventCount: event?.count ?? 0,
      lastBothSidesEventAt: event?.last ?? null,
    });
  }

  return {
    now,
    windowMs,
    pinTtlMs,
    shortEpisodeMs,
    marketSignals,
    episodeSignals,
  };
}

function assertPositiveInteger(value: number, label: string): number {
  if (!Number.isInteger(value) || value <= 0)
    throw new Error(`${label} must be a positive integer`);
  return value;
}

function assertNonNegativeInteger(value: number, label: string): number {
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`${label} must be a non-negative integer`);
  }
  return value;
}

function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.length > 2_000 ? `${message.slice(0, 2_000)}...` : message;
}

function decimalString(value: Decimal): string {
  return value.toFixed();
}

function positiveTimestamp(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new Error(`${label} must be a positive timestamp`);
  }
  return Math.trunc(value);
}

function marketKey(venueId: string, exchangeSymbol: string): string {
  return `${venueId}|${exchangeSymbol}`;
}

function tickerVolume(ticker: TickerSnapshot | undefined): Decimal {
  if (!ticker) return ZERO;
  if (ticker.quoteVolume?.isFinite() && ticker.quoteVolume.gt(0)) return ticker.quoteVolume;
  if (ticker.baseVolume?.isFinite() && ticker.baseVolume.gt(0) && ticker.last?.isFinite()) {
    return ticker.baseVolume.mul(ticker.last);
  }
  return ZERO;
}

const PRIORITY_BASE_ALIASES: Readonly<Record<string, string>> = {
  HOLDSTATION: 'HOLD',
};

function canonicalPriorityBase(base: string): string {
  const normalized = base.trim().toUpperCase();
  return PRIORITY_BASE_ALIASES[normalized] ?? normalized;
}

function priorityRankForBase(base: string, priorityBases: ReadonlySet<string>): number {
  return priorityBases.has(canonicalPriorityBase(base)) ? 0 : 1;
}

function groupRotationHash(value: string): number {
  let hash = 2_166_136_261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16_777_619);
  }
  return hash >>> 0;
}

function marketRank(
  left: { market: MarketMetadata; volumeUsd: Decimal },
  right: { market: MarketMetadata; volumeUsd: Decimal },
  quote: string,
): number {
  const leftExact = left.market.unifiedSymbol.toUpperCase() === `${left.market.base}/${quote}`;
  const rightExact = right.market.unifiedSymbol.toUpperCase() === `${right.market.base}/${quote}`;
  if (leftExact !== rightExact) return leftExact ? -1 : 1;
  const volume = right.volumeUsd.comparedTo(left.volumeUsd);
  if (volume !== 0) return volume;
  return left.market.exchangeSymbol.localeCompare(right.market.exchangeSymbol);
}

function dedupeIdentityCodes(
  currencies: readonly CurrencyMetadata[],
  codes: Iterable<string>,
): Array<{ chain: string; address: string }> {
  const rows = new Map<string, { chain: string; address: string }>();
  for (const code of codes) {
    for (const identity of identitiesForSymbol(currencies, code)) {
      const key = `${identity.chain}:${identity.address}`;
      rows.set(key, { chain: identity.chain, address: identity.address });
    }
  }
  return [...rows.values()];
}

function dedupeIdentities(
  currencies: readonly CurrencyMetadata[],
  market: MarketMetadata,
): Array<{ chain: string; address: string }> {
  return dedupeIdentityCodes(
    currencies,
    [market.base, market.exchangeBase].filter((value): value is string => Boolean(value)),
  );
}

/**
 * Select only active USDT markets that share a chain + contract address across
 * at least two venues. A ticker symbol alone is never treated as identity.
 */
export function selectRealtimeCandidates(input: SelectRealtimeCandidatesInput): RealtimeSelection {
  const quote = (input.quote ?? 'USDT').trim().toUpperCase();
  const topPerVenue = assertPositiveInteger(
    input.topPerVenue ?? DEFAULT_TOP_PER_VENUE,
    'topPerVenue',
  );
  const maxTotalSubscriptions = assertPositiveInteger(
    input.maxTotalSubscriptions ?? DEFAULT_MAX_TOTAL_SUBSCRIPTIONS,
    'maxTotalSubscriptions',
  );
  const priorityBases = new Set(
    (input.priorityBases ?? REALTIME_PRIORITY_BASES).map((base) => canonicalPriorityBase(base)),
  );
  const minVolumeUsd = input.minVolumeUsd ?? DEFAULT_MIN_VOLUME_USD;
  const maxVolumeUsd = input.maxVolumeUsd ?? DEFAULT_MAX_VOLUME_USD;
  const rotationOffsetInput = assertNonNegativeInteger(
    input.rotationOffset ?? DEFAULT_ROTATION_START,
    'rotationOffset',
  );
  const rotationIntervalMs = assertPositiveInteger(
    input.rotationIntervalMs ?? DEFAULT_RESELECT_INTERVAL_MS,
    'rotationIntervalMs',
  );
  const tickerIndex = new Map<string, TickerSnapshot>();
  for (const ticker of input.tickers) {
    tickerIndex.set(marketKey(ticker.venueId, ticker.exchangeSymbol), ticker);
  }
  const verifiedIdentityKeys = new Set<string>();
  for (const venueId of input.venues) {
    const markets = input.marketsByVenue.get(venueId) ?? [];
    const currencies = input.currenciesByVenue.get(venueId) ?? [];
    for (const market of markets) {
      if (!market.active || market.quote.trim().toUpperCase() !== quote) continue;
      for (const identity of dedupeIdentities(currencies, market)) {
        verifiedIdentityKeys.add(`${identity.chain}:${identity.address}`);
      }
    }
  }

  const rankedByVenue = new Map<string, RankedMarket[]>();
  for (const venueId of input.venues) {
    const markets = input.marketsByVenue.get(venueId) ?? [];
    const currencies = input.currenciesByVenue.get(venueId) ?? [];
    const byBase = new Map<string, RankedMarket>();
    for (const market of markets) {
      const base = market.base.trim().toUpperCase();
      if (!market.active || base === '' || market.quote.trim().toUpperCase() !== quote) continue;
      const identities = dedupeIdentities(currencies, market);
      if (identities.length === 0) continue;
      const volumeUsd = tickerVolume(tickerIndex.get(marketKey(venueId, market.exchangeSymbol)));
      const priorityRank = priorityRankForBase(base, priorityBases);
      if (priorityRank !== 0 && volumeUsd.lt(minVolumeUsd)) continue;
      if (volumeUsd.gt(maxVolumeUsd)) continue;
      const candidate: RankedMarket = {
        venueId,
        market,
        volumeUsd,
        priorityRank,
        identityKeys: identities.map((identity) => `${identity.chain}:${identity.address}`),
      };
      const existing = byBase.get(base);
      if (!existing || marketRank(candidate, existing, quote) < 0) byBase.set(base, candidate);
    }
    rankedByVenue.set(
      venueId,
      [...byBase.values()].sort(
        (left, right) =>
          left.priorityRank - right.priorityRank ||
          left.volumeUsd.comparedTo(right.volumeUsd) ||
          left.market.base.localeCompare(right.market.base),
      ),
    );
  }

  const groupDrafts = new Map<string, GroupDraft>();
  for (const [venueId, markets] of rankedByVenue) {
    const currencies = input.currenciesByVenue.get(venueId) ?? [];
    for (const ranked of markets) {
      for (const identity of dedupeIdentities(currencies, ranked.market)) {
        const identityKey = `${identity.chain}:${identity.address}`;
        const groupKey = identityKey;
        const group = groupDrafts.get(groupKey) ?? {
          key: groupKey,
          base: '',
          identityKey,
          chain: identity.chain,
          address: identity.address,
          priorityRank: 1,
          members: new Map<string, RankedMarket>(),
        };
        const existing = group.members.get(venueId);
        if (!existing || marketRank(ranked, existing, quote) < 0) {
          group.members.set(venueId, ranked);
          group.priorityRank = Math.min(group.priorityRank, ranked.priorityRank);
        }
        groupDrafts.set(groupKey, group);
      }
    }
  }

  for (const group of groupDrafts.values()) {
    const bases = [...group.members.values()].map((member) => member.market.base.toUpperCase());
    bases.sort(
      (left, right) =>
        priorityRankForBase(left, priorityBases) - priorityRankForBase(right, priorityBases) ||
        left.length - right.length ||
        left.localeCompare(right),
    );
    group.base = bases[0] ?? group.identityKey;
  }

  const sharedGroups = [...groupDrafts.values()]
    .filter((group) => group.members.size >= 2)
    .sort(
      (left, right) =>
        left.priorityRank - right.priorityRank ||
        left.base.localeCompare(right.base) ||
        left.identityKey.localeCompare(right.identityKey),
    );
  const rotationOrder = [...sharedGroups].sort(
    (left, right) =>
      groupRotationHash(left.key) - groupRotationHash(right.key) ||
      left.identityKey.localeCompare(right.identityKey),
  );
  const activityPinCount = assertNonNegativeInteger(
    input.activityPinCount ?? DEFAULT_ACTIVITY_PIN_COUNT,
    'activityPinCount',
  );
  const activityEnabled = activityPinCount > 0 && input.activitySnapshot !== undefined;
  const selectedDrafts: GroupDraft[] = [];
  const selectedKeys = new Set<string>();
  const venueSubscriptionCounts = new Map<string, number>();
  let subscriptionCount = 0;
  const trySelectGroup = (group: GroupDraft): boolean => {
    if (selectedKeys.has(group.key)) return false;
    const members = [...group.members.values()];
    if (members.length < 2) return false;
    if (subscriptionCount + members.length > maxTotalSubscriptions) return false;
    if (
      members.some((member) => (venueSubscriptionCounts.get(member.venueId) ?? 0) + 1 > topPerVenue)
    ) {
      return false;
    }
    selectedDrafts.push(group);
    selectedKeys.add(group.key);
    for (const member of members) {
      venueSubscriptionCounts.set(
        member.venueId,
        (venueSubscriptionCounts.get(member.venueId) ?? 0) + 1,
      );
    }
    subscriptionCount += members.length;
    return true;
  };

  // Explicit priority groups are selected before the rotating slots. They are
  // still subject to both capacity checks, so a priority hint cannot increase
  // the requested subscription count or exceed a venue's limit.
  const priorityPinnedKeys = new Set<string>();
  for (const group of sharedGroups) {
    if (group.priorityRank !== 0) continue;
    if (trySelectGroup(group)) priorityPinnedKeys.add(group.key);
  }

  let rotationOffset: number;
  let rotationSelectableGroupCount: number;
  let selectedRotationGroupCount: number;
  let activity: RealtimeSelectionActivity | undefined;

  if (!activityEnabled) {
    const rotatingGroups = rotationOrder.filter((group) => !priorityPinnedKeys.has(group.key));
    rotationOffset = rotatingGroups.length === 0 ? 0 : rotationOffsetInput % rotatingGroups.length;
    const orderedGroups = [
      ...rotatingGroups.slice(rotationOffset),
      ...rotatingGroups.slice(0, rotationOffset),
    ];
    const beforeRotation = selectedDrafts.length;
    for (const group of orderedGroups) {
      if (!trySelectGroup(group)) continue;
      if (subscriptionCount >= maxTotalSubscriptions) break;
    }
    rotationSelectableGroupCount = rotatingGroups.length;
    selectedRotationGroupCount = selectedDrafts.length - beforeRotation;
  } else {
    const snapshot = input.activitySnapshot!;
    const marketSignals = new Map<string, RealtimeMarketActivitySignal>();
    for (const signal of snapshot.marketSignals) {
      marketSignals.set(marketKey(signal.venueId, signal.exchangeSymbol), signal);
    }
    const episodeSignals = new Map<string, RealtimeEpisodeActivitySignal>();
    for (const signal of snapshot.episodeSignals) {
      episodeSignals.set(signal.identityKey, signal);
    }
    const pinCandidates: Array<{ group: GroupDraft; pin: RealtimeActivityPin }> = [];
    for (const group of sharedGroups) {
      let tradeCount = 0;
      let lookbackTradeCount = 0;
      let buyAggressorTradeCount = 0;
      let sellAggressorTradeCount = 0;
      let lastTradeReceivedAt = 0;
      const venuesWithTrades = new Set<string>();
      for (const member of group.members.values()) {
        const signal = marketSignals.get(marketKey(member.venueId, member.market.exchangeSymbol));
        if (!signal) continue;
        tradeCount += signal.tradeCount;
        lookbackTradeCount += signal.lookbackTradeCount;
        buyAggressorTradeCount += signal.buyAggressorCount;
        sellAggressorTradeCount += signal.sellAggressorCount;
        lastTradeReceivedAt = Math.max(lastTradeReceivedAt, signal.lastTradeReceivedAt);
        if (
          signal.lastTradeReceivedAt > 0 &&
          signal.lastTradeReceivedAt >= snapshot.now - snapshot.pinTtlMs
        ) {
          venuesWithTrades.add(signal.venueId);
        }
      }
      if (lookbackTradeCount === 0 || lastTradeReceivedAt === 0) continue;
      const ageMs = Math.max(0, snapshot.now - lastTradeReceivedAt);
      if (ageMs > snapshot.pinTtlMs) continue;
      const episode = episodeSignals.get(group.identityKey);
      const bothVenuesActive = venuesWithTrades.size >= 2;
      const shortEpisodeCount = episode?.shortEpisodeCount ?? 0;
      const bothSidesEventCount = episode?.bothSidesEventCount ?? 0;
      const score =
        lookbackTradeCount * 10 +
        (bothVenuesActive ? 50 : 0) +
        Math.min(shortEpisodeCount, 5) * 20 +
        Math.min(bothSidesEventCount, 10) * 5 +
        Math.max(0, 1 - ageMs / Math.max(1, snapshot.pinTtlMs)) * 10;
      const reasons = ['real_ws_trades'];
      if (bothVenuesActive) reasons.push('both_venues_active');
      if (shortEpisodeCount > 0) reasons.push('recent_short_episode');
      if (bothSidesEventCount > 0) reasons.push('both_sides_trade_event');
      if (tradeCount === 0) reasons.push('trade_recency_grace');
      pinCandidates.push({
        group,
        pin: {
          groupKey: group.key,
          identityKey: group.identityKey,
          base: group.base,
          score: Number(score.toFixed(6)),
          reasons,
          tradeCount,
          buyAggressorTradeCount,
          sellAggressorTradeCount,
          venuesWithTrades: [...venuesWithTrades].sort(),
          bothVenuesActive,
          shortEpisodeCount,
          bothSidesEventCount,
          lastActivityAt: lastTradeReceivedAt,
          ageMs,
          expiresAt: lastTradeReceivedAt + snapshot.pinTtlMs,
        },
      });
    }
    pinCandidates.sort(
      (left, right) =>
        right.pin.score - left.pin.score ||
        right.pin.lastActivityAt - left.pin.lastActivityAt ||
        left.group.key.localeCompare(right.group.key),
    );

    const selectedPins: RealtimeActivityPin[] = [];
    const pinnedKeys = new Set<string>(priorityPinnedKeys);
    const activityPinnedKeys = new Set<string>();
    for (const candidate of pinCandidates) {
      if (selectedPins.length >= activityPinCount) break;
      if (!trySelectGroup(candidate.group)) continue;
      selectedPins.push(candidate.pin);
      pinnedKeys.add(candidate.group.key);
      activityPinnedKeys.add(candidate.group.key);
    }

    const rotatingGroups = rotationOrder.filter((group) => !pinnedKeys.has(group.key));
    rotationOffset = rotatingGroups.length === 0 ? 0 : rotationOffsetInput % rotatingGroups.length;
    const orderedGroups = [
      ...rotatingGroups.slice(rotationOffset),
      ...rotatingGroups.slice(0, rotationOffset),
    ];
    const beforeRotation = selectedDrafts.length;
    for (const group of orderedGroups) {
      if (selectedKeys.has(group.key)) continue;
      if (!trySelectGroup(group)) continue;
      if (subscriptionCount >= maxTotalSubscriptions) break;
    }
    selectedRotationGroupCount = selectedDrafts.length - beforeRotation;
    rotationSelectableGroupCount = rotatingGroups.length;
    const pinnedMarketCount = selectedDrafts
      .filter((group) => activityPinnedKeys.has(group.key))
      .reduce((sum, group) => sum + group.members.size, 0);
    const rotatingMarketCount = selectedDrafts
      .filter((group) => !pinnedKeys.has(group.key))
      .reduce((sum, group) => sum + group.members.size, 0);
    const estimatedRotatingFullRotationRounds =
      selectedRotationGroupCount === 0
        ? 0
        : Math.ceil(rotatingGroups.length / selectedRotationGroupCount);
    activity = {
      pinLimit: activityPinCount,
      pinnedGroupCount: selectedPins.length,
      pinnedMarketCount,
      rotatingGroupCount: selectedRotationGroupCount,
      rotatingMarketCount,
      rotatingSelectableGroupCount: rotatingGroups.length,
      estimatedRotatingFullRotationRounds,
      estimatedRotatingFullRotationMs: estimatedRotatingFullRotationRounds * rotationIntervalMs,
      activityWindowMs: snapshot.windowMs,
      pinTtlMs: snapshot.pinTtlMs,
      shortEpisodeMs: snapshot.shortEpisodeMs,
      pins: selectedPins,
    };
  }

  const selectedMarkets = selectedDrafts
    .flatMap((draft) => [...draft.members.values()])
    .map<SelectedRealtimeMarket>((row) => ({
      venueId: row.venueId,
      exchangeSymbol: row.market.exchangeSymbol,
      unifiedSymbol: row.market.unifiedSymbol,
      base: row.market.base,
      ...(row.market.exchangeBase ? { exchangeBase: row.market.exchangeBase } : {}),
      quote,
      identityKeys: [...row.identityKeys],
      volumeUsd: decimalString(row.volumeUsd),
      priorityRank: row.priorityRank,
      ...(input.feeOverrides?.[row.venueId]?.isFinite()
        ? { takerFeeBps: input.feeOverrides[row.venueId]!.toFixed() }
        : row.market.feeTakerBps?.isFinite()
          ? { takerFeeBps: row.market.feeTakerBps.toFixed() }
          : {}),
    }))
    .sort(
      (left, right) =>
        left.venueId.localeCompare(right.venueId) || left.base.localeCompare(right.base),
    );
  const selectedIndex = new Map(
    selectedMarkets.map((market) => [marketKey(market.venueId, market.exchangeSymbol), market]),
  );
  const groups: SharedRealtimeGroup[] = [];
  for (const draft of selectedDrafts) {
    const markets: SelectedRealtimeMarket[] = [];
    for (const [venueId, member] of draft.members) {
      const selected = selectedIndex.get(marketKey(venueId, member.market.exchangeSymbol));
      if (selected) markets.push(selected);
    }
    if (markets.length < 2) continue;
    markets.sort((left, right) => left.venueId.localeCompare(right.venueId));
    groups.push({
      key: draft.key,
      base: draft.base,
      identityKey: draft.identityKey,
      chain: draft.chain,
      address: draft.address,
      priorityRank: draft.priorityRank,
      markets,
    });
  }
  const deferredDrafts = sharedGroups.filter((group) => !selectedKeys.has(group.key));
  const estimatedFullRotationRounds =
    selectedRotationGroupCount === 0
      ? 0
      : Math.ceil(rotationSelectableGroupCount / selectedRotationGroupCount);
  const allGroupsFit = selectedDrafts.length === sharedGroups.length;
  return {
    selectedMarkets,
    groups,
    sharedGroupCount: sharedGroups.length,
    eligibleMarketCount: sharedGroups.reduce((sum, group) => sum + group.members.size, 0),
    verifiedGroupCount: verifiedIdentityKeys.size,
    subscribableGroupCount: sharedGroups.length,
    deferredGroupCount: deferredDrafts.length,
    deferredGroupKeys: deferredDrafts.slice(0, 50).map((group) => group.key),
    selectionReason: allGroupsFit ? 'all_groups_fit' : 'bounded_rotation',
    ...(activity ? { activity } : {}),
    rotation: {
      offset: rotationOffset,
      nextOffset:
        rotationSelectableGroupCount === 0 || allGroupsFit
          ? 0
          : (rotationOffset + selectedRotationGroupCount) % rotationSelectableGroupCount,
      selectableGroupCount: rotationSelectableGroupCount,
      selectedGroupCount: selectedRotationGroupCount,
      deferredGroupCount: deferredDrafts.length,
      estimatedFullRotationRounds,
      estimatedFullRotationMs: estimatedFullRotationRounds * rotationIntervalMs,
    },
  };
}

/** Convert an adapter book into a JSON-friendly WebSocket-only representation. */
export function normalizeRealtimeBook(book: OrderBookSnapshot): RealtimeBook | undefined {
  if (book.source !== 'websocket') return undefined;
  const fetchedAt = positiveTimestamp(book.fetchedAt, 'book.fetchedAt');
  const receivedAt = positiveTimestamp(book.receivedAt ?? book.fetchedAt, 'book.receivedAt');
  if (fetchedAt > receivedAt) return undefined;
  const levels = (
    rows: readonly { price: Decimal; amount: Decimal }[],
    side: 'bids' | 'asks',
  ): BookLevelTuple[] => {
    const parsed = rows.filter(
      (row) => row.price.isFinite() && row.price.gt(0) && row.amount.isFinite() && row.amount.gt(0),
    );
    parsed.sort((left, right) =>
      side === 'bids' ? right.price.comparedTo(left.price) : left.price.comparedTo(right.price),
    );
    return parsed.map((row) => [row.price.toFixed(), row.amount.toFixed()]);
  };
  return {
    venueId: book.venueId,
    exchangeSymbol: book.exchangeSymbol,
    fetchedAt,
    receivedAt,
    ...(book.exchangeTimestamp !== undefined && Number.isFinite(book.exchangeTimestamp)
      ? { exchangeTimestamp: Math.trunc(book.exchangeTimestamp) }
      : {}),
    ...(book.sequence !== undefined && Number.isFinite(book.sequence)
      ? { sequence: Math.trunc(book.sequence) }
      : {}),
    bids: levels(book.bids, 'bids'),
    asks: levels(book.asks, 'asks'),
    source: 'websocket',
  };
}

function toTickBook(book: RealtimeBook, base: string): TickBook {
  return {
    id: 0,
    venueId: book.venueId,
    unifiedSymbol: `${base}/USDT`,
    fetchedAt: book.receivedAt,
    bids: book.bids.map(([price, amount]) => ({
      price: new Decimal(price),
      amount: new Decimal(amount),
    })),
    asks: book.asks.map(([price, amount]) => ({
      price: new Decimal(price),
      amount: new Decimal(amount),
    })),
  };
}

function marketFeeBps(market: SelectedRealtimeMarket): Decimal {
  return market.takerFeeBps ? new Decimal(market.takerFeeBps) : DEFAULT_TAKER_FEE_BPS;
}

function aliasedCurrencyLists(
  buyMarket: SelectedRealtimeMarket,
  sellMarket: SelectedRealtimeMarket,
  buyCurrencies: readonly CurrencyMetadata[],
  sellCurrencies: readonly CurrencyMetadata[],
): {
  symbol: string;
  left: readonly CurrencyMetadata[];
  right: readonly CurrencyMetadata[];
} {
  const buyCode = (buyMarket.exchangeBase ?? buyMarket.base).trim().toUpperCase();
  const sellCode = (sellMarket.exchangeBase ?? sellMarket.base).trim().toUpperCase();
  if (buyCode === sellCode) return { symbol: buyCode, left: buyCurrencies, right: sellCurrencies };
  return {
    symbol: buyCode,
    left: buyCurrencies,
    right: sellCurrencies.map((currency) =>
      currency.code.trim().toUpperCase() === sellCode ? { ...currency, code: buyCode } : currency,
    ),
  };
}

export function buildRealtimeCandidateEvent(
  input: BuildRealtimeCandidateEventInput,
): BuildRealtimeCandidateEventResult {
  const maxPairSkewMs = assertNonNegativeInteger(
    input.maxPairSkewMs ?? DEFAULT_MAX_PAIR_SKEW_MS,
    'maxPairSkewMs',
  );
  const maxBookAgeMs = assertNonNegativeInteger(
    input.maxBookAgeMs ?? DEFAULT_MAX_BOOK_AGE_MS,
    'maxBookAgeMs',
  );
  const requestedNotionalUsd = input.requestedNotionalUsd ?? FIXED_NOTIONAL_USD;
  if (!requestedNotionalUsd.isFinite() || requestedNotionalUsd.lte(0)) {
    throw new Error('requestedNotionalUsd must be positive');
  }
  const detectedAt = positiveTimestamp(input.detectedAt, 'detectedAt');
  if (
    input.buyBook.venueId !== input.buyMarket.venueId ||
    input.sellBook.venueId !== input.sellMarket.venueId
  ) {
    return { ok: false, reason: 'invalid_book' };
  }
  if (
    input.buyBook.bids.length === 0 ||
    input.buyBook.asks.length === 0 ||
    input.sellBook.bids.length === 0 ||
    input.sellBook.asks.length === 0
  ) {
    return { ok: false, reason: 'invalid_book' };
  }

  const buyBookAgeMs = Math.max(0, detectedAt - input.buyBook.receivedAt);
  const sellBookAgeMs = Math.max(0, detectedAt - input.sellBook.receivedAt);
  if (buyBookAgeMs > maxBookAgeMs) {
    return { ok: false, reason: 'stale_buy_book', buyBookAgeMs, sellBookAgeMs };
  }
  if (sellBookAgeMs > maxBookAgeMs) {
    return { ok: false, reason: 'stale_sell_book', buyBookAgeMs, sellBookAgeMs };
  }
  const pairSkewMs = Math.abs(input.buyBook.receivedAt - input.sellBook.receivedAt);
  if (pairSkewMs > maxPairSkewMs) {
    return { ok: false, reason: 'pair_skew_exceeded', buyBookAgeMs, sellBookAgeMs, pairSkewMs };
  }

  const buyCurrencies = input.currenciesByVenue.get(input.buyMarket.venueId) ?? [];
  const sellCurrencies = input.currenciesByVenue.get(input.sellMarket.venueId) ?? [];
  const aliased = aliasedCurrencyLists(
    input.buyMarket,
    input.sellMarket,
    buyCurrencies,
    sellCurrencies,
  );
  const assetMatch = matchAssetAcrossVenues({
    symbol: aliased.symbol,
    left: aliased.left,
    right: aliased.right,
  });
  const buyIdentityKeys = new Set(
    dedupeIdentityCodes(
      buyCurrencies,
      [input.buyMarket.base, input.buyMarket.exchangeBase].filter((value): value is string =>
        Boolean(value),
      ),
    ).map((identity) => `${identity.chain}:${identity.address}`),
  );
  const sellIdentityKeys = new Set(
    dedupeIdentityCodes(
      sellCurrencies,
      [input.sellMarket.base, input.sellMarket.exchangeBase].filter((value): value is string =>
        Boolean(value),
      ),
    ).map((identity) => `${identity.chain}:${identity.address}`),
  );
  const sharedIdentityKeys = [...buyIdentityKeys].filter((key) => sellIdentityKeys.has(key)).sort();
  if (sharedIdentityKeys.length === 0) {
    return { ok: false, reason: 'identity_mismatch', buyBookAgeMs, sellBookAgeMs, pairSkewMs };
  }
  const matchedIdentityKey = sharedIdentityKeys.includes(input.group.identityKey)
    ? input.group.identityKey
    : sharedIdentityKeys[0]!;
  const identitySeparator = matchedIdentityKey.indexOf(':');
  const matchedChain =
    identitySeparator >= 0 ? matchedIdentityKey.slice(0, identitySeparator) : input.group.chain;
  const matchedAddress =
    identitySeparator >= 0 ? matchedIdentityKey.slice(identitySeparator + 1) : input.group.address;
  void assetMatch;

  const transfer = assessTransferability({
    symbol: aliased.symbol,
    leftVenue: input.buyMarket.venueId,
    rightVenue: input.sellMarket.venueId,
    left: aliased.left,
    right: aliased.right,
  });
  const simulated = simulateWalkTrade({
    buyBook: toTickBook(input.buyBook, input.group.base),
    sellBook: toTickBook(input.sellBook, input.group.base),
    notional: requestedNotionalUsd,
    buyFeeBps: marketFeeBps(input.buyMarket),
    sellFeeBps: marketFeeBps(input.sellMarket),
  });
  if (!simulated.ok) {
    return { ok: false, reason: simulated.reason, buyBookAgeMs, sellBookAgeMs, pairSkewMs };
  }
  const minNetBps = input.minNetBps ?? ZERO;
  if (simulated.trade.netBps.lt(minNetBps)) {
    return {
      ok: false,
      reason: 'below_min_net_bps',
      buyBookAgeMs,
      sellBookAgeMs,
      pairSkewMs,
    };
  }

  return {
    ok: true,
    event: {
      eventId: input.eventId ?? randomUUID(),
      detectedAt,
      base: input.group.base,
      identityKey: matchedIdentityKey,
      buyVenueId: input.buyMarket.venueId,
      buySymbol: input.buyMarket.exchangeSymbol,
      sellVenueId: input.sellMarket.venueId,
      sellSymbol: input.sellMarket.exchangeSymbol,
      buyReceivedAt: input.buyBook.receivedAt,
      sellReceivedAt: input.sellBook.receivedAt,
      buyBookAgeMs,
      sellBookAgeMs,
      pairSkewMs,
      requestedNotionalUsd: decimalString(requestedNotionalUsd),
      executableNotionalUsd: decimalString(requestedNotionalUsd),
      buyVwap: decimalString(simulated.trade.quoteSpent.div(simulated.trade.baseAmount)),
      sellVwap: decimalString(simulated.trade.quoteReceived.div(simulated.trade.baseAmount)),
      grossBps: decimalString(simulated.trade.grossBps),
      feeBps: decimalString(simulated.trade.feesBps),
      netBps: decimalString(simulated.trade.netBps),
      pnlUsd: decimalString(simulated.trade.pnlUsd),
      identityMatch: {
        kind: 'same-asset',
        chain: matchedChain,
        address: matchedAddress,
      },
      transferVerdict: transfer.verdict,
      inventoryMode:
        transfer.verdict === 'transferable' ? 'transfer_or_inventory' : 'inventory_only',
      buyBids: input.buyBook.bids,
      buyAsks: input.buyBook.asks,
      sellBids: input.sellBook.bids,
      sellAsks: input.sellBook.asks,
      dataSource: 'websocket_l2',
      researchOnly: true,
    },
  };
}

export function candidateEventKey(
  identityKey: string,
  buyVenueId: string,
  sellVenueId: string,
): string {
  return `${identityKey}|${buyVenueId}->${sellVenueId}`;
}

export function executableStateFingerprint(state: {
  buyVwap: string;
  sellVwap: string;
  netBps: string;
  executableNotionalUsd: string;
}): string {
  return [
    new Decimal(state.buyVwap).toDecimalPlaces(8).toFixed(),
    new Decimal(state.sellVwap).toDecimalPlaces(8).toFixed(),
    new Decimal(state.netBps).toDecimalPlaces(4).toFixed(),
    new Decimal(state.executableNotionalUsd).toFixed(),
  ].join('|');
}

export function episodeDirectionKey(
  identityKey: string,
  buyVenueId: string,
  buySymbol: string,
  sellVenueId: string,
  sellSymbol: string,
): string {
  return `${identityKey}|${buyVenueId}:${buySymbol}->${sellVenueId}:${sellSymbol}`;
}

interface EpisodeWorkState extends SpreadEpisodeRecord {
  fingerprints: Set<string>;
}

export class SpreadEpisodeTracker {
  readonly #sessionId: string;
  readonly #persistentMs: number;
  readonly #gapMs: number;
  readonly #onChange: ((episode: SpreadEpisodeRecord) => void) | undefined;
  readonly #open = new Map<string, EpisodeWorkState>();

  constructor(options: {
    sessionId: string;
    persistentMs?: number;
    gapMs?: number;
    onChange?: (episode: SpreadEpisodeRecord) => void;
  }) {
    this.#sessionId = options.sessionId;
    this.#persistentMs = assertPositiveInteger(
      options.persistentMs ?? DEFAULT_EPISODE_PERSISTENT_MS,
      'episodePersistentMs',
    );
    this.#gapMs = assertNonNegativeInteger(options.gapMs ?? DEFAULT_EPISODE_GAP_MS, 'episodeGapMs');
    this.#onChange = options.onChange;
  }

  observeQualifying(input: SpreadEpisodeObservationInput): SpreadEpisodeObservationResult {
    const observedAt = positiveTimestamp(input.observedAt, 'episode observedAt');
    const fingerprint = executableStateFingerprint(input.event);
    let episode = this.#open.get(input.directionKey);
    const isNew = episode === undefined;
    if (!episode) {
      episode = {
        episodeId: randomUUID(),
        sessionId: this.#sessionId,
        identityKey: input.identityKey,
        directionKey: input.directionKey,
        base: input.base,
        buyVenueId: input.buyVenueId,
        buySymbol: input.buySymbol,
        sellVenueId: input.sellVenueId,
        sellSymbol: input.sellSymbol,
        state: 'OPEN',
        closeReason: null,
        startedAt: observedAt,
        lastObservedAt: observedAt,
        endedAt: null,
        durationMs: 0,
        observations: 0,
        maxNetBps: input.event.netBps,
        currentNetBps: input.event.netBps,
        uniqueEconomicsFingerprintCount: 0,
        economicsFingerprints: [],
        countedPnlUsd: '0',
        tradeEvidence: input.tradeEvidence,
        reverseNetBps: input.reverseNetBps?.toFixed() ?? null,
        reverseExecutableSeen: input.reverseExecutableSeen,
        reverseObservedAt: input.reverseExecutableSeen ? observedAt : null,
        transient: true,
        fingerprints: new Set<string>(),
      };
      this.#open.set(input.directionKey, episode);
    }
    const newEconomics = !episode.fingerprints.has(fingerprint);
    if (newEconomics) {
      episode.fingerprints.add(fingerprint);
      episode.countedPnlUsd = new Decimal(episode.countedPnlUsd).plus(input.event.pnlUsd).toFixed();
    }
    const net = new Decimal(input.event.netBps);
    episode.lastObservedAt = observedAt;
    episode.durationMs = Math.max(0, observedAt - episode.startedAt);
    episode.observations += 1;
    episode.currentNetBps = input.event.netBps;
    if (net.gt(episode.maxNetBps)) episode.maxNetBps = input.event.netBps;
    episode.uniqueEconomicsFingerprintCount = episode.fingerprints.size;
    episode.economicsFingerprints = [...episode.fingerprints].sort();
    episode.tradeEvidence = input.tradeEvidence;
    if (input.reverseNetBps !== null) episode.reverseNetBps = input.reverseNetBps.toFixed();
    if (input.reverseExecutableSeen) {
      episode.reverseExecutableSeen = true;
      episode.reverseObservedAt = observedAt;
    }
    episode.transient = episode.durationMs < this.#persistentMs;
    const record = this.#record(episode);
    this.#onChange?.(record);
    return {
      episode: record,
      accountingPnlUsd: newEconomics ? input.event.pnlUsd : '0',
      newEconomics,
    };
  }

  observeNonQualifying(
    directionKey: string,
    observedAt: number,
    currentNetBps?: string,
    reason: SpreadEpisodeCloseReason = 'BELOW_MIN_NET',
  ): SpreadEpisodeRecord | null {
    const episode = this.#open.get(directionKey);
    if (!episode) return null;
    return this.#close(
      episode,
      'CLOSED',
      reason,
      observedAt,
      currentNetBps ?? episode.currentNetBps,
    );
  }

  /** A short data gap leaves the episode open; only a gap beyond the bound closes it. */
  markGap(directionKey: string, observedAt: number): SpreadEpisodeRecord | null {
    const episode = this.#open.get(directionKey);
    if (!episode) return null;
    if (observedAt - episode.lastObservedAt < this.#gapMs) return null;
    return this.#close(
      episode,
      'UNKNOWN_DUE_TO_GAP',
      'DATA_GAP',
      episode.lastObservedAt,
      episode.currentNetBps,
    );
  }

  rotateOutExcept(activeDirectionKeys: ReadonlySet<string>): SpreadEpisodeRecord[] {
    const closed: SpreadEpisodeRecord[] = [];
    for (const [directionKey, episode] of [...this.#open.entries()]) {
      if (activeDirectionKeys.has(directionKey)) continue;
      closed.push(
        this.#close(
          episode,
          'ROTATED_OUT',
          'ROTATION',
          episode.lastObservedAt,
          episode.currentNetBps,
        ),
      );
    }
    return closed;
  }

  getEpisode(directionKey: string): SpreadEpisodeRecord | null {
    const episode = this.#open.get(directionKey);
    return episode ? this.#record(episode) : null;
  }

  openEpisodes(): SpreadEpisodeRecord[] {
    return [...this.#open.values()].map((episode) => this.#record(episode));
  }

  #close(
    episode: EpisodeWorkState,
    state: SpreadEpisodeState,
    reason: SpreadEpisodeCloseReason,
    endedAt: number,
    currentNetBps: string,
  ): SpreadEpisodeRecord {
    episode.state = state;
    episode.closeReason = reason;
    episode.endedAt = endedAt;
    episode.lastObservedAt = Math.max(episode.lastObservedAt, endedAt);
    episode.durationMs = Math.max(0, endedAt - episode.startedAt);
    episode.currentNetBps = currentNetBps;
    episode.transient = episode.durationMs < this.#persistentMs;
    const record = this.#record(episode);
    this.#open.delete(episode.directionKey);
    this.#onChange?.(record);
    return record;
  }

  #record(episode: EpisodeWorkState): SpreadEpisodeRecord {
    return {
      episodeId: episode.episodeId,
      sessionId: episode.sessionId,
      identityKey: episode.identityKey,
      directionKey: episode.directionKey,
      base: episode.base,
      buyVenueId: episode.buyVenueId,
      buySymbol: episode.buySymbol,
      sellVenueId: episode.sellVenueId,
      sellSymbol: episode.sellSymbol,
      state: episode.state,
      closeReason: episode.closeReason,
      startedAt: episode.startedAt,
      lastObservedAt: episode.lastObservedAt,
      endedAt: episode.endedAt,
      durationMs: episode.durationMs,
      observations: episode.observations,
      maxNetBps: episode.maxNetBps,
      currentNetBps: episode.currentNetBps,
      uniqueEconomicsFingerprintCount: episode.uniqueEconomicsFingerprintCount,
      economicsFingerprints: [...episode.economicsFingerprints],
      countedPnlUsd: episode.countedPnlUsd,
      tradeEvidence: episode.tradeEvidence,
      reverseNetBps: episode.reverseNetBps,
      reverseExecutableSeen: episode.reverseExecutableSeen,
      reverseObservedAt: episode.reverseObservedAt,
      transient: episode.transient,
    };
  }
}

export class CandidateEventDeduper {
  readonly #cooldownMs: number;
  readonly #lastEmittedAt: Map<string, number>;
  readonly #lastFingerprint: Map<string, string>;

  constructor(cooldownMs = DEFAULT_EVENT_COOLDOWN_MS, lastEmittedAt?: ReadonlyMap<string, number>) {
    assertNonNegativeInteger(cooldownMs, 'cooldownMs');
    this.#cooldownMs = cooldownMs;
    this.#lastEmittedAt = new Map(lastEmittedAt ?? []);
    this.#lastFingerprint = new Map();
  }

  shouldEmit(key: string, at: number, fingerprint?: string): boolean {
    if (fingerprint !== undefined && this.#lastFingerprint.get(key) === fingerprint) {
      return false;
    }
    const previous = this.#lastEmittedAt.get(key);
    return previous === undefined || at - previous >= this.#cooldownMs;
  }

  markEmitted(key: string, at: number, fingerprint?: string): void {
    this.#lastEmittedAt.set(key, at);
    if (fingerprint !== undefined) this.#lastFingerprint.set(key, fingerprint);
  }
}

export class RealtimeCandidateStore {
  readonly sessionId: string;
  readonly #database: DatabaseSync;
  readonly #jsonlPath: string | undefined;
  readonly #clock: () => number;
  readonly #insertEvent: ReturnType<DatabaseSync['prepare']>;
  readonly #insertStatus: ReturnType<DatabaseSync['prepare']>;
  readonly #upsertEpisode: ReturnType<DatabaseSync['prepare']>;
  readonly #reportedUnsupported = new Set<string>();
  #eventsWritten = 0;
  #statusesWritten = 0;
  #episodesWritten = 0;
  #lastEventAt: number | null = null;

  constructor(options: RealtimeCandidateStoreOptions) {
    this.sessionId = options.sessionId ?? randomUUID();
    this.#database = options.database;
    this.#jsonlPath = options.jsonlPath;
    this.#clock = options.clock ?? Date.now;
    this.#database.exec(REALTIME_CANDIDATE_SCHEMA);
    this.#insertEvent = this.#database.prepare(`
      INSERT INTO realtime_candidate_events(
        event_id, event_key, session_id, detected_at, base, identity_key,
        buy_venue_id, buy_symbol, sell_venue_id, sell_symbol,
        buy_received_at, sell_received_at, buy_book_age_ms, sell_book_age_ms, pair_skew_ms,
        requested_notional_usd, executable_notional_usd, gross_bps, fee_bps, net_bps, pnl_usd,
        identity_match_json, transfer_verdict, inventory_mode,
        buy_bids_json, buy_asks_json, sell_bids_json, sell_asks_json,
        data_source, payload_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    this.#insertStatus = this.#database.prepare(`
      INSERT INTO realtime_discovery_status(
        session_id, venue_id, status, observed_at, message, details_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    this.#upsertEpisode = this.#database.prepare(`
      INSERT INTO realtime_spread_episodes(
        episode_id, session_id, identity_key, direction_key, base,
        buy_venue_id, buy_symbol, sell_venue_id, sell_symbol,
        state, close_reason, started_at, last_observed_at, ended_at, duration_ms,
        observations, max_net_bps, current_net_bps,
        unique_economics_fingerprint_count, economics_fingerprints_json, counted_pnl_usd, trade_evidence,
        reverse_net_bps, reverse_executable_seen, reverse_observed_at, transient,
        payload_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(episode_id) DO UPDATE SET
        state = excluded.state,
        close_reason = excluded.close_reason,
        last_observed_at = excluded.last_observed_at,
        ended_at = excluded.ended_at,
        duration_ms = excluded.duration_ms,
        observations = excluded.observations,
        max_net_bps = excluded.max_net_bps,
        current_net_bps = excluded.current_net_bps,
        unique_economics_fingerprint_count = excluded.unique_economics_fingerprint_count,
        economics_fingerprints_json = excluded.economics_fingerprints_json,
        counted_pnl_usd = excluded.counted_pnl_usd,
        trade_evidence = excluded.trade_evidence,
        reverse_net_bps = excluded.reverse_net_bps,
        reverse_executable_seen = excluded.reverse_executable_seen,
        reverse_observed_at = excluded.reverse_observed_at,
        transient = excluded.transient,
        payload_json = excluded.payload_json,
        updated_at = excluded.updated_at
    `);
  }

  recordEvent(event: RealtimeCandidateEvent, eventKey: string): void {
    const createdAt = this.#clock();
    const payloadJson = JSON.stringify(event);
    this.#insertEvent.run(
      event.eventId,
      eventKey,
      this.sessionId,
      event.detectedAt,
      event.base,
      event.identityKey,
      event.buyVenueId,
      event.buySymbol,
      event.sellVenueId,
      event.sellSymbol,
      event.buyReceivedAt,
      event.sellReceivedAt,
      event.buyBookAgeMs,
      event.sellBookAgeMs,
      event.pairSkewMs,
      event.requestedNotionalUsd,
      event.executableNotionalUsd,
      event.grossBps,
      event.feeBps,
      event.netBps,
      event.pnlUsd,
      JSON.stringify(event.identityMatch),
      event.transferVerdict,
      event.inventoryMode,
      JSON.stringify(event.buyBids),
      JSON.stringify(event.buyAsks),
      JSON.stringify(event.sellBids),
      JSON.stringify(event.sellAsks),
      event.dataSource,
      payloadJson,
      createdAt,
    );
    this.#appendJsonl({ recordType: 'candidate_event', eventKey, ...event });
    this.#eventsWritten += 1;
    this.#lastEventAt = event.detectedAt;
  }

  recordStatus(status: RealtimeDiscoveryStatus): void {
    const observedAt = positiveTimestamp(status.observedAt ?? this.#clock(), 'status observedAt');
    const detailsJson = status.details === undefined ? null : JSON.stringify(status.details);
    this.#insertStatus.run(
      this.sessionId,
      status.venueId,
      status.status,
      observedAt,
      status.message ?? null,
      detailsJson,
      this.#clock(),
    );
    this.#appendJsonl({
      recordType: 'status',
      sessionId: this.sessionId,
      venueId: status.venueId,
      status: status.status,
      observedAt,
      ...(status.message === undefined ? {} : { message: status.message }),
      ...(status.details === undefined ? {} : { details: status.details }),
    });
    this.#statusesWritten += 1;
  }

  recordWsUnsupported(venueId: string, reason: string, observedAt = this.#clock()): void {
    if (this.#reportedUnsupported.has(venueId)) return;
    this.#reportedUnsupported.add(venueId);
    this.recordStatus({
      venueId,
      status: 'ws_unsupported',
      observedAt,
      message: reason,
      details: { supportedVenues: REALTIME_WS_VENUE_IDS },
    });
  }

  recordEpisode(episode: SpreadEpisodeRecord): void {
    const now = this.#clock();
    this.#upsertEpisode.run(
      episode.episodeId,
      episode.sessionId,
      episode.identityKey,
      episode.directionKey,
      episode.base,
      episode.buyVenueId,
      episode.buySymbol,
      episode.sellVenueId,
      episode.sellSymbol,
      episode.state,
      episode.closeReason,
      episode.startedAt,
      episode.lastObservedAt,
      episode.endedAt,
      episode.durationMs,
      episode.observations,
      episode.maxNetBps,
      episode.currentNetBps,
      episode.uniqueEconomicsFingerprintCount,
      JSON.stringify(episode.economicsFingerprints),
      episode.countedPnlUsd,
      episode.tradeEvidence,
      episode.reverseNetBps,
      episode.reverseExecutableSeen ? 1 : 0,
      episode.reverseObservedAt,
      episode.transient ? 1 : 0,
      JSON.stringify(episode),
      now,
      now,
    );
    this.#appendJsonl({ recordType: 'spread_episode', ...episode });
    this.#episodesWritten += 1;
  }

  episodeStats(): RealtimeEpisodeStats {
    const rows = this.#database
      .prepare(
        `SELECT state, COUNT(*) AS count
         FROM realtime_spread_episodes
         WHERE session_id = ?
         GROUP BY state`,
      )
      .all(this.sessionId) as Array<{ state: SpreadEpisodeState; count: number | bigint }>;
    const byState: Record<SpreadEpisodeState, number> = {
      OPEN: 0,
      CLOSED: 0,
      UNKNOWN_DUE_TO_GAP: 0,
      ROTATED_OUT: 0,
    };
    for (const row of rows) byState[row.state] = Number(row.count);
    const totals = this.#database
      .prepare(
        `SELECT
           COUNT(*) AS total,
           COALESCE(SUM(CASE WHEN transient = 1 THEN 1 ELSE 0 END), 0) AS transient,
           COALESCE(SUM(CASE WHEN transient = 0 THEN 1 ELSE 0 END), 0) AS persistent,
           COALESCE(SUM(CASE WHEN reverse_executable_seen = 1 THEN 1 ELSE 0 END), 0) AS reverse_executable,
           COALESCE(SUM(CASE WHEN trade_evidence = 'BOTH_SIDES' THEN 1 ELSE 0 END), 0) AS both_sides,
           COALESCE(SUM(CASE WHEN trade_evidence = 'ONE_SIDE' THEN 1 ELSE 0 END), 0) AS one_side,
           COALESCE(SUM(CASE WHEN trade_evidence = 'NONE' THEN 1 ELSE 0 END), 0) AS no_trade,
           COALESCE(SUM(CASE WHEN trade_evidence = 'UNKNOWN' THEN 1 ELSE 0 END), 0) AS unknown_trade
         FROM realtime_spread_episodes
         WHERE session_id = ?`,
      )
      .get(this.sessionId) as Record<string, number | bigint>;
    return {
      total: Number(totals.total ?? 0),
      byState,
      transient: Number(totals.transient ?? 0),
      persistent: Number(totals.persistent ?? 0),
      reverseExecutableEpisodes: Number(totals.reverse_executable ?? 0),
      withBothSidesTradeEvidence: Number(totals.both_sides ?? 0),
      withOneSideTradeEvidence: Number(totals.one_side ?? 0),
      withNoTradeEvidence: Number(totals.no_trade ?? 0),
      withUnknownTradeEvidence: Number(totals.unknown_trade ?? 0),
    };
  }

  eventEvidenceStats(): RealtimeEventEvidenceStats {
    const rows = this.#database
      .prepare(
        `SELECT COALESCE(json_extract(payload_json, '$.tradeEvidence'), 'UNKNOWN') AS evidence,
                COUNT(*) AS count
         FROM realtime_candidate_events
         WHERE session_id = ?
         GROUP BY evidence`,
      )
      .all(this.sessionId) as Array<{ evidence: TradeEvidenceClass; count: number | bigint }>;
    const byEvidence: Record<TradeEvidenceClass, number> = {
      BOTH_SIDES: 0,
      ONE_SIDE: 0,
      NONE: 0,
      UNKNOWN: 0,
    };
    for (const row of rows) byEvidence[row.evidence] = Number(row.count);
    const priorityRows = this.#database
      .prepare(
        `SELECT COALESCE(json_extract(payload_json, '$.researchPriorityClass'), 'UNKNOWN') AS priority,
                COUNT(*) AS count
         FROM realtime_candidate_events
         WHERE session_id = ?
         GROUP BY priority`,
      )
      .all(this.sessionId) as Array<{ priority: string; count: number | bigint }>;
    return {
      total: rows.reduce((sum, row) => sum + Number(row.count), 0),
      byEvidence,
      byPriorityClass: Object.fromEntries(
        priorityRows.map((row) => [row.priority, Number(row.count)]),
      ),
    };
  }

  latestEventTimes(): Map<string, number> {
    const rows = this.#database
      .prepare(
        `SELECT event_key, MAX(detected_at) AS detected_at
         FROM realtime_candidate_events
         GROUP BY event_key`,
      )
      .all() as Array<{ event_key: string; detected_at: number | string | bigint }>;
    return new Map(rows.map((row) => [row.event_key, Number(row.detected_at)]));
  }

  stats(): RealtimeCandidateStoreStats {
    return {
      sessionId: this.sessionId,
      eventsWritten: this.#eventsWritten,
      statusesWritten: this.#statusesWritten,
      unsupportedVenues: this.#reportedUnsupported.size,
      lastEventAt: this.#lastEventAt,
      episodesWritten: this.#episodesWritten,
    };
  }

  #appendJsonl(record: Record<string, unknown>): void {
    if (!this.#jsonlPath) return;
    appendFileSync(this.#jsonlPath, `${JSON.stringify(record)}\n`, 'utf8');
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolveSleep) => {
    if (signal?.aborted) {
      resolveSleep();
      return;
    }
    const finish = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', finish);
      resolveSleep();
    };
    const timer = setTimeout(finish, ms);
    signal?.addEventListener('abort', finish, { once: true });
  });
}

interface ActiveSubscription {
  key: string;
  venueId: string;
  market: SelectedRealtimeMarket;
  adapter: RealtimeDiscoveryAdapter;
  controller: AbortController;
  done: Promise<void>;
  attempts: number;
  startedAt: number;
}

export interface RealtimeDiscoveryRunOptions {
  venues: readonly RealtimeHostVenue[];
  store: RealtimeCandidateStore;
  activityDatabase?: DatabaseSync;
  activityPinCount?: number;
  activityWindowMs?: number;
  activityPinTtlMs?: number;
  activityShortEpisodeMs?: number;
  activityMaxFutureSkewMs?: number;
  topPerVenue?: number;
  maxTotalSubscriptions?: number;
  minVolumeUsd?: Decimal;
  maxVolumeUsd?: Decimal;
  feeOverrides?: Readonly<Record<string, Decimal>>;
  priorityBases?: readonly string[];
  rotationStart?: number;
  reselectIntervalMs?: number;
  evaluationThrottleMs?: number;
  maxPairSkewMs?: number;
  maxBookAgeMs?: number;
  minNetBps?: Decimal;
  eventCooldownMs?: number;
  depth?: number;
  durationMs?: number;
  signal?: AbortSignal;
  clock?: () => number;
  reconnectMinMs?: number;
  reconnectMaxMs?: number;
  episodeGapMs?: number;
  episodePersistentMs?: number;
  tradeNearbyWindowMs?: number;
  tradeStream?: RealtimeTradeStreamManager;
  log?: (event: Record<string, unknown>) => void;
}

export interface RealtimeSelectionRoundSummary {
  round: number;
  selectedGroupCount: number;
  selectedMarketCount: number;
  deferredGroupCount: number;
  verifiedGroupCount: number;
  subscribableGroupCount: number;
  rotationOffset: number;
  nextRotationOffset: number;
  estimatedFullRotationMs: number;
  selectionReason: RealtimeSelection['selectionReason'];
  activity?: RealtimeSelectionActivity;
}

export interface RealtimeActivityPinRunSummary {
  enabled: true;
  pinLimit: number;
  roundsWithPins: number;
  uniquePinnedGroups: number;
  pinSelections: number;
  retainedTransitions: number;
  releasedTransitions: number;
  lastPins: RealtimeActivityPin[];
}

export interface RealtimeDiscoveryRunSummary {
  sessionId: string;
  elapsedMs: number;
  selections: number;
  verifiedGroupCount: number;
  subscribableGroupCount: number;
  selectedGroupCount: number;
  deferredGroupCount: number;
  estimatedFullRotationMs: number;
  subscriptionsStarted: number;
  activeSubscriptions: number;
  wsUnsupported: number;
  booksReceived: number;
  evaluations: number;
  eventsWritten: number;
  duplicatesSuppressed: number;
  rejectionReasons: Record<string, number>;
  selectionRounds: RealtimeSelectionRoundSummary[];
  episodeStats: RealtimeEpisodeStats;
  eventEvidenceStats: RealtimeEventEvidenceStats;
  tradeStream: TradeStreamReport | null;
  activityPins?: RealtimeActivityPinRunSummary;
}

class RealtimeDiscoveryRunner {
  readonly #options: RealtimeDiscoveryRunOptions;
  readonly #store: RealtimeCandidateStore;
  readonly #clock: () => number;
  readonly #controller = new AbortController();
  readonly #active = new Map<string, ActiveSubscription>();
  readonly #books = new Map<string, RealtimeBook>();
  readonly #deduper: CandidateEventDeduper;
  readonly #episodeTracker: SpreadEpisodeTracker;
  readonly #rejectionReasons: Record<string, number> = {};
  readonly #tradeEvidenceReported = new Set<string>();
  readonly #selectionRounds: RealtimeSelectionRoundSummary[] = [];
  readonly #startedAt: number;
  readonly #previousPinnedGroupKeys = new Set<string>();
  readonly #knownPinnedGroupKeys = new Set<string>();
  #selection: RealtimeSelection = {
    selectedMarkets: [],
    groups: [],
    sharedGroupCount: 0,
    eligibleMarketCount: 0,
    verifiedGroupCount: 0,
    subscribableGroupCount: 0,
    deferredGroupCount: 0,
    deferredGroupKeys: [],
    selectionReason: 'all_groups_fit',
    rotation: {
      offset: 0,
      nextOffset: 0,
      selectableGroupCount: 0,
      selectedGroupCount: 0,
      deferredGroupCount: 0,
      estimatedFullRotationRounds: 0,
      estimatedFullRotationMs: 0,
    },
  };
  #rotationOffset: number;
  #reselectTimer: NodeJS.Timeout | undefined;
  #evaluationTimer: NodeJS.Timeout | undefined;
  #lastEvaluationAt = Number.NEGATIVE_INFINITY;
  #selections = 0;
  #subscriptionsStarted = 0;
  #booksReceived = 0;
  #evaluations = 0;
  #eventsWritten = 0;
  #duplicatesSuppressed = 0;
  #stopping = false;
  #tradeStreamReport: TradeStreamReport | null = null;
  #roundsWithPins = 0;
  #pinSelections = 0;
  #retainedPinTransitions = 0;
  #releasedPinTransitions = 0;
  #lastPins: RealtimeActivityPin[] = [];

  constructor(options: RealtimeDiscoveryRunOptions) {
    this.#options = options;
    this.#store = options.store;
    this.#clock = options.clock ?? Date.now;
    this.#startedAt = this.#clock();
    this.#rotationOffset = assertNonNegativeInteger(
      options.rotationStart ?? DEFAULT_ROTATION_START,
      'rotationStart',
    );
    assertPositiveInteger(options.topPerVenue ?? DEFAULT_TOP_PER_VENUE, 'topPerVenue');
    assertPositiveInteger(
      options.maxTotalSubscriptions ?? DEFAULT_MAX_TOTAL_SUBSCRIPTIONS,
      'maxTotalSubscriptions',
    );
    assertPositiveInteger(
      options.reselectIntervalMs ?? DEFAULT_RESELECT_INTERVAL_MS,
      'reselectIntervalMs',
    );
    assertPositiveInteger(
      options.evaluationThrottleMs ?? DEFAULT_EVALUATION_THROTTLE_MS,
      'evaluationThrottleMs',
    );
    assertNonNegativeInteger(options.maxPairSkewMs ?? DEFAULT_MAX_PAIR_SKEW_MS, 'maxPairSkewMs');
    assertNonNegativeInteger(options.maxBookAgeMs ?? DEFAULT_MAX_BOOK_AGE_MS, 'maxBookAgeMs');
    assertPositiveInteger(options.depth ?? DEFAULT_DEPTH, 'depth');
    assertNonNegativeInteger(options.durationMs ?? 0, 'durationMs');
    assertPositiveInteger(
      options.episodePersistentMs ?? DEFAULT_EPISODE_PERSISTENT_MS,
      'episodePersistentMs',
    );
    assertNonNegativeInteger(options.episodeGapMs ?? DEFAULT_EPISODE_GAP_MS, 'episodeGapMs');
    assertPositiveInteger(
      options.tradeNearbyWindowMs ?? DEFAULT_TRADE_NEARBY_WINDOW_MS,
      'tradeNearbyWindowMs',
    );
    const activityPinCount = assertNonNegativeInteger(
      options.activityPinCount ?? DEFAULT_ACTIVITY_PIN_COUNT,
      'activityPinCount',
    );
    if (activityPinCount > 0) {
      assertPositiveInteger(
        options.activityWindowMs ?? DEFAULT_ACTIVITY_WINDOW_MS,
        'activityWindowMs',
      );
      assertPositiveInteger(
        options.activityPinTtlMs ?? DEFAULT_ACTIVITY_PIN_TTL_MS,
        'activityPinTtlMs',
      );
      assertPositiveInteger(
        options.activityShortEpisodeMs ?? DEFAULT_ACTIVITY_SHORT_EPISODE_MS,
        'activityShortEpisodeMs',
      );
      assertNonNegativeInteger(
        options.activityMaxFutureSkewMs ?? DEFAULT_ACTIVITY_MAX_FUTURE_SKEW_MS,
        'activityMaxFutureSkewMs',
      );
    }
    this.#deduper = new CandidateEventDeduper(
      options.eventCooldownMs ?? DEFAULT_EVENT_COOLDOWN_MS,
      this.#store.latestEventTimes(),
    );
    this.#episodeTracker = new SpreadEpisodeTracker({
      sessionId: this.#store.sessionId,
      persistentMs: options.episodePersistentMs ?? DEFAULT_EPISODE_PERSISTENT_MS,
      gapMs: options.episodeGapMs ?? DEFAULT_EPISODE_GAP_MS,
      onChange: (episode) => {
        try {
          this.#store.recordEpisode(episode);
        } catch (error) {
          this.#log({ event: 'episode_persist_failed', error: errorMessage(error) });
        }
      },
    });
  }

  async run(): Promise<RealtimeDiscoveryRunSummary> {
    const external = this.#options.signal;
    const onExternalAbort = (): void => this.#controller.abort();
    if (external?.aborted) this.#controller.abort();
    else external?.addEventListener('abort', onExternalAbort, { once: true });
    const stopPromise = this.#waitForStop();
    let activitySummary: RealtimeActivityPinRunSummary | undefined;
    try {
      this.#recordStatus('*', 'run_started', {
        venues: this.#options.venues.map((venue) => venue.venueId),
        topPerVenue: this.#options.topPerVenue ?? DEFAULT_TOP_PER_VENUE,
        maxTotalSubscriptions:
          this.#options.maxTotalSubscriptions ?? DEFAULT_MAX_TOTAL_SUBSCRIPTIONS,
        reselectIntervalMs: this.#options.reselectIntervalMs ?? DEFAULT_RESELECT_INTERVAL_MS,
        evaluationThrottleMs: this.#options.evaluationThrottleMs ?? DEFAULT_EVALUATION_THROTTLE_MS,
        priorityBases: this.#options.priorityBases ?? REALTIME_PRIORITY_BASES,
        rotationStart: this.#rotationOffset,
        episodeGapMs: this.#options.episodeGapMs ?? DEFAULT_EPISODE_GAP_MS,
        episodePersistentMs: this.#options.episodePersistentMs ?? DEFAULT_EPISODE_PERSISTENT_MS,
        tradeNearbyWindowMs: this.#options.tradeNearbyWindowMs ?? DEFAULT_TRADE_NEARBY_WINDOW_MS,
        tradeStreamEnabled: Boolean(this.#options.tradeStream),
        ...((this.#options.activityPinCount ?? DEFAULT_ACTIVITY_PIN_COUNT) > 0
          ? {
              activityPinCount: this.#options.activityPinCount,
              activityWindowMs: this.#options.activityWindowMs ?? DEFAULT_ACTIVITY_WINDOW_MS,
              activityPinTtlMs: this.#options.activityPinTtlMs ?? DEFAULT_ACTIVITY_PIN_TTL_MS,
              activityShortEpisodeMs:
                this.#options.activityShortEpisodeMs ?? DEFAULT_ACTIVITY_SHORT_EPISODE_MS,
            }
          : {}),
      });
      await this.#refreshSelection();
      this.#scheduleReselect();
      await stopPromise;
    } finally {
      this.#stopping = true;
      this.#controller.abort();
      if (this.#reselectTimer) clearTimeout(this.#reselectTimer);
      if (this.#evaluationTimer) clearTimeout(this.#evaluationTimer);
      external?.removeEventListener('abort', onExternalAbort);
      this.#tradeStreamReport = this.#options.tradeStream?.report() ?? null;
      await this.#stopAll();
      if ((this.#options.activityPinCount ?? DEFAULT_ACTIVITY_PIN_COUNT) > 0) {
        activitySummary = {
          enabled: true,
          pinLimit: this.#options.activityPinCount ?? DEFAULT_ACTIVITY_PIN_COUNT,
          roundsWithPins: this.#roundsWithPins,
          uniquePinnedGroups: this.#knownPinnedGroupKeys.size,
          pinSelections: this.#pinSelections,
          retainedTransitions: this.#retainedPinTransitions,
          releasedTransitions: this.#releasedPinTransitions,
          lastPins: [...this.#lastPins],
        };
      }
      this.#recordStatus('*', 'run_stopped', {
        selections: this.#selections,
        eventsWritten: this.#eventsWritten,
        episodeStats: this.#store.episodeStats(),
        eventEvidenceStats: this.#store.eventEvidenceStats(),
        tradeStream: this.#tradeStreamReport,
        ...(activitySummary ? { activityPins: activitySummary } : {}),
      });
    }
    return {
      sessionId: this.#store.sessionId,
      elapsedMs: Math.max(0, this.#clock() - this.#startedAt),
      selections: this.#selections,
      verifiedGroupCount: this.#selection.verifiedGroupCount,
      subscribableGroupCount: this.#selection.subscribableGroupCount,
      selectedGroupCount: this.#selection.groups.length,
      deferredGroupCount: this.#selection.deferredGroupCount,
      estimatedFullRotationMs: this.#selection.rotation.estimatedFullRotationMs,
      subscriptionsStarted: this.#subscriptionsStarted,
      activeSubscriptions: this.#active.size,
      wsUnsupported: this.#store.stats().unsupportedVenues,
      booksReceived: this.#booksReceived,
      evaluations: this.#evaluations,
      eventsWritten: this.#eventsWritten,
      duplicatesSuppressed: this.#duplicatesSuppressed,
      rejectionReasons: { ...this.#rejectionReasons },
      selectionRounds: [...this.#selectionRounds],
      episodeStats: this.#store.episodeStats(),
      eventEvidenceStats: this.#store.eventEvidenceStats(),
      tradeStream: this.#tradeStreamReport,
      ...(activitySummary ? { activityPins: activitySummary } : {}),
    };
  }

  async #waitForStop(): Promise<void> {
    const durationMs = this.#options.durationMs ?? 0;
    await new Promise<void>((resolveStop) => {
      if (this.#controller.signal.aborted) {
        resolveStop();
        return;
      }
      let timer: NodeJS.Timeout | undefined;
      const finish = (): void => {
        if (timer) clearTimeout(timer);
        this.#controller.signal.removeEventListener('abort', finish);
        resolveStop();
      };
      this.#controller.signal.addEventListener('abort', finish, { once: true });
      if (durationMs > 0) {
        timer = setTimeout(() => {
          this.#stopping = true;
          this.#controller.abort();
        }, durationMs);
      }
    });
  }

  async #refreshSelection(): Promise<void> {
    if (this.#controller.signal.aborted || this.#stopping) return;
    const supported: RealtimeHostVenue[] = [];
    for (const host of this.#options.venues) {
      if (!host.wsSupported) {
        this.#store.recordWsUnsupported(
          host.venueId,
          `venue ${host.venueId} is outside the explicit WebSocket allowlist`,
        );
        continue;
      }
      if (typeof host.adapter.watchOrderBook !== 'function') {
        this.#store.recordWsUnsupported(host.venueId, 'adapter does not expose watchOrderBook');
        continue;
      }
      supported.push(host);
    }

    const tickers: TickerSnapshot[] = [];
    for (const host of supported) {
      if (typeof host.adapter.fetchTickers !== 'function') {
        this.#recordStatus(host.venueId, 'ticker_unsupported', {});
        continue;
      }
      try {
        const rows = await host.adapter.fetchTickers();
        tickers.push(...rows);
        this.#recordStatus(host.venueId, 'tickers_loaded', { tickers: rows.length });
      } catch (error) {
        this.#recordStatus(host.venueId, 'ticker_fetch_failed', {
          error: errorMessage(error),
        });
      }
    }
    if (this.#controller.signal.aborted || this.#stopping) return;

    const activityPinCount = this.#options.activityPinCount ?? DEFAULT_ACTIVITY_PIN_COUNT;
    let activitySnapshot: RealtimeActivitySignalSnapshot | undefined;
    if (activityPinCount > 0 && this.#options.activityDatabase) {
      try {
        activitySnapshot = loadRealtimeActivitySignals(this.#options.activityDatabase, {
          now: this.#clock(),
          windowMs: this.#options.activityWindowMs ?? DEFAULT_ACTIVITY_WINDOW_MS,
          pinTtlMs: this.#options.activityPinTtlMs ?? DEFAULT_ACTIVITY_PIN_TTL_MS,
          shortEpisodeMs: this.#options.activityShortEpisodeMs ?? DEFAULT_ACTIVITY_SHORT_EPISODE_MS,
          maxFutureSkewMs:
            this.#options.activityMaxFutureSkewMs ?? DEFAULT_ACTIVITY_MAX_FUTURE_SKEW_MS,
        });
      } catch (error) {
        this.#recordStatus('*', 'activity_pin_query_failed', { error: errorMessage(error) });
      }
    }
    const selection = selectRealtimeCandidates({
      venues: supported.map((host) => host.venueId),
      marketsByVenue: new Map(supported.map((host) => [host.venueId, host.markets])),
      currenciesByVenue: new Map(supported.map((host) => [host.venueId, host.currencies])),
      tickers,
      topPerVenue: this.#options.topPerVenue ?? DEFAULT_TOP_PER_VENUE,
      maxTotalSubscriptions: this.#options.maxTotalSubscriptions ?? DEFAULT_MAX_TOTAL_SUBSCRIPTIONS,
      minVolumeUsd: this.#options.minVolumeUsd ?? DEFAULT_MIN_VOLUME_USD,
      maxVolumeUsd: this.#options.maxVolumeUsd ?? DEFAULT_MAX_VOLUME_USD,
      priorityBases: this.#options.priorityBases ?? REALTIME_PRIORITY_BASES,
      rotationOffset: this.#rotationOffset,
      rotationIntervalMs: this.#options.reselectIntervalMs ?? DEFAULT_RESELECT_INTERVAL_MS,
      ...(this.#options.feeOverrides ? { feeOverrides: this.#options.feeOverrides } : {}),
      ...(activitySnapshot ? { activityPinCount, activitySnapshot } : {}),
    });
    if (this.#controller.signal.aborted || this.#stopping) return;
    this.#selection = selection;
    this.#rotationOffset = selection.rotation.nextOffset;
    this.#selections += 1;
    let pinChanges: { added: string[]; retained: string[]; released: string[] } | undefined;
    if (selection.activity) {
      const currentKeys = new Set(selection.activity.pins.map((pin) => pin.groupKey));
      const added: string[] = [];
      const retained: string[] = [];
      const released: string[] = [];
      for (const key of currentKeys) {
        if (this.#previousPinnedGroupKeys.has(key)) retained.push(key);
        else added.push(key);
      }
      for (const key of this.#previousPinnedGroupKeys) {
        if (!currentKeys.has(key)) released.push(key);
      }
      this.#roundsWithPins += currentKeys.size > 0 ? 1 : 0;
      this.#pinSelections += currentKeys.size;
      this.#retainedPinTransitions += retained.length;
      this.#releasedPinTransitions += released.length;
      for (const key of currentKeys) this.#knownPinnedGroupKeys.add(key);
      this.#previousPinnedGroupKeys.clear();
      for (const key of currentKeys) this.#previousPinnedGroupKeys.add(key);
      this.#lastPins = [...selection.activity.pins];
      pinChanges = { added, retained, released };
    }
    this.#selectionRounds.push({
      round: this.#selections,
      selectedGroupCount: selection.groups.length,
      selectedMarketCount: selection.selectedMarkets.length,
      deferredGroupCount: selection.deferredGroupCount,
      verifiedGroupCount: selection.verifiedGroupCount,
      subscribableGroupCount: selection.subscribableGroupCount,
      rotationOffset: selection.rotation.offset,
      nextRotationOffset: selection.rotation.nextOffset,
      estimatedFullRotationMs: selection.rotation.estimatedFullRotationMs,
      selectionReason: selection.selectionReason,
      ...(selection.activity ? { activity: selection.activity } : {}),
    });
    const activeDirectionKeys = new Set<string>();
    for (const group of selection.groups) {
      for (let leftIndex = 0; leftIndex < group.markets.length; leftIndex += 1) {
        for (let rightIndex = leftIndex + 1; rightIndex < group.markets.length; rightIndex += 1) {
          const left = group.markets[leftIndex]!;
          const right = group.markets[rightIndex]!;
          activeDirectionKeys.add(
            episodeDirectionKey(
              group.identityKey,
              left.venueId,
              left.exchangeSymbol,
              right.venueId,
              right.exchangeSymbol,
            ),
          );
          activeDirectionKeys.add(
            episodeDirectionKey(
              group.identityKey,
              right.venueId,
              right.exchangeSymbol,
              left.venueId,
              left.exchangeSymbol,
            ),
          );
        }
      }
    }
    const rotatedOut = this.#episodeTracker.rotateOutExcept(activeDirectionKeys);
    if (rotatedOut.length > 0) {
      this.#log({ event: 'episodes_rotated_out', count: rotatedOut.length });
    }
    let tradeSync: Awaited<ReturnType<RealtimeTradeStreamManager['sync']>> | null = null;
    if (this.#options.tradeStream) {
      try {
        tradeSync = await this.#options.tradeStream.sync(selection.groups);
        this.#recordStatus('*', 'trade_stream_synced', { ...tradeSync });
      } catch (error) {
        this.#recordStatus('*', 'trade_stream_sync_failed', { error: errorMessage(error) });
      }
    }
    if (this.#controller.signal.aborted) return;
    this.#recordStatus('*', 'subscriptions_selected', {
      selectedMarkets: selection.selectedMarkets.map((market) => ({
        venueId: market.venueId,
        symbol: market.exchangeSymbol,
        base: market.base,
        identityKeys: market.identityKeys,
        volumeUsd: market.volumeUsd,
      })),
      groups: selection.groups.map((group) => ({
        identityKey: group.identityKey,
        base: group.base,
        venues: group.markets.map((market) => market.venueId),
      })),
      sharedGroupCount: selection.sharedGroupCount,
      eligibleMarketCount: selection.eligibleMarketCount,
      verifiedGroupCount: selection.verifiedGroupCount,
      subscribableGroupCount: selection.subscribableGroupCount,
      deferredGroupCount: selection.deferredGroupCount,
      deferredGroupKeys: selection.deferredGroupKeys,
      selectionReason: selection.selectionReason,
      rotation: selection.rotation,
      ...(selection.activity ? { activity: selection.activity, pinChanges } : {}),
    });

    const hostsByVenue = new Map(supported.map((host) => [host.venueId, host]));
    const desired = new Map<string, SelectedRealtimeMarket>();
    for (const market of selection.selectedMarkets) {
      desired.set(marketKey(market.venueId, market.exchangeSymbol), market);
    }
    for (const [key, subscription] of [...this.#active.entries()]) {
      if (desired.has(key)) continue;
      subscription.controller.abort();
      this.#active.delete(key);
      this.#books.delete(key);
      await Promise.race([subscription.done, sleep(1_000)]);
    }
    for (const [key, market] of desired) {
      if (this.#active.has(key)) continue;
      const host = hostsByVenue.get(market.venueId);
      if (host) this.#startSubscription(key, host, market);
    }
    this.#log({
      event: 'subscriptions_selected',
      selectedMarkets: selection.selectedMarkets.length,
      groups: selection.groups.length,
      activeSubscriptions: this.#active.size,
      verifiedGroupCount: selection.verifiedGroupCount,
      subscribableGroupCount: selection.subscribableGroupCount,
      deferredGroupCount: selection.deferredGroupCount,
      selectionReason: selection.selectionReason,
      rotationOffset: selection.rotation.offset,
      nextRotationOffset: selection.rotation.nextOffset,
      estimatedFullRotationMs: selection.rotation.estimatedFullRotationMs,
      tradeStream: tradeSync,
      tradeStreamReport: this.#compactTradeStreamReport(),
      ...(selection.activity ? { activity: selection.activity, pinChanges } : {}),
    });
    this.#scheduleEvaluation();
  }

  #startSubscription(key: string, host: RealtimeHostVenue, market: SelectedRealtimeMarket): void {
    const controller = new AbortController();
    const subscription: ActiveSubscription = {
      key,
      venueId: host.venueId,
      market,
      adapter: host.adapter,
      controller,
      done: Promise.resolve(),
      attempts: 0,
      startedAt: this.#clock(),
    };
    this.#active.set(key, subscription);
    this.#subscriptionsStarted += 1;
    subscription.done = this.#watchLoop(subscription);
  }

  async #watchLoop(subscription: ActiveSubscription): Promise<void> {
    let backoff = Math.max(10, this.#options.reconnectMinMs ?? 1_000);
    const maximum = Math.max(backoff, this.#options.reconnectMaxMs ?? 30_000);
    while (!subscription.controller.signal.aborted && !this.#controller.signal.aborted) {
      subscription.attempts += 1;
      try {
        const watch = subscription.adapter.watchOrderBook;
        if (!watch) throw new Error('watchOrderBook unsupported');
        await watch.call(
          subscription.adapter,
          subscription.market.exchangeSymbol,
          this.#options.depth ?? DEFAULT_DEPTH,
          (book) => this.#onBook(subscription, book),
          subscription.controller.signal,
        );
        if (subscription.controller.signal.aborted) return;
        this.#recordStatus(subscription.venueId, 'watch_ended', {
          symbol: subscription.market.exchangeSymbol,
        });
      } catch (error) {
        if (subscription.controller.signal.aborted || this.#controller.signal.aborted) return;
        this.#recordStatus(subscription.venueId, 'watch_error', {
          symbol: subscription.market.exchangeSymbol,
          error: errorMessage(error),
          attempt: subscription.attempts,
        });
      }
      await sleep(backoff, subscription.controller.signal);
      backoff = Math.min(maximum, Math.max(10, backoff * 2));
    }
  }

  #onBook(subscription: ActiveSubscription, rawBook: OrderBookSnapshot): void {
    if (
      subscription.controller.signal.aborted ||
      this.#active.get(subscription.key) !== subscription ||
      this.#controller.signal.aborted
    ) {
      return;
    }
    const book = normalizeRealtimeBook(rawBook);
    if (!book) {
      this.#recordStatus(subscription.venueId, 'invalid_ws_book', {
        symbol: subscription.market.exchangeSymbol,
        source: rawBook.source,
      });
      return;
    }
    if (
      book.venueId !== subscription.venueId ||
      book.exchangeSymbol.toUpperCase() !== subscription.market.exchangeSymbol.toUpperCase()
    ) {
      this.#recordStatus(subscription.venueId, 'book_identity_mismatch', {
        expectedVenueId: subscription.venueId,
        expectedSymbol: subscription.market.exchangeSymbol,
        actualVenueId: book.venueId,
        actualSymbol: book.exchangeSymbol,
      });
      return;
    }
    this.#books.set(subscription.key, book);
    this.#booksReceived += 1;
    this.#scheduleEvaluation();
  }

  #scheduleEvaluation(): void {
    if (this.#controller.signal.aborted || this.#evaluationTimer) return;
    const throttleMs = this.#options.evaluationThrottleMs ?? DEFAULT_EVALUATION_THROTTLE_MS;
    const elapsed = this.#clock() - this.#lastEvaluationAt;
    const delay = Math.max(0, throttleMs - elapsed);
    this.#evaluationTimer = setTimeout(() => {
      this.#evaluationTimer = undefined;
      this.#lastEvaluationAt = this.#clock();
      this.#evaluate();
    }, delay);
    this.#evaluationTimer.unref?.();
  }

  #evaluate(): void {
    if (this.#controller.signal.aborted) return;
    const detectedAt = this.#clock();
    const evaluatedPairs = new Set<string>();
    const currenciesByVenue = new Map(
      this.#options.venues.map((host) => [host.venueId, host.currencies]),
    );
    const minNetBps = this.#options.minNetBps ?? ZERO;
    const observationFloor = new Decimal('-1000000000');
    const nearbyWindowMs = this.#options.tradeNearbyWindowMs ?? DEFAULT_TRADE_NEARBY_WINDOW_MS;
    for (const group of this.#selection.groups) {
      for (let leftIndex = 0; leftIndex < group.markets.length; leftIndex += 1) {
        for (let rightIndex = leftIndex + 1; rightIndex < group.markets.length; rightIndex += 1) {
          const left = group.markets[leftIndex]!;
          const right = group.markets[rightIndex]!;
          const orderedMarketKeys = [
            marketKey(left.venueId, left.exchangeSymbol),
            marketKey(right.venueId, right.exchangeSymbol),
          ].sort();
          const pairKey = `${group.identityKey}|${orderedMarketKeys.join('|')}`;
          if (evaluatedPairs.has(pairKey)) continue;
          evaluatedPairs.add(pairKey);
          const directions = [
            {
              buy: left,
              sell: right,
              directionKey: episodeDirectionKey(
                group.identityKey,
                left.venueId,
                left.exchangeSymbol,
                right.venueId,
                right.exchangeSymbol,
              ),
            },
            {
              buy: right,
              sell: left,
              directionKey: episodeDirectionKey(
                group.identityKey,
                right.venueId,
                right.exchangeSymbol,
                left.venueId,
                left.exchangeSymbol,
              ),
            },
          ] as const;
          const buyBookLeft = this.#books.get(marketKey(left.venueId, left.exchangeSymbol));
          const sellBookRight = this.#books.get(marketKey(right.venueId, right.exchangeSymbol));
          if (!buyBookLeft || !sellBookRight) {
            this.#evaluations += 2;
            this.#incrementRejection('book_unavailable');
            for (const direction of directions) {
              this.#episodeTracker.markGap(direction.directionKey, detectedAt);
            }
            continue;
          }
          const results = directions.map((direction) => {
            this.#evaluations += 1;
            return buildRealtimeCandidateEvent({
              group,
              buyMarket: direction.buy,
              sellMarket: direction.sell,
              buyBook: this.#books.get(
                marketKey(direction.buy.venueId, direction.buy.exchangeSymbol),
              )!,
              sellBook: this.#books.get(
                marketKey(direction.sell.venueId, direction.sell.exchangeSymbol),
              )!,
              currenciesByVenue,
              detectedAt,
              maxPairSkewMs: this.#options.maxPairSkewMs ?? DEFAULT_MAX_PAIR_SKEW_MS,
              maxBookAgeMs: this.#options.maxBookAgeMs ?? DEFAULT_MAX_BOOK_AGE_MS,
              minNetBps: observationFloor,
            });
          });
          const buyMarketEvidence: MarketTradeEvidence | null =
            this.#options.tradeStream?.marketEvidence(
              left.venueId,
              left.exchangeSymbol,
              detectedAt,
              nearbyWindowMs,
            ) ?? null;
          const sellMarketEvidence: MarketTradeEvidence | null =
            this.#options.tradeStream?.marketEvidence(
              right.venueId,
              right.exchangeSymbol,
              detectedAt,
              nearbyWindowMs,
            ) ?? null;
          const leftEvidence = buyMarketEvidence;
          const rightEvidence = sellMarketEvidence;
          for (let index = 0; index < directions.length; index += 1) {
            const direction = directions[index]!;
            const result = results[index]!;
            const reverseResult = results[1 - index]!;
            const reverseNetBps = reverseResult.ok ? new Decimal(reverseResult.event.netBps) : null;
            const reverseExecutableSeen = reverseNetBps !== null && reverseNetBps.gte(minNetBps);
            if (!result.ok) {
              this.#incrementRejection(result.reason);
              this.#episodeTracker.markGap(direction.directionKey, detectedAt);
              continue;
            }
            const netBps = new Decimal(result.event.netBps);
            if (netBps.lt(minNetBps)) {
              this.#incrementRejection('below_min_net_bps');
              this.#episodeTracker.observeNonQualifying(
                direction.directionKey,
                detectedAt,
                result.event.netBps,
                reverseExecutableSeen ? 'REVERSE_EXECUTABLE' : 'BELOW_MIN_NET',
              );
              continue;
            }
            const directionBuyEvidence =
              direction.buy.venueId === left.venueId &&
              direction.buy.exchangeSymbol === left.exchangeSymbol
                ? leftEvidence
                : rightEvidence;
            const directionSellEvidence =
              direction.sell.venueId === right.venueId &&
              direction.sell.exchangeSymbol === right.exchangeSymbol
                ? rightEvidence
                : leftEvidence;
            const tradeEvidence = this.#pairTradeEvidence(
              directionBuyEvidence,
              directionSellEvidence,
            );
            const episodeUpdate = this.#episodeTracker.observeQualifying({
              directionKey: direction.directionKey,
              identityKey: group.identityKey,
              base: group.base,
              buyVenueId: direction.buy.venueId,
              buySymbol: direction.buy.exchangeSymbol,
              sellVenueId: direction.sell.venueId,
              sellSymbol: direction.sell.exchangeSymbol,
              event: result.event,
              observedAt: detectedAt,
              reverseNetBps,
              reverseExecutableSeen,
              tradeEvidence,
            });
            const researchPriorityClass = this.#researchPriorityClass(
              tradeEvidence,
              episodeUpdate.episode,
            );
            const fingerprint = executableStateFingerprint(result.event);
            const enrichedEvent: RealtimeCandidateEvent = {
              ...result.event,
              episodeId: episodeUpdate.episode.episodeId,
              economicsFingerprint: fingerprint,
              episodeState: episodeUpdate.episode.state,
              episodeDurationMs: episodeUpdate.episode.durationMs,
              episodeTransient: episodeUpdate.episode.transient,
              episodeObservations: episodeUpdate.episode.observations,
              uniqueEconomicsFingerprintCount:
                episodeUpdate.episode.uniqueEconomicsFingerprintCount,
              accountingPnlUsd: episodeUpdate.accountingPnlUsd,
              reverseNetBps: episodeUpdate.episode.reverseNetBps,
              reverseExecutableSeen: episodeUpdate.episode.reverseExecutableSeen,
              tradeEvidence,
              buySameSecondTradeCount: directionBuyEvidence?.sameSecondTradeCount ?? 0,
              buyNearbyTradeCount: directionBuyEvidence?.nearbyTradeCount ?? 0,
              sellSameSecondTradeCount: directionSellEvidence?.sameSecondTradeCount ?? 0,
              sellNearbyTradeCount: directionSellEvidence?.nearbyTradeCount ?? 0,
              researchPriorityClass,
            };
            const eventKey = `${direction.directionKey}|${episodeUpdate.episode.episodeId}`;
            if (!this.#deduper.shouldEmit(eventKey, detectedAt, fingerprint)) {
              this.#duplicatesSuppressed += 1;
              continue;
            }
            try {
              this.#store.recordEvent(enrichedEvent, eventKey);
              this.#deduper.markEmitted(eventKey, detectedAt, fingerprint);
              this.#eventsWritten += 1;
              this.#log({
                event: 'candidate_event',
                eventId: enrichedEvent.eventId,
                episodeId: enrichedEvent.episodeId,
                base: enrichedEvent.base,
                buyVenueId: enrichedEvent.buyVenueId,
                sellVenueId: enrichedEvent.sellVenueId,
                netBps: enrichedEvent.netBps,
                pairSkewMs: enrichedEvent.pairSkewMs,
                tradeEvidence: enrichedEvent.tradeEvidence,
                researchPriorityClass: enrichedEvent.researchPriorityClass,
                accountingPnlUsd: enrichedEvent.accountingPnlUsd,
              });
            } catch (error) {
              this.#recordStatus('*', 'event_persist_failed', { error: errorMessage(error) });
            }
          }
        }
      }
    }
    this.#scheduleEvaluation();
  }

  #compactTradeStreamReport(): Record<string, unknown> | null {
    const report = this.#options.tradeStream?.report();
    if (!report) return null;
    return {
      subscriptionsStarted: report.subscriptionsStarted,
      activeSubscriptions: report.activeSubscriptions,
      supportedSubscriptions: report.supportedSubscriptions,
      unsupportedSubscriptions: report.unsupportedSubscriptions,
      streamErrors: report.streamErrors,
      firstBatchTimeouts: report.firstBatchTimeouts,
      tradesSeen: report.tradesSeen,
      tradesInserted: report.tradesInserted,
      duplicates: report.duplicates,
      rejected: report.rejected,
      groupsWithAnyTradeEvidence: report.groupsWithAnyTradeEvidence,
      groupsWithBothSidesTradeEvidence: report.groupsWithBothSidesTradeEvidence,
      l2OnlyGroups: report.l2OnlyGroups,
      unknownStreamGroups: report.unknownStreamGroups,
    };
  }

  #pairTradeEvidence(
    left: MarketTradeEvidence | null,
    right: MarketTradeEvidence | null,
  ): TradeEvidenceClass {
    if (!left || !right) return 'UNKNOWN';
    if (left.tradesPersisted > 0 && right.tradesPersisted > 0) return 'BOTH_SIDES';
    if (left.tradesPersisted > 0 || right.tradesPersisted > 0) return 'ONE_SIDE';
    if (left.streamKnown && right.streamKnown) return 'NONE';
    return 'UNKNOWN';
  }

  #researchPriorityClass(evidence: TradeEvidenceClass, episode: SpreadEpisodeRecord): string {
    if (evidence === 'BOTH_SIDES') {
      return episode.transient
        ? 'TRADE_CONFIRMED_SHORT_EPISODE'
        : 'TRADE_CONFIRMED_PERSISTENT_EPISODE';
    }
    if (evidence === 'ONE_SIDE') return 'ONE_SIDE_TRADE_EVIDENCE';
    if (evidence === 'NONE') return 'L2_ONLY_NO_TRADE_EVIDENCE';
    return 'UNKNOWN_TRADE_EVIDENCE';
  }

  #incrementRejection(reason: string): void {
    this.#rejectionReasons[reason] = (this.#rejectionReasons[reason] ?? 0) + 1;
  }

  #scheduleReselect(): void {
    if (this.#controller.signal.aborted) return;
    this.#reselectTimer = setTimeout(async () => {
      if (this.#controller.signal.aborted) return;
      try {
        await this.#refreshSelection();
      } catch (error) {
        this.#recordStatus('*', 'reselect_failed', { error: errorMessage(error) });
      } finally {
        this.#scheduleReselect();
      }
    }, this.#options.reselectIntervalMs ?? DEFAULT_RESELECT_INTERVAL_MS);
  }

  async #stopAll(): Promise<void> {
    const subscriptions = [...this.#active.values()];
    for (const subscription of subscriptions) subscription.controller.abort();
    this.#active.clear();
    await Promise.race([
      Promise.allSettled(subscriptions.map((subscription) => subscription.done)),
      sleep(1_500),
    ]);
    if (this.#options.tradeStream) {
      try {
        await this.#options.tradeStream.close();
      } catch (error) {
        this.#log({ event: 'trade_stream_close_failed', error: errorMessage(error) });
      }
    }
  }

  #recordStatus(venueId: string, status: string, details: Record<string, unknown>): void {
    try {
      this.#store.recordStatus({ venueId, status, details });
    } catch (error) {
      this.#log({ event: 'status_persist_failed', status, error: errorMessage(error) });
    }
  }

  #log(event: Record<string, unknown>): void {
    this.#options.log?.(event);
  }
}

export async function runRealtimeCandidateDiscovery(
  options: RealtimeDiscoveryRunOptions,
): Promise<RealtimeDiscoveryRunSummary> {
  return new RealtimeDiscoveryRunner(options).run();
}

export function ensureRealtimeCandidateDirectories(dbPath: string, jsonlPath?: string): void {
  if (dbPath !== ':memory:') mkdirSync(dirname(resolve(dbPath)), { recursive: true });
  if (jsonlPath && jsonlPath !== ':memory:') {
    mkdirSync(dirname(resolve(jsonlPath)), { recursive: true });
  }
}
