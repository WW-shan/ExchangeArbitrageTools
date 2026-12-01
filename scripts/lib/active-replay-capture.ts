import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Exchange, Market, Trade } from 'ccxt';
import { Decimal, type MarketMetadata } from '@arb/core';
import { createCexAdapter, createPublicRuntime, type CexAdapter } from '@arb/venues-cex';
import {
  buildWsCaptureTargets,
  WsTickStore,
  runWsCapture,
  type WsCaptureTarget,
} from './ws-tick-capture.js';
import {
  PublicTradeStore,
  runPublicTradeCapture,
  type PublicTradeCaptureAdapter,
  type PublicTradeCaptureTarget,
  type PublicTradeLike,
  type PublicTradeMarketMetadata,
} from './public-trade-capture.js';

const DEFAULT_QUOTE = 'USDT';
const activeReplaySchema = `
  CREATE TABLE IF NOT EXISTS active_replay_sessions (
    session_id TEXT PRIMARY KEY,
    pid INTEGER NOT NULL,
    base TEXT NOT NULL,
    chain TEXT NOT NULL,
    contract TEXT NOT NULL,
    identity_key TEXT NOT NULL,
    quote TEXT NOT NULL,
    venue_pair TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    planned_end_at INTEGER NOT NULL,
    duration_ms INTEGER NOT NULL,
    db_path TEXT NOT NULL,
    research_only INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS active_replay_markets (
    session_id TEXT NOT NULL,
    identity_key TEXT NOT NULL,
    base TEXT NOT NULL,
    chain TEXT NOT NULL,
    contract TEXT NOT NULL,
    venue_id TEXT NOT NULL,
    exchange_symbol TEXT NOT NULL,
    unified_symbol TEXT NOT NULL,
    quote TEXT NOT NULL,
    active INTEGER NOT NULL,
    price_precision INTEGER NOT NULL,
    amount_precision INTEGER NOT NULL,
    min_amount TEXT,
    min_notional TEXT,
    price_step TEXT,
    amount_step TEXT,
    fee_taker_bps TEXT,
    fee_maker_bps TEXT,
    fee_provenance TEXT,
    observed_at INTEGER NOT NULL,
    PRIMARY KEY (session_id, venue_id, exchange_symbol)
  );
  CREATE TABLE IF NOT EXISTS active_replay_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL,
    venue_id TEXT,
    exchange_symbol TEXT,
    event TEXT NOT NULL,
    observed_at INTEGER NOT NULL,
    message TEXT,
    details_json TEXT
  );
  CREATE INDEX IF NOT EXISTS active_replay_markets_identity_idx
    ON active_replay_markets(identity_key, venue_id);
  CREATE INDEX IF NOT EXISTS active_replay_events_session_idx
    ON active_replay_events(session_id, observed_at);
`;

type ProTradeExchange = Exchange & {
  watchTrades(symbol: string): Promise<Trade[]>;
  loadProxyModules?(): Promise<void>;
};

type ProExchangeConstructor = new (config?: Record<string, unknown>) => ProTradeExchange;

export interface ActiveReplayGroupSelection {
  base: string;
  chain: string;
  contract: string;
  venues: string[];
  venuePair?: string;
  activity?: Record<string, unknown>;
}

export interface ActiveReplaySelectionFile {
  generatedAt?: string;
  quote?: string;
  groups: ActiveReplayGroupSelection[];
}

export interface ActiveReplayGroupPlan {
  base: string;
  chain: string;
  contract: string;
  identityKey: string;
  venues: [string, string];
  venuePair: string;
  quote: string;
  dbPath: string;
  durationMs: number;
  depth: number;
  coalesceMs: number;
  requestsPerSecond: number;
  proxyUrl?: string;
}

export interface ActiveReplayCaptureOptions {
  groups: readonly ActiveReplayGroupPlan[];
  sessionId?: string;
  clock?: () => number;
  log?: (event: Record<string, unknown>) => void;
}

export interface ActiveReplayDatabaseSummary {
  base: string;
  identityKey: string;
  dbPath: string;
  books: number;
  validBooks: number;
  bookErrors: number;
  trades: number;
  tradeEvents: number;
  markets: number;
  firstBookAt: number | null;
  lastBookAt: number | null;
  firstTradeAt: number | null;
  lastTradeAt: number | null;
}

export interface ActiveReplayGroupSummary {
  selection: ActiveReplayGroupPlan;
  sessionId: string;
  books: number;
  bookErrors: number;
  trades: number;
  tradeEvents: number;
  elapsedMs: number;
  database: ActiveReplayDatabaseSummary;
}

export interface ActiveReplayCaptureSummary {
  sessionId: string;
  startedAt: number;
  finishedAt: number;
  plannedDurationMs: number;
  pid: number;
  groups: ActiveReplayGroupSummary[];
}

interface GroupRuntime {
  plan: ActiveReplayGroupPlan;
  sessionId: string;
  database: DatabaseSync;
  bookStore: WsTickStore;
  tradeStore: PublicTradeStore;
  adapters: CexAdapter[];
  proExchanges: ProTradeExchange[];
  bookTargets: WsCaptureTarget[];
  tradeTargets: PublicTradeCaptureTarget[];
  missing: string[];
}

function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.length > 2000 ? `${message.slice(0, 2000)}...` : message;
}

function normalizeText(value: string, label: string): string {
  const normalized = value.trim();
  if (normalized === '') throw new Error(`${label} must not be empty`);
  return normalized;
}

function positiveInteger(value: number, label: string): number {
  if (!Number.isInteger(value) || value <= 0)
    throw new Error(`${label} must be a positive integer`);
  return value;
}

export function canonicalIdentityKey(chain: string, contract: string): string {
  const normalizedChain = normalizeText(chain, 'chain').toLowerCase();
  const normalizedContract = normalizeText(contract, 'contract');
  if (!/^0x[0-9a-fA-F]{40}$/.test(normalizedContract)) {
    throw new Error(`contract must be a 20-byte 0x address: ${normalizedContract}`);
  }
  return `${normalizedChain}:${normalizedContract.toLowerCase()}`;
}

export function canonicalVenuePair(venues: readonly string[]): string {
  if (venues.length !== 2)
    throw new Error('exactly two venues are required per active replay group');
  const normalized = venues
    .map((venue) => normalizeText(venue, 'venue').toLowerCase())
    .sort((left, right) => left.localeCompare(right));
  if (normalized[0] === normalized[1]) throw new Error('active replay venues must be distinct');
  return normalized.join(':');
}

export function validateActiveReplayGroups(groups: readonly ActiveReplayGroupPlan[]): void {
  if (groups.length < 2) throw new Error('at least two identity groups are required');
  const identities = new Set<string>();
  const venuePairs = new Set<string>();
  const bases = new Set<string>();
  const dbPaths = new Set<string>();
  for (const group of groups) {
    const identityKey = canonicalIdentityKey(group.chain, group.contract);
    if (identityKey !== group.identityKey) {
      throw new Error(`${group.base}: identityKey does not match chain+contract`);
    }
    const venuePair = canonicalVenuePair(group.venues);
    if (venuePair !== group.venuePair) {
      throw new Error(`${group.base}: venuePair does not match venues`);
    }
    if (identities.has(identityKey)) throw new Error(`duplicate identity: ${identityKey}`);
    identities.add(identityKey);
    if (venuePairs.has(venuePair)) {
      throw new Error(`each active replay group must use a different venue pair: ${venuePair}`);
    }
    venuePairs.add(venuePair);
    if (bases.has(group.base))
      throw new Error(`duplicate base in active replay groups: ${group.base}`);
    bases.add(group.base);
    positiveInteger(group.durationMs, `${group.base} durationMs`);
    positiveInteger(group.depth, `${group.base} depth`);
    positiveInteger(group.coalesceMs, `${group.base} coalesceMs`);
    positiveInteger(group.requestsPerSecond, `${group.base} requestsPerSecond`);
    const dbPath = resolve(group.dbPath);
    if (dbPaths.has(dbPath)) {
      throw new Error(`${group.base}: dbPath must be unique per identity group`);
    }
    dbPaths.add(dbPath);
  }
}

export function parseActiveReplaySelection(
  input: ActiveReplaySelectionFile,
  options: {
    outDir: string;
    durationMs: number;
    depth: number;
    coalesceMs: number;
    requestsPerSecond: number;
    proxyUrl?: string;
  },
): ActiveReplayGroupPlan[] {
  const quote = (input.quote ?? DEFAULT_QUOTE).trim().toUpperCase();
  if (!/^[A-Z0-9]{2,12}$/.test(quote)) throw new Error(`invalid quote: ${quote}`);
  if (!Array.isArray(input.groups)) throw new Error('selection.groups must be an array');
  const groups = input.groups.map((group) => {
    const base = normalizeText(group.base, 'base').toUpperCase();
    const chain = normalizeText(group.chain, 'chain').toLowerCase();
    const contract = normalizeText(group.contract, 'contract');
    const identityKey = canonicalIdentityKey(chain, contract);
    const venues = group.venues.map((venue) => normalizeText(venue, 'venue').toLowerCase());
    const venuePair = canonicalVenuePair(venues);
    const expectedPair = group.venuePair?.trim().toLowerCase();
    if (expectedPair !== undefined && expectedPair !== venuePair) {
      throw new Error(`${base}: venuePair ${expectedPair} does not match venues ${venuePair}`);
    }
    return {
      base,
      chain,
      contract,
      identityKey,
      venues: venues as [string, string],
      venuePair,
      quote,
      dbPath: resolve(options.outDir, `active-replay-${base.toLowerCase()}-20261202.sqlite`),
      durationMs: options.durationMs,
      depth: options.depth,
      coalesceMs: options.coalesceMs,
      requestsPerSecond: options.requestsPerSecond,
      ...(options.proxyUrl ? { proxyUrl: options.proxyUrl } : {}),
    };
  });
  validateActiveReplayGroups(groups);
  return groups;
}

export function readActiveReplaySelection(
  path: string,
  options: Parameters<typeof parseActiveReplaySelection>[1],
): ActiveReplayGroupPlan[] {
  const absolute = resolve(path);
  const input = JSON.parse(
    readFileSync(absolute, 'utf8').replace(/^\\uFEFF/, ''),
  ) as ActiveReplaySelectionFile;
  return parseActiveReplaySelection(input, options);
}

function decimalText(value: { toFixed(): string } | undefined): string | null {
  if (!value) return null;
  try {
    return value.toFixed();
  } catch {
    return null;
  }
}

async function loadProRegistry(): Promise<Record<string, ProExchangeConstructor>> {
  const imported = await import('ccxt');
  const candidate = (imported as unknown as { default?: unknown }).default ?? imported;
  return (candidate as { pro?: Record<string, ProExchangeConstructor> }).pro ?? {};
}

function proExchangeId(venueId: string): string {
  return venueId === 'gateio' ? 'gate' : venueId;
}

function createProExchange(
  Constructor: ProExchangeConstructor,
  exchangeId: string,
  proxyUrl: string | undefined,
): ProTradeExchange {
  return new Constructor({
    enableRateLimit: true,
    timeout: 30_000,
    ...(proxyUrl ? { socksProxy: proxyUrl, wsSocksProxy: proxyUrl } : {}),
    options: {
      defaultType: 'spot',
      adjustForTimeDifference: exchangeId !== 'bitget',
      ...(exchangeId === 'gate' ? { fetchMarkets: { types: ['spot'] } } : {}),
    },
  });
}

class CcxtProTradeAdapter implements PublicTradeCaptureAdapter {
  readonly venueId: string;
  readonly #exchange: ProTradeExchange;

  constructor(venueId: string, exchange: ProTradeExchange) {
    this.venueId = venueId;
    this.#exchange = exchange;
  }

  async loadMarkets(): Promise<PublicTradeMarketMetadata[]> {
    const markets = await this.#exchange.loadMarkets();
    return Object.values(markets).flatMap((market: Market | undefined) => {
      if (!market) return [];
      return [
        {
          venueId: this.venueId,
          exchangeSymbol: market.symbol,
          unifiedSymbol: `${market.base}/${market.quote}`,
          base: market.base,
          quote: market.quote,
          active: market.active !== false,
        },
      ];
    });
  }

  async watchTrades(
    symbol: string,
    onTrades: (trades: readonly PublicTradeLike[], receivedAt: number) => void,
    signal?: AbortSignal,
  ): Promise<void> {
    while (!signal?.aborted) {
      const trades = await this.#exchange.watchTrades(symbol);
      const receivedAt = Date.now();
      if (signal?.aborted) return;
      onTrades(trades, receivedAt);
    }
  }

  async close(): Promise<void> {
    try {
      await this.#exchange.close();
    } catch {
      // Public capture shutdown is best-effort; persisted rows stay valid.
    }
  }
}

function initializeDatabase(path: string): DatabaseSync {
  mkdirSync(dirname(path), { recursive: true });
  const database = new DatabaseSync(path);
  database.exec('PRAGMA journal_mode = WAL;');
  database.exec('PRAGMA synchronous = NORMAL;');
  database.exec('PRAGMA busy_timeout = 5000;');
  database.exec(activeReplaySchema);
  return database;
}

function recordEvent(
  runtime: GroupRuntime,
  event: {
    venueId?: string;
    exchangeSymbol?: string;
    event: string;
    observedAt?: number;
    message?: string;
    details?: unknown;
  },
  clock: () => number,
): void {
  runtime.database
    .prepare(
      `INSERT INTO active_replay_events(
         session_id, venue_id, exchange_symbol, event, observed_at, message, details_json
       ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      runtime.sessionId,
      event.venueId ?? null,
      event.exchangeSymbol ?? null,
      event.event,
      Math.trunc(event.observedAt ?? clock()),
      event.message ?? null,
      event.details === undefined ? null : JSON.stringify(event.details),
    );
  runtime.tradeStore.recordEvent({
    venueId: event.venueId ?? 'system',
    ...(event.exchangeSymbol ? { exchangeSymbol: event.exchangeSymbol } : {}),
    event: event.event,
    ...(event.observedAt !== undefined ? { observedAt: event.observedAt } : {}),
    ...(event.message ? { message: event.message } : {}),
    ...(event.details !== undefined ? { details: event.details } : {}),
  });
}

function recordMarketMetadata(
  runtime: GroupRuntime,
  market: MarketMetadata,
  venueId: string,
  observedAt: number,
): void {
  runtime.database
    .prepare(
      `INSERT OR REPLACE INTO active_replay_markets(
         session_id, identity_key, base, chain, contract, venue_id, exchange_symbol,
         unified_symbol, quote, active, price_precision, amount_precision, min_amount,
         min_notional, price_step, amount_step, fee_taker_bps, fee_maker_bps,
         fee_provenance, observed_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      runtime.sessionId,
      runtime.plan.identityKey,
      runtime.plan.base,
      runtime.plan.chain,
      runtime.plan.contract,
      venueId,
      market.exchangeSymbol,
      market.unifiedSymbol,
      market.quote,
      market.active ? 1 : 0,
      market.pricePrecision,
      market.amountPrecision,
      decimalText(market.minAmount),
      decimalText(market.minNotional),
      decimalText(market.priceStep),
      decimalText(market.amountStep),
      decimalText(market.feeTakerBps),
      decimalText(market.makerFeeBps),
      market.feeProvenance ?? null,
      observedAt,
    );
}

async function prepareGroup(
  plan: ActiveReplayGroupPlan,
  sessionId: string,
  startedAt: number,
  clock: () => number,
  log: (event: Record<string, unknown>) => void,
): Promise<GroupRuntime> {
  const database = initializeDatabase(plan.dbPath);
  const bookStore = new WsTickStore({ database, coalesceMs: plan.coalesceMs, clock });
  const tradeStore = new PublicTradeStore({ database, sessionId, clock });
  database
    .prepare(
      `INSERT INTO active_replay_sessions(
         session_id, pid, base, chain, contract, identity_key, quote, venue_pair,
         started_at, planned_end_at, duration_ms, db_path, research_only, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
    )
    .run(
      sessionId,
      process.pid,
      plan.base,
      plan.chain,
      plan.contract,
      plan.identityKey,
      plan.quote,
      plan.venuePair,
      startedAt,
      startedAt + plan.durationMs,
      plan.durationMs,
      plan.dbPath,
      clock(),
    );
  const runtime: GroupRuntime = {
    plan,
    sessionId,
    database,
    bookStore,
    tradeStore,
    adapters: [],
    proExchanges: [],
    bookTargets: [],
    tradeTargets: [],
    missing: [],
  };
  const registry = await loadProRegistry();
  for (const venueId of plan.venues) {
    const exchangeId = proExchangeId(venueId);
    const Constructor = registry[exchangeId];
    if (!Constructor) {
      const message = `CCXT Pro does not expose ${exchangeId}`;
      runtime.missing.push(`${venueId}:${message}`);
      recordEvent(runtime, { venueId, event: 'venue_unsupported', message }, clock);
      log({ event: 'active_replay_venue_unsupported', base: plan.base, venueId, message });
      continue;
    }
    let adapter: CexAdapter | undefined;
    let proExchange: ProTradeExchange | undefined;
    try {
      adapter = createCexAdapter(venueId, createPublicRuntime(plan.requestsPerSecond), {
        readOnly: true,
        marketType: 'spot',
        ...(plan.proxyUrl ? { proxyUrl: plan.proxyUrl } : {}),
      });
      const markets = await adapter.loadMarkets();
      const resolved = buildWsCaptureTargets({
        venueId,
        markets,
        bases: [plan.base],
        quote: plan.quote,
        adapter,
      });
      if (resolved.targets.length !== 1) {
        const message = `expected one active ${plan.base}/${plan.quote} market, found ${resolved.targets.length}`;
        runtime.missing.push(`${venueId}:${message}`);
        recordEvent(runtime, { venueId, event: 'market_missing', message }, clock);
        log({ event: 'active_replay_market_missing', base: plan.base, venueId, message });
        await adapter.close?.();
        continue;
      }
      const target = resolved.targets[0]!;
      const metadata = markets.find(
        (market) =>
          market.exchangeSymbol === target.market.exchangeSymbol &&
          market.base.toUpperCase() === plan.base &&
          market.quote.toUpperCase() === plan.quote,
      );
      if (!metadata || metadata.active === false) {
        throw new Error(`active market metadata not found for ${target.market.exchangeSymbol}`);
      }
      recordMarketMetadata(runtime, metadata, venueId, clock());

      proExchange = createProExchange(Constructor, exchangeId, plan.proxyUrl);
      if (typeof proExchange.loadProxyModules === 'function') {
        await proExchange.loadProxyModules();
      }
      await proExchange.loadMarkets();
      runtime.adapters.push(adapter);
      runtime.proExchanges.push(proExchange);
      runtime.bookTargets.push(target);
      runtime.tradeTargets.push({
        market: target.market,
        adapter: new CcxtProTradeAdapter(venueId, proExchange),
      });
      recordEvent(
        runtime,
        {
          venueId,
          exchangeSymbol: target.market.exchangeSymbol,
          event: 'market_ready',
          details: {
            exchangeSymbol: target.market.exchangeSymbol,
            unifiedSymbol: target.market.unifiedSymbol,
            feeTakerBps: decimalText(metadata.feeTakerBps),
            makerFeeBps: decimalText(metadata.makerFeeBps),
            feeProvenance: metadata.feeProvenance ?? null,
          },
        },
        clock,
      );
      log({
        event: 'active_replay_market_ready',
        base: plan.base,
        venueId,
        exchangeSymbol: target.market.exchangeSymbol,
      });
    } catch (error) {
      const message = errorMessage(error);
      runtime.missing.push(`${venueId}:${message}`);
      recordEvent(runtime, { venueId, event: 'venue_prepare_failed', message }, clock);
      log({
        event: 'active_replay_venue_prepare_failed',
        base: plan.base,
        venueId,
        error: message,
      });
      if (proExchange) {
        try {
          await proExchange.close();
        } catch {
          // best effort
        }
      }
      if (adapter) {
        try {
          await adapter.close?.();
        } catch {
          // best effort
        }
      }
    }
  }
  if (runtime.bookTargets.length !== plan.venues.length) {
    log({
      event: 'active_replay_group_partial',
      base: plan.base,
      venues: plan.venues,
      ready: runtime.bookTargets.length,
      missing: runtime.missing,
    });
  }
  return runtime;
}

function databaseSummary(runtime: GroupRuntime): ActiveReplayDatabaseSummary {
  const books = runtime.database
    .prepare(
      `SELECT COUNT(*) AS rows,
              COALESCE(SUM(CASE WHEN error IS NULL AND bids_json IS NOT NULL AND asks_json IS NOT NULL THEN 1 ELSE 0 END), 0) AS valid,
              COALESCE(SUM(CASE WHEN error IS NOT NULL THEN 1 ELSE 0 END), 0) AS errors,
              MIN(CASE WHEN error IS NULL THEN fetched_at END) AS first_at,
              MAX(CASE WHEN error IS NULL THEN fetched_at END) AS last_at
       FROM tick_books`,
    )
    .get() as Record<string, unknown>;
  const trades = runtime.database
    .prepare(
      `SELECT COUNT(*) AS rows,
              MIN(local_received_at) AS first_at,
              MAX(local_received_at) AS last_at
       FROM public_trades`,
    )
    .get() as Record<string, unknown>;
  const tradeEvents = runtime.database
    .prepare('SELECT COUNT(*) AS rows FROM public_trade_stream_events')
    .get() as Record<string, unknown>;
  const markets = runtime.database
    .prepare('SELECT COUNT(*) AS rows FROM active_replay_markets')
    .get() as Record<string, unknown>;
  return {
    base: runtime.plan.base,
    identityKey: runtime.plan.identityKey,
    dbPath: runtime.plan.dbPath,
    books: Number(books.rows ?? 0),
    validBooks: Number(books.valid ?? 0),
    bookErrors: Number(books.errors ?? 0),
    trades: Number(trades.rows ?? 0),
    tradeEvents: Number(tradeEvents.rows ?? 0),
    markets: Number(markets.rows ?? 0),
    firstBookAt: books.first_at === null ? null : Number(books.first_at),
    lastBookAt: books.last_at === null ? null : Number(books.last_at),
    firstTradeAt: trades.first_at === null ? null : Number(trades.first_at),
    lastTradeAt: trades.last_at === null ? null : Number(trades.last_at),
  };
}

async function runRuntime(
  runtime: GroupRuntime,
  durationMs: number,
  signal: AbortSignal,
  clock: () => number,
  log: (event: Record<string, unknown>) => void,
): Promise<ActiveReplayGroupSummary> {
  const startedAt = clock();
  if (runtime.bookTargets.length === 0 || runtime.tradeTargets.length === 0) {
    throw new Error(`${runtime.plan.base}: no active market targets were prepared`);
  }
  const [bookSummary, tradeSummary] = await Promise.all([
    runWsCapture({
      targets: runtime.bookTargets,
      store: runtime.bookStore,
      depth: runtime.plan.depth,
      durationMs,
      signal,
      clock,
      log,
    }),
    runPublicTradeCapture({
      targets: runtime.tradeTargets,
      store: runtime.tradeStore,
      durationMs,
      signal,
      clock,
      log,
    }),
  ]);
  recordEvent(
    runtime,
    {
      event: 'capture_finished',
      details: { bookSummary, tradeSummary },
    },
    clock,
  );
  return {
    selection: runtime.plan,
    sessionId: runtime.sessionId,
    books: bookSummary.booksWritten,
    bookErrors: bookSummary.errorsWritten,
    trades: tradeSummary.tradesWritten,
    tradeEvents: tradeSummary.eventsWritten,
    elapsedMs: Math.max(clock() - startedAt, bookSummary.elapsedMs, tradeSummary.elapsedMs),
    database: databaseSummary(runtime),
  };
}

async function closeRuntime(runtime: GroupRuntime): Promise<void> {
  try {
    runtime.bookStore.close();
  } catch {
    // Persisted rows remain valid.
  }
  for (const adapter of runtime.adapters) {
    try {
      await adapter.close?.();
    } catch {
      // best effort
    }
  }
  for (const exchange of runtime.proExchanges) {
    try {
      await exchange.close();
    } catch {
      // best effort
    }
  }
  runtime.database.close();
}

export async function runActiveReplayCapture(
  options: ActiveReplayCaptureOptions,
): Promise<ActiveReplayCaptureSummary> {
  validateActiveReplayGroups(options.groups);
  const clock = options.clock ?? Date.now;
  const log = options.log ?? (() => undefined);
  const sessionId = options.sessionId ?? randomUUID();
  const preparationStartedAt = clock();
  const controller = new AbortController();
  let stopRequested = false;
  const requestStop = (signal: NodeJS.Signals): void => {
    if (stopRequested) return;
    stopRequested = true;
    log({ event: 'active_replay_stop_requested', signal, sessionId });
    controller.abort();
  };
  const onSigint = (): void => requestStop('SIGINT');
  const onSigterm = (): void => requestStop('SIGTERM');
  process.once('SIGINT', onSigint);
  process.once('SIGTERM', onSigterm);

  const runtimes: GroupRuntime[] = [];
  try {
    for (const plan of options.groups) {
      const runtime = await prepareGroup(plan, sessionId, preparationStartedAt, clock, log);
      runtimes.push(runtime);
    }
    const startedAt = clock();
    for (const runtime of runtimes) {
      runtime.database
        .prepare(
          `UPDATE active_replay_sessions
              SET started_at = ?, planned_end_at = ?, duration_ms = ?
            WHERE session_id = ?`,
        )
        .run(
          startedAt,
          startedAt + runtime.plan.durationMs,
          runtime.plan.durationMs,
          runtime.sessionId,
        );
    }
    log({
      event: 'active_replay_capture_started',
      sessionId,
      pid: process.pid,
      startedAt,
      plannedDurationMs: Math.max(...options.groups.map((group) => group.durationMs)),
      groups: options.groups.map((group) => ({
        base: group.base,
        identityKey: group.identityKey,
        venuePair: group.venuePair,
        dbPath: group.dbPath,
      })),
    });
    const effectiveDurationMs = Math.max(...runtimes.map((runtime) => runtime.plan.durationMs));
    const summaries = await Promise.all(
      runtimes.map((runtime) =>
        runRuntime(runtime, effectiveDurationMs, controller.signal, clock, log),
      ),
    );
    const finishedAt = clock();
    const summary: ActiveReplayCaptureSummary = {
      sessionId,
      startedAt,
      finishedAt,
      plannedDurationMs: effectiveDurationMs,
      pid: process.pid,
      groups: summaries,
    };
    log({ event: 'active_replay_capture_finished', ...summary });
    return summary;
  } finally {
    process.removeListener('SIGINT', onSigint);
    process.removeListener('SIGTERM', onSigterm);
    controller.abort();
    for (const runtime of runtimes) await closeRuntime(runtime);
  }
}

export function writeActiveReplayManifest(
  path: string,
  summary: ActiveReplayCaptureSummary,
  extra: Record<string, unknown> = {},
): void {
  const absolute = resolve(path);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(
    absolute,
    `${JSON.stringify({ ...summary, ...extra, researchOnly: true, privateApiUsed: false }, null, 2)}\n`,
    'utf8',
  );
}

export function isValuationTailSufficient(input: {
  lastFillAt: number;
  lastReferenceBookAt: number;
  captureEndedAt: number;
  minimumTailMs?: number;
  referenceAfterFillMs?: number;
}): boolean {
  const minimumTailMs = input.minimumTailMs ?? 90_000;
  const referenceAfterFillMs = input.referenceAfterFillMs ?? 60_000;
  if (input.lastFillAt >= input.captureEndedAt) return false;
  if (input.lastReferenceBookAt < input.lastFillAt + referenceAfterFillMs) return false;
  return input.captureEndedAt - input.lastFillAt >= minimumTailMs;
}

export interface SharedCapitalOrder {
  orderId: string;
  marketKey: string;
  placedAt: number;
  expiresAt: number;
  notionalUsd: Decimal;
}

export interface SharedCapitalRejection {
  orderId: string;
  marketKey: string;
  placedAt: number;
  reason: 'same_market_overlap' | 'capital_limit';
}

export interface SharedCapitalAllocation {
  selected: SharedCapitalOrder[];
  rejected: SharedCapitalRejection[];
  peakConcurrentNotionalUsd: Decimal;
}

/**
 * Research-only allocation filter. It gives every market at most one active
 * maker queue at a time and caps aggregate outstanding order notional. This is
 * intentionally applied after per-market queue simulation so one market can
 * never consume the same queue depth twice in the portfolio ledger.
 */
export function applySharedCapitalConstraints(
  orders: readonly SharedCapitalOrder[],
  options: { capitalUsd: Decimal; maxActivePerMarket?: number },
): SharedCapitalAllocation {
  if (!options.capitalUsd.isFinite() || options.capitalUsd.lte(0)) {
    throw new Error('capitalUsd must be positive');
  }
  const maxActivePerMarket = options.maxActivePerMarket ?? 1;
  if (!Number.isInteger(maxActivePerMarket) || maxActivePerMarket <= 0) {
    throw new Error('maxActivePerMarket must be a positive integer');
  }
  for (const order of orders) {
    if (!Number.isFinite(order.placedAt) || !Number.isFinite(order.expiresAt)) {
      throw new Error(`${order.orderId}: timestamps must be finite`);
    }
    if (order.expiresAt <= order.placedAt) {
      throw new Error(`${order.orderId}: expiresAt must be after placedAt`);
    }
    if (!order.notionalUsd.isFinite() || order.notionalUsd.lte(0)) {
      throw new Error(`${order.orderId}: notionalUsd must be positive`);
    }
  }

  const sorted = [...orders].sort(
    (left, right) => left.placedAt - right.placedAt || left.orderId.localeCompare(right.orderId),
  );
  let active: SharedCapitalOrder[] = [];
  let peak = new Decimal(0);
  const selected: SharedCapitalOrder[] = [];
  const rejected: SharedCapitalRejection[] = [];
  for (const order of sorted) {
    active = active.filter((candidate) => candidate.expiresAt > order.placedAt);
    const activeForMarket = active.filter(
      (candidate) => candidate.marketKey === order.marketKey,
    ).length;
    if (activeForMarket >= maxActivePerMarket) {
      rejected.push({
        orderId: order.orderId,
        marketKey: order.marketKey,
        placedAt: order.placedAt,
        reason: 'same_market_overlap',
      });
      continue;
    }
    const activeNotional = active.reduce(
      (sum, candidate) => sum.plus(candidate.notionalUsd),
      new Decimal(0),
    );
    if (activeNotional.plus(order.notionalUsd).gt(options.capitalUsd)) {
      rejected.push({
        orderId: order.orderId,
        marketKey: order.marketKey,
        placedAt: order.placedAt,
        reason: 'capital_limit',
      });
      continue;
    }
    selected.push(order);
    active.push(order);
    peak = Decimal.max(peak, activeNotional.plus(order.notionalUsd));
  }
  return { selected, rejected, peakConcurrentNotionalUsd: peak };
}
