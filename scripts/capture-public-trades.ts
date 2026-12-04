import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { Exchange, Market, Trade } from 'ccxt';
import {
  buildPublicTradeTargets,
  ensurePublicTradeDbDirectory,
  PublicTradeStore,
  resolvePublicTradeDbPath,
  runPublicTradeCapture,
  type PublicTradeCaptureAdapter,
  type PublicTradeMarketMetadata,
  type PublicTradeLike,
  type PublicTradeMarket,
} from './lib/public-trade-capture.js';

type ProTradeExchange = Exchange & {
  watchTrades(symbol: string): Promise<Trade[]>;
};

type ProExchangeConstructor = new (config?: Record<string, unknown>) => ProTradeExchange;

const PRO_ID_ALIASES: Record<string, string> = { gate: 'gate', gateio: 'gate', bitget: 'bitget' };

function arg(name: string, fallback: string): string {
  const index = process.argv.indexOf(name);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1]! : fallback;
}

function listArg(name: string, fallback: string): string[] {
  return arg(name, fallback)
    .split(',')
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean);
}

function nonNegativeInteger(value: string, label: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new Error(`${label} must be a non-negative integer`);
  }
  return parsed;
}

function parseBases(raw: string, quote: string): string[] {
  const bases = raw
    .split(',')
    .map((value) => value.trim().toUpperCase())
    .filter(Boolean)
    .map((value) => {
      const slash = value.indexOf('/');
      if (slash < 0) return value;
      const base = value.slice(0, slash);
      const pairQuote = value.slice(slash + 1);
      if (pairQuote !== quote) throw new Error(`base ${value} does not use quote ${quote}`);
      return base;
    });
  return [...new Set(bases)];
}

function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.length > 2000 ? `${message.slice(0, 2000)}...` : message;
}

function log(event: Record<string, unknown>): void {
  console.log(JSON.stringify(event));
}

async function loadProRegistry(): Promise<Record<string, ProExchangeConstructor>> {
  const imported = await import('ccxt');
  const candidate = (imported as unknown as { default?: unknown }).default ?? imported;
  const registry = (candidate as { pro?: Record<string, ProExchangeConstructor> }).pro;
  return registry ?? {};
}

class CcxtProPublicTradeAdapter implements PublicTradeCaptureAdapter {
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
      // Public capture shutdown is best-effort; trades already persisted remain valid.
    }
  }
}

function createExchange(
  Constructor: ProExchangeConstructor,
  exchangeId: string,
  proxyUrl: string,
): ProTradeExchange {
  return new Constructor({
    enableRateLimit: true,
    timeout: 30_000,
    socksProxy: proxyUrl,
    wsSocksProxy: proxyUrl,
    options: {
      defaultType: 'spot',
      adjustForTimeDifference: exchangeId !== 'bitget',
      ...(exchangeId === 'gate' ? { fetchMarkets: { types: ['spot'] } } : {}),
    },
  });
}

function databaseSummary(database: DatabaseSync): Record<string, unknown> {
  const totals = database
    .prepare(
      `SELECT COUNT(*) AS trades,
              COUNT(DISTINCT venue_id || '|' || exchange_symbol) AS streams,
              MIN(exchange_timestamp) AS first_exchange_timestamp,
              MAX(exchange_timestamp) AS last_exchange_timestamp,
              MIN(local_received_at) AS first_local_received_at,
              MAX(local_received_at) AS last_local_received_at,
              COALESCE(SUM(CASE WHEN aggressor_side IS NULL THEN 1 ELSE 0 END), 0) AS unknown_aggressor_side,
              COALESCE(SUM(CASE WHEN exchange_timestamp IS NULL THEN 1 ELSE 0 END), 0) AS missing_exchange_timestamp
       FROM public_trades`,
    )
    .get() as Record<string, unknown>;
  const byVenue = database
    .prepare(
      `SELECT venue_id, exchange_symbol, COUNT(*) AS trades,
              MIN(exchange_timestamp) AS first_exchange_timestamp,
              MAX(exchange_timestamp) AS last_exchange_timestamp,
              MIN(local_received_at) AS first_local_received_at,
              MAX(local_received_at) AS last_local_received_at
       FROM public_trades
       GROUP BY venue_id, exchange_symbol
       ORDER BY venue_id, exchange_symbol`,
    )
    .all() as Array<Record<string, unknown>>;
  const events = database
    .prepare(
      `SELECT event, COUNT(*) AS count
       FROM public_trade_stream_events
       GROUP BY event
       ORDER BY event`,
    )
    .all() as Array<Record<string, unknown>>;
  return { totals, byVenue, events };
}

async function main(): Promise<void> {
  const venueIds = [
    ...new Set(
      listArg('--venues', 'gateio,bitget').map((venue) => {
        if (venue === 'gate') return 'gateio';
        return venue;
      }),
    ),
  ];
  const unsupported = venueIds.filter((venue) => !PRO_ID_ALIASES[venue]);
  if (unsupported.length > 0) {
    throw new Error(`unsupported venue(s): ${unsupported.join(', ')}; use gateio and/or bitget`);
  }
  if (venueIds.length === 0) throw new Error('--venues must contain at least one venue');
  const quote = arg('--quote', 'USDT').trim().toUpperCase();
  const bases = parseBases(arg('--bases', 'BTC'), quote);
  if (bases.length === 0) throw new Error('--bases must contain at least one base');
  const durationMs = nonNegativeInteger(arg('--duration-ms', '0'), '--duration-ms');
  const maxReconnectAttempts = nonNegativeInteger(
    arg('--max-reconnect-attempts', '5'),
    '--max-reconnect-attempts',
  );
  const proxyUrl = arg('--proxy', process.env.ARB_SOCKS_PROXY ?? 'socks5://127.0.0.1:10808');
  const dbPath = resolvePublicTradeDbPath(arg('--db', 'data/ticks/public-trades.sqlite'));
  ensurePublicTradeDbDirectory(dbPath);
  const sessionId = randomUUID();

  const database = new DatabaseSync(dbPath);
  database.exec('PRAGMA journal_mode = WAL;');
  database.exec('PRAGMA synchronous = NORMAL;');
  database.exec('PRAGMA busy_timeout = 5000;');
  const store = new PublicTradeStore({ database, sessionId });
  store.recordEvent({
    venueId: 'system',
    event: 'session_started',
    details: {
      venues: venueIds,
      bases,
      quote,
      durationMs,
      maxReconnectAttempts,
      dbPath,
      proxyUrl,
    },
    observedAt: Date.now(),
  });

  const registry = await loadProRegistry();
  const exchanges = new Map<string, ProTradeExchange>();
  const targets: Array<{ market: PublicTradeMarket; adapter: PublicTradeCaptureAdapter }> = [];
  const stopping = new AbortController();
  let stopRequested = false;
  const requestStop = (signal: NodeJS.Signals): void => {
    if (stopRequested) return;
    stopRequested = true;
    console.error(`received ${signal}; closing public trade websockets`);
    stopping.abort();
  };
  const onSigint = (): void => requestStop('SIGINT');
  const onSigterm = (): void => requestStop('SIGTERM');
  process.once('SIGINT', onSigint);
  process.once('SIGTERM', onSigterm);

  try {
    for (const venueId of venueIds) {
      const exchangeId = PRO_ID_ALIASES[venueId]!;
      const Constructor = registry[exchangeId];
      if (!Constructor) {
        store.recordEvent({
          venueId,
          event: 'ws_unsupported',
          message: `CCXT Pro does not expose ${exchangeId}`,
          observedAt: Date.now(),
        });
        log({ event: 'venue_ws_unsupported', venueId, exchangeId });
        continue;
      }
      const exchange = createExchange(Constructor, exchangeId, proxyUrl);
      exchanges.set(venueId, exchange);
      if (typeof exchange.watchTrades !== 'function') {
        store.recordEvent({
          venueId,
          event: 'ws_unsupported',
          message: `CCXT Pro ${exchangeId} has no watchTrades`,
          observedAt: Date.now(),
        });
        log({ event: 'venue_ws_unsupported', venueId, exchangeId });
        continue;
      }
      const adapter = new CcxtProPublicTradeAdapter(venueId, exchange);
      try {
        if (typeof exchange.loadProxyModules === 'function') await exchange.loadProxyModules();
        const markets = await adapter.loadMarkets();
        const resolved = buildPublicTradeTargets({
          venueId,
          markets,
          bases,
          quote,
          adapter,
        });
        targets.push(
          ...resolved.targets.map((target) => ({
            ...target,
            market: {
              ...target.market,
              unifiedSymbol:
                target.market.venueId === 'gateio' && target.market.base === 'HOLDSTATION'
                  ? 'HOLD/USDT'
                  : target.market.unifiedSymbol,
            },
          })),
        );
        for (const missing of resolved.missing) {
          store.recordEvent({
            venueId,
            exchangeSymbol: missing.exchangeSymbol,
            unifiedSymbol: missing.unifiedSymbol,
            event: 'market_not_found',
            message: 'spot market not found',
            observedAt: Date.now(),
          });
        }
        store.recordEvent({
          venueId,
          event: 'markets_loaded',
          details: {
            markets: markets.length,
            subscriptions: resolved.targets.length,
            missing: resolved.missing.map((market) => market.unifiedSymbol),
          },
          observedAt: Date.now(),
        });
        log({
          event: 'venue_markets_loaded',
          venueId,
          markets: markets.length,
          subscriptions: resolved.targets.length,
          missing: resolved.missing.map((market) => market.unifiedSymbol),
        });
      } catch (error) {
        const message = errorMessage(error);
        store.recordEvent({
          venueId,
          event: 'load_markets_failed',
          message,
          observedAt: Date.now(),
        });
        log({ event: 'venue_markets_failed', venueId, error: message });
      }
    }

    log({
      event: 'public_trade_capture_started',
      sessionId,
      venues: venueIds,
      bases,
      quote,
      durationMs,
      maxReconnectAttempts,
      db: dbPath,
      proxyUrl,
      targets: targets.length,
      transport: 'ccxt-pro-watchTrades',
      restTradePolling: false,
    });
    if (targets.length === 0)
      throw new Error('no public trade websocket subscriptions were created');

    const summary = await runPublicTradeCapture({
      targets,
      store,
      durationMs,
      signal: stopping.signal,
      maxReconnectAttempts,
      log,
    });
    store.recordEvent({
      venueId: 'system',
      event: 'session_finished',
      details: summary,
      observedAt: Date.now(),
    });
    log({
      event: 'public_trade_capture_completed',
      sessionId,
      summary,
      database: databaseSummary(database),
    });
    if (summary.terminalFailures.length >= targets.length) {
      log({
        event: 'public_trade_capture_all_subscriptions_terminated',
        terminalFailures: summary.terminalFailures,
      });
      process.exitCode = 1;
    }
  } finally {
    process.removeListener('SIGINT', onSigint);
    process.removeListener('SIGTERM', onSigterm);
    stopping.abort();
    for (const exchange of exchanges.values()) {
      try {
        await exchange.close();
      } catch {
        // best-effort public websocket shutdown
      }
    }
    database.close();
  }
}

main().catch((error: unknown) => {
  console.error(
    JSON.stringify({ event: 'public_trade_capture_failed', error: errorMessage(error) }),
  );
  process.exitCode = 1;
});
