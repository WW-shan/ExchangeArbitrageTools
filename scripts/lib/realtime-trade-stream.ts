import { DatabaseSync } from 'node:sqlite';
import {
  PublicTradeStore,
  type PublicTradeLike,
  type PublicTradeMarket,
} from './public-trade-capture.js';

export const TRADE_STREAM_VENUE_ALIASES: Readonly<Record<string, string>> = {
  gateio: 'gate',
  bitget: 'bitget',
  kucoin: 'kucoin',
};

export type TradeEvidenceClass = 'BOTH_SIDES' | 'ONE_SIDE' | 'NONE' | 'UNKNOWN';
export type TradeStreamMarketState =
  | 'STARTING'
  | 'ACTIVE'
  | 'ACTIVE_QUIET'
  | 'MISSING_TRADE_EVIDENCE'
  | 'UNSUPPORTED'
  | 'UNKNOWN'
  | 'STOPPED';

export interface TradeStreamMarket extends PublicTradeMarket {}

export interface TradeStreamGroup {
  key: string;
  identityKey: string;
  markets: readonly TradeStreamMarket[];
}

export interface MarketTradeEvidence {
  venueId: string;
  exchangeSymbol: string;
  state: TradeStreamMarketState;
  streamKnown: boolean;
  tradesPersisted: number;
  sameSecondTradeCount: number;
  nearbyTradeCount: number;
  lastTradeReceivedAt: number | null;
}

export interface GroupTradeEvidence {
  groupKey: string;
  identityKey: string;
  evidence: TradeEvidenceClass;
  markets: MarketTradeEvidence[];
  marketsWithTradeEvidence: number;
  unsupportedOrUnknownMarkets: number;
}

export interface TradeStreamSyncResult {
  requestedMarkets: number;
  startedMarkets: number;
  stoppedMarkets: number;
  unchangedMarkets: number;
  groups: number;
}

export interface TradeStreamSubscriptionSnapshot {
  venueId: string;
  exchangeSymbol: string;
  state: TradeStreamMarketState;
  attempts: number;
  startedAt: number;
  firstBatchAt: number | null;
  lastTradeReceivedAt: number | null;
  tradesSeen: number;
  tradesInserted: number;
  duplicates: number;
  rejected: number;
  lastError: string | null;
}

export interface TradeStreamReport {
  sessionStartedAt: number;
  requestedMarkets: number;
  subscriptionsStarted: number;
  activeSubscriptions: number;
  supportedSubscriptions: number;
  unsupportedSubscriptions: number;
  streamErrors: number;
  firstBatchTimeouts: number;
  quietFirstBatchTimeouts: number;
  unverifiedFirstBatchTimeouts: number;
  tradesSeen: number;
  tradesInserted: number;
  duplicates: number;
  rejected: number;
  byVenue: Record<
    string,
    {
      subscriptions: number;
      active: number;
      unsupported: number;
      errors: number;
      tradesInserted: number;
    }
  >;
  groupsWithAnyTradeEvidence: number;
  groupsWithBothSidesTradeEvidence: number;
  l2OnlyGroups: number;
  unknownStreamGroups: number;
  groupEvidence: GroupTradeEvidence[];
  subscriptions: TradeStreamSubscriptionSnapshot[];
}

export interface TradeStreamDatabaseSummary {
  publicTrades: number;
  byVenue: Array<{
    venueId: string;
    trades: number;
    symbols: number;
    firstReceivedAt: number | null;
    lastReceivedAt: number | null;
  }>;
  streamEvents: Array<{ event: string; count: number }>;
}

export interface RealtimeTradeStreamOptions {
  database: DatabaseSync;
  store: PublicTradeStore;
  proxyUrl?: string;
  firstBatchTimeoutMs?: number;
  reconnectMinMs?: number;
  reconnectMaxMs?: number;
  clock?: () => number;
  exchangeFactory?: (
    venueId: string,
    exchangeAlias: string,
    proxyUrl: string | undefined,
  ) => Promise<ProTradeExchangeLike | undefined>;
  log?: (event: Record<string, unknown>) => void;
}

export interface ProTradeExchangeLike {
  watchTrades(symbol: string): Promise<PublicTradeLike[]>;
  unWatchTrades?(symbol: string): Promise<void>;
  loadProxyModules?(): Promise<void>;
  close(): Promise<void>;
  clients?: Record<string, { isOpen?(): boolean; isConnected?: boolean }>;
}

type ProExchangeConstructor = new (config?: Record<string, unknown>) => ProTradeExchangeLike;

interface Subscription {
  key: string;
  market: TradeStreamMarket;
  controller: AbortController;
  done: Promise<void>;
  state: TradeStreamMarketState;
  attempts: number;
  startedAt: number;
  firstBatchAt: number | null;
  lastTradeReceivedAt: number | null;
  tradesSeen: number;
  tradesInserted: number;
  duplicates: number;
  rejected: number;
  lastError: string | null;
  firstBatchTimeoutReported: boolean;
  firstBatchTimer: NodeJS.Timeout | undefined;
}

const DEFAULT_FIRST_BATCH_TIMEOUT_MS = 20_000;
const DEFAULT_RECONNECT_MIN_MS = 1_000;
const DEFAULT_RECONNECT_MAX_MS = 30_000;
const STOP_WAIT_MS = 1_500;

let proRegistryPromise: Promise<Record<string, ProExchangeConstructor>> | undefined;

function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.length > 2_000 ? `${message.slice(0, 2_000)}...` : message;
}

function marketKey(venueId: string, exchangeSymbol: string): string {
  return `${venueId}|${exchangeSymbol}`;
}

function positiveInteger(value: number, label: string): number {
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${label} must be a positive integer`);
  }
  return value;
}

function nonNegativeInteger(value: number, label: string): number {
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`${label} must be a non-negative integer`);
  }
  return value;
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

function isUnsupportedError(error: unknown): boolean {
  return /not\s*supported|unsupported|does not support|no\s+watchTrades/i.test(errorMessage(error));
}

function normalizeUnifiedSymbol(market: TradeStreamMarket): string {
  const base = market.base.trim().toUpperCase();
  const quote = market.quote.trim().toUpperCase();
  if (market.venueId === 'gateio' && base === 'HOLDSTATION' && quote === 'USDT') {
    return 'HOLD/USDT';
  }
  return market.unifiedSymbol || `${base}/${quote}`;
}

async function loadProRegistry(): Promise<Record<string, ProExchangeConstructor>> {
  if (!proRegistryPromise) {
    proRegistryPromise = import('ccxt').then((imported) => {
      const candidate = (imported as unknown as { default?: unknown }).default ?? imported;
      return (candidate as { pro?: Record<string, ProExchangeConstructor> }).pro ?? {};
    });
  }
  return proRegistryPromise;
}

function exchangeHasOpenSocket(exchange: ProTradeExchangeLike | undefined): boolean {
  if (!exchange?.clients) return false;
  return Object.values(exchange.clients).some(
    (client) => client.isConnected === true || client.isOpen?.() === true,
  );
}

/**
 * Independent, public-only CCXT Pro trade stream manager.
 *
 * It deliberately does not use CexAdapter's private order/account methods and
 * never calls REST trade endpoints. One exchange socket instance is shared by
 * the symbols of a venue; leaving symbols are explicitly unsubscribed before
 * their local watcher is aborted.
 */
export class RealtimeTradeStreamManager {
  readonly #database: DatabaseSync;
  readonly #store: PublicTradeStore;
  readonly #proxyUrl: string | undefined;
  readonly #firstBatchTimeoutMs: number;
  readonly #reconnectMinMs: number;
  readonly #reconnectMaxMs: number;
  readonly #clock: () => number;
  readonly #exchangeFactory: NonNullable<RealtimeTradeStreamOptions['exchangeFactory']>;
  readonly #log: ((event: Record<string, unknown>) => void) | undefined;
  readonly #startedAt: number;
  readonly #subscriptions = new Map<string, Subscription>();
  readonly #exchanges = new Map<string, Promise<ProTradeExchangeLike | undefined>>();
  readonly #resolvedExchanges = new Map<string, ProTradeExchangeLike>();
  readonly #groupMarkets = new Map<string, TradeStreamGroup>();
  #closed = false;
  #requestedMarkets = 0;
  #subscriptionsStarted = 0;
  #streamErrors = 0;
  #firstBatchTimeouts = 0;
  #quietFirstBatchTimeouts = 0;
  #unverifiedFirstBatchTimeouts = 0;
  #tradesSeenTotal = 0;
  #tradesInsertedTotal = 0;
  #duplicatesTotal = 0;
  #rejectedTotal = 0;
  readonly #tradesInsertedByVenue = new Map<string, number>();

  constructor(options: RealtimeTradeStreamOptions) {
    this.#database = options.database;
    this.#store = options.store;
    this.#proxyUrl = options.proxyUrl;
    this.#firstBatchTimeoutMs = positiveInteger(
      options.firstBatchTimeoutMs ?? DEFAULT_FIRST_BATCH_TIMEOUT_MS,
      'firstBatchTimeoutMs',
    );
    this.#reconnectMinMs = positiveInteger(
      options.reconnectMinMs ?? DEFAULT_RECONNECT_MIN_MS,
      'reconnectMinMs',
    );
    this.#reconnectMaxMs = Math.max(
      this.#reconnectMinMs,
      nonNegativeInteger(options.reconnectMaxMs ?? DEFAULT_RECONNECT_MAX_MS, 'reconnectMaxMs'),
    );
    this.#clock = options.clock ?? Date.now;
    this.#startedAt = this.#clock();
    this.#log = options.log;
    this.#exchangeFactory =
      options.exchangeFactory ??
      ((venueId, alias, proxyUrl) => this.#createDefaultExchange(venueId, alias, proxyUrl));
  }

  async sync(groups: readonly TradeStreamGroup[]): Promise<TradeStreamSyncResult> {
    if (this.#closed) throw new Error('trade stream manager is closed');
    const desired = new Map<string, TradeStreamMarket>();
    for (const group of groups) {
      const normalized: TradeStreamGroup = {
        key: group.key,
        identityKey: group.identityKey,
        markets: group.markets.map((market) => ({
          ...market,
          unifiedSymbol: normalizeUnifiedSymbol(market),
        })),
      };
      const existing = this.#groupMarkets.get(group.key);
      this.#groupMarkets.set(
        group.key,
        existing
          ? {
              ...existing,
              markets: [
                ...new Map(
                  [...existing.markets, ...normalized.markets].map((market) => [
                    marketKey(market.venueId, market.exchangeSymbol),
                    market,
                  ]),
                ).values(),
              ],
            }
          : normalized,
      );
      for (const market of normalized.markets) {
        desired.set(marketKey(market.venueId, market.exchangeSymbol), market);
      }
    }
    this.#requestedMarkets = Math.max(this.#requestedMarkets, desired.size);

    let stoppedMarkets = 0;
    const removed: Subscription[] = [];
    for (const [key, subscription] of [...this.#subscriptions.entries()]) {
      if (desired.has(key)) continue;
      removed.push(subscription);
      stoppedMarkets += 1;
    }
    await this.#stopSubscriptions(removed, true);

    let startedMarkets = 0;
    for (const [key, market] of desired) {
      if (this.#subscriptions.has(key)) continue;
      this.#startSubscription(market);
      startedMarkets += 1;
    }

    return {
      requestedMarkets: desired.size,
      startedMarkets,
      stoppedMarkets,
      unchangedMarkets: desired.size - startedMarkets,
      groups: groups.length,
    };
  }

  marketEvidence(
    venueId: string,
    exchangeSymbol: string,
    at: number,
    nearbyWindowMs = 2_000,
  ): MarketTradeEvidence {
    const subscription = this.#subscriptions.get(marketKey(venueId, exchangeSymbol));
    const persisted = this.#database
      .prepare(
        `SELECT COUNT(*) AS count, MAX(local_received_at) AS last_received_at
         FROM public_trades
         WHERE venue_id = ? AND exchange_symbol = ? AND local_received_at >= ?`,
      )
      .get(venueId, exchangeSymbol, this.#startedAt) as {
      count: number | bigint;
      last_received_at: number | bigint | null;
    };
    const secondStart = Math.floor(at / 1_000) * 1_000;
    const sameSecond = this.#database
      .prepare(
        `SELECT COUNT(*) AS count FROM public_trades
         WHERE venue_id = ? AND exchange_symbol = ?
           AND local_received_at >= ? AND local_received_at <= ?`,
      )
      .get(venueId, exchangeSymbol, secondStart, at) as { count: number | bigint };
    const nearby = this.#database
      .prepare(
        `SELECT COUNT(*) AS count FROM public_trades
         WHERE venue_id = ? AND exchange_symbol = ?
           AND local_received_at >= ? AND local_received_at <= ?`,
      )
      .get(venueId, exchangeSymbol, at - nearbyWindowMs, at + nearbyWindowMs) as {
      count: number | bigint;
    };
    const state = subscription?.state ?? (Number(persisted.count) > 0 ? 'STOPPED' : 'UNKNOWN');
    const streamKnown =
      state === 'ACTIVE' ||
      state === 'ACTIVE_QUIET' ||
      state === 'MISSING_TRADE_EVIDENCE' ||
      state === 'STOPPED';
    return {
      venueId,
      exchangeSymbol,
      state,
      streamKnown,
      tradesPersisted: Number(persisted.count),
      sameSecondTradeCount: Number(sameSecond.count),
      nearbyTradeCount: Number(nearby.count),
      lastTradeReceivedAt:
        persisted.last_received_at === null ? null : Number(persisted.last_received_at),
    };
  }

  groupEvidence(group: TradeStreamGroup, at: number, nearbyWindowMs = 2_000): GroupTradeEvidence {
    const markets = group.markets.map((market) =>
      this.marketEvidence(market.venueId, market.exchangeSymbol, at, nearbyWindowMs),
    );
    const withTrades = markets.filter((market) => market.tradesPersisted > 0).length;
    const unknown = markets.filter(
      (market) =>
        !market.streamKnown || market.state === 'UNSUPPORTED' || market.state === 'UNKNOWN',
    ).length;
    let evidence: TradeEvidenceClass;
    if (markets.length > 0 && withTrades === markets.length) evidence = 'BOTH_SIDES';
    else if (withTrades > 0) evidence = 'ONE_SIDE';
    else if (unknown === 0) evidence = 'NONE';
    else evidence = 'UNKNOWN';
    return {
      groupKey: group.key,
      identityKey: group.identityKey,
      evidence,
      markets,
      marketsWithTradeEvidence: withTrades,
      unsupportedOrUnknownMarkets: unknown,
    };
  }

  report(): TradeStreamReport {
    const now = this.#clock();
    const groupEvidence = [...this.#groupMarkets.values()].map((group) =>
      this.groupEvidence(group, now),
    );
    const byVenue: TradeStreamReport['byVenue'] = {};
    for (const subscription of this.#subscriptions.values()) {
      const row = byVenue[subscription.market.venueId] ?? {
        subscriptions: 0,
        active: 0,
        unsupported: 0,
        errors: 0,
        tradesInserted: 0,
      };
      row.subscriptions += 1;
      if (
        subscription.state === 'ACTIVE' ||
        subscription.state === 'ACTIVE_QUIET' ||
        subscription.state === 'MISSING_TRADE_EVIDENCE'
      ) {
        row.active += 1;
      }
      if (subscription.state === 'UNSUPPORTED') row.unsupported += 1;
      if (subscription.lastError !== null) row.errors += 1;
      row.tradesInserted = this.#tradesInsertedByVenue.get(subscription.market.venueId) ?? 0;
      byVenue[subscription.market.venueId] = row;
    }
    const subscriptions = [...this.#subscriptions.values()].map((subscription) => ({
      venueId: subscription.market.venueId,
      exchangeSymbol: subscription.market.exchangeSymbol,
      state: subscription.state,
      attempts: subscription.attempts,
      startedAt: subscription.startedAt,
      firstBatchAt: subscription.firstBatchAt,
      lastTradeReceivedAt: subscription.lastTradeReceivedAt,
      tradesSeen: subscription.tradesSeen,
      tradesInserted: subscription.tradesInserted,
      duplicates: subscription.duplicates,
      rejected: subscription.rejected,
      lastError: subscription.lastError,
    }));
    return {
      sessionStartedAt: this.#startedAt,
      requestedMarkets: this.#requestedMarkets,
      subscriptionsStarted: this.#subscriptionsStarted,
      activeSubscriptions: subscriptions.filter(
        (row) =>
          row.state === 'ACTIVE' ||
          row.state === 'ACTIVE_QUIET' ||
          row.state === 'MISSING_TRADE_EVIDENCE',
      ).length,
      supportedSubscriptions: subscriptions.filter((row) => row.state !== 'UNSUPPORTED').length,
      unsupportedSubscriptions: subscriptions.filter((row) => row.state === 'UNSUPPORTED').length,
      streamErrors: this.#streamErrors,
      firstBatchTimeouts: this.#firstBatchTimeouts,
      quietFirstBatchTimeouts: this.#quietFirstBatchTimeouts,
      unverifiedFirstBatchTimeouts: this.#unverifiedFirstBatchTimeouts,
      tradesSeen: this.#tradesSeenTotal,
      tradesInserted: this.#tradesInsertedTotal,
      duplicates: this.#duplicatesTotal,
      rejected: this.#rejectedTotal,
      byVenue,
      groupsWithAnyTradeEvidence: groupEvidence.filter(
        (group) => group.marketsWithTradeEvidence > 0,
      ).length,
      groupsWithBothSidesTradeEvidence: groupEvidence.filter(
        (group) => group.evidence === 'BOTH_SIDES',
      ).length,
      l2OnlyGroups: groupEvidence.filter(
        (group) => group.evidence === 'ONE_SIDE' || group.evidence === 'NONE',
      ).length,
      unknownStreamGroups: groupEvidence.filter((group) => group.evidence === 'UNKNOWN').length,
      groupEvidence,
      subscriptions,
    };
  }

  databaseSummary(): TradeStreamDatabaseSummary {
    const totals = this.#database
      .prepare(
        `SELECT COUNT(*) AS trades FROM public_trades
         WHERE local_received_at >= ?`,
      )
      .get(this.#startedAt) as { trades: number | bigint };
    const rows = this.#database
      .prepare(
        `SELECT venue_id,
                COUNT(*) AS trades,
                COUNT(DISTINCT exchange_symbol) AS symbols,
                MIN(local_received_at) AS first_received_at,
                MAX(local_received_at) AS last_received_at
         FROM public_trades
         WHERE local_received_at >= ?
         GROUP BY venue_id
         ORDER BY venue_id`,
      )
      .all(this.#startedAt) as Array<Record<string, unknown>>;
    const events = this.#database
      .prepare(
        `SELECT event, COUNT(*) AS count
         FROM public_trade_stream_events
         WHERE observed_at >= ?
         GROUP BY event
         ORDER BY event`,
      )
      .all(this.#startedAt) as Array<{ event: string; count: number | bigint }>;
    return {
      publicTrades: Number(totals.trades),
      byVenue: rows.map((row) => ({
        venueId: String(row.venue_id),
        trades: Number(row.trades),
        symbols: Number(row.symbols),
        firstReceivedAt: row.first_received_at === null ? null : Number(row.first_received_at),
        lastReceivedAt: row.last_received_at === null ? null : Number(row.last_received_at),
      })),
      streamEvents: events.map((row) => ({ event: row.event, count: Number(row.count) })),
    };
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    await this.#stopSubscriptions([...this.#subscriptions.values()], false);
    for (const exchangePromise of this.#exchanges.values()) {
      try {
        const exchange = await exchangePromise;
        await exchange?.close();
      } catch {
        // Public websocket shutdown is best-effort.
      }
    }
  }

  #startSubscription(market: TradeStreamMarket): void {
    const subscription: Subscription = {
      key: marketKey(market.venueId, market.exchangeSymbol),
      market,
      controller: new AbortController(),
      done: Promise.resolve(),
      state: 'STARTING',
      attempts: 0,
      startedAt: this.#clock(),
      firstBatchAt: null,
      lastTradeReceivedAt: null,
      tradesSeen: 0,
      tradesInserted: 0,
      duplicates: 0,
      rejected: 0,
      lastError: null,
      firstBatchTimeoutReported: false,
      firstBatchTimer: undefined,
    };
    this.#subscriptions.set(subscription.key, subscription);
    this.#subscriptionsStarted += 1;
    subscription.done = this.#watchLoop(subscription);
  }

  async #watchLoop(subscription: Subscription): Promise<void> {
    let backoff = this.#reconnectMinMs;
    while (!subscription.controller.signal.aborted && !this.#closed) {
      subscription.attempts += 1;
      subscription.state = 'STARTING';
      let receivedFirstBatch = false;
      this.#store.recordEvent({
        venueId: subscription.market.venueId,
        exchangeSymbol: subscription.market.exchangeSymbol,
        unifiedSymbol: subscription.market.unifiedSymbol,
        event: 'watch_started',
        message: 'public watchTrades stream starting',
        details: { attempt: subscription.attempts, tradeEvidence: 'UNKNOWN' },
        observedAt: this.#clock(),
      });
      subscription.firstBatchTimer = setTimeout(() => {
        subscription.firstBatchTimeoutReported = true;
        this.#firstBatchTimeouts += 1;
        const exchange = this.#resolvedExchanges.get(subscription.market.venueId);
        const connected = exchangeHasOpenSocket(exchange);
        subscription.state = connected ? 'ACTIVE_QUIET' : 'UNKNOWN';
        if (connected) this.#quietFirstBatchTimeouts += 1;
        else this.#unverifiedFirstBatchTimeouts += 1;
        this.#store.recordEvent({
          venueId: subscription.market.venueId,
          exchangeSymbol: subscription.market.exchangeSymbol,
          unifiedSymbol: subscription.market.unifiedSymbol,
          event: connected ? 'first_batch_timeout_quiet' : 'first_batch_timeout_unverified',
          message: connected
            ? `no public trade batch within ${this.#firstBatchTimeoutMs}ms; socket is connected and quiet`
            : `no public trade batch within ${this.#firstBatchTimeoutMs}ms; connection is unverified`,
          details: {
            attempt: subscription.attempts,
            streamState: connected ? 'ACTIVE_QUIET' : 'UNKNOWN',
            tradeEvidence: connected ? 'MISSING_TRADE_EVIDENCE' : 'UNKNOWN',
          },
          observedAt: this.#clock(),
        });
      }, this.#firstBatchTimeoutMs);
      subscription.firstBatchTimer.unref?.();
      try {
        const exchange = await this.#ensureExchange(subscription.market.venueId);
        if (!exchange || typeof exchange.watchTrades !== 'function') {
          throw new Error(
            `CCXT Pro watchTrades is not supported for ${subscription.market.venueId}`,
          );
        }
        while (!subscription.controller.signal.aborted && !this.#closed) {
          const trades = await exchange.watchTrades(subscription.market.exchangeSymbol);
          const receivedAt = this.#clock();
          if (subscription.controller.signal.aborted || this.#closed) return;
          if (!receivedFirstBatch) {
            receivedFirstBatch = true;
            subscription.firstBatchAt = receivedAt;
            clearTimeout(subscription.firstBatchTimer);
            subscription.firstBatchTimer = undefined;
            this.#store.recordEvent({
              venueId: subscription.market.venueId,
              exchangeSymbol: subscription.market.exchangeSymbol,
              unifiedSymbol: subscription.market.unifiedSymbol,
              event: subscription.firstBatchTimeoutReported
                ? 'first_batch_after_timeout'
                : 'first_batch',
              message: `${trades.length} public trade(s) in first websocket batch`,
              details: {
                trades: trades.length,
                receivedAt,
                afterTimeout: subscription.firstBatchTimeoutReported,
              },
              observedAt: receivedAt,
            });
          }
          const result = this.#store.recordTrades(
            {
              venueId: subscription.market.venueId,
              exchangeSymbol: subscription.market.exchangeSymbol,
              unifiedSymbol: subscription.market.unifiedSymbol,
              base: subscription.market.base,
              quote: subscription.market.quote,
            },
            trades,
            receivedAt,
          );
          subscription.tradesSeen += trades.length;
          subscription.tradesInserted += result.inserted;
          subscription.duplicates += result.duplicates;
          subscription.rejected += result.rejected;
          this.#tradesSeenTotal += trades.length;
          this.#tradesInsertedTotal += result.inserted;
          this.#duplicatesTotal += result.duplicates;
          this.#rejectedTotal += result.rejected;
          this.#tradesInsertedByVenue.set(
            subscription.market.venueId,
            (this.#tradesInsertedByVenue.get(subscription.market.venueId) ?? 0) + result.inserted,
          );
          if (trades.length > 0) subscription.lastTradeReceivedAt = receivedAt;
          subscription.state = subscription.tradesSeen > 0 ? 'ACTIVE' : 'MISSING_TRADE_EVIDENCE';
          if (subscription.firstBatchTimeoutReported && trades.length > 0) {
            subscription.firstBatchTimeoutReported = false;
          }
          if (result.inserted > 0 || result.duplicates > 0 || result.rejected > 0) {
            this.#log?.({
              event: 'public_trade_batch',
              venueId: subscription.market.venueId,
              exchangeSymbol: subscription.market.exchangeSymbol,
              seen: trades.length,
              ...result,
              state: subscription.state,
            });
          }
          backoff = this.#reconnectMinMs;
        }
      } catch (error) {
        if (subscription.firstBatchTimer) clearTimeout(subscription.firstBatchTimer);
        subscription.firstBatchTimer = undefined;
        if (subscription.controller.signal.aborted || this.#closed) return;
        subscription.lastError = errorMessage(error);
        if (isUnsupportedError(error)) {
          subscription.state = 'UNSUPPORTED';
          this.#store.recordEvent({
            venueId: subscription.market.venueId,
            exchangeSymbol: subscription.market.exchangeSymbol,
            unifiedSymbol: subscription.market.unifiedSymbol,
            event: 'ws_unsupported',
            message: subscription.lastError,
            details: { tradeEvidence: 'UNKNOWN', state: 'UNSUPPORTED' },
            observedAt: this.#clock(),
          });
          return;
        }
        subscription.state = 'UNKNOWN';
        this.#streamErrors += 1;
        this.#store.recordEvent({
          venueId: subscription.market.venueId,
          exchangeSymbol: subscription.market.exchangeSymbol,
          unifiedSymbol: subscription.market.unifiedSymbol,
          event: 'stream_error',
          message: subscription.lastError,
          details: {
            attempt: subscription.attempts,
            tradeEvidence: 'UNKNOWN',
            backoffMs: backoff,
          },
          observedAt: this.#clock(),
        });
      }
      await sleep(backoff, subscription.controller.signal);
      backoff = Math.min(this.#reconnectMaxMs, Math.max(10, backoff * 2));
    }
  }

  async #stopSubscriptions(
    subscriptions: readonly Subscription[],
    recordStatus: boolean,
  ): Promise<void> {
    const cleanups: Promise<void>[] = [];
    for (const subscription of subscriptions) {
      subscription.controller.abort();
      if (subscription.firstBatchTimer) {
        clearTimeout(subscription.firstBatchTimer);
        subscription.firstBatchTimer = undefined;
      }
      subscription.state = 'STOPPED';
      this.#subscriptions.delete(subscription.key);
      if (recordStatus) {
        this.#store.recordEvent({
          venueId: subscription.market.venueId,
          exchangeSymbol: subscription.market.exchangeSymbol,
          unifiedSymbol: subscription.market.unifiedSymbol,
          event: 'watch_stopped_by_selection',
          message: 'market left the bounded discovery selection',
          details: { tradeEvidence: subscription.tradesSeen > 0 ? 'OBSERVED' : 'UNKNOWN' },
          observedAt: this.#clock(),
        });
      }
      cleanups.push(
        (async () => {
          const exchange = await this.#exchanges
            .get(subscription.market.venueId)
            ?.catch(() => undefined);
          if (exchange?.unWatchTrades) {
            try {
              await exchange.unWatchTrades(subscription.market.exchangeSymbol);
            } catch {
              // Some venues implement unsubscription as best effort.
            }
          }
          await Promise.race([
            subscription.done,
            new Promise<void>((resolveWait) => {
              const timer = setTimeout(resolveWait, STOP_WAIT_MS);
              timer.unref?.();
            }),
          ]);
        })(),
      );
    }
    await Promise.allSettled(cleanups);
  }

  #ensureExchange(venueId: string): Promise<ProTradeExchangeLike | undefined> {
    const existing = this.#exchanges.get(venueId);
    if (existing) return existing;
    const alias = TRADE_STREAM_VENUE_ALIASES[venueId];
    if (!alias) {
      const unavailable = Promise.resolve(undefined);
      this.#exchanges.set(venueId, unavailable);
      return unavailable;
    }
    const created = this.#exchangeFactory(venueId, alias, this.#proxyUrl)
      .then((exchange) => {
        if (exchange) this.#resolvedExchanges.set(venueId, exchange);
        return exchange;
      })
      .catch((error) => {
        this.#log?.({ event: 'trade_exchange_create_failed', venueId, error: errorMessage(error) });
        return undefined;
      });
    this.#exchanges.set(venueId, created);
    return created;
  }

  async #createDefaultExchange(
    venueId: string,
    exchangeAlias: string,
    proxyUrl: string | undefined,
  ): Promise<ProTradeExchangeLike | undefined> {
    const registry = await loadProRegistry();
    const Constructor = registry[exchangeAlias];
    if (!Constructor) return undefined;
    const config: Record<string, unknown> = {
      enableRateLimit: true,
      timeout: 30_000,
      options: {
        defaultType: 'spot',
        adjustForTimeDifference: exchangeAlias !== 'bitget',
        ...(exchangeAlias === 'gate' ? { fetchMarkets: { types: ['spot'] } } : {}),
      },
    };
    if (proxyUrl) {
      config.socksProxy = proxyUrl;
      config.wsSocksProxy = proxyUrl;
    }
    const exchange = new Constructor(config);
    if (typeof exchange.loadProxyModules === 'function') await exchange.loadProxyModules();
    this.#log?.({ event: 'trade_exchange_created', venueId, exchangeAlias });
    return exchange;
  }
}
