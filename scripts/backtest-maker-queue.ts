import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Decimal } from '@arb/core';
import {
  DEFAULT_QUEUE_PARAMETERS,
  MAKER_QUEUE_THRESHOLDS,
  QUEUE_MODELS,
  assessLedger,
  buildLedgerCurve,
  loadMakerQueueData,
  marketConstraintsFromMetadata,
  parseMarketMetadataBundle,
  runMakerQueueBacktest,
  splitTimeWindows,
  summarizeLedger,
  venueFeesFromMetadata,
  type AssessmentStatus,
  type MakerQueueData,
  type InventoryMarkToMarketResult,
  type MakerQueueLoadStats,
  type MarketConstraints,
  type ModelRunResult,
  type VenueFees,
} from './lib/maker-queue.js';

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

function decimalArg(
  args: readonly string[],
  name: string,
  fallback: string,
  options: { allowZero?: boolean; allowNegative?: boolean } = {},
): Decimal {
  const raw = optionValue(args, name) ?? fallback;
  const value = new Decimal(raw);
  if (!value.isFinite()) throw new Error(`${name} must be finite`);
  if (!options.allowNegative && value.lt(0)) throw new Error(`${name} must be non-negative`);
  if (options.allowZero === false && value.lte(0)) throw new Error(`${name} must be positive`);
  return value;
}

function parseVenueBps(raw: string | undefined): Map<string, Decimal> {
  const result = new Map<string, Decimal>();
  if (raw === undefined || raw.trim() === '') return result;
  for (const entry of raw.split(',')) {
    const text = entry.trim();
    if (text === '') continue;
    const equals = text.indexOf('=');
    if (equals <= 0 || equals === text.length - 1) {
      throw new Error(`invalid fee entry ${text}; expected venue=bps`);
    }
    const venueId = text.slice(0, equals).trim().toLowerCase();
    const value = new Decimal(text.slice(equals + 1).trim());
    if (venueId === '' || !value.isFinite() || value.lt(0)) {
      throw new Error(`invalid fee entry ${text}; expected venue=non-negative-bps`);
    }
    result.set(venueId, value);
  }
  return result;
}

function decimalJson(value: Decimal | null): string | null {
  return value === null ? null : value.toFixed();
}

function jsonSafe(value: unknown): unknown {
  if (value instanceof Decimal) return value.toFixed();
  if (Array.isArray(value)) return value.map(jsonSafe);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, entry]) => [
        key,
        jsonSafe(entry),
      ]),
    );
  }
  return value;
}

function serializeDecision(
  model: ModelRunResult,
  split: 'train' | 'test',
): Record<string, unknown> {
  const result = model[split];
  return {
    status: result.decision.status,
    reasons: result.decision.reasons,
    strictReady: false,
    summary: {
      orders: result.summary.orders,
      filledOrders: result.summary.filledOrders,
      fullFills: result.summary.fullFills,
      partialFills: result.summary.partialFills,
      expiredOrders: result.summary.expiredOrders,
      unknownOrders: result.summary.unknownOrders,
      fillRate: result.summary.fillRate,
      totalFilledQuantity: decimalJson(result.summary.totalFilledQuantity),
      meanTimeToFirstFillMs: result.summary.meanTimeToFirstFillMs,
      meanTimeToFullFillMs: result.summary.meanTimeToFullFillMs,
      markout1sBps: decimalJson(result.summary.markout1sBps),
      markout10sBps: decimalJson(result.summary.markout10sBps),
      markout60sBps: decimalJson(result.summary.markout60sBps),
      makerFeeUsd: decimalJson(result.summary.makerFeeUsd),
      hedgeFeeUsd: decimalJson(result.summary.hedgeFeeUsd),
      realizedPnlUsd: decimalJson(result.summary.realizedPnlUsd),
      inventoryMarkoutUsd: decimalJson(result.summary.inventoryMarkoutUsd),
      netPnlUsd: decimalJson(result.summary.netPnlUsd),
      buyHoldPnlUsd: decimalJson(result.summary.buyHoldPnlUsd),
      netVsBuyHoldUsd: decimalJson(result.summary.netVsBuyHoldUsd),
      knownRealizedPnlSubtotalUsd: decimalJson(result.summary.knownRealizedPnlSubtotalUsd),
      knownInventoryMarkoutSubtotalUsd: decimalJson(
        result.summary.knownInventoryMarkoutSubtotalUsd,
      ),
      knownNetPnlSubtotalUsd: decimalJson(result.summary.knownNetPnlSubtotalUsd),
      knownNetVsBuyHoldSubtotalUsd: decimalJson(result.summary.knownNetVsBuyHoldSubtotalUsd),
      unknownPnlOrders: result.summary.unknownPnlOrders,
      unknownPnlReasons: result.summary.unknownPnlReasons,
      distinctMarkets: result.summary.distinctMarkets,
    },
    inventoryBenchmark: jsonSafe(result.inventoryBenchmark),
    curve: result.curve.map((point) => ({
      at: point.at,
      atIso: new Date(point.at).toISOString(),
      cumulativeNetPnlUsd: point.cumulativeNetPnlUsd.toFixed(),
      cumulativeKnownOrders: point.cumulativeKnownOrders,
      cumulativeUnknownOrders: point.cumulativeUnknownOrders,
    })),
    ledger: result.ledger.map((order) => jsonSafe(order)),
  };
}
function serializeModel(model: ModelRunResult): Record<string, unknown> {
  return {
    overallStatus: model.overallStatus,
    overallReasons: model.overallReasons,
    train: serializeDecision(model, 'train'),
    test: serializeDecision(model, 'test'),
  };
}

function overallStatus(results: readonly AssessmentStatus[]): AssessmentStatus {
  if (results.length === 0) return 'UNKNOWN';
  if (results.every((status) => status === 'INSUFFICIENT_DATA')) return 'INSUFFICIENT_DATA';
  if (results.some((status) => status === 'UNKNOWN')) return 'UNKNOWN';
  if (results.every((status) => status === 'CANDIDATE_POSITIVE')) return 'CANDIDATE_POSITIVE';
  if (results.every((status) => status === 'NO_EDGE')) return 'NO_EDGE';
  return 'INSUFFICIENT_DATA';
}

function coverageIso(value: number | null): string | null {
  return value === null ? null : new Date(value).toISOString();
}
function main(): void {
  const args = process.argv.slice(2);
  const ticksDbPath = resolve(
    stringArg(args, '--ticks-db', 'data/ticks/candidate-pool-ws-ticks.sqlite'),
  );
  const tradesDbPath = resolve(
    stringArg(args, '--trades-db', 'data/ticks/candidate-public-trades.sqlite'),
  );
  const metadataPath = resolve(
    stringArg(args, '--market-metadata', 'data/backtests/dislocation-markets.json'),
  );
  const makerVenueId = stringArg(args, '--maker-venue', 'bitget').trim().toLowerCase();
  const referenceVenueId = stringArg(args, '--hedge-venue', 'gateio').trim().toLowerCase();
  if (makerVenueId === referenceVenueId) throw new Error('maker and hedge venues must differ');
  const symbolsArg = stringArg(args, '--symbols', 'all');
  const symbols =
    symbolsArg.trim().toLowerCase() === 'all'
      ? 'all'
      : symbolsArg
          .split(',')
          .map((symbol) => symbol.trim().toUpperCase())
          .filter(Boolean)
          .map((symbol) => (symbol.includes('/') ? symbol : symbol + '/USDT'));
  if (symbols !== 'all' && symbols.length === 0) throw new Error('--symbols must not be empty');
  if (!existsSync(metadataPath)) throw new Error(`market metadata not found: ${metadataPath}`);
  const resolvedSymbols = symbols === 'all' ? listMakerSymbols(ticksDbPath, makerVenueId) : symbols;
  if (resolvedSymbols.length === 0) throw new Error('no WebSocket markets matched --symbols');
  const bookDepth = integerArg(args, '--book-depth', 10);
  const rawMetadata = JSON.parse(readFileSync(metadataPath, 'utf8')) as unknown;
  const metadata = parseMarketMetadataBundle(
    rawMetadata,
    [makerVenueId, referenceVenueId],
    resolvedSymbols,
  );
  const makerFeeOverrides = parseVenueBps(optionValue(args, '--maker-fees'));
  const takerFeeOverrides = parseVenueBps(optionValue(args, '--taker-fees'));
  const makerConstraints = new Map<string, MarketConstraints>();
  const referenceConstraints = new Map<string, MarketConstraints>();
  const makerFees = new Map<string, VenueFees>();
  const referenceFees = new Map<string, VenueFees>();
  const metadataMarkets: Array<Record<string, unknown>> = [];
  for (const symbol of resolvedSymbols) {
    const makerMarket = metadata.get(`${makerVenueId}|${symbol}`);
    const referenceMarket = metadata.get(`${referenceVenueId}|${symbol}`);
    if (makerMarket !== undefined && makerMarket.active) {
      makerConstraints.set(`${makerVenueId}|${symbol}`, marketConstraintsFromMetadata(makerMarket));
      makerFees.set(
        `${makerVenueId}|${symbol}`,
        venueFeesFromMetadata(makerMarket, {
          ...(makerFeeOverrides.has(makerVenueId)
            ? { makerBps: makerFeeOverrides.get(makerVenueId)! }
            : {}),
          ...(takerFeeOverrides.has(makerVenueId)
            ? { takerBps: takerFeeOverrides.get(makerVenueId)! }
            : {}),
        }),
      );
      metadataMarkets.push({
        venueId: makerMarket.venueId,
        symbol: makerMarket.unifiedSymbol,
        active: makerMarket.active,
        priceStep: makerMarket.priceStep?.toFixed() ?? null,
        amountStep: makerMarket.amountStep?.toFixed() ?? null,
        minAmount: makerMarket.minAmount?.toFixed() ?? null,
        minNotional: makerMarket.minNotional?.toFixed() ?? null,
        makerFeeBps: makerMarket.makerFeeBps?.toFixed() ?? null,
        takerFeeBps: makerMarket.feeTakerBps?.toFixed() ?? null,
      });
    }
    if (referenceMarket !== undefined && referenceMarket.active) {
      referenceConstraints.set(
        `${referenceVenueId}|${symbol}`,
        marketConstraintsFromMetadata(referenceMarket),
      );
      referenceFees.set(
        `${referenceVenueId}|${symbol}`,
        venueFeesFromMetadata(referenceMarket, {
          ...(makerFeeOverrides.has(referenceVenueId)
            ? { makerBps: makerFeeOverrides.get(referenceVenueId)! }
            : {}),
          ...(takerFeeOverrides.has(referenceVenueId)
            ? { takerBps: takerFeeOverrides.get(referenceVenueId)! }
            : {}),
        }),
      );
      metadataMarkets.push({
        venueId: referenceMarket.venueId,
        symbol: referenceMarket.unifiedSymbol,
        active: referenceMarket.active,
        priceStep: referenceMarket.priceStep?.toFixed() ?? null,
        amountStep: referenceMarket.amountStep?.toFixed() ?? null,
        minAmount: referenceMarket.minAmount?.toFixed() ?? null,
        minNotional: referenceMarket.minNotional?.toFixed() ?? null,
        makerFeeBps: referenceMarket.makerFeeBps?.toFixed() ?? null,
        takerFeeBps: referenceMarket.feeTakerBps?.toFixed() ?? null,
      });
    }
  }

  const orderIntervalMs = integerArg(args, '--order-interval-ms', 30_000);
  const orderTtlMs = integerArg(args, '--order-ttl-ms', 30_000);
  const trainFraction = decimalArg(args, '--train-fraction', '0.7').toNumber();
  const notionalUsd = decimalArg(args, '--notional-usd', '10', { allowZero: false });
  const minSignalBps = decimalArg(args, '--min-signal-bps', '5');
  const maxReferenceAgeMs = integerArg(args, '--max-reference-age-ms', 2_000);
  const maxCrossVenueGapMs = integerArg(args, '--max-cross-venue-gap-ms', 1_000);
  const maxEventGapMs = integerArg(args, '--max-event-gap-ms', 10_000);
  const extraSlippageBps = decimalArg(args, '--extra-slippage-bps', '0');
  const queueParameters = {
    ...DEFAULT_QUEUE_PARAMETERS,
    powerScale: decimalArg(args, '--power-scale', DEFAULT_QUEUE_PARAMETERS.powerScale.toFixed()),
    powerExponent: decimalArg(
      args,
      '--power-exponent',
      DEFAULT_QUEUE_PARAMETERS.powerExponent.toFixed(),
      { allowZero: false },
    ),
    logScale: decimalArg(args, '--log-scale', DEFAULT_QUEUE_PARAMETERS.logScale.toFixed()),
    cancelFraction: decimalArg(
      args,
      '--cancel-fraction',
      DEFAULT_QUEUE_PARAMETERS.cancelFraction.toFixed(),
    ),
    maxCancelProbability: decimalArg(
      args,
      '--max-cancel-probability',
      DEFAULT_QUEUE_PARAMETERS.maxCancelProbability.toFixed(),
    ),
  };
  const seed = integerArg(args, '--seed', 1);
  const stats = emptyLoadStats();
  const runs: Array<{ symbol: string; run: ReturnType<typeof runMakerQueueBacktest> }> = [];
  let windows: ReturnType<typeof splitTimeWindows> | undefined;
  const counts = {
    makerBooks: 0,
    makerTrades: 0,
    referenceBooks: 0,
    calibrationOrders: { train: 0, test: 0 },
    twoLegOrders: { train: 0, test: 0 },
    twoLegSignalRejected: 0,
    twoLegMissingReference: 0,
    twoLegMissingMarketDefinition: 0,
  };
  for (const symbol of resolvedSymbols) {
    const data: MakerQueueData = loadMakerQueueData({
      ticksDbPath,
      tradesDbPath,
      venues: [makerVenueId, referenceVenueId],
      symbols: [symbol],
      maxBookDepth: bookDepth,
    });
    mergeLoadStats(stats, data.stats);
    if (windows === undefined) {
      const makerBooks = data.books.filter((book) => book.venueId === makerVenueId);
      if (makerBooks.length === 0) continue;
      windows = splitTimeWindows(makerBooks, trainFraction);
    }
    const run = runMakerQueueBacktest({
      data,
      makerVenueId,
      referenceVenueId,
      symbols: [symbol],
      makerConstraints,
      referenceConstraints,
      makerFees,
      referenceFees,
      trainFraction,
      orderIntervalMs,
      orderTtlMs,
      notionalUsd,
      minSignalBps,
      maxReferenceAgeMs,
      maxCrossVenueGapMs,
      maxEventGapMs,
      extraSlippageBps,
      queueParameters,
      seed,
      windows,
    });
    runs.push({ symbol, run });
    counts.makerBooks += run.counts.makerBooks;
    counts.makerTrades += run.counts.makerTrades;
    counts.referenceBooks += run.counts.referenceBooks;
    counts.calibrationOrders.train += run.counts.calibrationOrders.train;
    counts.calibrationOrders.test += run.counts.calibrationOrders.test;
    counts.twoLegOrders.train += run.counts.twoLegOrders.train;
    counts.twoLegOrders.test += run.counts.twoLegOrders.test;
    counts.twoLegSignalRejected += run.counts.twoLegSignalRejected;
    counts.twoLegMissingReference += run.counts.twoLegMissingReference;
    counts.twoLegMissingMarketDefinition += run.counts.twoLegMissingMarketDefinition;
  }
  if (windows === undefined || runs.length === 0) {
    throw new Error('no WebSocket market data available for maker venue');
  }
  const wsProvenanceComplete = resolvedSymbols.every((symbol) =>
    stats.tradeWsMarkets.includes(`${makerVenueId}|${symbol}`),
  );
  const calibration = Object.fromEntries(
    QUEUE_MODELS.map((model) => [
      model,
      mergeModelResults({
        scope: 'calibration',
        results: runs.map(({ run }) => run.calibration[model]),
        windows,
        wsProvenanceComplete,
      }),
    ]),
  ) as Record<(typeof QUEUE_MODELS)[number], ModelRunResult>;
  const twoLeg = Object.fromEntries(
    QUEUE_MODELS.map((model) => [
      model,
      mergeModelResults({
        scope: 'two_leg',
        results: runs.map(({ run }) => run.twoLeg[model]),
        windows,
        wsProvenanceComplete,
      }),
    ]),
  ) as Record<(typeof QUEUE_MODELS)[number], ModelRunResult>;
  const statuses: AssessmentStatus[] = [
    ...QUEUE_MODELS.map((model) => twoLeg[model].overallStatus),
  ];
  const replay = stats.replay;
  const dataMode = replay?.dataMode ?? 'CONTINUOUS_WS';
  const rawStatus = overallStatus(statuses);
  const assessmentStatus =
    dataMode === 'OBSERVED_EVENT_SUBSET' && rawStatus !== 'UNKNOWN'
      ? 'INSUFFICIENT_DATA'
      : rawStatus;
  const payload = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    assessment: {
      status: assessmentStatus,
      dataMode,
      replay,
      strictReady: false,
      warning:
        'Research replay only. Maker queue fills are unobservable counterfactuals; no live trading is performed.',
      thresholds: MAKER_QUEUE_THRESHOLDS,
    },
    inputs: {
      ticksDb: ticksDbPath,
      tradesDb: tradesDbPath,
      marketMetadata: metadataPath,
      makerVenueId,
      referenceVenueId,
      symbols: resolvedSymbols,
      trainFraction: decimalArg(args, '--train-fraction', '0.7').toFixed(),
      orderIntervalMs,
      orderTtlMs,
      notionalUsd: decimalArg(args, '--notional-usd', '10', { allowZero: false }).toFixed(),
      minSignalBps: decimalArg(args, '--min-signal-bps', '5').toFixed(),
      maxReferenceAgeMs: integerArg(args, '--max-reference-age-ms', 2_000),
      maxCrossVenueGapMs: integerArg(args, '--max-cross-venue-gap-ms', 1_000),
      maxEventGapMs: integerArg(args, '--max-event-gap-ms', 10_000),
      bookDepth,
      extraSlippageBps: decimalArg(args, '--extra-slippage-bps', '0').toFixed(),
      makerFeeOverrides: Object.fromEntries(
        [...makerFeeOverrides.entries()].map(([venue, value]) => [venue, value.toFixed()]),
      ),
      takerFeeOverrides: Object.fromEntries(
        [...takerFeeOverrides.entries()].map(([venue, value]) => [venue, value.toFixed()]),
      ),
      replayProvenance: replay,
    },
    rowCounts: stats,
    coverage: {
      books: {
        firstAt: stats.ticks.firstAt,
        firstAtIso: coverageIso(stats.ticks.firstAt),
        lastAt: stats.ticks.lastAt,
        lastAtIso: coverageIso(stats.ticks.lastAt),
      },
      trades: {
        firstAt: stats.trades.firstAt,
        firstAtIso: coverageIso(stats.trades.firstAt),
        lastAt: stats.trades.lastAt,
        lastAtIso: coverageIso(stats.trades.lastAt),
      },
    },
    marketDefinitions: metadataMarkets,
    windows: {
      cutoffAt: windows.cutoffAt,
      cutoffAtIso: new Date(windows.cutoffAt).toISOString(),
      train: {
        start: windows.train.start,
        end: windows.train.end,
        startIso: new Date(windows.train.start).toISOString(),
        endIso: new Date(windows.train.end).toISOString(),
      },
      test: {
        start: windows.test.start,
        end: windows.test.end,
        startIso: new Date(windows.test.start).toISOString(),
        endIso: new Date(windows.test.end).toISOString(),
      },
    },
    counts: counts,
    calibration: Object.fromEntries(
      QUEUE_MODELS.map((model) => [model, serializeModel(calibration[model])]),
    ),
    twoLeg: Object.fromEntries(QUEUE_MODELS.map((model) => [model, serializeModel(twoLeg[model])])),
  };
  const outputPath = optionValue(args, '--out');
  if (outputPath !== undefined) {
    const absolute = resolve(outputPath);
    mkdirSync(dirname(absolute), { recursive: true });
    writeFileSync(absolute, `${JSON.stringify(jsonSafe(payload), null, 2)}\n`, 'utf8');
  } else {
    writeFileSync(process.stdout.fd, `${JSON.stringify(jsonSafe(payload), null, 2)}\n`);
  }
  const stdoutSummary = {
    status: payload.assessment.status,
    output: outputPath === undefined ? null : resolve(outputPath),
    rowCounts: stats,
    coverage: payload.coverage,
    windows: payload.windows,
    counts: counts,
    outcomes: Object.fromEntries(
      QUEUE_MODELS.map((model) => [
        model,
        {
          calibration: {
            train: {
              status: calibration[model].train.decision.status,
              orders: calibration[model].train.summary.orders,
              fills: calibration[model].train.summary.filledOrders,
            },
            test: {
              status: calibration[model].test.decision.status,
              orders: calibration[model].test.summary.orders,
              fills: calibration[model].test.summary.filledOrders,
            },
          },
          twoLeg: {
            train: {
              status: twoLeg[model].train.decision.status,
              orders: twoLeg[model].train.summary.orders,
              fills: twoLeg[model].train.summary.filledOrders,
              netPnlUsd: decimalJson(twoLeg[model].train.summary.netPnlUsd),
            },
            test: {
              status: twoLeg[model].test.decision.status,
              orders: twoLeg[model].test.summary.orders,
              fills: twoLeg[model].test.summary.filledOrders,
              netPnlUsd: decimalJson(twoLeg[model].test.summary.netPnlUsd),
            },
          },
        },
      ]),
    ),
  };
  if (outputPath !== undefined) process.stdout.write(`${JSON.stringify(stdoutSummary, null, 2)}\n`);
}

main();

function listMakerSymbols(ticksDbPath: string, makerVenueId: string): string[] {
  const db = new DatabaseSync(ticksDbPath, { readOnly: true });
  try {
    const rows = db
      .prepare(
        `SELECT DISTINCT unified_symbol
         FROM tick_books
         WHERE venue_id = ? AND source = 'websocket'
         ORDER BY unified_symbol ASC`,
      )
      .all(makerVenueId) as unknown as Array<{ unified_symbol: string }>;
    return rows.map((row) => String(row.unified_symbol).trim().toUpperCase()).filter(Boolean);
  } finally {
    db.close();
  }
}

function emptyLoadStats(): MakerQueueLoadStats {
  return {
    ticks: {
      rowsRead: 0,
      websocketRows: 0,
      restRows: 0,
      missingSourceRows: 0,
      errorRows: 0,
      invalidRows: 0,
      firstAt: null,
      lastAt: null,
    },
    trades: {
      rowsRead: 0,
      usableRows: 0,
      missingAggressorRows: 0,
      missingTimestampRows: 0,
      missingWsProvenanceRows: 0,
      firstAt: null,
      lastAt: null,
    },
    wsMarkets: [],
    tradeWsMarkets: [],
    excludedMarkets: [],
    replay: null,
  };
}

function mergeLoadStats(target: MakerQueueLoadStats, source: MakerQueueLoadStats): void {
  target.ticks.rowsRead += source.ticks.rowsRead;
  target.ticks.websocketRows += source.ticks.websocketRows;
  target.ticks.restRows += source.ticks.restRows;
  target.ticks.missingSourceRows += source.ticks.missingSourceRows;
  target.ticks.errorRows += source.ticks.errorRows;
  target.ticks.invalidRows += source.ticks.invalidRows;
  target.ticks.firstAt =
    target.ticks.firstAt === null || source.ticks.firstAt === null
      ? (target.ticks.firstAt ?? source.ticks.firstAt)
      : Math.min(target.ticks.firstAt, source.ticks.firstAt);
  target.ticks.lastAt =
    target.ticks.lastAt === null || source.ticks.lastAt === null
      ? (target.ticks.lastAt ?? source.ticks.lastAt)
      : Math.max(target.ticks.lastAt, source.ticks.lastAt);
  target.trades.rowsRead += source.trades.rowsRead;
  target.trades.usableRows += source.trades.usableRows;
  target.trades.missingAggressorRows += source.trades.missingAggressorRows;
  target.trades.missingTimestampRows += source.trades.missingTimestampRows;
  target.trades.missingWsProvenanceRows += source.trades.missingWsProvenanceRows;
  target.trades.firstAt =
    target.trades.firstAt === null || source.trades.firstAt === null
      ? (target.trades.firstAt ?? source.trades.firstAt)
      : Math.min(target.trades.firstAt, source.trades.firstAt);
  target.trades.lastAt =
    target.trades.lastAt === null || source.trades.lastAt === null
      ? (target.trades.lastAt ?? source.trades.lastAt)
      : Math.max(target.trades.lastAt, source.trades.lastAt);
  target.wsMarkets = [...new Set([...target.wsMarkets, ...source.wsMarkets])].sort();
  target.tradeWsMarkets = [...new Set([...target.tradeWsMarkets, ...source.tradeWsMarkets])].sort();
  target.excludedMarkets = [
    ...new Set([...target.excludedMarkets, ...source.excludedMarkets]),
  ].sort();
  if (target.replay === null) target.replay = source.replay;
}

function combineStatuses(statuses: readonly AssessmentStatus[]): AssessmentStatus {
  if (statuses.length === 0) return 'UNKNOWN';
  if (statuses.every((status) => status === 'INSUFFICIENT_DATA')) return 'INSUFFICIENT_DATA';
  if (statuses.some((status) => status === 'UNKNOWN')) return 'UNKNOWN';
  if (statuses.every((status) => status === 'CANDIDATE_POSITIVE')) return 'CANDIDATE_POSITIVE';
  if (statuses.every((status) => status === 'NO_EDGE')) return 'NO_EDGE';
  return 'INSUFFICIENT_DATA';
}

function sumOptionalDecimals(values: readonly (Decimal | null)[]): Decimal | null {
  const known = values.filter((value): value is Decimal => value !== null);
  return known.length === values.length
    ? known.reduce((sum, value) => sum.plus(value), new Decimal(0))
    : null;
}

function mergeInventoryBenchmarks(
  results: readonly ModelRunResult[],
  split: 'train' | 'test',
): InventoryMarkToMarketResult {
  const benchmarks = results.map((result) => result[split].inventoryBenchmark);
  const unknown = benchmarks.find((benchmark) => benchmark.status !== 'OK');
  const initialCapitalUsd = benchmarks
    .map((benchmark) => benchmark.initialCapitalUsd)
    .reduce((sum, value) => sum.plus(value), new Decimal(0));
  const perOrderKnown = sumOptionalDecimals(
    benchmarks.map((benchmark) => benchmark.perOrderBuyHoldKnownSubtotalUsd),
  );
  const perOrderUnknownOrders = benchmarks.reduce(
    (sum, benchmark) => sum + benchmark.perOrderBuyHoldUnknownOrders,
    0,
  );
  if (unknown !== undefined) {
    return {
      status: 'UNKNOWN',
      reason: unknown.reason ?? 'inventory_benchmark_unknown',
      initialCapitalUsd,
      cashBalanceUsd: null,
      cashDeltaUsd: benchmarks
        .map((benchmark) => benchmark.cashDeltaUsd)
        .reduce((sum, value) => sum.plus(value), new Decimal(0)),
      realizedPnlUsd: null,
      unrealizedPnlUsd: null,
      buyHoldPnlUsd: null,
      terminalNetPnlUsd: null,
      finalEquityUsd: null,
      inventoryCostBasisUsd: null,
      inventoryValueUsd: null,
      inventoryBaseQuantity: null,
      reconciles: false,
      requiresBorrow: benchmarks.some((benchmark) => benchmark.requiresBorrow),
      perOrderBuyHoldKnownSubtotalUsd: perOrderKnown,
      perOrderBuyHoldUnknownOrders: perOrderUnknownOrders,
      positions: benchmarks.flatMap((benchmark) => benchmark.positions),
    };
  }
  const cashBalanceUsd = benchmarks
    .map((benchmark) => benchmark.cashBalanceUsd!)
    .reduce((sum, value) => sum.plus(value), new Decimal(0));
  const cashDeltaUsd = benchmarks
    .map((benchmark) => benchmark.cashDeltaUsd)
    .reduce((sum, value) => sum.plus(value), new Decimal(0));
  const realizedPnlUsd = benchmarks
    .map((benchmark) => benchmark.realizedPnlUsd!)
    .reduce((sum, value) => sum.plus(value), new Decimal(0));
  const unrealizedPnlUsd = benchmarks
    .map((benchmark) => benchmark.unrealizedPnlUsd!)
    .reduce((sum, value) => sum.plus(value), new Decimal(0));
  const buyHoldPnlUsd = benchmarks
    .map((benchmark) => benchmark.buyHoldPnlUsd!)
    .reduce((sum, value) => sum.plus(value), new Decimal(0));
  const terminalNetPnlUsd = realizedPnlUsd.plus(unrealizedPnlUsd);
  const finalEquityUsd = initialCapitalUsd.plus(terminalNetPnlUsd);
  const inventoryCostBasisUsd = benchmarks
    .map((benchmark) => benchmark.inventoryCostBasisUsd!)
    .reduce((sum, value) => sum.plus(value), new Decimal(0));
  const inventoryValueUsd = benchmarks
    .map((benchmark) => benchmark.inventoryValueUsd!)
    .reduce((sum, value) => sum.plus(value), new Decimal(0));
  const inventoryBaseQuantity = benchmarks
    .map((benchmark) => benchmark.inventoryBaseQuantity!)
    .reduce((sum, value) => sum.plus(value), new Decimal(0));
  return {
    status: 'OK',
    reason: null,
    initialCapitalUsd,
    cashBalanceUsd,
    cashDeltaUsd,
    realizedPnlUsd,
    unrealizedPnlUsd,
    buyHoldPnlUsd,
    terminalNetPnlUsd,
    finalEquityUsd,
    inventoryCostBasisUsd,
    inventoryValueUsd,
    inventoryBaseQuantity,
    reconciles: benchmarks.every((benchmark) => benchmark.reconciles),
    requiresBorrow: benchmarks.some((benchmark) => benchmark.requiresBorrow),
    perOrderBuyHoldKnownSubtotalUsd: perOrderKnown,
    perOrderBuyHoldUnknownOrders: perOrderUnknownOrders,
    positions: benchmarks.flatMap((benchmark) => benchmark.positions),
  };
}

function mergeModelResults(input: {
  scope: 'calibration' | 'two_leg';
  results: readonly ModelRunResult[];
  windows: { train: { start: number; end: number }; test: { start: number; end: number } };
  wsProvenanceComplete: boolean;
}): ModelRunResult {
  const mergeSplit = (split: 'train' | 'test') => {
    const ledger = input.results.flatMap((result) => result[split].ledger);
    const baseSummary = summarizeLedger(ledger);
    const inventoryBenchmark = mergeInventoryBenchmarks(input.results, split);
    const summary = {
      ...baseSummary,
      buyHoldPnlUsd: inventoryBenchmark.buyHoldPnlUsd,
      netVsBuyHoldUsd:
        baseSummary.netPnlUsd === null || inventoryBenchmark.buyHoldPnlUsd === null
          ? null
          : baseSummary.netPnlUsd.minus(inventoryBenchmark.buyHoldPnlUsd),
    };
    const window = input.windows[split];
    return {
      summary,
      decision: assessLedger({
        scope: input.scope,
        summary,
        durationMs: window.end - window.start,
        wsProvenanceComplete: input.wsProvenanceComplete,
      }),
      ledger,
      curve: buildLedgerCurve(ledger),
      inventoryBenchmark,
    };
  };
  const train = mergeSplit('train');
  const test = mergeSplit('test');
  const statuses = [train.decision.status, test.decision.status];
  return {
    train,
    test,
    overallStatus: combineStatuses(statuses),
    overallReasons: [...new Set([...train.decision.reasons, ...test.decision.reasons])],
  };
}
