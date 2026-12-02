import { readFileSync } from 'node:fs';
import { mkdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { dirname, resolve } from 'node:path';
import { createCexAdapter, createPublicRuntime } from '@arb/venues-cex';
import {
  WsTickStore,
  runWsCapture,
  type WsCaptureTarget,
  type WsTickMarket,
} from './lib/ws-tick-capture.js';

function arg(name: string, fallback: string): string {
  const index = process.argv.indexOf(name);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1]! : fallback;
}

async function main(): Promise<void> {
  const venueId = arg('--venue', 'gateio').toLowerCase();
  if (venueId !== 'gateio') throw new Error('this research collector currently supports gateio');
  const symbols = [
    ...new Set(
      arg('--symbols', 'ETH/BTC,ETH/USDT,BTC/USDT')
        .split(',')
        .map((value) => value.trim().toUpperCase())
        .filter(Boolean),
    ),
  ];
  const durationMs = Number(arg('--duration-ms', '7200000'));
  if (!Number.isInteger(durationMs) || durationMs <= 0) throw new Error('invalid duration');
  const proxyUrl = arg('--proxy', 'socks5://127.0.0.1:10808');
  const marketTypes = arg('--market-types', 'spot')
    .split(',')
    .map((value) => value.trim());
  const adapters = marketTypes.map((value) =>
    createCexAdapter(venueId, createPublicRuntime(2), {
      readOnly: true,
      marketType: value === 'perp' ? 'perp' : 'spot',
      proxyUrl,
    }),
  );
  const marketPairs = await Promise.all(
    adapters.map(async (adapter, index) => ({
      adapter,
      marketType: marketTypes[index],
      metadata: await adapter.loadMarkets(),
    })),
  );
  const dbPath = resolve(arg('--db', 'data/ticks/strict-f/cross-quote.sqlite'));
  mkdirSync(dirname(dbPath), { recursive: true });
  const database = new DatabaseSync(dbPath);
  database.exec(
    'PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;',
  );
  const store = new WsTickStore({ database, coalesceMs: 250 });
  const targets: WsCaptureTarget[] = [];
  for (const symbol of symbols) {
    const pair = marketPairs.find(({ metadata }) =>
      metadata.some(
        (item) => (item.unifiedSymbol === symbol || item.exchangeSymbol === symbol) && item.active,
      ),
    );
    const market = pair?.metadata.find((item) => item.unifiedSymbol === symbol && item.active);
    if (!market) throw new Error(`market not found or inactive: ${symbol}`);
    const tickMarket: WsTickMarket = {
      venueId,
      exchangeSymbol: market.exchangeSymbol,
      unifiedSymbol:
        pair!.marketType === 'perp' && symbol.endsWith('/USDT')
          ? `${symbol}:USDT`
          : market.unifiedSymbol,
      base: market.base,
      quote: market.quote,
    };
    targets.push({ market: tickMarket, adapter: pair!.adapter });
  }
  console.log(
    JSON.stringify({
      event: 'cross_quote_capture_started',
      venueId,
      symbols,
      durationMs,
      researchOnly: true,
    }),
  );
  const controller = new AbortController();
  process.once('SIGINT', () => controller.abort());
  process.once('SIGTERM', () => controller.abort());
  const timer = setInterval(
    () => console.log(JSON.stringify({ event: 'cross_quote_progress', ...store.stats() })),
    5000,
  );
  try {
    console.log(
      JSON.stringify(
        await runWsCapture({ targets, store, depth: 20, durationMs, signal: controller.signal }),
      ),
    );
  } finally {
    clearInterval(timer);
    store.close();
    await Promise.allSettled(
      adapters.map(async (adapter) => {
        await Promise.race([
          Promise.resolve(adapter.close?.()),
          new Promise<void>((resolveWait) => setTimeout(resolveWait, 5000)),
        ]);
      }),
    );
    database.close();
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
