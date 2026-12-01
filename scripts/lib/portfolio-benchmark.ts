import { Decimal, TEN_THOUSAND, ZERO } from '@arb/core';
import {
  latestBookAtOrBefore,
  walkSellBids,
  type BookLevel,
  type TickBook,
} from './tick-backtest.js';

const ONE = new Decimal(1);

export interface PortfolioBenchmarkInventory {
  usdt: Decimal;
  base: Decimal;
  costBasisUsd: Decimal;
}

export interface PortfolioBenchmarkInput {
  initialInventories: Readonly<Record<string, PortfolioBenchmarkInventory>>;
  books: Readonly<Record<string, readonly TickBook[]>>;
  feeBps: Readonly<Record<string, Decimal>>;
  initialAt: number;
  timeline?: readonly number[];
  exitBooks?: Readonly<Partial<Record<string, TickBook>>>;
}

export interface PortfolioBenchmarkPoint {
  timestamp: number;
  equityUsd: Decimal | null;
  initialCostUsd: Decimal;
  totalPnlUsd: Decimal | null;
  drawdownUsd: Decimal | null;
  complete: boolean;
  missingVenues: string[];
}

export type PortfolioBenchmarkComparablePoint = Pick<
  PortfolioBenchmarkPoint,
  'timestamp' | 'equityUsd' | 'totalPnlUsd'
> & {
  equityUsd: Decimal;
  totalPnlUsd: Decimal;
};

export interface PortfolioBenchmarkComparisonPoint {
  timestamp: number;
  strategyEquityUsd: Decimal;
  baselineEquityUsd: Decimal;
  strategyTotalPnlUsd: Decimal;
  baselineTotalPnlUsd: Decimal;
  strategyGainVsBuyHoldUsd: Decimal;
}

export interface PortfolioBenchmarkComparison {
  points: PortfolioBenchmarkComparisonPoint[];
  missingBaselineTimestamps: number[];
  strategyFirstAt: number | null;
  strategyLastAt: number | null;
  baselineFirstAt: number | null;
  baselineLastAt: number | null;
  baselineFirstKnownAt: number | null;
  baselineLastKnownAt: number | null;
  initialComplete: boolean;
  finalComplete: boolean;
  complete: boolean;
  incompleteReasons: string[];
}

function assertNonNegative(value: Decimal, label: string): void {
  if (!value.isFinite() || value.lt(0)) throw new Error(`${label} must be non-negative`);
}

function normalizeLevels(levels: readonly BookLevel[], side: 'bids' | 'asks'): BookLevel[] {
  return levels
    .map((level) => ({ price: new Decimal(level.price), amount: new Decimal(level.amount) }))
    .sort((left, right) =>
      side === 'bids' ? right.price.comparedTo(left.price) : left.price.comparedTo(right.price),
    );
}

function normalizeBooks(books: readonly TickBook[], venueId: string): TickBook[] {
  return books
    .map((book) => {
      if (book.venueId !== venueId) {
        throw new Error(`book ${book.id} has venue ${book.venueId}, expected ${venueId}`);
      }
      if (!Number.isFinite(book.fetchedAt) || book.fetchedAt < 0) {
        throw new Error(`book ${book.id} fetchedAt must be a non-negative finite number`);
      }
      if (!Number.isInteger(book.id) || book.id < 0) {
        throw new Error('book id must be a non-negative integer');
      }
      const bids = normalizeLevels(book.bids, 'bids');
      const asks = normalizeLevels(book.asks, 'asks');
      for (const level of [...bids, ...asks]) {
        if (!level.price.isFinite() || level.price.lte(0)) {
          throw new Error(`book ${book.id} price must be positive and finite`);
        }
        if (!level.amount.isFinite() || level.amount.lte(0)) {
          throw new Error(`book ${book.id} amount must be positive and finite`);
        }
      }
      return { ...book, bids, asks };
    })
    .sort((left, right) => left.fetchedAt - right.fetchedAt || left.id - right.id);
}

function assertSameVenues(
  venues: readonly string[],
  value: Readonly<Record<string, unknown>>,
  label: string,
): void {
  const actual = Object.keys(value).sort();
  if (actual.length !== venues.length || actual.some((venue, index) => venue !== venues[index])) {
    throw new Error(`${label} must contain exactly the same venues`);
  }
}

interface BenchmarkValuation {
  equityUsd: Decimal | null;
  missingVenues: string[];
}

function valueAt(
  timestamp: number,
  venues: readonly string[],
  normalizedBooks: Readonly<Record<string, readonly TickBook[]>>,
  initialInventories: Readonly<Record<string, PortfolioBenchmarkInventory>>,
  feeBps: Readonly<Record<string, Decimal>>,
): BenchmarkValuation {
  let equityUsd = ZERO;
  const missingVenues: string[] = [];
  for (const venue of venues) {
    const inventory = initialInventories[venue]!;
    equityUsd = equityUsd.plus(inventory.usdt);
    if (inventory.base.isZero()) continue;
    const book = latestBookAtOrBefore(normalizedBooks[venue]!, timestamp);
    if (book === undefined || book.bids.length === 0) {
      missingVenues.push(venue);
      continue;
    }
    const sell = walkSellBids(book.bids, inventory.base);
    if (sell.baseAmount.lt(inventory.base)) {
      missingVenues.push(venue);
      continue;
    }
    const feeRate = feeBps[venue]!.div(TEN_THOUSAND);
    equityUsd = equityUsd.plus(sell.quoteReceived.mul(ONE.minus(feeRate)));
  }
  return {
    equityUsd: missingVenues.length === 0 ? equityUsd : null,
    missingVenues,
  };
}

function normalizeTimeline(timeline: readonly number[] | undefined): number[] {
  if (timeline === undefined) return [];
  const timestamps = new Set<number>();
  for (const timestamp of timeline) {
    if (!Number.isFinite(timestamp)) throw new Error('timeline timestamp must be finite');
    timestamps.add(timestamp);
  }
  return [...timestamps].sort((left, right) => left - right);
}

/**
 * Builds the equal-time buy-and-hold curve for the supplied initial inventory.
 * The benchmark never trades. The explicit initial point is always the initial
 * cost basis; later points are marked only from books known at or before the
 * requested timestamp. Points that cannot be priced are retained as explicit
 * unknown entries rather than being silently dropped or valued at zero.
 */
export function buildBuyAndHoldBenchmark(
  input: PortfolioBenchmarkInput,
): PortfolioBenchmarkPoint[] {
  if (!Number.isFinite(input.initialAt)) throw new Error('initialAt must be finite');
  const venues = Object.keys(input.initialInventories).sort();
  if (venues.length === 0) throw new Error('at least one venue is required');
  assertSameVenues(venues, input.books, 'books');
  assertSameVenues(venues, input.feeBps, 'feeBps');

  let initialCostUsd = ZERO;
  const normalizedBooks: Record<string, TickBook[]> = {};
  for (const venue of venues) {
    const inventory = input.initialInventories[venue];
    if (inventory === undefined) throw new Error(`missing inventory for ${venue}`);
    assertNonNegative(inventory.usdt, `${venue} usdt`);
    assertNonNegative(inventory.base, `${venue} base`);
    assertNonNegative(inventory.costBasisUsd, `${venue} costBasisUsd`);
    const feeBps = input.feeBps[venue];
    if (feeBps === undefined) throw new Error(`missing feeBps for ${venue}`);
    if (!feeBps.isFinite() || feeBps.lt(0) || feeBps.gte(TEN_THOUSAND)) {
      throw new Error(`${venue} feeBps must be finite and between 0 and 10000`);
    }
    const books = input.books[venue];
    if (books === undefined) throw new Error(`missing books for ${venue}`);
    const exitBook = input.exitBooks?.[venue];
    normalizedBooks[venue] = normalizeBooks(
      exitBook === undefined ? books : [...books, exitBook],
      venue,
    );
    initialCostUsd = initialCostUsd.plus(inventory.usdt).plus(inventory.costBasisUsd);
  }

  const initialValuation = valueAt(
    input.initialAt,
    venues,
    normalizedBooks,
    input.initialInventories,
    input.feeBps,
  );
  const pointByTimestamp = new Map<number, PortfolioBenchmarkPoint>();
  pointByTimestamp.set(input.initialAt, {
    timestamp: input.initialAt,
    equityUsd: initialCostUsd,
    initialCostUsd,
    totalPnlUsd: ZERO,
    drawdownUsd: ZERO,
    complete: initialValuation.missingVenues.length === 0,
    missingVenues: initialValuation.missingVenues,
  });

  const timeline =
    input.timeline === undefined
      ? [
          ...new Set(
            venues.flatMap((venue) => normalizedBooks[venue]!.map((book) => book.fetchedAt)),
          ),
        ].sort((left, right) => left - right)
      : normalizeTimeline(input.timeline);
  const timestamps = [...new Set([input.initialAt, ...timeline])].sort(
    (left, right) => left - right,
  );

  let peakEquityUsd = initialCostUsd;
  for (const timestamp of timestamps) {
    if (timestamp === input.initialAt) continue;
    const valuation = valueAt(
      timestamp,
      venues,
      normalizedBooks,
      input.initialInventories,
      input.feeBps,
    );
    if (valuation.equityUsd === null) {
      pointByTimestamp.set(timestamp, {
        timestamp,
        equityUsd: null,
        initialCostUsd,
        totalPnlUsd: null,
        drawdownUsd: null,
        complete: false,
        missingVenues: valuation.missingVenues,
      });
      continue;
    }
    const drawdownUsd = Decimal.max(ZERO, peakEquityUsd.minus(valuation.equityUsd));
    pointByTimestamp.set(timestamp, {
      timestamp,
      equityUsd: valuation.equityUsd,
      initialCostUsd,
      totalPnlUsd: valuation.equityUsd.minus(initialCostUsd),
      drawdownUsd,
      complete: true,
      missingVenues: [],
    });
    peakEquityUsd = Decimal.max(peakEquityUsd, valuation.equityUsd);
  }

  return [...pointByTimestamp.values()].sort((left, right) => left.timestamp - right.timestamp);
}

/**
 * Compares strategy and buy-and-hold points on exact timestamps. Duplicate
 * strategy timestamps are merged (the last supplied point wins at that
 * timestamp). An incomplete baseline never produces a positive comparison.
 */
export function comparePortfolioToBuyHold(
  strategyPoints: readonly PortfolioBenchmarkComparablePoint[],
  baselinePoints: readonly PortfolioBenchmarkPoint[],
): PortfolioBenchmarkComparison {
  const strategyByTimestamp = new Map<number, PortfolioBenchmarkComparablePoint>();
  for (const point of strategyPoints) {
    if (!Number.isFinite(point.timestamp)) throw new Error('strategy timestamp must be finite');
    strategyByTimestamp.set(point.timestamp, point);
  }
  const mergedStrategyPoints = [...strategyByTimestamp.values()].sort(
    (left, right) => left.timestamp - right.timestamp,
  );

  const baselineByTimestamp = new Map<number, PortfolioBenchmarkPoint>();
  for (const point of baselinePoints) {
    if (!Number.isFinite(point.timestamp)) throw new Error('baseline timestamp must be finite');
    const existing = baselineByTimestamp.get(point.timestamp);
    if (existing === undefined || point.complete) {
      baselineByTimestamp.set(point.timestamp, point);
    }
  }
  const mergedBaselinePoints = [...baselineByTimestamp.values()].sort(
    (left, right) => left.timestamp - right.timestamp,
  );

  const strategyFirstAt = mergedStrategyPoints[0]?.timestamp ?? null;
  const strategyLastAt = mergedStrategyPoints.at(-1)?.timestamp ?? null;
  const baselineFirstAt = strategyFirstAt;
  const baselineLastAt = strategyLastAt;
  const completeBaselinePoints = mergedBaselinePoints.filter(
    (point) => point.complete && point.equityUsd !== null && point.totalPnlUsd !== null,
  );
  const baselineFirstKnownAt = completeBaselinePoints[0]?.timestamp ?? null;
  const baselineLastKnownAt = completeBaselinePoints.at(-1)?.timestamp ?? null;
  const firstBaseline = mergedBaselinePoints[0];
  const lastBaseline = mergedBaselinePoints.at(-1);
  const initialComplete =
    strategyFirstAt !== null &&
    firstBaseline?.timestamp === strategyFirstAt &&
    firstBaseline.complete &&
    firstBaseline.equityUsd !== null &&
    firstBaseline.totalPnlUsd !== null;
  const finalComplete =
    strategyLastAt !== null &&
    lastBaseline?.timestamp === strategyLastAt &&
    lastBaseline.complete &&
    lastBaseline.equityUsd !== null &&
    lastBaseline.totalPnlUsd !== null;

  const points: PortfolioBenchmarkComparisonPoint[] = [];
  const missingBaselineTimestamps: number[] = [];
  const incompleteReasons = new Set<string>();
  if (mergedStrategyPoints.length === 0) incompleteReasons.add('empty_strategy_points');
  if (mergedBaselinePoints.length === 0) incompleteReasons.add('empty_baseline');
  if (!initialComplete) {
    if (firstBaseline === undefined) incompleteReasons.add('baseline_missing_initial_point');
    else if (firstBaseline.timestamp !== strategyFirstAt) {
      incompleteReasons.add('baseline_first_timestamp_mismatch');
    } else incompleteReasons.add('initial_baseline_unknown');
  }
  if (!finalComplete) {
    if (lastBaseline === undefined) incompleteReasons.add('baseline_missing_final_point');
    else if (lastBaseline.timestamp !== strategyLastAt) {
      incompleteReasons.add('baseline_last_timestamp_mismatch');
    } else incompleteReasons.add('final_baseline_unknown');
  }

  for (const strategy of mergedStrategyPoints) {
    const baseline = baselineByTimestamp.get(strategy.timestamp);
    if (
      baseline === undefined ||
      !baseline.complete ||
      baseline.equityUsd === null ||
      baseline.totalPnlUsd === null
    ) {
      missingBaselineTimestamps.push(strategy.timestamp);
      continue;
    }
    points.push({
      timestamp: strategy.timestamp,
      strategyEquityUsd: strategy.equityUsd,
      baselineEquityUsd: baseline.equityUsd,
      strategyTotalPnlUsd: strategy.totalPnlUsd,
      baselineTotalPnlUsd: baseline.totalPnlUsd,
      strategyGainVsBuyHoldUsd: strategy.totalPnlUsd.minus(baseline.totalPnlUsd),
    });
  }
  if (missingBaselineTimestamps.length > 0) {
    incompleteReasons.add('missing_baseline_timestamps');
  }

  const complete =
    mergedStrategyPoints.length > 0 &&
    mergedBaselinePoints.length > 0 &&
    initialComplete &&
    finalComplete &&
    missingBaselineTimestamps.length === 0;
  return {
    points,
    missingBaselineTimestamps,
    strategyFirstAt,
    strategyLastAt,
    baselineFirstAt,
    baselineLastAt,
    baselineFirstKnownAt,
    baselineLastKnownAt,
    initialComplete,
    finalComplete,
    complete,
    incompleteReasons: [...incompleteReasons],
  };
}
