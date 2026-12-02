import { createHash } from 'node:crypto';
import { Decimal, TEN_THOUSAND } from '@arb/core';
import type { BookLevel, TickBook } from './tick-backtest.js';

export interface TakerBuyWalk {
  baseAmount: Decimal;
  quoteSpent: Decimal;
  levelsConsumed: number;
  filled: boolean;
}

export interface TakerActualExecutionInput {
  buyQuoteUsd: Decimal;
  buyFeeUsd: Decimal;
  sellQuoteUsd: Decimal;
  sellFeeUsd: Decimal;
}

export interface VenueTradeLike {
  availableAt: number;
  aggressorSide: 'buy' | 'sell';
  quantity?: Decimal;
}

export interface TakerBookTradeActivity {
  buyAggressorCount: number;
  sellAggressorCount: number;
}

export interface TakerExecutionTradeActivity {
  buyVenueBuyAggressorCount: number;
  sellVenueSellAggressorCount: number;
  buyVenueBuyAggressorBaseQty?: Decimal;
  sellVenueSellAggressorBaseQty?: Decimal;
  requiredBuyVenueBuyBaseQty?: Decimal;
  requiredSellVenueSellBaseQty?: Decimal;
}

type ExecutionBook = Pick<TickBook, 'venueId' | 'unifiedSymbol' | 'bids' | 'asks'>;

function requireNonNegative(value: Decimal, label: string): void {
  if (!value.isFinite() || value.lt(0)) {
    throw new Error(`${label} must be a non-negative finite Decimal`);
  }
}

function requirePositive(value: Decimal, label: string): void {
  if (!value.isFinite() || value.lte(0)) {
    throw new Error(`${label} must be a positive finite Decimal`);
  }
}

/**
 * Maximum gross quote that can be spent while paying a proportional taker fee
 * from the same cash balance.
 */
export function takerBuyQuoteBudget(cashUsd: Decimal, feeBps: Decimal): Decimal {
  requireNonNegative(cashUsd, 'cashUsd');
  requireNonNegative(feeBps, 'feeBps');
  return cashUsd
    .mul(TEN_THOUSAND)
    .div(TEN_THOUSAND.plus(feeBps))
    .toDecimalPlaces(30, Decimal.ROUND_DOWN);
}

export function takerFeeUsd(quoteUsd: Decimal, feeBps: Decimal): Decimal {
  requireNonNegative(quoteUsd, 'quoteUsd');
  requireNonNegative(feeBps, 'feeBps');
  return quoteUsd.mul(feeBps).div(TEN_THOUSAND);
}

export function takerExecutionNetBps(input: TakerActualExecutionInput): Decimal {
  requirePositive(input.buyQuoteUsd, 'buyQuoteUsd');
  requireNonNegative(input.buyFeeUsd, 'buyFeeUsd');
  requireNonNegative(input.sellQuoteUsd, 'sellQuoteUsd');
  requireNonNegative(input.sellFeeUsd, 'sellFeeUsd');
  const netQuote = input.sellQuoteUsd
    .minus(input.sellFeeUsd)
    .minus(input.buyQuoteUsd)
    .minus(input.buyFeeUsd);
  return netQuote.div(input.buyQuoteUsd).mul(TEN_THOUSAND);
}

export function takerNetPassesThreshold(netBps: Decimal, minNetBps: Decimal): boolean {
  if (!netBps.isFinite() || !minNetBps.isFinite()) {
    throw new Error('netBps and minNetBps must be finite');
  }
  return netBps.gt(minNetBps);
}

/**
 * Walks asks for a base quantity under a hard quote budget. When the budget
 * cuts through a level, quoteSpent is capped exactly at the remaining budget;
 * Decimal division must never make the simulated cash debit exceed it by a
 * rounding ulp.
 */
export function walkBuyBaseWithinTakerBudget(
  asks: readonly BookLevel[],
  requestedBase: Decimal,
  maxQuoteUsd: Decimal,
): TakerBuyWalk {
  requirePositive(requestedBase, 'requestedBase');
  requireNonNegative(maxQuoteUsd, 'maxQuoteUsd');
  let remainingBase = requestedBase;
  let remainingQuote = maxQuoteUsd;
  let baseAmount = new Decimal(0);
  let levelsConsumed = 0;
  for (const level of asks) {
    if (remainingBase.lte(0) || remainingQuote.lte(0)) break;
    let take = remainingBase.lt(level.amount) ? remainingBase : level.amount;
    let cost = take.mul(level.price);
    if (cost.gte(remainingQuote)) {
      cost = remainingQuote;
      take = cost.div(level.price);
      if (take.gt(remainingBase)) take = remainingBase;
    }
    if (take.lte(0)) break;
    baseAmount = baseAmount.plus(take);
    remainingBase = remainingBase.minus(take);
    remainingQuote = remainingQuote.minus(cost);
    levelsConsumed += 1;
  }
  const quoteSpent = maxQuoteUsd.minus(remainingQuote);
  return {
    baseAmount,
    quoteSpent: quoteSpent.lt(0) ? new Decimal(0) : quoteSpent,
    levelsConsumed,
    filled: remainingBase.lte(0),
  };
}

function canonicalLevels(levels: readonly BookLevel[]): string {
  return levels.map((level) => `${level.price.toFixed()}:${level.amount.toFixed()}`).join(',');
}

/**
 * Content identity for a displayed L2 snapshot. Timestamps and row ids are
 * deliberately excluded: a new row that repeats identical depth is not proof
 * of replenished liquidity.
 */
export function takerBookContentFingerprint(book: ExecutionBook): string {
  const payload = [
    book.venueId.trim().toLowerCase(),
    book.unifiedSymbol.trim().toUpperCase(),
    canonicalLevels(book.bids),
    canonicalLevels(book.asks),
  ].join('|');
  return createHash('sha256').update(payload).digest('hex');
}

function takerExecutionSideFingerprint(book: ExecutionBook, side: 'asks' | 'bids'): string {
  const levels = side === 'asks' ? book.asks : book.bids;
  const payload = [
    book.venueId.trim().toLowerCase(),
    book.unifiedSymbol.trim().toUpperCase(),
    side,
    canonicalLevels(levels),
  ].join('|');
  return createHash('sha256').update(payload).digest('hex');
}

/**
 * Pair identity uses only the liquidity that the pair would execute against:
 * the buy leg's asks and the sell leg's bids. A change on either book's
 * non-executable side does not prove that the consumed side replenished.
 */
export function takerExecutionOpportunityKey(input: {
  buyBook: ExecutionBook;
  sellBook: ExecutionBook;
}): string {
  const buyVenue = input.buyBook.venueId.trim().toLowerCase();
  const sellVenue = input.sellBook.venueId.trim().toLowerCase();
  return [
    `${buyVenue}:${input.buyBook.unifiedSymbol.trim().toUpperCase()}:buy_asks`,
    takerExecutionSideFingerprint(input.buyBook, 'asks'),
    `${sellVenue}:${input.sellBook.unifiedSymbol.trim().toUpperCase()}:sell_bids`,
    takerExecutionSideFingerprint(input.sellBook, 'bids'),
  ].join('>');
}

export function takerTradeActivityAtOrBefore(
  trades: readonly VenueTradeLike[],
  at: number,
): TakerBookTradeActivity {
  if (!Number.isFinite(at)) throw new Error('activity cutoff must be finite');
  let buyAggressorCount = 0;
  let sellAggressorCount = 0;
  for (const trade of trades) {
    if (trade.availableAt > at) break;
    if (trade.aggressorSide === 'buy') buyAggressorCount += 1;
    else if (trade.aggressorSide === 'sell') sellAggressorCount += 1;
  }
  return { buyAggressorCount, sellAggressorCount };
}

export function takerTradeVolumeAtOrBefore(
  trades: readonly VenueTradeLike[],
  at: number,
): { buyAggressorBaseQty: Decimal; sellAggressorBaseQty: Decimal } {
  if (!Number.isFinite(at)) throw new Error('volume cutoff must be finite');
  let buyAggressorBaseQty = new Decimal(0);
  let sellAggressorBaseQty = new Decimal(0);
  for (const trade of trades) {
    if (trade.availableAt > at) break;
    if (trade.quantity === undefined) continue;
    if (!trade.quantity.isFinite() || trade.quantity.lt(0))
      throw new Error('trade quantity must be non-negative and finite');
    if (trade.aggressorSide === 'buy')
      buyAggressorBaseQty = buyAggressorBaseQty.plus(trade.quantity);
    else sellAggressorBaseQty = sellAggressorBaseQty.plus(trade.quantity);
  }
  return { buyAggressorBaseQty, sellAggressorBaseQty };
}

/**
 * Blocks reuse of an unchanged two-book content pair until new relevant public
 * trades on both execution sides cover the prior simulated consumption. A
 * changed book content already produces a different key.
 */
export function claimTakerExecutionOpportunity(
  seen: Map<string, TakerExecutionTradeActivity>,
  key: string,
  activity: TakerExecutionTradeActivity,
): boolean {
  if (!key) throw new Error('execution opportunity key must not be empty');
  const previous = seen.get(key);
  if (previous !== undefined) {
    const hasNewBuySideTrade =
      activity.buyVenueBuyAggressorCount > previous.buyVenueBuyAggressorCount;
    const hasNewSellSideTrade =
      activity.sellVenueSellAggressorCount > previous.sellVenueSellAggressorCount;
    if (!hasNewBuySideTrade || !hasNewSellSideTrade) return false;
    if (
      activity.buyVenueBuyAggressorBaseQty !== undefined &&
      activity.sellVenueSellAggressorBaseQty !== undefined &&
      previous.buyVenueBuyAggressorBaseQty !== undefined &&
      previous.sellVenueSellAggressorBaseQty !== undefined &&
      previous.requiredBuyVenueBuyBaseQty !== undefined &&
      previous.requiredSellVenueSellBaseQty !== undefined
    ) {
      const buyReplenished = activity.buyVenueBuyAggressorBaseQty
        .minus(previous.buyVenueBuyAggressorBaseQty)
        .gte(previous.requiredBuyVenueBuyBaseQty);
      const sellReplenished = activity.sellVenueSellAggressorBaseQty
        .minus(previous.sellVenueSellAggressorBaseQty)
        .gte(previous.requiredSellVenueSellBaseQty);
      if (!buyReplenished || !sellReplenished) return false;
    }
  }
  seen.set(key, activity);
  return true;
}
