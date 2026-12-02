import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  Decimal,
  normalizeBookForMarket,
  type CurrencyMetadata,
  type MarketMetadata,
  type OrderBookSnapshot,
  type TickerSnapshot,
} from '@arb/core';
import { createCexAdapter, createPublicRuntime, type CexAdapter } from '@arb/venues-cex';
import {
  buildSpotIdentityAnalysis,
  commonAmountStep,
  depthBookKey,
  simulateDepthTrade,
  type CanonicalTicker,
  type DepthBookView,
  type SpotGroup,
  type VenueTickerInput,
} from './discover-multivenue-live.js';

const ZERO = new Decimal(0);
const ONE = new Decimal(1);
const TEN_THOUSAND = new Decimal(10_000);
const DEFAULT_VENUES = ['gateio', 'bitget'] as const;
const DEFAULT_QUOTE = 'USDT';
const DEFAULT_OUT = 'data/backtests/strict-h/shared-candidates.json';
const DEFAULT_DB_DIR = 'data/ticks/strict-h';

interface VenueLoadResult {
  venueId: string;
  adapter: CexAdapter;
  markets: MarketMetadata[];
  tickers: TickerSnapshot[];
  currencies: CurrencyMetadata[];
  elapsedMs: number;
}

interface VenueExecution {
  buyVenueId: string;
  sellVenueId: string;
  maxExecutableNotionalUsd: Decimal | null;
  bestNetBps: Decimal | null;
  bestPnlUsd: Decimal | null;
  probes: Array<Record<string, unknown>>;
}

interface CandidateEvaluation {
  group: SpotGroup & { contract: NonNullable<SpotGroup['contract']> };
  venues: CanonicalTicker[];
  minVolumeUsd: Decimal;
  sumVolumeUsd: Decimal;
  avgOwnSpreadBps: Decimal;
  bboNetBps: Decimal;
  bboDirection: string;
  maxBothNotionalUsd: Decimal | null;
  maxAnyNotionalUsd: Decimal | null;
  bestDepthNetBps: Decimal | null;
  bestDepthPnlUsd: Decimal | null;
  stepsPer5Usd: Decimal | null;
  commonAmountStep: Decimal | undefined;
  score: Decimal;
  executions: VenueExecution[];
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
        .map((value) => value.trim())
        .filter(Boolean),
    ),
  ];
}

function decimalArg(name: string, fallback: string): Decimal {
  const value = new Decimal(arg(name, fallback));
  if (!value.isFinite() || value.lt(0)) throw new Error(`${name} must be a non-negative decimal`);
  return value;
}

function decimalListArg(name: string, fallback: string): Decimal[] {
  const values = listArg(name, fallback).map((value) => new Decimal(value));
  if (values.length === 0 || values.some((value) => !value.isFinite() || value.lte(0))) {
    throw new Error(`${name} must contain positive decimals`);
  }
  return values;
}

function integerArg(name: string, fallback: number, minimum: number, maximum?: number): number {
  const value = Number(arg(name, String(fallback)));
  if (!Number.isInteger(value) || value < minimum || (maximum !== undefined && value > maximum)) {
    throw new Error(
      `${name} must be an integer between ${minimum} and ${maximum ?? Number.MAX_SAFE_INTEGER}`,
    );
  }
  return value;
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

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

function clamp(value: Decimal, minimum: Decimal, maximum: Decimal): Decimal {
  if (value.lt(minimum)) return minimum;
  if (value.gt(maximum)) return maximum;
  return value;
}

function jsonSafe(value: unknown): unknown {
  if (Decimal.isDecimal(value)) return value.toFixed();
  if (Array.isArray(value)) return value.map((entry) => jsonSafe(entry));
  if (value && typeof value === 'object') {
    const result: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) result[key] = jsonSafe(entry);
    return result;
  }
  return value;
}

interface ExistingCapture {
  pid: number;
  script: string;
  venues: string[];
  bases: string[];
  dbPath: string | null;
}

function tokenValue(tokens: readonly string[], name: string): string | undefined {
  for (let index = 0; index < tokens.length; index += 1) {
    if (tokens[index] === name) return tokens[index + 1];
    const prefix = `${name}=`;
    if (tokens[index]?.startsWith(prefix)) return tokens[index]!.slice(prefix.length);
  }
  return undefined;
}

export function parseCaptureCommandLine(commandLine: string, pid = 0): ExistingCapture | undefined {
  const tokens = commandLine
    .trim()
    .split(/\s+/)
    .map((token) => token.replace(/^[']|[']$/g, ''))
    .filter(Boolean);
  const scriptToken = tokens.find((token) =>
    token.replaceAll('\\', '/').includes('scripts/capture-'),
  );
  if (!scriptToken) return undefined;
  const script = scriptToken.replaceAll('\\', '/').split('/').pop()!;
  const bases = (tokenValue(tokens, '--bases') ?? '')
    .split(',')
    .map((value) => value.trim().toUpperCase())
    .filter(Boolean);
  const venues = (tokenValue(tokens, '--venues') ?? '')
    .split(',')
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean);
  if (script === 'capture-basis-ws.ts') {
    return {
      pid,
      script,
      venues: ['gateio'],
      bases: bases.length > 0 ? bases : ['AKE', 'ARIA'],
      dbPath: tokenValue(tokens, '--db') ?? null,
    };
  }
  if (script === 'capture-cross-quote-ws.ts') {
    const symbols = (tokenValue(tokens, '--symbols') ?? 'ETH/BTC,ETH/USDT,BTC/USDT')
      .split(',')
      .map((value) => value.trim().toUpperCase())
      .filter(Boolean);
    const usdtBases = symbols
      .map((symbol) => symbol.split('/'))
      .filter((parts) => parts[1] === DEFAULT_QUOTE)
      .map((parts) => parts[0]!)
      .filter(Boolean);
    return {
      pid,
      script,
      venues: [tokenValue(tokens, '--venue')?.trim().toLowerCase() ?? 'gateio'],
      bases: usdtBases,
      dbPath: tokenValue(tokens, '--db') ?? null,
    };
  }
  if (
    !['capture-ws-ticks.ts', 'capture-public-trades.ts', 'capture-two-way-candidates.ts'].includes(
      script,
    )
  ) {
    return undefined;
  }
  if (bases.length === 0) return undefined;
  return {
    pid,
    script,
    venues: venues.length > 0 ? venues : ['gateio', 'bitget'],
    bases,
    dbPath: tokenValue(tokens, '--db') ?? null,
  };
}

function collectExistingCaptures(): {
  perVenue: Record<string, Record<string, string[]>>;
  processes: ExistingCapture[];
} {
  const perVenue: Record<string, Record<string, string[]>> = {};
  const processes: ExistingCapture[] = [];
  try {
    const command =
      'Get-CimInstance Win32_Process | Where-Object Name -eq node.exe | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress';
    const raw = execFileSync('powershell.exe', ['-NoProfile', '-Command', command], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 20_000,
      maxBuffer: 8 * 1024 * 1024,
    });
    const parsed = JSON.parse(raw.trim() || '[]') as unknown;
    const rows = (Array.isArray(parsed) ? parsed : [parsed]) as Array<{
      ProcessId: number;
      CommandLine: string;
    }>;
    const seen = new Set<string>();
    for (const row of rows) {
      const capture = parseCaptureCommandLine(row.CommandLine ?? '', Number(row.ProcessId));
      if (!capture) continue;
      const key = `${capture.script}|${capture.venues.join(',')}|${capture.bases.join(',')}|${capture.dbPath ?? ''}`;
      if (seen.has(key)) continue;
      seen.add(key);
      processes.push(capture);
      for (const venueId of capture.venues) {
        const venue = (perVenue[venueId] ??= {});
        for (const base of capture.bases) {
          const sources = (venue[base] ??= []);
          sources.push(`pid:${capture.pid}:${capture.script}`);
        }
      }
    }
  } catch {
    // Process scan is best-effort; it must never block the market-data report.
  }
  for (const base of ['EGL1', 'CUDIS']) {
    for (const venueId of DEFAULT_VENUES) {
      const venue = (perVenue[venueId] ??= {});
      const sources = (venue[base] ??= []);
      const source = 'known_prior_capture:data/ticks/strict-e/ws-ticks.sqlite';
      if (!sources.includes(source)) sources.push(source);
    }
  }
  return { perVenue, processes };
}

async function loadVenue(
  venueId: string,
  proxyUrl: string,
  requestsPerSecond: number,
  timeoutMs: number,
): Promise<VenueLoadResult> {
  const startedAt = Date.now();
  const adapter = createCexAdapter(venueId, createPublicRuntime(requestsPerSecond), {
    readOnly: true,
    marketType: 'spot',
    proxyUrl,
  });
  const [markets, tickers, currencies] = await Promise.all([
    withTimeout(adapter.loadMarkets(), timeoutMs, `${venueId} loadMarkets`),
    adapter.fetchTickers
      ? withTimeout(adapter.fetchTickers(), timeoutMs, `${venueId} fetchTickers`)
      : Promise.resolve([]),
    adapter.fetchCurrencies
      ? withTimeout(adapter.fetchCurrencies(), timeoutMs, `${venueId} fetchCurrencies`)
      : Promise.resolve([]),
  ]);
  return { venueId, adapter, markets, tickers, currencies, elapsedMs: Date.now() - startedAt };
}

function tickerInputs(result: VenueLoadResult): VenueTickerInput[] {
  const markets = new Map(result.markets.map((market) => [market.exchangeSymbol, market]));
  return result.tickers.flatMap((ticker) => {
    const market = markets.get(ticker.exchangeSymbol);
    return market ? [{ venueId: result.venueId, marketType: 'spot' as const, market, ticker }] : [];
  });
}

function ownSpreadBps(ticker: CanonicalTicker): Decimal {
  const mid = ticker.bid.plus(ticker.ask).div(2);
  return mid.gt(0) ? ticker.ask.minus(ticker.bid).div(mid).mul(TEN_THOUSAND) : new Decimal(1e9);
}

function bboRows(venues: readonly CanonicalTicker[]): Array<{
  buyVenueId: string;
  sellVenueId: string;
  grossBps: Decimal;
  feeBps: Decimal;
  netBps: Decimal;
}> {
  const rows = [];
  for (const buy of venues) {
    for (const sell of venues) {
      if (buy.venueId === sell.venueId) continue;
      const grossBps = sell.bid.minus(buy.ask).div(buy.ask).mul(TEN_THOUSAND);
      const feeBps = buy.takerFeeBps.plus(sell.takerFeeBps);
      rows.push({
        buyVenueId: buy.venueId,
        sellVenueId: sell.venueId,
        grossBps,
        feeBps,
        netBps: grossBps.minus(feeBps),
      });
    }
  }
  return rows.sort((left, right) => right.netBps.comparedTo(left.netBps));
}

function stepsAt5Usd(venues: readonly CanonicalTicker[]): Decimal | null {
  let minimum: Decimal | null = null;
  for (const venue of venues) {
    const step = venue.market.amountStep;
    if (!step || step.lte(0)) return null;
    const mid = venue.bid.plus(venue.ask).div(2);
    if (mid.lte(0)) return null;
    const steps = new Decimal(5).div(mid.mul(step));
    if (minimum === null || steps.lt(minimum)) minimum = steps;
  }
  return minimum;
}

async function fetchBookWithRetry(
  adapter: CexAdapter,
  symbol: string,
  depth: number,
  timeoutMs: number,
): Promise<OrderBookSnapshot> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      return await withTimeout(
        adapter.fetchOrderBook(symbol, depth),
        timeoutMs,
        `${adapter.venueId} ${symbol} orderbook`,
      );
    } catch (error) {
      lastError = error;
      if (attempt < 2) await sleep(400);
    }
  }
  throw lastError;
}

function evaluateDepthGroup(
  venues: readonly CanonicalTicker[],
  books: ReadonlyMap<string, DepthBookView>,
  notionals: readonly Decimal[],
): {
  maxBothNotionalUsd: Decimal | null;
  maxAnyNotionalUsd: Decimal | null;
  bestNetBps: Decimal | null;
  bestPnlUsd: Decimal | null;
  executions: VenueExecution[];
} {
  const executions: VenueExecution[] = [];
  for (const buy of venues) {
    for (const sell of venues) {
      if (buy.venueId === sell.venueId) continue;
      const buyBook = books.get(depthBookKey(buy));
      const sellBook = books.get(depthBookKey(sell));
      if (!buyBook || !sellBook) continue;
      const probes: Array<Record<string, unknown>> = [];
      let maxExecutableNotionalUsd: Decimal | null = null;
      let bestNetBps: Decimal | null = null;
      let bestPnlUsd: Decimal | null = null;
      for (const notional of notionals) {
        const result = simulateDepthTrade({
          base: buy.base,
          quote: buy.quote,
          buyVenueId: buy.venueId,
          sellVenueId: sell.venueId,
          buyMarket: buy.market,
          sellMarket: sell.market,
          buyBook: buyBook.book,
          sellBook: sellBook.book,
          notionalUsd: notional,
          buyFeeBps: buy.takerFeeBps,
          sellFeeBps: sell.takerFeeBps,
        });
        if (result.ok === false) {
          probes.push({
            notionalUsd: notional.toFixed(),
            status: 'rejected',
            reason: result.reason,
          });
          continue;
        }
        probes.push({
          notionalUsd: notional.toFixed(),
          status: 'ok',
          baseAmount: result.trade.baseAmount.toFixed(),
          netBps: result.trade.netBps.toFixed(),
          pnlUsd: result.trade.pnlUsd.toFixed(),
          buyLevelsConsumed: result.trade.buyLevelsConsumed,
          sellLevelsConsumed: result.trade.sellLevelsConsumed,
        });
        maxExecutableNotionalUsd = notional;
        if (bestNetBps === null || result.trade.netBps.gt(bestNetBps)) {
          bestNetBps = result.trade.netBps;
          bestPnlUsd = result.trade.pnlUsd;
        }
      }
      executions.push({
        buyVenueId: buy.venueId,
        sellVenueId: sell.venueId,
        maxExecutableNotionalUsd,
        bestNetBps,
        bestPnlUsd,
        probes,
      });
    }
  }
  let maxAnyNotionalUsd: Decimal | null = null;
  for (const execution of executions) {
    if (execution.maxExecutableNotionalUsd === null) continue;
    if (maxAnyNotionalUsd === null || execution.maxExecutableNotionalUsd.gt(maxAnyNotionalUsd)) {
      maxAnyNotionalUsd = execution.maxExecutableNotionalUsd;
    }
  }
  let maxBothNotionalUsd: Decimal | null = null;
  for (const notional of notionals) {
    const both = executions.every((execution) =>
      execution.probes.some(
        (probe) => probe.notionalUsd === notional.toFixed() && probe.status === 'ok',
      ),
    );
    if (both && (maxBothNotionalUsd === null || notional.gt(maxBothNotionalUsd))) {
      maxBothNotionalUsd = notional;
    }
  }
  let bestNetBps: Decimal | null = null;
  let bestPnlUsd: Decimal | null = null;
  for (const execution of executions) {
    if (execution.bestNetBps === null) continue;
    if (bestNetBps === null || execution.bestNetBps.gt(bestNetBps)) {
      bestNetBps = execution.bestNetBps;
      bestPnlUsd = execution.bestPnlUsd;
    }
  }
  return { maxBothNotionalUsd, maxAnyNotionalUsd, bestNetBps, bestPnlUsd, executions };
}

async function main(): Promise<void> {
  const startedAt = Date.now();
  const quote = arg('--quote', DEFAULT_QUOTE).trim().toUpperCase();
  const proxyUrl = arg('--proxy', process.env.ARB_SOCKS_PROXY ?? 'socks5://127.0.0.1:10808').trim();
  const rps = integerArg('--rps', 3, 1, 20);
  const timeoutMs = integerArg('--timeout-ms', 20_000, 1_000);
  const depth = integerArg('--depth', 20, 5, 100);
  const notionals = decimalListArg('--notionals', '3,5,10,20');
  const minVolume = decimalArg('--min-volume', '10000');
  const maxVolume = decimalArg('--max-volume', '0');
  const maxTickerAgeMs = integerArg('--max-ticker-age-ms', 900_000, 1_000);
  const maxOwnSpreadBps = decimalArg('--max-own-spread-bps', '300');
  const maxMinNotionalUsd = decimalArg('--max-min-notional-usd', '10');
  const minExecutableNotionalUsd = decimalArg('--min-executable-notional-usd', '5');
  const maxDepthCandidates = integerArg('--max-depth-candidates', 80, 1, 200);
  const top = integerArg('--top', 16, 8, 16);
  const durationMs = integerArg('--duration-ms', 10_800_000, 1_000);
  const outputPath = resolve(arg('--out', DEFAULT_OUT));
  if (process.argv.includes('--help')) {
    console.log(`Usage: npx tsx scripts/research-shared-spot-candidates.ts [options]
  --quote USDT --min-volume 10000 --max-own-spread-bps 300
  --max-min-notional-usd 10 --min-executable-notional-usd 5
  --notionals 3,5,10,20 --depth 20 --top 16 --max-depth-candidates 80
  --duration-ms 10800000 --out ${DEFAULT_OUT}
  --proxy socks5://127.0.0.1:10808`);
    return;
  }
  const loadResults = await Promise.all(
    DEFAULT_VENUES.map((venueId) => loadVenue(venueId, proxyUrl, rps, timeoutMs)),
  );
  for (const result of loadResults) {
    console.log(
      JSON.stringify({
        event: 'venue_loaded',
        venueId: result.venueId,
        markets: result.markets.length,
        tickers: result.tickers.length,
        currencies: result.currencies.length,
        elapsedMs: result.elapsedMs,
      }),
    );
    if (result.currencies.length === 0) {
      throw new Error(`${result.venueId} fetchCurrencies returned no contract metadata`);
    }
  }
  const currenciesByVenue = new Map(
    loadResults.map((result) => [result.venueId, result.currencies] as const),
  );
  const analysis = buildSpotIdentityAnalysis(loadResults.flatMap(tickerInputs), {
    quotes: [quote],
    now: Date.now(),
    maxTickerAgeMs,
    ...(minVolume.gt(0) ? { minQuoteVolumeUsd: minVolume } : {}),
    ...(maxVolume.gt(0) ? { maxQuoteVolumeUsd: maxVolume } : {}),
    maxPriceScaleRatio: new Decimal(10),
    currenciesByVenue,
  });
  const groups = analysis.verifiedGroups.filter((group) => group.venues.length === 2);
  const existing = collectExistingCaptures();
  console.log(
    JSON.stringify({
      event: 'universe_ready',
      verifiedContractGroups: groups.length,
      existingCaptureProcesses: existing.processes.length,
    }),
  );

  const rejectionReasons: Record<string, number> = {};
  const rejectionExamples: Array<Record<string, unknown>> = [];
  const dedupeExcluded: Array<Record<string, unknown>> = [];
  const prelim: Array<{
    group: SpotGroup & { contract: NonNullable<SpotGroup['contract']> };
    venues: CanonicalTicker[];
    minVolumeUsd: Decimal;
    sumVolumeUsd: Decimal;
    avgOwnSpreadBps: Decimal;
    bbo: {
      buyVenueId: string;
      sellVenueId: string;
      grossBps: Decimal;
      feeBps: Decimal;
      netBps: Decimal;
    };
    stepsPer5Usd: Decimal | null;
    commonAmountStep: Decimal | undefined;
    preliminaryScore: Decimal;
  }> = [];
  const reject = (base: string, reason: string): void => {
    rejectionReasons[reason] = (rejectionReasons[reason] ?? 0) + 1;
    if (rejectionExamples.length < 40) rejectionExamples.push({ base, reason });
  };
  for (const group of groups) {
    const base = group.base.trim().toUpperCase();
    const existingVenues = DEFAULT_VENUES.filter(
      (venueId) => existing.perVenue[venueId]?.[base] !== undefined,
    );
    if (existingVenues.length > 0) {
      dedupeExcluded.push({
        base,
        alreadyCapturedVenues: existingVenues,
        sources: Object.fromEntries(
          existingVenues.map((venueId) => [venueId, existing.perVenue[venueId]?.[base] ?? []]),
        ),
      });
      continue;
    }
    if (!group.contract) {
      reject(base, 'missing_contract_identity');
      continue;
    }
    const venues: CanonicalTicker[] = [];
    let reason: string | undefined;
    for (const venueId of DEFAULT_VENUES) {
      const ticker = group.venues.find((row) => row.venueId === venueId);
      if (!ticker) {
        reason = `missing_venue:${venueId}`;
        break;
      }
      if (ticker.base.trim().toUpperCase() !== base) {
        reason = `base_name_mismatch:${venueId}`;
        break;
      }
      if (!ticker.market.amountStep || !ticker.market.priceStep || !ticker.market.minNotional) {
        reason = `missing_precision_or_min_notional:${venueId}`;
        break;
      }
      if (ticker.market.minNotional.gt(maxMinNotionalUsd)) {
        reason = `min_notional_too_high:${venueId}`;
        break;
      }
      venues.push(ticker);
    }
    if (reason) {
      reject(base, reason);
      continue;
    }
    const volumes = venues
      .map((venue) => venue.quoteVolume)
      .filter((value): value is Decimal => value !== undefined && value.isFinite());
    if (volumes.length !== venues.length) {
      reject(base, 'missing_quote_volume');
      continue;
    }
    const minVolumeUsd = volumes.reduce(
      (minimum, value) => (value.lt(minimum) ? value : minimum),
      volumes[0]!,
    );
    const sumVolumeUsd = volumes.reduce((sum, value) => sum.plus(value), ZERO);
    const avgOwnSpreadBps = venues
      .map(ownSpreadBps)
      .reduce((sum, value) => sum.plus(value), ZERO)
      .div(venues.length);
    if (avgOwnSpreadBps.gt(maxOwnSpreadBps)) {
      reject(base, 'own_spread_too_wide');
      continue;
    }
    const bbo = bboRows(venues)[0];
    if (!bbo) {
      reject(base, 'missing_bbo');
      continue;
    }
    const stepsPer5Usd = stepsAt5Usd(venues);
    if (stepsPer5Usd !== null && stepsPer5Usd.lt(1)) {
      reject(base, 'amount_step_cannot_trade_5_usd');
      continue;
    }
    const volumeScore = clamp(
      new Decimal(Math.log10(Math.max(1, minVolumeUsd.toNumber()))).minus(4).div(3),
      ZERO,
      ONE,
    );
    const spreadScore = clamp(bbo.netBps.abs().div(200), ZERO, ONE);
    const tightness = clamp(ONE.minus(avgOwnSpreadBps.div(300)), ZERO, ONE);
    if (!group.contract) continue;
    prelim.push({
      group: group as SpotGroup & { contract: NonNullable<SpotGroup['contract']> },
      venues,
      minVolumeUsd,
      sumVolumeUsd,
      avgOwnSpreadBps,
      bbo,
      stepsPer5Usd,
      commonAmountStep: commonAmountStep(venues.map((venue) => venue.market.amountStep)),
      preliminaryScore: volumeScore
        .mul('0.3')
        .plus(spreadScore.mul('0.4'))
        .plus(tightness.mul('0.2')),
    });
  }

  prelim.sort(
    (left, right) =>
      right.preliminaryScore.comparedTo(left.preliminaryScore) ||
      right.minVolumeUsd.comparedTo(left.minVolumeUsd) ||
      left.group.base.localeCompare(right.group.base),
  );
  const depthTargets = prelim.slice(0, maxDepthCandidates);
  console.log(JSON.stringify({ event: 'depth_targets', count: depthTargets.length }));
  const adapterByVenue = new Map(loadResults.map((result) => [result.venueId, result.adapter]));
  const bookCache = new Map<string, Promise<OrderBookSnapshot>>();
  const fetchErrors: Array<Record<string, unknown>> = [];
  const evaluated: CandidateEvaluation[] = [];
  for (const [index, row] of depthTargets.entries()) {
    const books = new Map<string, DepthBookView>();
    await Promise.all(
      row.venues.map(async (venue) => {
        const adapter = adapterByVenue.get(venue.venueId);
        if (!adapter) return;
        const key = depthBookKey(venue);
        try {
          let pending = bookCache.get(key);
          if (!pending) {
            pending = fetchBookWithRetry(adapter, venue.exchangeSymbol, depth, timeoutMs);
            bookCache.set(key, pending);
          }
          const rawBook = await pending;
          books.set(key, { rawBook, book: normalizeBookForMarket(rawBook, venue.market) });
        } catch (error) {
          bookCache.delete(key);
          fetchErrors.push({
            base: row.group.base,
            venueId: venue.venueId,
            error: errorMessage(error),
          });
        }
      }),
    );
    if (books.size !== row.venues.length) {
      reject(row.group.base, 'orderbook_fetch_failed');
      continue;
    }
    const depthResult = evaluateDepthGroup(row.venues, books, notionals);
    if (depthResult.bestNetBps === null) {
      reject(row.group.base, 'no_executable_depth');
      continue;
    }
    const depthScore =
      depthResult.maxBothNotionalUsd === null
        ? ZERO
        : clamp(depthResult.maxBothNotionalUsd.div(20), ZERO, ONE);
    const spreadScore = clamp(depthResult.bestNetBps.abs().div(200), ZERO, ONE);
    const tightness = clamp(ONE.minus(row.avgOwnSpreadBps.div(300)), ZERO, ONE);
    evaluated.push({
      group: row.group,
      venues: row.venues,
      minVolumeUsd: row.minVolumeUsd,
      sumVolumeUsd: row.sumVolumeUsd,
      avgOwnSpreadBps: row.avgOwnSpreadBps,
      bboNetBps: row.bbo.netBps,
      bboDirection: `${row.bbo.buyVenueId}->${row.bbo.sellVenueId}`,
      maxBothNotionalUsd: depthResult.maxBothNotionalUsd,
      maxAnyNotionalUsd: depthResult.maxAnyNotionalUsd,
      bestDepthNetBps: depthResult.bestNetBps,
      bestDepthPnlUsd: depthResult.bestPnlUsd,
      stepsPer5Usd: row.stepsPer5Usd,
      commonAmountStep: row.commonAmountStep,
      score: clamp(
        new Decimal(Math.log10(Math.max(1, row.minVolumeUsd.toNumber()))).minus(4).div(3),
        ZERO,
        ONE,
      )
        .mul('0.3')
        .plus(spreadScore.mul('0.4'))
        .plus(depthScore.mul('0.15'))
        .plus(tightness.mul('0.15')),
      executions: depthResult.executions,
    });
    if ((index + 1) % 10 === 0 || index + 1 === depthTargets.length) {
      console.log(
        JSON.stringify({
          event: 'depth_progress',
          completed: index + 1,
          total: depthTargets.length,
        }),
      );
    }
  }

  const executable = evaluated.filter(
    (row) =>
      row.maxBothNotionalUsd !== null &&
      row.maxBothNotionalUsd.gte(minExecutableNotionalUsd) &&
      row.bestDepthNetBps !== null,
  );
  const strictEligible = executable
    .filter((row) => row.bestDepthNetBps!.gt(0))
    .sort(
      (left, right) =>
        right.score.comparedTo(left.score) ||
        right.minVolumeUsd.comparedTo(left.minVolumeUsd) ||
        left.group.base.localeCompare(right.group.base),
    );
  const nonPositive = executable
    .filter((row) => row.bestDepthNetBps!.lte(0))
    .sort(
      (left, right) =>
        right.score.comparedTo(left.score) ||
        right.minVolumeUsd.comparedTo(left.minVolumeUsd) ||
        left.group.base.localeCompare(right.group.base),
    );
  const selected = [...strictEligible, ...nonPositive].slice(0, top);
  const candidates: Array<Record<string, unknown>> = [];
  for (const [index, row] of selected.entries()) {
    const markets: Record<string, unknown> = {};
    for (const venue of row.venues) {
      markets[venue.venueId] = {
        exchangeSymbol: venue.exchangeSymbol,
        unifiedSymbol: venue.market.unifiedSymbol,
        bid: venue.bid.toFixed(),
        ask: venue.ask.toFixed(),
        ownSpreadBps: ownSpreadBps(venue).toFixed(),
        quoteVolume24hUsd: venue.quoteVolume?.toFixed() ?? null,
        priceStep: venue.market.priceStep?.toFixed() ?? null,
        amountStep: venue.market.amountStep?.toFixed() ?? null,
        minAmount: venue.market.minAmount?.toFixed() ?? null,
        minNotional: venue.market.minNotional?.toFixed() ?? null,
        takerFeeBps: venue.takerFeeBps.toFixed(),
        feeSource: venue.feeSource,
      };
    }
    candidates.push({
      rank: index + 1,
      base: row.group.base,
      quote: row.group.quote,
      identity: {
        status: 'verified',
        chain: row.group.contract.chain,
        contract: row.group.contract.address,
        source:
          'ccxt:fetchCurrencies networks with matching normalized chain+address on both venues',
      },
      markets,
      volume: {
        minVenueQuoteVolume24hUsd: row.minVolumeUsd.toFixed(),
        sumQuoteVolume24hUsd: row.sumVolumeUsd.toFixed(),
      },
      bbo: {
        bestDirection: row.bboDirection,
        netBps: row.bboNetBps.toFixed(),
      },
      spreadStatus: row.bestDepthNetBps!.gt(0) ? 'positive_depth_net' : 'non_positive_depth_net',
      execution: {
        probeNotionalUsd: notionals.map((value) => value.toFixed()),
        commonAmountStep: row.commonAmountStep?.toFixed() ?? null,
        stepsPer5Usd: row.stepsPer5Usd?.toFixed() ?? null,
        maxExecutableBothNotionalUsd: row.maxBothNotionalUsd?.toFixed() ?? null,
        maxExecutableAnyNotionalUsd: row.maxAnyNotionalUsd?.toFixed() ?? null,
        bestDepthNetBps: row.bestDepthNetBps?.toFixed() ?? null,
        bestDepthPnlUsd: row.bestDepthPnlUsd?.toFixed() ?? null,
        directions: row.executions,
      },
      score: row.score.toFixed(),
    });
  }

  const bases = candidates.map((candidate) => String(candidate.base));
  const baseArg = bases.join(',');
  const report = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    researchOnly: true,
    doesNotPlaceOrders: true,
    mode: 'gate-bitget-shared-usdt-spot-candidates',
    params: {
      venues: [...DEFAULT_VENUES],
      quote,
      minVolumeUsd: minVolume.toFixed(),
      maxVolumeUsd: maxVolume.toFixed(),
      maxTickerAgeMs,
      maxOwnSpreadBps: maxOwnSpreadBps.toFixed(),
      maxMinNotionalUsd: maxMinNotionalUsd.toFixed(),
      minExecutableNotionalUsd: minExecutableNotionalUsd.toFixed(),
      probeNotionalUsd: notionals.map((value) => value.toFixed()),
      depth,
      maxDepthCandidates,
      top,
    },
    identityPolicy: {
      requiresExplicitContractAddress: true,
      requiresSameNormalizedChainAndAddress: true,
      unknownIdentity: 'excluded',
      symbolOnlyMatch: 'excluded',
    },
    venueLoads: loadResults.map((result) => ({
      venueId: result.venueId,
      markets: result.markets.length,
      tickers: result.tickers.length,
      currencies: result.currencies.length,
      elapsedMs: result.elapsedMs,
    })),
    universe: {
      verifiedContractGroupCount: groups.length,
      unknownIdentityPairCount: analysis.unknownIdentityPairs.length,
      identityConflictCount: analysis.identityConflicts.length,
      identityAmbiguousCount: analysis.identityAmbiguous.length,
      preliminaryCandidateCount: prelim.length,
      depthEvaluatedCount: evaluated.length,
      strictEligibleCount: strictEligible.length,
    },
    existingCaptures: {
      perVenueBases: existing.perVenue,
      processes: existing.processes,
      policy:
        'A base is excluded if any active same-venue capture already subscribes to it; one shared --bases list is used for both venues.',
    },
    dedupe: { excludedFromCandidates: dedupeExcluded },
    candidates,
    candidateSummary: {
      selectedCount: candidates.length,
      meetsRequestedMinimum: candidates.length >= 8,
      positiveDepthNetCount: candidates.filter(
        (candidate) => candidate.spreadStatus === 'positive_depth_net',
      ).length,
      nonPositiveDepthNetCount: candidates.filter(
        (candidate) => candidate.spreadStatus === 'non_positive_depth_net',
      ).length,
      bases,
    },
    rejections: {
      counts: rejectionReasons,
      examples: rejectionExamples,
      orderbookFetchErrors: fetchErrors,
    },
    capturePlan: {
      suggestedDurationMs: durationMs,
      wsTicks: `npx tsx scripts/capture-ws-ticks.ts --venues gateio,bitget --bases ${baseArg} --duration-ms ${durationMs} --coalesce-ms 250 --depth 20 --rps 2 --db ${DEFAULT_DB_DIR}/shared-candidates-ws-ticks.sqlite --proxy socks5://127.0.0.1:10808`,
      publicTrades: `npx tsx scripts/capture-public-trades.ts --venues gateio,bitget --bases ${baseArg} --duration-ms ${durationMs} --db ${DEFAULT_DB_DIR}/shared-candidates-public-trades.sqlite --proxy socks5://127.0.0.1:10808`,
      note: 'Use new databases under data/ticks/strict-h/; do not point these at the already-running strict-h capture DBs.',
    },
    elapsedMs: Date.now() - startedAt,
  };
  mkdirSync(dirname(outputPath), { recursive: true });
  writeFileSync(outputPath, `${JSON.stringify(jsonSafe(report), null, 2)}\n`, 'utf8');
  console.log(
    JSON.stringify({
      event: 'shared_candidates_report',
      out: outputPath,
      selected: candidates.length,
      bases,
      strictEligible: strictEligible.length,
      dedupeExcluded: dedupeExcluded.length,
      elapsedMs: Date.now() - startedAt,
    }),
  );
  for (const candidate of candidates) {
    const markets = candidate.markets as Record<string, { quoteVolume24hUsd?: string }>;
    console.log(
      `#${candidate.rank} ${candidate.base}/USDT ${(candidate.identity as { chain: string }).chain}:${(candidate.identity as { contract: string }).contract} ` +
        `minVol=${candidate.volume && (candidate.volume as { minVenueQuoteVolume24hUsd: string }).minVenueQuoteVolume24hUsd} ` +
        `bboNet=${(candidate.bbo as { netBps: string }).netBps}bps ` +
        `depthBoth=${(candidate.execution as { maxExecutableBothNotionalUsd: string | null }).maxExecutableBothNotionalUsd ?? '?'} ` +
        `gateVol=${markets.gateio?.quoteVolume24hUsd ?? '?'} bitgetVol=${markets.bitget?.quoteVolume24hUsd ?? '?'}`,
    );
  }
  await Promise.allSettled(loadResults.map(async (result) => result.adapter.close?.()));
}

const invokedPath = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : '';
if (import.meta.url === invokedPath) {
  main().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
}
