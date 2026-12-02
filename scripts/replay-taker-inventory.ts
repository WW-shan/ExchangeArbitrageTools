import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import {
  Decimal,
  TEN_THOUSAND,
  canonicalMarketForEvaluation,
  floorToStep,
  normalizeBookForMarket,
} from '@arb/core';
import {
  loadMakerQueueData,
  makerMarketKey,
  parseMarketMetadataBundle,
} from './lib/maker-queue.js';
import {
  buildTakerNetValueCurve,
  commonTakerOrderConstraint,
  fitTakerQuantity,
  liquidateTakerTerminalInventory,
  requireTakerOrderConstraint,
  type TakerOrderConstraint,
} from './lib/taker-replay-audit.js';
import {
  latestBookAtOrBefore,
  selectExecutionBooksAt,
  walkBuyAsks,
  walkSellBids,
  type BookLevel,
  type TickBook,
} from './lib/tick-backtest.js';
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
} from './lib/taker-fill-budget.js';

type SplitName = 'train' | 'test' | 'continuous';

interface VenueState {
  usdt: Decimal;
  initialUsdtAfterBuild: Decimal;
  base: Decimal;
  initialBaseQty: Decimal;
  initialMarkPrice: Decimal;
  lastMid: Decimal;
  minUsdt: Decimal;
  minBase: Decimal;
}

interface TradePoint {
  split: SplitName;
  at: number;
  triggerReceivedAt: number;
  triggerVenueId: string;
  buyVenueId: string;
  sellVenueId: string;
  signalGrossBps: Decimal;
  executableNetBps: Decimal;
  actualNetBps: Decimal;
  baseAmount: Decimal;
  buyQuoteUsd: Decimal;
  buyFeeUsd: Decimal;
  sellQuoteUsd: Decimal;
  sellFeeUsd: Decimal;
  cashFlowUsd: Decimal;
  cumulativeCashFlowUsd: Decimal;
  equityPnlUsd: Decimal;
  buyBookReceivedAt: number;
  sellBookReceivedAt: number;
  buyBookAgeMs: number;
  sellBookAgeMs: number;
  bookGapMs: number;
  partial: boolean;
  partialReasons: string[];
  buyLevelsConsumed: number;
  sellLevelsConsumed: number;
}

interface RejectionCounter {
  [reason: string]: number;
}

interface DirectionAudit {
  buyVenueId: string;
  sellVenueId: string;
  triggerEvaluations: number;
  referenceMissing: number;
  grossSignalCount: number;
  grossSignalBps: Decimal[];
  probeAttempts: number;
  probeDepthLimited: number;
  probeExecutionMissing: number;
  probeNetBps: Decimal[];
  actualTradeCount: number;
  actualNetBps: Decimal[];
  actualCashFlowUsd: Decimal;
}

interface SplitResult {
  name: SplitName;
  startAt: number;
  endAt: number;
  triggerCount: number;
  signals: number;
  trades: TradePoint[];
  rejections: RejectionCounter;
  unknown: string[];
  initial: Record<string, Record<string, number | string>>;
  initialNavUsd: number;
  minimumBalances: Record<string, Record<string, number | string>>;
  fees: Record<string, unknown>;
  directions: Record<string, unknown>;
  validity: Record<string, unknown>;
  strategyVsBuyHoldLiquidationPnlUsd: number | null;
  strategyVsBuyHoldMarkPnlUsd: number | null;
  finalBeforeLiquidation: Record<string, Record<string, number | string>>;
  cashConservation: {
    expectedFinalCashUsd: string;
    actualFinalCashUsd: string;
    differenceUsd: string;
    balanced: boolean;
  };
  liquidation: Record<string, unknown>;
  buyHold: Record<string, unknown>;
  curve: {
    points: Array<{ at: number; equityPnlUsd: number; drawdownUsd: number }>;
    maxDrawdownUsd: number;
  };
}

const REJECTION_REASONS = [
  'no_reference_book',
  'stale_reference_book',
  'no_gross_edge',
  'execution_book_missing',
  'execution_book_stale',
  'execution_gap_exceeded',
  'empty_execution_book',
  'buy_venue_no_usdt',
  'sell_venue_no_base',
  'buy_venue_no_depth',
  'sell_venue_no_depth',
  'insufficient_executable_depth',
  'below_executable_net',
  'actual_below_executable_net',
  'duplicate_execution_opportunity',
  'matched_zero',
  'below_order_constraints',
] as const;

const STRICT_VALIDITY = {
  minTwoLegFilledOrdersPerSplit: 50,
  minSplitDurationMs: 30 * 60 * 1_000,
} as const;

function arg(name: string, fallback: string): string {
  const index = process.argv.indexOf(name);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1]! : fallback;
}

function listArg(name: string, fallback: string): string[] {
  return arg(name, fallback)
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
}

function parseDecimal(raw: string, label: string): Decimal {
  const value = new Decimal(raw);
  if (!value.isFinite() || value.lt(0))
    throw new Error(`${label} must be a non-negative finite number`);
  return value;
}

function parseFees(raw: string): Record<string, Decimal> {
  const fees: Record<string, Decimal> = {};
  for (const entry of raw.split(',')) {
    const value = entry.trim();
    if (!value) continue;
    const equals = value.indexOf('=');
    if (equals <= 0 || equals === value.length - 1) {
      throw new Error(`invalid --fees entry ${value}; expected venue=bps`);
    }
    const venueId = value.slice(0, equals).trim().toLowerCase();
    const fee = new Decimal(value.slice(equals + 1).trim());
    if (!fee.isFinite() || fee.lt(0)) throw new Error(`invalid fee for ${venueId}`);
    fees[venueId] = fee;
  }
  return fees;
}

function numberJson(value: Decimal, digits = 10): number {
  const parsed = Number(value.toFixed(digits));
  return Object.is(parsed, -0) ? 0 : parsed;
}

function decimalJson(value: Decimal): string {
  if (!value.isFinite()) throw new Error('cannot serialize a non-finite Decimal');
  return value.toFixed();
}

function emptyRejections(): RejectionCounter {
  return Object.fromEntries(REJECTION_REASONS.map((reason) => [reason, 0]));
}

function increment(reasons: RejectionCounter, reason: string): void {
  reasons[reason] = (reasons[reason] ?? 0) + 1;
}

function meanDecimal(values: readonly Decimal[]): Decimal | null {
  if (values.length === 0) return null;
  return values.reduce((sum, value) => sum.plus(value), new Decimal(0)).div(values.length);
}

function medianDecimal(values: readonly Decimal[]): Decimal | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((left, right) => left.comparedTo(right));
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[middle]!;
  return sorted[middle - 1]!.plus(sorted[middle]!).div(2);
}

function midPrice(book: TickBook): Decimal {
  return book.bids[0]!.price.plus(book.asks[0]!.price).div(2);
}

function evaluateExecutableEdge(input: {
  buyBook: TickBook;
  sellBook: TickBook;
  requestedQuoteUsd: Decimal;
  buyFeeBps: Decimal;
  sellFeeBps: Decimal;
}):
  | { ok: true; grossBps: Decimal; netBps: Decimal; baseAmount: Decimal; quoteSpent: Decimal }
  | { ok: false; reason: 'insufficient_buy_depth' | 'insufficient_sell_depth' } {
  const buy = walkBuyAsks(input.buyBook.asks, input.requestedQuoteUsd);
  if (!buy.filled) return { ok: false, reason: 'insufficient_buy_depth' };
  const sell = walkSellBids(input.sellBook.bids, buy.baseAmount);
  if (!sell.filled) return { ok: false, reason: 'insufficient_sell_depth' };
  const buyFee = buy.quoteSpent.mul(input.buyFeeBps).div(TEN_THOUSAND);
  const sellFee = sell.quoteReceived.mul(input.sellFeeBps).div(TEN_THOUSAND);
  const grossProfit = sell.quoteReceived.minus(buy.quoteSpent);
  const netProfit = grossProfit.minus(buyFee).minus(sellFee);
  return {
    ok: true,
    grossBps: grossProfit.div(buy.quoteSpent).mul(TEN_THOUSAND),
    netBps: netProfit.div(buy.quoteSpent).mul(TEN_THOUSAND),
    baseAmount: buy.baseAmount,
    quoteSpent: buy.quoteSpent,
  };
}

function asTickBooks(
  books: readonly {
    id: number;
    venueId: string;
    symbol: string;
    availableAt: number;
    bids: BookLevel[];
    asks: BookLevel[];
  }[],
): TickBook[] {
  return books.map((book) => ({
    id: book.id,
    venueId: book.venueId,
    unifiedSymbol: book.symbol,
    fetchedAt: book.availableAt,
    bids: book.bids,
    asks: book.asks,
  }));
}

function serializeVenueState(state: VenueState): Record<string, number | string> {
  return {
    usdtUsd: numberJson(state.usdt),
    baseQty: decimalJson(state.base),
    lastMidPrice: numberJson(state.lastMid),
    baseValueUsd: numberJson(state.base.mul(state.lastMid)),
  };
}

function asNumberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function countActualDirections(result: SplitResult): number {
  return Object.values(result.directions).filter(
    (value) =>
      typeof value === 'object' &&
      value !== null &&
      Number((value as Record<string, unknown>).actualTradeCount) > 0,
  ).length;
}

function evaluateStrictReadiness(train: SplitResult, test: SplitResult): Record<string, unknown> {
  const trainPnl = asNumberOrNull(train.liquidation.strategyPnlUsd);
  const testPnl = asNumberOrNull(test.liquidation.strategyPnlUsd);
  const testBuyHold = asNumberOrNull(test.buyHold.liquidationPnlUsd);
  const unknownFree =
    train.unknown.length === 0 &&
    test.unknown.length === 0 &&
    trainPnl !== null &&
    testPnl !== null &&
    testBuyHold !== null &&
    train.buyHold.complete === true &&
    test.buyHold.complete === true;
  const nonNegativeBalances = [train, test].every(
    (result) =>
      Object.keys(result.minimumBalances).length > 0 &&
      Object.values(result.minimumBalances).every(
        (balances) => Number(balances.minUsdtUsd) >= 0 && Number(balances.minBaseQty) >= 0,
      ) &&
      result.cashConservation.balanced,
  );
  const sampleReady =
    train.trades.filter((trade) => trade.partial === false).length >=
      STRICT_VALIDITY.minTwoLegFilledOrdersPerSplit &&
    test.trades.filter((trade) => trade.partial === false).length >=
      STRICT_VALIDITY.minTwoLegFilledOrdersPerSplit;
  const completeDirections = (result: SplitResult) =>
    new Set(
      result.trades
        .filter((trade) => trade.partial === false)
        .map((trade) => `${trade.buyVenueId}->${trade.sellVenueId}`),
    ).size;
  const twoWayTrain = completeDirections(train) >= 2;
  const twoWayTest = completeDirections(test) >= 2;
  const durationsReady =
    train.endAt - train.startAt >= STRICT_VALIDITY.minSplitDurationMs &&
    test.endAt - test.startAt >= STRICT_VALIDITY.minSplitDurationMs;
  const testPnlPositive = testPnl !== null && testPnl > 0;
  const testBeatsBuyHold = testPnl !== null && testBuyHold !== null && testPnl > testBuyHold;
  const reasons: string[] = [];
  if (!sampleReady) reasons.push('trade_count_below_min_per_split');
  if (!twoWayTrain || !twoWayTest) reasons.push('two_way_direction_evidence_missing');
  if (!durationsReady) reasons.push('split_duration_below_min');
  if (!unknownFree) reasons.push('unknown_present');
  if (!nonNegativeBalances) reasons.push('negative_balance_present');
  const strictReady = reasons.length === 0;
  if (!testPnlPositive) reasons.push('test_pnl_not_positive');
  if (!testBeatsBuyHold) reasons.push('test_not_better_than_buyhold_liquidation');
  const strictPositiveReturn = strictReady && testPnlPositive && testBeatsBuyHold;
  return {
    strictReady,
    strictPositiveReturn,
    checks: {
      sampleReady,
      twoWayTrain,
      twoWayTest,
      durationsReady,
      unknownFree,
      nonNegativeBalances,
      testPnlPositive,
      testBeatsBuyHold,
      trainPnlUsd: trainPnl,
      testPnlUsd: testPnl,
      testBuyHoldLiquidationPnlUsd: testBuyHold,
    },
    reasons,
  };
}

function runSplit(input: {
  name: SplitName;
  triggerBooks: readonly TickBook[];
  initialAt?: number;
  endAt?: number;
  labelCutoffAt?: number;
  booksByVenue: ReadonlyMap<string, readonly TickBook[]>;
  publicTradesByVenue: ReadonlyMap<
    string,
    readonly { availableAt: number; aggressorSide: 'buy' | 'sell'; quantity: Decimal }[]
  >;
  venues: readonly string[];
  latencyMs: number;
  maxBookAgeMs: number;
  initialUsdt: Decimal;
  initialBaseUsd: Decimal;
  tradeNotionalUsd: Decimal;
  fees: Readonly<Record<string, Decimal>>;
  minExecutableNetBps: Decimal;
  constraints: ReadonlyMap<string, TakerOrderConstraint>;
}): SplitResult {
  const startAt = input.initialAt ?? input.triggerBooks[0]?.fetchedAt ?? 0;
  const endAt =
    input.endAt ?? input.triggerBooks[input.triggerBooks.length - 1]?.fetchedAt ?? startAt;
  const rejections = emptyRejections();
  const unknown: string[] = [];
  const states = new Map<string, VenueState>();
  const initial: Record<string, Record<string, number | string>> = {};
  let initialNav = new Decimal(0);

  for (const venueId of input.venues) {
    const venueBooks = input.booksByVenue.get(venueId) ?? [];
    const markBook = latestBookAtOrBefore(venueBooks, startAt);
    if (markBook === undefined || startAt - markBook.fetchedAt > input.maxBookAgeMs) {
      unknown.push(`missing_initial_book:${venueId}`);
      continue;
    }
    const mark = midPrice(markBook);
    if (mark.lte(0)) {
      unknown.push(`invalid_initial_mark:${venueId}`);
      continue;
    }
    const feeBps = input.fees[venueId] ?? new Decimal(0);
    const startingCashUsd = input.initialUsdt.plus(input.initialBaseUsd);
    const buildQuoteBudget = input.initialBaseUsd.mul(TEN_THOUSAND).div(TEN_THOUSAND.plus(feeBps));
    const constraint = input.constraints.get(venueId)!;
    const rawBuild = walkBuyAsks(markBook.asks, buildQuoteBudget);
    const buildQuantity = fitTakerQuantity(
      rawBuild.baseAmount,
      rawBuild.baseAmount,
      constraint,
      markBook.asks[0]!.price,
    );
    const build =
      buildQuantity === null
        ? { ...rawBuild, baseAmount: new Decimal(0), quoteSpent: new Decimal(0), filled: false }
        : walkBuyBaseWithinTakerBudget(markBook.asks, buildQuantity, buildQuoteBudget);
    if (!build.filled || !buildQuantity || build.baseAmount.lt(buildQuantity)) {
      unknown.push(`insufficient_initial_depth:${venueId}`);
      continue;
    }
    const buildSellConstraint = input.constraints.get(venueId)!;
    const buildSellQuantity = floorToStep(build.baseAmount, buildSellConstraint.amountStep);
    if (
      buildSellQuantity.lt(build.baseAmount) ||
      (buildSellConstraint.minAmount !== null &&
        buildSellQuantity.lt(buildSellConstraint.minAmount))
    ) {
      unknown.push(`initial_inventory_not_liquidatable:${venueId}`);
      continue;
    }
    const buildNotional = walkSellBids(markBook.bids, build.baseAmount);
    if (
      !buildNotional.filled ||
      buildNotional.quoteReceived.lt(buildSellConstraint.minNotional ?? new Decimal(0))
    ) {
      unknown.push(`initial_inventory_not_liquidatable:${venueId}`);
      continue;
    }
    const buildFee = build.quoteSpent.mul(feeBps).div(TEN_THOUSAND);
    const baseQty = build.baseAmount;
    const cashAfterBuild = startingCashUsd.minus(build.quoteSpent).minus(buildFee);
    const state: VenueState = {
      usdt: cashAfterBuild,
      initialUsdtAfterBuild: cashAfterBuild,
      base: baseQty,
      initialBaseQty: baseQty,
      initialMarkPrice: mark,
      lastMid: mark,
      minUsdt: cashAfterBuild,
      minBase: baseQty,
    };
    states.set(venueId, state);
    initialNav = initialNav.plus(input.initialUsdt).plus(input.initialBaseUsd);
    initial[venueId] = {
      buildBookReceivedAt: markBook.fetchedAt,
      startingCashUsd: numberJson(startingCashUsd),
      buildQuoteSpentUsd: numberJson(build.quoteSpent),
      buildFeeUsd: numberJson(buildFee),
      usdtUsd: numberJson(cashAfterBuild),
      baseQty: decimalJson(baseQty),
      baseMarkPrice: numberJson(mark),
      baseCostUsd: numberJson(build.quoteSpent.plus(buildFee)),
    };
  }
  const cashAfterInitialBuild = [...states.values()].reduce(
    (sum, state) => sum.plus(state.usdt),
    new Decimal(0),
  );

  const trades: TradePoint[] = [];
  const claimedExecutionBooks = new Map<string, TakerExecutionTradeActivity>();
  const claimedSides = new Map<string, TakerExecutionTradeActivity>();
  let cumulativeCashFlow = new Decimal(0);
  let signals = 0;
  const directionAudit = new Map<string, DirectionAudit>();
  for (const buyVenueId of input.venues) {
    for (const sellVenueId of input.venues) {
      if (buyVenueId === sellVenueId) continue;
      directionAudit.set(`${buyVenueId}->${sellVenueId}`, {
        buyVenueId,
        sellVenueId,
        triggerEvaluations: 0,
        referenceMissing: 0,
        grossSignalCount: 0,
        grossSignalBps: [],
        probeAttempts: 0,
        probeDepthLimited: 0,
        probeExecutionMissing: 0,
        probeNetBps: [],
        actualTradeCount: 0,
        actualNetBps: [],
        actualCashFlowUsd: new Decimal(0),
      });
    }
  }

  for (const trigger of input.triggerBooks) {
    const referenceVenueId = input.venues.find((venueId) => venueId !== trigger.venueId);
    if (referenceVenueId === undefined)
      throw new Error(`trigger venue not configured: ${trigger.venueId}`);
    for (const direction of ['buy_reference_sell_trigger', 'buy_trigger_sell_reference'] as const) {
      const buyVenueId =
        direction === 'buy_reference_sell_trigger' ? referenceVenueId : trigger.venueId;
      const sellVenueId =
        direction === 'buy_reference_sell_trigger' ? trigger.venueId : referenceVenueId;
      const audit = directionAudit.get(`${buyVenueId}->${sellVenueId}`)!;
      audit.triggerEvaluations += 1;
      const referenceBooks = input.booksByVenue.get(referenceVenueId) ?? [];
      const reference = latestBookAtOrBefore(referenceBooks, trigger.fetchedAt);
      if (reference === undefined) {
        audit.referenceMissing += 1;
        increment(rejections, 'no_reference_book');
        continue;
      }
      if (trigger.fetchedAt - reference.fetchedAt > input.maxBookAgeMs) {
        audit.referenceMissing += 1;
        increment(rejections, 'stale_reference_book');
        continue;
      }
      const triggerBid = trigger.bids[0];
      const triggerAsk = trigger.asks[0];
      const referenceBid = reference.bids[0];
      const referenceAsk = reference.asks[0];
      if (
        triggerBid === undefined ||
        triggerAsk === undefined ||
        referenceBid === undefined ||
        referenceAsk === undefined
      ) {
        increment(rejections, 'empty_execution_book');
        continue;
      }
      const buyPriceSignal = buyVenueId === trigger.venueId ? triggerAsk.price : referenceAsk.price;
      const sellPriceSignal =
        sellVenueId === trigger.venueId ? triggerBid.price : referenceBid.price;
      const signalGrossBps = sellPriceSignal
        .minus(buyPriceSignal)
        .div(buyPriceSignal)
        .mul(TEN_THOUSAND);
      if (signalGrossBps.gt(0)) {
        signals += 1;
        audit.grossSignalCount += 1;
        audit.grossSignalBps.push(signalGrossBps);
      }
      const executionAt = trigger.fetchedAt + input.latencyMs;
      const selected = selectExecutionBooksAt({
        buyBooks: input.booksByVenue.get(buyVenueId) ?? [],
        sellBooks: input.booksByVenue.get(sellVenueId) ?? [],
        executionTime: executionAt,
        maxGapMs: input.maxBookAgeMs,
      });
      if (selected.ok === false) {
        audit.probeExecutionMissing += 1;
        increment(
          rejections,
          !selected.ok && selected.reason === 'no_execution_book'
            ? 'execution_book_missing'
            : !selected.ok && selected.reason === 'stale_execution_book'
              ? 'execution_book_stale'
              : 'execution_gap_exceeded',
        );
        continue;
      }
      const buyBook = selected.selection.buyBook;
      const sellBook = selected.selection.sellBook;
      if (buyBook.asks.length === 0 || sellBook.bids.length === 0) {
        audit.probeDepthLimited += 1;
        increment(rejections, 'empty_execution_book');
        continue;
      }
      const buyFeeBps = input.fees[buyVenueId] ?? new Decimal(0);
      const sellFeeBps = input.fees[sellVenueId] ?? new Decimal(0);
      const probe = evaluateExecutableEdge({
        buyBook,
        sellBook,
        requestedQuoteUsd: input.tradeNotionalUsd,
        buyFeeBps,
        sellFeeBps,
      });
      if (!probe.ok) {
        audit.probeDepthLimited += 1;
        increment(rejections, 'insufficient_executable_depth');
        continue;
      }
      audit.probeAttempts += 1;
      audit.probeNetBps.push(probe.netBps);
      if (probe.netBps.lte(input.minExecutableNetBps)) {
        increment(rejections, 'below_executable_net');
        continue;
      }
      const buyState = states.get(buyVenueId);
      const sellState = states.get(sellVenueId);
      if (buyState === undefined || sellState === undefined) {
        unknown.push(`missing_initial_state:${buyVenueId}:${sellVenueId}`);
        continue;
      }
      const spendableQuote = takerBuyQuoteBudget(buyState.usdt, buyFeeBps);
      const buyBudget = spendableQuote.lt(input.tradeNotionalUsd)
        ? spendableQuote
        : input.tradeNotionalUsd;
      if (buyBudget.lte(0)) {
        increment(rejections, 'buy_venue_no_usdt');
        continue;
      }
      const buyAtBudget = walkBuyAsks(buyBook.asks, buyBudget);
      if (buyAtBudget.baseAmount.lte(0)) {
        increment(rejections, 'buy_venue_no_depth');
        continue;
      }
      if (sellState.base.lte(0)) {
        increment(rejections, 'sell_venue_no_base');
        continue;
      }
      const sellAtInventory = walkSellBids(sellBook.bids, sellState.base);
      if (sellAtInventory.baseAmount.lte(0)) {
        increment(rejections, 'sell_venue_no_depth');
        continue;
      }
      const targetBase = buyAtBudget.baseAmount.lt(sellAtInventory.baseAmount)
        ? buyAtBudget.baseAmount
        : sellAtInventory.baseAmount;
      const buyConstraint = input.constraints.get(buyVenueId)!;
      const sellConstraint = input.constraints.get(sellVenueId)!;
      const quantity = fitTakerQuantity(
        targetBase,
        sellState.base,
        commonTakerOrderConstraint(buyConstraint, sellConstraint),
        Decimal.min(buyBook.asks[0]!.price, sellBook.bids[0]!.price),
      );
      if (quantity === null) {
        increment(rejections, 'below_order_constraints');
        continue;
      }
      const buy = walkBuyBaseWithinTakerBudget(buyBook.asks, quantity, buyBudget);
      if (buy.baseAmount.lte(0)) {
        increment(rejections, 'matched_zero');
        continue;
      }
      const sell = walkSellBids(sellBook.bids, buy.baseAmount);
      if (sell.baseAmount.lte(0)) {
        increment(rejections, 'sell_venue_no_depth');
        continue;
      }
      if (sell.baseAmount.lt(quantity) || buy.baseAmount.lt(quantity)) {
        increment(rejections, 'matched_zero');
        continue;
      }
      const buyFee = buy.quoteSpent.mul(buyFeeBps).div(TEN_THOUSAND);
      const sellFee = sell.quoteReceived.mul(sellFeeBps).div(TEN_THOUSAND);
      const cashFlow = sell.quoteReceived.minus(sellFee).minus(buy.quoteSpent).minus(buyFee);
      const actualNetBps = takerExecutionNetBps({
        buyQuoteUsd: buy.quoteSpent,
        buyFeeUsd: buyFee,
        sellQuoteUsd: sell.quoteReceived,
        sellFeeUsd: sellFee,
      });
      if (!takerNetPassesThreshold(actualNetBps, input.minExecutableNetBps)) {
        increment(rejections, 'actual_below_executable_net');
        continue;
      }
      const executionOpportunityKey = `${buyVenueId}->${sellVenueId}:${takerExecutionOpportunityKey({ buyBook, sellBook })}`;
      const buyVenueActivity = takerTradeActivityAtOrBefore(
        input.publicTradesByVenue.get(buyVenueId) ?? [],
        executionAt,
      );
      const sellVenueActivity = takerTradeActivityAtOrBefore(
        input.publicTradesByVenue.get(sellVenueId) ?? [],
        executionAt,
      );
      const buyVenueBuyAggressorBaseQty = takerTradeVolumeAtOrBefore(
        input.publicTradesByVenue.get(buyVenueId) ?? [],
        executionAt,
      ).buyAggressorBaseQty;
      const sellVenueSellAggressorBaseQty = takerTradeVolumeAtOrBefore(
        input.publicTradesByVenue.get(sellVenueId) ?? [],
        executionAt,
      ).sellAggressorBaseQty;
      if (
        !claimTakerExecutionOpportunity(claimedExecutionBooks, executionOpportunityKey, {
          buyVenueBuyAggressorCount: buyVenueActivity.buyAggressorCount,
          sellVenueSellAggressorCount: sellVenueActivity.sellAggressorCount,
          buyVenueBuyAggressorBaseQty,
          sellVenueSellAggressorBaseQty,
          requiredBuyVenueBuyBaseQty: buy.baseAmount,
          requiredSellVenueSellBaseQty: sell.baseAmount,
        })
      ) {
        increment(rejections, 'duplicate_execution_opportunity');
        continue;
      }
      const sideClaims = [
        {
          key: `${buyVenueId}|${buyBook.unifiedSymbol}|${buyBook.id}|asks`,
          count: buyVenueActivity.buyAggressorCount,
          quantity: buyVenueBuyAggressorBaseQty,
        },
        {
          key: `${sellVenueId}|${sellBook.unifiedSymbol}|${sellBook.id}|bids`,
          count: sellVenueActivity.sellAggressorCount,
          quantity: sellVenueSellAggressorBaseQty,
        },
      ];
      if (
        !sideClaims.every((claim) =>
          claimTakerExecutionOpportunity(claimedSides, claim.key, {
            buyVenueBuyAggressorCount: claim.count,
            sellVenueSellAggressorCount: claim.count,
            buyVenueBuyAggressorBaseQty: claim.quantity,
            sellVenueSellAggressorBaseQty: claim.quantity,
            requiredBuyVenueBuyBaseQty: quantity,
            requiredSellVenueSellBaseQty: quantity,
          }),
        )
      ) {
        increment(rejections, 'duplicate_execution_opportunity');
        continue;
      }
      const partialReasons: string[] = [];
      if (spendableQuote.lt(input.tradeNotionalUsd)) partialReasons.push('buy_cash');
      if (sellState.base.lt(buyAtBudget.baseAmount)) partialReasons.push('sell_inventory');
      if (!buyAtBudget.filled) partialReasons.push('buy_depth');
      if (!sellAtInventory.filled) partialReasons.push('sell_depth');

      buyState.usdt = buyState.usdt.minus(buy.quoteSpent).minus(buyFee);
      buyState.base = buyState.base.plus(buy.baseAmount);
      sellState.usdt = sellState.usdt.plus(sell.quoteReceived).minus(sellFee);
      sellState.base = sellState.base.minus(sell.baseAmount);
      if (
        buyState.usdt.lt(0) ||
        sellState.usdt.lt(0) ||
        buyState.base.lt(0) ||
        sellState.base.lt(0)
      ) {
        throw new Error(
          [
            'inventory invariant violated: negative balance',
            `triggerAt=${trigger.fetchedAt}`,
            `executionAt=${executionAt}`,
            `direction=${buyVenueId}->${sellVenueId}`,
            `buyUsdt=${buyState.usdt.toFixed()}`,
            `sellUsdt=${sellState.usdt.toFixed()}`,
            `buyBase=${buyState.base.toFixed()}`,
            `sellBase=${sellState.base.toFixed()}`,
            `buyBudget=${buyBudget.toFixed()}`,
            `buyQuote=${buy.quoteSpent.toFixed()}`,
            `buyFee=${buyFee.toFixed()}`,
            `sellBase=${sell.baseAmount.toFixed()}`,
            `sellQuote=${sell.quoteReceived.toFixed()}`,
            `sellFee=${sellFee.toFixed()}`,
          ].join(' '),
        );
      }
      if (buyState.usdt.lt(buyState.minUsdt)) buyState.minUsdt = buyState.usdt;
      if (buyState.base.lt(buyState.minBase)) buyState.minBase = buyState.base;
      if (sellState.usdt.lt(sellState.minUsdt)) sellState.minUsdt = sellState.usdt;
      if (sellState.base.lt(sellState.minBase)) sellState.minBase = sellState.base;
      buyState.lastMid = midPrice(buyBook);
      sellState.lastMid = midPrice(sellBook);
      cumulativeCashFlow = cumulativeCashFlow.plus(cashFlow);
      let equityPnl = new Decimal(0);
      for (const [venueId, state] of states) {
        const mark = latestBookAtOrBefore(input.booksByVenue.get(venueId) ?? [], executionAt);
        if (mark === undefined || executionAt - mark.fetchedAt > input.maxBookAgeMs) {
          unknown.push(`missing_equity_mark:${venueId}:${executionAt}`);
          continue;
        }
        state.lastMid = midPrice(mark);
        equityPnl = equityPnl.plus(state.usdt).plus(state.base.mul(state.lastMid));
      }
      equityPnl = equityPnl.minus(initialNav);
      trades.push({
        split:
          input.name === 'continuous'
            ? executionAt <= (input.labelCutoffAt ?? Number.POSITIVE_INFINITY)
              ? 'train'
              : 'test'
            : input.name,
        at: executionAt,
        triggerReceivedAt: trigger.fetchedAt,
        triggerVenueId: trigger.venueId,
        buyVenueId,
        sellVenueId,
        signalGrossBps,
        executableNetBps: probe.netBps,
        actualNetBps,
        baseAmount: buy.baseAmount,
        buyQuoteUsd: buy.quoteSpent,
        buyFeeUsd: buyFee,
        sellQuoteUsd: sell.quoteReceived,
        sellFeeUsd: sellFee,
        cashFlowUsd: cashFlow,
        cumulativeCashFlowUsd: cumulativeCashFlow,
        equityPnlUsd: equityPnl,
        buyBookReceivedAt: buyBook.fetchedAt,
        sellBookReceivedAt: sellBook.fetchedAt,
        buyBookAgeMs: selected.selection.buyBookAgeMs,
        sellBookAgeMs: selected.selection.sellBookAgeMs,
        bookGapMs: selected.selection.gapMs,
        partial: partialReasons.length > 0,
        partialReasons: [...new Set(partialReasons)],
        buyLevelsConsumed: buy.levelsConsumed,
        sellLevelsConsumed: sell.levelsConsumed,
      });
    }
  }

  for (const trade of trades) {
    const audit = directionAudit.get(`${trade.buyVenueId}->${trade.sellVenueId}`);
    if (audit === undefined) continue;
    audit.actualTradeCount += 1;
    audit.actualCashFlowUsd = audit.actualCashFlowUsd.plus(trade.cashFlowUsd);
    if (trade.buyQuoteUsd.gt(0)) {
      audit.actualNetBps.push(trade.cashFlowUsd.div(trade.buyQuoteUsd).mul(TEN_THOUSAND));
    }
  }
  const directions = Object.fromEntries(
    [...directionAudit.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, audit]) => [
        key,
        {
          buyVenueId: audit.buyVenueId,
          sellVenueId: audit.sellVenueId,
          triggerEvaluations: audit.triggerEvaluations,
          referenceMissing: audit.referenceMissing,
          grossSignalCount: audit.grossSignalCount,
          grossSignalMeanBps:
            meanDecimal(audit.grossSignalBps) === null
              ? null
              : numberJson(meanDecimal(audit.grossSignalBps)!),
          probeNotionalUsd: numberJson(input.tradeNotionalUsd),
          probeAttempts: audit.probeAttempts,
          probeExecutionMissing: audit.probeExecutionMissing,
          probeDepthLimited: audit.probeDepthLimited,
          probeNetPositiveCount: audit.probeNetBps.filter((value) => value.gt(0)).length,
          probeNetMeanBps:
            meanDecimal(audit.probeNetBps) === null
              ? null
              : numberJson(meanDecimal(audit.probeNetBps)!),
          probeNetMedianBps:
            medianDecimal(audit.probeNetBps) === null
              ? null
              : numberJson(medianDecimal(audit.probeNetBps)!),
          actualTradeCount: audit.actualTradeCount,
          actualNetMeanBps:
            meanDecimal(audit.actualNetBps) === null
              ? null
              : numberJson(meanDecimal(audit.actualNetBps)!),
          actualCashFlowUsd: numberJson(audit.actualCashFlowUsd),
        },
      ]),
  );

  const finalBeforeLiquidation: Record<string, Record<string, number | string>> = {};
  let totalBaseBeforeLiquidation = new Decimal(0);
  let markPnl = new Decimal(0);
  for (const venueId of input.venues) {
    const state = states.get(venueId);
    if (state === undefined) continue;
    const finalBook = latestBookAtOrBefore(input.booksByVenue.get(venueId) ?? [], endAt);
    if (finalBook !== undefined && endAt - finalBook.fetchedAt <= input.maxBookAgeMs)
      state.lastMid = midPrice(finalBook);
    if (finalBook === undefined || endAt - finalBook.fetchedAt > input.maxBookAgeMs)
      unknown.push(`missing_final_mark:${venueId}`);
    finalBeforeLiquidation[venueId] = serializeVenueState(state);
    totalBaseBeforeLiquidation = totalBaseBeforeLiquidation.plus(state.base);
    markPnl = markPnl.plus(state.usdt).plus(state.base.mul(state.lastMid));
  }
  markPnl = markPnl.minus(initialNav);

  const liquidationVenues: Record<string, unknown> = {};
  let liquidationComplete = true;
  let totalLiquidationProceeds = new Decimal(0);
  let totalLiquidationFees = new Decimal(0);
  let totalResidualBase = new Decimal(0);
  for (const venueId of input.venues) {
    const state = states.get(venueId);
    const stateRecord: Record<string, unknown> = {};
    if (state === undefined) {
      liquidationComplete = false;
      stateRecord.unknown = `missing_initial_state:${venueId}`;
      liquidationVenues[venueId] = stateRecord;
      continue;
    }
    const finalBook = latestBookAtOrBefore(input.booksByVenue.get(venueId) ?? [], endAt);
    if (finalBook === undefined || endAt - finalBook.fetchedAt > input.maxBookAgeMs) {
      liquidationComplete = false;
      unknown.push(`missing_final_book:${venueId}`);
      stateRecord.unknown = 'missing_final_book';
      liquidationVenues[venueId] = stateRecord;
      totalResidualBase = totalResidualBase.plus(state.base);
      continue;
    }
    const preBase = state.base;
    if (preBase.lt(0)) unknown.push(`negative_terminal_base:${venueId}`);
    const terminal = liquidateTakerTerminalInventory({
      cashUsd: state.usdt,
      baseQty: preBase,
      bids: finalBook.bids,
      constraint: input.constraints.get(venueId)!,
      feeBps: input.fees[venueId] ?? new Decimal(0),
    });
    state.base = terminal.residualBaseQty;
    state.usdt = terminal.cashAfterUsd;
    totalResidualBase = totalResidualBase.plus(terminal.residualBaseQty);
    totalLiquidationProceeds = totalLiquidationProceeds.plus(terminal.grossProceedsUsd);
    totalLiquidationFees = totalLiquidationFees.plus(terminal.feeUsd);
    if (!terminal.complete) liquidationComplete = false;
    for (const reason of terminal.reasons) {
      liquidationComplete = false;
      unknown.push(`${reason}:${venueId}`);
    }
    stateRecord.soldBaseQty = decimalJson(terminal.soldBaseQty);
    stateRecord.grossProceedsUsd = numberJson(terminal.grossProceedsUsd);
    stateRecord.feeUsd = numberJson(terminal.feeUsd);
    stateRecord.residualBaseQty = decimalJson(terminal.residualBaseQty);
    stateRecord.unknownReasons = terminal.reasons;
    stateRecord.complete = terminal.complete;
    stateRecord.cashAfterUsd = numberJson(state.usdt);
    liquidationVenues[venueId] = stateRecord;
  }
  let finalCash = new Decimal(0);
  for (const state of states.values()) finalCash = finalCash.plus(state.usdt);
  const expectedFinalCash = cashAfterInitialBuild
    .plus(cumulativeCashFlow)
    .plus(totalLiquidationProceeds)
    .minus(totalLiquidationFees);
  const cashConservation = {
    expectedFinalCashUsd: decimalJson(expectedFinalCash),
    actualFinalCashUsd: decimalJson(finalCash),
    differenceUsd: decimalJson(
      finalCash.minus(
        cashAfterInitialBuild
          .plus(cumulativeCashFlow)
          .plus(totalLiquidationProceeds)
          .minus(totalLiquidationFees),
      ),
    ),
    balanced: finalCash.minus(expectedFinalCash).abs().lte('1e-18'),
  };
  const strategyLiquidationPnl = liquidationComplete ? finalCash.minus(initialNav) : null;

  const buyHoldVenues: Record<string, unknown> = {};
  let buyHoldMarkValue = new Decimal(0);
  let buyHoldLiquidationValue = new Decimal(0);
  let buyHoldComplete = true;
  let buyHoldResidualBase = new Decimal(0);
  for (const venueId of input.venues) {
    const state = states.get(venueId);
    const venue: Record<string, unknown> = {};
    if (state === undefined) {
      buyHoldComplete = false;
      venue.unknown = `missing_initial_state:${venueId}`;
      buyHoldVenues[venueId] = venue;
      continue;
    }
    const finalBook = latestBookAtOrBefore(input.booksByVenue.get(venueId) ?? [], endAt);
    if (finalBook === undefined || endAt - finalBook.fetchedAt > input.maxBookAgeMs) {
      buyHoldComplete = false;
      unknown.push(`missing_final_mark:${venueId}`);
      venue.unknown = 'missing_final_mark';
      buyHoldResidualBase = buyHoldResidualBase.plus(state.initialBaseQty);
      buyHoldVenues[venueId] = venue;
      continue;
    }
    const finalMid = midPrice(finalBook);
    const markValue = state.initialUsdtAfterBuild.plus(state.initialBaseQty.mul(finalMid));
    buyHoldMarkValue = buyHoldMarkValue.plus(markValue);
    const terminal = liquidateTakerTerminalInventory({
      cashUsd: state.initialUsdtAfterBuild,
      baseQty: state.initialBaseQty,
      bids: finalBook.bids,
      constraint: input.constraints.get(venueId)!,
      feeBps: input.fees[venueId] ?? new Decimal(0),
    });
    const liquidationValue = terminal.cashAfterUsd;
    buyHoldResidualBase = buyHoldResidualBase.plus(terminal.residualBaseQty);
    if (!terminal.complete) buyHoldComplete = false;
    for (const reason of terminal.reasons) {
      buyHoldComplete = false;
      unknown.push(
        reason === 'insufficient_end_depth'
          ? `insufficient_buyhold_end_depth:${venueId}`
          : `buyhold_${reason}:${venueId}`,
      );
    }
    buyHoldLiquidationValue = buyHoldLiquidationValue.plus(liquidationValue);
    venue.finalMidPrice = numberJson(finalMid);
    venue.finalBidPrice = numberJson(finalBook.bids[0]!.price);
    venue.initialBaseQty = decimalJson(state.initialBaseQty);
    venue.soldBaseQty = decimalJson(terminal.soldBaseQty);
    venue.grossProceedsUsd = numberJson(terminal.grossProceedsUsd);
    venue.feeUsd = numberJson(terminal.feeUsd);
    venue.residualBaseQty = decimalJson(terminal.residualBaseQty);
    venue.unknownReasons = terminal.reasons;
    venue.complete = terminal.complete;
    venue.markValueUsd = numberJson(markValue);
    venue.liquidationValueUsd = numberJson(liquidationValue);
    buyHoldVenues[venueId] = venue;
  }
  const buyHoldMarkPnl = unknown.some(
    (reason) =>
      reason.startsWith('missing_initial') ||
      reason.startsWith('missing_final_mark') ||
      reason.startsWith('missing_final_book'),
  )
    ? null
    : buyHoldMarkValue.minus(initialNav);
  const buyHoldLiquidationPnl = buyHoldComplete ? buyHoldLiquidationValue.minus(initialNav) : null;
  const strategyVsBuyHoldLiquidationPnl =
    strategyLiquidationPnl === null || buyHoldLiquidationPnl === null
      ? null
      : strategyLiquidationPnl.minus(buyHoldLiquidationPnl);
  const strategyVsBuyHoldMarkPnl =
    strategyLiquidationPnl === null || buyHoldMarkPnl === null
      ? null
      : markPnl.minus(buyHoldMarkPnl);

  const minimumBalances: Record<string, Record<string, number | string>> = {};
  for (const venueId of input.venues) {
    const state = states.get(venueId);
    if (state === undefined) continue;
    minimumBalances[venueId] = {
      minUsdtUsd: numberJson(state.minUsdt),
      minBaseQty: decimalJson(state.minBase),
    };
  }
  const feeStats = new Map<
    string,
    { buyFeeUsd: Decimal; sellFeeUsd: Decimal; buyVolumeUsd: Decimal; sellVolumeUsd: Decimal }
  >();
  for (const venueId of input.venues) {
    feeStats.set(venueId, {
      buyFeeUsd: new Decimal(0),
      sellFeeUsd: new Decimal(0),
      buyVolumeUsd: new Decimal(0),
      sellVolumeUsd: new Decimal(0),
    });
  }
  for (const trade of trades) {
    const buy = feeStats.get(trade.buyVenueId)!;
    buy.buyFeeUsd = buy.buyFeeUsd.plus(trade.buyFeeUsd);
    buy.buyVolumeUsd = buy.buyVolumeUsd.plus(trade.buyQuoteUsd);
    const sell = feeStats.get(trade.sellVenueId)!;
    sell.sellFeeUsd = sell.sellFeeUsd.plus(trade.sellFeeUsd);
    sell.sellVolumeUsd = sell.sellVolumeUsd.plus(trade.sellQuoteUsd);
  }
  const feeSummary = {
    byVenue: Object.fromEntries(
      input.venues.map((venueId) => {
        const stats = feeStats.get(venueId)!;
        return [
          venueId,
          {
            takerBps: numberJson(input.fees[venueId] ?? new Decimal(0)),
            buyVolumeUsd: numberJson(stats.buyVolumeUsd),
            sellVolumeUsd: numberJson(stats.sellVolumeUsd),
            buyFeeUsd: numberJson(stats.buyFeeUsd),
            sellFeeUsd: numberJson(stats.sellFeeUsd),
            totalFeeUsd: numberJson(stats.buyFeeUsd.plus(stats.sellFeeUsd)),
          },
        ];
      }),
    ),
    totalFeeUsd: numberJson(
      [...feeStats.values()].reduce(
        (sum, stats) => sum.plus(stats.buyFeeUsd).plus(stats.sellFeeUsd),
        new Decimal(0),
      ),
    ),
  };
  const durationMs = endAt - startAt;
  const validityReasons: string[] = [];
  if (
    trades.filter((trade) => trade.partial === false).length <
    STRICT_VALIDITY.minTwoLegFilledOrdersPerSplit
  ) {
    validityReasons.push('two_leg_filled_orders_below_min');
  }
  if (durationMs < STRICT_VALIDITY.minSplitDurationMs) {
    validityReasons.push('split_duration_below_min');
  }
  const validity = {
    status: validityReasons.length === 0 ? 'VALID' : 'INSUFFICIENT_SAMPLE',
    reasons: validityReasons,
    criteria: STRICT_VALIDITY,
    observed: {
      twoLegFilledOrders: trades.length,
      durationMs,
      distinctMarkets: 1,
      marketDiversityEvaluatedAtPortfolioLevel: true,
    },
  };

  return {
    name: input.name,
    startAt,
    endAt,
    triggerCount: input.triggerBooks.length,
    signals,
    trades,
    rejections,
    unknown,
    initial,
    initialNavUsd: numberJson(initialNav),
    minimumBalances,
    fees: feeSummary,
    directions,
    validity,
    strategyVsBuyHoldLiquidationPnlUsd:
      strategyVsBuyHoldLiquidationPnl === null ? null : numberJson(strategyVsBuyHoldLiquidationPnl),
    strategyVsBuyHoldMarkPnlUsd:
      strategyVsBuyHoldMarkPnl === null ? null : numberJson(strategyVsBuyHoldMarkPnl),
    finalBeforeLiquidation,
    cashConservation,
    liquidation: {
      at: endAt,
      venues: liquidationVenues,
      totalBaseBefore: decimalJson(totalBaseBeforeLiquidation),
      totalGrossProceedsUsd: numberJson(totalLiquidationProceeds),
      totalFeesUsd: numberJson(totalLiquidationFees),
      residualBaseQty: decimalJson(totalResidualBase),
      finalCashUsd: numberJson(finalCash),
      markToMarketPnlUsd: unknown.some(
        (reason) =>
          reason.startsWith('missing_initial') ||
          reason.startsWith('missing_final_book') ||
          reason.startsWith('missing_final_mark'),
      )
        ? null
        : numberJson(markPnl),
      strategyPnlUsd: strategyLiquidationPnl === null ? null : numberJson(strategyLiquidationPnl),
      complete: liquidationComplete,
    },
    curve: (() => {
      const curve = buildTakerNetValueCurve([
        { at: startAt, equityPnlUsd: new Decimal(0) },
        ...trades.map((trade) => ({ at: trade.at, equityPnlUsd: trade.equityPnlUsd })),
        ...(strategyLiquidationPnl === null
          ? []
          : [{ at: endAt, equityPnlUsd: strategyLiquidationPnl }]),
      ]);
      return {
        points: curve.points.map((point) => ({
          at: point.at,
          equityPnlUsd: numberJson(point.equityPnlUsd),
          drawdownUsd: numberJson(point.drawdownUsd),
        })),
        maxDrawdownUsd: numberJson(curve.maxDrawdownUsd),
      };
    })(),
    buyHold: {
      venues: buyHoldVenues,
      markToMarketPnlUsd: buyHoldMarkPnl === null ? null : numberJson(buyHoldMarkPnl),
      liquidationPnlUsd: buyHoldLiquidationPnl === null ? null : numberJson(buyHoldLiquidationPnl),
      complete: buyHoldComplete,
      residualBaseQty: decimalJson(buyHoldResidualBase),
    },
  };
}

function tradeCsvRow(trade: TradePoint): string {
  return [
    trade.split,
    'trade',
    trade.at,
    trade.buyBookReceivedAt,
    trade.sellBookReceivedAt,
    trade.buyBookAgeMs,
    trade.sellBookAgeMs,
    trade.bookGapMs,
    trade.triggerVenueId,
    trade.buyVenueId,
    trade.sellVenueId,
    trade.signalGrossBps.toFixed(6),
    trade.executableNetBps.toFixed(6),
    trade.actualNetBps.toFixed(6),
    trade.baseAmount.toFixed(10),
    trade.buyQuoteUsd.toFixed(10),
    trade.buyFeeUsd.toFixed(10),
    trade.sellQuoteUsd.toFixed(10),
    trade.sellFeeUsd.toFixed(10),
    trade.cashFlowUsd.toFixed(10),
    trade.cumulativeCashFlowUsd.toFixed(10),
    trade.equityPnlUsd.toFixed(10),
  ].join(',');
}

function terminalCsvRow(split: SplitResult): string {
  const liquidation = split.liquidation as Record<string, unknown>;
  return [
    split.name,
    'terminal_liquidation',
    split.endAt,
    ...Array.from({ length: 11 }, () => ''),
    String(liquidation.totalBaseBefore),
    '',
    String(liquidation.totalFeesUsd),
    String(liquidation.totalGrossProceedsUsd),
    '',
    '',
    '',
    liquidation.strategyPnlUsd === null ? 'UNKNOWN' : String(liquidation.strategyPnlUsd),
  ].join(',');
}

function main(): void {
  const dbPath = resolve(
    arg('--db', 'data/ticks/long-independent-20261202-2h/active-replay-wlfi-20261202.sqlite'),
  );
  const tradesDbPath = resolve(arg('--trades-db', dbPath));
  const venues = listArg('--venues', 'gateio,bitget').map((venue) => venue.toLowerCase());
  const symbol = arg('--symbol', 'WLFI/USDT').toUpperCase();
  const latencyMs = Number(arg('--latency-ms', '250'));
  if (!Number.isInteger(latencyMs) || latencyMs < 0)
    throw new Error('--latency-ms must be a non-negative integer');
  const maxBookAgeMs = Number(arg('--max-book-age-ms', '5000'));
  if (!Number.isInteger(maxBookAgeMs) || maxBookAgeMs < 0) {
    throw new Error('--max-book-age-ms must be a non-negative integer');
  }
  const trainFraction = Number(arg('--train-fraction', '0.7'));
  if (!Number.isFinite(trainFraction) || trainFraction <= 0 || trainFraction >= 1) {
    throw new Error('--train-fraction must be between 0 and 1');
  }
  const initialUsdt = parseDecimal(arg('--initial-usdt', '5'), '--initial-usdt');
  const initialBaseUsd = parseDecimal(arg('--initial-base-usd', '5'), '--initial-base-usd');
  const tradeNotionalUsd = parseDecimal(arg('--trade-notional-usd', '5'), '--trade-notional-usd');
  if (tradeNotionalUsd.lte(0)) throw new Error('--trade-notional-usd must be positive');
  const minExecutableNetBps = new Decimal(arg('--min-executable-net-bps', '0'));
  if (!minExecutableNetBps.isFinite()) {
    throw new Error('--min-executable-net-bps must be finite');
  }
  const fees = parseFees(arg('--fees', 'gateio=2.97,bitget=2'));
  for (const venueId of venues) {
    if (fees[venueId] === undefined) throw new Error(`missing taker fee for venue ${venueId}`);
  }

  const metadataPath = resolve(arg('--market-metadata', 'data/backtests/dislocation-markets.json'));
  const metadata = parseMarketMetadataBundle(
    JSON.parse(readFileSync(metadataPath, 'utf8').replace(/^\uFEFF/, '')),
    venues,
    [symbol],
  );
  const constraints = new Map<string, TakerOrderConstraint>();
  const normalizedMarkets = new Map<string, ReturnType<typeof canonicalMarketForEvaluation>>();
  for (const venueId of venues) {
    const market = metadata.get(makerMarketKey(venueId, symbol));
    if (market === undefined) {
      throw new Error(
        `missing market metadata: ${venueId} ${symbol}; capture current public metadata first`,
      );
    }
    const canonical = canonicalMarketForEvaluation(market);
    normalizedMarkets.set(venueId, canonical);
    constraints.set(venueId, requireTakerOrderConstraint(canonical));
  }
  const data = loadMakerQueueData({
    ticksDbPath: dbPath,
    tradesDbPath,
    venues,
    symbols: [symbol],
    maxBookDepth: Number(arg('--depth', '20')),
  });
  if (data.books.length === 0) throw new Error('no websocket books matched the request');
  const allBooks = asTickBooks(data.books).map((book) => {
    const market = normalizedMarkets.get(book.venueId)!;
    if (book.exchangeSymbol === market.exchangeSymbol) return book;
    const normalized = normalizeBookForMarket(
      {
        venueId: book.venueId,
        exchangeSymbol: book.exchangeSymbol ?? market.exchangeSymbol,
        fetchedAt: book.fetchedAt,
        receivedAt: book.fetchedAt,
        asks: book.asks,
        bids: book.bids,
        source: 'websocket',
      },
      market,
    );
    return { ...book, bids: normalized.bids, asks: normalized.asks };
  });
  const booksByVenue = new Map<string, TickBook[]>();
  for (const venueId of venues) booksByVenue.set(venueId, []);
  for (const book of allBooks) {
    const list = booksByVenue.get(book.venueId);
    if (list !== undefined) list.push(book);
  }
  const publicTradesByVenue = new Map<string, Array<(typeof data.trades)[number]>>();
  for (const venueId of venues) publicTradesByVenue.set(venueId, []);
  for (const trade of data.trades) {
    const list = publicTradesByVenue.get(trade.venueId);
    if (list !== undefined) list.push(trade);
  }
  const firstAt = allBooks[0]!.fetchedAt;
  const lastAt = allBooks[allBooks.length - 1]!.fetchedAt;
  const snapshotStartRaw = arg('--snapshot-start', '');
  const snapshotEndRaw = arg('--snapshot-end', '');
  const snapshotStart = snapshotStartRaw === undefined ? firstAt : Number(snapshotStartRaw);
  const snapshotEnd = snapshotEndRaw === undefined ? lastAt : Number(snapshotEndRaw);
  const cutoffOverrideRaw = arg('--cutoff-at', '');
  if (!Number.isInteger(snapshotStart) || !Number.isInteger(snapshotEnd))
    throw new Error('--snapshot-start and --snapshot-end must be integer Unix milliseconds');
  if (snapshotEnd - lastAt > maxBookAgeMs || snapshotStart >= snapshotEnd)
    throw new Error(
      `requested snapshot must be an ordered interval inside the captured books: start=${snapshotStart} end=${snapshotEnd} cutoff=${cutoffOverrideRaw} last=${lastAt}`,
    );
  const cutoffAt =
    cutoffOverrideRaw === undefined
      ? snapshotStart + Math.floor((snapshotEnd - snapshotStart) * trainFraction)
      : Number(cutoffOverrideRaw);
  if (!Number.isInteger(cutoffAt) || cutoffAt <= snapshotStart || cutoffAt > snapshotEnd)
    throw new Error('--cutoff-at must be inside the snapshot interval');
  const initialAt = Math.max(
    ...venues.map((venueId) => {
      const book = booksByVenue.get(venueId)?.find((book) => book.fetchedAt >= snapshotStart);
      if (book === undefined) throw new Error(`no initial book at snapshot start: ${venueId}`);
      return book.fetchedAt;
    }),
  );
  const trainBooks = allBooks.filter(
    (book) => book.fetchedAt > initialAt && book.fetchedAt < cutoffAt,
  );
  const testBooks = allBooks.filter(
    (book) => book.fetchedAt > cutoffAt && book.fetchedAt <= snapshotEnd,
  );
  const continuousBooks = allBooks.filter(
    (book) => book.fetchedAt > initialAt && book.fetchedAt <= snapshotEnd,
  );

  const common = {
    booksByVenue,
    publicTradesByVenue,
    venues,
    latencyMs,
    maxBookAgeMs,
    initialUsdt,
    initialBaseUsd,
    tradeNotionalUsd,
    fees,
    minExecutableNetBps,
    constraints,
  };
  const train = runSplit({
    ...common,
    name: 'train',
    triggerBooks: trainBooks,
    initialAt,
    endAt: cutoffAt,
  });
  const test = runSplit({
    ...common,
    name: 'test',
    triggerBooks: testBooks,
    initialAt: cutoffAt,
    endAt: snapshotEnd,
  });
  const continuous = runSplit({
    ...common,
    name: 'continuous',
    triggerBooks: continuousBooks,
    initialAt,
    endAt: snapshotEnd,
    labelCutoffAt: cutoffAt,
  });

  const curve = [...train.trades, ...test.trades];
  const payload = {
    generatedAt: new Date().toISOString(),
    researchOnly: true,
    simulationOnly: true,
    executionModel: 'taker_walk_asof_received_books_plus_fixed_latency',
    marketMetadata: metadataPath,
    db: dbPath,
    tradesDb: tradesDbPath,
    venues,
    symbol,
    feesBps: Object.fromEntries(venues.map((venueId) => [venueId, numberJson(fees[venueId]!)])),
    latencyMs,
    maxBookAgeMs,
    trainFraction,
    initialBalances: {
      perVenueUsdtUsd: numberJson(initialUsdt),
      perVenueBaseUsd: numberJson(initialBaseUsd),
      perVenueInitialNavUsd: numberJson(initialUsdt.plus(initialBaseUsd)),
      portfolioInitialNavUsd: numberJson(initialUsdt.plus(initialBaseUsd).mul(venues.length)),
      tradeNotionalUsd: numberJson(tradeNotionalUsd),
      tradeBatchPolicy: 'fixed_notional_per_opportunity',
      sharedAcrossDirectionsPerVenue: true,
    },
    data: {
      rowsRead: data.stats.ticks.rowsRead,
      websocketRows: data.stats.ticks.websocketRows,
      excludedMarkets: data.stats.excludedMarkets,
      firstAt,
      lastAt,
      snapshotStartAt: snapshotStart,
      snapshotEndAt: snapshotEnd,
      cutoffAt,
      venueBookCounts: Object.fromEntries(
        venues.map((venueId) => [venueId, booksByVenue.get(venueId)?.length ?? 0]),
      ),
    },
    thresholdPolicy: {
      mode: 'fixed_ex_ante_no_test_tuning',
      minExecutableNetBps: numberJson(minExecutableNetBps),
      trainCandidateSelection: 'skipped_insufficient_train_two_way_evidence',
      reason:
        'train did not produce sufficient two-way executable evidence; selecting a threshold from one direction would be tuning on noise',
    },
    splits: { train, test },
    continuous,
    strict: evaluateStrictReadiness(train, test),
    combined: {
      note: 'train and test are independent reset runs and their PnLs are not summed; continuous is the single-inventory full-sample path',
      sumOfIndependentStrategyPnlUsd:
        typeof train.liquidation.strategyPnlUsd === 'number' &&
        typeof test.liquidation.strategyPnlUsd === 'number'
          ? numberJson(
              new Decimal(train.liquidation.strategyPnlUsd).plus(
                new Decimal(test.liquidation.strategyPnlUsd),
              ),
            )
          : null,
      continuousTradeCount: continuous.trades.length,
      continuousStrategyPnlUsd: continuous.liquidation.strategyPnlUsd,
      continuousBuyHoldLiquidationPnlUsd: continuous.buyHold.liquidationPnlUsd,
      continuousStrategyVsBuyHoldLiquidationPnlUsd: continuous.strategyVsBuyHoldLiquidationPnlUsd,
    },
    caveats: [
      'Public L2 snapshots only; no private fills, queue position, latency distribution, or exchange FOK response.',
      'Both legs are walked through as-of received books; no future book is used.',
      'Partial execution is allowed when balance or depth binds; no borrowing.',
      'Terminal liquidation and buy-hold are simulated at final book bid with taker fees.',
    ],
  };

  const outPath = resolve(
    arg(
      '--out',
      `data/backtests/taker-inventory-${new Date().toISOString().replace(/[:.]/g, '-')}.json`,
    ),
  );
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  const csvPath = outPath.replace(/\.json$/i, '.csv');
  const header =
    'split,event,at,buy_book_received_at,sell_book_received_at,buy_book_age_ms,sell_book_age_ms,book_gap_ms,trigger_venue,buy_venue,sell_venue,gross_signal_bps,executable_net_bps,actual_net_bps,base_amount,buy_quote_usd,buy_fee_usd,sell_quote_usd,sell_fee_usd,cash_flow_usd,cumulative_cash_flow_usd,equity_pnl_usd';
  const rows: string[] = [header];
  for (const trade of curve) rows.push(tradeCsvRow(trade));
  for (const split of [train, test]) rows.push(terminalCsvRow(split));
  writeFileSync(csvPath, `${rows.join('\n')}\n`, 'utf8');
  const continuousCsvPath = outPath.replace(/\.json$/i, '.continuous.csv');
  const continuousRows: string[] = [header];
  for (const trade of continuous.trades) continuousRows.push(tradeCsvRow(trade));
  continuousRows.push(terminalCsvRow(continuous));
  writeFileSync(continuousCsvPath, `${continuousRows.join('\n')}\n`, 'utf8');
  console.log(
    JSON.stringify({
      out: outPath,
      csv: csvPath,
      continuousCsv: continuousCsvPath,
      db: dbPath,
      tradesDb: tradesDbPath,
      data: payload.data,
      strict: payload.strict,
      continuous: {
        trades: continuous.trades.length,
        strategyPnl: continuous.liquidation.strategyPnlUsd,
        buyHoldLiquidationPnl: continuous.buyHold.liquidationPnlUsd,
        strategyVsBuyHold: continuous.strategyVsBuyHoldLiquidationPnlUsd,
        unknown: continuous.unknown,
      },
      train: {
        triggers: train.triggerCount,
        signals: train.signals,
        trades: train.trades.length,
        strategyPnl: train.liquidation.strategyPnlUsd,
        buyHoldLiquidationPnl: train.buyHold.liquidationPnlUsd,
        strategyVsBuyHold: train.strategyVsBuyHoldLiquidationPnlUsd,
        fees: train.fees,
        minimumBalances: train.minimumBalances,
        validity: train.validity,
        directions: train.directions,
        unknown: train.unknown,
        rejections: train.rejections,
      },
      test: {
        triggers: test.triggerCount,
        signals: test.signals,
        trades: test.trades.length,
        strategyPnl: test.liquidation.strategyPnlUsd,
        buyHoldLiquidationPnl: test.buyHold.liquidationPnlUsd,
        strategyVsBuyHold: test.strategyVsBuyHoldLiquidationPnlUsd,
        fees: test.fees,
        minimumBalances: test.minimumBalances,
        validity: test.validity,
        directions: test.directions,
        unknown: test.unknown,
        rejections: test.rejections,
      },
    }),
  );
}

try {
  main();
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
