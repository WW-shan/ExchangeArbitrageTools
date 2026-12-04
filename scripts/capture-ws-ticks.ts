import { DatabaseSync } from 'node:sqlite';
import { createCexAdapter, createPublicRuntime, type CexAdapter } from '@arb/venues-cex';
import { loadConfig } from '../apps/scanner/src/config.js';
import {
  buildWsCaptureTargets,
  ensureWsTickDbDirectory,
  resolveWsTickDbPath,
  runWsCapture,
  WsTickStore,
  type WsCaptureTarget,
  type WsTickMarket,
} from './lib/ws-tick-capture.js';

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

function positiveInteger(value: string, label: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${label} must be a positive integer`);
  }
  return parsed;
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

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise<T>((resolvePromise, rejectPromise) => {
    const timer = setTimeout(
      () => rejectPromise(new Error(`${label} timeout ${timeoutMs}ms`)),
      timeoutMs,
    );
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolvePromise(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        rejectPromise(error);
      },
    );
  });
}

function log(event: Record<string, unknown>): void {
  console.log(JSON.stringify(event));
}

function databaseSummary(database: DatabaseSync): Record<string, unknown> {
  const counts = database
    .prepare(
      `SELECT
         COUNT(*) AS total_rows,
         COALESCE(SUM(CASE WHEN error IS NULL AND bids_json IS NOT NULL AND asks_json IS NOT NULL THEN 1 ELSE 0 END), 0) AS valid_books,
         COALESCE(SUM(CASE WHEN error IS NOT NULL THEN 1 ELSE 0 END), 0) AS error_rows,
         COUNT(DISTINCT CASE WHEN error IS NULL THEN unified_symbol END) AS valid_symbols,
         MIN(CASE WHEN error IS NULL THEN fetched_at END) AS first_fetched_at,
         MAX(CASE WHEN error IS NULL THEN fetched_at END) AS last_fetched_at
       FROM tick_books`,
    )
    .get() as Record<string, unknown>;
  const bySource = database
    .prepare(
      `SELECT COALESCE(source, 'null') AS source, COUNT(*) AS rows
       FROM tick_books
       GROUP BY COALESCE(source, 'null')
       ORDER BY source`,
    )
    .all() as Array<Record<string, unknown>>;
  const bySymbol = database
    .prepare(
      `SELECT venue_id, unified_symbol, source, COUNT(*) AS rows,
              MIN(fetched_at) AS first_fetched_at, MAX(fetched_at) AS last_fetched_at
       FROM tick_books
       WHERE error IS NULL AND bids_json IS NOT NULL AND asks_json IS NOT NULL
       GROUP BY venue_id, unified_symbol, source
       ORDER BY venue_id, unified_symbol`,
    )
    .all() as Array<Record<string, unknown>>;
  return { counts, bySource, bySymbol };
}

async function main(): Promise<void> {
  const configPath = arg('--config', process.env.ARB_CONFIG ?? 'config/live-rotation.toml');
  const config = loadConfig(configPath);
  const quote = arg('--quote', config.scanner.quoteCurrency).trim().toUpperCase();
  const venues = [
    ...new Set(
      listArg('--venues', config.scanner.enabledVenues.join(',')).map((value) =>
        value.toLowerCase(),
      ),
    ),
  ];
  const unsupported = venues.filter((venueId) => !['gateio', 'bitget'].includes(venueId));
  if (unsupported.length > 0) {
    throw new Error(`unsupported venue(s): ${unsupported.join(', ')}; use gateio and/or bitget`);
  }
  if (venues.length === 0) throw new Error('--venues must contain at least one venue');
  const bases = parseBases(arg('--bases', config.scanner.baseAssets.join(',')), quote);
  if (bases.length === 0) throw new Error('--bases must contain at least one base');

  const durationMs = nonNegativeInteger(arg('--duration-ms', '0'), '--duration-ms');
  const coalesceMs = positiveInteger(arg('--coalesce-ms', '250'), '--coalesce-ms');
  const depth = positiveInteger(arg('--depth', String(config.scanner.orderBookDepth)), '--depth');
  const requestsPerSecond = positiveInteger(arg('--rps', '2'), '--rps');
  const marketTimeoutMs = positiveInteger(
    arg('--market-timeout-ms', '30000'),
    '--market-timeout-ms',
  );
  const reconnectMinMs = positiveInteger(arg('--reconnect-min-ms', '1000'), '--reconnect-min-ms');
  const reconnectMaxMs = positiveInteger(arg('--reconnect-max-ms', '30000'), '--reconnect-max-ms');
  if (reconnectMaxMs < reconnectMinMs)
    throw new Error('--reconnect-max-ms must be >= --reconnect-min-ms');
  const maxReconnectAttempts = nonNegativeInteger(
    arg('--max-reconnect-attempts', '5'),
    '--max-reconnect-attempts',
  );
  const proxyUrl = arg('--proxy', process.env.ARB_SOCKS_PROXY ?? 'socks5://127.0.0.1:10808');
  const dbPath = resolveWsTickDbPath(arg('--db', 'data/ticks/ws-ticks.sqlite'));
  ensureWsTickDbDirectory(dbPath);

  const database = new DatabaseSync(dbPath);
  database.exec('PRAGMA journal_mode = WAL;');
  database.exec('PRAGMA synchronous = NORMAL;');
  database.exec('PRAGMA busy_timeout = 5000;');
  const store = new WsTickStore({ database, coalesceMs });
  const adapters = new Map<string, CexAdapter>();
  const targets: WsCaptureTarget[] = [];
  let restSuccesses = 0;
  let restFailures = 0;
  const stopping = new AbortController();
  let stopRequested = false;
  const requestStop = (signal: NodeJS.Signals): void => {
    if (stopRequested) return;
    stopRequested = true;
    console.error(`received ${signal}; closing websocket capture`);
    stopping.abort();
  };
  const onSigint = (): void => requestStop('SIGINT');
  const onSigterm = (): void => requestStop('SIGTERM');
  process.once('SIGINT', onSigint);
  process.once('SIGTERM', onSigterm);
  let progressTimer: NodeJS.Timeout | undefined;

  try {
    for (const venueId of venues) {
      const adapter = createCexAdapter(
        venueId,
        createPublicRuntime(requestsPerSecond, undefined, {
          onSuccess: () => {
            restSuccesses += 1;
          },
          onFailure: () => {
            restFailures += 1;
          },
        }),
        { readOnly: true, proxyUrl },
      );
      adapters.set(venueId, adapter);
      const startedAt = Date.now();
      try {
        const markets = await withTimeout(
          adapter.loadMarkets(),
          marketTimeoutMs,
          `${venueId} loadMarkets`,
        );
        const resolved = buildWsCaptureTargets({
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
          store.recordError(missing, new Error('market_not_found'));
        }
        log({
          event: 'venue_markets_loaded',
          venueId,
          markets: markets.length,
          subscriptions: resolved.targets.length,
          missing: resolved.missing.map((market) => market.unifiedSymbol),
          elapsedMs: Date.now() - startedAt,
        });
      } catch (error) {
        const message = errorMessage(error);
        for (const base of bases) {
          const missing: WsTickMarket = {
            venueId,
            exchangeSymbol: `${base}/${quote}`,
            unifiedSymbol: `${base}/${quote}`,
            base,
            quote,
          };
          store.recordError(missing, new Error(`load_markets_failed:${message}`));
        }
        log({ event: 'venue_markets_failed', venueId, error: message });
      }
    }

    const startupRestSuccesses = restSuccesses;
    const startupRestFailures = restFailures;
    log({
      event: 'ws_capture_started',
      config: configPath,
      venues,
      bases,
      quote,
      durationMs,
      coalesceMs,
      depth,
      maxReconnectAttempts,
      db: dbPath,
      proxyUrl,
      targets: targets.length,
      startupRestSuccesses,
      startupRestFailures,
    });
    if (targets.length === 0) throw new Error('no websocket subscriptions were created');

    progressTimer = setInterval(() => {
      log({
        event: 'ws_capture_progress',
        ...store.stats(),
        runtimeRestSuccesses: restSuccesses,
        runtimeRestFailures: restFailures,
      });
    }, 5_000);

    const summary = await runWsCapture({
      targets,
      store,
      depth,
      durationMs,
      signal: stopping.signal,
      reconnectMinMs,
      reconnectMaxMs,
      maxReconnectAttempts,
      log: (event) => log(event),
    });
    const restSuccessDelta = restSuccesses - startupRestSuccesses;
    const restFailureDelta = restFailures - startupRestFailures;
    log({
      event: 'ws_capture_stopped',
      ...summary,
      runtimeRestSuccessesDuringWs: restSuccessDelta,
      runtimeRestFailuresDuringWs: restFailureDelta,
      runtimeRestSuccessesTotal: restSuccesses,
      runtimeRestFailuresTotal: restFailures,
      db: dbPath,
      database: databaseSummary(database),
    });
    if (summary.terminalFailures.length >= targets.length) {
      log({
        event: 'ws_capture_all_subscriptions_terminated',
        terminalFailures: summary.terminalFailures,
      });
      process.exitCode = 1;
    }
  } finally {
    if (progressTimer) clearInterval(progressTimer);
    process.removeListener('SIGINT', onSigint);
    process.removeListener('SIGTERM', onSigterm);
    try {
      store.close();
    } catch (error) {
      console.error(`store close failed: ${errorMessage(error)}`);
    }
    for (const adapter of adapters.values()) {
      try {
        await withTimeout(Promise.resolve(adapter.close?.()), 5000, `${adapter.venueId} close`);
      } catch {
        // Best-effort shutdown. Every flushed book is already committed.
      }
    }
    database.close();
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
