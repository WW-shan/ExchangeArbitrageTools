import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import ccxt, { type OrderBook } from 'ccxt';
import { Decimal } from '@arb/core';

type ExchangePro = {
  loadMarkets(): Promise<Record<string, { symbol: string; swap: boolean; active?: boolean }>>;
  watchOrderBook(symbol: string, limit?: number): Promise<OrderBook>;
  close(): Promise<void>;
};

function arg(name: string, fallback: string): string {
  const index = process.argv.indexOf(name);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1]! : fallback;
}

async function main(): Promise<void> {
  const bases = arg('--bases', 'AKE,ARIA')
    .split(',')
    .map((value) => value.trim().toUpperCase())
    .filter(Boolean);
  const durationMs = Number(arg('--duration-ms', '7200000'));
  if (!Number.isInteger(durationMs) || durationMs <= 0) throw new Error('invalid duration');
  const proxy = arg('--proxy', 'socks5://127.0.0.1:10808');
  const dbPath = resolve(arg('--db', 'data/ticks/strict-g/basis.sqlite'));
  mkdirSync(dirname(dbPath), { recursive: true });
  const database = new DatabaseSync(dbPath);
  database.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=5000;');
  const Constructor = ccxt.pro.gate as unknown as new (
    options: Record<string, unknown>,
  ) => ExchangePro;
  const exchange = new Constructor({
    enableRateLimit: true,
    timeout: 30000,
    socksProxy: proxy,
    wsSocksProxy: proxy,
    options: { defaultType: 'spot' },
  });
  const markets = await exchange.loadMarkets();
  const targets = bases.flatMap((base) => {
    const spot = markets[`${base}/USDT`];
    const perp = markets[`${base}/USDT:USDT`];
    if (!spot || spot.swap || spot.active === false) throw new Error(`spot missing ${base}`);
    if (!perp || !perp.swap || perp.active === false) throw new Error(`perp missing ${base}`);
    return [spot, perp];
  });
  database.exec(`CREATE TABLE IF NOT EXISTS basis_books (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    symbol TEXT NOT NULL,
    base TEXT NOT NULL,
    market_type TEXT NOT NULL,
    exchange_timestamp INTEGER,
    received_at INTEGER NOT NULL,
    bids_json TEXT NOT NULL,
    asks_json TEXT NOT NULL
  ); CREATE INDEX IF NOT EXISTS basis_books_symbol_time ON basis_books(symbol,received_at);`);
  const insert = database.prepare(
    'INSERT INTO basis_books(symbol,base,market_type,exchange_timestamp,received_at,bids_json,asks_json) VALUES (?,?,?,?,?,?,?)',
  );
  let books = 0;
  let errors = 0;
  const buckets = new Map<string, number>();
  const stop = new AbortController();
  const shutdown = () => stop.abort();
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  const watchers = targets.map(async (market) => {
    while (!stop.signal.aborted) {
      try {
        const book = await exchange.watchOrderBook(market.symbol, 20);
        const receivedAt = Date.now();
        if (stop.signal.aborted) return;
        const bucket = Math.floor(receivedAt / 250);
        if (buckets.get(market.symbol) === bucket) continue;
        buckets.set(market.symbol, bucket);
        const bids = book.bids
          .slice(0, 20)
          .map((level) => [
            new Decimal(String(level[0])).toFixed(),
            new Decimal(String(level[1])).toFixed(),
          ]);
        const asks = book.asks
          .slice(0, 20)
          .map((level) => [
            new Decimal(String(level[0])).toFixed(),
            new Decimal(String(level[1])).toFixed(),
          ]);
        insert.run(
          market.symbol,
          market.symbol.split('/')[0] ?? '',
          market.swap ? 'perp' : 'spot',
          book.timestamp ?? null,
          receivedAt,
          JSON.stringify(bids),
          JSON.stringify(asks),
        );
        books += 1;
      } catch (error) {
        errors += 1;
        if (!stop.signal.aborted)
          console.error(
            JSON.stringify({
              event: 'basis_stream_error',
              symbol: market.symbol,
              error: error instanceof Error ? error.message : String(error),
            }),
          );
        await new Promise((resolveWait) => setTimeout(resolveWait, 1000));
      }
    }
  });
  const timer = setInterval(
    () =>
      console.log(
        JSON.stringify({ event: 'basis_capture_progress', books, errors, lastAt: Date.now() }),
      ),
    5000,
  );
  const stopTimer = setTimeout(shutdown, durationMs);
  console.log(
    JSON.stringify({
      event: 'basis_capture_started',
      bases,
      targets: targets.map((market) => market.symbol),
      researchOnly: true,
    }),
  );
  await Promise.race([
    Promise.allSettled(watchers),
    new Promise<void>((resolveWait) =>
      stop.signal.addEventListener('abort', () => resolveWait(), { once: true }),
    ),
  ]);
  clearTimeout(stopTimer);
  clearInterval(timer);
  await Promise.race([
    exchange.close(),
    new Promise<void>((resolveWait) => setTimeout(resolveWait, 5000)),
  ]);
  database.close();
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
