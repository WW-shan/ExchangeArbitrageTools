import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, extname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  Decimal,
  normalizeBookForMarket,
  type MarketMetadata,
  type OrderBookSnapshot,
} from '@arb/core';
import { createCexAdapter, createPublicRuntime, type CexAdapter } from '@arb/venues-cex';
import {
  buildCandidateObservation,
  buildCandidateObservationError,
  buildCandidatePool,
  CandidatePoolStore,
  extractCandidateRows,
  extractGeneratedAt,
  summarizeCandidateEpisodes,
  type CandidateObservation,
  type CandidateObservationError,
  type CandidatePoolCycleRecord,
  type CandidatePoolEntry,
  type CandidatePoolRunStart,
  type CandidateSource,
  type EpisodeObservationInput,
} from './lib/candidate-pool.js';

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

function positiveDecimal(value: string, label: string): Decimal {
  const parsed = new Decimal(value);
  if (!parsed.isFinite() || parsed.lte(0)) throw new Error(`${label} must be positive`);
  return parsed;
}

function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.length > 2000 ? `${message.slice(0, 2000)}...` : message;
}

function log(event: Record<string, unknown>): void {
  console.log(JSON.stringify(event));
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

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

function parseFeeOverrides(raw: string): Map<string, Decimal> {
  const result = new Map<string, Decimal>();
  for (const pair of raw
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean)) {
    const separator = pair.indexOf('=');
    if (separator <= 0) throw new Error(`invalid --fee-bps entry: ${pair}`);
    const venueId = pair.slice(0, separator).trim().toLowerCase();
    const fee = positiveDecimal(pair.slice(separator + 1).trim(), `fee for ${venueId}`);
    result.set(venueId, fee);
  }
  return result;
}

function loadCandidateSources(paths: readonly string[]): CandidateSource[] {
  return paths.map((path) => {
    const absolute = resolve(path);
    const document = JSON.parse(readFileSync(absolute, 'utf8')) as unknown;
    return {
      path: absolute,
      generatedAt: extractGeneratedAt(document),
      rows: extractCandidateRows(document),
    };
  });
}

interface ResolvedCandidate {
  entry: CandidatePoolEntry;
  buyMarket: MarketMetadata | undefined;
  sellMarket: MarketMetadata | undefined;
}

interface CandidatePoolSink {
  recordRunStart(input: CandidatePoolRunStart): void;
  recordCycle(input: CandidatePoolCycleRecord): void;
  recordObservation(runId: string, observation: CandidateObservation): void;
  recordError(runId: string, observation: CandidateObservationError): void;
  finalizeRun(runId: string, status: string, finishedAt: number): void;
}

class JsonlCandidatePoolSink implements CandidatePoolSink {
  readonly #path: string;

  constructor(path: string) {
    this.#path = path;
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, '');
  }

  #append(record: Record<string, unknown>): void {
    appendFileSync(this.#path, `${JSON.stringify(record)}\n`);
  }

  recordRunStart(input: CandidatePoolRunStart): void {
    this.#append({
      type: 'run_started',
      runId: input.runId,
      startedAt: input.startedAt,
      entries: input.entries,
      config: input.config,
    });
  }

  recordCycle(input: CandidatePoolCycleRecord): void {
    this.#append({ type: 'cycle', ...input });
  }

  recordObservation(runId: string, observation: CandidateObservation): void {
    this.#append({ runId, ...observation });
  }

  recordError(runId: string, observation: CandidateObservationError): void {
    this.#append({ runId, ...observation });
  }

  finalizeRun(runId: string, status: string, finishedAt: number): void {
    this.#append({ type: 'run_finished', runId, status, finishedAt });
  }
}

interface VenueRuntime {
  venueId: string;
  adapter: CexAdapter | undefined;
  markets: Map<string, MarketMetadata>;
  error: string | undefined;
}

function marketLookupKey(venueId: string, symbol: string): string {
  return `${venueId}|${symbol.trim().toUpperCase()}`;
}

async function loadVenueRuntime(
  venueId: string,
  options: {
    proxyUrl: string | undefined;
    requestsPerSecond: number;
    timeoutMs: number;
  },
): Promise<VenueRuntime> {
  let adapter: CexAdapter | undefined;
  const startedAt = Date.now();
  try {
    adapter = createCexAdapter(venueId, createPublicRuntime(options.requestsPerSecond), {
      readOnly: true,
      marketType: 'spot',
      ...(options.proxyUrl ? { proxyUrl: options.proxyUrl } : {}),
    });
    const markets = await withTimeout(
      adapter.loadMarkets(),
      options.timeoutMs,
      `${venueId} loadMarkets`,
    );
    const bySymbol = new Map<string, MarketMetadata>();
    for (const market of markets) {
      bySymbol.set(marketLookupKey(venueId, market.exchangeSymbol), market);
      bySymbol.set(marketLookupKey(venueId, market.unifiedSymbol), market);
    }
    log({
      event: 'venue_ready',
      venueId,
      markets: markets.length,
      elapsedMs: Date.now() - startedAt,
    });
    return { venueId, adapter, markets: bySymbol, error: undefined };
  } catch (error) {
    const message = errorMessage(error);
    log({ event: 'venue_failed', venueId, error: message, elapsedMs: Date.now() - startedAt });
    if (adapter) {
      try {
        await withTimeout(Promise.resolve(adapter.close?.()), 3000, `${venueId} close`);
      } catch {
        // Best effort after a failed market load.
      }
    }
    return { venueId, adapter: undefined, markets: new Map(), error: message };
  }
}

function resolveCandidates(
  entries: readonly CandidatePoolEntry[],
  venues: ReadonlyMap<string, VenueRuntime>,
): ResolvedCandidate[] {
  return entries.map((entry) => ({
    entry,
    buyMarket: venues
      .get(entry.buyVenueId)
      ?.markets.get(marketLookupKey(entry.buyVenueId, entry.buySymbol)),
    sellMarket: venues
      .get(entry.sellVenueId)
      ?.markets.get(marketLookupKey(entry.sellVenueId, entry.sellSymbol)),
  }));
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (true) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= items.length) return;
      results[index] = await worker(items[index]!, index);
    }
  });
  await Promise.all(workers);
  return results;
}

async function captureCandidate(
  candidate: ResolvedCandidate,
  cycle: number,
  options: {
    notionalUsd: Decimal;
    depth: number;
    timeoutMs: number;
    maxBookAgeMs: number;
    feeOverrides: ReadonlyMap<string, Decimal>;
    venues: ReadonlyMap<string, VenueRuntime>;
  },
): Promise<
  | { kind: 'observation'; observation: CandidateObservation }
  | { kind: 'error'; observation: CandidateObservationError }
> {
  const { entry } = candidate;
  const buyVenue = options.venues.get(entry.buyVenueId);
  const sellVenue = options.venues.get(entry.sellVenueId);
  const now = Date.now();
  if (!buyVenue?.adapter || !sellVenue?.adapter) {
    return {
      kind: 'error',
      observation: buildCandidateObservationError({
        entry,
        cycle,
        notionalUsd: options.notionalUsd,
        observedAt: now,
        error: `venue_unavailable:${buyVenue?.error ?? entry.buyVenueId},${sellVenue?.error ?? entry.sellVenueId}`,
      }),
    };
  }
  if (!candidate.buyMarket || !candidate.sellMarket) {
    return {
      kind: 'error',
      observation: buildCandidateObservationError({
        entry,
        cycle,
        notionalUsd: options.notionalUsd,
        observedAt: now,
        error: `market_not_found:${candidate.buyMarket ? '' : entry.buySymbol},${candidate.sellMarket ? '' : entry.sellSymbol}`,
      }),
    };
  }
  try {
    const [buyRaw, sellRaw] = await Promise.all([
      withTimeout(
        buyVenue.adapter.fetchOrderBook(entry.buySymbol, options.depth),
        options.timeoutMs,
        `${entry.buyVenueId}:${entry.buySymbol} book`,
      ),
      withTimeout(
        sellVenue.adapter.fetchOrderBook(entry.sellSymbol, options.depth),
        options.timeoutMs,
        `${entry.sellVenueId}:${entry.sellSymbol} book`,
      ),
    ]);
    const buyBook: OrderBookSnapshot = normalizeBookForMarket(buyRaw, candidate.buyMarket);
    const sellBook: OrderBookSnapshot = normalizeBookForMarket(sellRaw, candidate.sellMarket);
    return {
      kind: 'observation',
      observation: buildCandidateObservation({
        entry,
        cycle,
        notionalUsd: options.notionalUsd,
        buyBook,
        sellBook,
        ...(options.feeOverrides.has(entry.buyVenueId)
          ? { buyFeeBps: options.feeOverrides.get(entry.buyVenueId)! }
          : {}),
        ...(options.feeOverrides.has(entry.sellVenueId)
          ? { sellFeeBps: options.feeOverrides.get(entry.sellVenueId)! }
          : {}),
        observedAt: Date.now(),
        maxBookAgeMs: options.maxBookAgeMs,
      }),
    };
  } catch (error) {
    return {
      kind: 'error',
      observation: buildCandidateObservationError({
        entry,
        cycle,
        notionalUsd: options.notionalUsd,
        observedAt: Date.now(),
        error: errorMessage(error),
      }),
    };
  }
}

function defaultSummaryPath(outPath: string): string {
  const extension = extname(outPath);
  return extension
    ? `${outPath.slice(0, -extension.length)}-summary.json`
    : `${outPath}-summary.json`;
}

function createSink(outPath: string): { sink: CandidatePoolSink; close: () => void; kind: string } {
  const extension = extname(outPath).toLowerCase();
  mkdirSync(dirname(outPath), { recursive: true });
  if (extension === '.jsonl') {
    return { sink: new JsonlCandidatePoolSink(outPath), close: () => undefined, kind: 'jsonl' };
  }
  const database = new DatabaseSync(outPath);
  database.exec('PRAGMA journal_mode = WAL;');
  database.exec('PRAGMA synchronous = NORMAL;');
  database.exec('PRAGMA busy_timeout = 5000;');
  const store = new CandidatePoolStore({ database });
  return { sink: store, close: () => store.close(), kind: 'sqlite' };
}

function episodeRow(
  observation: CandidateObservation | CandidateObservationError,
): EpisodeObservationInput {
  return {
    candidateKey: observation.candidateKey,
    cycle: observation.cycle,
    observedAt: observation.observedAt,
    netBps: observation.type === 'observation' ? observation.executable.netBps : null,
    error: observation.type === 'observation' ? observation.error : observation.error,
  };
}

async function main(): Promise<void> {
  const runStartedAt = Date.now();
  const candidatePaths = listArg(
    '--candidates',
    'data/backtests/multivenue-identity-20261201.json,data/backtests/multivenue-moderate-identity-20261201.json',
  );
  if (candidatePaths.length === 0) throw new Error('--candidates must not be empty');
  const outPath = resolve(arg('--out', 'data/ticks/candidate-pool.sqlite'));
  const summaryPath = resolve(arg('--summary-out', defaultSummaryPath(outPath)));
  const cycles = nonNegativeInteger(arg('--cycles', '30'), '--cycles');
  const intervalMs = positiveInteger(arg('--interval-ms', '10000'), '--interval-ms');
  const notionalUsd = positiveDecimal(arg('--notional', '20'), '--notional');
  const venueIds = [
    ...new Set(listArg('--venues', 'gateio,bitget,kucoin,htx').map((value) => value.toLowerCase())),
  ];
  if (venueIds.length === 0) throw new Error('--venues must not be empty');
  const depth = positiveInteger(arg('--depth', '20'), '--depth');
  const maxCandidates = positiveInteger(arg('--max-candidates', '20'), '--max-candidates');
  const maxPerBase = positiveInteger(arg('--max-per-base', '1'), '--max-per-base');
  const maxPerIdentity = positiveInteger(arg('--max-per-identity', '1'), '--max-per-identity');
  const maxPerDirection = nonNegativeInteger(
    arg('--max-per-direction', '0'),
    '--max-per-direction',
  );
  const concurrency = positiveInteger(arg('--concurrency', '4'), '--concurrency');
  const timeoutMs = positiveInteger(arg('--timeout-ms', '10000'), '--timeout-ms');
  const maxBookAgeMs = nonNegativeInteger(arg('--max-book-age-ms', '5000'), '--max-book-age-ms');
  const requestsPerSecond = positiveInteger(
    arg('--requests-per-second', '2'),
    '--requests-per-second',
  );
  const reloadEveryCycles = nonNegativeInteger(
    arg('--reload-every-cycles', '0'),
    '--reload-every-cycles',
  );
  const proxyRaw = arg('--proxy', process.env.ARB_SOCKS_PROXY ?? 'socks5://127.0.0.1:10808');
  const proxyUrl =
    proxyRaw.trim() === '' || proxyRaw.trim().toLowerCase() === 'none'
      ? undefined
      : proxyRaw.trim();
  const feeOverrides = parseFeeOverrides(arg('--fee-bps', ''));
  const episodeThresholdBps = positiveDecimal(
    arg('--episode-threshold-bps', '5'),
    '--episode-threshold-bps',
  );
  const runId = arg('--run-id', randomUUID());

  const loadPool = (): ReturnType<typeof buildCandidatePool> =>
    buildCandidatePool(loadCandidateSources(candidatePaths), {
      venues: venueIds,
      targetNotionalUsd: notionalUsd,
      maxCandidates,
      maxPerBase,
      maxPerIdentity,
      maxPerDirection,
    });
  let pool = loadPool();
  if (pool.entries.length === 0) {
    throw new Error('no identity-verified candidates matched the requested venues and filters');
  }
  const allEntries = new Map<string, CandidatePoolEntry>();
  for (const entry of pool.entries) allEntries.set(entry.key, entry);
  log({
    event: 'candidate_pool_built',
    stats: pool.stats,
    entries: pool.entries.map((entry) => ({
      base: entry.base,
      direction: `${entry.buyVenueId}>${entry.sellVenueId}`,
      identityKey: entry.identityKey,
      transferVerdict: entry.transfer?.verdict ?? null,
      seedNetBps: entry.seedNetBps,
    })),
  });

  const venuesNeeded = [
    ...new Set(pool.entries.flatMap((entry) => [entry.buyVenueId, entry.sellVenueId])),
  ];
  const runtimeEntries = await Promise.all(
    venuesNeeded.map((venueId) =>
      loadVenueRuntime(venueId, { proxyUrl, requestsPerSecond, timeoutMs }),
    ),
  );
  const venues = new Map(runtimeEntries.map((runtime) => [runtime.venueId, runtime]));
  let resolvedCandidates = resolveCandidates(pool.entries, venues);

  const { sink, close: closeSink, kind: sinkKind } = createSink(outPath);
  const observations: EpisodeObservationInput[] = [];
  let cyclesCompleted = 0;
  let observationRows = 0;
  let errorRows = 0;
  let depthPathOkRows = 0;
  let oneSidedRows = 0;
  let staleRows = 0;
  let futureSkewRows = 0;
  let missingExchangeTimestampRows = 0;
  let stopRequested = false;
  const requestStop = (): void => {
    stopRequested = true;
  };
  process.once('SIGINT', requestStop);
  process.once('SIGTERM', requestStop);
  const config = {
    candidates: candidatePaths.map((path) => resolve(path)),
    out: outPath,
    summaryOut: summaryPath,
    cycles,
    intervalMs,
    notionalUsd: notionalUsd.toFixed(),
    venues: venueIds,
    depth,
    maxCandidates,
    maxPerBase,
    maxPerIdentity,
    maxPerDirection,
    concurrency,
    timeoutMs,
    maxBookAgeMs,
    proxyUrl: proxyUrl ?? null,
    feeOverrides: Object.fromEntries(
      [...feeOverrides].map(([venue, fee]) => [venue, fee.toFixed()]),
    ),
    reloadEveryCycles,
    episodeThresholdBps: episodeThresholdBps.toFixed(),
  };
  sink.recordRunStart({ runId, startedAt: runStartedAt, entries: pool.entries, config });

  try {
    for (let cycle = 0; cycles === 0 || cycle < cycles; cycle += 1) {
      if (stopRequested) break;
      const cycleStartedAt = Date.now();
      if (reloadEveryCycles > 0 && cycle > 0 && cycle % reloadEveryCycles === 0) {
        const reloaded = loadPool();
        if (reloaded.entries.length > 0) {
          pool = reloaded;
          for (const entry of pool.entries) allEntries.set(entry.key, entry);
          resolvedCandidates = resolveCandidates(pool.entries, venues);
          log({ event: 'candidate_pool_reloaded', cycle, stats: pool.stats });
        } else {
          log({ event: 'candidate_pool_reload_empty', cycle });
        }
      }
      const results = await mapWithConcurrency(resolvedCandidates, concurrency, (candidate) =>
        captureCandidate(candidate, cycle, {
          notionalUsd,
          depth,
          timeoutMs,
          maxBookAgeMs,
          feeOverrides,
          venues,
        }),
      );
      let cycleObservations = 0;
      let cycleErrors = 0;
      for (const result of results) {
        if (result.kind === 'observation') {
          sink.recordObservation(runId, result.observation);
          observations.push(episodeRow(result.observation));
          observationRows += 1;
          cycleObservations += 1;
          if (result.observation.executable.ok) depthPathOkRows += 1;
          if (result.observation.depth.oneSidedDepth) oneSidedRows += 1;
          if (result.observation.observationError.stale) staleRows += 1;
          if (result.observation.observationError.futureSkew) futureSkewRows += 1;
          if (
            result.observation.observationError.buyExchangeTimestampMissing ||
            result.observation.observationError.sellExchangeTimestampMissing
          ) {
            missingExchangeTimestampRows += 1;
          }
        } else {
          sink.recordError(runId, result.observation);
          observations.push(episodeRow(result.observation));
          errorRows += 1;
          cycleErrors += 1;
        }
      }
      const cycleFinishedAt = Date.now();
      sink.recordCycle({
        runId,
        cycle,
        startedAt: cycleStartedAt,
        finishedAt: cycleFinishedAt,
        candidates: resolvedCandidates.length,
        observations: cycleObservations,
        errors: cycleErrors,
      });
      cyclesCompleted += 1;
      log({
        event: 'cycle_completed',
        cycle,
        candidates: resolvedCandidates.length,
        observations: cycleObservations,
        errors: cycleErrors,
        elapsedMs: cycleFinishedAt - cycleStartedAt,
      });
      if (cycles !== 0 && cycle + 1 >= cycles) break;
      const waitMs = intervalMs - (Date.now() - cycleStartedAt);
      if (waitMs > 0) await sleep(waitMs);
    }
  } finally {
    process.removeListener('SIGINT', requestStop);
    process.removeListener('SIGTERM', requestStop);
    const finishedAt = Date.now();
    sink.finalizeRun(runId, stopRequested ? 'interrupted' : 'completed', finishedAt);
    const episodeSummaries = summarizeCandidateEpisodes({
      entries: [...allEntries.values()],
      observations,
      thresholdBps: episodeThresholdBps,
    }).sort((left, right) => right.persistenceScore - left.persistenceScore);
    const summary = {
      generatedAt: new Date(finishedAt).toISOString(),
      runId,
      researchOnly: true,
      pnlInterpretation:
        'Every row is one notional at one snapshot. researchNetPnlUsdNotRealized is a depth estimate, not income; rows must never be summed as PnL.',
      sink: { kind: sinkKind, path: outPath },
      config,
      poolBuildStats: pool.stats,
      candidates: [...allEntries.values()],
      cyclesCompleted,
      observationRows,
      errorRows,
      quality: {
        depthPathOkRows,
        oneSidedRows,
        staleRows,
        futureSkewRows,
        missingExchangeTimestampRows,
      },
      episodeSummaries,
    };
    mkdirSync(dirname(summaryPath), { recursive: true });
    writeFileSync(summaryPath, JSON.stringify(summary, null, 2));
    log({
      event: 'capture_finished',
      runId,
      cyclesCompleted,
      observationRows,
      errorRows,
      out: outPath,
      summary: summaryPath,
    });
    closeSink();
    for (const runtime of venues.values()) {
      if (!runtime.adapter) continue;
      try {
        await withTimeout(
          Promise.resolve(runtime.adapter.close?.()),
          5000,
          `${runtime.venueId} close`,
        );
      } catch {
        // Every persisted row is already committed.
      }
    }
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
