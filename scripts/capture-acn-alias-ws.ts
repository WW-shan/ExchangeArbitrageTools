import { mkdirSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { dirname, resolve } from 'node:path';
import { createCexAdapter, createPublicRuntime } from '@arb/venues-cex';
import { WsTickStore, runWsCapture, type WsCaptureTarget } from './lib/ws-tick-capture.js';

function arg(name: string, fallback: string): string {
  const index = process.argv.indexOf(name);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1]! : fallback;
}

async function main(): Promise<void> {
  const dbPath = resolve(arg('--db', 'data/ticks/strict-h/acn-ws-ticks.sqlite'));
  mkdirSync(dirname(dbPath), { recursive: true });
  const database = new DatabaseSync(dbPath);
  database.exec(
    'PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;',
  );
  const store = new WsTickStore({ database, coalesceMs: 250 });
  const targets: WsCaptureTarget[] = [];
  const adapters = [];
  const markets = [];
  const targetsArg = arg('--targets', 'gateio:ACN1/USDT,bitget:ACN/USDT');
  const unifiedSymbol = arg('--symbol', 'ACN/USDT').toUpperCase();
  const canonicalBase = unifiedSymbol.split('/')[0]!;
  for (const entry of targetsArg.split(',')) {
    const [venueId, exchangeSymbol, ...rest] = entry.split(':');
    if (!venueId || !exchangeSymbol || rest.length > 0) {
      throw new Error('--targets must use venue:SYMBOL[,venue:SYMBOL]');
    }
    const adapter = createCexAdapter(venueId, createPublicRuntime(2), {
      readOnly: true,
      proxyUrl: arg('--proxy', 'socks5://127.0.0.1:10808'),
    });
    adapters.push(adapter);
    const market = (await adapter.loadMarkets()).find(
      (item) => item.exchangeSymbol === exchangeSymbol && item.active,
    );
    if (!market) throw new Error(`missing ${venueId} ${exchangeSymbol}`);
    markets.push({ ...market, base: canonicalBase, unifiedSymbol });
    targets.push({
      adapter,
      market: {
        venueId,
        exchangeSymbol,
        unifiedSymbol,
        base: canonicalBase,
        quote: unifiedSymbol.split('/')[1]!,
      },
    });
  }
  try {
    console.log(
      JSON.stringify({ event: 'acn_alias_capture_started', researchOnly: true, db: dbPath }),
    );
    const metadataPath = resolve(
      arg('--market-metadata', 'data/backtests/strict-h/acn-market-metadata.json'),
    );
    mkdirSync(dirname(metadataPath), { recursive: true });
    writeFileSync(
      metadataPath,
      JSON.stringify(
        {
          generatedAt: new Date().toISOString(),
          identity: 'Caller must supply only a previously contract-verified same-asset alias pair.',
          markets,
        },
        (_key, value: unknown) =>
          typeof value === 'object' &&
          value !== null &&
          'toFixed' in value &&
          typeof value.toFixed === 'function'
            ? value.toFixed()
            : value,
        2,
      ),
    );
    const capture = runWsCapture({
      targets,
      store,
      depth: 20,
      durationMs: Number(arg('--duration-ms', '10800000')),
    });
    console.log(JSON.stringify(await capture));
  } finally {
    store.close();
    await Promise.allSettled(
      adapters.map(async (adapter) => {
        const closing = Promise.resolve(adapter.close?.());
        await Promise.race([
          closing,
          new Promise<void>((resolveWait) => {
            const timer = setTimeout(resolveWait, 5000);
            timer.unref();
          }),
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
