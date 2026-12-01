import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Decimal, normalizeAddress, normalizeChain } from '@arb/core';
import { PUBLIC_TRADE_CAPTURE_SCHEMA } from './public-trade-capture.js';
import type { BookLevelTuple, RealtimeCandidateEvent } from './realtime-candidate-discovery.js';
import { WS_TICK_BOOKS_SCHEMA } from './ws-tick-capture.js';

export const REPLAY_EXPORT_DATA_MODE = 'OBSERVED_EVENT_SUBSET' as const;

export interface ReplayMarketExportOptions {
  sourceDbPath: string;
  outDir: string;
  base: string;
  quote?: string;
  venues?: readonly string[];
  exchangeSymbols?: Readonly<Record<string, string>>;
  sessionId?: string;
  maxPairSkewMs?: number;
  force?: boolean;
}

export interface ReplaySourceEventRow {
  id: number;
  event_id: string;
  event_key: string;
  session_id: string;
  detected_at: number;
  base: string;
  identity_key: string;
  buy_venue_id: string;
  buy_symbol: string;
  sell_venue_id: string;
  sell_symbol: string;
  buy_received_at: number;
  sell_received_at: number;
  buy_book_age_ms: number;
  sell_book_age_ms: number;
  pair_skew_ms: number;
  data_source: string;
  payload_json: string;
}

export interface ReplayAcceptedEvent {
  eventId: string;
  eventKey: string;
  episodeId: string | null;
  sessionId: string;
  detectedAt: number;
  base: string;
  identityKey: string;
  chain: string;
  address: string;
  buyVenueId: string;
  buySymbol: string;
  sellVenueId: string;
  sellSymbol: string;
  buyReceivedAt: number;
  sellReceivedAt: number;
  pairSkewMs: number;
  buyBids: BookLevelTuple[];
  buyAsks: BookLevelTuple[];
  sellBids: BookLevelTuple[];
  sellAsks: BookLevelTuple[];
}

export interface ReplayExcludedEvent {
  eventId: string;
  eventKey: string;
  reason: string;
}

export interface ReplayExportManifest {
  schemaVersion: 1;
  generatedAt: string;
  dataMode: typeof REPLAY_EXPORT_DATA_MODE;
  continuousRecording: false;
  source: {
    database: string;
    bytes: number;
    sha256: string;
    sessionId: string;
    base: string;
    quote: string;
    venues: Array<{ venueId: string; exchangeSymbol: string }>;
  };
  identity: {
    kind: 'same-asset';
    identityKey: string;
    chain: string;
    address: string;
  };
  counts: {
    sourceEventRows: number;
    acceptedEvents: number;
    excludedEvents: number;
    distinctEventKeys: number;
    distinctEpisodes: number;
    ticksWritten: number;
    publicTradesRead: number;
    publicTradesWritten: number;
    publicTradeStreamEventsWritten: number;
  };
  coverage: {
    firstDetectedAt: number | null;
    firstDetectedAtIso: string | null;
    lastDetectedAt: number | null;
    lastDetectedAtIso: string | null;
    firstReceivedAt: number | null;
    firstReceivedAtIso: string | null;
    lastReceivedAt: number | null;
    lastReceivedAtIso: string | null;
  };
  excluded: ReplayExcludedEvent[];
  warnings: string[];
}

export interface ReplayMarketExportResult {
  ticksDbPath: string;
  tradesDbPath: string;
  manifestPath: string;
  manifest: ReplayExportManifest;
}

interface PublicTradeRow {
  id: number;
  trade_key: string;
  venue_id: string;
  exchange_symbol: string;
  unified_symbol: string;
  base: string;
  quote: string;
  venue_trade_id: string;
  exchange_timestamp: number | null;
  exchange_datetime: string | null;
  local_received_at: number;
  latency_ms: number | null;
  price: string;
  amount: string;
  cost: string | null;
  aggressor_side: string | null;
  taker_or_maker: string | null;
  trade_type: string | null;
  raw_json: string;
  created_at: number;
}

interface PublicTradeStreamEventRow {
  id: number;
  session_id: string;
  venue_id: string;
  exchange_symbol: string | null;
  unified_symbol: string | null;
  event: string;
  observed_at: number;
  message: string | null;
  details_json: string | null;
}

function requiredString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`${label} is required`);
  return value.trim();
}

function requiredPositiveInteger(value: unknown, label: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0)
    throw new Error(`${label} must be a positive integer`);
  return parsed;
}

function parseVenueList(raw: readonly string[] | undefined): string[] {
  const values = (raw ?? ['gateio', 'bitget']).map((value) => value.trim().toLowerCase());
  if (values.length !== 2) throw new Error('exactly two venues are required');
  if (values[0] === values[1]) throw new Error('venues must be distinct');
  for (const value of values) if (value === '') throw new Error('venue must not be empty');
  return values;
}

function buildExpectedSymbols(
  base: string,
  quote: string,
  venues: readonly string[],
  overrides: Readonly<Record<string, string>> | undefined,
): Map<string, string> {
  const fallback = `${base}/${quote}`;
  const result = new Map<string, string>();
  for (const venueId of venues) {
    const raw = overrides?.[venueId] ?? fallback;
    const symbol = raw.trim().toUpperCase();
    if (symbol === '') throw new Error(`empty exchange symbol for ${venueId}`);
    result.set(venueId, symbol);
  }
  return result;
}

function parseBook(value: unknown, label: string): BookLevelTuple[] {
  if (!Array.isArray(value) || value.length === 0) throw new Error(`${label} is empty`);
  const levels: BookLevelTuple[] = [];
  for (const entry of value) {
    if (!Array.isArray(entry) || entry.length !== 2)
      throw new Error(`${label} has an invalid level`);
    const price = requiredString(entry[0], `${label} price`);
    const amount = requiredString(entry[1], `${label} amount`);
    const parsedPrice = new Decimal(price);
    const parsedAmount = new Decimal(amount);
    if (
      !parsedPrice.isFinite() ||
      parsedPrice.lte(0) ||
      !parsedAmount.isFinite() ||
      parsedAmount.lte(0)
    ) {
      throw new Error(`${label} has a non-positive level`);
    }
    levels.push([price, amount]);
  }
  return levels;
}

function assertBookOrdering(
  levels: readonly BookLevelTuple[],
  side: 'bids' | 'asks',
  label: string,
): void {
  for (let index = 1; index < levels.length; index += 1) {
    const previous = new Decimal(levels[index - 1]![0]);
    const current = new Decimal(levels[index]![0]);
    const valid = side === 'bids' ? previous.gte(current) : previous.lte(current);
    if (!valid) throw new Error(`${label} is not sorted`);
  }
}

function expectedIdentityFromEvent(
  payload: RealtimeCandidateEvent,
  row: ReplaySourceEventRow,
): { chain: string; address: string; identityKey: string } {
  if (payload.identityMatch.kind !== 'same-asset') throw new Error('identity is not same-asset');
  const chain = normalizeChain(requiredString(payload.identityMatch.chain, 'identity chain'));
  const address = normalizeAddress(
    requiredString(payload.identityMatch.address, 'identity address'),
    chain,
  );
  const identityKey = `${chain}:${address}`;
  if (row.identity_key.trim().toLowerCase() !== identityKey.toLowerCase()) {
    throw new Error('row identity_key does not match identityMatch');
  }
  return { chain, address, identityKey };
}

function payloadMatchesRow(payload: RealtimeCandidateEvent, row: ReplaySourceEventRow): void {
  const comparisons: Array<[string, unknown, unknown]> = [
    ['eventId', payload.eventId, row.event_id],
    ['detectedAt', payload.detectedAt, row.detected_at],
    ['base', payload.base, row.base],
    ['identityKey', payload.identityKey, row.identity_key],
    ['buyVenueId', payload.buyVenueId, row.buy_venue_id],
    ['buySymbol', payload.buySymbol, row.buy_symbol],
    ['sellVenueId', payload.sellVenueId, row.sell_venue_id],
    ['sellSymbol', payload.sellSymbol, row.sell_symbol],
    ['buyReceivedAt', payload.buyReceivedAt, row.buy_received_at],
    ['sellReceivedAt', payload.sellReceivedAt, row.sell_received_at],
  ];
  for (const [label, payloadValue, rowValue] of comparisons) {
    const left =
      typeof payloadValue === 'string' ? payloadValue.trim().toUpperCase() : String(payloadValue);
    const right = typeof rowValue === 'string' ? rowValue.trim().toUpperCase() : String(rowValue);
    if (left !== right) throw new Error(`payload ${label} does not match row`);
  }
}

export function parseReplayEventRow(
  row: ReplaySourceEventRow,
  options: Pick<
    ReplayMarketExportOptions,
    'base' | 'quote' | 'venues' | 'exchangeSymbols' | 'maxPairSkewMs'
  >,
  expectedIdentity?: { chain: string; address: string; identityKey: string },
): ReplayAcceptedEvent {
  const base = options.base.trim().toUpperCase();
  const quote = (options.quote ?? 'USDT').trim().toUpperCase();
  const venues = parseVenueList(options.venues);
  const symbols = buildExpectedSymbols(base, quote, venues, options.exchangeSymbols);
  let payload: RealtimeCandidateEvent;
  try {
    payload = JSON.parse(row.payload_json) as RealtimeCandidateEvent;
  } catch {
    throw new Error('payload_json is invalid JSON');
  }
  if (payload === null || typeof payload !== 'object')
    throw new Error('payload_json is not an object');
  payloadMatchesRow(payload, row);
  if (String(row.base).trim().toUpperCase() !== base) throw new Error('base does not match');
  if (payload.dataSource !== 'websocket_l2') throw new Error('dataSource is not websocket_l2');
  if (String(row.data_source).trim().toLowerCase() !== 'websocket_l2') {
    throw new Error('row data_source is not websocket_l2');
  }
  const buyVenueId = String(row.buy_venue_id).trim().toLowerCase();
  const sellVenueId = String(row.sell_venue_id).trim().toLowerCase();
  if (buyVenueId === sellVenueId) throw new Error('buy and sell venues are identical');
  if (!venues.includes(buyVenueId) || !venues.includes(sellVenueId)) {
    throw new Error('event venue is outside requested venues');
  }
  if (String(row.buy_symbol).trim().toUpperCase() !== symbols.get(buyVenueId)) {
    throw new Error('buy exchange symbol does not match requested symbol');
  }
  if (String(row.sell_symbol).trim().toUpperCase() !== symbols.get(sellVenueId)) {
    throw new Error('sell exchange symbol does not match requested symbol');
  }
  const buyReceivedAt = requiredPositiveInteger(row.buy_received_at, 'buy_received_at');
  const sellReceivedAt = requiredPositiveInteger(row.sell_received_at, 'sell_received_at');
  const pairSkewMs = Math.abs(buyReceivedAt - sellReceivedAt);
  if (pairSkewMs > (options.maxPairSkewMs ?? 5_000)) throw new Error('pair skew exceeds maximum');
  if (row.pair_skew_ms !== pairSkewMs)
    throw new Error('pair_skew_ms is inconsistent with receive times');
  const identity = expectedIdentityFromEvent(payload, row);
  if (expectedIdentity !== undefined && identity.identityKey !== expectedIdentity.identityKey) {
    throw new Error('identity differs from first accepted event');
  }
  const buyBids = parseBook(payload.buyBids, 'buyBids');
  const buyAsks = parseBook(payload.buyAsks, 'buyAsks');
  const sellBids = parseBook(payload.sellBids, 'sellBids');
  const sellAsks = parseBook(payload.sellAsks, 'sellAsks');
  assertBookOrdering(buyBids, 'bids', 'buyBids');
  assertBookOrdering(buyAsks, 'asks', 'buyAsks');
  assertBookOrdering(sellBids, 'bids', 'sellBids');
  assertBookOrdering(sellAsks, 'asks', 'sellAsks');
  return {
    eventId: requiredString(row.event_id, 'event_id'),
    eventKey: requiredString(row.event_key, 'event_key'),
    episodeId:
      typeof payload.episodeId === 'string' && payload.episodeId.trim() !== ''
        ? payload.episodeId.trim()
        : null,
    sessionId: requiredString(row.session_id, 'session_id'),
    detectedAt: requiredPositiveInteger(row.detected_at, 'detected_at'),
    base,
    identityKey: identity.identityKey,
    chain: identity.chain,
    address: identity.address,
    buyVenueId,
    buySymbol: String(row.buy_symbol).trim().toUpperCase(),
    sellVenueId,
    sellSymbol: String(row.sell_symbol).trim().toUpperCase(),
    buyReceivedAt,
    sellReceivedAt,
    pairSkewMs,
    buyBids,
    buyAsks,
    sellBids,
    sellAsks,
  };
}

function readSourceEvents(options: ReplayMarketExportOptions): ReplaySourceEventRow[] {
  const db = new DatabaseSync(resolve(options.sourceDbPath), { readOnly: true });
  try {
    const clauses = ['UPPER(base) = ?'];
    const params: Array<string | number> = [options.base.trim().toUpperCase()];
    if (options.sessionId !== undefined) {
      clauses.push('session_id = ?');
      params.push(options.sessionId);
    }
    const rows = db
      .prepare(
        `SELECT id, event_id, event_key, session_id, detected_at, base, identity_key,
                buy_venue_id, buy_symbol, sell_venue_id, sell_symbol, buy_received_at,
                sell_received_at, buy_book_age_ms, sell_book_age_ms, pair_skew_ms,
                data_source, payload_json
         FROM realtime_candidate_events
         WHERE ${clauses.join(' AND ')}
         ORDER BY detected_at ASC, id ASC`,
      )
      .all(...params) as unknown as ReplaySourceEventRow[];
    return rows;
  } finally {
    db.close();
  }
}

function sha256File(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function isoOrNull(value: number | null): string | null {
  return value === null ? null : new Date(value).toISOString();
}

function writeMetadata(database: DatabaseSync, entries: Readonly<Record<string, unknown>>): void {
  database.exec(`CREATE TABLE IF NOT EXISTS replay_export_metadata (
    key TEXT PRIMARY KEY,
    value_json TEXT NOT NULL
  )`);
  const statement = database.prepare(
    'INSERT OR REPLACE INTO replay_export_metadata(key, value_json) VALUES (?, ?)',
  );
  for (const [key, value] of Object.entries(entries)) statement.run(key, JSON.stringify(value));
}

function deleteIfExists(path: string): void {
  if (existsSync(path)) rmSync(path, { force: true });
}

export function exportReplayMarket(options: ReplayMarketExportOptions): ReplayMarketExportResult {
  const sourceDbPath = resolve(options.sourceDbPath);
  if (!existsSync(sourceDbPath)) throw new Error(`source database not found: ${sourceDbPath}`);
  const outDir = resolve(options.outDir);
  const base = options.base.trim().toUpperCase();
  if (base === '') throw new Error('base must not be empty');
  const quote = (options.quote ?? 'USDT').trim().toUpperCase();
  const venues = parseVenueList(options.venues);
  const symbols = buildExpectedSymbols(base, quote, venues, options.exchangeSymbols);
  const sourceRows = readSourceEvents(options);
  if (sourceRows.length === 0)
    throw new Error('no realtime_candidate_events rows matched the request');

  const accepted: ReplayAcceptedEvent[] = [];
  const excluded: ReplayExcludedEvent[] = [];
  let identity: { chain: string; address: string; identityKey: string } | undefined;
  for (const row of sourceRows) {
    try {
      const event = parseReplayEventRow(
        row,
        {
          base,
          quote,
          venues,
          ...(options.exchangeSymbols === undefined
            ? {}
            : { exchangeSymbols: options.exchangeSymbols }),
          ...(options.maxPairSkewMs === undefined ? {} : { maxPairSkewMs: options.maxPairSkewMs }),
        },
        identity,
      );
      identity ??= { chain: event.chain, address: event.address, identityKey: event.identityKey };
      accepted.push(event);
    } catch (error) {
      excluded.push({
        eventId: String(row.event_id ?? ''),
        eventKey: String(row.event_key ?? ''),
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }
  if (accepted.length === 0) throw new Error('no events passed replay validation');
  if (identity === undefined) throw new Error('identity was not resolved');

  const sessionIds = [...new Set(accepted.map((event) => event.sessionId))];
  if (sessionIds.length !== 1) throw new Error('accepted events must share exactly one session');
  const sessionId = sessionIds[0]!;
  const sourceDb = new DatabaseSync(sourceDbPath, { readOnly: true });
  let publicTradeRows: PublicTradeRow[];
  let streamEventRows: PublicTradeStreamEventRow[];
  let sessionStartAt: number;
  let sessionEndAt: number;
  try {
    const sessionBounds = sourceDb
      .prepare(
        `SELECT MIN(observed_at) AS first_at, MAX(observed_at) AS last_at
         FROM public_trade_stream_events WHERE session_id = ?`,
      )
      .get(sessionId) as unknown as { first_at: number | null; last_at: number | null };
    sessionStartAt =
      sessionBounds.first_at ??
      Math.min(...accepted.map((event) => Math.min(event.buyReceivedAt, event.sellReceivedAt)));
    sessionEndAt =
      sessionBounds.last_at ??
      Math.max(...accepted.map((event) => Math.max(event.buyReceivedAt, event.sellReceivedAt)));
    const symbolList = [...new Set(symbols.values())];
    const venueList = venues;
    const venuePlaceholders = venueList.map(() => '?').join(', ');
    const symbolPlaceholders = symbolList.map(() => '?').join(', ');
    publicTradeRows = sourceDb
      .prepare(
        `SELECT id, trade_key, venue_id, exchange_symbol, unified_symbol, base, quote,
                venue_trade_id, exchange_timestamp, exchange_datetime, local_received_at,
                latency_ms, price, amount, cost, aggressor_side, taker_or_maker, trade_type,
                raw_json, created_at
         FROM public_trades
         WHERE venue_id IN (${venuePlaceholders})
           AND UPPER(unified_symbol) IN (${symbolPlaceholders})
           AND local_received_at BETWEEN ? AND ?
         ORDER BY local_received_at ASC, id ASC`,
      )
      .all(
        ...venueList,
        ...symbolList,
        sessionStartAt,
        sessionEndAt,
      ) as unknown as PublicTradeRow[];
    streamEventRows = sourceDb
      .prepare(
        `SELECT id, session_id, venue_id, exchange_symbol, unified_symbol, event, observed_at,
                message, details_json
         FROM public_trade_stream_events
         WHERE session_id = ?
           AND venue_id IN (${venuePlaceholders})
           AND UPPER(COALESCE(unified_symbol, exchange_symbol, '')) IN (${symbolPlaceholders})
         ORDER BY observed_at ASC, id ASC`,
      )
      .all(sessionId, ...venueList, ...symbolList) as unknown as PublicTradeStreamEventRow[];
  } finally {
    sourceDb.close();
  }

  mkdirSync(outDir, { recursive: true });
  const ticksDbPath = join(outDir, 'tick_books.sqlite');
  const tradesDbPath = join(outDir, 'public_trades.sqlite');
  if (!options.force && (existsSync(ticksDbPath) || existsSync(tradesDbPath))) {
    throw new Error('replay output already exists; pass force=true to replace it');
  }
  if (options.force) {
    deleteIfExists(ticksDbPath);
    deleteIfExists(`${ticksDbPath}-wal`);
    deleteIfExists(`${ticksDbPath}-shm`);
    deleteIfExists(tradesDbPath);
    deleteIfExists(`${tradesDbPath}-wal`);
    deleteIfExists(`${tradesDbPath}-shm`);
  }

  const generatedAt = new Date().toISOString();
  const firstDetectedAt = Math.min(...accepted.map((event) => event.detectedAt));
  const lastDetectedAt = Math.max(...accepted.map((event) => event.detectedAt));
  const firstReceivedAt = Math.min(
    ...accepted.flatMap((event) => [event.buyReceivedAt, event.sellReceivedAt]),
  );
  const lastReceivedAt = Math.max(
    ...accepted.flatMap((event) => [event.buyReceivedAt, event.sellReceivedAt]),
  );

  const tickDatabase = new DatabaseSync(ticksDbPath);
  try {
    tickDatabase.exec('PRAGMA journal_mode = WAL;');
    tickDatabase.exec('PRAGMA synchronous = NORMAL;');
    tickDatabase.exec(WS_TICK_BOOKS_SCHEMA);
    tickDatabase.exec(`CREATE TABLE IF NOT EXISTS replay_tick_provenance (
      tick_id TEXT PRIMARY KEY,
      source_event_id TEXT NOT NULL,
      source_event_key TEXT NOT NULL,
      source_episode_id TEXT,
      source_session_id TEXT NOT NULL,
      source_table TEXT NOT NULL,
      source_data_source TEXT NOT NULL,
      leg TEXT NOT NULL,
      venue_id TEXT NOT NULL,
      exchange_symbol TEXT NOT NULL,
      unified_symbol TEXT NOT NULL,
      detected_at INTEGER NOT NULL,
      buy_received_at INTEGER NOT NULL,
      sell_received_at INTEGER NOT NULL,
      pair_skew_ms INTEGER NOT NULL,
      identity_key TEXT NOT NULL,
      identity_match_json TEXT NOT NULL
    )`);
    const insertTick = tickDatabase.prepare(
      `INSERT INTO tick_books(
        tick_id, venue_id, exchange_symbol, unified_symbol, base, quote, fetched_at,
        received_at, exchange_timestamp, sequence, bids_json, asks_json, source,
        latency_ms, error, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const insertProvenance = tickDatabase.prepare(
      `INSERT INTO replay_tick_provenance(
        tick_id, source_event_id, source_event_key, source_episode_id, source_session_id, source_table,
        source_data_source, leg, venue_id, exchange_symbol, unified_symbol,
        detected_at, buy_received_at, sell_received_at, pair_skew_ms, identity_key,
        identity_match_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const unifiedSymbol = `${base}/${quote}`;
    tickDatabase.exec('BEGIN IMMEDIATE');
    try {
      for (const event of accepted) {
        const legs = [
          {
            leg: 'buy',
            venueId: event.buyVenueId,
            exchangeSymbol: event.buySymbol,
            receivedAt: event.buyReceivedAt,
            bids: event.buyBids,
            asks: event.buyAsks,
          },
          {
            leg: 'sell',
            venueId: event.sellVenueId,
            exchangeSymbol: event.sellSymbol,
            receivedAt: event.sellReceivedAt,
            bids: event.sellBids,
            asks: event.sellAsks,
          },
        ] as const;
        for (const leg of legs) {
          const tickId = `replay:${event.eventId}:${leg.leg}`;
          insertTick.run(
            tickId,
            leg.venueId,
            leg.exchangeSymbol,
            unifiedSymbol,
            base,
            quote,
            leg.receivedAt,
            leg.receivedAt,
            null,
            null,
            JSON.stringify(leg.bids),
            JSON.stringify(leg.asks),
            'websocket',
            null,
            null,
            Date.now(),
          );
          insertProvenance.run(
            tickId,
            event.eventId,
            event.eventKey,
            event.episodeId,
            event.sessionId,
            'realtime_candidate_events',
            'websocket_l2',
            leg.leg,
            leg.venueId,
            leg.exchangeSymbol,
            unifiedSymbol,
            event.detectedAt,
            event.buyReceivedAt,
            event.sellReceivedAt,
            event.pairSkewMs,
            event.identityKey,
            JSON.stringify({ kind: 'same-asset', chain: event.chain, address: event.address }),
          );
        }
      }
      tickDatabase.exec('COMMIT');
    } catch (error) {
      tickDatabase.exec('ROLLBACK');
      throw error;
    }
    writeMetadata(tickDatabase, {
      dataMode: REPLAY_EXPORT_DATA_MODE,
      continuousRecording: false,
      sourceDb: sourceDbPath,
      sourceDbSha256: sha256File(sourceDbPath),
      sourceSessionId: sessionId,
      base,
      quote,
      eventCount: accepted.length,
      tickCount: accepted.length * 2,
      publicTradeCount: publicTradeRows.length,
      generatedAt,
    });
  } finally {
    tickDatabase.close();
  }

  const tradeDatabase = new DatabaseSync(tradesDbPath);
  try {
    tradeDatabase.exec('PRAGMA journal_mode = WAL;');
    tradeDatabase.exec('PRAGMA synchronous = NORMAL;');
    tradeDatabase.exec(PUBLIC_TRADE_CAPTURE_SCHEMA);
    const insertTrade = tradeDatabase.prepare(
      `INSERT INTO public_trades(
        id, trade_key, venue_id, exchange_symbol, unified_symbol, base, quote, venue_trade_id,
        exchange_timestamp, exchange_datetime, local_received_at, latency_ms, price, amount,
        cost, aggressor_side, taker_or_maker, trade_type, raw_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    tradeDatabase.exec('BEGIN IMMEDIATE');
    try {
      for (const trade of publicTradeRows) {
        insertTrade.run(
          trade.id,
          trade.trade_key,
          trade.venue_id,
          trade.exchange_symbol,
          trade.unified_symbol,
          trade.base,
          trade.quote,
          trade.venue_trade_id,
          trade.exchange_timestamp,
          trade.exchange_datetime,
          trade.local_received_at,
          trade.latency_ms,
          trade.price,
          trade.amount,
          trade.cost,
          trade.aggressor_side,
          trade.taker_or_maker,
          trade.trade_type,
          trade.raw_json,
          trade.created_at,
        );
      }
      tradeDatabase.exec('COMMIT');
    } catch (error) {
      tradeDatabase.exec('ROLLBACK');
      throw error;
    }
    const insertStreamEvent = tradeDatabase.prepare(
      `INSERT INTO public_trade_stream_events(
        id, session_id, venue_id, exchange_symbol, unified_symbol, event, observed_at,
        message, details_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    tradeDatabase.exec('BEGIN IMMEDIATE');
    try {
      for (const event of streamEventRows) {
        insertStreamEvent.run(
          event.id,
          event.session_id,
          event.venue_id,
          event.exchange_symbol,
          event.unified_symbol,
          event.event,
          event.observed_at,
          event.message,
          event.details_json,
        );
      }
      tradeDatabase.exec('COMMIT');
    } catch (error) {
      tradeDatabase.exec('ROLLBACK');
      throw error;
    }
    writeMetadata(tradeDatabase, {
      dataMode: REPLAY_EXPORT_DATA_MODE,
      continuousRecording: false,
      sourceDb: sourceDbPath,
      sourceSessionId: sessionId,
      publicTradeCount: publicTradeRows.length,
      publicTradeStreamEventCount: streamEventRows.length,
      generatedAt,
    });
  } finally {
    tradeDatabase.close();
  }

  const manifest: ReplayExportManifest = {
    schemaVersion: 1,
    generatedAt,
    dataMode: REPLAY_EXPORT_DATA_MODE,
    continuousRecording: false,
    source: {
      database: sourceDbPath,
      bytes: statSync(sourceDbPath).size,
      sha256: sha256File(sourceDbPath),
      sessionId,
      base,
      quote,
      venues: venues.map((venueId) => ({ venueId, exchangeSymbol: symbols.get(venueId)! })),
    },
    identity: {
      kind: 'same-asset',
      identityKey: identity.identityKey,
      chain: identity.chain,
      address: identity.address,
    },
    counts: {
      sourceEventRows: sourceRows.length,
      acceptedEvents: accepted.length,
      excludedEvents: excluded.length,
      distinctEventKeys: new Set(accepted.map((event) => event.eventKey)).size,
      distinctEpisodes: new Set(
        accepted.map((event) => event.episodeId).filter((value): value is string => value !== null),
      ).size,
      ticksWritten: accepted.length * 2,
      publicTradesRead: publicTradeRows.length,
      publicTradesWritten: publicTradeRows.length,
      publicTradeStreamEventsWritten: streamEventRows.length,
    },
    coverage: {
      firstDetectedAt,
      firstDetectedAtIso: isoOrNull(firstDetectedAt),
      lastDetectedAt,
      lastDetectedAtIso: isoOrNull(lastDetectedAt),
      firstReceivedAt,
      firstReceivedAtIso: isoOrNull(firstReceivedAt),
      lastReceivedAt,
      lastReceivedAtIso: isoOrNull(lastReceivedAt),
    },
    excluded,
    warnings: [
      'This export is an observed event subset, not continuous full-market recording.',
      'Books exist only at detected candidate event timestamps; no interpolation or backfill is performed.',
      'Public trades are copied only from the same capture session and are never synthesized.',
    ],
  };
  const manifestPath = join(outDir, 'manifest.json');
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  return { ticksDbPath, tradesDbPath, manifestPath, manifest };
}
