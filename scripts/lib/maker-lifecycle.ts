import { Decimal, floorToStep } from '@arb/core';
import {
  latestBookAtOrBefore,
  sizeMakerOrder,
  type MakerQueueBook,
  type MakerQueueTrade,
  type MarketConstraints,
  type PreseedInventoryByMarket,
  type PreseedInventoryEntry,
  type QueueOrderPlan,
  type VenueFees,
} from './maker-queue.js';
import type { BookLevel } from './tick-backtest.js';

const ZERO = new Decimal(0);
const ONE = new Decimal(1);
const TEN_THOUSAND = new Decimal(10_000);

export type LifecycleCancelReason = 'signal_invalid' | 'reprice' | 'window_end';

export interface LifecycleOrder {
  plan: QueueOrderPlan;
  remaining: Decimal;
  queueAhead: Decimal;
  cancelAt: number | null;
  cancelReason?: LifecycleCancelReason | null;
}

export interface LifecycleFill {
  order: QueueOrderPlan;
  trade: MakerQueueTrade;
  quantity: Decimal;
  queueAheadBefore?: Decimal;
  queueAheadConsumed?: Decimal;
  tradeRemainderAfter?: Decimal;
}

export interface LifecycleRejectionReasons {
  referenceMissing: number;
  referenceGapExceeded: number;
  referencePriceUnavailable: number;
  signalBelowFloor: number;
}

export interface LifecycleStats {
  placements: number;
  cancellations: number;
  rejectedSignals: number;
  rejectionReasons?: LifecycleRejectionReasons;
}

/**
 * Visible quantity at exactly one price level. Do not use this as the queue
 * position for an order resting behind better-priced levels; use
 * queueAheadAmount for that.
 */
export function visibleQueueAmount(
  book: MakerQueueBook,
  side: 'buy' | 'sell',
  price: Decimal,
): Decimal {
  const levels = side === 'buy' ? book.bids : book.asks;
  return levels.find((level) => level.price.eq(price))?.amount ?? ZERO;
}

/**
 * Conservative queue-ahead estimate in price-time priority: every resting
 * quantity at the order's price or better must be consumed before the order.
 * The result is fixed at placement time and never reduced by later snapshots,
 * because visible depth reductions can be unobserved cancellations rather than
 * evidence that our own queue progressed.
 */
export function queueAheadAmount(
  book: MakerQueueBook,
  side: 'buy' | 'sell',
  price: Decimal,
): Decimal {
  const levels = side === 'buy' ? book.bids : book.asks;
  let total = ZERO;
  for (const level of levels) {
    const atOrBetter = side === 'buy' ? level.price.gte(price) : level.price.lte(price);
    if (atOrBetter) total = total.plus(level.amount);
  }
  return total;
}

/**
 * Consume public trade volume against one hypothetical resting order. Public
 * prints are evidence about market volume, never our own fill. A print can only
 * fill this order when it executes at the order's exact price, has the opposing
 * aggressor side, arrives after placement, and arrives before cancellation is
 * effective. Queue ahead is consumed first; only the residual volume can fill
 * the order.
 */
export function consumeLifecycleTrade(
  order: LifecycleOrder,
  trade: MakerQueueTrade,
  options: { maxQuantity?: Decimal; quantityStep?: Decimal } = {},
): LifecycleFill | null {
  if (order.remaining.lte(0)) return null;
  if (trade.availableAt <= order.plan.placedAt) return null;
  if (order.cancelAt !== null && trade.availableAt >= order.cancelAt) return null;
  if (trade.venueId !== order.plan.venueId || trade.symbol !== order.plan.symbol) return null;
  if (!trade.price.eq(order.plan.price)) return null;
  const qualifies =
    order.plan.side === 'buy' ? trade.aggressorSide === 'sell' : trade.aggressorSide === 'buy';
  if (!qualifies) return null;

  const queueAheadBefore = order.queueAhead;
  const ahead = Decimal.min(order.queueAhead, trade.quantity);
  order.queueAhead = order.queueAhead.minus(ahead);
  const available = trade.quantity.minus(ahead);
  if (available.lte(0)) return null;

  let quantity = Decimal.min(order.remaining, available);
  if (options.maxQuantity !== undefined) quantity = Decimal.min(quantity, options.maxQuantity);
  if (options.quantityStep !== undefined) quantity = floorToStep(quantity, options.quantityStep);
  if (quantity.lte(0)) return null;
  order.remaining = order.remaining.minus(quantity);
  return {
    order: order.plan,
    trade,
    quantity,
    queueAheadBefore,
    queueAheadConsumed: ahead,
    tradeRemainderAfter: available.minus(quantity),
  };
}

export function completeLifecycleCancel(
  order: LifecycleOrder | null,
  at: number,
): { order: LifecycleOrder | null; cancelled: boolean } {
  if (order?.remaining.lte(0)) return { order: null, cancelled: false };
  if (order?.cancelAt !== null && order?.cancelAt !== undefined && at >= order.cancelAt) {
    return { order: null, cancelled: true };
  }
  return { order, cancelled: false };
}

export type BookSide = 'bids' | 'asks';

/**
 * Tracks hypothetical liquidity consumption per observed book snapshot. A
 * snapshot is a finite budget: two hedges or liquidations that resolve to the
 * same snapshot cannot each walk the same full depth again.
 */
export class BookLiquidityLedger {
  readonly #consumed = new Map<string, Decimal>();

  #key(bookId: number, side: BookSide, price: Decimal): string {
    return `${bookId}|${side}|${price.toFixed()}`;
  }

  consumedQuantity(bookId: number, side: BookSide, price: Decimal): Decimal {
    return this.#consumed.get(this.#key(bookId, side, price)) ?? ZERO;
  }

  remaining(book: MakerQueueBook, side: BookSide, level: BookLevel): Decimal {
    const left = level.amount.minus(this.consumedQuantity(book.id, side, level.price));
    return left.gt(0) ? left : ZERO;
  }

  consume(book: MakerQueueBook, side: BookSide, level: BookLevel, quantity: Decimal): void {
    if (quantity.lte(0)) return;
    const key = this.#key(book.id, side, level.price);
    this.#consumed.set(key, (this.#consumed.get(key) ?? ZERO).plus(quantity));
  }
}

export interface BookLevelExecution {
  price: Decimal;
  quantity: Decimal;
}

export interface BookExecutionResult {
  complete: boolean;
  quantity: Decimal;
  notionalUsd: Decimal;
  feeUsd: Decimal;
  remaining: Decimal;
  levelsUsed: BookLevelExecution[];
  bookId: number;
  bookAt: number;
  reason: string | null;
}

export function executeBookSide(input: {
  book: MakerQueueBook;
  side: BookSide;
  quantity: Decimal;
  feeBps: Decimal;
  extraSlippageBps?: Decimal;
  maxCashUsd?: Decimal;
  minNotional?: Decimal;
  liquidity: BookLiquidityLedger;
}): BookExecutionResult {
  if (!input.quantity.isFinite() || input.quantity.lt(0)) {
    throw new Error('execution quantity must be finite and non-negative');
  }
  if (!input.feeBps.isFinite() || input.feeBps.lt(0)) {
    throw new Error('execution feeBps must be finite and non-negative');
  }
  const levels = input.side === 'bids' ? input.book.bids : input.book.asks;
  const feeRate = input.feeBps.div(TEN_THOUSAND);
  const budgetRate = input.feeBps.plus(input.extraSlippageBps ?? ZERO).div(TEN_THOUSAND);
  const planned: Array<{ level: BookLevel; quantity: Decimal }> = [];
  const plannedByPrice = new Map<string, Decimal>();
  let remaining = input.quantity;
  let notional = ZERO;
  let cashLeft = input.maxCashUsd ?? null;
  for (const level of levels) {
    if (remaining.lte(0)) break;
    const key = level.price.toFixed();
    const plannedAtPrice = plannedByPrice.get(key) ?? ZERO;
    const usedAtPrice = input.liquidity.consumedQuantity(input.book.id, input.side, level.price);
    const available = level.amount.minus(usedAtPrice).minus(plannedAtPrice);
    if (available.lte(0)) continue;
    let take = Decimal.min(remaining, available);
    if (cashLeft !== null) {
      const unitCost = level.price.mul(ONE.plus(budgetRate));
      take = Decimal.min(take, cashLeft.div(unitCost));
    }
    if (take.lte(0)) continue;
    const levelNotional = take.mul(level.price);
    remaining = remaining.minus(take);
    notional = notional.plus(levelNotional);
    if (cashLeft !== null) {
      cashLeft = cashLeft.minus(levelNotional.mul(ONE.plus(budgetRate)));
    }
    plannedByPrice.set(key, plannedAtPrice.plus(take));
    planned.push({ level, quantity: take });
  }
  const feeUsd = notional.mul(feeRate);
  if (input.minNotional !== undefined && notional.lt(input.minNotional)) {
    return {
      complete: false,
      quantity: ZERO,
      notionalUsd: ZERO,
      feeUsd: ZERO,
      remaining: input.quantity,
      levelsUsed: [],
      bookId: input.book.id,
      bookAt: input.book.availableAt,
      reason: 'below_min_notional',
    };
  }
  for (const entry of planned) {
    input.liquidity.consume(input.book, input.side, entry.level, entry.quantity);
  }
  return {
    complete: remaining.lte(0),
    quantity: input.quantity.minus(remaining),
    notionalUsd: notional,
    feeUsd,
    remaining,
    levelsUsed: planned.map((entry) => ({
      price: entry.level.price,
      quantity: entry.quantity,
    })),
    bookId: input.book.id,
    bookAt: input.book.availableAt,
    reason: null,
  };
}

export interface LifecycleHedgeExecution {
  status: 'hedged' | 'partially_hedged' | 'unhedged' | 'unknown';
  reason: string | null;
  executionAt: number;
  bookId: number | null;
  bookAt: number | null;
  topPrice: Decimal | null;
  targetQuantity: Decimal;
  hedgedQuantity: Decimal;
  remainingQuantity: Decimal;
  notionalUsd: Decimal;
  feeUsd: Decimal;
  extraSlippageUsd: Decimal;
  averagePrice: Decimal | null;
  slippageBps: Decimal | null;
  levelsUsed: BookLevelExecution[];
}

function emptyHedge(input: {
  status: 'hedged' | 'partially_hedged' | 'unhedged' | 'unknown';
  reason: string;
  executionAt: number;
  targetQuantity: Decimal;
  fillQuantity: Decimal;
  book?: MakerQueueBook | null;
  topPrice?: Decimal | null;
}): LifecycleHedgeExecution {
  return {
    status: input.status,
    reason: input.reason,
    executionAt: input.executionAt,
    bookId: input.book?.id ?? null,
    bookAt: input.book?.availableAt ?? null,
    topPrice: input.topPrice ?? null,
    targetQuantity: input.targetQuantity,
    hedgedQuantity: ZERO,
    remainingQuantity: input.fillQuantity,
    notionalUsd: ZERO,
    feeUsd: ZERO,
    extraSlippageUsd: ZERO,
    averagePrice: null,
    slippageBps: null,
    levelsUsed: [],
  };
}

/**
 * Executes the taker hedge against the actual book snapshot available at
 * fillAt + latencyMs. The previous snapshot and the post-fill snapshot are not
 * interchangeable; a stale snapshot beyond maxBookAgeMs is an unknown execution,
 * not an assumed fill.
 */
export function executeHedgeAtBook(input: {
  makerSide: 'buy' | 'sell';
  fillQuantity: Decimal;
  fillAt: number;
  referenceVenueId: string;
  referenceBooks: readonly MakerQueueBook[];
  constraints: MarketConstraints;
  fees: VenueFees;
  maxBookAgeMs: number;
  latencyMs: number;
  windowEndAt: number;
  extraSlippageBps?: Decimal;
  maxCashUsd?: Decimal;
  maxBaseQuantity?: Decimal;
  liquidity: BookLiquidityLedger;
}): LifecycleHedgeExecution {
  if (!Number.isInteger(input.latencyMs) || input.latencyMs < 0) {
    throw new Error('latencyMs must be a non-negative integer');
  }
  if (!Number.isInteger(input.maxBookAgeMs) || input.maxBookAgeMs < 0) {
    throw new Error('maxBookAgeMs must be a non-negative integer');
  }
  if (!Number.isInteger(input.windowEndAt)) {
    throw new Error('windowEndAt must be an integer timestamp');
  }
  const executionAt = input.fillAt + input.latencyMs;
  if (executionAt > input.windowEndAt) {
    return emptyHedge({
      status: 'unknown',
      reason: 'hedge_execution_after_window_end',
      executionAt,
      targetQuantity: ZERO,
      fillQuantity: input.fillQuantity,
    });
  }
  const maximum = Decimal.min(input.fillQuantity, input.maxBaseQuantity ?? input.fillQuantity);
  const target = floorToStep(maximum, input.constraints.amountStep);
  if (target.lte(0)) {
    return emptyHedge({
      status: 'unknown',
      reason: 'below_hedge_amount_step',
      executionAt,
      targetQuantity: target,
      fillQuantity: input.fillQuantity,
    });
  }
  if (input.constraints.minAmount !== null && target.lt(input.constraints.minAmount)) {
    return emptyHedge({
      status: 'unknown',
      reason: 'below_hedge_min_amount',
      executionAt,
      targetQuantity: target,
      fillQuantity: input.fillQuantity,
    });
  }
  const book = latestBookAtOrBefore(input.referenceBooks, executionAt, input.maxBookAgeMs);
  if (book === null) {
    return emptyHedge({
      status: 'unknown',
      reason: 'missing_execution_book_after_latency',
      executionAt,
      targetQuantity: target,
      fillQuantity: input.fillQuantity,
    });
  }
  const side: BookSide = input.makerSide === 'buy' ? 'bids' : 'asks';
  const levels = side === 'bids' ? book.bids : book.asks;
  const topPrice = levels[0]?.price ?? null;
  if (topPrice === null) {
    return emptyHedge({
      status: 'unknown',
      reason: 'empty_execution_book_side',
      executionAt,
      targetQuantity: target,
      fillQuantity: input.fillQuantity,
      book,
    });
  }
  const extraBps = input.extraSlippageBps ?? ZERO;
  const execution = executeBookSide({
    book,
    side,
    quantity: target,
    feeBps: input.fees.takerBps,
    extraSlippageBps: extraBps,
    ...(input.maxCashUsd === undefined ? {} : { maxCashUsd: input.maxCashUsd }),
    ...(input.constraints.minNotional === null
      ? {}
      : { minNotional: input.constraints.minNotional }),
    liquidity: input.liquidity,
  });
  if (execution.quantity.lte(0)) {
    return emptyHedge({
      status: 'unhedged',
      reason:
        execution.reason ??
        (input.maxCashUsd?.lte(0) === true
          ? 'insufficient_hedge_cash'
          : 'insufficient_reference_depth'),
      executionAt,
      targetQuantity: target,
      fillQuantity: input.fillQuantity,
      book,
      topPrice,
    });
  }
  const averagePrice = execution.notionalUsd.div(execution.quantity);
  const extraSlippageUsd = execution.notionalUsd.mul(extraBps).div(TEN_THOUSAND);
  const slippageBps =
    input.makerSide === 'buy'
      ? topPrice.minus(averagePrice).div(topPrice).mul(TEN_THOUSAND)
      : averagePrice.minus(topPrice).div(topPrice).mul(TEN_THOUSAND);
  const fullyHedged = execution.complete && target.eq(input.fillQuantity);
  return {
    status: fullyHedged ? 'hedged' : execution.quantity.gt(0) ? 'partially_hedged' : 'unhedged',
    reason: fullyHedged ? null : 'partial_hedge_or_amount_step_residual',
    executionAt,
    bookId: book.id,
    bookAt: book.availableAt,
    topPrice,
    targetQuantity: target,
    hedgedQuantity: execution.quantity,
    remainingQuantity: input.fillQuantity.minus(execution.quantity),
    notionalUsd: execution.notionalUsd,
    feeUsd: execution.feeUsd,
    extraSlippageUsd,
    averagePrice,
    slippageBps,
    levelsUsed: execution.levelsUsed,
  };
}

export function liquidateBaseAtBook(input: {
  quantity: Decimal;
  book: MakerQueueBook | null;
  feeBps: Decimal;
  liquidity?: BookLiquidityLedger;
}): {
  complete: boolean;
  proceeds: Decimal;
  fee: Decimal;
  remaining: Decimal;
  bookId: number | null;
  bookAt: number | null;
  levelsUsed: BookLevelExecution[];
} {
  if (input.quantity.lt(0)) throw new Error('negative base liquidation');
  if (input.quantity.isZero()) {
    return {
      complete: true,
      proceeds: ZERO,
      fee: ZERO,
      remaining: ZERO,
      bookId: null,
      bookAt: null,
      levelsUsed: [],
    };
  }
  if (input.book === null) {
    return {
      complete: false,
      proceeds: ZERO,
      fee: ZERO,
      remaining: input.quantity,
      bookId: null,
      bookAt: null,
      levelsUsed: [],
    };
  }
  const execution = executeBookSide({
    book: input.book,
    side: 'bids',
    quantity: input.quantity,
    feeBps: input.feeBps,
    liquidity: input.liquidity ?? new BookLiquidityLedger(),
  });
  return {
    complete: execution.complete,
    proceeds: execution.notionalUsd.minus(execution.feeUsd),
    fee: execution.feeUsd,
    remaining: execution.remaining,
    bookId: input.book.id,
    bookAt: input.book.availableAt,
    levelsUsed: execution.levelsUsed,
  };
}

export interface SeedInventoryResult {
  entry: PreseedInventoryEntry;
  audit: {
    venueId: string;
    symbol: string;
    at: number | null;
    complete: boolean;
    reason: string | null;
    baseQuantity: Decimal;
    spentUsd: Decimal;
    feeUsd: Decimal;
    cashUsd: Decimal;
    levelsUsed: BookLevelExecution[];
  };
}

/**
 * Buys the initial base inventory by walking ask levels. The cash left after
 * spend and fee must be non-negative; the cost basis plus cash equals the
 * venue's initial capital. A partially seeded book is explicitly marked
 * incomplete instead of being treated as full.
 */
export function seedInventoryAtBook(input: {
  venueId: string;
  symbol: string;
  book: MakerQueueBook | null;
  capitalUsd: Decimal;
  baseBudgetUsd: Decimal;
  feeBps: Decimal;
  amountStep: Decimal;
  liquidity?: BookLiquidityLedger;
}): SeedInventoryResult {
  if (!input.capitalUsd.isFinite() || input.capitalUsd.lt(0)) {
    throw new Error('capitalUsd must be finite and non-negative');
  }
  if (!input.baseBudgetUsd.isFinite() || input.baseBudgetUsd.lt(0)) {
    throw new Error('baseBudgetUsd must be finite and non-negative');
  }
  const feeRate = input.feeBps.div(TEN_THOUSAND);
  const maxSpend = input.baseBudgetUsd.div(ONE.plus(feeRate));
  let remainingSpend = maxSpend;
  let base = ZERO;
  let spent = ZERO;
  const levelsUsed: BookLevelExecution[] = [];
  if (input.book !== null) {
    for (const level of input.book.asks) {
      if (remainingSpend.lte(0)) break;
      const available =
        input.liquidity === undefined
          ? level.amount
          : input.liquidity.remaining(input.book, 'asks', level);
      const byCash = remainingSpend.div(level.price);
      const quantity = floorToStep(Decimal.min(available, byCash), input.amountStep);
      if (quantity.lte(0)) continue;
      base = base.plus(quantity);
      spent = spent.plus(quantity.mul(level.price));
      remainingSpend = remainingSpend.minus(quantity.mul(level.price));
      levelsUsed.push({ price: level.price, quantity });
      input.liquidity?.consume(input.book, 'asks', level, quantity);
    }
  }
  const fee = spent.mul(feeRate);
  const cash = input.capitalUsd.minus(spent).minus(fee);
  if (cash.lt(0)) {
    throw new Error(`${input.venueId}: initial seed exceeds capital`);
  }
  const complete =
    input.book !== null &&
    base.gt(0) &&
    (input.baseBudgetUsd.isZero() || spent.gte(maxSpend.mul('0.99')));
  return {
    entry: {
      baseQuantity: base,
      costBasisUsd: spent.plus(fee),
      usdtBalanceUsd: cash,
    },
    audit: {
      venueId: input.venueId,
      symbol: input.symbol,
      at: input.book?.availableAt ?? null,
      complete,
      reason: complete
        ? null
        : input.book === null
          ? 'missing_seed_book'
          : 'seed_budget_not_filled',
      baseQuantity: base,
      spentUsd: spent,
      feeUsd: fee,
      cashUsd: cash,
      levelsUsed,
    },
  };
}

export interface EquityCurvePoint {
  at: number;
  equityUsd: Decimal | null;
  cashUsd: Decimal;
  inventoryValueUsd: Decimal | null;
  status: 'OK' | 'UNKNOWN';
  reason: string | null;
}

export interface BalanceSnapshot {
  at: number;
  cashByMarket: ReadonlyMap<string, Decimal>;
  baseByMarket: ReadonlyMap<string, Decimal>;
}

function markEquityAt(input: {
  at: number;
  cashByMarket: ReadonlyMap<string, Decimal>;
  baseByMarket: ReadonlyMap<string, Decimal>;
  booksByMarket: ReadonlyMap<string, readonly MakerQueueBook[]>;
  maxBookAgeMs: number;
}): EquityCurvePoint {
  let cash = ZERO;
  for (const value of input.cashByMarket.values()) cash = cash.plus(value);
  let inventoryValue = ZERO;
  for (const [key, base] of input.baseByMarket) {
    if (base.isZero()) continue;
    if (base.lt(0)) {
      return {
        at: input.at,
        equityUsd: null,
        cashUsd: cash,
        inventoryValueUsd: null,
        status: 'UNKNOWN',
        reason: 'negative_inventory',
      };
    }
    const book = latestBookAtOrBefore(
      input.booksByMarket.get(key) ?? [],
      input.at,
      input.maxBookAgeMs,
    );
    const bid = book?.bids[0];
    if (bid === undefined) {
      return {
        at: input.at,
        equityUsd: null,
        cashUsd: cash,
        inventoryValueUsd: null,
        status: 'UNKNOWN',
        reason: 'missing_equity_mark_book',
      };
    }
    inventoryValue = inventoryValue.plus(base.mul(bid.price));
  }
  return {
    at: input.at,
    equityUsd: cash.plus(inventoryValue),
    cashUsd: cash,
    inventoryValueUsd: inventoryValue,
    status: 'OK',
    reason: null,
  };
}

export interface DrawdownResult {
  maxDrawdownUsd: Decimal;
  maxDrawdownPct: Decimal;
  peakEquityUsd: Decimal | null;
  troughEquityUsd: Decimal | null;
}

export function computeMaxDrawdown(
  points: readonly { at: number; equityUsd: Decimal }[],
): DrawdownResult {
  if (points.length === 0) {
    return {
      maxDrawdownUsd: ZERO,
      maxDrawdownPct: ZERO,
      peakEquityUsd: null,
      troughEquityUsd: null,
    };
  }
  let peak = points[0]!.equityUsd;
  let peakAtDrawdown: Decimal | null = null;
  let maxDrawdown = ZERO;
  let maxDrawdownPct = ZERO;
  let trough: Decimal | null = null;
  for (const point of points) {
    if (point.equityUsd.gt(peak)) {
      peak = point.equityUsd;
      continue;
    }
    const drawdown = peak.minus(point.equityUsd);
    if (drawdown.gt(maxDrawdown)) {
      maxDrawdown = drawdown;
      trough = point.equityUsd;
      peakAtDrawdown = peak;
      maxDrawdownPct = peak.gt(0) ? drawdown.div(peak).mul(100) : ZERO;
    }
  }
  return {
    maxDrawdownUsd: maxDrawdown,
    maxDrawdownPct,
    peakEquityUsd: peakAtDrawdown ?? peak,
    troughEquityUsd: trough,
  };
}

export interface EquityCurveResult {
  points: EquityCurvePoint[];
  complete: boolean;
  drawdown: DrawdownResult | null;
}

export function buildLifecycleEquityCurve(input: {
  initialNavUsd: Decimal;
  windowStart: number;
  windowEnd: number;
  sampleTimes: readonly number[];
  balanceHistory: readonly BalanceSnapshot[];
  booksByMarket: ReadonlyMap<string, readonly MakerQueueBook[]>;
  maxBookAgeMs: number;
  terminalCashUsd: Decimal | null;
}): EquityCurveResult {
  const times = [...new Set([input.windowStart, ...input.sampleTimes, input.windowEnd])]
    .filter((time) => time >= input.windowStart && time <= input.windowEnd)
    .sort((left, right) => left - right);
  const history = [...input.balanceHistory].sort((left, right) => left.at - right.at);
  if (history.length === 0) throw new Error('balance history is empty');
  const points: EquityCurvePoint[] = [];
  let historyIndex = 0;
  let current = history[0]!;
  for (const time of times) {
    while (historyIndex + 1 < history.length && history[historyIndex + 1]!.at <= time) {
      historyIndex += 1;
      current = history[historyIndex]!;
    }
    points.push(
      markEquityAt({
        at: time,
        cashByMarket: current.cashByMarket,
        baseByMarket: current.baseByMarket,
        booksByMarket: input.booksByMarket,
        maxBookAgeMs: input.maxBookAgeMs,
      }),
    );
  }
  const complete = points.every((point) => point.status === 'OK');
  if (!complete) return { points, complete: false, drawdown: null };
  const drawdownPoints = [
    { at: input.windowStart - 1, equityUsd: input.initialNavUsd },
    ...points.map((point) => ({ at: point.at, equityUsd: point.equityUsd! })),
  ];
  if (input.terminalCashUsd !== null) {
    drawdownPoints.push({ at: input.windowEnd, equityUsd: input.terminalCashUsd });
  }
  return {
    points,
    complete: true,
    drawdown: computeMaxDrawdown(drawdownPoints),
  };
}

export interface BuyHoldLiquidation {
  marketKey: string;
  venueId: string;
  quantity: Decimal;
  complete: boolean;
  proceedsUsd: Decimal;
  feeUsd: Decimal;
  remaining: Decimal;
}

export interface BuyHoldBenchmarkResult {
  initialNavUsd: Decimal;
  finalCashUsd: Decimal | null;
  pnlUsd: Decimal | null;
  complete: boolean;
  liquidations: BuyHoldLiquidation[];
}

/**
 * Same-inventory buy-and-hold benchmark: start from the exact seeded cash/base
 * balances, do no trading, then liquidate the same base at the same terminal
 * books level by level with taker fees.
 */
export function buildBuyHoldBenchmark(input: {
  initialInventory: PreseedInventoryByMarket;
  booksByMarket: ReadonlyMap<string, readonly MakerQueueBook[]>;
  endAt: number;
  maxBookAgeMs: number;
  takerFeeBpsByMarket: ReadonlyMap<string, Decimal>;
  liquidity?: BookLiquidityLedger;
}): BuyHoldBenchmarkResult {
  let initialNav = ZERO;
  let finalCash = ZERO;
  let complete = true;
  const liquidations: BuyHoldLiquidation[] = [];
  const liquidity = input.liquidity ?? new BookLiquidityLedger();
  for (const [key, entry] of input.initialInventory) {
    initialNav = initialNav.plus(entry.usdtBalanceUsd).plus(entry.costBasisUsd);
    finalCash = finalCash.plus(entry.usdtBalanceUsd);
    if (entry.baseQuantity.isZero()) continue;
    const separator = key.indexOf('|');
    const venueId = separator > 0 ? key.slice(0, separator) : key;
    const book = latestBookAtOrBefore(
      input.booksByMarket.get(key) ?? [],
      input.endAt,
      input.maxBookAgeMs,
    );
    const feeBps = input.takerFeeBpsByMarket.get(key);
    if (feeBps === undefined) throw new Error(`${key}: missing buy-hold taker fee`);
    const result = liquidateBaseAtBook({
      quantity: entry.baseQuantity,
      book,
      feeBps,
      liquidity,
    });
    if (result.complete) finalCash = finalCash.plus(result.proceeds);
    else complete = false;
    liquidations.push({
      marketKey: key,
      venueId,
      quantity: entry.baseQuantity,
      complete: result.complete,
      proceedsUsd: result.proceeds,
      feeUsd: result.fee,
      remaining: result.remaining,
    });
  }
  return {
    initialNavUsd: initialNav,
    finalCashUsd: complete ? finalCash : null,
    pnlUsd: complete ? finalCash.minus(initialNav) : null,
    complete,
    liquidations,
  };
}

export interface LifecycleSimulationParameters {
  notionalUsd: Decimal;
  minSignalBps: Decimal;
  cancelLatencyMs: number;
  hedgeLatencyMs: number;
  maxBookAgeMs: number;
  markBookMaxAgeMs?: number;
  maxReferenceBookAgeMs: number;
  maxCrossVenueGapMs: number;
  extraSlippageBps: Decimal;
}

export interface LifecycleFillAudit {
  orderId: string;
  side: 'buy' | 'sell';
  price: Decimal;
  placedAt: number;
  tradeId: number;
  tradeAt: number;
  tradePrice: Decimal;
  tradeQuantity: Decimal;
  queueAheadBefore: Decimal;
  queueAheadConsumed: Decimal;
  quantity: Decimal;
  queueAheadAfter: Decimal;
  tradeRemainderAfter: Decimal;
  makerFeeUsd: Decimal;
  makerCashDeltaUsd: Decimal;
  hedge: LifecycleHedgeExecution;
  hedgeCashDeltaUsd: Decimal;
  cashAfterByMarket: Record<string, Decimal>;
  baseAfterByMarket: Record<string, Decimal>;
}

export interface LifecycleOrderAudit {
  orderId: string;
  side: 'buy' | 'sell';
  price: Decimal;
  requestedQuantity: Decimal;
  placedAt: number;
  cancelAt: number | null;
  endedAt: number;
  status: 'filled' | 'partial' | 'cancelled' | 'expired';
  cancelReason: LifecycleCancelReason | null;
  queueAheadAtPlacement: Decimal;
  filledQuantity: Decimal;
  fills: LifecycleFillAudit[];
}

export interface LifecycleSideStats {
  placements: number;
  cancellations: number;
  rejectedSignals: number;
  rejectionReasons?: LifecycleRejectionReasons;
  rejectedInventory: number;
  fills: number;
  effectiveFills: number;
  opposingTradesAtOrderPrice: number;
  tradesConsumingQueue: number;
  queueConsumedQuantity: Decimal;
  publicVolumeAtOrderPrice: Decimal;
  filledQuantity: Decimal;
  makerFeeUsd: Decimal;
  hedgeFeeUsd: Decimal;
}

export interface LifecycleSimulationStats {
  buy: LifecycleSideStats;
  sell: LifecycleSideStats;
}

export interface LifecycleInventoryPosition {
  venueId: string;
  symbol: string;
  baseQuantity: Decimal;
  cashUsd: Decimal;
  markPriceUsd: Decimal | null;
  inventoryValueUsd: Decimal | null;
}

export interface LifecycleLiquidationResult {
  venueId: string;
  quantity: Decimal;
  complete: boolean;
  proceedsUsd: Decimal;
  feeUsd: Decimal;
  remaining: Decimal;
  bookId: number | null;
  levelsUsed: number;
}

export interface LifecycleSimulationResult {
  windowStart: number;
  windowEnd: number;
  windowDurationMs: number;
  orders: LifecycleOrderAudit[];
  fills: LifecycleFillAudit[];
  stats: LifecycleSimulationStats;
  minimumCashUsdByMarket: Record<string, Decimal>;
  minimumBaseQuantityByMarket: Record<string, Decimal>;
  endingCashUsdByMarket: Record<string, Decimal>;
  endingBaseQuantityByMarket: Record<string, Decimal>;
  positions: LifecycleInventoryPosition[];
  liquidation: LifecycleLiquidationResult[];
  liquidationComplete: boolean;
  initialNavUsd: Decimal;
  finalCashUsd: Decimal | null;
  netPnlUsd: Decimal | null;
  buyHold: BuyHoldBenchmarkResult;
  netVsBuyHoldUsd: Decimal | null;
  equity: EquityCurveResult;
  unknownHedge: boolean;
}

interface ActiveOrder extends LifecycleOrder {
  fills: LifecycleFillAudit[];
  cancelReason: LifecycleCancelReason | null;
}

interface HedgeTask {
  executionAt: number;
  fillAt: number;
  side: 'buy' | 'sell';
  quantity: Decimal;
  audit: LifecycleFillAudit;
}

function sideStats(): LifecycleSideStats {
  return {
    placements: 0,
    cancellations: 0,
    rejectedSignals: 0,
    rejectionReasons: {
      referenceMissing: 0,
      referenceGapExceeded: 0,
      referencePriceUnavailable: 0,
      signalBelowFloor: 0,
    },
    rejectedInventory: 0,
    fills: 0,
    effectiveFills: 0,
    opposingTradesAtOrderPrice: 0,
    tradesConsumingQueue: 0,
    queueConsumedQuantity: ZERO,
    publicVolumeAtOrderPrice: ZERO,
    filledQuantity: ZERO,
    makerFeeUsd: ZERO,
    hedgeFeeUsd: ZERO,
  };
}

function effectiveHedge(fill: LifecycleFillAudit): boolean {
  return (
    fill.quantity.gt(0) &&
    fill.hedge.status === 'hedged' &&
    fill.hedge.hedgedQuantity.eq(fill.quantity) &&
    fill.hedge.remainingQuantity.isZero()
  );
}

/**
 * Event-driven counterfactual maker lifecycle. Public trades advance a
 * conservative queue; fills are never assumed without an opposing print at the
 * exact order price. Maker and hedge legs settle against continuous per-venue
 * cash/base balances, and all hedge/liquidation executions share a snapshot
 * liquidity ledger so the same observed depth cannot be spent twice.
 */
export function simulateMakerLifecycle(input: {
  makerVenueId: string;
  hedgeVenueId: string;
  symbol: string;
  makerBooks: readonly MakerQueueBook[];
  makerTrades: readonly MakerQueueTrade[];
  referenceBooks: readonly MakerQueueBook[];
  makerConstraints: MarketConstraints;
  hedgeConstraints: MarketConstraints;
  makerFees: VenueFees;
  hedgeFees: VenueFees;
  initialInventory: PreseedInventoryByMarket;
  windowStart: number;
  windowEnd: number;
  parameters: LifecycleSimulationParameters;
  liquidity?: BookLiquidityLedger;
}): LifecycleSimulationResult {
  const { parameters } = input;
  if (!Number.isInteger(input.windowStart) || !Number.isInteger(input.windowEnd)) {
    throw new Error('window timestamps must be integers');
  }
  if (input.windowEnd <= input.windowStart) throw new Error('windowEnd must exceed windowStart');
  if (!Number.isInteger(parameters.cancelLatencyMs) || parameters.cancelLatencyMs < 0) {
    throw new Error('cancelLatencyMs must be a non-negative integer');
  }
  if (!Number.isInteger(parameters.hedgeLatencyMs) || parameters.hedgeLatencyMs < 0) {
    throw new Error('hedgeLatencyMs must be a non-negative integer');
  }
  if (
    parameters.markBookMaxAgeMs !== undefined &&
    (!Number.isInteger(parameters.markBookMaxAgeMs) || parameters.markBookMaxAgeMs < 0)
  ) {
    throw new Error('markBookMaxAgeMs must be a non-negative integer');
  }
  if (!parameters.notionalUsd.isFinite() || parameters.notionalUsd.lte(0)) {
    throw new Error('notionalUsd must be positive and finite');
  }

  const makerKey = `${input.makerVenueId}|${input.symbol}`;
  const hedgeKey = `${input.hedgeVenueId}|${input.symbol}`;
  const makerSeed = input.initialInventory.get(makerKey);
  const hedgeSeed = input.initialInventory.get(hedgeKey);
  if (makerSeed === undefined || hedgeSeed === undefined) {
    throw new Error('initial inventory must contain both maker and hedge venues');
  }
  const cash = new Map<string, Decimal>([
    [makerKey, new Decimal(makerSeed.usdtBalanceUsd)],
    [hedgeKey, new Decimal(hedgeSeed.usdtBalanceUsd)],
  ]);
  const base = new Map<string, Decimal>([
    [makerKey, new Decimal(makerSeed.baseQuantity)],
    [hedgeKey, new Decimal(hedgeSeed.baseQuantity)],
  ]);
  const minimumCash = new Map<string, Decimal>(cash);
  const minimumBase = new Map<string, Decimal>(base);
  let initialNav = ZERO;
  for (const entry of input.initialInventory.values()) {
    initialNav = initialNav.plus(entry.usdtBalanceUsd).plus(entry.costBasisUsd);
  }

  const applyCash = (key: string, delta: Decimal): void => {
    const next = (cash.get(key) ?? ZERO).plus(delta);
    if (next.lt(0)) throw new Error(`${key}: inventory invariant violated: negative cash`);
    cash.set(key, next);
    const minimum = minimumCash.get(key) ?? ZERO;
    if (next.lt(minimum)) minimumCash.set(key, next);
  };
  const applyBase = (key: string, delta: Decimal): void => {
    const next = (base.get(key) ?? ZERO).plus(delta);
    if (next.lt(0)) throw new Error(`${key}: inventory invariant violated: negative base`);
    base.set(key, next);
    const minimum = minimumBase.get(key) ?? ZERO;
    if (next.lt(minimum)) minimumBase.set(key, next);
  };

  const balanceHistory: BalanceSnapshot[] = [];
  const recordBalance = (at: number): void => {
    balanceHistory.push({
      at,
      cashByMarket: new Map(cash),
      baseByMarket: new Map(base),
    });
  };
  recordBalance(input.windowStart);

  const booksByMarket = new Map<string, readonly MakerQueueBook[]>([
    [makerKey, input.makerBooks],
    [hedgeKey, input.referenceBooks],
  ]);
  const makerFeeRate = input.makerFees.makerBps.div(TEN_THOUSAND);
  const markBookMaxAgeMs = parameters.markBookMaxAgeMs ?? parameters.maxBookAgeMs;
  const liquidity = input.liquidity ?? new BookLiquidityLedger();
  const orders: LifecycleOrderAudit[] = [];
  const fills: LifecycleFillAudit[] = [];
  const stats: LifecycleSimulationStats = { buy: sideStats(), sell: sideStats() };
  const active: { buy: ActiveOrder | null; sell: ActiveOrder | null } = {
    buy: null,
    sell: null,
  };
  const finalized = new Set<string>();
  const pendingHedges: HedgeTask[] = [];

  const finalizeOrder = (
    order: ActiveOrder,
    status: LifecycleOrderAudit['status'],
    endedAt: number,
  ): void => {
    if (finalized.has(order.plan.orderId)) return;
    finalized.add(order.plan.orderId);
    orders.push({
      orderId: order.plan.orderId,
      side: order.plan.side,
      price: order.plan.price,
      requestedQuantity: order.plan.quantity,
      placedAt: order.plan.placedAt,
      cancelAt: order.cancelAt,
      endedAt,
      status,
      cancelReason: order.cancelReason,
      queueAheadAtPlacement: order.plan.queueAheadAtPlacement,
      filledQuantity: order.fills.reduce((sum, fill) => sum.plus(fill.quantity), ZERO),
      fills: order.fills,
    });
  };

  const expireCancels = (at: number): void => {
    for (const side of ['buy', 'sell'] as const) {
      const order = active[side];
      if (order !== null && order.cancelAt !== null && at >= order.cancelAt) {
        const status = order.fills.some((fill) => fill.quantity.gt(0)) ? 'partial' : 'cancelled';
        finalizeOrder(order, status, order.cancelAt);
        active[side] = null;
        stats[side].cancellations += 1;
      }
    }
  };

  const scheduleCancel = (order: ActiveOrder, at: number, reason: LifecycleCancelReason): void => {
    if (order.cancelAt !== null) return;
    order.cancelAt = at + parameters.cancelLatencyMs;
    order.cancelReason = reason;
  };

  const maxMakerFill = (side: 'buy' | 'sell', price: Decimal): Decimal => {
    if (side === 'sell') return base.get(makerKey) ?? ZERO;
    return (cash.get(makerKey) ?? ZERO).div(price.mul(ONE.plus(makerFeeRate)));
  };

  const applyHedgeTask = (task: HedgeTask): void => {
    const orderSide = task.side;
    const hedge = executeHedgeAtBook({
      makerSide: orderSide,
      fillQuantity: task.quantity,
      fillAt: task.fillAt,
      referenceVenueId: input.hedgeVenueId,
      referenceBooks: input.referenceBooks,
      constraints: input.hedgeConstraints,
      fees: input.hedgeFees,
      maxBookAgeMs: parameters.maxBookAgeMs,
      latencyMs: parameters.hedgeLatencyMs,
      windowEndAt: input.windowEnd,
      extraSlippageBps: parameters.extraSlippageBps,
      ...(orderSide === 'sell'
        ? { maxCashUsd: cash.get(hedgeKey) ?? ZERO }
        : { maxBaseQuantity: base.get(hedgeKey) ?? ZERO }),
      liquidity,
    });
    task.audit.hedge = hedge;
    if (hedge.hedgedQuantity.gt(0)) {
      if (orderSide === 'buy') {
        applyBase(hedgeKey, hedge.hedgedQuantity.neg());
        const cashDelta = hedge.notionalUsd.minus(hedge.feeUsd).minus(hedge.extraSlippageUsd);
        applyCash(hedgeKey, cashDelta);
        task.audit.hedgeCashDeltaUsd = cashDelta;
      } else {
        applyBase(hedgeKey, hedge.hedgedQuantity);
        const cashDelta = hedge.notionalUsd.plus(hedge.feeUsd).plus(hedge.extraSlippageUsd).neg();
        applyCash(hedgeKey, cashDelta);
        task.audit.hedgeCashDeltaUsd = cashDelta;
      }
    }
    task.audit.cashAfterByMarket = Object.fromEntries(cash);
    task.audit.baseAfterByMarket = Object.fromEntries(base);
    recordBalance(Math.max(task.executionAt, task.fillAt));
  };

  const flushHedges = (upTo: number): void => {
    pendingHedges.sort(
      (left, right) => left.executionAt - right.executionAt || left.fillAt - right.fillAt,
    );
    while (pendingHedges.length > 0 && pendingHedges[0]!.executionAt <= upTo) {
      applyHedgeTask(pendingHedges.shift()!);
    }
  };

  const handleTrade = (trade: MakerQueueTrade): void => {
    const side = trade.aggressorSide === 'sell' ? 'buy' : 'sell';
    const order = active[side];
    if (order === null) return;
    if (trade.price.eq(order.plan.price)) {
      stats[side].opposingTradesAtOrderPrice += 1;
      stats[side].publicVolumeAtOrderPrice = stats[side].publicVolumeAtOrderPrice.plus(
        trade.quantity,
      );
    }
    const capacity = maxMakerFill(side, order.plan.price);
    if (capacity.lte(0)) return;
    const queueBefore = order.queueAhead;
    const fill = consumeLifecycleTrade(order, trade, {
      maxQuantity: capacity,
      quantityStep: input.makerConstraints.amountStep,
    });
    const queueConsumed = queueBefore.minus(order.queueAhead);
    if (queueConsumed.gt(0)) {
      stats[side].tradesConsumingQueue += 1;
      stats[side].queueConsumedQuantity = stats[side].queueConsumedQuantity.plus(queueConsumed);
    }
    if (fill === null) return;
    const quantity = fill.quantity;
    const gross = quantity.mul(order.plan.price);
    const makerFee = gross.mul(makerFeeRate);
    const makerCashDelta = side === 'buy' ? gross.plus(makerFee).neg() : gross.minus(makerFee);
    applyBase(makerKey, side === 'buy' ? quantity : quantity.neg());
    applyCash(makerKey, makerCashDelta);
    const makerFillBook = latestBookAtOrBefore(
      input.makerBooks,
      trade.availableAt,
      parameters.maxBookAgeMs,
    );
    if (makerFillBook !== null) {
      const bookSide: BookSide = side === 'buy' ? 'asks' : 'bids';
      const fillLevel = (bookSide === 'asks' ? makerFillBook.asks : makerFillBook.bids).find(
        (level) => level.price.eq(order.plan.price),
      );
      if (fillLevel !== undefined) liquidity.consume(makerFillBook, bookSide, fillLevel, quantity);
    }
    recordBalance(trade.availableAt);

    const placeholderHedge = emptyHedge({
      status: 'unknown',
      reason: 'hedge_pending',
      executionAt: trade.availableAt + parameters.hedgeLatencyMs,
      targetQuantity: quantity,
      fillQuantity: quantity,
    });
    const audit: LifecycleFillAudit = {
      orderId: order.plan.orderId,
      side,
      price: order.plan.price,
      placedAt: order.plan.placedAt,
      tradeId: trade.id,
      tradeAt: trade.availableAt,
      tradePrice: trade.price,
      tradeQuantity: trade.quantity,
      queueAheadBefore: fill.queueAheadBefore ?? ZERO,
      queueAheadConsumed: fill.queueAheadConsumed ?? ZERO,
      quantity,
      queueAheadAfter: order.queueAhead,
      tradeRemainderAfter: fill.tradeRemainderAfter ?? ZERO,
      makerFeeUsd: makerFee,
      makerCashDeltaUsd: makerCashDelta,
      hedge: placeholderHedge,
      hedgeCashDeltaUsd: ZERO,
      cashAfterByMarket: Object.fromEntries(cash),
      baseAfterByMarket: Object.fromEntries(base),
    };
    order.fills.push(audit);
    fills.push(audit);
    stats[side].fills += 1;
    pendingHedges.push({
      executionAt: trade.availableAt + parameters.hedgeLatencyMs,
      fillAt: trade.availableAt,
      side,
      quantity,
      audit,
    });
    if (order.remaining.lte(0)) {
      finalizeOrder(order, 'filled', trade.availableAt);
      active[side] = null;
    }
  };

  const capPlacementQuantity = (
    side: 'buy' | 'sell',
    sizingQuantity: Decimal,
    price: Decimal,
  ): Decimal => {
    const available = maxMakerFill(side, price);
    return floorToStep(Decimal.min(sizingQuantity, available), input.makerConstraints.amountStep);
  };

  const handleBook = (book: MakerQueueBook): void => {
    expireCancels(book.availableAt);
    const reference = latestBookAtOrBefore(
      input.referenceBooks,
      book.availableAt,
      parameters.maxReferenceBookAgeMs,
    );
    const referenceFresh =
      reference !== null &&
      Math.abs(reference.availableAt - book.availableAt) <= parameters.maxCrossVenueGapMs;
    for (const side of ['buy', 'sell'] as const) {
      const sizing = sizeMakerOrder({
        side,
        book,
        notionalUsd: parameters.notionalUsd,
        constraints: input.makerConstraints,
      });
      let signal: Decimal | null = null;
      if (referenceFresh && reference !== null) {
        const referencePrice = side === 'buy' ? reference.bids[0]?.price : reference.asks[0]?.price;
        if (referencePrice !== undefined) {
          const makerPrice =
            sizing?.price ?? (side === 'buy' ? book.bids[0]?.price : book.asks[0]?.price);
          if (makerPrice !== undefined) {
            const edge =
              side === 'buy' ? referencePrice.minus(makerPrice) : makerPrice.minus(referencePrice);
            signal = edge
              .div(makerPrice)
              .mul(TEN_THOUSAND)
              .minus(input.makerFees.makerBps)
              .minus(input.hedgeFees.takerBps);
          }
        }
      }
      let rejectionReason: keyof LifecycleRejectionReasons;
      if (reference === null) {
        rejectionReason = 'referenceMissing';
      } else if (!referenceFresh) {
        rejectionReason = 'referenceGapExceeded';
      } else if (signal === null) {
        rejectionReason = 'referencePriceUnavailable';
      } else {
        rejectionReason = 'signalBelowFloor';
      }
      const viable = sizing !== null && signal !== null && signal.gte(parameters.minSignalBps);
      if (!viable) {
        stats[side].rejectedSignals += 1;
        stats[side].rejectionReasons![rejectionReason] += 1;
        if (active[side] !== null) {
          scheduleCancel(active[side]!, book.availableAt, 'signal_invalid');
        }
        continue;
      }
      if (active[side] !== null) {
        if (!active[side]!.plan.price.eq(sizing.price)) {
          scheduleCancel(active[side]!, book.availableAt, 'reprice');
        }
        continue;
      }
      const quantity = capPlacementQuantity(side, sizing.quantity, sizing.price);
      if (quantity.lte(0)) {
        stats[side].rejectedInventory += 1;
        continue;
      }
      if (
        input.makerConstraints.minAmount !== null &&
        quantity.lt(input.makerConstraints.minAmount)
      ) {
        stats[side].rejectedInventory += 1;
        continue;
      }
      if (
        input.makerConstraints.minNotional !== null &&
        quantity.mul(sizing.price).lt(input.makerConstraints.minNotional)
      ) {
        stats[side].rejectedInventory += 1;
        continue;
      }
      const queueAhead = queueAheadAmount(book, side, sizing.price);
      const order: ActiveOrder = {
        plan: {
          orderId: `lifecycle:${input.makerVenueId}:${input.symbol.replace('/', '-')}:${side}:${book.availableAt}`,
          venueId: input.makerVenueId,
          symbol: input.symbol,
          side,
          price: sizing.price,
          quantity,
          placedAt: book.availableAt,
          expiresAt: input.windowEnd,
          queueAheadAtPlacement: queueAhead,
          visibleAtPlacement: visibleQueueAmount(book, side, sizing.price),
        },
        remaining: quantity,
        queueAhead,
        cancelAt: null,
        cancelReason: null,
        fills: [],
      };
      active[side] = order;
      stats[side].placements += 1;
    }
  };

  const books = input.makerBooks
    .filter((book) => book.availableAt >= input.windowStart && book.availableAt <= input.windowEnd)
    .sort((left, right) => left.availableAt - right.availableAt || left.id - right.id);
  const trades = input.makerTrades
    .filter(
      (trade) => trade.availableAt >= input.windowStart && trade.availableAt <= input.windowEnd,
    )
    .sort((left, right) => left.availableAt - right.availableAt || left.id - right.id);
  let bookIndex = 0;
  let tradeIndex = 0;
  while (bookIndex < books.length || tradeIndex < trades.length) {
    const nextBook = books[bookIndex];
    const nextTrade = trades[tradeIndex];
    const nextTime = Math.min(
      nextBook?.availableAt ?? Number.POSITIVE_INFINITY,
      nextTrade?.availableAt ?? Number.POSITIVE_INFINITY,
    );
    if (!Number.isFinite(nextTime)) break;
    flushHedges(nextTime);
    expireCancels(nextTime);
    if (nextTrade !== undefined && nextTrade.availableAt <= nextTime) {
      handleTrade(nextTrade);
      tradeIndex += 1;
      continue;
    }
    if (nextBook !== undefined) {
      handleBook(nextBook);
      bookIndex += 1;
    }
  }
  flushHedges(input.windowEnd);
  expireCancels(input.windowEnd);
  for (const side of ['buy', 'sell'] as const) {
    const order = active[side];
    if (order !== null) {
      finalizeOrder(order, order.fills.length > 0 ? 'partial' : 'expired', input.windowEnd);
      active[side] = null;
    }
  }
  for (const task of pendingHedges) {
    task.audit.hedge = emptyHedge({
      status: 'unknown',
      reason: 'hedge_execution_after_window_end',
      executionAt: task.executionAt,
      targetQuantity: task.quantity,
      fillQuantity: task.quantity,
    });
  }

  const liquidation: LifecycleLiquidationResult[] = [];
  let finalCash = ZERO;
  for (const value of cash.values()) finalCash = finalCash.plus(value);
  let liquidationComplete = true;
  const positions: LifecycleInventoryPosition[] = [];
  for (const [key, venueId] of [
    [makerKey, input.makerVenueId],
    [hedgeKey, input.hedgeVenueId],
  ] as const) {
    const quantity = base.get(key) ?? ZERO;
    const booksForMarket = booksByMarket.get(key) ?? [];
    const book = latestBookAtOrBefore(booksForMarket, input.windowEnd, markBookMaxAgeMs);
    const liquidationBook = latestBookAtOrBefore(
      booksForMarket,
      input.windowEnd,
      parameters.maxBookAgeMs,
    );
    const markPrice = quantity.gt(0) ? (book?.bids[0]?.price ?? null) : null;
    const inventoryValue = quantity.isZero()
      ? ZERO
      : markPrice === null
        ? null
        : quantity.mul(markPrice);
    positions.push({
      venueId,
      symbol: input.symbol,
      baseQuantity: quantity,
      cashUsd: cash.get(key) ?? ZERO,
      markPriceUsd: markPrice,
      inventoryValueUsd: inventoryValue,
    });
    const feeBps =
      venueId === input.makerVenueId ? input.makerFees.takerBps : input.hedgeFees.takerBps;
    const result = liquidateBaseAtBook({
      quantity,
      book: liquidationBook,
      feeBps,
      liquidity,
    });
    if (!result.complete) liquidationComplete = false;
    if (result.complete) finalCash = finalCash.plus(result.proceeds);
    liquidation.push({
      venueId,
      quantity,
      complete: result.complete,
      proceedsUsd: result.proceeds,
      feeUsd: result.fee,
      remaining: result.remaining,
      bookId: result.bookId,
      levelsUsed: result.levelsUsed.length,
    });
  }
  const buyHold = buildBuyHoldBenchmark({
    initialInventory: input.initialInventory,
    booksByMarket,
    endAt: input.windowEnd,
    maxBookAgeMs: parameters.maxBookAgeMs,
    takerFeeBpsByMarket: new Map([
      [makerKey, input.makerFees.takerBps],
      [hedgeKey, input.hedgeFees.takerBps],
    ]),
  });
  const finalCashUsd = liquidationComplete ? finalCash : null;
  const netPnlUsd = finalCashUsd === null ? null : finalCashUsd.minus(initialNav);
  const netVsBuyHoldUsd =
    netPnlUsd === null || buyHold.pnlUsd === null ? null : netPnlUsd.minus(buyHold.pnlUsd);

  const sampleTimes = [
    ...books.map((book) => book.availableAt),
    ...input.referenceBooks
      .filter(
        (book) => book.availableAt >= input.windowStart && book.availableAt <= input.windowEnd,
      )
      .map((book) => book.availableAt),
    ...fills.map((fill) => fill.tradeAt),
    ...fills.map((fill) => fill.hedge.executionAt),
  ];
  const equity = buildLifecycleEquityCurve({
    initialNavUsd: initialNav,
    windowStart: input.windowStart,
    windowEnd: input.windowEnd,
    sampleTimes,
    balanceHistory,
    booksByMarket,
    maxBookAgeMs: markBookMaxAgeMs,
    terminalCashUsd: finalCashUsd,
  });

  for (const side of ['buy', 'sell'] as const) {
    const sideFills = fills.filter((fill) => fill.side === side);
    stats[side].filledQuantity = sideFills.reduce((sum, fill) => sum.plus(fill.quantity), ZERO);
    stats[side].makerFeeUsd = sideFills.reduce((sum, fill) => sum.plus(fill.makerFeeUsd), ZERO);
    stats[side].hedgeFeeUsd = sideFills.reduce((sum, fill) => sum.plus(fill.hedge.feeUsd), ZERO);
    stats[side].effectiveFills = sideFills.filter(effectiveHedge).length;
  }

  return {
    windowStart: input.windowStart,
    windowEnd: input.windowEnd,
    windowDurationMs: input.windowEnd - input.windowStart,
    orders: orders.sort((left, right) => left.placedAt - right.placedAt),
    fills,
    stats,
    minimumCashUsdByMarket: Object.fromEntries(minimumCash),
    minimumBaseQuantityByMarket: Object.fromEntries(minimumBase),
    endingCashUsdByMarket: Object.fromEntries(cash),
    endingBaseQuantityByMarket: Object.fromEntries(base),
    positions,
    liquidation,
    liquidationComplete,
    initialNavUsd: initialNav,
    finalCashUsd,
    netPnlUsd,
    buyHold,
    netVsBuyHoldUsd,
    equity,
    unknownHedge: fills.some((fill) => fill.hedge.status === 'unknown'),
  };
}

export interface LifecycleGateInput {
  seedComplete: boolean;
  liquidationComplete: boolean;
  buyHoldComplete: boolean;
  equityComplete: boolean;
  minimumCashUsdByMarket: Readonly<Record<string, Decimal>>;
  minimumBaseQuantityByMarket: Readonly<Record<string, Decimal>>;
  effectiveBuyFills: number;
  effectiveSellFills: number;
  unknownHedge: boolean;
  netPnlUsd: Decimal | null;
  buyHoldPnlUsd: Decimal | null;
  maxDrawdownPct: Decimal | null;
  windowDurationMs: number;
  minWindowMs: number;
  minTotalEffectiveFills: number;
  minEffectiveFillsPerSide: number;
  maxDrawdownLimitPct: Decimal;
  trainSelectionValid?: boolean;
}

export interface LifecycleGateResult {
  strictPass: boolean;
  reasons: string[];
  effectiveFills: number;
}

export function assessLifecycleGates(input: LifecycleGateInput): LifecycleGateResult {
  const reasons: string[] = [];
  if (!input.seedComplete) reasons.push('seed_incomplete');
  if (!input.liquidationComplete) reasons.push('liquidation_incomplete');
  if (!input.buyHoldComplete) reasons.push('buy_hold_incomplete');
  if (!input.equityComplete) reasons.push('equity_curve_unknown');
  if (input.windowDurationMs < input.minWindowMs) reasons.push('window_too_short');
  for (const [key, value] of Object.entries(input.minimumCashUsdByMarket)) {
    if (value.lt(0)) reasons.push(`negative_cash:${key}`);
  }
  for (const [key, value] of Object.entries(input.minimumBaseQuantityByMarket)) {
    if (value.lt(0)) reasons.push(`negative_base:${key}`);
  }
  const effectiveFills = input.effectiveBuyFills + input.effectiveSellFills;
  if (effectiveFills < input.minTotalEffectiveFills) {
    reasons.push(
      `insufficient_public_fill_evidence:total=${effectiveFills}<${input.minTotalEffectiveFills}`,
    );
  }
  if (
    input.effectiveBuyFills < input.minEffectiveFillsPerSide ||
    input.effectiveSellFills < input.minEffectiveFillsPerSide
  ) {
    reasons.push(
      `insufficient_effective_two_leg_sides:buy=${input.effectiveBuyFills},sell=${input.effectiveSellFills},min=${input.minEffectiveFillsPerSide}`,
    );
  }
  if (input.unknownHedge) reasons.push('unknown_hedge');
  if (input.netPnlUsd === null) reasons.push('net_pnl_unknown');
  else if (!input.netPnlUsd.gt(0)) reasons.push('net_pnl_not_positive');
  if (input.buyHoldPnlUsd === null) reasons.push('buy_hold_pnl_unknown');
  else if (input.netPnlUsd === null || !input.netPnlUsd.gt(input.buyHoldPnlUsd)) {
    reasons.push('net_not_above_buy_hold');
  }
  if (input.maxDrawdownPct === null) reasons.push('max_drawdown_unknown');
  else if (input.maxDrawdownPct.gt(input.maxDrawdownLimitPct)) {
    reasons.push(
      `max_drawdown_exceeded:${input.maxDrawdownPct.toFixed()}%>${input.maxDrawdownLimitPct.toFixed()}%`,
    );
  }
  if (input.trainSelectionValid === false) reasons.push('train_selection_invalid');
  return { strictPass: reasons.length === 0, reasons, effectiveFills };
}

export const LIFECYCLE_STRICT_DEFAULTS = {
  minTotalEffectiveFills: 20,
  minEffectiveFillsPerSide: 5,
  maxDrawdownLimitPct: new Decimal('20'),
  minWindowMs: 10 * 60_000,
} as const;

export interface TrainCandidateMetrics {
  minSignalBps: Decimal;
  strictPass: boolean;
  failureReasons: readonly string[];
  netPnlUsd: Decimal | null;
  buyHoldPnlUsd: Decimal | null;
  effectiveFills: number;
  effectiveBuyFills: number;
  effectiveSellFills: number;
}

export interface ParameterSelectionResult {
  selectedIndex: number;
  selected: TrainCandidateMetrics;
  rule: string;
  trainSelectionValid: boolean;
}

function compareNullableDecimal(left: Decimal | null, right: Decimal | null): number {
  if (left === null && right === null) return 0;
  if (left === null) return -1;
  if (right === null) return 1;
  return left.cmp(right);
}

/**
 * Selects parameters using training-window metrics only. Candidates that pass
 * the full train gate are preferred; otherwise two-sided evidence and
 * net-vs-buy-hold are ranked, and the result is explicitly invalid for strict
 * promotion. The caller must freeze the chosen value before touching test data.
 */
export function selectTrainCandidate(
  candidates: readonly TrainCandidateMetrics[],
): ParameterSelectionResult {
  if (candidates.length === 0) throw new Error('at least one training candidate is required');
  const ranked = candidates
    .map((candidate, index) => ({ candidate, index }))
    .sort((left, right) => {
      if (left.candidate.strictPass !== right.candidate.strictPass) {
        return left.candidate.strictPass ? -1 : 1;
      }
      const leftTwoSided =
        left.candidate.effectiveBuyFills > 0 && left.candidate.effectiveSellFills > 0;
      const rightTwoSided =
        right.candidate.effectiveBuyFills > 0 && right.candidate.effectiveSellFills > 0;
      if (leftTwoSided !== rightTwoSided) return leftTwoSided ? -1 : 1;
      const leftNetVs =
        left.candidate.netPnlUsd === null || left.candidate.buyHoldPnlUsd === null
          ? null
          : left.candidate.netPnlUsd.minus(left.candidate.buyHoldPnlUsd);
      const rightNetVs =
        right.candidate.netPnlUsd === null || right.candidate.buyHoldPnlUsd === null
          ? null
          : right.candidate.netPnlUsd.minus(right.candidate.buyHoldPnlUsd);
      const byNet = compareNullableDecimal(rightNetVs, leftNetVs);
      if (byNet !== 0) return byNet;
      if (left.candidate.effectiveFills !== right.candidate.effectiveFills) {
        return right.candidate.effectiveFills - left.candidate.effectiveFills;
      }
      return left.candidate.minSignalBps.cmp(right.candidate.minSignalBps);
    });
  const winner = ranked[0]!;
  return {
    selectedIndex: winner.index,
    selected: winner.candidate,
    rule: 'strict_pass_then_two_sided_evidence_then_net_vs_buy_hold_then_effective_fills_then_lower_min_signal',
    trainSelectionValid: winner.candidate.strictPass,
  };
}
