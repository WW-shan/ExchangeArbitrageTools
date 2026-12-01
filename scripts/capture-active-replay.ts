import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import {
  readActiveReplaySelection,
  runActiveReplayCapture,
  writeActiveReplayManifest,
} from './lib/active-replay-capture.js';

function arg(name: string, fallback: string): string {
  const index = process.argv.indexOf(name);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1]! : fallback;
}

function positiveInteger(value: string, label: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${label} must be a positive integer`);
  }
  return parsed;
}

function log(event: Record<string, unknown>): void {
  console.log(JSON.stringify(event));
}

async function main(): Promise<void> {
  const selectionPath = resolve(
    arg('--selection', 'data/backtests/active-replay-20261202/selection.json'),
  );
  const outDir = resolve(arg('--out-dir', 'data/ticks'));
  const manifestPath = resolve(
    arg('--manifest', 'data/backtests/active-replay-20261202/capture-session.json'),
  );
  const durationMs = positiveInteger(arg('--duration-ms', '1920000'), '--duration-ms');
  const depth = positiveInteger(arg('--depth', '50'), '--depth');
  const coalesceMs = positiveInteger(arg('--coalesce-ms', '250'), '--coalesce-ms');
  const requestsPerSecond = positiveInteger(arg('--rps', '2'), '--rps');
  const proxyUrl = arg('--proxy', process.env.ARB_SOCKS_PROXY ?? '').trim() || undefined;
  mkdirSync(dirname(manifestPath), { recursive: true });

  const groups = readActiveReplaySelection(selectionPath, {
    outDir,
    durationMs,
    depth,
    coalesceMs,
    requestsPerSecond,
    ...(proxyUrl ? { proxyUrl } : {}),
  });
  const summary = await runActiveReplayCapture({ groups, log });
  writeActiveReplayManifest(manifestPath, summary, {
    selectionPath,
    quote: groups[0]?.quote ?? 'USDT',
    durationRequestedMs: durationMs,
  });
}

main().catch((error: unknown) => {
  console.error(
    JSON.stringify({
      event: 'active_replay_capture_failed',
      error: error instanceof Error ? error.message : String(error),
    }),
  );
  process.exitCode = 1;
});
