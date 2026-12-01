import { Decimal, TEN_THOUSAND, ceilToStep, commonAmountStep, floorToStep } from '@arb/core';
import {
  latestBookAtOrBefore,
  selectExecutionBooksAt,
  strictJoinBooks,
  walkBuyAsks,
  walkSellBids,
  type BookLevel,
  type StrictJoin,
  type TickBook,
} from './tick-backtest.js';

export type PortfolioVenueId = 'gateio' | 'bitget';
export type PortfolioExecutionMode = 'parallel_fok';
export type PortfolioFailedLeg = 'buy' | 'sell';

export interface PortfolioVenueBalance {
  usdt: Decimal;
  base: Decimal;
  costBasisUsd: Decimal;
}

export interface PortfolioSingleLegFailure {
  failOnBatch: number;
  failedLeg: PortfolioFailedLeg;
}

export interface PortfolioMarketConstraints {
  priceStep: Decimal;
  amountStep: Decimal;
  minAmount?: Decimal;
  minNotional?: Decimal;
}

export interface PortfolioBacktestInput {
  executionMode: PortfolioExecutionMode;
  symbol: string;
  books: Readonly<Record<PortfolioVenueId, readonly TickBook[]>>;
  initialBalances: Readonly<Record<PortfolioVenueId, PortfolioVenueBalance>>;
  markets: Readonly<Record<PortfolioVenueId, PortfolioMarketConstraints>>;
  feeBps: Readonly<Record<PortfolioVenueId, Decimal>>;
  executionLatencyMs: number;
  maxGapMs: number;
  minNetBps: Decimal;
  notionalCapUsd: Decimal;
  singleLegFailure?: PortfolioSingleLegFailure;
  exitBooks?: Readonly<Partial<Record<PortfolioVenueId, TickBook>>>;
  maxEquityPoints?: number;
}

export type PortfolioBatchStatus = 'closed' | 'hedged' | 'hedged_partial' | 'unhedged';
export type PortfolioHedgeMode = 'sell_bought_base' | 'buy_back_sold_base' | null;

export interface PortfolioBatch {
  batchId: number;
  symbol: string;
  executionMode: PortfolioExecutionMode;
  status: PortfolioBatchStatus;
  buyVenueId: PortfolioVenueId;
  sellVenueId: PortfolioVenueId;
  signalAt: number;
  executedAt: number;
  closedAt: number | null;
  buyBookId: number;
  sellBookId: number;
  hedgeBookId: number | null;
  hedgeVenueId: PortfolioVenueId | null;
  hedgeMode: PortfolioHedgeMode;
  plannedBaseAmount: Decimal;
  buyQuoteSpent: Decimal;
  buyBaseAmount: Decimal;
  buyBaseFeeAmount: Decimal;
  buyBaseNetAmount: Decimal;
  soldBaseAmount: Decimal;
  sellGrossQuoteUsd: Decimal;
  sellFeeUsd: Decimal;
  sellNetQuoteUsd: Decimal;
  hedgeQuoteSpent: Decimal;
  hedgeBaseAmount: Decimal;
  hedgeBaseFeeAmount: Decimal;
  netPnlUsd: Decimal;
  netBps: Decimal;
  residualBaseAmount: Decimal;
  baseShortfallAmount: Decimal;
}

export interface PortfolioEquityPoint {
  kind: 'initial' | 'mark';
  at: number;
  venues: Record<PortfolioVenueId, PortfolioVenueBalance>;
  totalUsdt: Decimal;
  totalBase: Decimal;
  equityUsd: Decimal;
  realizedPnlUsd: Decimal;
  unrealizedPnlUsd: Decimal;
  drawdownUsd: Decimal;
}

export interface PortfolioEquityCurveSampling {
  totalPoints: number;
  sampledPoints: number;
  backgroundBuckets: number;
  batchPoints: number;
  omittedBackgroundPoints: number;
  maxEquityPoints: number;
  truncated: boolean;
}

export interface PortfolioBacktestResult {
  symbol: string;
  initialEquityUsd: Decimal;
  batches: PortfolioBatch[];
  rejectionReasons: Record<string, number>;
  finalVenues: Record<PortfolioVenueId, PortfolioVenueBalance>;
  finalLiquidationValueUsd: Decimal;
  finalLiquidatableBase: Record<PortfolioVenueId, Decimal>;
  finalUnliquidatableBase: Record<PortfolioVenueId, Decimal>;
  realizedPnlUsd: Decimal;
  unrealizedPnlUsd: Decimal;
  totalPnlUsd: Decimal;
  maxDrawdownUsd: Decimal;
  equityCurve: PortfolioEquityPoint[];
  equityCurveSampling: PortfolioEquityCurveSampling;
}

type MutableVenueState = PortfolioVenueBalance;
type Direction = { buyVenueId: PortfolioVenueId; sellVenueId: PortfolioVenueId };
type BookSide = 'buy' | 'sell';

type PlanFailure =
  | 'empty_book'
  | 'insufficient_buy_balance'
  | 'insufficient_sell_inventory'
  | 'insufficient_buy_depth'
  | 'insufficient_sell_depth'
  | 'below_min_amount'
  | 'below_min_notional'
  | 'notional_cap_exceeded'
  | 'below_min_net'
  | 'no_feasible_size';

interface BatchPlan {
  plannedBaseAmount: Decimal;
  buyBook: TickBook;
  sellBook: TickBook;
  buyQuoteSpent: Decimal;
  buyBaseAmount: Decimal;
  buyBaseFeeAmount: Decimal;
  buyBaseNetAmount: Decimal;
  buyBaseFeeValueUsd: Decimal;
  sellGrossQuoteUsd: Decimal;
  sellFeeUsd: Decimal;
  sellNetQuoteUsd: Decimal;
  netPnlUsd: Decimal;
  netBps: Decimal;
}

interface PendingExecution {
  at: number;
  signalAt: number;
  direction: Direction;
}

interface PendingHedge {
  batch: PortfolioBatch;
  book: TickBook;
  mode: Exclude<PortfolioHedgeMode, null>;
}

interface DecisionEvent {
  decisionTime: number;
  executionTime: number;
  join: StrictJoin;
}

interface LiquidationMark {
  venues: Record<PortfolioVenueId, PortfolioVenueBalance>;
  totalUsdt: Decimal;
  totalBase: Decimal;
  totalLiquidationValueUsd: Decimal;
  totalEquityUsd: Decimal;
  liquidatableBase: Record<PortfolioVenueId, Decimal>;
  unliquidatableBase: Record<PortfolioVenueId, Decimal>;
}

const ZERO = new Decimal(0);
const ONE = new Decimal(1);
const VENUES: readonly PortfolioVenueId[] = ['gateio', 'bitget'];
const DIRECTIONS: readonly Direction[] = [
  { buyVenueId: 'gateio', sellVenueId: 'bitget' },
  { buyVenueId: 'bitget', sellVenueId: 'gateio' },
];

function assertFiniteDecimal(value: Decimal, label: string): void {
  if (!value.isFinite()) throw new Error(`${label} must be finite`);
}

function assertNonNegativeDecimal(value: Decimal, label: string): void {
  assertFiniteDecimal(value, label);
  if (value.lt(0)) throw new Error(`${label} must be non-negative`);
}

function assertPositiveDecimal(value: Decimal, label: string): void {
  assertFiniteDecimal(value, label);
  if (value.lte(0)) throw new Error(`${label} must be positive`);
}

function minDecimal(...values: Decimal[]): Decimal {
  let result = values[0]!;
  for (const value of values.slice(1)) if (value.lt(result)) result = value;
  return result;
}

function maxDecimal(...values: Decimal[]): Decimal {
  let result = values[0]!;
  for (const value of values.slice(1)) if (value.gt(result)) result = value;
  return result;
}

function validateInput(input: PortfolioBacktestInput): void {
  if (input.executionMode !== 'parallel_fok') {
    throw new Error('only parallel_fok executionMode is supported');
  }
  if (input.symbol.trim() === '') throw new Error('symbol must not be empty');
  if (!Number.isInteger(input.executionLatencyMs) || input.executionLatencyMs < 0) {
    throw new Error('executionLatencyMs must be a non-negative integer');
  }
  if (!Number.isFinite(input.maxGapMs) || input.maxGapMs < 0) {
    throw new Error('maxGapMs must be a non-negative finite number');
  }
  assertFiniteDecimal(input.minNetBps, 'minNetBps');
  assertPositiveDecimal(input.notionalCapUsd, 'notionalCapUsd');
  if (input.singleLegFailure !== undefined) {
    if (
      !Number.isInteger(input.singleLegFailure.failOnBatch) ||
      input.singleLegFailure.failOnBatch <= 0
    ) {
      throw new Error('failOnBatch must be a positive integer');
    }
    if (input.singleLegFailure.failedLeg !== 'buy' && input.singleLegFailure.failedLeg !== 'sell') {
      throw new Error('failedLeg must be buy or sell');
    }
  }
  for (const venue of VENUES) {
    assertNonNegativeDecimal(input.feeBps[venue], `${venue} feeBps`);
    if (input.feeBps[venue].gte(TEN_THOUSAND)) {
      throw new Error(`${venue} feeBps must be below 10000`);
    }
    const balance = input.initialBalances[venue];
    assertNonNegativeDecimal(balance.usdt, `${venue} usdt`);
    assertNonNegativeDecimal(balance.base, `${venue} base`);
    assertNonNegativeDecimal(balance.costBasisUsd, `${venue} costBasisUsd`);
    const market = input.markets[venue];
    if (market === undefined) throw new Error(`${venue} market constraints are required`);
    assertPositiveDecimal(market.priceStep, `${venue} priceStep`);
    assertPositiveDecimal(market.amountStep, `${venue} amountStep`);
    if (market.minAmount !== undefined) {
      assertNonNegativeDecimal(market.minAmount, `${venue} minAmount`);
    }
    if (market.minNotional !== undefined) {
      assertNonNegativeDecimal(market.minNotional, `${venue} minNotional`);
    }
  }
}

function compareBooks(left: TickBook, right: TickBook): number {
  return left.fetchedAt - right.fetchedAt || left.id - right.id;
}

function normalizeVenueBooks(
  books: readonly TickBook[],
  venueId: PortfolioVenueId,
  symbol: string,
): TickBook[] {
  return books
    .map((book) => {
      if (book.venueId !== venueId) {
        throw new Error(`book ${book.id} has venue ${book.venueId}, expected ${venueId}`);
      }
      if (book.unifiedSymbol.trim().toUpperCase() !== symbol) {
        throw new Error(`book ${book.id} has symbol ${book.unifiedSymbol}, expected ${symbol}`);
      }
      if (!Number.isFinite(book.fetchedAt) || book.fetchedAt < 0) {
        throw new Error(`book ${book.id} fetchedAt must be a non-negative finite number`);
      }
      if (!Number.isInteger(book.id) || book.id < 0) {
        throw new Error('book id must be a non-negative integer');
      }
      const normalized = {
        ...book,
        asks: book.asks
          .map((level) => ({ price: new Decimal(level.price), amount: new Decimal(level.amount) }))
          .sort((left, right) => left.price.comparedTo(right.price)),
        bids: book.bids
          .map((level) => ({ price: new Decimal(level.price), amount: new Decimal(level.amount) }))
          .sort((left, right) => right.price.comparedTo(left.price)),
      };
      for (const level of [...normalized.asks, ...normalized.bids]) {
        assertPositiveDecimal(level.price, `book ${book.id} price`);
        assertPositiveDecimal(level.amount, `book ${book.id} amount`);
      }
      return normalized;
    })
    .sort(compareBooks);
}

function cloneBalances(
  balances: Readonly<Record<PortfolioVenueId, PortfolioVenueBalance>>,
): Record<PortfolioVenueId, MutableVenueState> {
  return {
    gateio: {
      usdt: new Decimal(balances.gateio.usdt),
      base: new Decimal(balances.gateio.base),
      costBasisUsd: new Decimal(balances.gateio.costBasisUsd),
    },
    bitget: {
      usdt: new Decimal(balances.bitget.usdt),
      base: new Decimal(balances.bitget.base),
      costBasisUsd: new Decimal(balances.bitget.costBasisUsd),
    },
  };
}

function usedBookKey(venueId: PortfolioVenueId, side: BookSide, bookId: number): string {
  return `${venueId}:${side}:${bookId}`;
}

function feeRate(feeBps: Decimal): Decimal {
  return feeBps.div(TEN_THOUSAND);
}

function topOfBookNetBps(
  buyBook: TickBook,
  sellBook: TickBook,
  buyFeeBps: Decimal,
  sellFeeBps: Decimal,
): Decimal | undefined {
  const bestAsk = buyBook.asks[0];
  const bestBid = sellBook.bids[0];
  if (!bestAsk || !bestBid) return undefined;
  return bestBid.price
    .div(bestAsk.price)
    .mul(ONE.minus(feeRate(sellFeeBps)))
    .minus(ONE.plus(feeRate(buyFeeBps)))
    .mul(TEN_THOUSAND);
}

function chooseSignal(
  event: DecisionEvent,
  feeBps: Readonly<Record<PortfolioVenueId, Decimal>>,
  minNetBps: Decimal,
): { ok: true; direction: Direction } | { ok: false; reason: 'empty_book' | 'below_min_net' } {
  let best: { direction: Direction; signalNetBps: Decimal } | undefined;
  for (const direction of DIRECTIONS) {
    const buyBook = direction.buyVenueId === 'gateio' ? event.join.left : event.join.right;
    const sellBook = direction.sellVenueId === 'gateio' ? event.join.left : event.join.right;
    const netBps = topOfBookNetBps(
      buyBook,
      sellBook,
      feeBps[direction.buyVenueId],
      feeBps[direction.sellVenueId],
    );
    if (netBps === undefined) continue;
    if (!best || netBps.gt(best.signalNetBps)) best = { direction, signalNetBps: netBps };
  }
  if (!best) return { ok: false, reason: 'empty_book' };
  if (best.signalNetBps.lt(minNetBps)) return { ok: false, reason: 'below_min_net' };
  return { ok: true, direction: best.direction };
}

function quoteRequiredForBase(
  asks: readonly BookLevel[],
  baseAmount: Decimal,
): Decimal | undefined {
  if (baseAmount.lte(0)) return undefined;
  let remainingBase = baseAmount;
  let quoteSpent = ZERO;
  for (const level of asks) {
    if (remainingBase.lte(0)) break;
    const take = remainingBase.lt(level.amount) ? remainingBase : level.amount;
    quoteSpent = quoteSpent.plus(take.mul(level.price));
    remainingBase = remainingBase.minus(take);
  }
  return remainingBase.lte(0) ? quoteSpent : undefined;
}

function maxBaseForQuote(asks: readonly BookLevel[], quoteCap: Decimal): Decimal {
  if (quoteCap.lte(0) || asks.length === 0) return ZERO;
  return walkBuyAsks(asks, quoteCap).baseAmount;
}

function baseForBuyMinimumNotional(
  asks: readonly BookLevel[],
  minNotional: Decimal,
): Decimal | undefined {
  if (minNotional.lte(0)) return ZERO;
  let remainingQuote = minNotional;
  let baseAmount = ZERO;
  for (const level of asks) {
    const levelQuote = level.price.mul(level.amount);
    if (levelQuote.gte(remainingQuote)) {
      return baseAmount.plus(remainingQuote.div(level.price));
    }
    baseAmount = baseAmount.plus(level.amount);
    remainingQuote = remainingQuote.minus(levelQuote);
  }
  return undefined;
}

function baseForSellMinimumNotional(
  bids: readonly BookLevel[],
  minNotional: Decimal,
): Decimal | undefined {
  if (minNotional.lte(0)) return ZERO;
  let remainingQuote = minNotional;
  let baseAmount = ZERO;
  for (const level of bids) {
    const levelQuote = level.price.mul(level.amount);
    if (levelQuote.gte(remainingQuote)) {
      return baseAmount.plus(remainingQuote.div(level.price));
    }
    baseAmount = baseAmount.plus(level.amount);
    remainingQuote = remainingQuote.minus(levelQuote);
  }
  return undefined;
}

function collectBaseCandidates(input: {
  buyBook: TickBook;
  sellBook: TickBook;
  buyVenue: MutableVenueState;
  sellVenue: MutableVenueState;
  notionalCapUsd: Decimal;
  buyMarket: PortfolioMarketConstraints;
  sellMarket: PortfolioMarketConstraints;
}): Decimal[] {
  const candidates = new Map<string, Decimal>();
  const commonStep = commonAmountStep(input.buyMarket.amountStep, input.sellMarket.amountStep);
  const addDown = (value: Decimal): void => {
    if (!value.isFinite() || value.lte(0)) return;
    const aligned = floorToStep(value, commonStep);
    if (aligned.gt(0)) candidates.set(aligned.toFixed(), aligned);
  };
  const addUp = (value: Decimal | undefined): void => {
    if (value === undefined || !value.isFinite() || value.lte(0)) return;
    const aligned = ceilToStep(value, commonStep);
    if (aligned.gt(0)) candidates.set(aligned.toFixed(), aligned);
  };

  addDown(input.sellVenue.base);
  addDown(maxBaseForQuote(input.buyBook.asks, input.buyVenue.usdt));
  addDown(maxBaseForQuote(input.buyBook.asks, input.notionalCapUsd));

  let cumulativeAskBase = ZERO;
  for (const level of input.buyBook.asks) {
    cumulativeAskBase = cumulativeAskBase.plus(level.amount);
    addDown(cumulativeAskBase);
  }

  let cumulativeBidBase = ZERO;
  for (const level of input.sellBook.bids) {
    cumulativeBidBase = cumulativeBidBase.plus(level.amount);
    addDown(cumulativeBidBase);
  }

  addUp(commonStep);
  addUp(maxDecimal(input.buyMarket.minAmount ?? ZERO, input.sellMarket.minAmount ?? ZERO));
  if (input.buyMarket.minNotional?.gt(0)) {
    addUp(baseForBuyMinimumNotional(input.buyBook.asks, input.buyMarket.minNotional));
  }
  if (input.sellMarket.minNotional?.gt(0)) {
    addUp(baseForSellMinimumNotional(input.sellBook.bids, input.sellMarket.minNotional));
  }
  return [...candidates.values()];
}

function buildPlan(input: {
  baseAmount: Decimal;
  buyBook: TickBook;
  sellBook: TickBook;
  buyVenue: MutableVenueState;
  sellVenue: MutableVenueState;
  buyFeeBps: Decimal;
  sellFeeBps: Decimal;
  notionalCapUsd: Decimal;
  buyMarket: PortfolioMarketConstraints;
  sellMarket: PortfolioMarketConstraints;
}): { ok: true; plan: BatchPlan } | { ok: false; reason: PlanFailure } {
  if (input.baseAmount.lte(0)) return { ok: false, reason: 'no_feasible_size' };
  if (input.buyBook.asks.length === 0 || input.sellBook.bids.length === 0) {
    return { ok: false, reason: 'empty_book' };
  }
  const commonStep = commonAmountStep(input.buyMarket.amountStep, input.sellMarket.amountStep);
  const baseAmount = floorToStep(input.baseAmount, commonStep);
  if (baseAmount.lte(0)) return { ok: false, reason: 'no_feasible_size' };
  const minAmount = maxDecimal(
    input.buyMarket.minAmount ?? ZERO,
    input.sellMarket.minAmount ?? ZERO,
  );
  if (baseAmount.lt(minAmount)) {
    return { ok: false, reason: 'below_min_amount' };
  }
  if (input.sellVenue.base.lt(baseAmount)) {
    return { ok: false, reason: 'insufficient_sell_inventory' };
  }
  const buyQuoteSpent = quoteRequiredForBase(input.buyBook.asks, baseAmount);
  if (buyQuoteSpent === undefined) return { ok: false, reason: 'insufficient_buy_depth' };
  if (buyQuoteSpent.gt(input.buyVenue.usdt)) {
    return { ok: false, reason: 'insufficient_buy_balance' };
  }
  if (buyQuoteSpent.gt(input.notionalCapUsd)) {
    return { ok: false, reason: 'notional_cap_exceeded' };
  }
  if (
    input.buyMarket.minNotional !== undefined &&
    input.buyMarket.minNotional.gt(0) &&
    buyQuoteSpent.lt(input.buyMarket.minNotional)
  ) {
    return { ok: false, reason: 'below_min_notional' };
  }
  const sell = walkSellBids(input.sellBook.bids, baseAmount);
  if (!sell.filled) return { ok: false, reason: 'insufficient_sell_depth' };
  if (
    input.sellMarket.minNotional !== undefined &&
    input.sellMarket.minNotional.gt(0) &&
    sell.quoteReceived.lt(input.sellMarket.minNotional)
  ) {
    return { ok: false, reason: 'below_min_notional' };
  }
  const buyBaseFeeAmount = baseAmount.mul(feeRate(input.buyFeeBps));
  const buyBaseNetAmount = baseAmount.minus(buyBaseFeeAmount);
  const buyBaseFeeValueUsd = buyQuoteSpent.mul(feeRate(input.buyFeeBps));
  const sellFeeUsd = sell.quoteReceived.mul(feeRate(input.sellFeeBps));
  const sellNetQuoteUsd = sell.quoteReceived.minus(sellFeeUsd);
  const netPnlUsd = sellNetQuoteUsd.minus(buyQuoteSpent).minus(buyBaseFeeValueUsd);
  const netBps = netPnlUsd.div(buyQuoteSpent).mul(TEN_THOUSAND);
  return {
    ok: true,
    plan: {
      plannedBaseAmount: baseAmount,
      buyBook: input.buyBook,
      sellBook: input.sellBook,
      buyQuoteSpent,
      buyBaseAmount: baseAmount,
      buyBaseFeeAmount,
      buyBaseNetAmount,
      buyBaseFeeValueUsd,
      sellGrossQuoteUsd: sell.quoteReceived,
      sellFeeUsd,
      sellNetQuoteUsd,
      netPnlUsd,
      netBps,
    },
  };
}

function findBestPlan(input: {
  buyBook: TickBook;
  sellBook: TickBook;
  buyVenue: MutableVenueState;
  sellVenue: MutableVenueState;
  buyFeeBps: Decimal;
  sellFeeBps: Decimal;
  minNetBps: Decimal;
  notionalCapUsd: Decimal;
  buyMarket: PortfolioMarketConstraints;
  sellMarket: PortfolioMarketConstraints;
}): { ok: true; plan: BatchPlan } | { ok: false; reason: PlanFailure } {
  if (input.buyBook.asks.length === 0 || input.sellBook.bids.length === 0) {
    return { ok: false, reason: 'empty_book' };
  }
  if (input.buyVenue.usdt.lte(0)) return { ok: false, reason: 'insufficient_buy_balance' };
  if (input.sellVenue.base.lte(0)) return { ok: false, reason: 'insufficient_sell_inventory' };

  let best: BatchPlan | undefined;
  let sawFeasibleBelowThreshold = false;
  let sawBelowMinAmount = false;
  let sawBelowMinNotional = false;
  let lastFailure: PlanFailure | undefined;
  for (const candidate of collectBaseCandidates(input)) {
    const result = buildPlan({ ...input, baseAmount: candidate });
    if (!result.ok) {
      if (result.reason === 'below_min_amount') sawBelowMinAmount = true;
      if (result.reason === 'below_min_notional') sawBelowMinNotional = true;
      lastFailure = result.reason;
      continue;
    }
    if (result.plan.netBps.lt(input.minNetBps)) {
      sawFeasibleBelowThreshold = true;
      continue;
    }
    if (!best || result.plan.netPnlUsd.gt(best.netPnlUsd)) best = result.plan;
  }
  if (best) return { ok: true, plan: best };
  if (sawFeasibleBelowThreshold) return { ok: false, reason: 'below_min_net' };
  if (sawBelowMinAmount) return { ok: false, reason: 'below_min_amount' };
  if (sawBelowMinNotional) return { ok: false, reason: 'below_min_notional' };
  if (lastFailure !== undefined && lastFailure !== 'notional_cap_exceeded') {
    return { ok: false, reason: lastFailure };
  }
  return { ok: false, reason: 'no_feasible_size' };
}

function applyBuy(
  state: MutableVenueState,
  grossBaseAmount: Decimal,
  quoteSpent: Decimal,
  feeBps: Decimal,
): { feeAmount: Decimal; netBaseAmount: Decimal } {
  if (quoteSpent.gt(state.usdt)) throw new Error('buy would create negative USDT');
  const feeAmount = grossBaseAmount.mul(feeRate(feeBps));
  const netBaseAmount = grossBaseAmount.minus(feeAmount);
  state.usdt = state.usdt.minus(quoteSpent);
  state.base = state.base.plus(netBaseAmount);
  state.costBasisUsd = state.costBasisUsd.plus(quoteSpent);
  return { feeAmount, netBaseAmount };
}

function applySell(
  state: MutableVenueState,
  soldBaseAmount: Decimal,
  grossQuoteUsd: Decimal,
  feeBps: Decimal,
): { netQuoteUsd: Decimal; costRemovedUsd: Decimal } {
  if (soldBaseAmount.gt(state.base)) throw new Error('sell would create negative base');
  const netQuoteUsd = grossQuoteUsd.mul(ONE.minus(feeRate(feeBps)));
  const costRemovedUsd = soldBaseAmount.eq(state.base)
    ? state.costBasisUsd
    : state.costBasisUsd.mul(soldBaseAmount).div(state.base);
  state.base = state.base.minus(soldBaseAmount);
  state.costBasisUsd = state.costBasisUsd.minus(costRemovedUsd);
  state.usdt = state.usdt.plus(netQuoteUsd);
  if (state.base.isZero()) state.costBasisUsd = ZERO;
  return { netQuoteUsd, costRemovedUsd };
}

function markVenue(
  state: MutableVenueState,
  book: TickBook | undefined,
  feeBps: Decimal,
): { liquidationValueUsd: Decimal; liquidatableBase: Decimal; unliquidatableBase: Decimal } {
  if (state.base.lte(0)) {
    return {
      liquidationValueUsd: ZERO,
      liquidatableBase: ZERO,
      unliquidatableBase: ZERO,
    };
  }
  if (!book || book.bids.length === 0) {
    return {
      liquidationValueUsd: ZERO,
      liquidatableBase: ZERO,
      unliquidatableBase: state.base,
    };
  }
  const sell = walkSellBids(book.bids, state.base);
  const netQuote = sell.quoteReceived.mul(ONE.minus(feeRate(feeBps)));
  return {
    liquidationValueUsd: netQuote,
    liquidatableBase: sell.baseAmount,
    unliquidatableBase: state.base.minus(sell.baseAmount),
  };
}

function liquidationMark(input: {
  states: Readonly<Record<PortfolioVenueId, MutableVenueState>>;
  books: Readonly<Record<PortfolioVenueId, readonly TickBook[]>>;
  at: number;
  feeBps: Readonly<Record<PortfolioVenueId, Decimal>>;
  exitBooks?: Readonly<Partial<Record<PortfolioVenueId, TickBook>>>;
}): LiquidationMark {
  const gateBook = input.exitBooks?.gateio ?? latestBookAtOrBefore(input.books.gateio, input.at);
  const bitgetBook = input.exitBooks?.bitget ?? latestBookAtOrBefore(input.books.bitget, input.at);
  const gateMark = markVenue(input.states.gateio, gateBook, input.feeBps.gateio);
  const bitgetMark = markVenue(input.states.bitget, bitgetBook, input.feeBps.bitget);
  const totalUsdt = input.states.gateio.usdt.plus(input.states.bitget.usdt);
  const totalBase = input.states.gateio.base.plus(input.states.bitget.base);
  const totalLiquidationValueUsd = gateMark.liquidationValueUsd.plus(
    bitgetMark.liquidationValueUsd,
  );
  return {
    venues: {
      gateio: {
        usdt: new Decimal(input.states.gateio.usdt),
        base: new Decimal(input.states.gateio.base),
        costBasisUsd: new Decimal(input.states.gateio.costBasisUsd),
      },
      bitget: {
        usdt: new Decimal(input.states.bitget.usdt),
        base: new Decimal(input.states.bitget.base),
        costBasisUsd: new Decimal(input.states.bitget.costBasisUsd),
      },
    },
    totalUsdt,
    totalBase,
    totalLiquidationValueUsd,
    totalEquityUsd: totalUsdt.plus(totalLiquidationValueUsd),
    liquidatableBase: {
      gateio: gateMark.liquidatableBase,
      bitget: bitgetMark.liquidatableBase,
    },
    unliquidatableBase: {
      gateio: gateMark.unliquidatableBase,
      bitget: bitgetMark.unliquidatableBase,
    },
  };
}

function sameEquitySnapshot(left: PortfolioEquityPoint, right: PortfolioEquityPoint): boolean {
  return (
    left.equityUsd.eq(right.equityUsd) &&
    left.totalUsdt.eq(right.totalUsdt) &&
    left.totalBase.eq(right.totalBase) &&
    left.realizedPnlUsd.eq(right.realizedPnlUsd)
  );
}

interface BackgroundEquityBucket {
  min: PortfolioEquityPoint | null;
  max: PortfolioEquityPoint | null;
}

function updateBackgroundBucket(bucket: BackgroundEquityBucket, point: PortfolioEquityPoint): void {
  if (bucket.min === null || point.equityUsd.lt(bucket.min.equityUsd)) bucket.min = point;
  if (bucket.max === null || point.equityUsd.gt(bucket.max.equityUsd)) bucket.max = point;
}

function sampleEquityCurve(input: {
  initialPoint: PortfolioEquityPoint;
  finalPoint: PortfolioEquityPoint;
  batchPoints: ReadonlyMap<number, PortfolioEquityPoint>;
  backgroundBuckets: readonly BackgroundEquityBucket[];
  backgroundPointCount: number;
  maxEquityPoints: number;
}): { equityCurve: PortfolioEquityPoint[]; equityCurveSampling: PortfolioEquityCurveSampling } {
  const mandatoryByTimestamp = new Map<number, PortfolioEquityPoint>();
  mandatoryByTimestamp.set(input.initialPoint.at, input.initialPoint);
  for (const point of input.batchPoints.values()) {
    const existing = mandatoryByTimestamp.get(point.at);
    if (existing === undefined || !sameEquitySnapshot(existing, point)) {
      mandatoryByTimestamp.set(point.at, point);
    }
  }
  const existingFinal = mandatoryByTimestamp.get(input.finalPoint.at);
  if (existingFinal === undefined || !sameEquitySnapshot(existingFinal, input.finalPoint)) {
    mandatoryByTimestamp.set(input.finalPoint.at, input.finalPoint);
  }

  const backgroundBudget = Math.max(0, input.maxEquityPoints - mandatoryByTimestamp.size);
  const selectedByTimestamp = new Map<number, PortfolioEquityPoint>();
  const bucketIndexByTimestamp = new Map<number, number>();
  for (let index = 0; index < input.backgroundBuckets.length; index += 1) {
    const bucket = input.backgroundBuckets[index]!;
    for (const point of [bucket.min, bucket.max]) {
      if (point === null) continue;
      selectedByTimestamp.set(point.at, point);
      bucketIndexByTimestamp.set(point.at, index);
    }
  }

  if (selectedByTimestamp.size > backgroundBudget) {
    const nonEmptyBackgroundPoints = [...selectedByTimestamp.values()];
    const globalMin = nonEmptyBackgroundPoints.reduce((best, point) =>
      point.equityUsd.lt(best.equityUsd) ? point : best,
    );
    const globalMax = nonEmptyBackgroundPoints.reduce((best, point) =>
      point.equityUsd.gt(best.equityUsd) ? point : best,
    );
    const protectedTimestamps = new Set<number>([globalMin.at]);
    if (backgroundBudget >= 2) protectedTimestamps.add(globalMax.at);
    const removable = [...selectedByTimestamp.values()]
      .filter((point) => !protectedTimestamps.has(point.at))
      .sort((left, right) => right.at - left.at);
    while (selectedByTimestamp.size > backgroundBudget && removable.length > 0) {
      selectedByTimestamp.delete(removable.pop()!.at);
    }
  }

  const selectedBackground = [...selectedByTimestamp.values()].sort(
    (left, right) => left.at - right.at,
  );
  const sampledByTimestamp = new Map<number, PortfolioEquityPoint>(mandatoryByTimestamp);
  for (const point of selectedBackground) sampledByTimestamp.set(point.at, point);
  const equityCurve = [...sampledByTimestamp.values()].sort((left, right) => left.at - right.at);
  const uniqueMandatoryPoints = mandatoryByTimestamp.size;
  const totalPoints = uniqueMandatoryPoints + input.backgroundPointCount;
  const omittedBackgroundPoints = input.backgroundPointCount - selectedBackground.length;
  return {
    equityCurve,
    equityCurveSampling: {
      totalPoints,
      sampledPoints: equityCurve.length,
      backgroundBuckets: new Set(
        selectedBackground.map((point) => bucketIndexByTimestamp.get(point.at)!),
      ).size,
      batchPoints: input.batchPoints.size,
      omittedBackgroundPoints,
      maxEquityPoints: input.maxEquityPoints,
      truncated: omittedBackgroundPoints > 0,
    },
  };
}

export function runPortfolioBacktest(input: PortfolioBacktestInput): PortfolioBacktestResult {
  validateInput(input);
  const symbol = input.symbol.trim().toUpperCase();
  const books = {
    gateio: normalizeVenueBooks(input.books.gateio, 'gateio', symbol),
    bitget: normalizeVenueBooks(input.books.bitget, 'bitget', symbol),
  } satisfies Record<PortfolioVenueId, TickBook[]>;
  const states = cloneBalances(input.initialBalances);
  const usedBooks = new Set<string>();
  const batches: PortfolioBatch[] = [];
  const rejectionReasons: Record<string, number> = {};
  const maxEquityPoints = input.maxEquityPoints ?? 1000;
  if (!Number.isInteger(maxEquityPoints) || maxEquityPoints < 2) {
    throw new Error('maxEquityPoints must be an integer >= 2');
  }
  const initialEquityUsd = states.gateio.usdt
    .plus(states.gateio.costBasisUsd)
    .plus(states.bitget.usdt)
    .plus(states.bitget.costBasisUsd);
  const bookTimes = [...books.gateio, ...books.bitget].map((book) => book.fetchedAt);
  const initialAt = bookTimes.length > 0 ? Math.min(...bookTimes) : 0;
  const backgroundStartAt = initialAt;
  const backgroundEndAt = Math.max(
    initialAt,
    ...bookTimes,
    input.exitBooks?.gateio?.fetchedAt ?? initialAt,
    input.exitBooks?.bitget?.fetchedAt ?? initialAt,
  );
  const backgroundBucketCount = Math.max(1, Math.floor(maxEquityPoints / 2));
  const backgroundBuckets: BackgroundEquityBucket[] = Array.from(
    { length: backgroundBucketCount },
    () => ({ min: null, max: null }),
  );
  const batchPoints = new Map<number, PortfolioEquityPoint>();
  let backgroundPointCount = 0;
  let realizedPnlUsd = ZERO;
  let peakEquityUsd = initialEquityUsd;
  let maxDrawdownUsd = ZERO;
  let pendingExecution: PendingExecution | undefined;
  let pendingHedge: PendingHedge | undefined;
  let openUnhedgedBatch: PortfolioBatch | undefined;
  let lastBackgroundAt: number | undefined;

  const reject = (reason: string): void => {
    rejectionReasons[reason] = (rejectionReasons[reason] ?? 0) + 1;
  };

  const initialPoint: PortfolioEquityPoint = {
    kind: 'initial',
    at: initialAt,
    venues: {
      gateio: { ...states.gateio },
      bitget: { ...states.bitget },
    },
    totalUsdt: states.gateio.usdt.plus(states.bitget.usdt),
    totalBase: states.gateio.base.plus(states.bitget.base),
    equityUsd: initialEquityUsd,
    realizedPnlUsd: ZERO,
    unrealizedPnlUsd: ZERO,
    drawdownUsd: ZERO,
  };

  const recordEquity = (
    at: number,
    category: 'batch' | 'background' | 'final' = 'background',
    exit = false,
  ): PortfolioEquityPoint => {
    const mark = liquidationMark({
      states,
      books,
      at,
      feeBps: input.feeBps,
      ...(exit && input.exitBooks !== undefined ? { exitBooks: input.exitBooks } : {}),
    });
    const drawdownUsd = maxDecimal(ZERO, peakEquityUsd.minus(mark.totalEquityUsd));
    const point: PortfolioEquityPoint = {
      kind: 'mark',
      at,
      venues: mark.venues,
      totalUsdt: mark.totalUsdt,
      totalBase: mark.totalBase,
      equityUsd: mark.totalEquityUsd,
      realizedPnlUsd,
      unrealizedPnlUsd: mark.totalEquityUsd.minus(initialEquityUsd).minus(realizedPnlUsd),
      drawdownUsd,
    };
    peakEquityUsd = maxDecimal(peakEquityUsd, point.equityUsd);
    maxDrawdownUsd = maxDecimal(maxDrawdownUsd, point.drawdownUsd);
    if (category === 'batch') {
      batchPoints.set(at, point);
    } else if (category === 'background') {
      backgroundPointCount += 1;
      const span = backgroundEndAt - backgroundStartAt;
      const bucketIndex =
        span <= 0
          ? 0
          : Math.min(
              backgroundBucketCount - 1,
              Math.max(0, Math.floor(((at - backgroundStartAt) * backgroundBucketCount) / span)),
            );
      updateBackgroundBucket(backgroundBuckets[bucketIndex]!, point);
    }
    return point;
  };

  const baseBatch = (pending: PendingExecution, plan: BatchPlan): PortfolioBatch => ({
    batchId: batches.length + 1,
    symbol,
    executionMode: input.executionMode,
    status: 'unhedged',
    buyVenueId: pending.direction.buyVenueId,
    sellVenueId: pending.direction.sellVenueId,
    signalAt: pending.signalAt,
    executedAt: pending.at,
    closedAt: null,
    buyBookId: plan.buyBook.id,
    sellBookId: plan.sellBook.id,
    hedgeBookId: null,
    hedgeVenueId: null,
    hedgeMode: null,
    plannedBaseAmount: plan.plannedBaseAmount,
    buyQuoteSpent: ZERO,
    buyBaseAmount: ZERO,
    buyBaseFeeAmount: ZERO,
    buyBaseNetAmount: ZERO,
    soldBaseAmount: ZERO,
    sellGrossQuoteUsd: ZERO,
    sellFeeUsd: ZERO,
    sellNetQuoteUsd: ZERO,
    hedgeQuoteSpent: ZERO,
    hedgeBaseAmount: ZERO,
    hedgeBaseFeeAmount: ZERO,
    netPnlUsd: ZERO,
    netBps: ZERO,
    residualBaseAmount: ZERO,
    baseShortfallAmount: ZERO,
  });

  const startBatch = (pending: PendingExecution, plan: BatchPlan): void => {
    const batch = baseBatch(pending, plan);
    const failedLeg =
      input.singleLegFailure?.failOnBatch === batch.batchId
        ? input.singleLegFailure.failedLeg
        : undefined;
    if (failedLeg !== 'buy') {
      const buy = applyBuy(
        states[pending.direction.buyVenueId],
        plan.buyBaseAmount,
        plan.buyQuoteSpent,
        input.feeBps[pending.direction.buyVenueId],
      );
      batch.buyQuoteSpent = plan.buyQuoteSpent;
      batch.buyBaseAmount = plan.buyBaseAmount;
      batch.buyBaseFeeAmount = buy.feeAmount;
      batch.buyBaseNetAmount = buy.netBaseAmount;
      usedBooks.add(usedBookKey(pending.direction.buyVenueId, 'buy', plan.buyBook.id));
    }
    if (failedLeg !== 'sell') {
      const sell = applySell(
        states[pending.direction.sellVenueId],
        plan.plannedBaseAmount,
        plan.sellGrossQuoteUsd,
        input.feeBps[pending.direction.sellVenueId],
      );
      realizedPnlUsd = realizedPnlUsd.plus(sell.netQuoteUsd.minus(sell.costRemovedUsd));
      usedBooks.add(usedBookKey(pending.direction.sellVenueId, 'sell', plan.sellBook.id));
      batch.soldBaseAmount = plan.plannedBaseAmount;
      batch.sellGrossQuoteUsd = plan.sellGrossQuoteUsd;
      batch.sellFeeUsd = plan.sellFeeUsd;
      batch.sellNetQuoteUsd = sell.netQuoteUsd;
    }
    batches.push(batch);

    if (failedLeg === undefined) {
      batch.status = 'closed';
      batch.closedAt = pending.at;
      batch.netPnlUsd = plan.netPnlUsd;
      batch.netBps = plan.netBps;
      recordEquity(pending.at, 'batch');
      return;
    }

    if (failedLeg === 'sell') {
      batch.residualBaseAmount = batch.buyBaseNetAmount;
      recordEquity(pending.at, 'batch');
      const hedgeBook = books[pending.direction.buyVenueId].find(
        (book) =>
          book.fetchedAt > pending.at &&
          !usedBooks.has(usedBookKey(pending.direction.buyVenueId, 'sell', book.id)),
      );
      if (hedgeBook) {
        pendingHedge = { batch, book: hedgeBook, mode: 'sell_bought_base' };
      } else {
        openUnhedgedBatch = batch;
      }
      return;
    }

    batch.baseShortfallAmount = plan.plannedBaseAmount;
    recordEquity(pending.at, 'batch');
    const hedgeBook = books[pending.direction.sellVenueId].find(
      (book) =>
        book.fetchedAt > pending.at &&
        !usedBooks.has(usedBookKey(pending.direction.sellVenueId, 'buy', book.id)),
    );
    if (hedgeBook) {
      pendingHedge = { batch, book: hedgeBook, mode: 'buy_back_sold_base' };
    } else {
      openUnhedgedBatch = batch;
    }
  };

  const executePending = (): void => {
    const pending = pendingExecution!;
    pendingExecution = undefined;
    const direction = pending.direction;
    const selected = selectExecutionBooksAt({
      buyBooks: books[direction.buyVenueId],
      sellBooks: books[direction.sellVenueId],
      executionTime: pending.at,
      maxGapMs: input.maxGapMs,
    });
    if (!selected.ok) {
      reject(selected.reason);
      return;
    }
    if (
      usedBooks.has(usedBookKey(direction.buyVenueId, 'buy', selected.selection.buyBook.id)) ||
      usedBooks.has(usedBookKey(direction.sellVenueId, 'sell', selected.selection.sellBook.id))
    ) {
      reject('book_already_used');
      return;
    }
    const planResult = findBestPlan({
      buyBook: selected.selection.buyBook,
      sellBook: selected.selection.sellBook,
      buyVenue: states[direction.buyVenueId],
      sellVenue: states[direction.sellVenueId],
      buyFeeBps: input.feeBps[direction.buyVenueId],
      sellFeeBps: input.feeBps[direction.sellVenueId],
      minNetBps: input.minNetBps,
      notionalCapUsd: input.notionalCapUsd,
      buyMarket: input.markets[direction.buyVenueId],
      sellMarket: input.markets[direction.sellVenueId],
    });
    if (!planResult.ok) {
      reject(planResult.reason);
      return;
    }
    startBatch(pending, planResult.plan);
  };

  const executeHedge = (): void => {
    const pending = pendingHedge!;
    pendingHedge = undefined;
    const batch = pending.batch;
    batch.hedgeBookId = pending.book.id;
    batch.hedgeVenueId = pending.mode === 'sell_bought_base' ? batch.buyVenueId : batch.sellVenueId;
    batch.hedgeMode = pending.mode;
    batch.closedAt = pending.book.fetchedAt;

    if (pending.mode === 'sell_bought_base') {
      const requestedBase = batch.buyBaseNetAmount;
      const sell = walkSellBids(pending.book.bids, requestedBase);
      const sellFeeUsd = sell.quoteReceived.mul(feeRate(input.feeBps[batch.buyVenueId]));
      const sellNetQuoteUsd = sell.quoteReceived.minus(sellFeeUsd);
      if (sell.baseAmount.gt(0)) {
        const applied = applySell(
          states[batch.buyVenueId],
          sell.baseAmount,
          sell.quoteReceived,
          input.feeBps[batch.buyVenueId],
        );
        realizedPnlUsd = realizedPnlUsd.plus(applied.netQuoteUsd.minus(applied.costRemovedUsd));
        usedBooks.add(usedBookKey(batch.buyVenueId, 'sell', pending.book.id));
      }
      const allocatedQuote = requestedBase.gt(0)
        ? batch.buyQuoteSpent.mul(sell.baseAmount).div(requestedBase)
        : ZERO;
      const allocatedFeeValue = requestedBase.gt(0)
        ? batch.buyQuoteSpent
            .mul(feeRate(input.feeBps[batch.buyVenueId]))
            .mul(sell.baseAmount)
            .div(requestedBase)
        : ZERO;
      batch.hedgeBaseAmount = sell.baseAmount;
      batch.soldBaseAmount = sell.baseAmount;
      batch.sellGrossQuoteUsd = sell.quoteReceived;
      batch.sellFeeUsd = sellFeeUsd;
      batch.sellNetQuoteUsd = sellNetQuoteUsd;
      batch.netPnlUsd = sellNetQuoteUsd.minus(allocatedQuote).minus(allocatedFeeValue);
      batch.netBps = allocatedQuote.gt(0)
        ? batch.netPnlUsd.div(allocatedQuote).mul(TEN_THOUSAND)
        : ZERO;
      batch.residualBaseAmount = requestedBase.minus(sell.baseAmount);
      batch.status = sell.baseAmount.eq(requestedBase)
        ? 'hedged'
        : sell.baseAmount.gt(0)
          ? 'hedged_partial'
          : 'unhedged';
      recordEquity(pending.book.fetchedAt, 'batch');
      return;
    }

    const neededNetBase = batch.baseShortfallAmount;
    const buyFeeBps = input.feeBps[batch.sellVenueId];
    const grossNeeded = neededNetBase.div(ONE.minus(feeRate(buyFeeBps)));
    const totalAskBase = pending.book.asks.reduce((total, level) => total.plus(level.amount), ZERO);
    const affordableBase = maxBaseForQuote(pending.book.asks, states[batch.sellVenueId].usdt);
    const grossToBuy = minDecimal(grossNeeded, totalAskBase, affordableBase);
    if (grossToBuy.gt(0)) {
      const quoteSpent = quoteRequiredForBase(pending.book.asks, grossToBuy);
      if (quoteSpent !== undefined) {
        const bought = applyBuy(states[batch.sellVenueId], grossToBuy, quoteSpent, buyFeeBps);
        batch.hedgeQuoteSpent = quoteSpent;
        batch.hedgeBaseAmount = grossToBuy;
        batch.hedgeBaseFeeAmount = bought.feeAmount;
        batch.baseShortfallAmount = batch.baseShortfallAmount.minus(bought.netBaseAmount);
        usedBooks.add(usedBookKey(batch.sellVenueId, 'buy', pending.book.id));
      }
    }
    batch.netPnlUsd = batch.sellNetQuoteUsd.minus(batch.hedgeQuoteSpent);
    batch.netBps = batch.buyQuoteSpent.gt(0)
      ? batch.netPnlUsd.div(batch.buyQuoteSpent).mul(TEN_THOUSAND)
      : ZERO;
    batch.status = batch.baseShortfallAmount.lte(0)
      ? 'hedged'
      : batch.hedgeBaseAmount.gt(0)
        ? 'hedged_partial'
        : 'unhedged';
    recordEquity(pending.book.fetchedAt, 'batch');
  };

  const decisionEvents: DecisionEvent[] = strictJoinBooks(
    books.gateio,
    books.bitget,
    input.maxGapMs,
  ).map((join) => {
    const decisionTime = Math.max(join.left.fetchedAt, join.right.fetchedAt);
    return {
      decisionTime,
      executionTime: decisionTime + input.executionLatencyMs,
      join,
    };
  });

  let decisionIndex = 0;
  while (decisionIndex < decisionEvents.length || pendingExecution || pendingHedge) {
    const nextDecision = decisionEvents[decisionIndex];
    const nextActionAt = pendingExecution
      ? pendingExecution.at
      : pendingHedge
        ? pendingHedge.book.fetchedAt
        : undefined;
    if (
      nextActionAt !== undefined &&
      (nextDecision === undefined || nextActionAt <= nextDecision.decisionTime)
    ) {
      if (pendingExecution && pendingExecution.at === nextActionAt) executePending();
      else if (pendingHedge) executeHedge();
      continue;
    }
    if (nextDecision === undefined) break;
    decisionIndex += 1;
    if (lastBackgroundAt !== nextDecision.decisionTime) {
      recordEquity(nextDecision.decisionTime, 'background');
      lastBackgroundAt = nextDecision.decisionTime;
    }
    if (pendingExecution || pendingHedge || openUnhedgedBatch) {
      reject('batch_in_progress');
      continue;
    }
    const signal = chooseSignal(nextDecision, input.feeBps, input.minNetBps);
    if (!signal.ok) {
      reject(signal.reason);
      continue;
    }
    pendingExecution = {
      at: nextDecision.executionTime,
      signalAt: nextDecision.decisionTime,
      direction: signal.direction,
    };
  }
  if (pendingExecution) executePending();
  if (pendingHedge) executeHedge();

  let endTime = 0;
  for (const book of [...books.gateio, ...books.bitget]) {
    if (book.fetchedAt > endTime) endTime = book.fetchedAt;
  }
  for (const batch of batches) {
    endTime = Math.max(endTime, batch.executedAt, batch.closedAt ?? 0);
  }
  if (input.exitBooks?.gateio) endTime = Math.max(endTime, input.exitBooks.gateio.fetchedAt);
  if (input.exitBooks?.bitget) endTime = Math.max(endTime, input.exitBooks.bitget.fetchedAt);

  const finalMark = liquidationMark({
    states,
    books,
    at: endTime,
    feeBps: input.feeBps,
    ...(input.exitBooks !== undefined ? { exitBooks: input.exitBooks } : {}),
  });
  const finalPoint = recordEquity(endTime, 'final', true);
  const totalCostBasis = finalMark.venues.gateio.costBasisUsd.plus(
    finalMark.venues.bitget.costBasisUsd,
  );
  const unrealizedPnlUsd = finalMark.totalLiquidationValueUsd.minus(totalCostBasis);
  const sampled = sampleEquityCurve({
    initialPoint,
    finalPoint,
    batchPoints,
    backgroundBuckets,
    backgroundPointCount,
    maxEquityPoints,
  });
  return {
    symbol,
    initialEquityUsd,
    batches,
    rejectionReasons,
    finalVenues: finalMark.venues,
    finalLiquidationValueUsd: finalMark.totalEquityUsd,
    finalLiquidatableBase: finalMark.liquidatableBase,
    finalUnliquidatableBase: finalMark.unliquidatableBase,
    realizedPnlUsd,
    unrealizedPnlUsd,
    totalPnlUsd: finalPoint.equityUsd.minus(initialEquityUsd),
    maxDrawdownUsd,
    equityCurve: sampled.equityCurve,
    equityCurveSampling: sampled.equityCurveSampling,
  };
}
