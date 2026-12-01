import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { Decimal } from '@arb/core';
import {
  DEFAULT_QUEUE_PARAMETERS,
  assessLedger,
  buildInventoryMarkToMarket,
  buildLedgerCurve,
  loadMakerQueueData,
  makerMarketKey,
  marketConstraintsFromMetadata,
  parseMarketMetadataBundle,
  runMakerQueueBacktest,
  summarizeLedger,
  venueFeesFromMetadata,
  type AssessmentStatus,
  type LedgerSummary,
  type MakerOrderLedger,
  type MakerQueueBook,
  type ModelSplitResult,
  type TimeWindow,
  type VenueFees,
} from './lib/maker-queue.js';
import {
  applySharedCapitalConstraints,
  canonicalIdentityKey,
  type ActiveReplayGroupSelection,
} from './lib/active-replay-capture.js';

const DEFAULT_SELECTION = 'data/backtests/active-replay-20261202/selection.json';
const DEFAULT_DB_DIR = 'data/ticks/active-replay-final-20261202';
const DEFAULT_METADATA =
  'data/backtests/active-replay-20261202/active-replay-markets-ledger-audit.json';
const HEDGE_LATENCIES_MS = [0, 100, 250, 500, 1_000] as const;
const DIRECTIONS = ['forward', 'reverse'] as const;
const PORTFOLIO_CAPITAL_USD = '10';
const FIXED_VENUE_BPS: Record<string, { makerBps: string; takerBps: string }> = {
  gateio: { makerBps: '2.97', takerBps: '2.97' },
  bitget: { makerBps: '2', takerBps: '2' },
};
const FIXED_STRATEGY = {
  trainFraction: '0.7',
  orderIntervalMs: 30_000,
  orderTtlMs: 30_000,
  notionalUsd: '5',
  minSignalBps: '5',
  maxReferenceAgeMs: 2_000,
  maxCrossVenueGapMs: 1_000,
  maxEventGapMs: 10_000,
  bookDepth: 10,
  extraSlippageBps: '0',
  seed: 1,
  valuationTailMs: 90_000,
  models: ['risk_averse', 'touch_fill'] as const,
} as const;
type SelectedModel = (typeof FIXED_STRATEGY.models)[number];
type Split = 'train' | 'test';
type HedgeDirection = (typeof DIRECTIONS)[number];
interface SplitWindows {
  cutoffAt: number;
  captureEndedAt: number;
  train: TimeWindow;
  test: TimeWindow;
}
interface GroupContext {
  group: ActiveReplayGroupSelection;
  symbol: string;
  identityKey: string;
  dbPath: string;
  data: ReturnType<typeof loadMakerQueueData>;
}
interface DirectionRun {
  groupIndex: number;
  direction: HedgeDirection;
  identityKey: string;
  wsProvenanceComplete: boolean;
  models: Record<SelectedModel, Record<Split, ModelSplitResult>>;
  serialized: Record<string, unknown>;
}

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
function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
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
function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, '')) as unknown;
}
function fixedFeeOverride(venueId: string): Partial<VenueFees> | undefined {
  const fixed = FIXED_VENUE_BPS[venueId];
  return fixed === undefined
    ? undefined
    : { makerBps: new Decimal(fixed.makerBps), takerBps: new Decimal(fixed.takerBps) };
}
function requireMarket(
  metadata: ReadonlyMap<
    string,
    ReturnType<typeof parseMarketMetadataBundle> extends Map<string, infer T> ? T : never
  >,
  venueId: string,
  symbol: string,
) {
  const market = metadata.get(makerMarketKey(venueId, symbol));
  if (market === undefined) throw new Error(`metadata missing for ${venueId}|${symbol}`);
  if (!market.active) throw new Error(`market inactive for ${venueId}|${symbol}`);
  return market;
}
function loadGroup(group: ActiveReplayGroupSelection, dbDir: string): GroupContext {
  const symbol = `${group.base}/USDT`;
  const dbPath = resolve(dbDir, `active-replay-${group.base.toLowerCase()}-20261202.sqlite`);
  if (!existsSync(dbPath)) throw new Error(`database not found: ${dbPath}`);
  const data = loadMakerQueueData({
    ticksDbPath: dbPath,
    tradesDbPath: dbPath,
    venues: group.venues,
    symbols: [symbol],
    maxBookDepth: FIXED_STRATEGY.bookDepth,
  });
  return {
    group,
    symbol,
    identityKey: canonicalIdentityKey(group.chain, group.contract),
    dbPath,
    data,
  };
}
function bookRange(data: GroupContext['data'], venueId: string): { first: number; last: number } {
  let first = Number.POSITIVE_INFINITY;
  let last = Number.NEGATIVE_INFINITY;
  for (const book of data.books) {
    if (book.venueId !== venueId) continue;
    first = Math.min(first, book.availableAt);
    last = Math.max(last, book.availableAt);
  }
  if (!Number.isFinite(first) || !Number.isFinite(last)) {
    throw new Error(`no WebSocket books for ${venueId}`);
  }
  return { first, last };
}
function computeWindows(groups: readonly GroupContext[]): SplitWindows {
  let start = Number.NEGATIVE_INFINITY;
  let captureEnd = Number.POSITIVE_INFINITY;
  for (const context of groups) {
    const ranges = context.group.venues.map((venueId) => bookRange(context.data, venueId));
    start = Math.max(start, ...ranges.map((range) => range.first));
    captureEnd = Math.min(captureEnd, ...ranges.map((range) => range.last));
  }
  const end = captureEnd - FIXED_STRATEGY.valuationTailMs;
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
    throw new Error('active replay groups have no common book coverage after valuation tail');
  }
  const cutoffAt = start + Math.floor((end - start) * Number(FIXED_STRATEGY.trainFraction));
  return {
    cutoffAt,
    captureEndedAt: captureEnd,
    train: { name: 'train', start, end: cutoffAt },
    test: { name: 'test', start: cutoffAt + 1, end },
  };
}
function unknownStats(
  result: Pick<ModelSplitResult, 'summary' | 'ledger'>,
): Record<string, unknown> {
  const hedgeStatuses: Record<string, number> = {};
  for (const order of result.ledger) {
    hedgeStatuses[order.hedgeStatus] = (hedgeStatuses[order.hedgeStatus] ?? 0) + 1;
  }
  return {
    orders: result.summary.orders,
    filledOrders: result.summary.filledOrders,
    unknownOrders: result.summary.unknownOrders,
    unknownPnlOrders: result.summary.unknownPnlOrders,
    unknownPnlReasons: result.summary.unknownPnlReasons,
    hedgeStatuses,
  };
}
function serializeSplit(result: ModelSplitResult): Record<string, unknown> {
  return {
    summary: jsonSafe(result.summary),
    curve: jsonSafe(result.curve),
    unknown: unknownStats(result),
    inventoryBenchmark: jsonSafe(result.inventoryBenchmark),
    decision: result.decision,
  };
}
function runDirection(
  context: GroupContext,
  groupIndex: number,
  direction: HedgeDirection,
  metadata: Parameters<typeof requireMarket>[0],
  windows: SplitWindows,
  hedgeLatencyMs: number,
): DirectionRun {
  const makerVenueId =
    direction === 'forward' ? context.group.venues[0]! : context.group.venues[1]!;
  const referenceVenueId =
    direction === 'forward' ? context.group.venues[1]! : context.group.venues[0]!;
  const makerMarket = requireMarket(metadata, makerVenueId, context.symbol);
  const referenceMarket = requireMarket(metadata, referenceVenueId, context.symbol);
  const makerFees = venueFeesFromMetadata(makerMarket, fixedFeeOverride(makerVenueId));
  const referenceFees = venueFeesFromMetadata(referenceMarket, fixedFeeOverride(referenceVenueId));
  const run = runMakerQueueBacktest({
    data: context.data,
    makerVenueId,
    referenceVenueId,
    symbols: [context.symbol],
    makerConstraints: new Map([
      [makerMarketKey(makerVenueId, context.symbol), marketConstraintsFromMetadata(makerMarket)],
    ]),
    referenceConstraints: new Map([
      [
        makerMarketKey(referenceVenueId, context.symbol),
        marketConstraintsFromMetadata(referenceMarket),
      ],
    ]),
    makerFees: new Map([[makerMarketKey(makerVenueId, context.symbol), makerFees]]),
    referenceFees: new Map([[makerMarketKey(referenceVenueId, context.symbol), referenceFees]]),
    trainFraction: Number(FIXED_STRATEGY.trainFraction),
    orderIntervalMs: FIXED_STRATEGY.orderIntervalMs,
    orderTtlMs: FIXED_STRATEGY.orderTtlMs,
    notionalUsd: new Decimal(FIXED_STRATEGY.notionalUsd),
    minSignalBps: new Decimal(FIXED_STRATEGY.minSignalBps),
    maxReferenceAgeMs: FIXED_STRATEGY.maxReferenceAgeMs,
    maxCrossVenueGapMs: FIXED_STRATEGY.maxCrossVenueGapMs,
    maxEventGapMs: FIXED_STRATEGY.maxEventGapMs,
    extraSlippageBps: new Decimal(FIXED_STRATEGY.extraSlippageBps),
    queueParameters: DEFAULT_QUEUE_PARAMETERS,
    seed: FIXED_STRATEGY.seed + (direction === 'reverse' ? 1 : 0),
    hedgeLatencyMs,
    windows,
  });
  const models = Object.fromEntries(
    FIXED_STRATEGY.models.map((model: SelectedModel) => [
      model,
      Object.fromEntries(
        (['train', 'test'] as const).map((split) => [split, run.twoLeg[model][split]]),
      ),
    ]),
  ) as Record<SelectedModel, Record<Split, ModelSplitResult>>;
  return {
    groupIndex,
    direction,
    identityKey: context.identityKey,
    wsProvenanceComplete: context.data.stats.tradeWsMarkets.includes(
      makerMarketKey(makerVenueId, context.symbol),
    ),
    models,
    serialized: {
      direction,
      makerVenueId,
      referenceVenueId,
      makerFees: { makerBps: makerFees.makerBps.toFixed(), takerBps: makerFees.takerBps.toFixed() },
      referenceFees: {
        makerBps: referenceFees.makerBps.toFixed(),
        takerBps: referenceFees.takerBps.toFixed(),
      },
      counts: run.counts,
      models: Object.fromEntries(
        FIXED_STRATEGY.models.map((model: SelectedModel) => [
          model,
          Object.fromEntries(
            (['train', 'test'] as const).map((split) => [
              split,
              serializeSplit(run.twoLeg[model][split]),
            ]),
          ),
        ]),
      ),
    },
  };
}
function combineDecisions(
  train: AssessmentStatus,
  test: AssessmentStatus,
): { status: AssessmentStatus; reasons: string[] } {
  if (train === 'INSUFFICIENT_DATA' || test === 'INSUFFICIENT_DATA') {
    return { status: 'INSUFFICIENT_DATA', reasons: ['split_thresholds_not_met'] };
  }
  if (train === 'UNKNOWN' || test === 'UNKNOWN') {
    return { status: 'UNKNOWN', reasons: ['unknown_pnl_present'] };
  }
  if (train === 'CANDIDATE_POSITIVE' && test === 'CANDIDATE_POSITIVE') {
    return { status: 'CANDIDATE_POSITIVE', reasons: [] };
  }
  if (train === 'NO_EDGE' && test === 'NO_EDGE') {
    return { status: 'NO_EDGE', reasons: [] };
  }
  return { status: 'INSUFFICIENT_DATA', reasons: ['mixed_split_status'] };
}
function buildPortfolio(
  runs: readonly DirectionRun[],
  model: SelectedModel,
  windows: SplitWindows,
  booksByMarket: ReadonlyMap<string, readonly MakerQueueBook[]>,
  referenceBookLastByRun: ReadonlyMap<string, number>,
): Record<string, unknown> {
  const selectedRecords: Array<{
    order: MakerOrderLedger;
    identityKey: string;
    direction: HedgeDirection;
  }> = [];
  const splitOutputs = {} as Record<Split, Record<string, unknown>>;
  const splitDecisions = {} as Record<Split, { status: AssessmentStatus; reasons: string[] }>;
  for (const split of ['train', 'test'] as const) {
    const directional = runs.flatMap((run) =>
      run.models[model][split].ledger.map((order) => ({
        order,
        identityKey: run.identityKey,
        direction: run.direction,
      })),
    );
    const allocation = applySharedCapitalConstraints(
      directional.map(({ order, identityKey }) => ({
        orderId: order.orderId,
        marketKey: identityKey,
        placedAt: order.placedAt,
        expiresAt: order.expiresAt,
        notionalUsd: order.price.mul(order.requestedQuantity),
      })),
      { capitalUsd: new Decimal(PORTFOLIO_CAPITAL_USD) },
    );
    const selectedIds = new Set(allocation.selected.map((order) => order.orderId));
    const selected = directional.filter(({ order }) => selectedIds.has(order.orderId));
    selectedRecords.push(...selected);
    const ledger = selected.map(({ order }) => order);
    const baseSummary = summarizeLedger(ledger);
    const inventoryBenchmark = buildInventoryMarkToMarket({
      ledger,
      endAt: windows[split].end,
      booksByMarket,
      maxBookAgeMs: FIXED_STRATEGY.maxReferenceAgeMs,
      initialCapitalUsd: new Decimal(PORTFOLIO_CAPITAL_USD),
    });
    const summary: LedgerSummary = {
      ...baseSummary,
      buyHoldPnlUsd: inventoryBenchmark.buyHoldPnlUsd,
      netVsBuyHoldUsd:
        baseSummary.netPnlUsd === null || inventoryBenchmark.buyHoldPnlUsd === null
          ? null
          : baseSummary.netPnlUsd.minus(inventoryBenchmark.buyHoldPnlUsd),
    };
    const decision = assessLedger({
      scope: 'two_leg',
      summary,
      durationMs: windows[split].end - windows[split].start,
      wsProvenanceComplete: runs.every((run) => run.wsProvenanceComplete),
    });
    splitDecisions[split] = decision;
    splitOutputs[split] = {
      summary: jsonSafe(summary),
      curve: jsonSafe(buildLedgerCurve(ledger)),
      unknown: unknownStats({ summary, ledger }),
      inventoryBenchmark: jsonSafe(inventoryBenchmark),
      decision,
      capital: {
        capitalUsd: PORTFOLIO_CAPITAL_USD,
        orderNotionalUsd: FIXED_STRATEGY.notionalUsd,
        selectedOrders: allocation.selected.length,
        rejectedOrders: allocation.rejected.length,
        rejectedSameMarketOverlap: allocation.rejected.filter(
          (order) => order.reason === 'same_market_overlap',
        ).length,
        rejectedCapitalLimit: allocation.rejected.filter(
          (order) => order.reason === 'capital_limit',
        ).length,
        peakConcurrentNotionalUsd: allocation.peakConcurrentNotionalUsd.toFixed(),
      },
    };
  }
  const fills = selectedRecords.flatMap(({ order, identityKey, direction }) =>
    order.fills.map((fill) => ({
      at: fill.fill.at,
      orderId: order.orderId,
      identityKey,
      direction,
    })),
  );
  const lastFill =
    fills.length === 0
      ? null
      : fills.reduce((latest, fill) => (fill.at > latest.at ? fill : latest));
  const lastReferenceBookAt =
    lastFill === null
      ? null
      : (referenceBookLastByRun.get(`${lastFill.identityKey}|${lastFill.direction}`) ?? null);
  const referenceAfterFillMs =
    lastFill === null || lastReferenceBookAt === null ? null : lastReferenceBookAt - lastFill.at;
  const captureTailAfterFillMs = lastFill === null ? null : windows.captureEndedAt - lastFill.at;
  const issues: string[] = [];
  if (lastFill === null) {
    issues.push('no_fills');
  } else {
    if (referenceAfterFillMs === null || referenceAfterFillMs < 60_000) {
      issues.push('synchronized_reference_60s_missing');
    }
    if (captureTailAfterFillMs === null || captureTailAfterFillMs < 90_000) {
      issues.push('capture_tail_90s_missing');
    }
  }
  const tailStatus = lastFill === null ? 'NO_FILLS' : issues.length === 0 ? 'OK' : 'INSUFFICIENT';
  const combined = combineDecisions(splitDecisions.train.status, splitDecisions.test.status);
  const tailFailure = tailStatus !== 'OK';
  const overallStatus: AssessmentStatus = tailFailure ? 'INSUFFICIENT_DATA' : combined.status;
  const overallReasons = tailFailure
    ? [...new Set([...combined.reasons, ...issues])]
    : combined.reasons;
  return {
    train: splitOutputs.train,
    test: splitOutputs.test,
    valuationTailAudit: { status: tailStatus, reasons: issues },
    overallStatus,
    overallReasons,
  };
}

function main(): void {
  const args = process.argv.slice(2);
  const selectionPath = resolve(stringArg(args, '--selection', DEFAULT_SELECTION));
  const dbDir = resolve(stringArg(args, '--db-dir', DEFAULT_DB_DIR));
  const metadataPath = resolve(stringArg(args, '--metadata-input', DEFAULT_METADATA));
  const outValue = optionValue(args, '--out');
  if (outValue === undefined || outValue.trim() === '') throw new Error('--out is required');
  const outPath = resolve(outValue);
  if (!existsSync(metadataPath)) throw new Error(`metadata not found: ${metadataPath}`);
  const selection = readJson(selectionPath) as {
    quote?: string;
    groups?: ActiveReplayGroupSelection[];
  };
  if (!Array.isArray(selection.groups) || selection.groups.length < 2) {
    throw new Error('selection must contain at least two groups');
  }
  if (String(selection.quote ?? 'USDT').toUpperCase() !== 'USDT') {
    throw new Error(`unsupported quote ${selection.quote}`);
  }
  for (const group of selection.groups) {
    if (
      !Array.isArray(group.venues) ||
      group.venues.length !== 2 ||
      group.venues[0] === group.venues[1]
    ) {
      throw new Error(`${group.base}: exactly two distinct venues are required`);
    }
  }
  const metadataRaw = readJson(metadataPath);
  const symbols = selection.groups.map((group) => `${group.base.toUpperCase()}/USDT`);
  const venues = [...new Set(selection.groups.flatMap((group) => group.venues))];
  const metadata = parseMarketMetadataBundle(metadataRaw, venues, symbols);
  const groups = selection.groups.map((group) => loadGroup(group, dbDir));
  const windows = computeWindows(groups);
  const rawMarkets = Array.isArray(asRecord(metadataRaw).markets)
    ? (asRecord(metadataRaw).markets as unknown[])
    : [];
  const unknownFeeVenues = [
    ...new Set(
      rawMarkets
        .map((entry) => asRecord(entry))
        .filter((row) => {
          const accountFees = asRecord(row.accountFees);
          return (
            accountFees.makerBps === null ||
            accountFees.makerBps === undefined ||
            accountFees.takerBps === null ||
            accountFees.takerBps === undefined
          );
        })
        .map((row) =>
          String(row.venueId ?? '')
            .trim()
            .toLowerCase(),
        )
        .filter(Boolean),
    ),
  ].sort();
  const booksByMarket = new Map<string, MakerQueueBook[]>();
  for (const context of groups) {
    for (const book of context.data.books) {
      const key = makerMarketKey(book.venueId, book.symbol);
      const books = booksByMarket.get(key) ?? [];
      books.push(book);
      booksByMarket.set(key, books);
    }
  }
  const referenceBookLastByRun = new Map<string, number>();
  for (const context of groups) {
    for (const direction of DIRECTIONS) {
      const referenceVenueId =
        direction === 'forward' ? context.group.venues[1]! : context.group.venues[0]!;
      const last = context.data.books
        .filter((book) => book.venueId === referenceVenueId)
        .reduce((latest, book) => Math.max(latest, book.availableAt), Number.NEGATIVE_INFINITY);
      if (!Number.isFinite(last)) throw new Error(`no reference books for ${referenceVenueId}`);
      referenceBookLastByRun.set(`${context.identityKey}|${direction}`, last);
    }
  }
  const scenarios = HEDGE_LATENCIES_MS.map((hedgeLatencyMs) => {
    const runs = groups.flatMap((context, groupIndex) =>
      DIRECTIONS.map((direction) =>
        runDirection(context, groupIndex, direction, metadata, windows, hedgeLatencyMs),
      ),
    );
    return {
      hedgeLatencyMs,
      markets: groups.map((context, groupIndex) => ({
        base: context.group.base,
        symbol: context.symbol,
        directions: runs
          .filter((run) => run.groupIndex === groupIndex)
          .map((run) => run.serialized),
      })),
      portfolio: {
        method: 'existing_applySharedCapitalConstraints',
        capitalUsd: PORTFOLIO_CAPITAL_USD,
        sharedAcrossMarketsAndDirections: true,
        marketKeyScope: 'identityKey',
        models: Object.fromEntries(
          FIXED_STRATEGY.models.map((model: SelectedModel) => [
            model,
            buildPortfolio(runs, model, windows, booksByMarket, referenceBookLastByRun),
          ]),
        ),
      },
    };
  });
  const report = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    researchOnly: true,
    privateApiUsed: false,
    status: 'INSUFFICIENT_DATA',
    strictReady: false,
    strictPositiveReturn: false,
    conclusion:
      'Research-only fixed-scenario replay. KuCoin account fee is UNKNOWN (public 30 bps fallback), strictReady=false, and short samples are not strict positive returns.',
    warnings: [
      'Maker queue fills are unobservable counterfactuals; no live trading is performed.',
      'KuCoin account fee is UNKNOWN; public 30 bps fallback keeps strictReady=false.',
      'Short samples: any positive value is not evidence of a strict positive return.',
      'Hedge latency scenarios are separate fixed scenarios and must not be combined into one return.',
      'Portfolio reuses existing applySharedCapitalConstraints with 10 USDT shared across markets and directions; per-direction results remain diagnostics.',
    ],
    inputs: {
      selection: selectionPath,
      dbDir,
      metadata: metadataPath,
      strategy: { ...FIXED_STRATEGY, portfolioCapitalUsd: PORTFOLIO_CAPITAL_USD },
      hedgeLatencyScenariosMs: [...HEDGE_LATENCIES_MS],
      windows,
    },
    feeEvidence: { unknownVenues: unknownFeeVenues, strictReady: false },
    groups: groups.map((context) => ({
      base: context.group.base,
      symbol: context.symbol,
      dbPath: context.dbPath,
      rowCounts: jsonSafe(context.data.stats),
    })),
    scenarios,
  };
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(jsonSafe(report), null, 2)}\n`, 'utf8');
  process.stdout.write(
    `${JSON.stringify(
      {
        event: 'replay_hedge_latency_finished',
        out: outPath,
        status: report.status,
        strictReady: false,
        hedgeLatencyScenariosMs: [...HEDGE_LATENCIES_MS],
        unknownFeeVenues,
      },
      null,
      2,
    )}\n`,
  );
}

try {
  main();
} catch (error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(JSON.stringify({ event: 'replay_hedge_latency_failed', error: message }));
  process.exitCode = 1;
}
