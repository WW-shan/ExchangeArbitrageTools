import { Decimal } from '@arb/core';
import {
  buildQueueEventStream,
  latestBookAtOrBefore,
  sizeMakerOrder,
  simulateQueueOrder,
  type MakerQueueBook,
  type MakerQueueTrade,
  type MakerSide,
  type MarketConstraints,
  type QueueOrderPlan,
  type VenueFees,
} from './lib/maker-queue.js';

const ZERO = new Decimal(0);
const TEN_THOUSAND = new Decimal(10_000);
const ONE = new Decimal(1);
const DUST = new Decimal('1e-30');

function clampDust(value: Decimal): Decimal {
  return value.abs().lt(DUST) ? ZERO : value;
}

export type StrictMode = 'maker_taker' | 'maker_maker';
export type FeeRegime = 'ACCOUNT_ASSUMPTION' | 'PUBLIC_CCXT';
export type RunSegment = 'train' | 'test' | 'continuous';

export interface StrictWindow {
  start: number;
  end: number;
}

export interface StrictConfig {
  orderIntervalMs: number;
  orderTtlMs: number;
  notionalUsd: Decimal;
  minEdgeBps: Decimal;
  hedgeLatencyMs: number;
}

export interface StrictOrderPlan extends QueueOrderPlan {
  pairId: string | null;
  signalBps: Decimal;
  direction: string;
}

export interface StrictPairPlan {
  pairId: string;
  sellOrder: StrictOrderPlan;
  buyOrder: StrictOrderPlan;
  signalBps: Decimal;
  direction: string;
}

export interface BookQualityOptions {
  maxBookAgeMs: number;
  maxCrossVenueGapMs: number;
  maxBookSpreadBps: Decimal;
  maxMidDeviationBps: Decimal;
  maxLevelDeviationBps: Decimal;
}

export interface StrictOrderFill {
  orderId: string;
  pairId: string | null;
  venueId: string;
  side: MakerSide;
  price: Decimal;
  quantity: Decimal;
  at: number;
  tradeId: number;
}

export interface StrictHedgeExecution {
  orderId: string;
  venueId: string;
  side: MakerSide;
  at: number;
  targetQuantity: Decimal;
  executedQuantity: Decimal;
  averagePrice: Decimal | null;
  notionalUsd: Decimal;
  feeUsd: Decimal;
  status: 'filled' | 'partial' | 'unknown' | 'blocked';
  reason: string | null;
}

export interface StrictFillAudit {
  orderId: string;
  pairId: string | null;
  venueId: string;
  side: MakerSide;
  price: Decimal;
  simulatedQuantity: Decimal;
  appliedQuantity: Decimal;
  reduced: boolean;
  blockedReason: string | null;
  at: number;
  tradeId: number;
}

export interface StrictAccountSnapshot {
  venueId: string;
  cashUsd: Decimal;
  baseQuantity: Decimal;
  minimumCashUsd: Decimal;
  minimumBaseQuantity: Decimal;
}

export interface StrictRunSummary {
  segment: RunSegment;
  startAt: number;
  endAt: number;
  durationMs: number;
  orders: number;
  makerFilledOrders: number;
  twoLegFilledOrders: number;
  fullFills: number;
  partialFills: number;
  expiredOrders: number;
  unknownOrders: number;
  unknownReasons: Record<string, number>;
  directionCounts: Record<string, number>;
  makerFeeUsd: Decimal;
  hedgeFeeUsd: Decimal;
  totalFeeUsd: Decimal;
  initialCapitalUsd: Decimal;
  finalCashUsd: Decimal;
  strategyPnlUsd: Decimal;
  buyHoldFinalCashUsd: Decimal | null;
  buyHoldPnlUsd: Decimal | null;
  netVsBuyHoldUsd: Decimal | null;
  terminalLiquidationComplete: boolean;
  terminalLiquidationReason: string | null;
  negativeBalanceEvents: number;
  accounts: StrictAccountSnapshot[];
  fillCount: number;
  hedgeCount: number;
  reducedFillCount: number;
  blockedFillCount: number;
  curve: Array<{ at: number; equityUsd: Decimal; cumulativePnlUsd: Decimal }>;
}

export interface StrictScenarioResult {
  summary: StrictRunSummary;
  fills: StrictFillAudit[];
  hedges: StrictHedgeExecution[];
  orders: StrictOrderPlan[];
}

export interface StrictInventorySeed {
  accounts: Map<string, { cashUsd: Decimal; baseQuantity: Decimal; costBasisUsd: Decimal }>;
  initialCapitalUsd: Decimal;
  complete: boolean;
  reason: string | null;
}

function spreadBps(book: MakerQueueBook): Decimal | null {
  const bid = book.bids[0];
  const ask = book.asks[0];
  if (bid === undefined || ask === undefined) return null;
  if (bid.price.lte(0) || ask.price.lte(0) || ask.price.lte(bid.price)) return null;
  const mid = bid.price.plus(ask.price).div(2);
  if (mid.lte(0)) return null;
  return ask.price.minus(bid.price).div(mid).mul(TEN_THOUSAND);
}

function midPrice(book: MakerQueueBook): Decimal | null {
  const bid = book.bids[0];
  const ask = book.asks[0];
  if (bid === undefined || ask === undefined) return null;
  if (bid.price.lte(0) || ask.price.lte(0) || ask.price.lte(bid.price)) return null;
  return bid.price.plus(ask.price).div(2);
}

export function isSaneBook(book: MakerQueueBook, maxSpreadBps: Decimal): boolean {
  const spread = spreadBps(book);
  return spread !== null && spread.lte(maxSpreadBps);
}

function levelWithinBand(price: Decimal, mid: Decimal, maxDeviationBps: Decimal): boolean {
  if (mid.lte(0)) return false;
  return price.minus(mid).abs().div(mid).mul(TEN_THOUSAND).lte(maxDeviationBps);
}

function walkLevels(input: {
  levels: readonly { price: Decimal; amount: Decimal }[];
  targetQuantity: Decimal;
  mid: Decimal;
  maxLevelDeviationBps: Decimal;
}): { quantity: Decimal; notionalUsd: Decimal; averagePrice: Decimal | null } {
  let remaining = input.targetQuantity;
  let quantity = ZERO;
  let notional = ZERO;
  for (const level of input.levels) {
    if (remaining.lte(0)) break;
    if (!levelWithinBand(level.price, input.mid, input.maxLevelDeviationBps)) break;
    const take = Decimal.min(remaining, level.amount);
    if (take.lte(0)) continue;
    quantity = quantity.plus(take);
    notional = notional.plus(take.mul(level.price));
    remaining = remaining.minus(take);
  }
  return {
    quantity,
    notionalUsd: notional,
    averagePrice: quantity.gt(0) ? notional.div(quantity) : null,
  };
}

function walkLevelsForBuy(input: {
  levels: readonly { price: Decimal; amount: Decimal }[];
  targetQuantity: Decimal;
  budgetUsd: Decimal;
  mid: Decimal;
  maxLevelDeviationBps: Decimal;
  feeRate: Decimal;
}): { quantity: Decimal; notionalUsd: Decimal; averagePrice: Decimal | null } {
  let remainingQuantity = input.targetQuantity;
  let remainingBudget = input.budgetUsd;
  let quantity = ZERO;
  let notional = ZERO;
  for (const level of input.levels) {
    if (remainingQuantity.lte(0) || remainingBudget.lte(0)) break;
    if (!levelWithinBand(level.price, input.mid, input.maxLevelDeviationBps)) break;
    const unitCost = level.price.mul(ONE.plus(input.feeRate));
    if (unitCost.lte(0)) continue;
    const maxByBudget = remainingBudget.div(unitCost);
    const take = Decimal.min(remainingQuantity, level.amount, maxByBudget);
    if (take.lte(0)) continue;
    quantity = quantity.plus(take);
    notional = notional.plus(take.mul(level.price));
    remainingQuantity = remainingQuantity.minus(take);
    remainingBudget = remainingBudget.minus(take.mul(unitCost));
  }
  return {
    quantity,
    notionalUsd: notional,
    averagePrice: quantity.gt(0) ? notional.div(quantity) : null,
  };
}

function findLatestBook(
  books: readonly MakerQueueBook[],
  at: number,
  maxAgeMs: number,
): MakerQueueBook | null {
  return latestBookAtOrBefore(books, at, maxAgeMs);
}
function evaluateMakerSignal(input: {
  side: MakerSide;
  makerPrice: Decimal;
  referenceBook: MakerQueueBook;
  makerFees: VenueFees;
  referenceFees: VenueFees;
}): Decimal | null {
  const reference =
    input.side === 'buy' ? input.referenceBook.bids[0] : input.referenceBook.asks[0];
  if (reference === undefined) return null;
  const gross =
    input.side === 'buy'
      ? reference.price.minus(input.makerPrice).div(input.makerPrice).mul(TEN_THOUSAND)
      : input.makerPrice.minus(reference.price).div(input.makerPrice).mul(TEN_THOUSAND);
  return gross.minus(input.makerFees.makerBps).minus(input.referenceFees.takerBps);
}

export interface MakerTakerPlanInput {
  makerVenueId: string;
  referenceVenueId: string;
  symbol: string;
  booksByVenue: ReadonlyMap<string, readonly MakerQueueBook[]>;
  window: StrictWindow;
  config: StrictConfig;
  makerConstraints: MarketConstraints;
  referenceConstraints: MarketConstraints;
  makerFees: VenueFees;
  referenceFees: VenueFees;
  quality: BookQualityOptions;
  split: RunSegment;
}

export function planMakerTakerOrders(input: MakerTakerPlanInput): StrictOrderPlan[] {
  const makerBooks = input.booksByVenue.get(input.makerVenueId) ?? [];
  const referenceBooks = input.booksByVenue.get(input.referenceVenueId) ?? [];
  const orders: StrictOrderPlan[] = [];
  let lastOrder: StrictOrderPlan | null = null;
  let sequence = 0;
  for (
    let sampleAt = input.window.start;
    sampleAt <= input.window.end;
    sampleAt += input.config.orderIntervalMs
  ) {
    const makerBook = findLatestBook(makerBooks, sampleAt, input.quality.maxBookAgeMs);
    const referenceBook = findLatestBook(referenceBooks, sampleAt, input.quality.maxBookAgeMs);
    if (makerBook === null || referenceBook === null) continue;
    if (
      Math.abs(makerBook.availableAt - referenceBook.availableAt) > input.quality.maxCrossVenueGapMs
    ) {
      continue;
    }
    if (!isSaneBook(makerBook, input.quality.maxBookSpreadBps)) continue;
    if (!isSaneBook(referenceBook, input.quality.maxBookSpreadBps)) continue;
    const makerMid = midPrice(makerBook);
    if (makerMid === null) continue;
    const candidates: Array<{
      side: MakerSide;
      price: Decimal;
      quantity: Decimal;
      signalBps: Decimal;
      queueAhead: Decimal;
    }> = [];
    for (const side of ['buy', 'sell'] as const) {
      const sizing = sizeMakerOrder({
        side,
        book: makerBook,
        notionalUsd: input.config.notionalUsd,
        constraints: input.makerConstraints,
      });
      if (sizing === null) continue;
      const top = side === 'buy' ? makerBook.bids[0] : makerBook.asks[0];
      if (top === undefined) continue;
      if (!levelWithinBand(sizing.price, makerMid, input.quality.maxLevelDeviationBps)) continue;
      const signal = evaluateMakerSignal({
        side,
        makerPrice: sizing.price,
        referenceBook,
        makerFees: input.makerFees,
        referenceFees: input.referenceFees,
      });
      if (signal === null || signal.lt(input.config.minEdgeBps)) continue;
      candidates.push({
        side,
        price: sizing.price,
        quantity: sizing.quantity,
        signalBps: signal,
        queueAhead: top.amount,
      });
    }
    if (candidates.length === 0) continue;
    candidates.sort((left, right) => right.signalBps.comparedTo(left.signalBps));
    const best = candidates[0]!;
    sequence += 1;
    const order: StrictOrderPlan = {
      orderId: `strict-a:${input.split}:${input.makerVenueId}:${input.symbol}:${best.side}:${sampleAt}:${sequence}`,
      pairId: null,
      venueId: input.makerVenueId,
      symbol: input.symbol,
      side: best.side,
      price: best.price,
      quantity: best.quantity,
      placedAt: sampleAt,
      expiresAt: Math.min(sampleAt + input.config.orderTtlMs, input.window.end),
      queueAheadAtPlacement: best.queueAhead,
      visibleAtPlacement: best.queueAhead,
      signalBps: best.signalBps,
      direction: best.side === 'buy' ? 'buy_maker_sell_hedge' : 'sell_maker_buy_hedge',
    };
    if (lastOrder !== null) {
      lastOrder.expiresAt = Math.min(
        lastOrder.expiresAt,
        Math.max(lastOrder.placedAt + 1, sampleAt - 1),
      );
    }
    orders.push(order);
    lastOrder = order;
  }
  return orders;
}

export interface MakerMakerPlanInput {
  venueA: string;
  venueB: string;
  symbol: string;
  booksByVenue: ReadonlyMap<string, readonly MakerQueueBook[]>;
  window: StrictWindow;
  config: StrictConfig;
  constraintsA: MarketConstraints;
  constraintsB: MarketConstraints;
  makerFeesA: VenueFees;
  makerFeesB: VenueFees;
  quality: BookQualityOptions;
  split: RunSegment;
}

export function planMakerMakerPairs(input: MakerMakerPlanInput): StrictPairPlan[] {
  const booksA = input.booksByVenue.get(input.venueA) ?? [];
  const booksB = input.booksByVenue.get(input.venueB) ?? [];
  const pairs: StrictPairPlan[] = [];
  let lastPair: StrictPairPlan | null = null;
  let sequence = 0;
  for (
    let sampleAt = input.window.start;
    sampleAt <= input.window.end;
    sampleAt += input.config.orderIntervalMs
  ) {
    const bookA = findLatestBook(booksA, sampleAt, input.quality.maxBookAgeMs);
    const bookB = findLatestBook(booksB, sampleAt, input.quality.maxBookAgeMs);
    if (bookA === null || bookB === null) continue;
    if (Math.abs(bookA.availableAt - bookB.availableAt) > input.quality.maxCrossVenueGapMs) {
      continue;
    }
    if (!isSaneBook(bookA, input.quality.maxBookSpreadBps)) continue;
    if (!isSaneBook(bookB, input.quality.maxBookSpreadBps)) continue;
    const bidA = bookA.bids[0];
    const askA = bookA.asks[0];
    const bidB = bookB.bids[0];
    const askB = bookB.asks[0];
    if (bidA === undefined || askA === undefined || bidB === undefined || askB === undefined) {
      continue;
    }
    const midA = midPrice(bookA);
    const midB = midPrice(bookB);
    if (midA === null || midB === null) continue;
    const mid = midA.plus(midB).div(2);
    if (mid.lte(0)) continue;
    const midDeviation = midA.minus(midB).abs().div(mid).mul(TEN_THOUSAND);
    if (midDeviation.gt(input.quality.maxMidDeviationBps)) continue;
    const candidates: Array<{
      sellVenue: string;
      buyVenue: string;
      sellBook: MakerQueueBook;
      buyBook: MakerQueueBook;
      sellPrice: Decimal;
      buyPrice: Decimal;
      signalBps: Decimal;
      direction: string;
    }> = [];
    for (const orientation of [
      {
        sellVenue: input.venueA,
        buyVenue: input.venueB,
        sellBook: bookA,
        buyBook: bookB,
        sellPrice: askA.price,
        buyPrice: bidB.price,
        direction: `sell_${input.venueA}_buy_${input.venueB}`,
      },
      {
        sellVenue: input.venueB,
        buyVenue: input.venueA,
        sellBook: bookB,
        buyBook: bookA,
        sellPrice: askB.price,
        buyPrice: bidA.price,
        direction: `sell_${input.venueB}_buy_${input.venueA}`,
      },
    ] as const) {
      const gross = orientation.sellPrice.minus(orientation.buyPrice).div(mid).mul(TEN_THOUSAND);
      if (gross.gt(input.quality.maxMidDeviationBps.mul(10))) continue;
      const sellFees = orientation.sellVenue === input.venueA ? input.makerFeesA : input.makerFeesB;
      const buyFees = orientation.buyVenue === input.venueA ? input.makerFeesA : input.makerFeesB;
      const net = gross.minus(sellFees.makerBps).minus(buyFees.makerBps);
      if (net.lt(input.config.minEdgeBps)) continue;
      candidates.push({ ...orientation, signalBps: net });
    }
    if (candidates.length === 0) continue;
    candidates.sort((left, right) => right.signalBps.comparedTo(left.signalBps));
    const best = candidates[0]!;
    const sellConstraints =
      best.sellVenue === input.venueA ? input.constraintsA : input.constraintsB;
    const buyConstraints = best.buyVenue === input.venueA ? input.constraintsA : input.constraintsB;
    const sellSize = sizeMakerOrder({
      side: 'sell',
      book: best.sellBook,
      notionalUsd: input.config.notionalUsd,
      constraints: sellConstraints,
    });
    const buySize = sizeMakerOrder({
      side: 'buy',
      book: best.buyBook,
      notionalUsd: input.config.notionalUsd,
      constraints: buyConstraints,
    });
    if (sellSize === null || buySize === null) continue;
    sequence += 1;
    const pairId = `strict-a-pair:${input.split}:${input.symbol}:${sampleAt}:${sequence}`;
    const sellTop = best.sellBook.asks[0]!;
    const buyTop = best.buyBook.bids[0]!;
    const pair: StrictPairPlan = {
      pairId,
      signalBps: best.signalBps,
      direction: best.direction,
      sellOrder: {
        orderId: `${pairId}:sell`,
        pairId,
        venueId: best.sellVenue,
        symbol: input.symbol,
        side: 'sell',
        price: sellSize.price,
        quantity: sellSize.quantity,
        placedAt: sampleAt,
        expiresAt: Math.min(sampleAt + input.config.orderTtlMs, input.window.end),
        queueAheadAtPlacement: sellTop.amount,
        visibleAtPlacement: sellTop.amount,
        signalBps: best.signalBps,
        direction: best.direction,
      },
      buyOrder: {
        orderId: `${pairId}:buy`,
        pairId,
        venueId: best.buyVenue,
        symbol: input.symbol,
        side: 'buy',
        price: buySize.price,
        quantity: buySize.quantity,
        placedAt: sampleAt,
        expiresAt: Math.min(sampleAt + input.config.orderTtlMs, input.window.end),
        queueAheadAtPlacement: buyTop.amount,
        visibleAtPlacement: buyTop.amount,
        signalBps: best.signalBps,
        direction: best.direction,
      },
    };
    if (lastPair !== null) {
      const cancelAt = Math.max(sampleAt - 1, lastPair.sellOrder.placedAt + 1);
      lastPair.sellOrder.expiresAt = Math.min(lastPair.sellOrder.expiresAt, cancelAt);
      lastPair.buyOrder.expiresAt = Math.min(lastPair.buyOrder.expiresAt, cancelAt);
    }
    pairs.push(pair);
    lastPair = pair;
  }
  return pairs;
}
export interface SeedInput {
  booksByVenue: ReadonlyMap<string, readonly MakerQueueBook[]>;
  venues: readonly string[];
  at: number;
  perVenueNavUsd: Decimal;
  baseFraction: Decimal;
  takerFees: ReadonlyMap<string, VenueFees>;
  quality: BookQualityOptions;
}

export function seedStrictInventory(input: SeedInput): StrictInventorySeed {
  const accounts = new Map<
    string,
    { cashUsd: Decimal; baseQuantity: Decimal; costBasisUsd: Decimal }
  >();
  const baseBudget = input.perVenueNavUsd.mul(input.baseFraction);
  const cashBudget = input.perVenueNavUsd.minus(baseBudget);
  const initialCapitalUsd = input.perVenueNavUsd.mul(input.venues.length);
  for (const venueId of input.venues) {
    const books = input.booksByVenue.get(venueId) ?? [];
    const book = findLatestBook(books, input.at, input.quality.maxBookAgeMs);
    if (book === null) {
      return {
        accounts,
        initialCapitalUsd,
        complete: false,
        reason: `seed_book_missing:${venueId}`,
      };
    }
    if (!isSaneBook(book, input.quality.maxBookSpreadBps)) {
      return {
        accounts,
        initialCapitalUsd,
        complete: false,
        reason: `seed_book_insane:${venueId}`,
      };
    }
    const mid = midPrice(book);
    if (mid === null) {
      return {
        accounts,
        initialCapitalUsd,
        complete: false,
        reason: `seed_mid_missing:${venueId}`,
      };
    }
    const fee = input.takerFees.get(venueId);
    if (fee === undefined) {
      return {
        accounts,
        initialCapitalUsd,
        complete: false,
        reason: `seed_fee_missing:${venueId}`,
      };
    }
    const feeRate = fee.takerBps.div(TEN_THOUSAND);
    let remainingQuote = baseBudget;
    let baseQuantity = ZERO;
    let costBasis = ZERO;
    for (const level of book.asks) {
      if (remainingQuote.lte(0)) break;
      if (!levelWithinBand(level.price, mid, input.quality.maxLevelDeviationBps)) break;
      const affordable = remainingQuote.div(level.price.mul(ONE.plus(feeRate)));
      const take = Decimal.min(level.amount, affordable);
      if (take.lte(0)) continue;
      baseQuantity = baseQuantity.plus(take);
      costBasis = costBasis.plus(take.mul(level.price));
      remainingQuote = remainingQuote.minus(take.mul(level.price).mul(ONE.plus(feeRate)));
    }
    if (baseQuantity.lte(0)) {
      return {
        accounts,
        initialCapitalUsd,
        complete: false,
        reason: `seed_depth_missing:${venueId}`,
      };
    }
    const totalFee = costBasis.mul(feeRate);
    const cashUsd = cashBudget.minus(totalFee);
    if (cashUsd.lt(0)) {
      return {
        accounts,
        initialCapitalUsd,
        complete: false,
        reason: `seed_fee_exceeds_cash:${venueId}`,
      };
    }
    accounts.set(venueId, {
      cashUsd,
      baseQuantity,
      costBasisUsd: costBasis.plus(totalFee),
    });
  }
  return { accounts, initialCapitalUsd, complete: true, reason: null };
}

interface MutableAccount {
  cashUsd: Decimal;
  baseQuantity: Decimal;
  minimumCashUsd: Decimal;
  minimumBaseQuantity: Decimal;
}

function applyMakerFill(input: {
  account: MutableAccount;
  side: MakerSide;
  price: Decimal;
  quantity: Decimal;
  feeBps: Decimal;
}): {
  appliedQuantity: Decimal;
  feeUsd: Decimal;
  cashDeltaUsd: Decimal;
  blockedReason: string | null;
} {
  const feeRate = input.feeBps.div(TEN_THOUSAND);
  if (input.side === 'buy') {
    const maxByCash = input.account.cashUsd.div(input.price.mul(ONE.plus(feeRate)));
    const applied = Decimal.min(input.quantity, Decimal.max(ZERO, maxByCash));
    if (applied.lte(0)) {
      return {
        appliedQuantity: ZERO,
        feeUsd: ZERO,
        cashDeltaUsd: ZERO,
        blockedReason: 'maker_buy_no_cash',
      };
    }
    const gross = applied.mul(input.price);
    const fee = gross.mul(feeRate);
    input.account.cashUsd = clampDust(input.account.cashUsd.minus(gross).minus(fee));
    input.account.baseQuantity = clampDust(input.account.baseQuantity.plus(applied));
    input.account.minimumCashUsd = Decimal.min(input.account.minimumCashUsd, input.account.cashUsd);
    return {
      appliedQuantity: applied,
      feeUsd: fee,
      cashDeltaUsd: gross.plus(fee).neg(),
      blockedReason: null,
    };
  }
  const applied = Decimal.min(input.quantity, input.account.baseQuantity);
  if (applied.lte(0)) {
    return {
      appliedQuantity: ZERO,
      feeUsd: ZERO,
      cashDeltaUsd: ZERO,
      blockedReason: 'maker_sell_no_base',
    };
  }
  const gross = applied.mul(input.price);
  const fee = gross.mul(feeRate);
  input.account.cashUsd = clampDust(input.account.cashUsd.plus(gross).minus(fee));
  input.account.baseQuantity = clampDust(input.account.baseQuantity.minus(applied));
  input.account.minimumBaseQuantity = Decimal.min(
    input.account.minimumBaseQuantity,
    input.account.baseQuantity,
  );
  return {
    appliedQuantity: applied,
    feeUsd: fee,
    cashDeltaUsd: gross.minus(fee),
    blockedReason: null,
  };
}
interface PendingHedge {
  kind: 'hedge';
  at: number;
  orderId: string;
  fillAt: number;
  targetQuantity: Decimal;
  makerSide: MakerSide;
  referenceVenueId: string;
}

interface PendingFill {
  kind: 'fill';
  at: number;
  order: StrictOrderPlan;
  fill: { at: number; tradeId: number; quantity: Decimal; price: Decimal };
}

type PendingEvent = PendingHedge | PendingFill;

function sortPending(events: PendingEvent[]): void {
  events.sort((left, right) => {
    if (left.at !== right.at) return left.at - right.at;
    if (left.kind !== right.kind) return left.kind === 'fill' ? -1 : 1;
    return 0;
  });
}

export interface SimulateStrictInput {
  mode: StrictMode;
  orders: readonly StrictOrderPlan[];
  pairs?: readonly StrictPairPlan[];
  booksByVenue: ReadonlyMap<string, readonly MakerQueueBook[]>;
  tradesByVenue: ReadonlyMap<string, readonly MakerQueueTrade[]>;
  fees: ReadonlyMap<string, VenueFees>;
  seed: StrictInventorySeed;
  window: StrictWindow;
  quality: BookQualityOptions;
  hedgeLatencyMs: number;
  segment: RunSegment;
}

export function simulateStrictScenario(input: SimulateStrictInput): StrictScenarioResult {
  if (!input.seed.complete) {
    const summary = emptySummary(input.segment, input.window, input.seed.initialCapitalUsd);
    summary.terminalLiquidationComplete = false;
    summary.terminalLiquidationReason = input.seed.reason;
    summary.unknownOrders = 1;
    summary.unknownReasons[input.seed.reason ?? 'seed_unknown'] = 1;
    return { summary, fills: [], hedges: [], orders: [...input.orders] };
  }
  const accounts = new Map<string, MutableAccount>();
  for (const [venueId, account] of input.seed.accounts) {
    accounts.set(venueId, {
      cashUsd: account.cashUsd,
      baseQuantity: account.baseQuantity,
      minimumCashUsd: account.cashUsd,
      minimumBaseQuantity: account.baseQuantity,
    });
  }
  const eventsByVenue = new Map<string, ReturnType<typeof buildQueueEventStream>>();
  for (const venueId of input.booksByVenue.keys()) {
    const books = input.booksByVenue.get(venueId) ?? [];
    const trades = input.tradesByVenue.get(venueId) ?? [];
    eventsByVenue.set(venueId, buildQueueEventStream(books, trades));
  }
  const fillAudits: StrictFillAudit[] = [];
  const hedgeAudits: StrictHedgeExecution[] = [];
  const unknownReasons: Record<string, number> = {};
  let unknownOrders = 0;
  let makerFilledOrders = 0;
  let fullFills = 0;
  let partialFills = 0;
  let expiredOrders = 0;
  let directionCount = 0;
  const directionCounts: Record<string, number> = {};
  const orderFillQty = new Map<string, Decimal>();
  const orderHedgeQty = new Map<string, Decimal>();
  const orderStatus = new Map<string, string>();
  const pending: PendingEvent[] = [];
  for (const order of input.orders) {
    const events = eventsByVenue.get(order.venueId);
    if (events === undefined) continue;
    const simulation = simulateQueueOrder(order, events, 'risk_averse', {
      maxEventGapMs: 10_000,
    });
    orderStatus.set(order.orderId, simulation.status);
    if (simulation.status === 'unknown') {
      unknownOrders += 1;
      const reason = simulation.reason ?? 'queue_unknown';
      unknownReasons[reason] = (unknownReasons[reason] ?? 0) + 1;
    }
    if (simulation.fills.length > 0) makerFilledOrders += 1;
    for (const fill of simulation.fills) {
      pending.push({ kind: 'fill', at: fill.at, order, fill });
    }
  }
  sortPending(pending);
  let makerFeeTotal = ZERO;
  let hedgeFeeTotal = ZERO;
  let negativeBalanceEvents = 0;
  let reducedFillCount = 0;
  let blockedFillCount = 0;
  let fillCount = 0;
  let hedgeCount = 0;
  const summaryCurve: StrictRunSummary['curve'] = [];
  const recordCurve = (at: number): void => {
    let equity = ZERO;
    for (const [venueId, account] of accounts) {
      const books = input.booksByVenue.get(venueId) ?? [];
      const book = findLatestBook(books, at, input.quality.maxBookAgeMs);
      const mid = book === null ? null : midPrice(book);
      equity = equity.plus(account.cashUsd);
      if (mid !== null) equity = equity.plus(account.baseQuantity.mul(mid));
    }
    summaryCurve.push({
      at,
      equityUsd: equity,
      cumulativePnlUsd: equity.minus(input.seed.initialCapitalUsd),
    });
  };

  while (pending.length > 0) {
    sortPending(pending);
    const event = pending.shift()!;
    if (event.kind === 'fill') {
      const order = event.order;
      const account = accounts.get(order.venueId);
      const fee = input.fees.get(order.venueId);
      if (account === undefined || fee === undefined) continue;
      const applied = applyMakerFill({
        account,
        side: order.side,
        price: order.price,
        quantity: event.fill.quantity,
        feeBps: fee.makerBps,
      });
      fillCount += 1;
      makerFeeTotal = makerFeeTotal.plus(applied.feeUsd);
      if (applied.appliedQuantity.lt(event.fill.quantity)) reducedFillCount += 1;
      if (applied.appliedQuantity.lte(0)) blockedFillCount += 1;
      fillAudits.push({
        orderId: order.orderId,
        pairId: order.pairId,
        venueId: order.venueId,
        side: order.side,
        price: order.price,
        simulatedQuantity: event.fill.quantity,
        appliedQuantity: applied.appliedQuantity,
        reduced: applied.appliedQuantity.lt(event.fill.quantity),
        blockedReason: applied.blockedReason,
        at: event.fill.at,
        tradeId: event.fill.tradeId,
      });
      orderFillQty.set(
        order.orderId,
        (orderFillQty.get(order.orderId) ?? ZERO).plus(applied.appliedQuantity),
      );
      if (applied.appliedQuantity.gt(0) && input.mode === 'maker_taker') {
        const referenceVenueId = [...accounts.keys()].find((venueId) => venueId !== order.venueId);
        if (referenceVenueId === undefined) {
          unknownOrders += 1;
          unknownReasons['hedge_venue_missing'] = (unknownReasons['hedge_venue_missing'] ?? 0) + 1;
        } else {
          pending.push({
            kind: 'hedge',
            at: event.fill.at + input.hedgeLatencyMs,
            orderId: order.orderId,
            fillAt: event.fill.at,
            targetQuantity: applied.appliedQuantity,
            makerSide: order.side,
            referenceVenueId,
          });
        }
      }
      recordCurve(event.at);
      continue;
    }
    const account = accounts.get(event.referenceVenueId);
    const fee = input.fees.get(event.referenceVenueId);
    if (account === undefined || fee === undefined) {
      unknownOrders += 1;
      unknownReasons['hedge_account_missing'] = (unknownReasons['hedge_account_missing'] ?? 0) + 1;
      continue;
    }
    const books = input.booksByVenue.get(event.referenceVenueId) ?? [];
    const book = findLatestBook(books, event.at, input.quality.maxBookAgeMs);
    const mid = book === null ? null : midPrice(book);
    if (book === null || mid === null || !isSaneBook(book, input.quality.maxBookSpreadBps)) {
      unknownOrders += 1;
      unknownReasons['hedge_book_missing_or_insane'] =
        (unknownReasons['hedge_book_missing_or_insane'] ?? 0) + 1;
      hedgeAudits.push({
        orderId: event.orderId,
        venueId: event.referenceVenueId,
        side: event.makerSide === 'buy' ? 'sell' : 'buy',
        at: event.at,
        targetQuantity: event.targetQuantity,
        executedQuantity: ZERO,
        averagePrice: null,
        notionalUsd: ZERO,
        feeUsd: ZERO,
        status: 'unknown',
        reason: 'hedge_book_missing_or_insane',
      });
      continue;
    }
    const hedgeSide: MakerSide = event.makerSide === 'buy' ? 'sell' : 'buy';
    const levels = hedgeSide === 'sell' ? book.bids : book.asks;
    let appliedQty = ZERO;
    let appliedNotional = ZERO;
    if (hedgeSide === 'sell') {
      const walk = walkLevels({
        levels,
        targetQuantity: event.targetQuantity,
        mid,
        maxLevelDeviationBps: input.quality.maxLevelDeviationBps,
      });
      appliedQty = Decimal.min(walk.quantity, account.baseQuantity);
      appliedNotional = appliedQty.mul(walk.averagePrice ?? mid);
    } else {
      const walk = walkLevelsForBuy({
        levels,
        targetQuantity: event.targetQuantity,
        budgetUsd: account.cashUsd,
        mid,
        maxLevelDeviationBps: input.quality.maxLevelDeviationBps,
        feeRate: fee.takerBps.div(TEN_THOUSAND),
      });
      appliedQty = walk.quantity;
      appliedNotional = walk.notionalUsd;
    }
    if (appliedQty.lte(0)) {
      hedgeAudits.push({
        orderId: event.orderId,
        venueId: event.referenceVenueId,
        side: hedgeSide,
        at: event.at,
        targetQuantity: event.targetQuantity,
        executedQuantity: ZERO,
        averagePrice: null,
        notionalUsd: ZERO,
        feeUsd: ZERO,
        status: 'blocked',
        reason: hedgeSide === 'sell' ? 'hedge_sell_no_base' : 'hedge_buy_no_cash',
      });
      continue;
    }
    const feeUsd = appliedNotional.mul(fee.takerBps.div(TEN_THOUSAND));
    if (hedgeSide === 'sell') {
      account.baseQuantity = clampDust(account.baseQuantity.minus(appliedQty));
      account.cashUsd = clampDust(account.cashUsd.plus(appliedNotional).minus(feeUsd));
      account.minimumBaseQuantity = Decimal.min(account.minimumBaseQuantity, account.baseQuantity);
    } else {
      account.cashUsd = clampDust(account.cashUsd.minus(appliedNotional).minus(feeUsd));
      account.baseQuantity = clampDust(account.baseQuantity.plus(appliedQty));
      account.minimumCashUsd = Decimal.min(account.minimumCashUsd, account.cashUsd);
    }
    hedgeCount += 1;
    hedgeFeeTotal = hedgeFeeTotal.plus(feeUsd);
    orderHedgeQty.set(event.orderId, (orderHedgeQty.get(event.orderId) ?? ZERO).plus(appliedQty));
    hedgeAudits.push({
      orderId: event.orderId,
      venueId: event.referenceVenueId,
      side: hedgeSide,
      at: event.at,
      targetQuantity: event.targetQuantity,
      executedQuantity: appliedQty,
      averagePrice: appliedQty.gt(0) ? appliedNotional.div(appliedQty) : null,
      notionalUsd: appliedNotional,
      feeUsd,
      status: appliedQty.gte(event.targetQuantity) ? 'filled' : 'partial',
      reason: appliedQty.gte(event.targetQuantity) ? null : 'hedge_depth_or_balance_limited',
    });
    recordCurve(event.at);
  }
  for (const order of input.orders) {
    const status = orderStatus.get(order.orderId) ?? 'expired';
    const filled = orderFillQty.get(order.orderId) ?? ZERO;
    if (status === 'unknown') {
      // Already counted in unknownOrders.
    } else if (status === 'expired' && filled.lte(0)) {
      expiredOrders += 1;
    } else if (filled.gte(order.quantity) && filled.gt(0)) {
      fullFills += 1;
    } else if (filled.gt(0)) {
      partialFills += 1;
    }
  }
  if (input.mode === 'maker_taker') {
    for (const order of input.orders) {
      const filled = orderFillQty.get(order.orderId) ?? ZERO;
      const hedged = orderHedgeQty.get(order.orderId) ?? ZERO;
      if (filled.gt(0) && hedged.gt(0)) {
        directionCount += 1;
        directionCounts[order.direction] = (directionCounts[order.direction] ?? 0) + 1;
      }
    }
  } else {
    const pairFill = new Map<string, { sell: Decimal; buy: Decimal; direction: string }>();
    for (const pair of input.pairs ?? []) {
      pairFill.set(pair.pairId, { sell: ZERO, buy: ZERO, direction: pair.direction });
    }
    for (const order of input.orders) {
      if (order.pairId === null) continue;
      const entry = pairFill.get(order.pairId);
      if (entry === undefined) continue;
      const filled = orderFillQty.get(order.orderId) ?? ZERO;
      if (order.side === 'sell') entry.sell = entry.sell.plus(filled);
      else entry.buy = entry.buy.plus(filled);
    }
    for (const entry of pairFill.values()) {
      if (entry.sell.gt(0) && entry.buy.gt(0)) {
        directionCount += 1;
        directionCounts[entry.direction] = (directionCounts[entry.direction] ?? 0) + 1;
      }
    }
  }
  for (const account of accounts.values()) {
    if (account.cashUsd.lt(0) || account.baseQuantity.lt(0)) negativeBalanceEvents += 1;
  }
  const liquidation = liquidateAccounts({
    accounts,
    booksByVenue: input.booksByVenue,
    fees: input.fees,
    at: input.window.end,
    quality: input.quality,
  });
  const strategyFinalCash = liquidation.finalCashUsd;
  const strategyPnl = strategyFinalCash.minus(input.seed.initialCapitalUsd);
  const buyHold = computeBuyHold({
    seed: input.seed,
    booksByVenue: input.booksByVenue,
    fees: input.fees,
    at: input.window.end,
    quality: input.quality,
  });
  const summary: StrictRunSummary = {
    segment: input.segment,
    startAt: input.window.start,
    endAt: input.window.end,
    durationMs: input.window.end - input.window.start,
    orders: input.orders.length,
    makerFilledOrders,
    twoLegFilledOrders: directionCount,
    fullFills,
    partialFills,
    expiredOrders,
    unknownOrders,
    unknownReasons,
    directionCounts,
    makerFeeUsd: makerFeeTotal,
    hedgeFeeUsd: hedgeFeeTotal,
    totalFeeUsd: makerFeeTotal.plus(hedgeFeeTotal),
    initialCapitalUsd: input.seed.initialCapitalUsd,
    finalCashUsd: strategyFinalCash,
    strategyPnlUsd: strategyPnl,
    buyHoldFinalCashUsd: buyHold.finalCashUsd,
    buyHoldPnlUsd: buyHold.pnlUsd,
    netVsBuyHoldUsd: buyHold.pnlUsd === null ? null : strategyPnl.minus(buyHold.pnlUsd),
    terminalLiquidationComplete: liquidation.complete,
    terminalLiquidationReason: liquidation.reason,
    negativeBalanceEvents,
    accounts: [...accounts.entries()].map(([venueId, account]) => ({
      venueId,
      cashUsd: account.cashUsd,
      baseQuantity: account.baseQuantity,
      minimumCashUsd: account.minimumCashUsd,
      minimumBaseQuantity: account.minimumBaseQuantity,
    })),
    fillCount,
    hedgeCount,
    reducedFillCount,
    blockedFillCount,
    curve: summaryCurve,
  };
  return { summary, fills: fillAudits, hedges: hedgeAudits, orders: [...input.orders] };
}

function emptySummary(
  segment: RunSegment,
  window: StrictWindow,
  initialCapitalUsd: Decimal,
): StrictRunSummary {
  return {
    segment,
    startAt: window.start,
    endAt: window.end,
    durationMs: window.end - window.start,
    orders: 0,
    makerFilledOrders: 0,
    twoLegFilledOrders: 0,
    fullFills: 0,
    partialFills: 0,
    expiredOrders: 0,
    unknownOrders: 0,
    unknownReasons: {},
    directionCounts: {},
    makerFeeUsd: ZERO,
    hedgeFeeUsd: ZERO,
    totalFeeUsd: ZERO,
    initialCapitalUsd,
    finalCashUsd: ZERO,
    strategyPnlUsd: ZERO,
    buyHoldFinalCashUsd: null,
    buyHoldPnlUsd: null,
    netVsBuyHoldUsd: null,
    terminalLiquidationComplete: false,
    terminalLiquidationReason: null,
    negativeBalanceEvents: 0,
    accounts: [],
    fillCount: 0,
    hedgeCount: 0,
    reducedFillCount: 0,
    blockedFillCount: 0,
    curve: [],
  };
}

function liquidateAccounts(input: {
  accounts: ReadonlyMap<string, MutableAccount>;
  booksByVenue: ReadonlyMap<string, readonly MakerQueueBook[]>;
  fees: ReadonlyMap<string, VenueFees>;
  at: number;
  quality: BookQualityOptions;
}): { finalCashUsd: Decimal; complete: boolean; reason: string | null } {
  let finalCash = ZERO;
  let complete = true;
  let reason: string | null = null;
  for (const [venueId, account] of input.accounts) {
    const book = findLatestBook(
      input.booksByVenue.get(venueId) ?? [],
      input.at,
      input.quality.maxBookAgeMs,
    );
    const fee = input.fees.get(venueId);
    if (book === null || fee === undefined) {
      complete = false;
      reason = reason ?? `liquidation_book_or_fee_missing:${venueId}`;
      finalCash = finalCash.plus(account.cashUsd);
      continue;
    }
    const mid = midPrice(book);
    if (mid === null || !isSaneBook(book, input.quality.maxBookSpreadBps)) {
      complete = false;
      reason = reason ?? `liquidation_book_insane:${venueId}`;
      finalCash = finalCash.plus(account.cashUsd);
      continue;
    }
    if (account.baseQuantity.lte(0)) {
      finalCash = finalCash.plus(account.cashUsd);
      continue;
    }
    const walk = walkLevels({
      levels: book.bids,
      targetQuantity: account.baseQuantity,
      mid,
      maxLevelDeviationBps: input.quality.maxLevelDeviationBps,
    });
    if (walk.quantity.lt(account.baseQuantity)) {
      complete = false;
      reason = reason ?? `liquidation_depth_insufficient:${venueId}`;
    }
    const feeUsd = walk.notionalUsd.mul(fee.takerBps.div(TEN_THOUSAND));
    finalCash = finalCash.plus(account.cashUsd).plus(walk.notionalUsd).minus(feeUsd);
  }
  return { finalCashUsd: finalCash, complete, reason };
}

function computeBuyHold(input: {
  seed: StrictInventorySeed;
  booksByVenue: ReadonlyMap<string, readonly MakerQueueBook[]>;
  fees: ReadonlyMap<string, VenueFees>;
  at: number;
  quality: BookQualityOptions;
}): { finalCashUsd: Decimal | null; pnlUsd: Decimal | null } {
  let finalCash = ZERO;
  let complete = true;
  for (const [venueId, account] of input.seed.accounts) {
    const book = findLatestBook(
      input.booksByVenue.get(venueId) ?? [],
      input.at,
      input.quality.maxBookAgeMs,
    );
    const fee = input.fees.get(venueId);
    if (book === null || fee === undefined) {
      complete = false;
      finalCash = finalCash.plus(account.cashUsd);
      continue;
    }
    const mid = midPrice(book);
    if (mid === null || !isSaneBook(book, input.quality.maxBookSpreadBps)) {
      complete = false;
      finalCash = finalCash.plus(account.cashUsd);
      continue;
    }
    const walk = walkLevels({
      levels: book.bids,
      targetQuantity: account.baseQuantity,
      mid,
      maxLevelDeviationBps: input.quality.maxLevelDeviationBps,
    });
    if (walk.quantity.lt(account.baseQuantity)) complete = false;
    const feeUsd = walk.notionalUsd.mul(fee.takerBps.div(TEN_THOUSAND));
    finalCash = finalCash.plus(account.cashUsd).plus(walk.notionalUsd).minus(feeUsd);
  }
  return {
    finalCashUsd: complete ? finalCash : null,
    pnlUsd: complete ? finalCash.minus(input.seed.initialCapitalUsd) : null,
  };
}

export interface StrictChecks {
  strictPass: boolean;
  checks: Record<string, boolean>;
  reasons: string[];
}

export function assessStrictResult(input: {
  train: StrictRunSummary;
  test: StrictRunSummary;
  continuous: StrictRunSummary;
  minTwoLegFillsPerSplit: number;
  minSplitDurationMs: number;
}): StrictChecks {
  const checks: Record<string, boolean> = {
    train_duration: input.train.durationMs >= input.minSplitDurationMs,
    test_duration: input.test.durationMs >= input.minSplitDurationMs,
    train_two_leg_fills: input.train.twoLegFilledOrders >= input.minTwoLegFillsPerSplit,
    test_two_leg_fills: input.test.twoLegFilledOrders >= input.minTwoLegFillsPerSplit,
    train_two_directions:
      Object.values(input.train.directionCounts).filter((count) => count > 0).length >= 2,
    test_two_directions:
      Object.values(input.test.directionCounts).filter((count) => count > 0).length >= 2,
    train_unknown_free: input.train.unknownOrders === 0,
    test_unknown_free: input.test.unknownOrders === 0,
    continuous_unknown_free: input.continuous.unknownOrders === 0,
    train_non_negative:
      input.train.negativeBalanceEvents === 0 &&
      input.train.accounts.every(
        (account) => account.minimumCashUsd.gte(0) && account.minimumBaseQuantity.gte(0),
      ),
    test_non_negative:
      input.test.negativeBalanceEvents === 0 &&
      input.test.accounts.every(
        (account) => account.minimumCashUsd.gte(0) && account.minimumBaseQuantity.gte(0),
      ),
    continuous_non_negative:
      input.continuous.negativeBalanceEvents === 0 &&
      input.continuous.accounts.every(
        (account) => account.minimumCashUsd.gte(0) && account.minimumBaseQuantity.gte(0),
      ),
    train_liquidation_complete: input.train.terminalLiquidationComplete,
    test_liquidation_complete: input.test.terminalLiquidationComplete,
    continuous_liquidation_complete: input.continuous.terminalLiquidationComplete,
    train_positive_pnl: input.train.strategyPnlUsd.gt(0),
    test_positive_pnl: input.test.strategyPnlUsd.gt(0),
    continuous_positive_pnl: input.continuous.strategyPnlUsd.gt(0),
    train_beats_buy_hold: input.train.netVsBuyHoldUsd !== null && input.train.netVsBuyHoldUsd.gt(0),
    test_beats_buy_hold: input.test.netVsBuyHoldUsd !== null && input.test.netVsBuyHoldUsd.gt(0),
    continuous_beats_buy_hold:
      input.continuous.netVsBuyHoldUsd !== null && input.continuous.netVsBuyHoldUsd.gt(0),
  };
  const reasons = Object.entries(checks)
    .filter(([, value]) => !value)
    .map(([key]) => key);
  return { strictPass: reasons.length === 0, checks, reasons };
}

export function jsonSafe(value: unknown): unknown {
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
