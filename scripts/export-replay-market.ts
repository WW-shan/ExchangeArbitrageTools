import { resolve } from 'node:path';
import { exportReplayMarket } from './lib/replay-market-export.js';

function optionValue(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index < 0) return undefined;
  const value = args[index + 1];
  if (value === undefined || value.startsWith('--')) throw new Error(`${name} requires a value`);
  return value;
}

function stringArg(args: readonly string[], name: string, fallback: string): string {
  return optionValue(args, name) ?? fallback;
}

function integerArg(args: readonly string[], name: string, fallback: number): number {
  const raw = optionValue(args, name);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) throw new Error(`${name} must be a positive integer`);
  return value;
}

function parseExchangeSymbols(raw: string | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  if (raw === undefined || raw.trim() === '') return result;
  for (const entry of raw.split(',')) {
    const text = entry.trim();
    if (text === '') continue;
    const equals = text.indexOf('=');
    if (equals <= 0 || equals === text.length - 1) {
      throw new Error(`invalid exchange symbol entry ${text}; expected venue=SYMBOL`);
    }
    const venueId = text.slice(0, equals).trim().toLowerCase();
    const symbol = text
      .slice(equals + 1)
      .trim()
      .toUpperCase();
    if (venueId === '' || symbol === '') throw new Error(`invalid exchange symbol entry ${text}`);
    if (result[venueId] !== undefined)
      throw new Error(`duplicate exchange symbol entry ${venueId}`);
    result[venueId] = symbol;
  }
  return result;
}

function main(): void {
  const args = process.argv.slice(2);
  const sourceDbPath = resolve(
    stringArg(args, '--source-db', 'data/ticks/realtime-discovery-v3-20261202-0020.sqlite'),
  );
  const outDir = resolve(
    stringArg(args, '--out-dir', 'data/backtests/wlfi-maker-queue-20261202/source'),
  );
  const base = stringArg(args, '--base', 'WLFI');
  const quote = stringArg(args, '--quote', 'USDT');
  const venues = stringArg(args, '--venues', 'gateio,bitget')
    .split(',')
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean);
  const exchangeSymbols = parseExchangeSymbols(optionValue(args, '--exchange-symbols'));
  const sessionId = optionValue(args, '--session-id');
  const maxPairSkewMs = integerArg(args, '--max-pair-skew-ms', 5_000);
  const force = args.includes('--force');
  const result = exportReplayMarket({
    sourceDbPath,
    outDir,
    base,
    quote,
    venues,
    exchangeSymbols,
    ...(sessionId === undefined ? {} : { sessionId }),
    maxPairSkewMs,
    force,
  });
  process.stdout.write(
    `${JSON.stringify(
      {
        ticksDbPath: result.ticksDbPath,
        tradesDbPath: result.tradesDbPath,
        manifestPath: result.manifestPath,
        dataMode: result.manifest.dataMode,
        continuousRecording: result.manifest.continuousRecording,
        counts: result.manifest.counts,
        identity: result.manifest.identity,
        coverage: result.manifest.coverage,
        excluded: result.manifest.excluded,
        warnings: result.manifest.warnings,
      },
      null,
      2,
    )}\n`,
  );
}

try {
  main();
} catch (error) {
  console.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
  process.exitCode = 1;
}
