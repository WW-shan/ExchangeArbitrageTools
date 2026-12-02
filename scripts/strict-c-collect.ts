import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import type { Exchange, MarketInterface, Ticker } from 'ccxt';
import {
  DAY_MS,
  buildCoverage,
  buildMarketSpec,
  collectCandles,
  collectFundingHistory,
  createExchange,
  errorText,
  parseVenues,
  redactProxy,
  selectUniverse,
  type CollectionSummary,
  type CollectionSummaryEntry,
  type StrictCDataset,
  type VenueId,
} from './strict-c-lib.js';

const DEFAULT_PROXY = process.env.ARB_SOCKS_PROXY ?? 'socks5://127.0.0.1:10808';
const DEFAULT_OUT_DIR = 'data/backtests/strict-c';

interface CollectorArgs {
  venues: VenueId[];
  days: number;
  maxBases: number;
  minSpotVolumeUsd: number;
  bases: string[];
  outDir: string;
  proxyUrl: string;
  timeoutMs: number;
  force: boolean;
}

function argValue(args: readonly string[], name: string, fallback: string): string {
  const index = args.indexOf(name);
  const value = index >= 0 ? args[index + 1] : undefined;
  return value && !value.startsWith('--') ? value : fallback;
}

function numericArg(args: readonly string[], name: string, fallback: number): number {
  const parsed = Number(argValue(args, name, String(fallback)));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function parseCollectorArgs(args: readonly string[]): CollectorArgs | null {
  if (args.includes('--help') || args.includes('-h')) return null;
  const proxyUrl = args.includes('--no-proxy') ? '' : argValue(args, '--proxy', DEFAULT_PROXY);
  const venues = parseVenues(argValue(args, '--venues', 'gateio,bitget'));
  return {
    venues: venues.length > 0 ? venues : ['gateio', 'bitget'],
    days: Math.max(30, Math.min(180, numericArg(args, '--days', 180))),
    maxBases: Math.max(1, Math.floor(numericArg(args, '--max-bases', 30))),
    minSpotVolumeUsd: numericArg(args, '--min-spot-volume-usd', 1_000_000),
    bases: argValue(args, '--bases', '')
      .split(',')
      .map((item) => item.trim().toUpperCase())
      .filter(Boolean),
    outDir: argValue(args, '--out-dir', DEFAULT_OUT_DIR),
    proxyUrl,
    timeoutMs: Math.max(5_000, numericArg(args, '--timeout-ms', 30_000)),
    force: args.includes('--force'),
  };
}

interface VenueExchangePair {
  spot: Exchange;
  swap: Exchange;
  spotMarkets: Record<string, MarketInterface>;
  swapMarkets: Record<string, MarketInterface>;
  spotTickers: Record<string, Ticker>;
}

async function loadVenuePair(venue: VenueId, args: CollectorArgs): Promise<VenueExchangePair> {
  const spot = createExchange(venue, 'spot', args.proxyUrl, args.timeoutMs);
  const swap = createExchange(venue, 'swap', args.proxyUrl, args.timeoutMs);
  const [spotMarketsRaw, swapMarketsRaw, spotTickersRaw] = await Promise.all([
    spot.loadMarkets(),
    swap.loadMarkets(),
    spot.fetchTickers(),
  ]);
  return {
    spot,
    swap,
    spotMarkets: spotMarketsRaw as unknown as Record<string, MarketInterface>,
    swapMarkets: swapMarketsRaw as unknown as Record<string, MarketInterface>,
    spotTickers: spotTickersRaw as unknown as Record<string, Ticker>,
  };
}

function datasetPath(outDir: string, venue: VenueId, base: string): string {
  return join(outDir, 'raw', venue, `${base}.json`);
}

function coverageDays(dataset: StrictCDataset): number | null {
  const starts = [
    dataset.coverage.fundingStart,
    dataset.coverage.spotStart,
    dataset.coverage.markStart,
  ].filter((value): value is number => value !== null);
  const ends = [
    dataset.coverage.fundingEnd,
    dataset.coverage.spotEnd,
    dataset.coverage.markEnd,
  ].filter((value): value is number => value !== null);
  if (starts.length === 0 || ends.length === 0) return null;
  return (Math.min(...ends) - Math.max(...starts)) / DAY_MS;
}

async function collectOne(input: {
  venue: VenueId;
  base: string;
  spotMarket: MarketInterface;
  perpMarket: MarketInterface;
  spotQuoteVolume24hUsd: number;
  pair: VenueExchangePair;
  args: CollectorArgs;
  start: number;
  end: number;
}): Promise<{ dataset?: StrictCDataset; entry: CollectionSummaryEntry }> {
  const { venue, base, spotMarket, perpMarket, pair, args, start, end } = input;
  const warnings: string[] = [];
  try {
    const funding = await collectFundingHistory(venue, pair.swap, perpMarket, start, end);
    if (funding.length === 0) throw new Error('no funding history rows');
    const spotCandles = await collectCandles({
      exchange: pair.spot,
      symbol: String(spotMarket.symbol),
      timeframe: '1h',
      start,
      end,
      pageLimit: venue === 'gateio' ? 900 : 200,
      markPrice: false,
    });
    if (spotCandles.length === 0) throw new Error('no spot candles');
    const markCandles = await collectCandles({
      exchange: pair.swap,
      symbol: String(perpMarket.symbol),
      timeframe: '1h',
      start,
      end,
      pageLimit: venue === 'gateio' ? 900 : 200,
      markPrice: true,
    });
    if (markCandles.length === 0) throw new Error('no mark candles');
    const coverage = buildCoverage(funding, spotCandles, markCandles, start, end);
    if (coverage.fundingCoverageRatio !== null && coverage.fundingCoverageRatio < 0.9) {
      warnings.push(`funding coverage ${(coverage.fundingCoverageRatio * 100).toFixed(1)}%`);
    }
    if (coverage.spotCoverageRatio !== null && coverage.spotCoverageRatio < 0.9) {
      warnings.push(`spot coverage ${(coverage.spotCoverageRatio * 100).toFixed(1)}%`);
    }
    if (coverage.markCoverageRatio !== null && coverage.markCoverageRatio < 0.9) {
      warnings.push(`mark coverage ${(coverage.markCoverageRatio * 100).toFixed(1)}%`);
    }
    const dataset: StrictCDataset = {
      schemaVersion: 1,
      venue,
      base,
      spec: buildMarketSpec(venue, spotMarket, perpMarket, input.spotQuoteVolume24hUsd),
      funding,
      spotCandles,
      markCandles,
      coverage,
      warnings,
      collectedAt: new Date().toISOString(),
    };
    const target = datasetPath(args.outDir, venue, base);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, JSON.stringify(dataset), 'utf8');
    return {
      dataset,
      entry: {
        venue,
        base,
        status: warnings.length > 0 ? 'partial' : 'ok',
        fundingRows: funding.length,
        spotCandles: spotCandles.length,
        markCandles: markCandles.length,
        coverageDays: coverageDays(dataset),
        fundingIntervalHours: coverage.fundingIntervalHours,
        fundingCoverageRatio: coverage.fundingCoverageRatio,
        error: null,
      },
    };
  } catch (error) {
    return {
      entry: {
        venue,
        base,
        status: 'error',
        fundingRows: 0,
        spotCandles: 0,
        markCandles: 0,
        coverageDays: null,
        fundingIntervalHours: null,
        fundingCoverageRatio: null,
        error: errorText(error),
      },
    };
  }
}

async function loadExisting(path: string): Promise<StrictCDataset | null> {
  if (!existsSync(path)) return null;
  try {
    const raw = JSON.parse(await readFile(path, 'utf8')) as StrictCDataset;
    return raw.schemaVersion === 1 ? raw : null;
  } catch {
    return null;
  }
}

export async function runCollector(args: CollectorArgs): Promise<CollectionSummary> {
  const end = Date.now();
  const start = end - args.days * DAY_MS;
  const entries: CollectionSummaryEntry[] = [];
  const universe: CollectionSummary['universe'] = [];
  const pairs = new Map<VenueId, VenueExchangePair>();

  try {
    for (const venue of args.venues) {
      const pair = await loadVenuePair(venue, args);
      pairs.set(venue, pair);
      const candidates = selectUniverse({
        venue,
        spotMarkets: pair.spotMarkets,
        swapMarkets: pair.swapMarkets,
        spotTickers: pair.spotTickers,
        maxBases: args.maxBases,
        minSpotVolumeUsd: args.minSpotVolumeUsd,
        ...(args.bases.length > 0 ? { bases: args.bases } : {}),
      });
      console.log(`[strict-c] ${venue}: ${candidates.length} candidate bases`);
      for (const candidate of candidates) {
        universe.push({
          venue,
          base: candidate.base,
          spotSymbol: String(candidate.spotMarket.symbol),
          perpSymbol: String(candidate.perpMarket.symbol),
          spotQuoteVolume24hUsd: candidate.spotQuoteVolume24hUsd,
        });
        const target = datasetPath(args.outDir, venue, candidate.base);
        if (!args.force) {
          const existing = await loadExisting(target);
          if (existing) {
            entries.push({
              venue,
              base: candidate.base,
              status: 'resumed',
              fundingRows: existing.funding.length,
              spotCandles: existing.spotCandles.length,
              markCandles: existing.markCandles.length,
              coverageDays: coverageDays(existing),
              fundingIntervalHours: existing.coverage.fundingIntervalHours,
              fundingCoverageRatio: existing.coverage.fundingCoverageRatio,
              error: null,
            });
            console.log(`[strict-c] ${venue} ${candidate.base}: resumed`);
            continue;
          }
        }
        const result = await collectOne({
          venue,
          base: candidate.base,
          spotMarket: candidate.spotMarket,
          perpMarket: candidate.perpMarket,
          spotQuoteVolume24hUsd: candidate.spotQuoteVolume24hUsd,
          pair,
          args,
          start,
          end,
        });
        entries.push(result.entry);
        const statusText = result.entry.error
          ? `error ${result.entry.error}`
          : `${result.entry.fundingRows} funding / ${result.entry.spotCandles} spot / ${result.entry.markCandles} mark`;
        console.log(`[strict-c] ${venue} ${candidate.base}: ${statusText}`);
        await new Promise((resolveSleep) => setTimeout(resolveSleep, 120));
      }
    }
  } finally {
    for (const pair of pairs.values()) {
      await Promise.allSettled([pair.spot.close(), pair.swap.close()]);
    }
  }

  const summary: CollectionSummary = {
    mode: 'READ_ONLY_STRICT_C_FUNDING_HISTORY_COLLECTION',
    generatedAt: new Date().toISOString(),
    proxy: redactProxy(args.proxyUrl),
    days: args.days,
    venues: args.venues,
    universe,
    entries,
    dataNotes: [
      'Only public market-data endpoints are used; no API key, balance, order, transfer or private endpoint is touched.',
      'Gate funding-rate history is bounded to about 180 days; Bitget history is bounded to about 90 days even when an older start is requested.',
      'BTC/USDT-like spot candles and perpetual mark candles are collected as 1h OHLCV through public endpoints.',
      'Borrow rates, private fee tiers, transfer times and account-specific leverage are not available in this read-only collection and remain UNKNOWN.',
      'A dataset may be partial when an exchange lists the market recently or when public history coverage is incomplete; the backtest must respect coverage.',
    ],
  };
  await mkdir(args.outDir, { recursive: true });
  await writeFile(
    join(args.outDir, 'collection-summary.json'),
    JSON.stringify(summary, null, 2),
    'utf8',
  );
  const header =
    'venue,base,status,funding_rows,spot_candles,mark_candles,coverage_days,funding_interval_hours,funding_coverage_ratio,error';
  const lines = entries.map((entry) =>
    [
      entry.venue,
      entry.base,
      entry.status,
      entry.fundingRows,
      entry.spotCandles,
      entry.markCandles,
      entry.coverageDays !== null ? entry.coverageDays.toFixed(2) : '',
      entry.fundingIntervalHours !== null ? entry.fundingIntervalHours.toFixed(2) : '',
      entry.fundingCoverageRatio !== null ? entry.fundingCoverageRatio.toFixed(4) : '',
      entry.error ? `"${entry.error.replaceAll('"', '""')}"` : '',
    ].join(','),
  );
  await writeFile(
    join(args.outDir, 'collection-summary.csv'),
    [header, ...lines].join('\n') + '\n',
    'utf8',
  );
  return summary;
}

function printHelp(): void {
  console.log(`Strict-C read-only spot/perp funding-history collector.

Usage:
  npx tsx scripts/strict-c-collect.ts [options]

Options:
  --venues gateio,bitget          Venues to collect (default both)
  --days 180                      Lookback days (30..180, default 180)
  --max-bases 30                  Max bases per venue (default 30)
  --min-spot-volume-usd 1000000   Min spot 24h quote volume
  --bases BTC,ETH                 Explicit bases instead of volume ranking
  --out-dir data/backtests/strict-c
  --proxy <url>                   SOCKS5 proxy (default ${DEFAULT_PROXY})
  --no-proxy                      Disable proxy
  --timeout-ms 30000
  --force                         Recollect existing datasets
`);
}

async function main(): Promise<void> {
  const args = parseCollectorArgs(process.argv.slice(2));
  if (!args) {
    printHelp();
    return;
  }
  const summary = await runCollector(args);
  const ok = summary.entries.filter(
    (entry) => entry.status === 'ok' || entry.status === 'resumed',
  ).length;
  const partial = summary.entries.filter((entry) => entry.status === 'partial').length;
  const failed = summary.entries.filter((entry) => entry.status === 'error').length;
  console.log(`[strict-c] done: ${ok} ok/resumed, ${partial} partial, ${failed} error`);
  console.log(`[strict-c] summary: ${resolve(args.outDir, 'collection-summary.json')}`);
  if (failed > 0) process.exitCode = 2;
}

const invokedDirectly = process.argv[1]?.replaceAll('\\', '/').endsWith('/strict-c-collect.ts');
if (invokedDirectly) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
