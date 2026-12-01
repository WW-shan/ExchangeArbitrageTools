import { DatabaseSync } from 'node:sqlite';
import { Decimal } from '@arb/core';
import { createCexAdapter, createPublicRuntime } from '@arb/venues-cex';
import {
  DEFAULT_ACTIVITY_PIN_COUNT,
  DEFAULT_ACTIVITY_PIN_TTL_MS,
  DEFAULT_ACTIVITY_SHORT_EPISODE_MS,
  DEFAULT_ACTIVITY_WINDOW_MS,
  DEFAULT_DEPTH,
  DEFAULT_EPISODE_GAP_MS,
  DEFAULT_EPISODE_PERSISTENT_MS,
  DEFAULT_EVALUATION_THROTTLE_MS,
  DEFAULT_EVENT_COOLDOWN_MS,
  DEFAULT_MAX_BOOK_AGE_MS,
  DEFAULT_MAX_PAIR_SKEW_MS,
  DEFAULT_MAX_TOTAL_SUBSCRIPTIONS,
  DEFAULT_MAX_VOLUME_USD,
  DEFAULT_MIN_VOLUME_USD,
  DEFAULT_REALTIME_DB_PATH,
  DEFAULT_REALTIME_JSONL_PATH,
  DEFAULT_RESELECT_INTERVAL_MS,
  DEFAULT_TOP_PER_VENUE,
  DEFAULT_TRADE_NEARBY_WINDOW_MS,
  REALTIME_WS_VENUE_IDS,
  RealtimeCandidateStore,
  ensureRealtimeCandidateDirectories,
  runRealtimeCandidateDiscovery,
  type RealtimeDiscoveryAdapter,
  type RealtimeHostVenue,
} from './lib/realtime-candidate-discovery.js';
import { PublicTradeStore } from './lib/public-trade-capture.js';
import { RealtimeTradeStreamManager } from './lib/realtime-trade-stream.js';

function arg(name: string, fallback: string): string {
  const index = process.argv.indexOf(name);
  const value = index >= 0 ? process.argv[index + 1] : undefined;
  return value && !value.startsWith('--') ? value : fallback;
}

function listArg(name: string, fallback: string): string[] {
  return [
    ...new Set(
      arg(name, fallback)
        .split(',')
        .map((value) => value.trim().toLowerCase())
        .filter(Boolean),
    ),
  ];
}

function upperListArg(name: string, fallback: string): string[] {
  return [
    ...new Set(
      arg(name, fallback)
        .split(',')
        .map((value) => value.trim().toUpperCase())
        .filter(Boolean),
    ),
  ];
}

function integerArg(name: string, fallback: number, minimum = 0): number {
  const value = Number(arg(name, String(fallback)));
  if (!Number.isInteger(value) || value < minimum) {
    throw new Error(`${name} must be an integer >= ${minimum}`);
  }
  return value;
}

function decimalArg(name: string, fallback: string): string {
  const value = arg(name, fallback);
  if (!/^[0-9]+(?:\.[0-9]+)?$/.test(value)) throw new Error(`${name} must be a decimal`);
  return value;
}

function feeOverrideArg(raw: string): Record<string, Decimal> {
  const result: Record<string, Decimal> = {};
  if (raw.trim() === '') return result;
  for (const entry of raw.split(',')) {
    const [venueId, value, ...rest] = entry.split('=');
    if (!venueId || !value || rest.length > 0) {
      throw new Error('--taker-fee-bps must use venue=bps[,venue=bps]');
    }
    const fee = new Decimal(value.trim());
    if (!fee.isFinite() || fee.lt(0)) throw new Error(`invalid taker fee for ${venueId}`);
    result[venueId.trim().toLowerCase()] = fee;
  }
  return result;
}

function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.length > 2_000 ? `${message.slice(0, 2_000)}...` : message;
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

async function main(): Promise<void> {
  if (process.argv.includes('--help')) {
    console.log(`Usage: npx tsx scripts/discover-realtime-candidates.ts [options]
  --venues gateio,bitget,kucoin   Venues to inspect (others are recorded as ws_unsupported)
  --top-per-venue 15              Max selected symbols per venue
  --max-total 60                  Max WebSocket subscriptions
  --min-volume-usd 1000          Minimum ticker quote volume
  --max-volume-usd 20000000      Maximum ticker quote volume
  --priority-bases ''             Optional explicit priority bases; empty by default
  --rotation-start 0              Rotation offset for bounded group coverage
  --reselect-ms 60000             REST ticker reselection interval
  --eval-ms 1000                  Event-driven evaluation throttle
  --max-pair-skew-ms 1500         Max receivedAt skew for a book pair
  --max-book-age-ms 5000          Max local book age at evaluation
  --cooldown-ms 0                 Storage de-duplication window only
  --episode-gap-ms 10000          Data-gap bound before episode continuity is UNKNOWN
  --episode-persistent-ms 30000   Duration threshold for transient vs persistent reporting
  --trade-nearby-window-ms 2000   +/- window for persisted nearby trade context
  --trade-first-batch-timeout-ms 20000  First public trade batch timeout; timeout = UNKNOWN
  --min-net-bps 0                 Minimum simulated 5 USDT net bps
  --taker-fee-bps ''              Per-venue taker fee bps, e.g. gateio=2.97,bitget=2
  --activity-pin-count 0          Bounded activity-pin residency slots (0 keeps v3 rotation)
  --activity-window-ms 180000     Window for real WS trade activity counts
  --activity-pin-ttl-ms 240000    Residency TTL after the last real WS trade
  --activity-short-episode-ms 30000  Short-episode bonus threshold
  --depth 20                      WebSocket book depth
  --rps 2                         Public REST requests/second
  --duration-ms 0                 Run time; 0 means until SIGINT
  --db data/ticks/realtime-candidates.sqlite
  --jsonl data/ticks/realtime-candidates.jsonl
  --proxy socks5://127.0.0.1:10808`);
    return;
  }

  const venues = listArg('--venues', 'gateio,bitget,kucoin');
  if (venues.length === 0) throw new Error('--venues must contain at least one venue');
  const topPerVenue = integerArg('--top-per-venue', DEFAULT_TOP_PER_VENUE, 1);
  const maxTotal = integerArg('--max-total', DEFAULT_MAX_TOTAL_SUBSCRIPTIONS, 1);
  const minVolumeUsd = new Decimal(
    decimalArg('--min-volume-usd', DEFAULT_MIN_VOLUME_USD.toFixed()),
  );
  const maxVolumeUsd = new Decimal(
    decimalArg('--max-volume-usd', DEFAULT_MAX_VOLUME_USD.toFixed()),
  );
  const priorityBases = upperListArg('--priority-bases', '');
  const rotationStart = integerArg('--rotation-start', 0, 0);
  const reselectMs = integerArg('--reselect-ms', DEFAULT_RESELECT_INTERVAL_MS, 1);
  const evalMs = integerArg('--eval-ms', DEFAULT_EVALUATION_THROTTLE_MS, 1);
  const maxPairSkewMs = integerArg('--max-pair-skew-ms', DEFAULT_MAX_PAIR_SKEW_MS, 0);
  const maxBookAgeMs = integerArg('--max-book-age-ms', DEFAULT_MAX_BOOK_AGE_MS, 0);
  const cooldownMs = integerArg('--cooldown-ms', DEFAULT_EVENT_COOLDOWN_MS, 0);
  const minNetBps = decimalArg('--min-net-bps', '0');
  const episodeGapMs = integerArg('--episode-gap-ms', DEFAULT_EPISODE_GAP_MS, 0);
  const episodePersistentMs = integerArg(
    '--episode-persistent-ms',
    DEFAULT_EPISODE_PERSISTENT_MS,
    1,
  );
  const tradeNearbyWindowMs = integerArg(
    '--trade-nearby-window-ms',
    DEFAULT_TRADE_NEARBY_WINDOW_MS,
    1,
  );
  const tradeFirstBatchTimeoutMs = integerArg('--trade-first-batch-timeout-ms', 20_000, 1);
  const tradeReconnectMinMs = integerArg('--trade-reconnect-min-ms', 1_000, 10);
  const tradeReconnectMaxMs = integerArg('--trade-reconnect-max-ms', 30_000, tradeReconnectMinMs);
  const takerFeeOverrides = feeOverrideArg(arg('--taker-fee-bps', ''));
  const activityPinCount = integerArg('--activity-pin-count', DEFAULT_ACTIVITY_PIN_COUNT, 0);
  const activityWindowMs = integerArg('--activity-window-ms', DEFAULT_ACTIVITY_WINDOW_MS, 1);
  const activityPinTtlMs = integerArg('--activity-pin-ttl-ms', DEFAULT_ACTIVITY_PIN_TTL_MS, 1);
  const activityShortEpisodeMs = integerArg(
    '--activity-short-episode-ms',
    DEFAULT_ACTIVITY_SHORT_EPISODE_MS,
    1,
  );
  const depth = integerArg('--depth', DEFAULT_DEPTH, 1);
  const rps = integerArg('--rps', 2, 1);
  const durationMs = integerArg('--duration-ms', 0, 0);
  const marketTimeoutMs = integerArg('--market-timeout-ms', 30_000, 1);
  const proxyUrl = arg('--proxy', process.env.ARB_SOCKS_PROXY ?? 'socks5://127.0.0.1:10808');
  if (/^socks/i.test(proxyUrl) && !process.env.ARB_SOCKS_PROXY) {
    process.env.ARB_SOCKS_PROXY = proxyUrl;
  }
  const dbPath = arg('--db', DEFAULT_REALTIME_DB_PATH);
  const jsonlPath = arg('--jsonl', DEFAULT_REALTIME_JSONL_PATH);
  ensureRealtimeCandidateDirectories(dbPath, jsonlPath);

  const database = new DatabaseSync(dbPath);
  database.exec('PRAGMA journal_mode = WAL;');
  database.exec('PRAGMA synchronous = NORMAL;');
  database.exec('PRAGMA busy_timeout = 5000;');
  const store = new RealtimeCandidateStore({ database, jsonlPath });
  const publicTradeStore = new PublicTradeStore({
    database,
    sessionId: store.sessionId,
  });
  const tradeStream = new RealtimeTradeStreamManager({
    database,
    store: publicTradeStore,
    proxyUrl,
    firstBatchTimeoutMs: tradeFirstBatchTimeoutMs,
    reconnectMinMs: tradeReconnectMinMs,
    reconnectMaxMs: tradeReconnectMaxMs,
    log,
  });
  let restSuccesses = 0;
  let restFailures = 0;
  const adapters = new Map<string, ReturnType<typeof createCexAdapter>>();
  const hosts: RealtimeHostVenue[] = [];
  const stopping = new AbortController();
  const stop = (signal: string): void => {
    if (stopping.signal.aborted) return;
    console.error(`received ${signal}; stopping realtime discovery`);
    stopping.abort();
  };
  const onSigint = (): void => stop('SIGINT');
  const onSigterm = (): void => stop('SIGTERM');
  process.once('SIGINT', onSigint);
  process.once('SIGTERM', onSigterm);

  try {
    for (const venueId of venues) {
      if (!REALTIME_WS_VENUE_IDS.includes(venueId as (typeof REALTIME_WS_VENUE_IDS)[number])) {
        store.recordWsUnsupported(
          venueId,
          `venue ${venueId} is outside the explicit WebSocket allowlist`,
        );
        continue;
      }
      const adapter = createCexAdapter(
        venueId,
        createPublicRuntime(rps, undefined, {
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
        const currencies = await withTimeout(
          adapter.fetchCurrencies?.() ?? Promise.resolve([]),
          marketTimeoutMs,
          `${venueId} fetchCurrencies`,
        );
        hosts.push({
          venueId,
          adapter: adapter as RealtimeDiscoveryAdapter,
          markets,
          currencies,
          wsSupported: true,
        });
        log({
          event: 'venue_loaded',
          venueId,
          markets: markets.length,
          currencies: currencies.length,
          elapsedMs: Date.now() - startedAt,
        });
      } catch (error) {
        log({ event: 'venue_load_failed', venueId, error: errorMessage(error) });
      }
    }

    if (hosts.length === 0) throw new Error('no WebSocket-capable venue loaded');
    log({
      event: 'realtime_discovery_started',
      venues: hosts.map((host) => host.venueId),
      unsupported: venues.filter(
        (venueId) =>
          !REALTIME_WS_VENUE_IDS.includes(venueId as (typeof REALTIME_WS_VENUE_IDS)[number]),
      ),
      durationMs,
      topPerVenue,
      maxTotal,
      minVolumeUsd: minVolumeUsd.toFixed(),
      maxVolumeUsd: maxVolumeUsd.toFixed(),
      priorityBases,
      rotationStart,
      reselectMs,
      evalMs,
      maxPairSkewMs,
      maxBookAgeMs,
      cooldownMs,
      episodeGapMs,
      episodePersistentMs,
      tradeNearbyWindowMs,
      tradeFirstBatchTimeoutMs,
      tradeReconnectMinMs,
      tradeReconnectMaxMs,
      minNetBps,
      takerFeeBps: Object.fromEntries(
        Object.entries(takerFeeOverrides).map(([venueId, fee]) => [venueId, fee.toFixed()]),
      ),
      depth,
      dbPath,
      jsonlPath,
      proxyUrl,
      ...(activityPinCount > 0
        ? {
            activityPinCount,
            activityWindowMs,
            activityPinTtlMs,
            activityShortEpisodeMs,
          }
        : {}),
    });

    const summary = await runRealtimeCandidateDiscovery({
      venues: hosts,
      store,
      activityDatabase: database,
      activityPinCount,
      activityWindowMs,
      activityPinTtlMs,
      activityShortEpisodeMs,
      topPerVenue,
      maxTotalSubscriptions: maxTotal,
      minVolumeUsd,
      maxVolumeUsd,
      priorityBases,
      rotationStart,
      feeOverrides: takerFeeOverrides,
      reselectIntervalMs: reselectMs,
      evaluationThrottleMs: evalMs,
      maxPairSkewMs,
      maxBookAgeMs,
      eventCooldownMs: cooldownMs,
      episodeGapMs,
      episodePersistentMs,
      tradeNearbyWindowMs,
      tradeStream,
      depth,
      durationMs,
      signal: stopping.signal,
      minNetBps: new Decimal(minNetBps),
      log,
    });
    log({
      event: 'realtime_discovery_stopped',
      ...summary,
      database: store.stats(),
      publicTrades: publicTradeStore.stats(),
      tradeDatabase: tradeStream.databaseSummary(),
      restSuccesses,
      restFailures,
    });
  } finally {
    process.removeListener('SIGINT', onSigint);
    process.removeListener('SIGTERM', onSigterm);
    for (const adapter of adapters.values()) {
      try {
        await withTimeout(Promise.resolve(adapter.close?.()), 5_000, `${adapter.venueId} close`);
      } catch {
        // Best effort shutdown.
      }
    }
    database.close();
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
