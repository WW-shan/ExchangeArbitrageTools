import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createCexAdapter, createPublicRuntime, type CexAdapter } from '@arb/venues-cex';
import { loadConfig } from '../apps/scanner/src/config.js';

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

const TICK_BOOKS_SCHEMA = `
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

interface CaptureTarget {
  venueId: string;
  base: string;
  quote: string;
  unifiedSymbol: string;
  exchangeSymbol: string;
  adapter: CexAdapter | undefined;
  setupError: string | undefined;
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

function insertTickBatch(
  db: DatabaseSync,
  statement: ReturnType<DatabaseSync['prepare']>,
  rows: readonly TickBookInsert[],
): void {
  db.exec('BEGIN IMMEDIATE');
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
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

async function captureTarget(
  target: CaptureTarget,
  tickId: string,
  createdAt: number,
  depth: number,
  timeoutMs: number,
): Promise<TickBookInsert> {
  if (target.setupError || !target.adapter) {
    const now = Date.now();
    return {
      tickId,
      venueId: target.venueId,
      exchangeSymbol: target.exchangeSymbol,
      unifiedSymbol: target.unifiedSymbol,
      base: target.base,
      quote: target.quote,
      fetchedAt: now,
      receivedAt: now,
      exchangeTimestamp: null,
      sequence: null,
      bidsJson: null,
      asksJson: null,
      source: null,
      latencyMs: 0,
      error: target.setupError ?? 'adapter_not_available',
      createdAt,
    };
  }

  const startedAt = Date.now();
  try {
    const book = await withTimeout(
      target.adapter.fetchOrderBook(target.exchangeSymbol, depth),
      timeoutMs,
      `${target.venueId} ${target.exchangeSymbol}`,
    );
    const receivedAt = book.receivedAt ?? Date.now();
    return {
      tickId,
      venueId: target.venueId,
      exchangeSymbol: target.exchangeSymbol,
      unifiedSymbol: target.unifiedSymbol,
      base: target.base,
      quote: target.quote,
      fetchedAt: book.fetchedAt,
      receivedAt,
      exchangeTimestamp: book.exchangeTimestamp ?? null,
      sequence: book.sequence ?? null,
      bidsJson: JSON.stringify(
        book.bids.map((level) => [level.price.toFixed(), level.amount.toFixed()]),
      ),
      asksJson: JSON.stringify(
        book.asks.map((level) => [level.price.toFixed(), level.amount.toFixed()]),
      ),
      source: book.source,
      latencyMs: Math.max(0, receivedAt - startedAt),
      error: null,
      createdAt,
    };
  } catch (error) {
    const now = Date.now();
    return {
      tickId,
      venueId: target.venueId,
      exchangeSymbol: target.exchangeSymbol,
      unifiedSymbol: target.unifiedSymbol,
      base: target.base,
      quote: target.quote,
      fetchedAt: now,
      receivedAt: now,
      exchangeTimestamp: null,
      sequence: null,
      bidsJson: null,
      asksJson: null,
      source: null,
      latencyMs: Math.max(0, now - startedAt),
      error: errorMessage(error),
      createdAt,
    };
  }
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
      if (pairQuote !== quote) {
        throw new Error(`base ${value} does not use quote ${quote}`);
      }
      return base;
    });
  return [...new Set(bases)];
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
  const bases = parseBases(arg('--bases', config.scanner.baseAssets.join(',')), quote);
  if (venues.length === 0) throw new Error('--venues must contain at least one venue');
  if (bases.length === 0) throw new Error('--bases must contain at least one base');
  const durationMs = nonNegativeInteger(arg('--duration-ms', '0'), '--duration-ms');
  const intervalMs = positiveInteger(arg('--interval-ms', '250'), '--interval-ms');
  const depth = positiveInteger(arg('--depth', '10'), '--depth');
  const timeoutMs = positiveInteger(arg('--timeout-ms', '15000'), '--timeout-ms');
  const proxyUrl = arg('--proxy', process.env.ARB_SOCKS_PROXY ?? '');
  const defaultRps = Math.max(1, Math.ceil((bases.length * 1000) / intervalMs) + 1);
  const requestsPerSecond = positiveInteger(arg('--rps', String(defaultRps)), '--rps');
  const dbPath = arg('--db', 'data/ticks/backtest-ticks.sqlite');
  const resolvedDbPath = dbPath === ':memory:' ? dbPath : resolve(dbPath);
  if (resolvedDbPath !== ':memory:') mkdirSync(dirname(resolvedDbPath), { recursive: true });

  const db = new DatabaseSync(resolvedDbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA synchronous = NORMAL;');
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec(TICK_BOOKS_SCHEMA);
  const insert = db.prepare(`
    INSERT INTO tick_books(
      tick_id, venue_id, exchange_symbol, unified_symbol, base, quote, fetched_at,
      received_at, exchange_timestamp, sequence, bids_json, asks_json, source,
      latency_ms, error, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const adapters = new Map<string, CexAdapter>();
  const targets: CaptureTarget[] = [];
  let stopping = false;
  let wakeSleep: (() => void) | undefined;
  const requestStop = (signal: NodeJS.Signals): void => {
    if (stopping) return;
    stopping = true;
    console.error(`received ${signal}; finishing current tick before shutdown`);
    wakeSleep?.();
  };
  const onSigint = (): void => requestStop('SIGINT');
  const onSigterm = (): void => requestStop('SIGTERM');
  process.once('SIGINT', onSigint);
  process.once('SIGTERM', onSigterm);
  const sleep = (ms: number): Promise<void> =>
    new Promise((resolveSleep) => {
      const timer = setTimeout(() => {
        wakeSleep = undefined;
        resolveSleep();
      }, ms);
      wakeSleep = () => {
        clearTimeout(timer);
        wakeSleep = undefined;
        resolveSleep();
      };
    });

  try {
    for (const venueId of venues) {
      const adapter = createCexAdapter(venueId, createPublicRuntime(requestsPerSecond), {
        readOnly: true,
        ...(proxyUrl ? { proxyUrl } : {}),
      });
      adapters.set(venueId, adapter);
      let markets: Awaited<ReturnType<CexAdapter['loadMarkets']>> = [];
      let marketError: string | undefined;
      try {
        markets = await adapter.loadMarkets();
      } catch (error) {
        marketError = errorMessage(error);
      }
      for (const base of bases) {
        const market = markets.find(
          (candidate) =>
            candidate.active &&
            candidate.base.trim().toUpperCase() === base &&
            candidate.quote.trim().toUpperCase() === quote,
        );
        if (!market) {
          targets.push({
            venueId,
            base,
            quote,
            unifiedSymbol: `${base}/${quote}`,
            exchangeSymbol: `${base}/${quote}`,
            adapter,
            setupError: marketError ?? `market_not_found:${base}/${quote}`,
          });
          continue;
        }
        targets.push({
          venueId,
          base,
          quote,
          unifiedSymbol: market.unifiedSymbol,
          exchangeSymbol: market.exchangeSymbol,
          adapter,
          setupError: marketError,
        });
      }
    }

    const startedAt = Date.now();
    let nextTickAt = startedAt;
    let tickCount = 0;
    console.log(
      JSON.stringify({
        event: 'capture_started',
        config: configPath,
        venues,
        bases,
        quote,
        durationMs,
        intervalMs,
        depth,
        db: resolvedDbPath,
        targets: targets.length,
      }),
    );
    while (!stopping && (durationMs === 0 || Date.now() - startedAt < durationMs)) {
      const tickId = randomUUID();
      const createdAt = Date.now();
      const rows = await Promise.all(
        targets.map((target) => captureTarget(target, tickId, createdAt, depth, timeoutMs)),
      );
      insertTickBatch(db, insert, rows);
      tickCount += 1;
      const errorCount = rows.filter((row) => row.error !== null).length;
      console.log(
        `${new Date().toISOString()} tick=${tickId} rows=${rows.length} errors=${errorCount}`,
      );
      nextTickAt += intervalMs;
      const waitMs = nextTickAt - Date.now();
      if (waitMs > 0) {
        await sleep(waitMs);
      } else {
        nextTickAt = Date.now();
      }
    }
    console.log(JSON.stringify({ event: 'capture_stopped', ticks: tickCount, db: resolvedDbPath }));
  } finally {
    process.removeListener('SIGINT', onSigint);
    process.removeListener('SIGTERM', onSigterm);
    for (const adapter of adapters.values()) {
      try {
        await withTimeout(Promise.resolve(adapter.close?.()), 5000, `${adapter.venueId} close`);
      } catch {
        // Best-effort shutdown: capture data already committed for this tick.
      }
    }
    db.close();
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
