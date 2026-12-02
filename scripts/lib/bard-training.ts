import { Decimal, TEN_THOUSAND, ceilToStep, floorToStep } from '@arb/core';
import { walkBuyAsks, walkSellBids, type BookLevel } from './tick-backtest.js';
import {
  claimTakerExecutionOpportunity,
  takerBuyQuoteBudget,
  takerExecutionNetBps,
  takerExecutionOpportunityKey,
  takerNetPassesThreshold,
  takerTradeActivityAtOrBefore,
  takerTradeVolumeAtOrBefore,
  walkBuyBaseWithinTakerBudget,
  type TakerExecutionTradeActivity,
} from './taker-fill-budget.js';

const ZERO = new Decimal(0);
const DUST = new Decimal('1e-24');

export const BARD_TRAINING_WINDOW = {
  startAt: Date.parse('2026-12-02T05:23:45.000Z'),
  endAt: Date.parse('2026-12-02T05:50:45.000Z'),
} as const;

export const BARD_TRAINING_SYMBOL = 'BARD/USDT';
export const BARD_VENUE_IDS = ['gateio', 'bitget'] as const;
export type BardVenueId = (typeof BARD_VENUE_IDS)[number];

export interface BardVenueSpec {
  venueId: BardVenueId;
  amountStep: Decimal;
  minAmount: Decimal;
  minNotional: Decimal;
  feeBps: Decimal;
}

export const BARD_VENUE_SPECS: Readonly<Record<BardVenueId, BardVenueSpec>> = {
  gateio: {
    venueId: 'gateio',
    amountStep: new Decimal('1'),
    minAmount: new Decimal('1'),
    minNotional: new Decimal('3'),
    feeBps: new Decimal('2.97'),
  },
  bitget: {
    venueId: 'bitget',
    amountStep: new Decimal('0.01'),
    minAmount: new Decimal('0.01'),
    minNotional: new Decimal('1'),
    feeBps: new Decimal('2'),
  },
};

export interface BardBook {
  id: number;
  venueId: BardVenueId;
  unifiedSymbol: string;
  fetchedAt: number;
  bids: BookLevel[];
  asks: BookLevel[];
}

export interface BardPublicTrade {
  venueId: BardVenueId;
  availableAt: number;
  aggressorSide: 'buy' | 'sell';
  quantity: Decimal;
}

export type InitialInventoryRounding = 'venue_step' | 'common_step';

export interface BardParameters {
  label: string;
  commonStep: Decimal;
  clipUsd: Decimal;
  minSellUsd: Decimal;
  minNetBps: Decimal;
  initialInventoryRounding: InitialInventoryRounding;
  dustGuard: boolean;
}

export interface BardSimulationInput {
  booksByVenue: ReadonlyMap<BardVenueId, readonly BardBook[]>;
  publicTradesByVenue: ReadonlyMap<BardVenueId, readonly BardPublicTrade[]>;
  startAt: number;
  endAt: number;
  latencyMs: number;
  maxBookAgeMs: number;
  initialCashUsd: Decimal;
  initialBaseUsd: Decimal;
  parameters: BardParameters;
  recordCurve: boolean;
}

export interface BardAccountSnapshot {
  venueId: BardVenueId;
  startingCashUsd: Decimal;
  initialBuildQuoteUsd: Decimal;
  initialBuildFeeUsd: Decimal;
  cashAfterBuildUsd: Decimal;
  initialBaseQty: Decimal;
  finalCashUsd: Decimal;
  finalBaseQty: Decimal;
  minCashUsd: Decimal;
  minBaseQty: Decimal;
}

export interface BardTerminalVenueResult {
  venueId: BardVenueId;
  requestedBaseQty: Decimal;
  soldBaseQty: Decimal;
  grossProceedsUsd: Decimal;
  feeUsd: Decimal;
  residualBaseQty: Decimal;
  residualValueUsd: Decimal;
  complete: boolean;
  reason: string | null;
}

export interface BardTradeRecord {
  at: number;
  executionAt: number;
  triggerVenueId: BardVenueId;
  buyVenueId: BardVenueId;
  sellVenueId: BardVenueId;
  signalGrossBps: Decimal;
  actualNetBps: Decimal;
  baseAmount: Decimal;
  buyQuoteUsd: Decimal;
  buyFeeUsd: Decimal;
  sellQuoteUsd: Decimal;
  sellFeeUsd: Decimal;
  cashFlowUsd: Decimal;
  residualSellBaseQty: Decimal;
  buyBookFetchedAt: number;
  sellBookFetchedAt: number;
  buyBookAgeMs: number;
  sellBookAgeMs: number;
  bookGapMs: number;
}

export interface BardDirectionSummary {
  buyVenueId: BardVenueId;
  sellVenueId: BardVenueId;
  triggerEvaluations: number;
  positiveSignals: number;
  candidatePlans: number;
  actualTradeCount: number;
  actualNetBps: Decimal[];
}

export interface BardCurvePoint {
  at: number;
  strategyCashUsd: Decimal;
  strategyBaseValueUsd: Decimal;
  strategyEquityUsd: Decimal;
  strategyPnlUsd: Decimal;
  strategyDrawdownUsd: Decimal;
  buyHoldEquityUsd: Decimal;
  buyHoldPnlUsd: Decimal;
  buyHoldDrawdownUsd: Decimal;
}

export interface BardCashConservation {
  expectedFinalCashUsd: Decimal;
  actualFinalCashUsd: Decimal;
  differenceUsd: Decimal;
  ok: boolean;
}

export interface BardSimulationResult {
  parameters: BardParameters;
  startAt: number;
  endAt: number;
  initializationAt: number | null;
  initializationComplete: boolean;
  initializationReasons: string[];
  initialNavUsd: Decimal;
  accounts: BardAccountSnapshot[];
  trades: BardTradeRecord[];
  directions: Record<string, BardDirectionSummary>;
  rejections: Record<string, number>;
  skippedAfterFill: number;
  strategyMarkPnlUsd: Decimal | null;
  strategyLiquidationPnlUsd: Decimal | null;
  buyHoldMarkPnlUsd: Decimal | null;
  buyHoldLiquidationPnlUsd: Decimal | null;
  excessOverBuyHoldLiquidationUsd: Decimal | null;
  maxDrawdownUsd: Decimal | null;
  buyHoldMaxDrawdownUsd: Decimal | null;
  maxDrawdownBps: Decimal | null;
  liquidationComplete: boolean;
  buyHoldComplete: boolean;
  terminal: BardTerminalVenueResult[];
  buyHoldTerminal: BardTerminalVenueResult[];
  terminalReasons: string[];
  cashConservation: BardCashConservation;
  negativeBalanceObserved: boolean;
  curve: BardCurvePoint[] | null;
}

export interface BardCandidateAssessment {
  qualified: boolean;
  reasons: string[];
  checks: Record<string, boolean | number | string | null>;
}

export type BardTradePlanFailure =
  | 'no_cash'
  | 'no_inventory'
  | 'insufficient_buy_depth'
  | 'insufficient_sell_depth'
  | 'below_common_step'
  | 'below_min_notional'
  | 'sell_residual_dust';

export interface BardTradePlan {
  baseAmount: Decimal;
  buyQuoteUsd: Decimal;
  buyFeeUsd: Decimal;
  sellQuoteUsd: Decimal;
  sellFeeUsd: Decimal;
  cashFlowUsd: Decimal;
  actualNetBps: Decimal;
  residualSellBaseQty: Decimal;
  minSellBaseQty: Decimal;
  buyLevelsConsumed: number;
  sellLevelsConsumed: number;
}

export type BardTradePlanResult =
  { ok: true; plan: BardTradePlan } | { ok: false; reason: BardTradePlanFailure };

export interface BardInitialInventoryPlan {
  baseQty: Decimal;
  quoteSpentUsd: Decimal;
  feeUsd: Decimal;
  cashAfterUsd: Decimal;
  startingCashUsd: Decimal;
}

export function isBardVenueId(value: string): value is BardVenueId {
  return value === 'gateio' || value === 'bitget';
}

export function assertWithinTrainingWindow(
  at: number,
  window: { startAt: number; endAt: number } = BARD_TRAINING_WINDOW,
): void {
  if (!Number.isFinite(at) || at < window.startAt || at > window.endAt) {
    throw new Error(`timestamp outside immutable BARD training window: ${at}`);
  }
}

export function bookMid(book: BardBook): Decimal {
  const bid = book.bids[0];
  const ask = book.asks[0];
  if (bid === undefined || ask === undefined) throw new Error('book has an empty side');
  return bid.price.plus(ask.price).div(2);
}

export function latestBardBookAtOrBefore(
  books: readonly BardBook[],
  targetTime: number,
): BardBook | undefined {
  let low = 0;
  let high = books.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (books[middle]!.fetchedAt <= targetTime) low = middle + 1;
    else high = middle;
  }
  return low > 0 ? books[low - 1] : undefined;
}

export function minimumSellableBaseAtPrice(input: {
  price: Decimal;
  amountStep: Decimal;
  minAmount: Decimal | null;
  minNotional: Decimal;
}): Decimal {
  if (!input.price.isFinite() || input.price.lte(0)) {
    throw new Error('price must be positive and finite');
  }
  if (!input.amountStep.isFinite() || input.amountStep.lte(0)) {
    throw new Error('amountStep must be positive and finite');
  }
  if (!input.minNotional.isFinite() || input.minNotional.lt(0)) {
    throw new Error('minNotional must be non-negative and finite');
  }
  const minAmount = input.minAmount ?? ZERO;
  if (!minAmount.isFinite() || minAmount.lt(0)) {
    throw new Error('minAmount must be non-negative and finite');
  }
  return ceilToStep(Decimal.max(minAmount, input.minNotional.div(input.price)), input.amountStep);
}

/**
 * A sell may not leave an untouchable residual. After the sale, the remaining
 * sell-venue base must be either zero or a fresh executable minimum order.
 */
export function adjustSellQuantityForDust(input: {
  quantity: Decimal;
  balance: Decimal;
  minSellBase: Decimal;
  step: Decimal;
}): Decimal | null {
  if (!input.quantity.isFinite() || input.quantity.lte(0)) return null;
  if (!input.balance.isFinite() || input.balance.lte(0)) return null;
  if (!input.minSellBase.isFinite() || input.minSellBase.lte(0)) return null;
  if (!input.step.isFinite() || input.step.lte(0)) return null;

  let quantity = floorToStep(Decimal.min(input.quantity, input.balance), input.step);
  if (quantity.lte(0)) return null;
  const residual = input.balance.minus(quantity);
  if (residual.lte(0)) return quantity;
  if (residual.gte(input.minSellBase)) return quantity;

  const leaveMinimum = floorToStep(input.balance.minus(input.minSellBase), input.step);
  if (leaveMinimum.lt(input.minSellBase) || leaveMinimum.lte(0)) return null;
  return leaveMinimum;
}

export function planInitialInventory(input: {
  asks: readonly BookLevel[];
  bids: readonly BookLevel[];
  startingCashUsd: Decimal;
  targetBaseUsd: Decimal;
  feeBps: Decimal;
  venueStep: Decimal;
  commonStep: Decimal;
  rounding: InitialInventoryRounding;
  minAmount: Decimal;
  minNotional: Decimal;
}): BardInitialInventoryPlan | null {
  if (input.asks.length === 0 || input.bids.length === 0) return null;
  const budget = input.targetBaseUsd.mul(TEN_THOUSAND).div(TEN_THOUSAND.plus(input.feeBps));
  const probe = walkBuyAsks(input.asks, budget);
  if (probe.baseAmount.lte(0)) return null;
  const step = input.rounding === 'common_step' ? input.commonStep : input.venueStep;
  const baseQty = floorToStep(probe.baseAmount, step);
  if (
    baseQty.lte(0) ||
    baseQty.lt(input.minAmount) ||
    baseQty.mul(input.asks[0]!.price).lt(input.minNotional)
  ) {
    return null;
  }
  const buy = walkBuyBaseWithinTakerBudget(input.asks, baseQty, budget);
  if (!buy.filled || !buy.baseAmount.eq(baseQty)) return null;
  const fee = buy.quoteSpent.mul(input.feeBps).div(TEN_THOUSAND);
  const cashAfter = input.startingCashUsd.minus(buy.quoteSpent).minus(fee);
  if (cashAfter.lt(0)) return null;
  const initialSellValue = walkSellBids(input.bids, baseQty);
  if (!initialSellValue.filled || initialSellValue.quoteReceived.lt(input.minNotional)) return null;
  return {
    baseQty,
    quoteSpentUsd: buy.quoteSpent,
    feeUsd: fee,
    cashAfterUsd: cashAfter,
    startingCashUsd: input.startingCashUsd,
  };
}

export function planInventoryAwareTrade(input: {
  desiredClipUsd: Decimal;
  minSellUsd: Decimal;
  cashUsd: Decimal;
  baseQty: Decimal;
  buyBook: BardBook;
  sellBook: BardBook;
  buyFeeBps: Decimal;
  sellFeeBps: Decimal;
  buyAmountStep: Decimal;
  buyMinAmount: Decimal;
  buyMinNotional: Decimal;
  sellAmountStep: Decimal;
  sellMinAmount: Decimal;
  sellMinNotional: Decimal;
  commonStep: Decimal;
  dustGuard: boolean;
}): BardTradePlanResult {
  if (input.buyBook.asks.length === 0 || input.sellBook.bids.length === 0) {
    return { ok: false, reason: 'insufficient_buy_depth' };
  }
  if (!input.cashUsd.isFinite() || input.cashUsd.lte(0)) return { ok: false, reason: 'no_cash' };
  if (!input.baseQty.isFinite() || input.baseQty.lte(0))
    return { ok: false, reason: 'no_inventory' };
  if (
    !input.commonStep.div(input.buyAmountStep).isInteger() ||
    !input.commonStep.div(input.sellAmountStep).isInteger()
  ) {
    return { ok: false, reason: 'below_common_step' };
  }

  const spendable = takerBuyQuoteBudget(input.cashUsd, input.buyFeeBps);
  if (spendable.lte(0)) return { ok: false, reason: 'no_cash' };
  const requestedQuote = Decimal.min(input.desiredClipUsd, spendable);
  const buyProbe = walkBuyAsks(input.buyBook.asks, requestedQuote);
  if (buyProbe.baseAmount.lte(0)) return { ok: false, reason: 'insufficient_buy_depth' };
  const sellProbe = walkSellBids(input.sellBook.bids, input.baseQty);
  if (sellProbe.baseAmount.lte(0)) return { ok: false, reason: 'insufficient_sell_depth' };

  let baseAmount = floorToStep(
    Decimal.min(buyProbe.baseAmount, sellProbe.baseAmount, input.baseQty),
    input.commonStep,
  );
  if (baseAmount.lte(0)) return { ok: false, reason: 'below_common_step' };

  const minSellBaseQty = minimumSellableBaseAtPrice({
    price: input.sellBook.bids[0]!.price,
    amountStep: input.commonStep,
    minAmount: input.sellMinAmount,
    minNotional: Decimal.max(input.sellMinNotional, input.minSellUsd),
  });
  if (input.dustGuard) {
    const adjusted = adjustSellQuantityForDust({
      quantity: baseAmount,
      balance: input.baseQty,
      minSellBase: minSellBaseQty,
      step: input.commonStep,
    });
    if (adjusted === null) return { ok: false, reason: 'sell_residual_dust' };
    baseAmount = adjusted;
  }

  const buy = walkBuyBaseWithinTakerBudget(input.buyBook.asks, baseAmount, spendable);
  if (!buy.filled || buy.baseAmount.lt(baseAmount)) {
    return { ok: false, reason: 'insufficient_buy_depth' };
  }
  const sell = walkSellBids(input.sellBook.bids, baseAmount);
  if (!sell.filled || sell.baseAmount.lt(baseAmount)) {
    return { ok: false, reason: 'insufficient_sell_depth' };
  }
  if (
    baseAmount.lt(input.buyMinAmount) ||
    buy.quoteSpent.lt(input.buyMinNotional) ||
    baseAmount.lt(input.sellMinAmount) ||
    sell.quoteReceived.lt(input.sellMinNotional) ||
    sell.quoteReceived.lt(input.minSellUsd)
  ) {
    return { ok: false, reason: 'below_min_notional' };
  }

  const residual = input.baseQty.minus(baseAmount);
  if (input.dustGuard && residual.gt(0) && residual.lt(minSellBaseQty)) {
    return { ok: false, reason: 'sell_residual_dust' };
  }

  const buyFee = buy.quoteSpent.mul(input.buyFeeBps).div(TEN_THOUSAND);
  const sellFee = sell.quoteReceived.mul(input.sellFeeBps).div(TEN_THOUSAND);
  const actualNetBps = takerExecutionNetBps({
    buyQuoteUsd: buy.quoteSpent,
    buyFeeUsd: buyFee,
    sellQuoteUsd: sell.quoteReceived,
    sellFeeUsd: sellFee,
  });
  return {
    ok: true,
    plan: {
      baseAmount,
      buyQuoteUsd: buy.quoteSpent,
      buyFeeUsd: buyFee,
      sellQuoteUsd: sell.quoteReceived,
      sellFeeUsd: sellFee,
      cashFlowUsd: sell.quoteReceived.minus(sellFee).minus(buy.quoteSpent).minus(buyFee),
      actualNetBps,
      residualSellBaseQty: residual,
      minSellBaseQty,
      buyLevelsConsumed: buy.levelsConsumed,
      sellLevelsConsumed: sell.levelsConsumed,
    },
  };
}

export function liquidateTerminalBase(input: {
  baseQty: Decimal;
  bids: readonly BookLevel[];
  amountStep: Decimal;
  minAmount: Decimal;
  minNotional: Decimal;
  feeBps: Decimal;
}): {
  soldBaseQty: Decimal;
  grossProceedsUsd: Decimal;
  feeUsd: Decimal;
  residualBaseQty: Decimal;
  residualValueUsd: Decimal;
  complete: boolean;
  reason: string | null;
} {
  if (!input.baseQty.isFinite() || input.baseQty.lt(0)) {
    throw new Error('baseQty must be non-negative and finite');
  }
  if (input.baseQty.eq(0)) {
    return {
      soldBaseQty: ZERO,
      grossProceedsUsd: ZERO,
      feeUsd: ZERO,
      residualBaseQty: ZERO,
      residualValueUsd: ZERO,
      complete: true,
      reason: null,
    };
  }
  if (input.bids.length === 0) {
    return {
      soldBaseQty: ZERO,
      grossProceedsUsd: ZERO,
      feeUsd: ZERO,
      residualBaseQty: input.baseQty,
      residualValueUsd: ZERO,
      complete: false,
      reason: 'empty_final_book',
    };
  }

  const sellable = floorToStep(input.baseQty, input.amountStep);
  const stepResidual = input.baseQty.minus(sellable);
  if (sellable.lte(0) || sellable.lt(input.minAmount)) {
    return {
      soldBaseQty: ZERO,
      grossProceedsUsd: ZERO,
      feeUsd: ZERO,
      residualBaseQty: input.baseQty,
      residualValueUsd: input.baseQty.mul(input.bids[0]!.price),
      complete: false,
      reason: 'below_liquidation_amount',
    };
  }

  const sale = walkSellBids(input.bids, sellable);
  if (sale.quoteReceived.lt(input.minNotional)) {
    return {
      soldBaseQty: ZERO,
      grossProceedsUsd: ZERO,
      feeUsd: ZERO,
      residualBaseQty: input.baseQty,
      residualValueUsd: input.baseQty.mul(input.bids[0]!.price),
      complete: false,
      reason: 'below_liquidation_notional',
    };
  }
  const fee = sale.quoteReceived.mul(input.feeBps).div(TEN_THOUSAND);
  const residualBaseQty = input.baseQty.minus(sale.baseAmount);
  const complete = sale.filled && stepResidual.lte(0);
  return {
    soldBaseQty: sale.baseAmount,
    grossProceedsUsd: sale.quoteReceived,
    feeUsd: fee,
    residualBaseQty,
    residualValueUsd: residualBaseQty.mul(input.bids[0]!.price),
    complete,
    reason: complete ? null : stepResidual.gt(0) ? 'residual_step_dust' : 'insufficient_end_depth',
  };
}

function emptyRejections(): Record<string, number> {
  return {
    no_reference_book: 0,
    stale_reference_book: 0,
    no_positive_signal: 0,
    execution_book_missing: 0,
    stale_execution_book: 0,
    execution_gap_exceeded: 0,
    empty_execution_book: 0,
    no_cash: 0,
    no_inventory: 0,
    insufficient_buy_depth: 0,
    insufficient_sell_depth: 0,
    below_common_step: 0,
    below_min_notional: 0,
    sell_residual_dust: 0,
    below_net_threshold: 0,
    duplicate_opportunity: 0,
  };
}

function increment(rejections: Record<string, number>, reason: string): void {
  rejections[reason] = (rejections[reason] ?? 0) + 1;
}

function midpoint(book: BardBook): Decimal {
  return book.bids[0]!.price.plus(book.asks[0]!.price).div(2);
}

function emptyDirectionSummary(
  buyVenueId: BardVenueId,
  sellVenueId: BardVenueId,
): BardDirectionSummary {
  return {
    buyVenueId,
    sellVenueId,
    triggerEvaluations: 0,
    positiveSignals: 0,
    candidatePlans: 0,
    actualTradeCount: 0,
    actualNetBps: [],
  };
}

function failedSimulation(input: {
  parameters: BardParameters;
  startAt: number;
  endAt: number;
  reasons: string[];
}): BardSimulationResult {
  return {
    parameters: input.parameters,
    startAt: input.startAt,
    endAt: input.endAt,
    initializationAt: null,
    initializationComplete: false,
    initializationReasons: input.reasons,
    initialNavUsd: ZERO,
    accounts: [],
    trades: [],
    directions: {
      'gateio->bitget': emptyDirectionSummary('gateio', 'bitget'),
      'bitget->gateio': emptyDirectionSummary('bitget', 'gateio'),
    },
    rejections: emptyRejections(),
    skippedAfterFill: 0,
    strategyMarkPnlUsd: null,
    strategyLiquidationPnlUsd: null,
    buyHoldMarkPnlUsd: null,
    buyHoldLiquidationPnlUsd: null,
    excessOverBuyHoldLiquidationUsd: null,
    maxDrawdownUsd: null,
    buyHoldMaxDrawdownUsd: null,
    maxDrawdownBps: null,
    liquidationComplete: false,
    buyHoldComplete: false,
    terminal: [],
    buyHoldTerminal: [],
    terminalReasons: input.reasons,
    cashConservation: {
      expectedFinalCashUsd: ZERO,
      actualFinalCashUsd: ZERO,
      differenceUsd: ZERO,
      ok: false,
    },
    negativeBalanceObserved: false,
    curve: null,
  };
}

export function simulateBardTraining(input: BardSimulationInput): BardSimulationResult {
  if (
    !Number.isFinite(input.startAt) ||
    !Number.isFinite(input.endAt) ||
    input.endAt <= input.startAt
  ) {
    throw new Error('invalid simulation window');
  }
  if (!Number.isInteger(input.latencyMs) || input.latencyMs < 0) {
    throw new Error('latencyMs must be a non-negative integer');
  }
  if (!Number.isInteger(input.maxBookAgeMs) || input.maxBookAgeMs < 0) {
    throw new Error('maxBookAgeMs must be a non-negative integer');
  }
  if (input.initialCashUsd.lt(0) || input.initialBaseUsd.lt(0)) {
    throw new Error('initial cash and base must be non-negative');
  }
  if (input.parameters.commonStep.lte(0) || input.parameters.clipUsd.lte(0)) {
    throw new Error('common step and clip must be positive');
  }

  const booksByVenue = new Map<BardVenueId, BardBook[]>();
  const publicTradesByVenue = new Map<BardVenueId, BardPublicTrade[]>();
  for (const venueId of BARD_VENUE_IDS) {
    booksByVenue.set(
      venueId,
      [...(input.booksByVenue.get(venueId) ?? [])].sort(
        (left, right) => left.fetchedAt - right.fetchedAt || left.id - right.id,
      ),
    );
    publicTradesByVenue.set(
      venueId,
      [...(input.publicTradesByVenue.get(venueId) ?? [])].sort(
        (left, right) => left.availableAt - right.availableAt,
      ),
    );
  }

  const firstBooks = BARD_VENUE_IDS.map((venueId) => booksByVenue.get(venueId)![0]);
  if (firstBooks.some((book) => book === undefined)) {
    return failedSimulation({
      parameters: input.parameters,
      startAt: input.startAt,
      endAt: input.endAt,
      reasons: ['missing_venue_books'],
    });
  }
  const initializationAt = Math.max(...firstBooks.map((book) => book!.fetchedAt));
  if (initializationAt >= input.endAt) {
    return failedSimulation({
      parameters: input.parameters,
      startAt: input.startAt,
      endAt: input.endAt,
      reasons: ['no_overlapping_initial_books'],
    });
  }

  const accounts = new Map<
    BardVenueId,
    {
      cash: Decimal;
      base: Decimal;
      initialCashAfterBuild: Decimal;
      initialBaseQty: Decimal;
      initialBuildQuote: Decimal;
      initialBuildFee: Decimal;
      startingCash: Decimal;
      minCash: Decimal;
      minBase: Decimal;
    }
  >();
  const initializationReasons: string[] = [];
  let initialNav = ZERO;
  for (const venueId of BARD_VENUE_IDS) {
    const spec = BARD_VENUE_SPECS[venueId];
    const books = booksByVenue.get(venueId)!;
    const book = latestBardBookAtOrBefore(books, initializationAt);
    if (book === undefined || initializationAt - book.fetchedAt > input.maxBookAgeMs) {
      initializationReasons.push(`missing_initial_book:${venueId}`);
      continue;
    }
    const startingCash = input.initialCashUsd.plus(input.initialBaseUsd);
    const build = planInitialInventory({
      asks: book.asks,
      bids: book.bids,
      startingCashUsd: startingCash,
      targetBaseUsd: input.initialBaseUsd,
      feeBps: spec.feeBps,
      venueStep: spec.amountStep,
      commonStep: input.parameters.commonStep,
      rounding: input.parameters.initialInventoryRounding,
      minAmount: spec.minAmount,
      minNotional: spec.minNotional,
    });
    if (build === null) {
      initializationReasons.push(`initial_inventory_unavailable:${venueId}`);
      continue;
    }
    accounts.set(venueId, {
      cash: build.cashAfterUsd,
      base: build.baseQty,
      initialCashAfterBuild: build.cashAfterUsd,
      initialBaseQty: build.baseQty,
      initialBuildQuote: build.quoteSpentUsd,
      initialBuildFee: build.feeUsd,
      startingCash: build.startingCashUsd,
      minCash: build.cashAfterUsd,
      minBase: build.baseQty,
    });
    initialNav = initialNav.plus(build.startingCashUsd);
  }
  if (initializationReasons.length > 0 || accounts.size !== BARD_VENUE_IDS.length) {
    return failedSimulation({
      parameters: input.parameters,
      startAt: input.startAt,
      endAt: input.endAt,
      reasons:
        initializationReasons.length > 0 ? initializationReasons : ['initial_accounts_missing'],
    });
  }

  const booksForMark = BARD_VENUE_IDS.map((venueId) => booksByVenue.get(venueId)!);
  const lastMark = new Map<BardVenueId, Decimal>();
  for (const venueId of BARD_VENUE_IDS) {
    const book = latestBardBookAtOrBefore(booksByVenue.get(venueId)!, initializationAt);
    if (book === undefined) throw new Error(`missing initial mark for ${venueId}`);
    lastMark.set(venueId, midpoint(book));
  }

  const directions: Record<string, BardDirectionSummary> = {
    'gateio->bitget': emptyDirectionSummary('gateio', 'bitget'),
    'bitget->gateio': emptyDirectionSummary('bitget', 'gateio'),
  };
  const rejections = emptyRejections();
  let negativeBalanceObserved = false;
  let strategyPeakPnl = ZERO;
  let buyHoldPeakPnl = ZERO;
  let maxDrawdownUsd = ZERO;
  let buyHoldMaxDrawdownUsd = ZERO;
  let expectedCash = ZERO;
  for (const account of accounts.values()) expectedCash = expectedCash.plus(account.cash);
  const curve: BardCurvePoint[] = [];
  let lastCurveAt = -1;

  const updateMarks = (at: number): void => {
    let strategyEquity = ZERO;
    let buyHoldEquity = ZERO;
    for (const venueId of BARD_VENUE_IDS) {
      const book = latestBardBookAtOrBefore(booksByVenue.get(venueId)!, at);
      if (book === undefined) return;
      lastMark.set(venueId, midpoint(book));
      const account = accounts.get(venueId)!;
      strategyEquity = strategyEquity
        .plus(account.cash)
        .plus(account.base.mul(lastMark.get(venueId)!));
      buyHoldEquity = buyHoldEquity
        .plus(account.initialCashAfterBuild)
        .plus(account.initialBaseQty.mul(lastMark.get(venueId)!));
    }
    const strategyPnl = strategyEquity.minus(initialNav);
    const buyHoldPnl = buyHoldEquity.minus(initialNav);
    if (strategyPnl.gt(strategyPeakPnl)) strategyPeakPnl = strategyPnl;
    if (buyHoldPnl.gt(buyHoldPeakPnl)) buyHoldPeakPnl = buyHoldPnl;
    const strategyDrawdown = strategyPeakPnl.minus(strategyPnl);
    const buyHoldDrawdown = buyHoldPeakPnl.minus(buyHoldPnl);
    if (strategyDrawdown.gt(maxDrawdownUsd)) maxDrawdownUsd = strategyDrawdown;
    if (buyHoldDrawdown.gt(buyHoldMaxDrawdownUsd)) buyHoldMaxDrawdownUsd = buyHoldDrawdown;
    if (input.recordCurve && at > lastCurveAt) {
      const strategyBaseValue = strategyEquity.minus(
        [...accounts.values()].reduce((sum, account) => sum.plus(account.cash), ZERO),
      );
      const buyHoldCash = [...accounts.values()].reduce(
        (sum, account) => sum.plus(account.initialCashAfterBuild),
        ZERO,
      );
      curve.push({
        at,
        strategyCashUsd: strategyEquity.minus(strategyBaseValue),
        strategyBaseValueUsd: strategyBaseValue,
        strategyEquityUsd: strategyEquity,
        strategyPnlUsd: strategyPnl,
        strategyDrawdownUsd: strategyDrawdown,
        buyHoldEquityUsd: buyHoldEquity,
        buyHoldPnlUsd: buyHoldPnl,
        buyHoldDrawdownUsd: buyHoldDrawdown,
      });
      lastCurveAt = at;
    }
  };

  updateMarks(initializationAt);
  const claimed = new Map<string, TakerExecutionTradeActivity>();
  const allBooks = booksForMark
    .flat()
    .sort((left, right) => left.fetchedAt - right.fetchedAt || left.id - right.id);
  const trades: BardTradeRecord[] = [];
  let lastExecutionAt = initializationAt;
  let skippedAfterFill = 0;

  for (const trigger of allBooks) {
    if (trigger.fetchedAt < input.startAt || trigger.fetchedAt <= initializationAt) continue;
    const executionAt = trigger.fetchedAt + input.latencyMs;
    if (executionAt > input.endAt) break;
    if (trigger.fetchedAt <= lastExecutionAt) {
      skippedAfterFill += 1;
      continue;
    }
    updateMarks(trigger.fetchedAt);

    const otherVenueId = trigger.venueId === 'gateio' ? 'bitget' : 'gateio';
    const reference = latestBardBookAtOrBefore(booksByVenue.get(otherVenueId)!, trigger.fetchedAt);
    if (reference === undefined) {
      increment(rejections, 'no_reference_book');
      continue;
    }
    if (trigger.fetchedAt - reference.fetchedAt > input.maxBookAgeMs) {
      increment(rejections, 'stale_reference_book');
      continue;
    }
    const gateExecution = latestBardBookAtOrBefore(booksByVenue.get('gateio')!, executionAt);
    const bitgetExecution = latestBardBookAtOrBefore(booksByVenue.get('bitget')!, executionAt);
    if (gateExecution === undefined || bitgetExecution === undefined) {
      increment(rejections, 'execution_book_missing');
      continue;
    }
    const gateAge = executionAt - gateExecution.fetchedAt;
    const bitgetAge = executionAt - bitgetExecution.fetchedAt;
    if (gateAge > input.maxBookAgeMs || bitgetAge > input.maxBookAgeMs) {
      increment(rejections, 'stale_execution_book');
      continue;
    }
    const gap = Math.abs(gateExecution.fetchedAt - bitgetExecution.fetchedAt);
    if (gap > input.maxBookAgeMs) {
      increment(rejections, 'execution_gap_exceeded');
      continue;
    }
    if (
      gateExecution.asks.length === 0 ||
      gateExecution.bids.length === 0 ||
      bitgetExecution.asks.length === 0 ||
      bitgetExecution.bids.length === 0
    ) {
      increment(rejections, 'empty_execution_book');
      continue;
    }

    const candidates: Array<{
      buyVenueId: BardVenueId;
      sellVenueId: BardVenueId;
      buyBook: BardBook;
      sellBook: BardBook;
      buyBookAgeMs: number;
      sellBookAgeMs: number;
      bookGapMs: number;
      signalGrossBps: Decimal;
      plan: BardTradePlan;
    }> = [];

    for (const buyVenueId of BARD_VENUE_IDS) {
      const sellVenueId = buyVenueId === 'gateio' ? 'bitget' : 'gateio';
      const directionKey = `${buyVenueId}->${sellVenueId}`;
      const direction = directions[directionKey]!;
      direction.triggerEvaluations += 1;
      const buyBook = buyVenueId === trigger.venueId ? trigger : reference;
      const sellBook = sellVenueId === trigger.venueId ? trigger : reference;
      const buyTop = buyBook.asks[0];
      const sellTop = sellBook.bids[0];
      if (buyTop === undefined || sellTop === undefined) {
        increment(rejections, 'empty_execution_book');
        continue;
      }
      const signalGrossBps = sellTop.price.minus(buyTop.price).div(buyTop.price).mul(TEN_THOUSAND);
      if (signalGrossBps.lte(0)) {
        increment(rejections, 'no_positive_signal');
        continue;
      }
      direction.positiveSignals += 1;
      const executionBuy = buyVenueId === 'gateio' ? gateExecution : bitgetExecution;
      const executionSell = sellVenueId === 'gateio' ? gateExecution : bitgetExecution;
      const buyAccount = accounts.get(buyVenueId)!;
      const sellAccount = accounts.get(sellVenueId)!;
      const buySpec = BARD_VENUE_SPECS[buyVenueId];
      const sellSpec = BARD_VENUE_SPECS[sellVenueId];
      const result = planInventoryAwareTrade({
        desiredClipUsd: input.parameters.clipUsd,
        minSellUsd: input.parameters.minSellUsd,
        cashUsd: buyAccount.cash,
        baseQty: sellAccount.base,
        buyBook: executionBuy,
        sellBook: executionSell,
        buyFeeBps: buySpec.feeBps,
        sellFeeBps: sellSpec.feeBps,
        buyAmountStep: buySpec.amountStep,
        buyMinAmount: buySpec.minAmount,
        buyMinNotional: buySpec.minNotional,
        sellAmountStep: sellSpec.amountStep,
        sellMinAmount: sellSpec.minAmount,
        sellMinNotional: sellSpec.minNotional,
        commonStep: input.parameters.commonStep,
        dustGuard: input.parameters.dustGuard,
      });
      if (!('plan' in result)) {
        increment(rejections, result.reason);
        continue;
      }
      const plan = result.plan;
      direction.candidatePlans += 1;
      if (!takerNetPassesThreshold(plan.actualNetBps, input.parameters.minNetBps)) {
        increment(rejections, 'below_net_threshold');
        continue;
      }
      candidates.push({
        buyVenueId,
        sellVenueId,
        buyBook: executionBuy,
        sellBook: executionSell,
        buyBookAgeMs: buyVenueId === 'gateio' ? gateAge : bitgetAge,
        sellBookAgeMs: sellVenueId === 'gateio' ? gateAge : bitgetAge,
        bookGapMs: gap,
        signalGrossBps,
        plan,
      });
    }

    candidates.sort((left, right) => right.plan.actualNetBps.comparedTo(left.plan.actualNetBps));
    let executed = false;
    for (const candidate of candidates) {
      const activity = {
        buyVenueBuyAggressorCount: takerTradeActivityAtOrBefore(
          publicTradesByVenue.get(candidate.buyVenueId)!,
          executionAt,
        ).buyAggressorCount,
        sellVenueSellAggressorCount: takerTradeActivityAtOrBefore(
          publicTradesByVenue.get(candidate.sellVenueId)!,
          executionAt,
        ).sellAggressorCount,
        buyVenueBuyAggressorBaseQty: takerTradeVolumeAtOrBefore(
          publicTradesByVenue.get(candidate.buyVenueId)!,
          executionAt,
        ).buyAggressorBaseQty,
        sellVenueSellAggressorBaseQty: takerTradeVolumeAtOrBefore(
          publicTradesByVenue.get(candidate.sellVenueId)!,
          executionAt,
        ).sellAggressorBaseQty,
        requiredBuyVenueBuyBaseQty: candidate.plan.baseAmount,
        requiredSellVenueSellBaseQty: candidate.plan.baseAmount,
      };
      if (
        !claimTakerExecutionOpportunity(
          claimed,
          takerExecutionOpportunityKey({
            buyBook: candidate.buyBook,
            sellBook: candidate.sellBook,
          }),
          activity,
        )
      ) {
        increment(rejections, 'duplicate_opportunity');
        continue;
      }

      const buyAccount = accounts.get(candidate.buyVenueId)!;
      const sellAccount = accounts.get(candidate.sellVenueId)!;
      buyAccount.cash = buyAccount.cash
        .minus(candidate.plan.buyQuoteUsd)
        .minus(candidate.plan.buyFeeUsd);
      buyAccount.base = buyAccount.base.plus(candidate.plan.baseAmount);
      sellAccount.cash = sellAccount.cash
        .plus(candidate.plan.sellQuoteUsd)
        .minus(candidate.plan.sellFeeUsd);
      sellAccount.base = sellAccount.base.minus(candidate.plan.baseAmount);
      if (
        buyAccount.cash.lt(0) ||
        sellAccount.cash.lt(0) ||
        buyAccount.base.lt(0) ||
        sellAccount.base.lt(0)
      ) {
        negativeBalanceObserved = true;
        throw new Error('BARD inventory invariant violated: negative balance');
      }
      buyAccount.minCash = Decimal.min(buyAccount.minCash, buyAccount.cash);
      buyAccount.minBase = Decimal.min(buyAccount.minBase, buyAccount.base);
      sellAccount.minCash = Decimal.min(sellAccount.minCash, sellAccount.cash);
      sellAccount.minBase = Decimal.min(sellAccount.minBase, sellAccount.base);
      expectedCash = expectedCash.plus(candidate.plan.cashFlowUsd);
      const direction = directions[`${candidate.buyVenueId}->${candidate.sellVenueId}`]!;
      direction.actualTradeCount += 1;
      direction.actualNetBps.push(candidate.plan.actualNetBps);
      trades.push({
        at: trigger.fetchedAt,
        executionAt,
        triggerVenueId: trigger.venueId,
        buyVenueId: candidate.buyVenueId,
        sellVenueId: candidate.sellVenueId,
        signalGrossBps: candidate.signalGrossBps,
        actualNetBps: candidate.plan.actualNetBps,
        baseAmount: candidate.plan.baseAmount,
        buyQuoteUsd: candidate.plan.buyQuoteUsd,
        buyFeeUsd: candidate.plan.buyFeeUsd,
        sellQuoteUsd: candidate.plan.sellQuoteUsd,
        sellFeeUsd: candidate.plan.sellFeeUsd,
        cashFlowUsd: candidate.plan.cashFlowUsd,
        residualSellBaseQty: candidate.plan.residualSellBaseQty,
        buyBookFetchedAt: candidate.buyBook.fetchedAt,
        sellBookFetchedAt: candidate.sellBook.fetchedAt,
        buyBookAgeMs: candidate.buyBookAgeMs,
        sellBookAgeMs: candidate.sellBookAgeMs,
        bookGapMs: candidate.bookGapMs,
      });
      lastExecutionAt = executionAt;
      updateMarks(executionAt);
      executed = true;
      break;
    }
    if (executed) continue;
  }

  updateMarks(input.endAt);
  let strategyMarkEquity = ZERO;
  let buyHoldMarkEquity = ZERO;
  for (const venueId of BARD_VENUE_IDS) {
    const account = accounts.get(venueId)!;
    strategyMarkEquity = strategyMarkEquity
      .plus(account.cash)
      .plus(account.base.mul(lastMark.get(venueId)!));
    buyHoldMarkEquity = buyHoldMarkEquity
      .plus(account.initialCashAfterBuild)
      .plus(account.initialBaseQty.mul(lastMark.get(venueId)!));
  }
  const strategyMarkPnl = strategyMarkEquity.minus(initialNav);
  const buyHoldMarkPnl = buyHoldMarkEquity.minus(initialNav);

  const terminal: BardTerminalVenueResult[] = [];
  const terminalReasons: string[] = [];
  let finalCash = ZERO;
  for (const venueId of BARD_VENUE_IDS) {
    const spec = BARD_VENUE_SPECS[venueId];
    const account = accounts.get(venueId)!;
    const finalBook = latestBardBookAtOrBefore(booksByVenue.get(venueId)!, input.endAt);
    if (finalBook === undefined) {
      terminalReasons.push(`missing_final_book:${venueId}`);
      terminal.push({
        venueId,
        requestedBaseQty: account.base,
        soldBaseQty: ZERO,
        grossProceedsUsd: ZERO,
        feeUsd: ZERO,
        residualBaseQty: account.base,
        residualValueUsd: ZERO,
        complete: false,
        reason: 'missing_final_book',
      });
      finalCash = finalCash.plus(account.cash);
      continue;
    }
    const liquidation = liquidateTerminalBase({
      baseQty: account.base,
      bids: finalBook.bids,
      amountStep: spec.amountStep,
      minAmount: spec.minAmount,
      minNotional: spec.minNotional,
      feeBps: spec.feeBps,
    });
    account.base = liquidation.residualBaseQty;
    account.cash = account.cash.plus(liquidation.grossProceedsUsd).minus(liquidation.feeUsd);
    if (account.base.lt(0) || account.cash.lt(0)) negativeBalanceObserved = true;
    account.minBase = Decimal.min(account.minBase, account.base);
    expectedCash = expectedCash.plus(liquidation.grossProceedsUsd).minus(liquidation.feeUsd);
    if (liquidation.reason !== null) terminalReasons.push(`${liquidation.reason}:${venueId}`);
    terminal.push({
      venueId,
      requestedBaseQty: liquidation.soldBaseQty.plus(liquidation.residualBaseQty),
      soldBaseQty: liquidation.soldBaseQty,
      grossProceedsUsd: liquidation.grossProceedsUsd,
      feeUsd: liquidation.feeUsd,
      residualBaseQty: liquidation.residualBaseQty,
      residualValueUsd: liquidation.residualValueUsd,
      complete: liquidation.complete,
      reason: liquidation.reason,
    });
    finalCash = finalCash.plus(account.cash);
  }
  const liquidationComplete = terminal.every((venue) => venue.complete);
  const strategyLiquidationPnl = liquidationComplete ? finalCash.minus(initialNav) : null;
  if (strategyLiquidationPnl !== null) {
    const terminalPnl = strategyLiquidationPnl;
    if (terminalPnl.gt(strategyPeakPnl)) strategyPeakPnl = terminalPnl;
    const terminalDrawdown = strategyPeakPnl.minus(terminalPnl);
    if (terminalDrawdown.gt(maxDrawdownUsd)) maxDrawdownUsd = terminalDrawdown;
  }

  const buyHoldTerminal: BardTerminalVenueResult[] = [];
  let buyHoldValue = ZERO;
  let buyHoldComplete = true;
  for (const venueId of BARD_VENUE_IDS) {
    const spec = BARD_VENUE_SPECS[venueId];
    const account = accounts.get(venueId)!;
    const finalBook = latestBardBookAtOrBefore(booksByVenue.get(venueId)!, input.endAt);
    if (finalBook === undefined) {
      buyHoldComplete = false;
      terminalReasons.push(`missing_buyhold_final_book:${venueId}`);
      buyHoldTerminal.push({
        venueId,
        requestedBaseQty: account.initialBaseQty,
        soldBaseQty: ZERO,
        grossProceedsUsd: ZERO,
        feeUsd: ZERO,
        residualBaseQty: account.initialBaseQty,
        residualValueUsd: ZERO,
        complete: false,
        reason: 'missing_final_book',
      });
      buyHoldValue = buyHoldValue.plus(account.initialCashAfterBuild);
      continue;
    }
    const liquidation = liquidateTerminalBase({
      baseQty: account.initialBaseQty,
      bids: finalBook.bids,
      amountStep: spec.amountStep,
      minAmount: spec.minAmount,
      minNotional: spec.minNotional,
      feeBps: spec.feeBps,
    });
    buyHoldValue = buyHoldValue
      .plus(account.initialCashAfterBuild)
      .plus(liquidation.grossProceedsUsd)
      .minus(liquidation.feeUsd);
    if (!liquidation.complete) buyHoldComplete = false;
    if (liquidation.reason !== null)
      terminalReasons.push(`buyhold_${liquidation.reason}:${venueId}`);
    buyHoldTerminal.push({
      venueId,
      requestedBaseQty: liquidation.soldBaseQty.plus(liquidation.residualBaseQty),
      soldBaseQty: liquidation.soldBaseQty,
      grossProceedsUsd: liquidation.grossProceedsUsd,
      feeUsd: liquidation.feeUsd,
      residualBaseQty: liquidation.residualBaseQty,
      residualValueUsd: liquidation.residualValueUsd,
      complete: liquidation.complete,
      reason: liquidation.reason,
    });
  }
  const buyHoldLiquidationPnl = buyHoldComplete ? buyHoldValue.minus(initialNav) : null;
  const excess =
    strategyLiquidationPnl === null || buyHoldLiquidationPnl === null
      ? null
      : strategyLiquidationPnl.minus(buyHoldLiquidationPnl);

  let strategyTerminalMarkEquity = ZERO;
  for (const venueId of BARD_VENUE_IDS) {
    const account = accounts.get(venueId)!;
    strategyTerminalMarkEquity = strategyTerminalMarkEquity
      .plus(account.cash)
      .plus(account.base.mul(lastMark.get(venueId)!));
  }
  const finalStrategyCash = [...accounts.values()].reduce(
    (sum, account) => sum.plus(account.cash),
    ZERO,
  );
  const finalStrategyPnl = strategyLiquidationPnl ?? strategyTerminalMarkEquity.minus(initialNav);
  const finalBuyHoldPnl = buyHoldLiquidationPnl ?? buyHoldMarkPnl;
  if (finalStrategyPnl.gt(strategyPeakPnl)) strategyPeakPnl = finalStrategyPnl;
  const finalDrawdown = strategyPeakPnl.minus(finalStrategyPnl);
  if (finalDrawdown.gt(maxDrawdownUsd)) maxDrawdownUsd = finalDrawdown;
  if (finalBuyHoldPnl.gt(buyHoldPeakPnl)) buyHoldPeakPnl = finalBuyHoldPnl;
  const finalBuyHoldDrawdown = buyHoldPeakPnl.minus(finalBuyHoldPnl);
  if (finalBuyHoldDrawdown.gt(buyHoldMaxDrawdownUsd)) buyHoldMaxDrawdownUsd = finalBuyHoldDrawdown;

  if (input.recordCurve) {
    curve.push({
      at: input.endAt,
      strategyCashUsd: finalStrategyCash,
      strategyBaseValueUsd: strategyTerminalMarkEquity.minus(finalStrategyCash),
      strategyEquityUsd: strategyTerminalMarkEquity,
      strategyPnlUsd: finalStrategyPnl,
      strategyDrawdownUsd: finalDrawdown,
      buyHoldEquityUsd: buyHoldMarkEquity,
      buyHoldPnlUsd: finalBuyHoldPnl,
      buyHoldDrawdownUsd: finalBuyHoldDrawdown,
    });
    lastCurveAt = input.endAt;
  }

  const actualFinalCash = finalCash;
  const cashConservation = {
    expectedFinalCashUsd: expectedCash,
    actualFinalCashUsd: actualFinalCash,
    differenceUsd: actualFinalCash.minus(expectedCash),
    ok: actualFinalCash.minus(expectedCash).abs().lte(DUST),
  };

  const accountSnapshots = BARD_VENUE_IDS.map((venueId) => {
    const account = accounts.get(venueId)!;
    return {
      venueId,
      startingCashUsd: account.startingCash,
      initialBuildQuoteUsd: account.initialBuildQuote,
      initialBuildFeeUsd: account.initialBuildFee,
      cashAfterBuildUsd: account.initialCashAfterBuild,
      initialBaseQty: account.initialBaseQty,
      finalCashUsd: account.cash,
      finalBaseQty: account.base,
      minCashUsd: account.minCash,
      minBaseQty: account.minBase,
    };
  });

  return {
    parameters: input.parameters,
    startAt: input.startAt,
    endAt: input.endAt,
    initializationAt,
    initializationComplete: true,
    initializationReasons: [],
    initialNavUsd: initialNav,
    accounts: accountSnapshots,
    trades,
    directions,
    rejections,
    skippedAfterFill,
    strategyMarkPnlUsd: strategyMarkPnl,
    strategyLiquidationPnlUsd: strategyLiquidationPnl,
    buyHoldMarkPnlUsd: buyHoldMarkPnl,
    buyHoldLiquidationPnlUsd: buyHoldLiquidationPnl,
    excessOverBuyHoldLiquidationUsd: excess,
    maxDrawdownUsd,
    buyHoldMaxDrawdownUsd,
    maxDrawdownBps:
      initialNav.gt(0) && maxDrawdownUsd !== null
        ? maxDrawdownUsd.div(initialNav).mul(TEN_THOUSAND)
        : null,
    liquidationComplete,
    buyHoldComplete,
    terminal,
    buyHoldTerminal,
    terminalReasons: [...new Set(terminalReasons)],
    cashConservation,
    negativeBalanceObserved,
    curve: input.recordCurve ? curve : null,
  };
}

export function assessBardTrainingCandidate(result: BardSimulationResult): BardCandidateAssessment {
  const reasons: string[] = [];
  const directionCounts = Object.fromEntries(
    Object.entries(result.directions).map(([key, value]) => [key, value.actualTradeCount]),
  );
  const checks = {
    initializationComplete: result.initializationComplete,
    cashConserved: result.cashConservation.ok,
    noNegativeBalance: !result.negativeBalanceObserved,
    twoLegFillsAtLeastFifty: result.trades.length >= 50,
    bothDirectionsFilled:
      (directionCounts['gateio->bitget'] ?? 0) > 0 && (directionCounts['bitget->gateio'] ?? 0) > 0,
    completeLiquidation: result.liquidationComplete,
    buyHoldComplete: result.buyHoldComplete,
    positiveLiquidationPnl:
      result.strategyLiquidationPnlUsd !== null && result.strategyLiquidationPnlUsd.gt(0),
    beatsBuyHold:
      result.excessOverBuyHoldLiquidationUsd !== null &&
      result.excessOverBuyHoldLiquidationUsd.gt(0),
    trades: result.trades.length,
    directionCounts: JSON.stringify(directionCounts),
    strategyPnlUsd: result.strategyLiquidationPnlUsd?.toFixed() ?? null,
    buyHoldPnlUsd: result.buyHoldLiquidationPnlUsd?.toFixed() ?? null,
    maxDrawdownUsd: result.maxDrawdownUsd?.toFixed() ?? null,
  } as const;

  if (!result.initializationComplete) reasons.push('initialization_incomplete');
  if (!result.cashConservation.ok) reasons.push('cash_conservation_failed');
  if (result.negativeBalanceObserved) reasons.push('negative_balance');
  if (result.trades.length < 50) reasons.push('trade_count_below_fifty');
  if (!checks.bothDirectionsFilled) reasons.push('two_way_direction_missing');
  if (!result.liquidationComplete) reasons.push('terminal_liquidation_incomplete');
  if (!result.buyHoldComplete) reasons.push('buy_hold_liquidation_incomplete');
  if (!checks.positiveLiquidationPnl) reasons.push('strategy_pnl_not_positive');
  if (!checks.beatsBuyHold) reasons.push('strategy_not_above_buy_hold');
  return { qualified: reasons.length === 0, reasons, checks };
}

export function sortBardTrainingResults(
  left: BardSimulationResult,
  right: BardSimulationResult,
): number {
  const leftExcess = left.excessOverBuyHoldLiquidationUsd ?? new Decimal('-Infinity');
  const rightExcess = right.excessOverBuyHoldLiquidationUsd ?? new Decimal('-Infinity');
  const excessOrder = rightExcess.comparedTo(leftExcess);
  if (excessOrder !== 0) return excessOrder;
  const leftPnl = left.strategyLiquidationPnlUsd ?? new Decimal('-Infinity');
  const rightPnl = right.strategyLiquidationPnlUsd ?? new Decimal('-Infinity');
  const pnlOrder = rightPnl.comparedTo(leftPnl);
  if (pnlOrder !== 0) return pnlOrder;
  const leftDrawdown = left.maxDrawdownUsd ?? new Decimal('Infinity');
  const rightDrawdown = right.maxDrawdownUsd ?? new Decimal('Infinity');
  const drawdownOrder = leftDrawdown.comparedTo(rightDrawdown);
  if (drawdownOrder !== 0) return drawdownOrder;
  return right.trades.length - left.trades.length;
}

export function meanNetBps(values: readonly Decimal[]): Decimal | null {
  if (values.length === 0) return null;
  return values.reduce((sum, value) => sum.plus(value), ZERO).div(values.length);
}

export function assertNonNegativeBalances(result: BardSimulationResult): void {
  if (result.negativeBalanceObserved) throw new Error('negative balance observed');
  for (const account of result.accounts) {
    if (account.finalCashUsd.lt(0) || account.finalBaseQty.lt(0) || account.minCashUsd.lt(0)) {
      throw new Error(`non-negative balance assertion failed for ${account.venueId}`);
    }
  }
}
