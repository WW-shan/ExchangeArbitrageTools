import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { MarketMetadata, OrderBookSnapshot } from '@arb/core';
import {
  decideCaptureRetry,
  DEFAULT_CAPTURE_MAX_RECONNECT_ATTEMPTS,
  type CaptureTerminalFailure,
} from './capture-retry.js';

export const WS_TICK_BOOKS_SCHEMA = `
  CREATE TABLE IF NOT EXISTS tick_books (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tick_id TEXT NOT NULL,
    venue_id TEXT NOT NULL,
    exchange_symbol TEXT NOT NULL,
    unified_symbol TEXT NOT NULL,
    base TEXT NOT NULL,
    quote TEXT NOT NULL,
    fetched_at INTEGER NOT NULL,
    received_at INTEGER,
    exchange_timestamp INTEGER,
    sequence INTEGER,
    bids_json TEXT,
    asks_json TEXT,
    source TEXT,
    latency_ms INTEGER,
    error TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS tick_books_unified_fetched_idx
    ON tick_books(unified_symbol, fetched_at);
  CREATE INDEX IF NOT EXISTS tick_books_venue_unified_fetched_idx
    ON tick_books(venue_id, unified_symbol, fetched_at);
`;

export interface WsTickMarket {
  venueId: string;
  exchangeSymbol: string;
  unifiedSymbol: string;
  base: string;
  quote: string;
}

export interface WsCaptureAdapter {
  readonly venueId: string;
  loadMarkets(): Promise<MarketMetadata[]>;
  watchOrderBook?(
    symbol: string,
    depth: number,
    onBook: (book: OrderBookSnapshot) => void,
    signal?: AbortSignal,
  ): Promise<void>;
  close?(): Promise<void>;
}

export interface WsTickStoreOptions {
  database: DatabaseSync;
  coalesceMs?: number;
  clock?: () => number;
}

export interface WsTickStoreStats {
  booksWritten: number;
  errorsWritten: number;
  pendingBuffers: number;
  lastBookReceivedAt: number | null;
  lastErrorAt: number | null;
}

interface PendingBook {
  market: WsTickMarket;
  book: OrderBookSnapshot;
  bucketStart: number;
  receivedAt: number;
}

interface TickBookInsert {
  tickId: string;
  venueId: string;
  exchangeSymbol: string;
  unifiedSymbol: string;
  base: string;
  quote: string;
  fetchedAt: number;
  receivedAt: number | null;
  exchangeTimestamp: number | null;
  sequence: number | null;
  bidsJson: string | null;
  asksJson: string | null;
  source: string | null;
  latencyMs: number | null;
  error: string | null;
  createdAt: number;
}

function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.length > 2000 ? `${message.slice(0, 2000)}...` : message;
}

function positiveTimestamp(value: number, label: string): number {
  if (!Number.isFinite(value) || value <= 0)
    throw new Error(`${label} must be a positive timestamp`);
  return Math.trunc(value);
}

function serializeLevels(levels: OrderBookSnapshot['bids']): string {
  return JSON.stringify(
    levels.map((level) => {
      if (!level.price.isFinite() || !level.amount.isFinite()) {
        throw new Error('order book contains a non-finite level');
      }
      return [level.price.toFixed(), level.amount.toFixed()];
    }),
  );
}

function marketKey(market: WsTickMarket): string {
  return `${market.venueId}|${market.exchangeSymbol}`;
}

function insertRows(
  database: DatabaseSync,
  statement: ReturnType<DatabaseSync['prepare']>,
  rows: readonly TickBookInsert[],
): void {
  if (rows.length === 0) return;
  database.exec('BEGIN IMMEDIATE');
  try {
    for (const row of rows) {
      statement.run(
        row.tickId,
        row.venueId,
        row.exchangeSymbol,
        row.unifiedSymbol,
        row.base,
        row.quote,
        row.fetchedAt,
        row.receivedAt,
        row.exchangeTimestamp,
        row.sequence,
        row.bidsJson,
        row.asksJson,
        row.source,
        row.latencyMs,
        row.error,
        row.createdAt,
      );
    }
    database.exec('COMMIT');
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
}

/**
 * Coalesces high-frequency WebSocket snapshots into at most one row per
 * (venue, symbol) bucket. The persisted fetched_at is the real receive time of
 * the selected snapshot, never the later flush time.
 */
export class WsTickStore {
  readonly #database: DatabaseSync;
  readonly #insert: ReturnType<DatabaseSync['prepare']>;
  readonly #coalesceMs: number;
  readonly #clock: () => number;
  readonly #pending = new Map<string, PendingBook>();
  #booksWritten = 0;
  #errorsWritten = 0;
  #lastBookReceivedAt: number | null = null;
  #lastErrorAt: number | null = null;
  #closed = false;

  constructor(options: WsTickStoreOptions) {
    const coalesceMs = options.coalesceMs ?? 250;
    if (!Number.isInteger(coalesceMs) || coalesceMs <= 0) {
      throw new Error('coalesceMs must be a positive integer');
    }
    this.#database = options.database;
    this.#coalesceMs = coalesceMs;
    this.#clock = options.clock ?? Date.now;
    this.#database.exec(WS_TICK_BOOKS_SCHEMA);
    this.#insert = this.#database.prepare(`
      INSERT INTO tick_books(
        tick_id, venue_id, exchange_symbol, unified_symbol, base, quote, fetched_at,
        received_at, exchange_timestamp, sequence, bids_json, asks_json, source,
        latency_ms, error, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
  }

  get coalesceMs(): number {
    return this.#coalesceMs;
  }

  recordBook(market: WsTickMarket, book: OrderBookSnapshot): void {
    if (this.#closed) return;
    if (book.venueId !== market.venueId) {
      this.recordError(
        market,
        new Error(`book venue ${book.venueId} does not match ${market.venueId}`),
      );
      return;
    }
    const fetchedAt = positiveTimestamp(book.fetchedAt, 'book.fetchedAt');
    const receivedAt = positiveTimestamp(book.receivedAt ?? book.fetchedAt, 'book.receivedAt');
    if (fetchedAt > receivedAt) {
      this.recordError(market, new Error('book.fetchedAt is later than book.receivedAt'));
      return;
    }
    const bucketStart = Math.floor(receivedAt / this.#coalesceMs) * this.#coalesceMs;
    const key = marketKey(market);
    const existing = this.#pending.get(key);
    if (existing && existing.bucketStart !== bucketStart) {
      this.#writePending([existing]);
    }
    this.#pending.set(key, { market, book, bucketStart, receivedAt });
    this.#lastBookReceivedAt = receivedAt;
  }

  recordError(market: WsTickMarket, error: unknown, observedAt = this.#clock()): number {
    if (this.#closed) return 0;
    const at = positiveTimestamp(observedAt, 'error observedAt');
    const row: TickBookInsert = {
      tickId: randomUUID(),
      venueId: market.venueId,
      exchangeSymbol: market.exchangeSymbol,
      unifiedSymbol: market.unifiedSymbol,
      base: market.base,
      quote: market.quote,
      fetchedAt: at,
      receivedAt: at,
      exchangeTimestamp: null,
      sequence: null,
      bidsJson: null,
      asksJson: null,
      source: null,
      latencyMs: null,
      error: errorMessage(error),
      createdAt: this.#clock(),
    };
    insertRows(this.#database, this.#insert, [row]);
    this.#errorsWritten += 1;
    this.#lastErrorAt = at;
    return 1;
  }

  flushDue(now = this.#clock()): number {
    if (this.#closed) return 0;
    const due: PendingBook[] = [];
    for (const [key, pending] of this.#pending) {
      if (pending.bucketStart + this.#coalesceMs <= now) {
        due.push(pending);
        this.#pending.delete(key);
      }
    }
    return this.#writePending(due);
  }

  flushAll(): number {
    if (this.#closed) return 0;
    const pending = [...this.#pending.values()];
    this.#pending.clear();
    return this.#writePending(pending);
  }

  stats(): WsTickStoreStats {
    return {
      booksWritten: this.#booksWritten,
      errorsWritten: this.#errorsWritten,
      pendingBuffers: this.#pending.size,
      lastBookReceivedAt: this.#lastBookReceivedAt,
      lastErrorAt: this.#lastErrorAt,
    };
  }

  close(): void {
    if (this.#closed) return;
    this.flushAll();
    this.#closed = true;
  }

  #writePending(pending: readonly PendingBook[]): number {
    if (pending.length === 0) return 0;
    const byBucket = new Map<number, PendingBook[]>();
    for (const item of pending) {
      const group = byBucket.get(item.bucketStart) ?? [];
      group.push(item);
      byBucket.set(item.bucketStart, group);
    }
    const createdAt = this.#clock();
    const rows: TickBookInsert[] = [];
    for (const [, group] of [...byBucket.entries()].sort(([left], [right]) => left - right)) {
      const tickId = randomUUID();
      for (const item of group) {
        const exchangeTimestamp =
          item.book.exchangeTimestamp !== undefined && Number.isFinite(item.book.exchangeTimestamp)
            ? Math.trunc(item.book.exchangeTimestamp)
            : null;
        const latencyMs =
          exchangeTimestamp !== null &&
          exchangeTimestamp > 0 &&
          exchangeTimestamp <= item.receivedAt
            ? item.receivedAt - exchangeTimestamp
            : null;
        rows.push({
          tickId,
          venueId: item.market.venueId,
          exchangeSymbol: item.market.exchangeSymbol,
          unifiedSymbol: item.market.unifiedSymbol,
          base: item.market.base,
          quote: item.market.quote,
          fetchedAt: positiveTimestamp(item.book.fetchedAt, 'book.fetchedAt'),
          receivedAt: item.receivedAt,
          exchangeTimestamp,
          sequence:
            item.book.sequence !== undefined && Number.isFinite(item.book.sequence)
              ? Math.trunc(item.book.sequence)
              : null,
          bidsJson: serializeLevels(item.book.bids),
          asksJson: serializeLevels(item.book.asks),
          source: item.book.source,
          latencyMs,
          error: null,
          createdAt,
        });
      }
    }
    insertRows(this.#database, this.#insert, rows);
    this.#booksWritten += rows.length;
    return rows.length;
  }
}

export interface WsCaptureTarget {
  market: WsTickMarket;
  adapter: WsCaptureAdapter;
}

export interface WsCaptureRunOptions {
  targets: readonly WsCaptureTarget[];
  store: WsTickStore;
  depth: number;
  durationMs: number;
  signal?: AbortSignal;
  clock?: () => number;
  reconnectMinMs?: number;
  reconnectMaxMs?: number;
  /** Consecutive retryable failures before stopping a subscription. Zero disables the ceiling. */
  maxReconnectAttempts?: number;
  log?: (event: Record<string, unknown>) => void;
}

export interface WsCaptureRunSummary {
  targets: number;
  attempts: number;
  booksWritten: number;
  errorsWritten: number;
  elapsedMs: number;
  terminalFailures: CaptureTerminalFailure[];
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

export function buildWsCaptureTargets(input: {
  venueId: string;
  markets: readonly MarketMetadata[];
  bases: readonly string[];
  quote: string;
  adapter: WsCaptureAdapter;
}): { targets: WsCaptureTarget[]; missing: WsTickMarket[] } {
  const quote = input.quote.trim().toUpperCase();
  const targets: WsCaptureTarget[] = [];
  const missing: WsTickMarket[] = [];
  for (const rawBase of input.bases) {
    const base = rawBase.trim().toUpperCase();
    const candidates = input.markets.filter(
      (market) =>
        market.active &&
        market.base.trim().toUpperCase() === base &&
        market.quote.trim().toUpperCase() === quote,
    );
    const market =
      candidates.find(
        (candidate) => candidate.unifiedSymbol.toUpperCase() === `${base}/${quote}`,
      ) ?? candidates[0];
    if (!market) {
      missing.push({
        venueId: input.venueId,
        exchangeSymbol: `${base}/${quote}`,
        unifiedSymbol: `${base}/${quote}`,
        base,
        quote,
      });
      continue;
    }
    targets.push({
      adapter: input.adapter,
      market: {
        venueId: input.venueId,
        exchangeSymbol: market.exchangeSymbol,
        unifiedSymbol: market.unifiedSymbol,
        base: market.base,
        quote: market.quote,
      },
    });
  }
  return { targets, missing };
}

/**
 * Starts one websocket watcher per target. No REST order-book polling is used:
 * market metadata is expected to have been loaded exactly once by the caller.
 */
export async function runWsCapture(options: WsCaptureRunOptions): Promise<WsCaptureRunSummary> {
  if (!Number.isInteger(options.depth) || options.depth <= 0) {
    throw new Error('depth must be a positive integer');
  }
  const maxReconnectAttempts =
    options.maxReconnectAttempts ?? DEFAULT_CAPTURE_MAX_RECONNECT_ATTEMPTS;
  if (!Number.isInteger(maxReconnectAttempts) || maxReconnectAttempts < 0) {
    throw new Error('maxReconnectAttempts must be a non-negative integer');
  }
  const clock = options.clock ?? Date.now;
  const reconnectMinMs = Math.max(10, options.reconnectMinMs ?? 1000);
  const reconnectMaxMs = Math.max(reconnectMinMs, options.reconnectMaxMs ?? 30_000);
  const startedAt = clock();
  const controller = new AbortController();
  const onExternalAbort = (): void => controller.abort();
  if (options.signal?.aborted) controller.abort();
  else options.signal?.addEventListener('abort', onExternalAbort, { once: true });

  let attempts = 0;
  const terminalFailures: CaptureTerminalFailure[] = [];
  const watchers = options.targets.map(async (target) => {
    let backoff = reconnectMinMs;
    let targetAttempts = 0;
    let consecutiveFailures = 0;
    while (!controller.signal.aborted) {
      targetAttempts += 1;
      attempts += 1;
      let failure: unknown;
      try {
        if (!target.adapter.watchOrderBook) throw new Error('watchOrderBook unsupported');
        await target.adapter.watchOrderBook(
          target.market.exchangeSymbol,
          options.depth,
          (book) => {
            consecutiveFailures = 0;
            backoff = reconnectMinMs;
            options.store.recordBook(target.market, book);
          },
          controller.signal,
        );
        if (controller.signal.aborted) return;
        failure = new Error('websocket watch ended without an abort');
      } catch (error) {
        if (controller.signal.aborted) return;
        failure = error;
      }
      consecutiveFailures += 1;
      const decision = decideCaptureRetry({
        error: failure,
        consecutiveFailures,
        maxReconnectAttempts,
      });
      const message = errorMessage(failure);
      if (decision.terminal) {
        const terminalError = new Error(`${decision.reason}: ${message}`);
        options.store.recordError(target.market, terminalError);
        terminalFailures.push({
          venueId: target.market.venueId,
          exchangeSymbol: target.market.exchangeSymbol,
          unifiedSymbol: target.market.unifiedSymbol,
          reason: decision.reason,
          attempts: targetAttempts,
          error: message,
        });
        options.log?.({
          event: 'capture_circuit_open',
          reason: decision.reason,
          venueId: target.market.venueId,
          exchangeSymbol: target.market.exchangeSymbol,
          unifiedSymbol: target.market.unifiedSymbol,
          attempts: targetAttempts,
          consecutiveFailures,
          error: message,
        });
        return;
      }
      options.store.recordError(target.market, failure);
      await sleep(backoff, controller.signal);
      backoff = Math.min(reconnectMaxMs, Math.max(reconnectMinMs, backoff * 2));
    }
  });
  const watchersSettled = Promise.allSettled(watchers);

  const flushEveryMs = Math.max(10, Math.min(100, Math.floor(options.store.coalesceMs / 2)));
  const flushTimer = setInterval(() => {
    try {
      options.store.flushDue(clock());
    } catch (error) {
      options.log?.({ event: 'flush_error', error: errorMessage(error) });
    }
  }, flushEveryMs);

  let stopTimer: NodeJS.Timeout | undefined;
  try {
    await new Promise<void>((resolveStop) => {
      if (controller.signal.aborted) {
        resolveStop();
        return;
      }
      const onAbort = (): void => {
        controller.signal.removeEventListener('abort', onAbort);
        resolveStop();
      };
      controller.signal.addEventListener('abort', onAbort, { once: true });
      void watchersSettled.then(() => {
        controller.signal.removeEventListener('abort', onAbort);
        resolveStop();
      });
      if (options.durationMs > 0) {
        stopTimer = setTimeout(() => {
          controller.abort();
          resolveStop();
        }, options.durationMs);
      }
    });
  } finally {
    controller.abort();
    if (stopTimer) clearTimeout(stopTimer);
    clearInterval(flushTimer);
    options.signal?.removeEventListener('abort', onExternalAbort);
    options.store.flushAll();
    await Promise.race([
      watchersSettled,
      new Promise<void>((resolveWait) => {
        const timer = setTimeout(resolveWait, 1_000);
        timer.unref?.();
      }),
    ]);
  }

  const stats = options.store.stats();
  return {
    targets: options.targets.length,
    attempts,
    booksWritten: stats.booksWritten,
    errorsWritten: stats.errorsWritten,
    elapsedMs: Math.max(0, clock() - startedAt),
    terminalFailures,
  };
}

export function resolveWsTickDbPath(raw: string): string {
  return raw === ':memory:' ? raw : resolve(raw);
}

export function ensureWsTickDbDirectory(path: string): void {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
}
