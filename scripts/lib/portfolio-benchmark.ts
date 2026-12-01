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
}

export interface PortfolioBenchmarkPoint {
  timestamp: number;
  equityUsd: Decimal;
  initialCostUsd: Decimal;
  totalPnlUsd: Decimal;
  drawdownUsd: Decimal;
}

export type PortfolioBenchmarkComparablePoint = Pick<
  PortfolioBenchmarkPoint,
  'timestamp' | 'equityUsd' | 'totalPnlUsd'
>;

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
  complete: boolean;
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

/**
 * Builds the equal-time buy-and-hold curve for the supplied initial inventory.
 * The benchmark never trades. Every point is marked using only the latest book
 * at or before that timestamp, and base is valued through executable bids net
 * of the configured quote fee.
 */
export function buildBuyAndHoldBenchmark(
  input: PortfolioBenchmarkInput,
): PortfolioBenchmarkPoint[] {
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
    normalizedBooks[venue] = normalizeBooks(books, venue);
    initialCostUsd = initialCostUsd.plus(inventory.usdt).plus(inventory.costBasisUsd);
  }

  const timestamps = [
    ...new Set(venues.flatMap((venue) => normalizedBooks[venue]!.map((book) => book.fetchedAt))),
  ].sort((left, right) => left - right);

  const points: PortfolioBenchmarkPoint[] = [];
  let peakEquityUsd = initialCostUsd;
  for (const timestamp of timestamps) {
    let equityUsd = ZERO;
    let fullyPriced = true;
    for (const venue of venues) {
      const inventory = input.initialInventories[venue]!;
      equityUsd = equityUsd.plus(inventory.usdt);
      if (inventory.base.isZero()) continue;
      const book = latestBookAtOrBefore(normalizedBooks[venue]!, timestamp);
      if (book === undefined) {
        fullyPriced = false;
        break;
      }
      const sell = walkSellBids(book.bids, inventory.base);
      const feeRate = input.feeBps[venue]!.div(TEN_THOUSAND);
      equityUsd = equityUsd.plus(sell.quoteReceived.mul(ONE.minus(feeRate)));
    }
    if (!fullyPriced) continue;
    const drawdownUsd = Decimal.max(ZERO, peakEquityUsd.minus(equityUsd));
    points.push({
      timestamp,
      equityUsd,
      initialCostUsd,
      totalPnlUsd: equityUsd.minus(initialCostUsd),
      drawdownUsd,
    });
    peakEquityUsd = Decimal.max(peakEquityUsd, equityUsd);
  }
  return points;
}

/**
 * Compares strategy and buy-and-hold points on exact timestamps. A strategy
 * point without a baseline point is reported as missing and never treated as
 * profitable by default.
 */
export function comparePortfolioToBuyHold(
  strategyPoints: readonly PortfolioBenchmarkComparablePoint[],
  baselinePoints: readonly PortfolioBenchmarkComparablePoint[],
): PortfolioBenchmarkComparison {
  const baselineByTimestamp = new Map<number, PortfolioBenchmarkComparablePoint>();
  for (const point of baselinePoints) {
    if (!Number.isFinite(point.timestamp)) throw new Error('baseline timestamp must be finite');
    if (baselineByTimestamp.has(point.timestamp)) {
      throw new Error(`duplicate baseline timestamp ${point.timestamp}`);
    }
    baselineByTimestamp.set(point.timestamp, point);
  }

  const points: PortfolioBenchmarkComparisonPoint[] = [];
  const missingBaselineTimestamps: number[] = [];
  const seenStrategyTimestamps = new Set<number>();
  for (const strategy of [...strategyPoints].sort(
    (left, right) => left.timestamp - right.timestamp,
  )) {
    if (!Number.isFinite(strategy.timestamp)) throw new Error('strategy timestamp must be finite');
    if (seenStrategyTimestamps.has(strategy.timestamp)) {
      throw new Error(`duplicate strategy timestamp ${strategy.timestamp}`);
    }
    seenStrategyTimestamps.add(strategy.timestamp);
    const baseline = baselineByTimestamp.get(strategy.timestamp);
    if (baseline === undefined) {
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
  return {
    points,
    missingBaselineTimestamps,
    complete: missingBaselineTimestamps.length === 0,
  };
}
