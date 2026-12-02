import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { Decimal } from '@arb/core';
import {
  loadMakerQueueData,
  makerMarketKey,
  parseMarketMetadataBundle,
} from './lib/maker-queue.js';
import {
  buildCrossMarketPortfolioCsv,
  runCrossMarketPortfolioReplay,
  serializeCrossMarketPortfolioResult,
} from './lib/cross-market-portfolio.js';

function optionValue(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index < 0) return undefined;
  const value = args[index + 1];
  if (value === undefined || value.startsWith('--')) throw new Error(`${name} requires a value`);
  return value;
}

function requiredOption(args: readonly string[], name: string): string {
  const value = optionValue(args, name);
  if (value === undefined) throw new Error(`${name} is required`);
  return value;
}

function decimalArg(raw: string, label: string): Decimal {
  const value = new Decimal(raw.trim());
  if (!value.isFinite() || value.lt(0)) throw new Error(`${label} must be non-negative and finite`);
  return value;
}

function positiveDecimalArg(raw: string, label: string): Decimal {
  const value = decimalArg(raw, label);
  if (value.lte(0)) throw new Error(`${label} must be positive`);
  return value;
}

function integerArg(raw: string | undefined, label: string, fallback: number, minimum = 0): number {
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < minimum) {
    throw new Error(`${label} must be an integer >= ${minimum}`);
  }
  return value;
}

function timestampArg(raw: string, label: string): number {
  const numeric = Number(raw);
  if (Number.isInteger(numeric) && numeric > 0) return numeric;
  const parsed = Date.parse(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`${label} must be a positive epoch-millisecond integer or ISO timestamp`);
  }
  return parsed;
}

function csvList(raw: string, label: string): string[] {
  const values = raw
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  if (values.length === 0) throw new Error(`${label} must contain at least one value`);
  return values;
}

function venueDecimalMap(raw: string, label: string): Record<string, Decimal> {
  const result: Record<string, Decimal> = {};
  for (const entry of csvList(raw, label)) {
    const equals = entry.indexOf('=');
    if (equals <= 0 || equals === entry.length - 1) {
      throw new Error(`${label} entry must be venue=value: ${entry}`);
    }
    const venueId = entry.slice(0, equals).trim().toLowerCase();
    if (!venueId) throw new Error(`${label} entry has an empty venue: ${entry}`);
    if (result[venueId] !== undefined) throw new Error(`${label} repeats venue ${venueId}`);
    result[venueId] = decimalArg(entry.slice(equals + 1), `${label} ${venueId}`);
  }
  return result;
}

function initialBaseMap(raw: string | undefined): Record<string, Record<string, Decimal>> {
  const result: Record<string, Record<string, Decimal>> = {};
  if (raw === undefined) return result;
  for (const entry of csvList(raw, '--initial-base')) {
    const equals = entry.indexOf('=');
    if (equals <= 0 || equals === entry.length - 1) {
      throw new Error(`--initial-base entry must be venue:symbol=value: ${entry}`);
    }
    const pair = entry.slice(0, equals);
    const colon = pair.indexOf(':');
    if (colon <= 0 || colon === pair.length - 1) {
      throw new Error(`--initial-base entry must be venue:symbol=value: ${entry}`);
    }
    const venueId = pair.slice(0, colon).trim().toLowerCase();
    const symbol = pair
      .slice(colon + 1)
      .trim()
      .toUpperCase();
    if (!venueId || !symbol)
      throw new Error(`--initial-base has an empty venue or symbol: ${entry}`);
    result[venueId] ??= {};
    if (result[venueId]![symbol] !== undefined) {
      throw new Error(`--initial-base repeats ${venueId}:${symbol}`);
    }
    result[venueId]![symbol] = decimalArg(entry.slice(equals + 1), `--initial-base ${entry}`);
  }
  return result;
}

function feeFallbacksFromMetadata(
  metadata: ReadonlyMap<string, { feeTakerBps?: Decimal }>,
  venues: readonly string[],
  symbols: readonly string[],
): Record<string, Decimal> {
  const fees: Record<string, Decimal> = {};
  for (const venueId of venues) {
    const values = symbols.map(
      (symbol) => metadata.get(makerMarketKey(venueId, symbol))?.feeTakerBps,
    );
    if (values.some((value) => value === undefined)) {
      throw new Error(
        `missing taker fee metadata for ${venueId}; pass --fees ${venueId}=bps explicitly`,
      );
    }
    const first = values[0]!;
    if (values.some((value) => !value!.eq(first))) {
      throw new Error(`inconsistent taker fee metadata for ${venueId}; pass --fees explicitly`);
    }
    fees[venueId] = first;
  }
  return fees;
}

function main(): void {
  const ticksDbPath = resolve(requiredOption(process.argv, '--ticks-db'));
  const tradesDbPath = resolve(optionValue(process.argv, '--trades-db') ?? ticksDbPath);
  const marketMetadataPath = resolve(requiredOption(process.argv, '--market-metadata'));
  const venues = csvList(requiredOption(process.argv, '--venues'), '--venues').map((venue) =>
    venue.toLowerCase(),
  );
  const symbols = csvList(requiredOption(process.argv, '--symbols'), '--symbols').map((symbol) =>
    symbol.toUpperCase(),
  );
  const snapshotStart = timestampArg(
    requiredOption(process.argv, '--snapshot-start'),
    '--snapshot-start',
  );
  const snapshotEnd = timestampArg(
    requiredOption(process.argv, '--snapshot-end'),
    '--snapshot-end',
  );
  const trainFraction = Number(optionValue(process.argv, '--train-fraction') ?? '0.5');
  if (!Number.isFinite(trainFraction) || trainFraction <= 0 || trainFraction >= 1) {
    throw new Error('--train-fraction must be greater than 0 and less than 1');
  }
  if (snapshotStart >= snapshotEnd)
    throw new Error('--snapshot-start must be before --snapshot-end');
  const cutoffAt = snapshotStart + Math.floor((snapshotEnd - snapshotStart) * trainFraction);
  if (cutoffAt <= snapshotStart || cutoffAt >= snapshotEnd) {
    throw new Error('derived cutoff must be strictly inside the snapshot window');
  }
  const maxBookAgeMs = integerArg(
    optionValue(process.argv, '--max-book-age-ms'),
    '--max-book-age-ms',
    5_000,
    0,
  );
  const latencyMs = integerArg(optionValue(process.argv, '--latency-ms'), '--latency-ms', 250, 0);
  const depth = integerArg(optionValue(process.argv, '--depth'), '--depth', 20, 1);
  const clipQuoteUsd = positiveDecimalArg(
    optionValue(process.argv, '--clip-usd') ?? '1',
    '--clip-usd',
  );
  const minNetBps = decimalArg(optionValue(process.argv, '--min-net-bps') ?? '0', '--min-net-bps');
  const initialUsdtByVenue = venueDecimalMap(
    requiredOption(process.argv, '--initial-usdt'),
    '--initial-usdt',
  );
  const initialBaseByVenueSymbol = initialBaseMap(optionValue(process.argv, '--initial-base'));
  const initialBaseBudgetRaw = optionValue(process.argv, '--initial-base-usd');
  if (initialBaseBudgetRaw === undefined && Object.keys(initialBaseByVenueSymbol).length === 0)
    throw new Error('one of --initial-base or --initial-base-usd is required');
  if (initialBaseBudgetRaw !== undefined && Object.keys(initialBaseByVenueSymbol).length > 0)
    throw new Error('--initial-base and --initial-base-usd are mutually exclusive');
  const initialBaseBudgetUsd =
    initialBaseBudgetRaw === undefined
      ? new Decimal(0)
      : positiveDecimalArg(initialBaseBudgetRaw, '--initial-base-usd');
  const rawMetadata = JSON.parse(
    readFileSync(marketMetadataPath, 'utf8').replace(/^\uFEFF/, ''),
  ) as unknown;
  const metadata = parseMarketMetadataBundle(rawMetadata, venues, symbols);
  const feeOverrides = optionValue(process.argv, '--fees');
  const feesBps =
    feeOverrides === undefined
      ? feeFallbacksFromMetadata(metadata, venues, symbols)
      : venueDecimalMap(feeOverrides, '--fees');

  const data = loadMakerQueueData({
    ticksDbPath,
    tradesDbPath,
    venues,
    symbols,
    maxBookDepth: depth,
  });
  const result = runCrossMarketPortfolioReplay({
    books: data.books,
    trades: data.trades,
    markets: metadata,
    venues,
    symbols,
    startAt: snapshotStart,
    cutoffAt,
    endAt: snapshotEnd,
    maxBookAgeMs,
    latencyMs,
    feesBps,
    initialUsdtByVenue,
    initialBaseByVenueSymbol,
    initialBaseBudgetUsd,
    clipQuoteUsd,
    minNetBps,
  });
  const payload = {
    ...serializeCrossMarketPortfolioResult(result),
    source: {
      ticksDb: ticksDbPath,
      tradesDb: tradesDbPath,
      marketMetadata: marketMetadataPath,
      dataMode: data.stats.replay?.dataMode ?? 'UNKNOWN',
      continuousRecording: data.stats.replay?.continuousRecording ?? null,
      tickRowsRead: data.stats.ticks.rowsRead,
      websocketRows: data.stats.ticks.websocketRows,
      tradeRowsRead: data.stats.trades.rowsRead,
      usableTradeRows: data.stats.trades.usableRows,
      firstTickAt: data.stats.ticks.firstAt,
      lastTickAt: data.stats.ticks.lastAt,
    },
    caveats: [
      'Public WebSocket L2 snapshots and public trade activity only; no private fills or API calls.',
      'Signals use only books available at triggerAt; execution walks the latest real books available at triggerAt + latencyMs.',
      'Entry cash is shared by all symbols per venue; inventory is separate by venue and symbol; no transfers or borrowing.',
      'With --initial-base-usd, each venue/symbol buys that quote amount from its fresh start book; entry fees and shared cash are deducted before trading.',
      'Train and test are independent reset evaluations. Continuous starts once at snapshot-start and is the portfolio lifecycle evidence.',
      'Terminal liquidation and buy-hold use the same executable taker constraints and fees; any residual or unknown makes strategy PnL UNKNOWN.',
    ],
  };
  const outPath = resolve(
    optionValue(process.argv, '--out') ??
      `data/backtests/cross-market-portfolio-${new Date().toISOString().replace(/[:.]/g, '-')}.json`,
  );
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  const csvPath = outPath.replace(/\.json$/i, '.csv');
  writeFileSync(csvPath, buildCrossMarketPortfolioCsv(result), 'utf8');
  console.log(
    JSON.stringify({
      out: outPath,
      csv: csvPath,
      strictPositiveReturn: result.strict.strictPositiveReturn,
      strictReasons: result.strict.reasons,
      train: {
        fills: result.train.completeTwoLegFillCount,
        pnlUsd: result.train.pnlUsd?.toFixed() ?? null,
        buyHoldLiquidationPnlUsd: result.train.buyHold.liquidationPnlUsd?.toFixed() ?? null,
      },
      test: {
        fills: result.test.completeTwoLegFillCount,
        pnlUsd: result.test.pnlUsd?.toFixed() ?? null,
        buyHoldLiquidationPnlUsd: result.test.buyHold.liquidationPnlUsd?.toFixed() ?? null,
      },
      continuous: {
        fills: result.continuous.completeTwoLegFillCount,
        pnlUsd: result.continuous.pnlUsd?.toFixed() ?? null,
        buyHoldLiquidationPnlUsd: result.continuous.buyHold.liquidationPnlUsd?.toFixed() ?? null,
      },
    }),
  );
}

main();
