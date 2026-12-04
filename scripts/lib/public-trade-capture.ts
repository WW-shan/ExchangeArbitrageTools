import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Decimal } from '@arb/core';
import {
  decideCaptureRetry,
  DEFAULT_CAPTURE_MAX_RECONNECT_ATTEMPTS,
  type CaptureTerminalFailure,
} from './capture-retry.js';

export const PUBLIC_TRADE_CAPTURE_SCHEMA = `
  CREATE TABLE IF NOT EXISTS public_trades (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    trade_key TEXT NOT NULL,
    venue_id TEXT NOT NULL,
    exchange_symbol TEXT NOT NULL,
    unified_symbol TEXT NOT NULL,
    base TEXT NOT NULL,
    quote TEXT NOT NULL,
    venue_trade_id TEXT NOT NULL,
    exchange_timestamp INTEGER,
    exchange_datetime TEXT,
    local_received_at INTEGER NOT NULL,
    latency_ms INTEGER,
    price TEXT NOT NULL,
    amount TEXT NOT NULL,
    cost TEXT,
    aggressor_side TEXT,
    taker_or_maker TEXT,
    trade_type TEXT,
    raw_json TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS public_trades_venue_symbol_trade_uq
    ON public_trades(venue_id, exchange_symbol, venue_trade_id);
  CREATE INDEX IF NOT EXISTS public_trades_symbol_received_idx
    ON public_trades(venue_id, exchange_symbol, local_received_at);
  CREATE INDEX IF NOT EXISTS public_trades_symbol_exchange_ts_idx
    ON public_trades(venue_id, exchange_symbol, exchange_timestamp);
  CREATE TABLE IF NOT EXISTS public_trade_stream_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL,
    venue_id TEXT NOT NULL,
    exchange_symbol TEXT,
    unified_symbol TEXT,
    event TEXT NOT NULL,
    observed_at INTEGER NOT NULL,
    message TEXT,
    details_json TEXT
  );
  CREATE INDEX IF NOT EXISTS public_trade_stream_events_session_idx
    ON public_trade_stream_events(session_id, observed_at);
`;

export interface PublicTradeMarket {
  venueId: string;
  exchangeSymbol: string;
  unifiedSymbol: string;
  base: string;
  quote: string;
}

export interface PublicTradeMarketMetadata {
  venueId: string;
  exchangeSymbol: string;
  unifiedSymbol: string;
  base: string;
  quote: string;
  active: boolean;
}

export interface PublicTradeLike {
  id?: unknown;
  timestamp?: unknown;
  datetime?: unknown;
  symbol?: unknown;
  side?: unknown;
  price?: unknown;
  amount?: unknown;
  cost?: unknown;
  takerOrMaker?: unknown;
  type?: unknown;
  info?: unknown;
}

export interface NormalizedPublicTrade {
  tradeKey: string;
  venueTradeId: string;
  exchangeTimestamp: number | null;
  exchangeDatetime: string | null;
  localReceivedAt: number;
  latencyMs: number | null;
  price: string;
  amount: string;
  cost: string | null;
  aggressorSide: 'buy' | 'sell' | null;
  takerOrMaker: string | null;
  tradeType: string | null;
  rawJson: string;
}

export type NormalizedPublicTradeResult =
  | { ok: true; trade: NormalizedPublicTrade; missingExchangeTimestamp: boolean }
  | { ok: false; reason: string };

export interface PublicTradeWriteResult {
  inserted: number;
  duplicates: number;
  rejected: number;
  missingExchangeTimestamp: number;
}

export interface PublicTradeStoreStats {
  tradesWritten: number;
  duplicates: number;
  rejected: number;
  missingExchangeTimestamp: number;
  eventsWritten: number;
  lastTradeReceivedAt: number | null;
}

export interface PublicTradeStoreOptions {
  database: DatabaseSync;
  sessionId: string;
  clock?: () => number;
}

export interface PublicTradeStreamEvent {
  venueId: string;
  exchangeSymbol?: string;
  unifiedSymbol?: string;
  event: string;
  message?: string;
  details?: unknown;
  observedAt?: number;
}

function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.length > 2000 ? `${message.slice(0, 2000)}...` : message;
}

function positiveTimestamp(value: number, label: string): number {
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`${label} must be a positive timestamp`);
  }
  return Math.trunc(value);
}

function stringOrNull(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  const text = String(value).trim();
  return text === '' ? null : text;
}

function decimalString(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null;
  try {
    const decimal = new Decimal(String(value));
    return decimal.isFinite() ? decimal.toFixed() : null;
  } catch {
    return null;
  }
}

function positiveDecimalString(value: unknown): string | null {
  const text = decimalString(value);
  if (text === null) return null;
  try {
    return new Decimal(text).gt(0) ? text : null;
  } catch {
    return null;
  }
}

function normalizeTimestamp(value: unknown, datetime: unknown): number | null {
  let timestamp: number | undefined;
  if (typeof value === 'number' && Number.isFinite(value)) timestamp = value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) timestamp = parsed;
  }
  if (timestamp === undefined && typeof datetime === 'string' && datetime.trim() !== '') {
    const parsed = Date.parse(datetime);
    if (Number.isFinite(parsed)) timestamp = parsed;
  }
  if (timestamp === undefined || !Number.isFinite(timestamp) || timestamp <= 0) return null;
  if (timestamp > 1e17) timestamp = Math.round(timestamp / 1e6);
  else if (timestamp > 1e14) timestamp = Math.round(timestamp / 1e3);
  else if (timestamp < 1e11) timestamp = Math.round(timestamp * 1000);
  return Math.trunc(timestamp);
}

function serializeRaw(trade: PublicTradeLike): string {
  const raw = trade.info ?? trade;
  try {
    return JSON.stringify(raw);
  } catch (error) {
    return JSON.stringify({ serialization_error: errorMessage(error) });
  }
}

export function normalizePublicTrade(
  trade: PublicTradeLike,
  market: PublicTradeMarket,
  localReceivedAt: number,
): NormalizedPublicTradeResult {
  const receivedAt = positiveTimestamp(localReceivedAt, 'localReceivedAt');
  const venueTradeId = stringOrNull(trade.id);
  if (venueTradeId === null) return { ok: false, reason: 'missing_trade_id' };
  const price = positiveDecimalString(trade.price);
  if (price === null) return { ok: false, reason: 'invalid_price' };
  const amount = positiveDecimalString(trade.amount);
  if (amount === null) return { ok: false, reason: 'invalid_amount' };
  const exchangeTimestamp = normalizeTimestamp(trade.timestamp, trade.datetime);
  const exchangeDatetime = stringOrNull(trade.datetime);
  const latencyMs =
    exchangeTimestamp !== null && exchangeTimestamp > 0 && exchangeTimestamp <= receivedAt
      ? receivedAt - exchangeTimestamp
      : null;
  const side = trade.side === 'buy' || trade.side === 'sell' ? trade.side : null;
  return {
    ok: true,
    missingExchangeTimestamp: exchangeTimestamp === null,
    trade: {
      tradeKey: `${market.venueId}|${market.exchangeSymbol}|${venueTradeId}`,
      venueTradeId,
      exchangeTimestamp,
      exchangeDatetime,
      localReceivedAt: receivedAt,
      latencyMs,
      price,
      amount,
      cost: decimalString(trade.cost),
      aggressorSide: side,
      takerOrMaker: stringOrNull(trade.takerOrMaker),
      tradeType: stringOrNull(trade.type),
      rawJson: serializeRaw(trade),
    },
  };
}

export class PublicTradeStore {
  readonly #database: DatabaseSync;
  readonly #insertTrade: ReturnType<DatabaseSync['prepare']>;
  readonly #insertEvent: ReturnType<DatabaseSync['prepare']>;
  readonly #sessionId: string;
  readonly #clock: () => number;
  #tradesWritten = 0;
  #duplicates = 0;
  #rejected = 0;
  #missingExchangeTimestamp = 0;
  #eventsWritten = 0;
  #lastTradeReceivedAt: number | null = null;

  constructor(options: PublicTradeStoreOptions) {
    this.#database = options.database;
    this.#sessionId = options.sessionId;
    this.#clock = options.clock ?? Date.now;
    this.#database.exec(PUBLIC_TRADE_CAPTURE_SCHEMA);
    this.#insertTrade = this.#database.prepare(`
      INSERT OR IGNORE INTO public_trades(
        trade_key, venue_id, exchange_symbol, unified_symbol, base, quote,
        venue_trade_id, exchange_timestamp, exchange_datetime, local_received_at,
        latency_ms, price, amount, cost, aggressor_side, taker_or_maker, trade_type,
        raw_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    this.#insertEvent = this.#database.prepare(`
      INSERT INTO public_trade_stream_events(
        session_id, venue_id, exchange_symbol, unified_symbol, event, observed_at,
        message, details_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
  }

  recordTrades(
    market: PublicTradeMarket,
    trades: readonly PublicTradeLike[],
    localReceivedAt: number,
  ): PublicTradeWriteResult {
    const receivedAt = positiveTimestamp(localReceivedAt, 'localReceivedAt');
    const rows: NormalizedPublicTrade[] = [];
    const rejectionReasons: string[] = [];
    const result: PublicTradeWriteResult = {
      inserted: 0,
      duplicates: 0,
      rejected: 0,
      missingExchangeTimestamp: 0,
    };
    for (const trade of trades) {
      const normalized = normalizePublicTrade(trade, market, receivedAt);
      if (!normalized.ok) {
        result.rejected += 1;
        rejectionReasons.push(normalized.reason);
        continue;
      }
      if (normalized.missingExchangeTimestamp) result.missingExchangeTimestamp += 1;
      rows.push(normalized.trade);
    }

    if (rows.length > 0) {
      const createdAt = this.#clock();
      this.#database.exec('BEGIN IMMEDIATE');
      try {
        for (const row of rows) {
          const write = this.#insertTrade.run(
            row.tradeKey,
            market.venueId,
            market.exchangeSymbol,
            market.unifiedSymbol,
            market.base,
            market.quote,
            row.venueTradeId,
            row.exchangeTimestamp,
            row.exchangeDatetime,
            row.localReceivedAt,
            row.latencyMs,
            row.price,
            row.amount,
            row.cost,
            row.aggressorSide,
            row.takerOrMaker,
            row.tradeType,
            row.rawJson,
            createdAt,
          );
          if (Number(write.changes) > 0) result.inserted += 1;
          else result.duplicates += 1;
        }
        this.#database.exec('COMMIT');
      } catch (error) {
        this.#database.exec('ROLLBACK');
        throw error;
      }
    }

    this.#tradesWritten += result.inserted;
    this.#duplicates += result.duplicates;
    this.#rejected += result.rejected;
    this.#missingExchangeTimestamp += result.missingExchangeTimestamp;
    if (rows.length > 0) this.#lastTradeReceivedAt = receivedAt;
    if (result.rejected > 0) {
      this.recordEvent({
        venueId: market.venueId,
        exchangeSymbol: market.exchangeSymbol,
        unifiedSymbol: market.unifiedSymbol,
        event: 'trade_rejected',
        message: `${result.rejected} public trade(s) rejected`,
        details: { count: result.rejected, reasons: [...new Set(rejectionReasons)] },
        observedAt: receivedAt,
      });
    }
    return result;
  }

  recordEvent(event: PublicTradeStreamEvent): void {
    this.#insertEvent.run(
      this.#sessionId,
      event.venueId,
      event.exchangeSymbol ?? null,
      event.unifiedSymbol ?? null,
      event.event,
      positiveTimestamp(event.observedAt ?? this.#clock(), 'event observedAt'),
      event.message ?? null,
      event.details === undefined ? null : JSON.stringify(event.details),
    );
    this.#eventsWritten += 1;
  }

  stats(): PublicTradeStoreStats {
    return {
      tradesWritten: this.#tradesWritten,
      duplicates: this.#duplicates,
      rejected: this.#rejected,
      missingExchangeTimestamp: this.#missingExchangeTimestamp,
      eventsWritten: this.#eventsWritten,
      lastTradeReceivedAt: this.#lastTradeReceivedAt,
    };
  }
}

export interface PublicTradeCaptureAdapter {
  readonly venueId: string;
  loadMarkets(): Promise<PublicTradeMarketMetadata[]>;
  watchTrades?(
    symbol: string,
    onTrades: (trades: readonly PublicTradeLike[], receivedAt: number) => void,
    signal?: AbortSignal,
  ): Promise<void>;
  close?(): Promise<void>;
}

export interface PublicTradeCaptureTarget {
  market: PublicTradeMarket;
  adapter: PublicTradeCaptureAdapter;
}

export function buildPublicTradeTargets(input: {
  venueId: string;
  markets: readonly PublicTradeMarketMetadata[];
  bases: readonly string[];
  quote: string;
  adapter: PublicTradeCaptureAdapter;
}): { targets: PublicTradeCaptureTarget[]; missing: PublicTradeMarket[] } {
  const quote = input.quote.trim().toUpperCase();
  const targets: PublicTradeCaptureTarget[] = [];
  const missing: PublicTradeMarket[] = [];
  for (const rawBase of input.bases) {
    const base = rawBase.trim().toUpperCase();
    if (base === '') continue;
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

export interface PublicTradeCaptureRunOptions {
  targets: readonly PublicTradeCaptureTarget[];
  store: PublicTradeStore;
  durationMs: number;
  signal?: AbortSignal;
  clock?: () => number;
  reconnectMinMs?: number;
  reconnectMaxMs?: number;
  /** Consecutive retryable failures before stopping a subscription. Zero disables the ceiling. */
  maxReconnectAttempts?: number;
  log?: (event: Record<string, unknown>) => void;
}

export interface PublicTradeCaptureRunSummary {
  targets: number;
  attempts: number;
  tradesWritten: number;
  duplicates: number;
  rejected: number;
  missingExchangeTimestamp: number;
  eventsWritten: number;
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

/**
 * Captures public trades exclusively through exchange WebSocket streams. It
 * never calls a REST trade endpoint, so any gap caused by reconnect or a
 * venue without watchTrades is explicit rather than silently backfilled.
 */
export async function runPublicTradeCapture(
  options: PublicTradeCaptureRunOptions,
): Promise<PublicTradeCaptureRunSummary> {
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
    if (typeof target.adapter.watchTrades !== 'function') {
      terminalFailures.push({
        venueId: target.market.venueId,
        exchangeSymbol: target.market.exchangeSymbol,
        unifiedSymbol: target.market.unifiedSymbol,
        reason: 'unsupported',
        attempts: 0,
        error: 'watchTrades unsupported',
      });
      options.store.recordEvent({
        venueId: target.market.venueId,
        exchangeSymbol: target.market.exchangeSymbol,
        unifiedSymbol: target.market.unifiedSymbol,
        event: 'ws_unsupported',
        message: 'CCXT Pro watchTrades is not available for this venue',
        observedAt: clock(),
      });
      return;
    }
    let backoff = reconnectMinMs;
    let targetAttempts = 0;
    let consecutiveFailures = 0;
    while (!controller.signal.aborted) {
      targetAttempts += 1;
      attempts += 1;
      let receivedFirstBatch = false;
      let failure: unknown;
      try {
        options.store.recordEvent({
          venueId: target.market.venueId,
          exchangeSymbol: target.market.exchangeSymbol,
          unifiedSymbol: target.market.unifiedSymbol,
          event: 'watch_started',
          observedAt: clock(),
        });
        await target.adapter.watchTrades(
          target.market.exchangeSymbol,
          (trades, receivedAt) => {
            const result = options.store.recordTrades(target.market, trades, receivedAt);
            consecutiveFailures = 0;
            backoff = reconnectMinMs;
            if (!receivedFirstBatch) {
              receivedFirstBatch = true;
              options.store.recordEvent({
                venueId: target.market.venueId,
                exchangeSymbol: target.market.exchangeSymbol,
                unifiedSymbol: target.market.unifiedSymbol,
                event: 'first_batch',
                message: `${trades.length} trade(s) in first websocket batch`,
                details: { receivedAt, trades: trades.length },
                observedAt: receivedAt,
              });
            }
            if (result.rejected > 0 || result.duplicates > 0) {
              options.log?.({
                event: 'public_trade_batch',
                venueId: target.market.venueId,
                exchangeSymbol: target.market.exchangeSymbol,
                ...result,
              });
            }
          },
          controller.signal,
        );
        if (controller.signal.aborted) return;
        options.store.recordEvent({
          venueId: target.market.venueId,
          exchangeSymbol: target.market.exchangeSymbol,
          unifiedSymbol: target.market.unifiedSymbol,
          event: 'watch_ended',
          message: 'watchTrades returned without an abort',
          observedAt: clock(),
        });
      } catch (error) {
        if (controller.signal.aborted) return;
        failure = error;
      }
      if (failure === undefined) {
        failure = new Error('watchTrades returned without an abort');
      }
      consecutiveFailures += 1;
      const decision = decideCaptureRetry({
        error: failure,
        consecutiveFailures,
        maxReconnectAttempts,
      });
      const message = errorMessage(failure);
      options.store.recordEvent({
        venueId: target.market.venueId,
        exchangeSymbol: target.market.exchangeSymbol,
        unifiedSymbol: target.market.unifiedSymbol,
        event: 'stream_error',
        message,
        details: {
          attempt: targetAttempts,
          consecutiveFailures,
          terminal: decision.terminal,
          ...(decision.terminal ? { terminalReason: decision.reason } : {}),
        },
        observedAt: clock(),
      });
      if (decision.terminal) {
        terminalFailures.push({
          venueId: target.market.venueId,
          exchangeSymbol: target.market.exchangeSymbol,
          unifiedSymbol: target.market.unifiedSymbol,
          reason: decision.reason,
          attempts: targetAttempts,
          error: message,
        });
        options.store.recordEvent({
          venueId: target.market.venueId,
          exchangeSymbol: target.market.exchangeSymbol,
          unifiedSymbol: target.market.unifiedSymbol,
          event: 'stream_circuit_open',
          message: `${decision.reason}: ${message}`,
          details: {
            reason: decision.reason,
            attempts: targetAttempts,
            consecutiveFailures,
          },
          observedAt: clock(),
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
      await sleep(backoff, controller.signal);
      backoff = Math.min(reconnectMaxMs, Math.max(reconnectMinMs, backoff * 2));
    }
  });
  const watchersSettled = Promise.allSettled(watchers);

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
    options.signal?.removeEventListener('abort', onExternalAbort);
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
    tradesWritten: stats.tradesWritten,
    duplicates: stats.duplicates,
    rejected: stats.rejected,
    missingExchangeTimestamp: stats.missingExchangeTimestamp,
    eventsWritten: stats.eventsWritten,
    elapsedMs: Math.max(0, clock() - startedAt),
    terminalFailures,
  };
}

export function resolvePublicTradeDbPath(raw: string): string {
  return raw === ':memory:' ? raw : resolve(raw);
}

export function ensurePublicTradeDbDirectory(path: string): void {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
}
