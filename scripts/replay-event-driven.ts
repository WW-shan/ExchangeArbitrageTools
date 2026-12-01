import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { Decimal } from '@arb/core';
const ZERO = new Decimal(0);
const TEN_THOUSAND = new Decimal(10_000);
import {
  assessLedger,
  buildInventoryMarkToMarket,
  buildLedgerCurve,
  buildQueueEventStream,
  constrainLedgerToPreseedInventory,
  evaluateQueueOrder,
  evaluationBookContext,
  latestBookAtOrBefore,
  loadMakerQueueData,
  makerMarketKey,
  marketConstraintsFromMetadata,
  parseMarketMetadataBundle,
  summarizeLedger,
  venueFeesFromMetadata,
  type AssessmentStatus,
  type LedgerSummary,
  type MakerOrderLedger,
  type MakerQueueBook,
  type MarketConstraints,
  type ModelSplitResult,
  type PreseedInventoryByMarket,
  type PreseedInventoryEntry,
  type TimeWindow,
  type VenueFees,
} from './lib/maker-queue.js';
import { allocateSharedQueueFills } from './lib/shared-queue-allocation.js';
import {
  buildEventDrivenOrderPlans,
  type EventDrivenOrderPlan,
  type EventDrivenRejectionCounts,
} from './lib/event-driven-order-plans.js';
import {
  applySharedCapitalConstraints,
  canonicalIdentityKey,
  type ActiveReplayGroupSelection,
} from './lib/active-replay-capture.js';

const DEFAULT_SELECTION = 'data/backtests/active-replay-20261202/selection.json';
const DEFAULT_DB_DIR = 'data/ticks/active-replay-final-20261202';
const DEFAULT_METADATA =
  'data/backtests/active-replay-20261202/active-replay-markets-ledger-audit.json';
const DEFAULT_OUT = 'data/backtests/active-replay-20261202/event-driven-replay.json';
const DIRECTIONS = ['forward', 'reverse'] as const;
const SPLITS = ['train', 'test'] as const;
const PORTFOLIO_CAPITAL_USD = '10';
const EVENT_DRIVEN = {
  hedgeLatencyMs: 250,
  tradeBurstMinTrades: 3,
  tradeBurstWindowMs: 5_000,
} as const;
const PRESEED = {
  totalNavUsd: '10',
  baseFraction: '0.5',
  maxBookAgeMs: 5_000,
} as const;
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
type Split = (typeof SPLITS)[number];
type HedgeDirection = (typeof DIRECTIONS)[number];

interface SplitWindows {
  cutoffAt: number;
  captureEndedAt: number;
  train: TimeWindow;
  test: TimeWindow;
}
interface PreseedMarketAllocation {
  marketKey: string;
  venueId: string;
  symbol: string;
  bookAt: number | null;
  navUsd: Decimal;
  baseBudgetUsd: Decimal;
  quoteSpentUsd: Decimal;
  feeUsd: Decimal;
  cashUsd: Decimal;
  baseQuantity: Decimal;
  costBasisUsd: Decimal;
  status: 'OK' | 'UNKNOWN';
  reason: string | null;
}
interface SplitPreseed {
  initialInventory: PreseedInventoryByMarket;
  allocations: PreseedMarketAllocation[];
  initialNavUsd: Decimal;
  missing: string[];
}
interface GroupContext {
  group: ActiveReplayGroupSelection;
  symbol: string;
  identityKey: string;
  dbPath: string;
  data: ReturnType<typeof loadMakerQueueData>;
}
interface SplitPlanResult {
  orders: EventDrivenOrderPlan[];
  triggerCounts: Record<'book' | 'trade_burst', number>;
  rejectionCounts: EventDrivenRejectionCounts;
  outsideWindow: number;
}
interface QueueAllocationCounts {
  orders: number;
  allocationEvents: number;
  fillEvents: number;
  filledOrders: number;
  partialOrders: number;
  expiredOrders: number;
  unknownOrders: number;
}
type ModelSplitResultWithQueueAudit = ModelSplitResult & {
  queueAllocation: QueueAllocationCounts;
};
interface DirectionRun {
  groupIndex: number;
  direction: HedgeDirection;
  identityKey: string;
  wsProvenance: Record<Split, boolean>;
  models: Record<SelectedModel, Record<Split, ModelSplitResultWithQueueAudit>>;
  serialized: Record<string, unknown>;
}

function optionValue(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index < 0) return undefined;
  const value = args[index + 1];
  if (value === undefined || value.startsWith('--')) throw new Error(`${name} requires a value`);
  return value;
}
const stringArg = (args: readonly string[], name: string, fallback: string): string =>
  optionValue(args, name) ?? fallback;
const asRecord = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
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
function buildPreseedInventory(input: {
  groups: readonly GroupContext[];
  metadata: ReturnType<typeof parseMarketMetadataBundle>;
  windows: SplitWindows;
  booksByMarket: ReadonlyMap<string, readonly MakerQueueBook[]>;
  split: Split;
}): SplitPreseed {
  const window = input.windows[input.split];
  const markets = new Map<string, { venueId: string; symbol: string }>();
  for (const context of input.groups) {
    for (const venueId of context.group.venues) {
      const key = makerMarketKey(venueId, context.symbol);
      markets.set(key, { venueId, symbol: context.symbol });
    }
  }
  const marketEntries = [...markets.entries()].sort(([left], [right]) => left.localeCompare(right));
  const totalUnits = new Decimal(PRESEED.totalNavUsd).mul(1_000_000);
  const marketCount = marketEntries.length;
  if (marketCount === 0) throw new Error('cannot preseed an empty market set');
  const unitsPerMarket = totalUnits.div(marketCount).floor();
  const remainderUnits = totalUnits.minus(unitsPerMarket.mul(marketCount)).toNumber();
  const allocations: PreseedMarketAllocation[] = [];
  const initialInventory = new Map<string, PreseedInventoryEntry>();
  const missing: string[] = [];
  let initialNavUsd = ZERO;

  marketEntries.forEach(([marketKey, marketInfo], index) => {
    const navUnits = unitsPerMarket.plus(index < remainderUnits ? 1 : 0);
    const navUsd = navUnits.div(1_000_000);
    const baseBudgetUsd = navUsd.mul(PRESEED.baseFraction);
    const books = input.booksByMarket.get(marketKey) ?? [];
    const book = latestBookAtOrBefore(books, window.start, PRESEED.maxBookAgeMs);
    let quoteSpentUsd = ZERO;
    let baseQuantity = ZERO;
    let feeUsd = ZERO;
    let cashUsd = navUsd;
    let costBasisUsd = ZERO;
    let status: 'OK' | 'UNKNOWN' = 'OK';
    let reason: string | null = null;
    if (book === null) {
      status = 'UNKNOWN';
      reason = 'missing_seed_book';
      missing.push(`${marketKey}:missing_seed_book`);
    } else {
      let remainingQuoteUsd = baseBudgetUsd;
      for (const level of book.asks) {
        if (remainingQuoteUsd.lte(0)) break;
        const levelQuantity = Decimal.min(level.amount, remainingQuoteUsd.div(level.price));
        if (levelQuantity.lte(0)) continue;
        baseQuantity = baseQuantity.plus(levelQuantity);
        quoteSpentUsd = quoteSpentUsd.plus(levelQuantity.mul(level.price));
        remainingQuoteUsd = remainingQuoteUsd.minus(levelQuantity.mul(level.price));
      }
      if (baseQuantity.lte(0)) {
        status = 'UNKNOWN';
        reason = 'missing_seed_depth';
        missing.push(`${marketKey}:missing_seed_depth`);
      } else if (remainingQuoteUsd.gt('0.000001')) {
        status = 'UNKNOWN';
        reason = 'insufficient_seed_depth';
        missing.push(`${marketKey}:insufficient_seed_depth`);
      }
      const market = input.metadata.get(marketKey);
      if (market === undefined) {
        status = 'UNKNOWN';
        reason = 'missing_seed_market_metadata';
        missing.push(`${marketKey}:missing_seed_market_metadata`);
      } else {
        try {
          const fees = venueFeesFromMetadata(market, fixedFeeOverride(marketInfo.venueId));
          feeUsd = quoteSpentUsd.mul(fees.takerBps).div(TEN_THOUSAND);
          cashUsd = navUsd.minus(quoteSpentUsd).minus(feeUsd);
          costBasisUsd = quoteSpentUsd.plus(feeUsd);
        } catch (error) {
          status = 'UNKNOWN';
          reason = `missing_seed_fee:${error instanceof Error ? error.message : String(error)}`;
          missing.push(`${marketKey}:missing_seed_fee`);
          feeUsd = ZERO;
          cashUsd = navUsd;
          costBasisUsd = ZERO;
          baseQuantity = ZERO;
          quoteSpentUsd = ZERO;
        }
      }
    }
    if (cashUsd.lt(0) || costBasisUsd.lt(0)) {
      throw new Error(`${marketKey}: preseed produced negative cash or cost basis`);
    }
    initialInventory.set(marketKey, {
      baseQuantity,
      costBasisUsd,
      usdtBalanceUsd: cashUsd,
    });
    initialNavUsd = initialNavUsd.plus(navUsd);
    allocations.push({
      marketKey,
      venueId: marketInfo.venueId,
      symbol: marketInfo.symbol,
      bookAt: book?.availableAt ?? null,
      navUsd,
      baseBudgetUsd,
      quoteSpentUsd,
      feeUsd,
      cashUsd,
      baseQuantity,
      costBasisUsd,
      status,
      reason,
    });
  });

  if (!initialNavUsd.eq(PRESEED.totalNavUsd)) {
    throw new Error(
      `preseed nav ${initialNavUsd.toFixed()} does not equal configured ${PRESEED.totalNavUsd}`,
    );
  }
  return { initialInventory, allocations, initialNavUsd, missing };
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
  if (!Number.isFinite(first) || !Number.isFinite(last))
    throw new Error(`no WebSocket books for ${venueId}`);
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
const within = <T extends { availableAt: number }>(items: readonly T[], window: TimeWindow): T[] =>
  items.filter((item) => item.availableAt >= window.start && item.availableAt <= window.end);
function unknownStats(result: Pick<ModelSplitResult, 'summary'>): Record<string, unknown> {
  return {
    orders: result.summary.orders,
    filledOrders: result.summary.filledOrders,
    unknownOrders: result.summary.unknownOrders,
    unknownPnlOrders: result.summary.unknownPnlOrders,
    unknownPnlReasons: result.summary.unknownPnlReasons,
  };
}
function serializeSplit(result: ModelSplitResultWithQueueAudit): Record<string, unknown> {
  return {
    summary: jsonSafe(result.summary),
    curve: jsonSafe(result.curve),
    unknown: unknownStats(result),
    inventoryBenchmark: jsonSafe(result.inventoryBenchmark),
    decision: result.decision,
    queueAllocation: result.queueAllocation,
  };
}
function assertUniqueOrderIds(orders: readonly { orderId: string }[], label: string): void {
  const seen = new Set<string>();
  for (const order of orders) {
    if (seen.has(order.orderId)) throw new Error(`${label}: duplicate orderId ${order.orderId}`);
    seen.add(order.orderId);
  }
}
function buildSplitPlans(
  context: GroupContext,
  makerVenueId: string,
  referenceVenueId: string,
  split: Split,
  window: TimeWindow,
  constraints: ReadonlyMap<string, MarketConstraints>,
  fees: ReadonlyMap<string, VenueFees>,
): SplitPlanResult {
  const result = buildEventDrivenOrderPlans({
    books: within(
      context.data.books.filter(
        (book) => book.venueId === makerVenueId || book.venueId === referenceVenueId,
      ),
      window,
    ),
    trades: within(
      context.data.trades.filter((trade) => trade.venueId === makerVenueId),
      window,
    ),
    venueIds: { maker: makerVenueId, reference: referenceVenueId },
    split,
    constraints,
    fees,
    notionalUsd: new Decimal(FIXED_STRATEGY.notionalUsd),
    ttlMs: FIXED_STRATEGY.orderTtlMs,
    minSignalBps: new Decimal(FIXED_STRATEGY.minSignalBps),
    maxReferenceAgeMs: FIXED_STRATEGY.maxReferenceAgeMs,
    maxCrossVenueGapMs: FIXED_STRATEGY.maxCrossVenueGapMs,
    maxMakerBookAgeMs: FIXED_STRATEGY.maxReferenceAgeMs,
    tradeBurstMinTrades: EVENT_DRIVEN.tradeBurstMinTrades,
    tradeBurstWindowMs: EVENT_DRIVEN.tradeBurstWindowMs,
  });
  const orders = result.orders.filter(
    (order) =>
      order.plan.placedAt >= window.start &&
      order.plan.placedAt + FIXED_STRATEGY.orderTtlMs <= window.end,
  );
  const triggerCounts = { book: 0, trade_burst: 0 };
  for (const order of orders) triggerCounts[order.trigger] += 1;
  return {
    orders,
    triggerCounts,
    rejectionCounts: result.rejectionCounts,
    outsideWindow: result.orders.length - orders.length,
  };
}
function simulateModelSplit(input: {
  context: GroupContext;
  makerVenueId: string;
  referenceVenueId: string;
  split: Split;
  window: TimeWindow;
  model: SelectedModel;
  plans: SplitPlanResult;
  makerConstraints: MarketConstraints;
  referenceConstraints: MarketConstraints;
  makerFees: VenueFees;
  referenceFees: VenueFees;
  wsProvenanceComplete: boolean;
}): ModelSplitResultWithQueueAudit {
  const maxAge = FIXED_STRATEGY.maxReferenceAgeMs;
  const makerBooks = within(
    input.context.data.books.filter((book) => book.venueId === input.makerVenueId),
    input.window,
  );
  const makerTrades = within(
    input.context.data.trades.filter((trade) => trade.venueId === input.makerVenueId),
    input.window,
  );
  const evaluationMakerBooks = evaluationBookContext(
    input.context.data.books.filter((book) => book.venueId === input.makerVenueId),
    input.window,
    maxAge,
    60_000 + maxAge,
  );
  const evaluationReferenceBooks = evaluationBookContext(
    input.context.data.books.filter((book) => book.venueId === input.referenceVenueId),
    input.window,
    maxAge,
    60_000 + maxAge,
  );
  const events = buildQueueEventStream(makerBooks, makerTrades);
  const effectivePlans = input.plans.orders.map((generated) => {
    const effectivePlan =
      generated.cancelAt === null
        ? generated.plan
        : { ...generated.plan, expiresAt: Math.min(generated.plan.expiresAt, generated.cancelAt) };
    return { generated, effectivePlan };
  });
  assertUniqueOrderIds(
    effectivePlans.map(({ effectivePlan }) => effectivePlan),
    'model split effective plans',
  );
  const allocation = allocateSharedQueueFills({
    orders: effectivePlans.map(({ effectivePlan }) => effectivePlan),
    events,
    model: input.model,
    maxEventGapMs: FIXED_STRATEGY.maxEventGapMs,
  });
  const simulationsByOrderId = new Map(
    effectivePlans.map(({ effectivePlan }, index) => {
      const simulation = allocation.results[index];
      if (simulation === undefined) {
        throw new Error(`shared queue result missing for ${effectivePlan.orderId}`);
      }
      return [effectivePlan.orderId, simulation] as const;
    }),
  );
  const ledger: MakerOrderLedger[] = effectivePlans.map(({ generated, effectivePlan }) => {
    const simulation = simulationsByOrderId.get(effectivePlan.orderId);
    if (simulation === undefined) {
      throw new Error(`shared queue result missing for ${effectivePlan.orderId}`);
    }
    return evaluateQueueOrder({
      plan: effectivePlan,
      scope: 'two_leg',
      split: input.split,
      model: input.model,
      simulation,
      makerBooks: evaluationMakerBooks.filter((book) => book.symbol === generated.plan.symbol),
      referenceBooks: evaluationReferenceBooks.filter(
        (book) => book.symbol === generated.plan.symbol,
      ),
      referenceVenueId: input.referenceVenueId,
      referenceConstraints: input.referenceConstraints,
      makerFees: input.makerFees,
      hedgeFees: input.referenceFees,
      referenceMaxAgeMs: maxAge,
      extraSlippageBps: new Decimal(FIXED_STRATEGY.extraSlippageBps),
      latencyMs: EVENT_DRIVEN.hedgeLatencyMs,
      windowEndAt: input.window.end,
    });
  });
  const baseSummary = summarizeLedger(ledger);
  const booksByMarket = new Map<string, MakerQueueBook[]>();
  for (const book of input.context.data.books) {
    const key = makerMarketKey(book.venueId, book.symbol);
    booksByMarket.set(key, [...(booksByMarket.get(key) ?? []), book]);
  }
  const inventoryBenchmark = buildInventoryMarkToMarket({
    ledger,
    endAt: input.window.end,
    booksByMarket,
    maxBookAgeMs: maxAge,
    initialCapitalUsd: new Decimal(FIXED_STRATEGY.notionalUsd),
  });
  const buyHoldPnlUsd = inventoryBenchmark.buyHoldPnlUsd;
  const summary: LedgerSummary = {
    ...baseSummary,
    buyHoldPnlUsd,
    netVsBuyHoldUsd:
      baseSummary.netPnlUsd === null || buyHoldPnlUsd === null
        ? null
        : baseSummary.netPnlUsd.minus(buyHoldPnlUsd),
  };
  return {
    summary,
    decision: assessLedger({
      scope: 'two_leg',
      summary,
      durationMs: input.window.end - input.window.start,
      wsProvenanceComplete: input.wsProvenanceComplete,
    }),
    ledger,
    curve: buildLedgerCurve(ledger),
    inventoryBenchmark,
    queueAllocation: {
      orders: effectivePlans.length,
      allocationEvents: allocation.allocations.length,
      fillEvents: allocation.results.reduce((sum, result) => sum + result.fills.length, 0),
      filledOrders: allocation.results.filter((result) => result.status === 'filled').length,
      partialOrders: allocation.results.filter((result) => result.status === 'partial').length,
      expiredOrders: allocation.results.filter((result) => result.status === 'expired').length,
      unknownOrders: allocation.results.filter((result) => result.status === 'unknown').length,
    },
  };
}
function runDirection(
  context: GroupContext,
  groupIndex: number,
  direction: HedgeDirection,
  metadata: Parameters<typeof requireMarket>[0],
  windows: SplitWindows,
): DirectionRun {
  const makerVenueId =
    direction === 'forward' ? context.group.venues[0]! : context.group.venues[1]!;
  const referenceVenueId =
    direction === 'forward' ? context.group.venues[1]! : context.group.venues[0]!;
  const makerMarket = requireMarket(metadata, makerVenueId, context.symbol);
  const referenceMarket = requireMarket(metadata, referenceVenueId, context.symbol);
  const makerFees = venueFeesFromMetadata(makerMarket, fixedFeeOverride(makerVenueId));
  const referenceFees = venueFeesFromMetadata(referenceMarket, fixedFeeOverride(referenceVenueId));
  const makerConstraints = marketConstraintsFromMetadata(makerMarket);
  const referenceConstraints = marketConstraintsFromMetadata(referenceMarket);
  const constraints = new Map([
    [makerMarketKey(makerVenueId, context.symbol), makerConstraints],
    [makerMarketKey(referenceVenueId, context.symbol), referenceConstraints],
  ]);
  const fees = new Map([
    [makerMarketKey(makerVenueId, context.symbol), makerFees],
    [makerMarketKey(referenceVenueId, context.symbol), referenceFees],
  ]);
  const plans = {} as Record<Split, SplitPlanResult>;
  const wsProvenance = {} as Record<Split, boolean>;
  for (const split of SPLITS) {
    plans[split] = buildSplitPlans(
      context,
      makerVenueId,
      referenceVenueId,
      split,
      windows[split],
      constraints,
      fees,
    );
    wsProvenance[split] = plans[split].orders.every((order) =>
      context.data.stats.tradeWsMarkets.includes(makerMarketKey(makerVenueId, order.plan.symbol)),
    );
  }
  const models = {} as Record<SelectedModel, Record<Split, ModelSplitResultWithQueueAudit>>;
  for (const model of FIXED_STRATEGY.models) {
    models[model] = {} as Record<Split, ModelSplitResultWithQueueAudit>;
    for (const split of SPLITS) {
      models[model][split] = simulateModelSplit({
        context,
        makerVenueId,
        referenceVenueId,
        split,
        window: windows[split],
        model,
        plans: plans[split],
        makerConstraints,
        referenceConstraints,
        makerFees,
        referenceFees,
        wsProvenanceComplete: wsProvenance[split],
      });
    }
  }
  return {
    groupIndex,
    direction,
    identityKey: context.identityKey,
    wsProvenance,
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
      counts: {
        makerBooks: context.data.books.filter((book) => book.venueId === makerVenueId).length,
        makerTrades: context.data.trades.filter((trade) => trade.venueId === makerVenueId).length,
        referenceBooks: context.data.books.filter((book) => book.venueId === referenceVenueId)
          .length,
        plans: Object.fromEntries(
          SPLITS.map((split) => [
            split,
            {
              orders: plans[split].orders.length,
              triggerCounts: plans[split].triggerCounts,
              rejectionCounts: plans[split].rejectionCounts,
              outsideWindow: plans[split].outsideWindow,
            },
          ]),
        ),
      },
      models: Object.fromEntries(
        FIXED_STRATEGY.models.map((model) => [
          model,
          Object.fromEntries(SPLITS.map((split) => [split, serializeSplit(models[model][split])])),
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
  if (train === 'NO_EDGE' && test === 'NO_EDGE') return { status: 'NO_EDGE', reasons: [] };
  return { status: 'INSUFFICIENT_DATA', reasons: ['mixed_split_status'] };
}
function buildPortfolio(
  runs: readonly DirectionRun[],
  model: SelectedModel,
  windows: SplitWindows,
  booksByMarket: ReadonlyMap<string, readonly MakerQueueBook[]>,
  preseedBySplit: Record<Split, SplitPreseed>,
): Record<string, unknown> {
  const splitOutputs = {} as Record<Split, Record<string, unknown>>;
  const splitDecisions = {} as Record<Split, { status: AssessmentStatus; reasons: string[] }>;
  for (const split of SPLITS) {
    const directional = runs.flatMap((run) =>
      run.models[model][split].ledger.map((order) => ({
        order,
        identityKey: run.identityKey,
      })),
    );
    assertUniqueOrderIds(
      directional.map(({ order }) => order),
      `portfolio ${model}/${split}`,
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
    const selectedLedger = directional
      .filter(({ order }) => selectedIds.has(order.orderId))
      .map(({ order }) => order);
    const constrained = constrainLedgerToPreseedInventory({
      ledger: selectedLedger,
      initialInventory: preseedBySplit[split].initialInventory,
    });
    const ledger = constrained.ledger;
    const baseSummary = summarizeLedger(ledger);
    const inventoryBenchmark = buildInventoryMarkToMarket({
      ledger,
      endAt: windows[split].end,
      booksByMarket,
      maxBookAgeMs: FIXED_STRATEGY.maxReferenceAgeMs,
      initialCapitalUsd: new Decimal(PORTFOLIO_CAPITAL_USD),
      initialInventory: preseedBySplit[split].initialInventory,
    });
    const summary: LedgerSummary = {
      ...baseSummary,
      buyHoldPnlUsd: inventoryBenchmark.buyHoldPnlUsd,
      netVsBuyHoldUsd:
        baseSummary.netPnlUsd === null || inventoryBenchmark.buyHoldPnlUsd === null
          ? null
          : baseSummary.netPnlUsd.minus(inventoryBenchmark.buyHoldPnlUsd),
    };
    const assessed = assessLedger({
      scope: 'two_leg',
      summary,
      durationMs: windows[split].end - windows[split].start,
      wsProvenanceComplete: runs.every((run) => run.wsProvenance[split]),
    });
    const decision =
      inventoryBenchmark.status === 'UNKNOWN'
        ? {
            ...assessed,
            status: 'UNKNOWN' as const,
            reasons: [...new Set([...assessed.reasons, 'inventory_benchmark_unknown'])],
          }
        : assessed;
    splitDecisions[split] = decision;
    splitOutputs[split] = {
      summary: jsonSafe(summary),
      curve: jsonSafe(buildLedgerCurve(ledger)),
      unknown: unknownStats({ summary }),
      inventoryBenchmark: jsonSafe(inventoryBenchmark),
      inventoryAudit: jsonSafe(constrained.audit),
      inventorySeed: jsonSafe({
        initialNavUsd: preseedBySplit[split].initialNavUsd,
        missing: preseedBySplit[split].missing,
        allocations: preseedBySplit[split].allocations,
      }),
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
  const combined = combineDecisions(splitDecisions.train.status, splitDecisions.test.status);
  return {
    train: splitOutputs.train,
    test: splitOutputs.test,
    overallStatus: combined.status,
    overallReasons: combined.reasons,
  };
}

function main(): void {
  const args = process.argv.slice(2);
  const selectionPath = resolve(stringArg(args, '--selection', DEFAULT_SELECTION));
  const dbDir = resolve(stringArg(args, '--db-dir', DEFAULT_DB_DIR));
  const metadataPath = resolve(stringArg(args, '--metadata-input', DEFAULT_METADATA));
  const outPath = resolve(stringArg(args, '--out', DEFAULT_OUT));
  if (!existsSync(metadataPath)) throw new Error(`metadata not found: ${metadataPath}`);
  const selection = readJson(selectionPath) as {
    quote?: string;
    groups?: ActiveReplayGroupSelection[];
  };
  const selectedGroups = selection.groups;
  if (!Array.isArray(selectedGroups) || selectedGroups.length < 1) {
    throw new Error('selection must contain at least one group');
  }
  if (String(selection.quote ?? 'USDT').toUpperCase() !== 'USDT') {
    throw new Error(`unsupported quote ${selection.quote}`);
  }
  for (const group of selectedGroups) {
    if (
      !Array.isArray(group.venues) ||
      group.venues.length !== 2 ||
      group.venues[0] === group.venues[1]
    ) {
      throw new Error(`${group.base}: exactly two distinct venues are required`);
    }
  }
  const metadataRaw = readJson(metadataPath);
  const symbols = selectedGroups.map((group) => `${group.base.toUpperCase()}/USDT`);
  const venues = [...new Set(selectedGroups.flatMap((group) => group.venues))];
  const metadata = parseMarketMetadataBundle(metadataRaw, venues, symbols);
  const groups = selectedGroups.map((group) => loadGroup(group, dbDir));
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
          return accountFees.makerBps == null || accountFees.takerBps == null;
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
      booksByMarket.set(key, [...(booksByMarket.get(key) ?? []), book]);
    }
  }
  const preseedBySplit = {
    train: buildPreseedInventory({ groups, metadata, windows, booksByMarket, split: 'train' }),
    test: buildPreseedInventory({ groups, metadata, windows, booksByMarket, split: 'test' }),
  } satisfies Record<Split, SplitPreseed>;
  const runs = groups.flatMap((context, groupIndex) =>
    DIRECTIONS.map((direction) => runDirection(context, groupIndex, direction, metadata, windows)),
  );
  const markets = groups.map((context, groupIndex) => ({
    base: context.group.base,
    symbol: context.symbol,
    dbPath: context.dbPath,
    rowCounts: jsonSafe(context.data.stats),
    directions: runs.filter((run) => run.groupIndex === groupIndex).map((run) => run.serialized),
  }));
  const portfolio = {
    method: 'shared_capital_plus_preseed_inventory_constraints',
    capitalUsd: PORTFOLIO_CAPITAL_USD,
    sharedAcrossMarketsAndDirections: true,
    marketKeyScope: 'identityKey',
    preseedMethod: 'split_start_latest_known_book_half_cash_half_base_with_taker_fee',
    preseed: jsonSafe(preseedBySplit),
    models: Object.fromEntries(
      FIXED_STRATEGY.models.map((model) => [
        model,
        buildPortfolio(runs, model, windows, booksByMarket, preseedBySplit),
      ]),
    ),
  };
  const report = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    researchOnly: true,
    privateApiUsed: false,
    status: 'INSUFFICIENT_DATA',
    strictReady: false,
    strictPositiveReturn: false,
    hedgeLatencyMs: EVENT_DRIVEN.hedgeLatencyMs,
    modelAssumption: 'persistent_same_price_order_queue_preserved_not_live_verified',
    conclusion:
      'Research-only fixed event-driven replay. Queue fills are counterfactual, KuCoin fee remains UNKNOWN, and strictReady=false.',
    warnings: [
      'Maker queue fills are unobservable counterfactuals; no live trading is performed.',
      'Event plans use maker-venue public trades only; reference-venue trades are ignored.',
      'Hedge execution is capped at each split end with a fixed 250ms latency.',
      'Portfolio uses 10 USDT shared across markets and directions; every split starts from a 50/50 cash/base preseed bought at the latest book known at split start, with taker fees included.',
      'Counterfactual fills are reduced whenever maker cash, maker base, reference cash, or reference base is insufficient; no borrowing or synthetic base is allowed.',
    ],
    inputs: {
      selection: selectionPath,
      dbDir,
      metadata: metadataPath,
      strategy: {
        ...FIXED_STRATEGY,
        portfolioCapitalUsd: PORTFOLIO_CAPITAL_USD,
        preseeding: PRESEED,
        ...EVENT_DRIVEN,
      },
      windows,
    },
    feeEvidence: { unknownVenues: unknownFeeVenues, strictReady: false },
    markets,
    portfolio,
  };
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(jsonSafe(report), null, 2)}\n`, 'utf8');
  process.stdout.write(
    `${JSON.stringify(
      {
        event: 'replay_event_driven_finished',
        out: outPath,
        status: report.status,
        strictReady: false,
        hedgeLatencyMs: EVENT_DRIVEN.hedgeLatencyMs,
        markets: markets.map((market) => ({
          base: market.base,
          directions: market.directions.map((direction) => direction.direction),
        })),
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
  console.error(JSON.stringify({ event: 'replay_event_driven_failed', error: message }));
  process.exitCode = 1;
}
