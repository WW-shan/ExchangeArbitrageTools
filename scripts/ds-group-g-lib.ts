import { Decimal } from '@arb/core';
import { walkBuyAsks, walkSellBids, type BookLevel } from './lib/tick-backtest.js';

export const VENUES = ['gateio', 'bitget', 'kucoin'] as const;
export type VenueId = (typeof VENUES)[number];
export const ZERO = new Decimal(0);
export const TEN_THOUSAND = new Decimal(10_000);

export interface Book {
  id: number;
  venueId: VenueId;
  receivedAt: number;
  bids: BookLevel[];
  asks: BookLevel[];
  fingerprint: string;
}

export interface VenueState {
  cash: Decimal;
  base: Decimal;
  initialBase: Decimal;
  mark: Decimal;
  minCash: Decimal;
  minBase: Decimal;
}

export interface PairFill {
  buyBase: Decimal;
  buyQuote: Decimal;
  sellQuote: Decimal;
  buyFee: Decimal;
  sellFee: Decimal;
  cashFlow: Decimal;
  netBps: Decimal;
  partialReasons: string[];
}

export interface PairFillFailure {
  reason: string;
  details?: Record<string, string>;
}

export interface CyclePlan {
  venues: readonly [VenueId, VenueId, VenueId];
  baseQuantity: Decimal;
  buyQuoteTotal: Decimal;
  sellQuoteTotal: Decimal;
  buyFeeTotal: Decimal;
  sellFeeTotal: Decimal;
  cashFlow: Decimal;
  netBps: Decimal;
  legs: Array<{
    buyVenueId: VenueId;
    sellVenueId: VenueId;
    buyQuote: Decimal;
    sellQuote: Decimal;
    buyFee: Decimal;
    sellFee: Decimal;
  }>;
}

export interface CycleExecution {
  plan: CyclePlan;
  closed: boolean;
  filledBaseQuantity: Decimal;
  partialReason: string | null;
  sellFills: Array<{ venueId: VenueId; base: Decimal; quote: Decimal; fee: Decimal }>;
  buyFills: Array<{ venueId: VenueId; base: Decimal; quote: Decimal; fee: Decimal }>;
}

export function decimalString(value: Decimal | null | undefined, digits = 12): string | null {
  if (value === null || value === undefined || !value.isFinite()) return null;
  const text = value.toFixed(digits);
  return /^-0(?:\.0+)?$/.test(text) ? text.slice(1) : text;
}

export function decimalNumber(value: Decimal | null | undefined, digits = 12): number | null {
  const text = decimalString(value, digits);
  return text === null ? null : Number(text);
}

export function parseBookLevels(raw: string, side: 'bids' | 'asks', depth = 20): BookLevel[] {
  const parsed = JSON.parse(raw) as unknown;
  if (!Array.isArray(parsed)) throw new Error(`${side} JSON is not an array`);
  const levels: BookLevel[] = [];
  for (const entry of parsed) {
    if (!Array.isArray(entry) || entry.length < 2) continue;
    const price = new Decimal(String(entry[0]));
    const amount = new Decimal(String(entry[1]));
    if (!price.isFinite() || price.lte(0) || !amount.isFinite() || amount.lte(0)) continue;
    levels.push({ price, amount });
  }
  levels.sort((left, right) =>
    side === 'bids' ? right.price.comparedTo(left.price) : left.price.comparedTo(right.price),
  );
  return levels.slice(0, depth);
}

export function latestBookAtOrBefore(books: readonly Book[], at: number): Book | undefined {
  let low = 0;
  let high = books.length - 1;
  let found = -1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if (books[middle]!.receivedAt <= at) {
      found = middle;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return found >= 0 ? books[found] : undefined;
}

export function midPrice(book: Book): Decimal | null {
  const bid = book.bids[0]?.price;
  const ask = book.asks[0]?.price;
  return bid && ask ? bid.plus(ask).div(2) : null;
}

export function walkBuyBaseWithinQuote(
  asks: readonly BookLevel[],
  requestedBase: Decimal,
  maxQuote: Decimal,
): { base: Decimal; quote: Decimal; filled: boolean } {
  if (requestedBase.lte(0) || maxQuote.lte(0)) {
    return { base: ZERO, quote: ZERO, filled: false };
  }
  let remainingBase = requestedBase;
  let remainingQuote = maxQuote;
  let base = ZERO;
  let quote = ZERO;
  for (const level of asks) {
    if (remainingBase.lte(0) || remainingQuote.lte(0)) break;
    let take = remainingBase.lt(level.amount) ? remainingBase : level.amount;
    let cost = take.mul(level.price);
    if (cost.gt(remainingQuote)) {
      take = remainingQuote.div(level.price);
      cost = take.mul(level.price);
    }
    if (take.lte(0)) break;
    base = base.plus(take);
    quote = quote.plus(cost);
    remainingBase = remainingBase.minus(take);
    remainingQuote = remainingQuote.minus(cost);
  }
  return { base, quote, filled: remainingBase.lte(0) };
}

export function fillPairAtBooks(input: {
  buyBook: Book;
  sellBook: Book;
  clipUsd: Decimal;
  buyCash: Decimal;
  sellBase: Decimal;
  buyFeeBps: Decimal;
  sellFeeBps: Decimal;
}): PairFill | PairFillFailure {
  if (input.clipUsd.lte(0)) return { reason: 'clip_non_positive' };
  if (input.buyCash.lt(0) || input.sellBase.lt(0)) return { reason: 'negative_balance' };
  const spendableQuote = input.buyCash.mul(TEN_THOUSAND).div(TEN_THOUSAND.plus(input.buyFeeBps));
  const budget = Decimal.min(input.clipUsd, spendableQuote);
  if (budget.lte(0)) return { reason: 'buy_venue_no_cash' };

  const buyAtBudget = walkBuyAsks(input.buyBook.asks, budget);
  if (buyAtBudget.baseAmount.lte(0)) return { reason: 'buy_venue_no_depth' };
  if (input.sellBase.lte(0)) return { reason: 'sell_venue_no_base' };
  const sellAtInventory = walkSellBids(input.sellBook.bids, input.sellBase);
  if (sellAtInventory.baseAmount.lte(0)) return { reason: 'sell_venue_no_depth' };

  const targetBase = Decimal.min(buyAtBudget.baseAmount, sellAtInventory.baseAmount);
  if (targetBase.lte(0)) return { reason: 'matched_zero' };
  const buy = walkBuyBaseWithinQuote(input.buyBook.asks, targetBase, budget);
  if (buy.base.lte(0)) return { reason: 'matched_zero' };
  const sell = walkSellBids(input.sellBook.bids, buy.base);
  if (sell.baseAmount.lt(buy.base) || sell.baseAmount.lte(0)) {
    return { reason: 'sell_depth_shortfall' };
  }

  const buyFee = buy.quote.mul(input.buyFeeBps).div(TEN_THOUSAND);
  const sellFee = sell.quoteReceived.mul(input.sellFeeBps).div(TEN_THOUSAND);
  const cashAfterBuy = input.buyCash.minus(buy.quote).minus(buyFee);
  const baseAfterSell = input.sellBase.minus(sell.baseAmount);
  if (cashAfterBuy.lt(0) || baseAfterSell.lt(0)) return { reason: 'negative_balance' };

  const cashFlow = sell.quoteReceived.minus(sellFee).minus(buy.quote).minus(buyFee);
  const partialReasons: string[] = [];
  if (spendableQuote.lt(input.clipUsd)) partialReasons.push('buy_cash_limit');
  if (sellAtInventory.baseAmount.lt(buyAtBudget.baseAmount)) {
    partialReasons.push('sell_inventory_limit');
  }
  if (!buyAtBudget.filled) partialReasons.push('buy_depth_limit');
  if (!sellAtInventory.filled) partialReasons.push('sell_depth_limit');

  return {
    buyBase: buy.base,
    buyQuote: buy.quote,
    sellQuote: sell.quoteReceived,
    buyFee,
    sellFee,
    cashFlow,
    netBps: cashFlow.div(buy.quote).mul(TEN_THOUSAND),
    partialReasons,
  };
}

export function cycleLegs(
  venues: readonly [VenueId, VenueId, VenueId],
): Array<{ buyVenueId: VenueId; sellVenueId: VenueId }> {
  return [
    { buyVenueId: venues[0], sellVenueId: venues[1] },
    { buyVenueId: venues[1], sellVenueId: venues[2] },
    { buyVenueId: venues[2], sellVenueId: venues[0] },
  ];
}

export function planCycle(input: {
  venues: readonly [VenueId, VenueId, VenueId];
  books: Readonly<Record<VenueId, Book>>;
  states: Readonly<Record<VenueId, Pick<VenueState, 'cash' | 'base'>>>;
  feesBps: Readonly<Record<VenueId, Decimal>>;
  maxBuyQuote: Decimal;
}): { plan: CyclePlan | null; reason: string } {
  const capacities: Decimal[] = [];
  for (const venueId of input.venues) {
    const state = input.states[venueId];
    const fee = input.feesBps[venueId];
    if (!state || state.cash.lt(0) || state.base.lt(0))
      return { plan: null, reason: 'negative_balance' };
    const quoteBudget = Decimal.min(
      input.maxBuyQuote,
      state.cash.mul(TEN_THOUSAND).div(TEN_THOUSAND.plus(fee)),
    );
    if (quoteBudget.lte(0)) return { plan: null, reason: `buy_cash:${venueId}` };
    const buyCapacity = walkBuyAsks(input.books[venueId].asks, quoteBudget);
    if (buyCapacity.baseAmount.lte(0)) return { plan: null, reason: `buy_depth:${venueId}` };
    const sellCapacity = walkSellBids(input.books[venueId].bids, state.base);
    if (sellCapacity.baseAmount.lte(0)) return { plan: null, reason: `sell_base:${venueId}` };
    capacities.push(buyCapacity.baseAmount, sellCapacity.baseAmount);
  }
  const baseQuantity = capacities.reduce((minimum, value) => Decimal.min(minimum, value));
  if (!baseQuantity.isFinite() || baseQuantity.lte(0))
    return { plan: null, reason: 'matched_zero' };

  const legs: CyclePlan['legs'] = [];
  let buyQuoteTotal = ZERO;
  let sellQuoteTotal = ZERO;
  let buyFeeTotal = ZERO;
  let sellFeeTotal = ZERO;
  for (const leg of cycleLegs(input.venues)) {
    const buyFeeBps = input.feesBps[leg.buyVenueId];
    const sellFeeBps = input.feesBps[leg.sellVenueId];
    const buyState = input.states[leg.buyVenueId];
    const quoteBudget = Decimal.min(
      input.maxBuyQuote,
      buyState.cash.mul(TEN_THOUSAND).div(TEN_THOUSAND.plus(buyFeeBps)),
    );
    const buy = walkBuyBaseWithinQuote(input.books[leg.buyVenueId].asks, baseQuantity, quoteBudget);
    const sell = walkSellBids(input.books[leg.sellVenueId].bids, baseQuantity);
    if (buy.base.lt(baseQuantity) || sell.baseAmount.lt(baseQuantity)) {
      return { plan: null, reason: `leg_depth:${leg.buyVenueId}->${leg.sellVenueId}` };
    }
    const buyFee = buy.quote.mul(buyFeeBps).div(TEN_THOUSAND);
    const sellFee = sell.quoteReceived.mul(sellFeeBps).div(TEN_THOUSAND);
    buyQuoteTotal = buyQuoteTotal.plus(buy.quote);
    sellQuoteTotal = sellQuoteTotal.plus(sell.quoteReceived);
    buyFeeTotal = buyFeeTotal.plus(buyFee);
    sellFeeTotal = sellFeeTotal.plus(sellFee);
    legs.push({
      buyVenueId: leg.buyVenueId,
      sellVenueId: leg.sellVenueId,
      buyQuote: buy.quote,
      sellQuote: sell.quoteReceived,
      buyFee,
      sellFee,
    });
  }

  for (const venueId of input.venues) {
    const buyLeg = legs.find((leg) => leg.buyVenueId === venueId);
    const sellLeg = legs.find((leg) => leg.sellVenueId === venueId);
    if (!buyLeg || !sellLeg) return { plan: null, reason: `missing_cycle_leg:${venueId}` };
    const nextCash = input.states[venueId].cash
      .plus(sellLeg.sellQuote)
      .minus(sellLeg.sellFee)
      .minus(buyLeg.buyQuote)
      .minus(buyLeg.buyFee);
    if (nextCash.lt(0)) return { plan: null, reason: `negative_cycle_cash:${venueId}` };
  }

  const cashFlow = sellQuoteTotal.minus(buyQuoteTotal).minus(buyFeeTotal).minus(sellFeeTotal);
  return {
    plan: {
      venues: input.venues,
      baseQuantity,
      buyQuoteTotal,
      sellQuoteTotal,
      buyFeeTotal,
      sellFeeTotal,
      cashFlow,
      netBps: cashFlow.div(buyQuoteTotal).mul(TEN_THOUSAND),
      legs,
    },
    reason: 'ok',
  };
}

export function executeCyclePlan(input: {
  plan: CyclePlan;
  books: Readonly<Record<VenueId, Book>>;
  states: Record<VenueId, Pick<VenueState, 'cash' | 'base'>>;
  feesBps: Readonly<Record<VenueId, Decimal>>;
}): CycleExecution {
  const sellFills: CycleExecution['sellFills'] = [];
  const buyFills: CycleExecution['buyFills'] = [];
  let partialReason: string | null = null;
  let filledBaseQuantity = input.plan.baseQuantity;

  for (const leg of input.plan.legs) {
    const state = input.states[leg.sellVenueId];
    if (state.base.lt(input.plan.baseQuantity)) {
      partialReason = `sell_base_shortfall:${leg.sellVenueId}`;
      filledBaseQuantity = Decimal.min(filledBaseQuantity, state.base);
      break;
    }
    const sell = walkSellBids(input.books[leg.sellVenueId].bids, input.plan.baseQuantity);
    const sellFeeBps = input.feesBps[leg.sellVenueId];
    const fee = sell.quoteReceived.mul(sellFeeBps).div(TEN_THOUSAND);
    state.base = state.base.minus(sell.baseAmount);
    state.cash = state.cash.plus(sell.quoteReceived).minus(fee);
    sellFills.push({
      venueId: leg.sellVenueId,
      base: sell.baseAmount,
      quote: sell.quoteReceived,
      fee,
    });
    if (sell.baseAmount.lt(input.plan.baseQuantity) || !sell.filled) {
      partialReason = `sell_depth_shortfall:${leg.sellVenueId}`;
      filledBaseQuantity = Decimal.min(filledBaseQuantity, sell.baseAmount);
      break;
    }
  }

  if (partialReason === null) {
    for (const leg of input.plan.legs) {
      const state = input.states[leg.buyVenueId];
      const buyFeeBps = input.feesBps[leg.buyVenueId];
      const quoteBudget = Decimal.min(
        state.cash.mul(TEN_THOUSAND).div(TEN_THOUSAND.plus(buyFeeBps)),
        leg.buyQuote,
      );
      const buy = walkBuyBaseWithinQuote(
        input.books[leg.buyVenueId].asks,
        input.plan.baseQuantity,
        quoteBudget,
      );
      const fee = buy.quote.mul(buyFeeBps).div(TEN_THOUSAND);
      state.cash = state.cash.minus(buy.quote).minus(fee);
      state.base = state.base.plus(buy.base);
      buyFills.push({ venueId: leg.buyVenueId, base: buy.base, quote: buy.quote, fee });
      if (buy.base.lt(input.plan.baseQuantity) || !buy.filled || state.cash.lt(0)) {
        partialReason = `buy_fill_shortfall:${leg.buyVenueId}`;
        filledBaseQuantity = Decimal.min(filledBaseQuantity, buy.base);
        break;
      }
    }
  }

  const closed =
    partialReason === null &&
    sellFills.length === 3 &&
    buyFills.length === 3 &&
    sellFills.every((fill) => fill.base.gte(input.plan.baseQuantity)) &&
    buyFills.every((fill) => fill.base.gte(input.plan.baseQuantity));
  return { plan: input.plan, closed, filledBaseQuantity, partialReason, sellFills, buyFills };
}

export interface DirectionEvent {
  at: number;
  direction: string;
}

export function clusterDirectionEvents(
  events: readonly DirectionEvent[],
  gapMs: number,
): { samples: number; byDirection: Record<string, number>; bidirectionalClusters: number } {
  const sorted = [...events].sort((left, right) => left.at - right.at);
  const byDirection: Record<string, number> = {};
  let previousDirection: string | null = null;
  let previousAt = 0;
  for (const event of sorted) {
    if (event.direction !== previousDirection || event.at - previousAt > gapMs) {
      byDirection[event.direction] = (byDirection[event.direction] ?? 0) + 1;
    }
    previousDirection = event.direction;
    previousAt = event.at;
  }

  let bidirectionalClusters = 0;
  let current: { lastAt: number; directions: Set<string> } | null = null;
  for (const event of sorted) {
    if (current === null || event.at - current.lastAt > gapMs) {
      if (current && current.directions.size >= 2) bidirectionalClusters += 1;
      current = { lastAt: event.at, directions: new Set([event.direction]) };
    } else {
      current.lastAt = event.at;
      current.directions.add(event.direction);
    }
  }
  if (current && current.directions.size >= 2) bidirectionalClusters += 1;
  return { samples: sorted.length, byDirection, bidirectionalClusters };
}

export function countDirectionTransitions(directions: readonly string[]): number {
  let transitions = 0;
  for (let index = 1; index < directions.length; index += 1) {
    if (directions[index] !== directions[index - 1]) transitions += 1;
  }
  return transitions;
}
