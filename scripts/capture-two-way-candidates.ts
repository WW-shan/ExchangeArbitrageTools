import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, extname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  Decimal,
  type CurrencyMetadata,
  type MarketMetadata,
  type TickerSnapshot,
} from '@arb/core';
import { BookStore, createCexAdapter, createPublicRuntime, type CexAdapter } from '@arb/venues-cex';
import { buildSpotIdentityAnalysis, type VenueTickerInput } from './discover-multivenue-live.js';
import { PublicTradeStore } from './lib/public-trade-capture.js';
import {
  RealtimeTradeStreamManager,
  type GroupTradeEvidence,
  type TradeStreamGroup,
} from './lib/realtime-trade-stream.js';
import {
  DEFAULT_TWO_WAY_ACTIVITY_WINDOW_MS,
  DEFAULT_TWO_WAY_CLIP_USD,
  DEFAULT_TWO_WAY_DEPTH,
  DEFAULT_TWO_WAY_EPISODE_GAP_MS,
  DEFAULT_TWO_WAY_EARLY_REJECT_MS,
  DEFAULT_TWO_WAY_EVAL_MS,
  DEFAULT_TWO_WAY_MAX_BOOK_AGE_MS,
  DEFAULT_TWO_WAY_MAX_CANDIDATES,
  DEFAULT_TWO_WAY_MAX_PAIR_SKEW_MS,
  DEFAULT_TWO_WAY_MAX_PRICE_SCALE_RATIO,
  DEFAULT_TWO_WAY_MAX_VENUE_SPREAD_BPS,
  DEFAULT_TWO_WAY_MIN_CYCLE_OBSERVATIONS,
  DEFAULT_TWO_WAY_MIN_VOLUME_USD,
  DEFAULT_TWO_WAY_QUOTE,
  DEFAULT_TWO_WAY_VENUES,
  TwoWayCandidateStore,
  buildTwoWayIdentityReport,
  evaluateTwoWayObservation,
  normalizeTwoWayBook,
  selectTwoWayCandidates,
  type TwoWayActivity,
  type TwoWayBookSnapshot,
  type TwoWayCandidate,
  type TwoWayObservation,
} from './lib/two-way-candidates.js';
import { captureMemorySnapshot } from './lib/capture-write-path.js';

interface LoadedVenue {
  venueId: string;
  adapter: CexAdapter;
  markets: MarketMetadata[];
  tickers: TickerSnapshot[];
  currencies: CurrencyMetadata[];
  error?: string;
}

interface CandidateMarket {
  candidate: TwoWayCandidate;
  venue: TwoWayCandidate['venues'][number];
  adapter: CexAdapter;
}

interface BookTelemetry {
  identityKey: string;
  venueId: string;
  exchangeSymbol: string;
  bookCount: number;
  sources: Record<TwoWayBookSnapshot['source'], number>;
  firstReceivedAt: number;
  lastReceivedAt: number;
  latestFetchedAt: number;
  latestExchangeTimestamp: number | null;
  latestSource: TwoWayBookSnapshot['source'];
}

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

function decimalArg(name: string, fallback: Decimal): Decimal {
  const value = new Decimal(arg(name, fallback.toFixed()));
  if (!value.isFinite() || value.lte(0)) throw new Error(`${name} must be positive`);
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

async function loadVenue(
  venueId: string,
  proxyUrl: string | undefined,
  rps: number,
  timeoutMs: number,
): Promise<LoadedVenue> {
  const adapter = createCexAdapter(venueId, createPublicRuntime(rps), {
    readOnly: true,
    marketType: 'spot',
    ...(proxyUrl ? { proxyUrl } : {}),
  });
  try {
    const [markets, tickers, currencies] = await Promise.all([
      withTimeout(adapter.loadMarkets(), timeoutMs, `${venueId} loadMarkets`),
      adapter.fetchTickers
        ? withTimeout(adapter.fetchTickers(), timeoutMs, `${venueId} fetchTickers`)
        : Promise.resolve([]),
      adapter.fetchCurrencies
        ? withTimeout(adapter.fetchCurrencies(), timeoutMs, `${venueId} fetchCurrencies`)
        : Promise.resolve([]),
    ]);
    return { venueId, adapter, markets, tickers, currencies };
  } catch (error) {
    return {
      venueId,
      adapter,
      markets: [],
      tickers: [],
      currencies: [],
      error: errorMessage(error),
    };
  }
}

function tickerInputs(loaded: readonly LoadedVenue[]): VenueTickerInput[] {
  const result: VenueTickerInput[] = [];
  for (const venue of loaded) {
    const markets = new Map(venue.markets.map((market) => [market.exchangeSymbol, market]));
    for (const ticker of venue.tickers) {
      const market = markets.get(ticker.exchangeSymbol);
      if (!market) continue;
      result.push({ venueId: venue.venueId, marketType: 'spot', market, ticker });
    }
  }
  return result;
}

function activityFromEvidence(evidence: GroupTradeEvidence, windowMs: number): TwoWayActivity {
  return {
    evidence: evidence.evidence,
    windowMs,
    byVenue: evidence.markets.map((market) => ({
      venueId: market.venueId,
      exchangeSymbol: market.exchangeSymbol,
      state: market.state,
      tradesPersisted: market.tradesPersisted,
      nearbyTradeCount: market.nearbyTradeCount,
      lastTradeReceivedAt: market.lastTradeReceivedAt,
    })),
  };
}

function emptyActivity(windowMs: number): TwoWayActivity {
  return { evidence: 'UNKNOWN', windowMs, byVenue: [] };
}

function tradeGroups(candidates: readonly TwoWayCandidate[]): TradeStreamGroup[] {
  return candidates.map((candidate) => ({
    key: candidate.identityKey,
    identityKey: candidate.identityKey,
    markets: candidate.venues.map((venue) => ({
      venueId: venue.venueId,
      exchangeSymbol: venue.exchangeSymbol,
      unifiedSymbol: venue.unifiedSymbol,
      base: venue.base,
      quote: venue.quote,
    })),
  }));
}

function candidateMarketMap(
  candidates: readonly TwoWayCandidate[],
  adapters: ReadonlyMap<string, CexAdapter>,
): Map<string, CandidateMarket> {
  const result = new Map<string, CandidateMarket>();
  for (const candidate of candidates) {
    for (const venue of candidate.venues) {
      const adapter = adapters.get(venue.venueId);
      if (!adapter) continue;
      result.set(`${venue.venueId}|${venue.exchangeSymbol}`, { candidate, venue, adapter });
    }
  }
  return result;
}

function recordBookTelemetry(
  telemetry: Map<string, BookTelemetry>,
  book: TwoWayBookSnapshot,
): void {
  const key = `${book.identityKey}|${book.venueId}`;
  const existing = telemetry.get(key);
  if (!existing) {
    telemetry.set(key, {
      identityKey: book.identityKey,
      venueId: book.venueId,
      exchangeSymbol: book.exchangeSymbol,
      bookCount: 1,
      sources: { websocket: 0, rest: 0, replay: 0, [book.source]: 1 },
      firstReceivedAt: book.receivedAt,
      lastReceivedAt: book.receivedAt,
      latestFetchedAt: book.fetchedAt,
      latestExchangeTimestamp: book.exchangeTimestamp ?? null,
      latestSource: book.source,
    });
    return;
  }
  existing.bookCount += 1;
  existing.sources[book.source] += 1;
  existing.lastReceivedAt = book.receivedAt;
  existing.latestFetchedAt = book.fetchedAt;
  existing.latestExchangeTimestamp = book.exchangeTimestamp ?? null;
  existing.latestSource = book.source;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolveSleep) => {
    if (signal.aborted) {
      resolveSleep();
      return;
    }
    const finish = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolveSleep();
    };
    const timer = setTimeout(finish, ms);
    signal.addEventListener('abort', finish, { once: true });
  });
}

async function pollRestBook(
  adapter: CexAdapter,
  market: CandidateMarket,
  intervalMs: number,
  signal: AbortSignal,
  onBook: (book: TwoWayBookSnapshot) => void,
  onError: (error: unknown) => void,
): Promise<void> {
  while (!signal.aborted) {
    try {
      const book = await adapter.fetchOrderBook(market.venue.exchangeSymbol, DEFAULT_TWO_WAY_DEPTH);
      const normalized = normalizeTwoWayBook(book, market.venue, market.candidate.identityKey);
      if (normalized) onBook(normalized);
    } catch (error) {
      onError(error);
    }
    await sleep(intervalMs, signal);
  }
}

async function main(): Promise<void> {
  if (process.argv.includes('--help')) {
    console.log(`Usage: npx tsx scripts/capture-two-way-candidates.ts [options]
  --venues gateio,bitget,kucoin   Venues to compare
  --bases NPC,LMWR                Optional explicit bases; otherwise bounded auto selection
                                  Explicit bases retain stale ticker metadata as research warnings
  --max-candidates 6              Maximum selected identities
  --quote USDT                    Quote asset
  --duration-ms 600000            Capture duration
  --eval-ms 1000                  Evaluation throttle (minimum 250)
  --depth 20                      Order-book depth requested from WS
  --clip-usd 5                    Buy-side quote clip for both directions
  --min-volume-usd 50000          Minimum 24h quote volume for auto selection
  --max-venue-spread-bps 300      Same-venue BBO spread bound; cross-venue edge is never a hard filter
  --max-book-age-ms 5000          Maximum age of a book at evaluation
  --max-pair-skew-ms 1500         Maximum receivedAt skew between venues
  --activity-window-ms 60000      Public-trade activity window
  --episode-gap-ms 10000          Positive-edge episode continuity gap
  --early-reject-ms 30000         One-way persistence threshold for early rejection
  --min-cycle-observations 30     Minimum valid observations before cycle classification
  --taker-fee-bps gateio=...      Explicit fee evidence override; omitted fee remains UNKNOWN
  --proxy socks5://127.0.0.1:10808
  --out data/backtests/two-way/candidates.sqlite
  --report-json data/backtests/two-way/candidates.session.json
`);
    return;
  }

  const venues = listArg('--venues', DEFAULT_TWO_WAY_VENUES.join(','));
  const bases = upperListArg('--bases', '');
  const quote = arg('--quote', DEFAULT_TWO_WAY_QUOTE).trim().toUpperCase();
  const maxCandidates = integerArg('--max-candidates', DEFAULT_TWO_WAY_MAX_CANDIDATES, 1);
  const durationMs = integerArg('--duration-ms', 600_000, 1_000);
  const evalMs = integerArg('--eval-ms', DEFAULT_TWO_WAY_EVAL_MS, 250);
  const depth = integerArg('--depth', DEFAULT_TWO_WAY_DEPTH, 1);
  const clipUsd = decimalArg('--clip-usd', DEFAULT_TWO_WAY_CLIP_USD);
  const minVolumeUsd = decimalArg('--min-volume-usd', DEFAULT_TWO_WAY_MIN_VOLUME_USD);
  const maxVenueSpreadBps = decimalArg(
    '--max-venue-spread-bps',
    DEFAULT_TWO_WAY_MAX_VENUE_SPREAD_BPS,
  );
  const maxBookAgeMs = integerArg('--max-book-age-ms', DEFAULT_TWO_WAY_MAX_BOOK_AGE_MS, 1);
  const maxPairSkewMs = integerArg('--max-pair-skew-ms', DEFAULT_TWO_WAY_MAX_PAIR_SKEW_MS, 0);
  const activityWindowMs = integerArg(
    '--activity-window-ms',
    DEFAULT_TWO_WAY_ACTIVITY_WINDOW_MS,
    1,
  );
  const episodeGapMs = integerArg('--episode-gap-ms', DEFAULT_TWO_WAY_EPISODE_GAP_MS, 0);
  const earlyRejectMs = integerArg('--early-reject-ms', DEFAULT_TWO_WAY_EARLY_REJECT_MS, 0);
  const minCycleObservations = integerArg(
    '--min-cycle-observations',
    DEFAULT_TWO_WAY_MIN_CYCLE_OBSERVATIONS,
    1,
  );
  const marketTimeoutMs = integerArg('--market-timeout-ms', 45_000, 1);
  const rps = integerArg('--rps', 3, 1);
  const restPollMs = integerArg('--rest-poll-ms', 1_000, 250);
  const takerFeeOverrides = feeOverrideArg(arg('--taker-fee-bps', ''));
  const proxyUrl = arg('--proxy', process.env.ARB_SOCKS_PROXY ?? 'socks5://127.0.0.1:10808');
  if (/^socks/i.test(proxyUrl) && !process.env.ARB_SOCKS_PROXY) {
    process.env.ARB_SOCKS_PROXY = proxyUrl;
  }
  const out = resolve(arg('--out', 'data/backtests/two-way/candidates.sqlite'));
  const reportJsonArg = arg('--report-json', '').trim();
  const reportJson = reportJsonArg === '' ? undefined : resolve(reportJsonArg);
  const isJsonl = extname(out).toLowerCase() === '.jsonl';
  mkdirSync(dirname(out), { recursive: true });
  if (reportJson) mkdirSync(dirname(reportJson), { recursive: true });

  const startedAt = Date.now();
  const loaded: LoadedVenue[] = [];
  for (const venueId of venues) {
    const venue = await loadVenue(venueId, proxyUrl, rps, marketTimeoutMs);
    loaded.push(venue);
    log({
      event: 'venue_loaded',
      venueId,
      markets: venue.markets.length,
      tickers: venue.tickers.length,
      currencies: venue.currencies.length,
      ...(venue.error ? { error: venue.error } : {}),
    });
  }
  const adapters = new Map(loaded.map((venue) => [venue.venueId, venue.adapter]));
  const currenciesByVenue = new Map(
    loaded.map((venue) => [venue.venueId, venue.currencies] as const),
  );
  const analysis = buildSpotIdentityAnalysis(tickerInputs(loaded), {
    quotes: [quote],
    now: Date.now(),
    maxTickerAgeMs: 120_000,
    allowStaleMetadataForResearch: bases.length > 0,
    minQuoteVolumeUsd: new Decimal(0),
    maxPriceScaleRatio: DEFAULT_TWO_WAY_MAX_PRICE_SCALE_RATIO,
    feeOverrides: takerFeeOverrides,
    currenciesByVenue,
  });
  const candidates = selectTwoWayCandidates(analysis.verifiedGroups, {
    venues,
    ...(bases.length > 0 ? { bases } : {}),
    quote,
    minVolumeUsd,
    maxVenueSpreadBps,
    maxCandidates,
    feeOverrides: takerFeeOverrides,
  });
  log({
    event: 'selection',
    verifiedGroups: analysis.verifiedGroups.length,
    candidates: candidates.map((candidate) => ({
      identityKey: candidate.identityKey,
      base: candidate.base,
      venues: candidate.venues.map((venue) => venue.venueId),
      minVolumeUsd: candidate.minVolumeUsd,
      maxVenueSpreadBps: candidate.maxVenueSpreadBps,
      maxAbsBboCrossBps: candidate.maxAbsBboCrossBps,
      bboDirections: candidate.bboDirections,
      selectionReasons: candidate.selectionReasons,
      metadataWarnings: candidate.metadataWarnings,
      autoExecutionEligible: candidate.autoExecutionEligible,
      autoExecutionBlockers: candidate.autoExecutionBlockers,
    })),
  });
  if (candidates.length === 0) throw new Error('no verified two-way candidates selected');

  const database = new DatabaseSync(isJsonl ? ':memory:' : out);
  database.exec('PRAGMA journal_mode = WAL;');
  database.exec('PRAGMA synchronous = NORMAL;');
  database.exec('PRAGMA busy_timeout = 5000;');
  const store = new TwoWayCandidateStore(
    isJsonl ? { jsonlPath: out } : { database, databasePath: out },
  );
  store.recordSession(
    {
      venues,
      bases,
      quote,
      clipUsd: clipUsd.toFixed(),
      evalMs,
      durationMs,
      maxCandidates,
      maxVenueSpreadBps: maxVenueSpreadBps.toFixed(),
      minVolumeUsd: minVolumeUsd.toFixed(),
      maxBookAgeMs,
      maxPairSkewMs,
      activityWindowMs,
      metadataPolicy:
        bases.length > 0 ? 'retain_stale_for_explicit_research_bases' : 'exclude_stale',
      metadataMaxAgeMs: 120_000,
      researchOnly: true,
    },
    startedAt,
  );
  for (const candidate of candidates) store.recordCandidate(candidate);

  const publicTradeStore = new PublicTradeStore({ database, sessionId: store.sessionId });
  const tradeStream = new RealtimeTradeStreamManager({
    database,
    store: publicTradeStore,
    ...(proxyUrl ? { proxyUrl } : {}),
  });
  const groups = tradeGroups(candidates);
  await tradeStream.sync(groups);

  const candidateMarkets = candidateMarketMap(candidates, adapters);
  const latestBooks = new Map<string, TwoWayBookSnapshot>();
  const bookTelemetry = new Map<string, BookTelemetry>();
  let captureFailed = false;
  const failCapture = (error: unknown): never => {
    captureFailed = true;
    throw error;
  };
  const bookStore = new BookStore({
    depth,
    maxBookAgeMs,
    onBook: (book) => {
      const market = candidateMarkets.get(`${book.venueId}|${book.exchangeSymbol}`);
      if (!market) return;
      const normalized = normalizeTwoWayBook(book, market.venue, market.candidate.identityKey);
      if (!normalized) return;
      recordBookTelemetry(bookTelemetry, normalized);
      try {
        store.recordBook(normalized);
        latestBooks.set(`${market.candidate.identityKey}|${market.venue.venueId}`, normalized);
      } catch (error) {
        failCapture(error);
      }
    },
    onError: (venueId, symbol, error) => {
      log({ event: 'book_error', venueId, symbol, error: errorMessage(error) });
    },
  });
  const wsSubscriptions = [...candidateMarkets.values()]
    .filter((market) => typeof market.adapter.watchOrderBook === 'function')
    .map((market) => ({
      venueId: market.venue.venueId,
      adapter: market.adapter,
      symbol: market.venue.exchangeSymbol,
    }));
  bookStore.setSubscriptions(wsSubscriptions);
  const fallbackController = new AbortController();
  const fallbackMarkets = [...candidateMarkets.values()].filter(
    (market) => typeof market.adapter.watchOrderBook !== 'function',
  );
  for (const market of fallbackMarkets) {
    void pollRestBook(
      market.adapter,
      market,
      restPollMs,
      fallbackController.signal,
      (book) => {
        recordBookTelemetry(bookTelemetry, book);
        try {
          store.recordBook(book);
          latestBooks.set(`${book.identityKey}|${book.venueId}`, book);
        } catch (error) {
          failCapture(error);
        }
      },
      (error) =>
        log({
          event: 'rest_book_error',
          venueId: market.venue.venueId,
          error: errorMessage(error),
        }),
    );
  }

  const stopping = new AbortController();
  const stop = (reason: string): void => {
    if (stopping.signal.aborted) return;
    log({ event: 'stopping', reason });
    stopping.abort();
  };
  const onSigint = (): void => stop('SIGINT');
  const onSigterm = (): void => stop('SIGTERM');
  process.once('SIGINT', onSigint);
  process.once('SIGTERM', onSigterm);
  const stopTimer = setTimeout(() => stop('duration'), durationMs);

  const observations = new Map<string, TwoWayObservation[]>();
  const duplicateEvaluations = new Map<string, number>();
  const lastObservation = new Map<string, TwoWayObservation>();
  const earlyPositiveDirections = new Map<string, Set<string>>();
  const earlyLogged = new Set<string>();
  const firstSeenAt = new Map<string, number>();
  const groupByKey = new Map(groups.map((group) => [group.key, group]));
  const evaluation = setInterval(() => {
    const now = Date.now();
    for (const candidate of candidates) {
      const books = new Map<string, TwoWayBookSnapshot>();
      for (const venue of candidate.venues) {
        const book = latestBooks.get(`${candidate.identityKey}|${venue.venueId}`);
        if (book) books.set(venue.venueId, book);
      }
      const group = groupByKey.get(candidate.identityKey);
      const activity = group
        ? activityFromEvidence(
            tradeStream.groupEvidence(group, now, activityWindowMs),
            activityWindowMs,
          )
        : emptyActivity(activityWindowMs);
      const observation = evaluateTwoWayObservation(candidate, books, now, {
        clipUsd,
        maxBookAgeMs,
        maxPairSkewMs,
        activity,
      });
      firstSeenAt.set(candidate.identityKey, firstSeenAt.get(candidate.identityKey) ?? now);
      const previous = lastObservation.get(candidate.identityKey);
      const dedupKey = `${observation.fingerprint}|${observation.status}`;
      const previousKey = previous ? `${previous.fingerprint}|${previous.status}` : '';
      if (previous && previousKey === dedupKey) {
        duplicateEvaluations.set(
          candidate.identityKey,
          (duplicateEvaluations.get(candidate.identityKey) ?? 0) + 1,
        );
        previous.observedAt = now;
        previous.activity = activity;
      } else {
        const rows = observations.get(candidate.identityKey) ?? [];
        rows.push(observation);
        observations.set(candidate.identityKey, rows);
        lastObservation.set(candidate.identityKey, observation);
        store.recordObservation(observation);
      }
      const positive = earlyPositiveDirections.get(candidate.identityKey) ?? new Set<string>();
      for (const direction of observation.positiveDirections) positive.add(direction);
      earlyPositiveDirections.set(candidate.identityKey, positive);
      if (
        positive.size === 1 &&
        now - (firstSeenAt.get(candidate.identityKey) ?? now) >= earlyRejectMs &&
        !earlyLogged.has(candidate.identityKey)
      ) {
        earlyLogged.add(candidate.identityKey);
        store.recordEvent(
          'early_reject_one_way',
          'only one positive direction observed; reverse cycle not yet evidenced',
          candidate.identityKey,
          { direction: [...positive][0], observedAt: now },
          now,
        );
        log({
          event: 'early_reject_one_way',
          identityKey: candidate.identityKey,
          direction: [...positive][0],
        });
      }
    }
  }, evalMs);
  const healthLog = setInterval(() => {
    const streamReport = tradeStream.report();
    log({
      event: 'capture_health',
      elapsedMs: Date.now() - startedAt,
      latestBooks: latestBooks.size,
      memory: captureMemorySnapshot(),
      writes: store.writeHealth(),
      tradeStream: {
        requestedMarkets: streamReport.requestedMarkets,
        subscriptionsStarted: streamReport.subscriptionsStarted,
        activeSubscriptions: streamReport.activeSubscriptions,
        unsupportedSubscriptions: streamReport.unsupportedSubscriptions,
        streamErrors: streamReport.streamErrors,
        tradesSeen: streamReport.tradesSeen,
        tradesInserted: streamReport.tradesInserted,
        byVenue: streamReport.byVenue,
      },
    });
  }, 30_000);

  await new Promise<void>((resolveStop) => {
    if (stopping.signal.aborted) {
      resolveStop();
      return;
    }
    const onAbort = (): void => {
      stopping.signal.removeEventListener('abort', onAbort);
      resolveStop();
    };
    stopping.signal.addEventListener('abort', onAbort, { once: true });
  });
  clearInterval(evaluation);
  clearInterval(healthLog);
  clearTimeout(stopTimer);
  fallbackController.abort();
  const finalStreamReport = tradeStream.report();
  bookStore.close();
  await tradeStream.close();
  for (const venue of loaded) await venue.adapter.close?.();
  process.removeListener('SIGINT', onSigint);
  process.removeListener('SIGTERM', onSigterm);

  const endedAt = Date.now();
  const reports = candidates.map((candidate) => {
    const group = groupByKey.get(candidate.identityKey);
    const activity = group
      ? activityFromEvidence(
          tradeStream.groupEvidence(group, endedAt, activityWindowMs),
          activityWindowMs,
        )
      : emptyActivity(activityWindowMs);
    const report = buildTwoWayIdentityReport(
      candidate,
      observations.get(candidate.identityKey) ?? [],
      activity,
      duplicateEvaluations.get(candidate.identityKey) ?? 0,
      { endAt: endedAt, episodeGapMs, earlyRejectMs, minCycleObservations },
    );
    if (earlyLogged.has(candidate.identityKey)) {
      report.earlyRejection = true;
      report.earlyRejectionReason = 'early_reject_one_way_event';
    }
    store.recordEpisodes(candidate.identityKey, report.episodes);
    store.recordReport(report);
    return report;
  });
  const sessionReport = {
    sessionId: store.sessionId,
    startedAt,
    endedAt,
    quote,
    clipUsd: clipUsd.toFixed(),
    metadataPolicy: bases.length > 0 ? 'retain_stale_for_explicit_research_bases' : 'exclude_stale',
    bookHealth: [...bookTelemetry.values()]
      .map((row) => ({
        ...row,
        latestReceivedAgeMs: endedAt - row.lastReceivedAt,
        latestExchangeTimestampAgeMs:
          row.latestExchangeTimestamp === null ? null : endedAt - row.latestExchangeTimestamp,
        staleAtEnd: endedAt - row.lastReceivedAt > maxBookAgeMs,
      }))
      .sort(
        (left, right) =>
          left.identityKey.localeCompare(right.identityKey) ||
          left.venueId.localeCompare(right.venueId),
      ),
    streamHealth: finalStreamReport,
    candidates: reports,
  };
  store.recordEvent('session_report', undefined, undefined, sessionReport, endedAt);
  store.finishSession(endedAt, captureFailed ? 'DEGRADED' : 'COMPLETED');
  if (reportJson) {
    writeFileSync(reportJson, `${JSON.stringify(sessionReport, null, 2)}\n`, 'utf8');
  }
  log({ event: 'two_way_report', out, sessionReport });
  database.close();
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
