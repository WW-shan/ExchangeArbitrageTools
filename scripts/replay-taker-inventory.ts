import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import {
  Decimal,
  TEN_THOUSAND,
  canonicalMarketForEvaluation,
  type MarketMetadata,
  normalizeBookForMarket,
} from '@arb/core';
import {
  loadMakerQueueData,
  makerMarketKey,
  parseMarketMetadataBundle,
} from './lib/maker-queue.js';
import {
  buildTakerNetValueCurve,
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
import { takerNetPassesThreshold } from './lib/taker-fill-budget.js';
import {
  buildOrdinarySpotFeeModelPayload,
  ordinarySpotBuyAccounting,
  ordinarySpotNetBps,
  ordinarySpotSellAccounting,
  planOrdinarySpotSeed,
  planOrdinarySpotMatchedFill,
  verifyOrdinarySpotReceivedAssetFeeModel,
  type SpotFeeCurrencyPolicy,
} from './lib/spot-fee-model.js';
import { inspectReplayAssetIdentity } from './lib/replay-asset-identity.js';
import {
  buildReplayEngineIdentity,
  defaultReplayEngineSourcePaths,
  defaultReplayExecutedBuildArtifacts,
  replayResearchVerdict,
} from './lib/replay-research-evidence.js';
import { writeResearchRunEvidence } from './lib/research-evidence.js';

type SplitName = 'train' | 'test' | 'continuous';

interface VenueState {
  usdt: Decimal;
  initialUsdtAfterBuild: Decimal;
  seedActualSpendUsd: Decimal;
  seedTargetBudgetUsd: Decimal;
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
  soldBaseAmount: Decimal;
  grossBuyBaseAmount: Decimal;
  buyFeeBaseAmount: Decimal;
  netBuyBaseAmount: Decimal;
  buyFeeBps: Decimal;
  sellFeeBps: Decimal;
  buyQuoteUsd: Decimal;
  buyFeeUsd: Decimal;
  sellQuoteUsd: Decimal;
  sellFeeUsd: Decimal;
  cashFlowUsd: Decimal;
  cumulativeCashFlowUsd: Decimal;
  equityPnlUsd: Decimal | null;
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
  terminalMarksComplete: boolean;
  initial: Record<string, Record<string, number | string | boolean>>;
  initialNavUsd: number;
  minimumBalances: Record<string, Record<string, number | string>>;
  fees: Record<string, unknown>;
  directions: Record<string, unknown>;
  validity: Record<string, unknown>;
  strategyVsBuyHoldLiquidationPnlUsd: number | null;
  strategyVsBuyHoldMarkPnlUsd: number | null;
  finalBeforeLiquidation: Record<string, Record<string, number | string | boolean | null>>;
  cashConservation: {
    startingCashUsd: string;
    actualSeedSpendUsd: string;
    cashAfterInitialBuildUsd: string;
    initialNavUsd: string;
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
  if (!value.isFinite()) throw new Error('cannot serialize a non-finite Decimal');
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
  | {
      ok: true;
      grossBps: Decimal;
      netBps: Decimal;
      grossBaseAmount: Decimal;
      netBaseAmount: Decimal;
      buyFeeBaseAmount: Decimal;
      quoteSpent: Decimal;
    }
  | { ok: false; reason: 'insufficient_buy_depth' | 'insufficient_sell_depth' } {
  const buy = walkBuyAsks(input.buyBook.asks, input.requestedQuoteUsd);
  if (!buy.filled) return { ok: false, reason: 'insufficient_buy_depth' };
  const buyAccounting = ordinarySpotBuyAccounting({
    grossBaseQty: buy.baseAmount,
    quoteSpentUsd: buy.quoteSpent,
    feeBps: input.buyFeeBps,
  });
  const sell = walkSellBids(input.sellBook.bids, buyAccounting.netBaseQty);
  if (!sell.filled) return { ok: false, reason: 'insufficient_sell_depth' };
  const sellAccounting = ordinarySpotSellAccounting({
    grossQuoteUsd: sell.quoteReceived,
    feeBps: input.sellFeeBps,
  });
  const grossProfit = sell.quoteReceived.minus(buy.quoteSpent);
  const netBps = ordinarySpotNetBps({
    buyQuoteUsd: buy.quoteSpent,
    sellNetQuoteUsd: sellAccounting.netQuoteUsd,
  });
  return {
    ok: true,
    grossBps: grossProfit.div(buy.quoteSpent).mul(TEN_THOUSAND),
    netBps,
    grossBaseAmount: buyAccounting.grossBaseQty,
    netBaseAmount: buyAccounting.netBaseQty,
    buyFeeBaseAmount: buyAccounting.buyFeeBaseQty,
    quoteSpent: buy.quoteSpent,
  };
}

function rejectionReasonForMatchFailure(
  reason:
    | 'no_buy_cash'
    | 'no_buy_depth'
    | 'no_sell_inventory'
    | 'no_sell_depth'
    | 'below_order_constraints'
    | 'buy_rounding_exceeded'
    | 'matched_zero',
): (typeof REJECTION_REASONS)[number] {
  switch (reason) {
    case 'no_buy_cash':
      return 'buy_venue_no_usdt';
    case 'no_buy_depth':
      return 'buy_venue_no_depth';
    case 'no_sell_inventory':
      return 'sell_venue_no_base';
    case 'no_sell_depth':
      return 'sell_venue_no_depth';
    case 'below_order_constraints':
      return 'below_order_constraints';
    case 'buy_rounding_exceeded':
    case 'matched_zero':
      return 'matched_zero';
  }
}

function asTickBooks(
  books: readonly {
    id: number;
    venueId: string;
    symbol: string;
    availableAt: number;
    bids: BookLevel[];
    asks: BookLevel[];
    exchangeSymbol?: string;
  }[],
): TickBook[] {
  return books.map((book) => ({
    id: book.id,
    venueId: book.venueId,
    unifiedSymbol: book.symbol,
    ...(book.exchangeSymbol !== undefined ? { exchangeSymbol: book.exchangeSymbol } : {}),
    fetchedAt: book.availableAt,
    bids: book.bids,
    asks: book.asks,
  }));
}

type BookFreshness = 'fresh' | 'missing' | 'stale';

function freshBookAtOrBefore(
  books: readonly TickBook[],
  at: number,
  maxBookAgeMs: number,
): { status: BookFreshness; book: TickBook | null; ageMs: number | null } {
  const book = latestBookAtOrBefore(books, at);
  if (book === undefined) return { status: 'missing', book: null, ageMs: null };
  const ageMs = at - book.fetchedAt;
  if (ageMs > maxBookAgeMs) return { status: 'stale', book: null, ageMs };
  return { status: 'fresh', book, ageMs };
}

type BookSide = 'asks' | 'bids';

function sideLevelKey(venueId: string, symbol: string, side: BookSide, price: Decimal): string {
  return `${venueId.toLowerCase()}|${symbol.toUpperCase()}|${side}|${price.toFixed()}`;
}

function allocateAskConsumption(
  asks: readonly BookLevel[],
  requestedBase: Decimal,
  maxQuote: Decimal,
): Map<string, Decimal> {
  const result = new Map<string, Decimal>();
  let remainingBase = requestedBase;
  let remainingQuote = maxQuote;
  for (const level of asks) {
    if (remainingBase.lte(0) || remainingQuote.lte(0)) break;
    let take = Decimal.min(remainingBase, level.amount);
    let cost = take.mul(level.price);
    if (cost.gte(remainingQuote)) {
      cost = remainingQuote;
      take = cost.div(level.price);
      if (take.gt(remainingBase)) take = remainingBase;
    }
    if (take.lte(0)) break;
    const price = level.price.toFixed();
    result.set(price, (result.get(price) ?? new Decimal(0)).plus(take));
    remainingBase = remainingBase.minus(take);
    remainingQuote = remainingQuote.minus(cost);
  }
  return result;
}

function allocateBidConsumption(
  bids: readonly BookLevel[],
  requestedBase: Decimal,
): Map<string, Decimal> {
  const result = new Map<string, Decimal>();
  let remaining = requestedBase;
  for (const level of bids) {
    if (remaining.lte(0)) break;
    const take = Decimal.min(remaining, level.amount);
    if (take.lte(0)) break;
    const price = level.price.toFixed();
    result.set(price, (result.get(price) ?? new Decimal(0)).plus(take));
    remaining = remaining.minus(take);
  }
  return result;
}

export function unconsumedBookLevels(input: {
  ledger: ReadonlyMap<string, Decimal>;
  venueId: string;
  symbol: string;
  side: 'asks' | 'bids';
  levels: readonly BookLevel[];
}): BookLevel[] {
  return input.levels
    .map((level) => {
      const consumed =
        input.ledger.get(sideLevelKey(input.venueId, input.symbol, input.side, level.price)) ??
        new Decimal(0);
      return { ...level, amount: Decimal.max(level.amount.minus(consumed), new Decimal(0)) };
    })
    .filter((level) => level.amount.gt(0));
}

function sideHasAvailableDepth(input: {
  ledger: ReadonlyMap<string, Decimal>;
  venueId: string;
  symbol: string;
  side: BookSide;
  levels: readonly BookLevel[];
  requiredByPrice: ReadonlyMap<string, Decimal>;
}): boolean {
  for (const [price, required] of input.requiredByPrice) {
    const level = input.levels.find((entry) => entry.price.toFixed() === price);
    if (level === undefined) return false;
    const highWater = input.ledger.get(
      sideLevelKey(input.venueId, input.symbol, input.side, level.price),
    );
    const fresh = level.amount.minus(highWater ?? new Decimal(0));
    if (fresh.lt(required)) return false;
  }
  return true;
}

function recordSideConsumption(input: {
  ledger: Map<string, Decimal>;
  venueId: string;
  symbol: string;
  side: BookSide;
  levels: readonly BookLevel[];
  consumedByPrice: ReadonlyMap<string, Decimal>;
}): void {
  for (const price of input.consumedByPrice.keys()) {
    const level = input.levels.find((entry) => entry.price.toFixed() === price);
    if (level === undefined) continue;
    const key = sideLevelKey(input.venueId, input.symbol, input.side, level.price);
    const previous = input.ledger.get(key);
    if (previous === undefined || level.amount.gt(previous)) input.ledger.set(key, level.amount);
  }
}

function serializeVenueState(
  state: VenueState,
  markPrice: Decimal | null,
): Record<string, number | string | boolean | null> {
  return {
    usdtUsd: numberJson(state.usdt),
    baseQty: decimalJson(state.base),
    lastMidPrice: markPrice === null ? null : numberJson(markPrice),
    baseValueUsd: markPrice === null ? null : numberJson(state.base.mul(markPrice)),
    markKnown: markPrice !== null,
  };
}

function asNumberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function evaluateStrictReadiness(
  train: SplitResult,
  test: SplitResult,
  feeCurrencyVerified: boolean,
  assetIdentityVerified: boolean,
): Record<string, unknown> {
  const trainPnl = asNumberOrNull(train.liquidation.strategyPnlUsd);
  const testPnl = asNumberOrNull(test.liquidation.strategyPnlUsd);
  const testBuyHold = asNumberOrNull(test.buyHold.liquidationPnlUsd);
  const trainBuyHold = asNumberOrNull(train.buyHold.liquidationPnlUsd);
  const trainPositive =
    trainPnl !== null && trainBuyHold !== null && trainPnl > 0 && trainPnl > trainBuyHold;
  const unknownFree =
    train.unknown.length === 0 &&
    test.unknown.length === 0 &&
    trainPnl !== null &&
    testPnl !== null &&
    testBuyHold !== null &&
    train.buyHold.complete === true &&
    test.buyHold.complete === true &&
    trainPositive;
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
  if (!trainPositive) reasons.push('train_not_positive_or_below_buyhold');
  if (!durationsReady) reasons.push('split_duration_below_min');
  if (!unknownFree) reasons.push('unknown_present');
  if (!nonNegativeBalances) reasons.push('negative_balance_present');
  if (!feeCurrencyVerified) reasons.push('fee_currency_unverified');
  if (!assetIdentityVerified) reasons.push('asset_identity_unverified');
  if (!testPnlPositive) reasons.push('test_pnl_not_positive');
  if (!testBeatsBuyHold) reasons.push('test_not_better_than_buyhold_liquidation');
  const strictReady = reasons.length === 0;
  const strictPositiveReturn = strictReady && testPnlPositive && testBeatsBuyHold;
  return {
    strictReady,
    strictPositiveReturn,
    checks: {
      sampleReady,
      twoWayTrain,
      twoWayTest,
      trainPositive,
      durationsReady,
      unknownFree,
      nonNegativeBalances,
      feeCurrencyVerified,
      assetIdentityVerified,
      testPnlPositive,
      testBeatsBuyHold,
      trainPnlUsd: trainPnl,
      testPnlUsd: testPnl,
      trainBuyHoldLiquidationPnlUsd: trainBuyHold,
      testBuyHoldLiquidationPnlUsd: testBuyHold,
    },
    reasons,
  };
}

function runSplit(input: {
  name: SplitName;
  triggerBooks: readonly TickBook[];
  windowStartAt?: number;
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
  const initialAt = input.initialAt ?? input.triggerBooks[0]?.fetchedAt ?? 0;
  const startAt = input.windowStartAt ?? initialAt;
  const endAt =
    input.endAt ?? input.triggerBooks[input.triggerBooks.length - 1]?.fetchedAt ?? startAt;
  const rejections = emptyRejections();
  const unknown: string[] = [];
  const states = new Map<string, VenueState>();
  const sideConsumption = new Map<string, Decimal>();
  const initial: Record<string, Record<string, number | string | boolean>> = {};
  let initialNav = new Decimal(0);
  let actualSeedSpendTotal = new Decimal(0);
  const seedFeeStats = new Map<
    string,
    { buyFeeUsd: Decimal; buyFeeBase: Decimal; buyVolumeUsd: Decimal }
  >();
  for (const venueId of input.venues) {
    seedFeeStats.set(venueId, {
      buyFeeUsd: new Decimal(0),
      buyFeeBase: new Decimal(0),
      buyVolumeUsd: new Decimal(0),
    });
  }

  for (const venueId of input.venues) {
    const venueBooks = input.booksByVenue.get(venueId) ?? [];
    const initialBook = freshBookAtOrBefore(venueBooks, initialAt, input.maxBookAgeMs);
    if (initialBook.status !== 'fresh' || initialBook.book === null) {
      unknown.push(`missing_initial_book:${venueId}`);
      continue;
    }
    const markBook = initialBook.book;
    const mark = midPrice(markBook);
    if (mark.lte(0)) {
      unknown.push(`invalid_initial_mark:${venueId}`);
      continue;
    }
    const feeBps = input.fees[venueId] ?? new Decimal(0);
    const availableSeedCashUsd = input.initialUsdt.plus(input.initialBaseUsd);
    const buildQuoteBudget = input.initialBaseUsd;
    const constraint = input.constraints.get(venueId)!;
    const seedPlan = planOrdinarySpotSeed({
      asks: markBook.asks,
      bids: markBook.bids,
      buyConstraint: constraint,
      sellConstraint: constraint,
      buyFeeBps: feeBps,
      sellFeeBps: feeBps,
      availableCashUsd: availableSeedCashUsd,
      targetQuoteBudgetUsd: buildQuoteBudget,
    });
    if (!seedPlan.ok) {
      if (seedPlan.reason === 'target_budget_below_minimum_legal_inventory') {
        unknown.push(`initial_inventory_budget_below_legal_minimum:${venueId}`);
      } else if (seedPlan.reason === 'insufficient_initial_cash') {
        unknown.push(`insufficient_initial_cash:${venueId}`);
      } else if (seedPlan.reason === 'insufficient_initial_buy_depth') {
        unknown.push(`insufficient_initial_depth:${venueId}`);
      } else {
        unknown.push(`initial_inventory_not_liquidatable:${venueId}`);
      }
      continue;
    }
    const seed = seedPlan.seed;
    const actualSeedSpendUsd = seed.quoteSpentUsd;
    const startingCashUsd = input.initialUsdt.plus(actualSeedSpendUsd);
    const baseQty = seed.netBaseQty;
    const seedAskConsumption = allocateAskConsumption(
      markBook.asks,
      seed.grossBaseQty,
      seed.quoteSpentUsd,
    );
    recordSideConsumption({
      ledger: sideConsumption,
      venueId,
      symbol: markBook.unifiedSymbol,
      side: 'asks',
      levels: markBook.asks,
      consumedByPrice: seedAskConsumption,
    });
    const cashAfterBuild = startingCashUsd.minus(actualSeedSpendUsd);
    const seedStats = seedFeeStats.get(venueId)!;
    seedStats.buyFeeUsd = seedStats.buyFeeUsd.plus(seed.buyFeeValueUsd);
    seedStats.buyFeeBase = seedStats.buyFeeBase.plus(seed.buyFeeBaseQty);
    seedStats.buyVolumeUsd = seedStats.buyVolumeUsd.plus(seed.quoteSpentUsd);
    const state: VenueState = {
      usdt: cashAfterBuild,
      initialUsdtAfterBuild: cashAfterBuild,
      seedActualSpendUsd: actualSeedSpendUsd,
      seedTargetBudgetUsd: buildQuoteBudget,
      base: baseQty,
      initialBaseQty: baseQty,
      initialMarkPrice: mark,
      lastMid: mark,
      minUsdt: cashAfterBuild,
      minBase: baseQty,
    };
    states.set(venueId, state);
    initialNav = initialNav.plus(startingCashUsd);
    actualSeedSpendTotal = actualSeedSpendTotal.plus(actualSeedSpendUsd);
    initial[venueId] = {
      buildBookReceivedAt: markBook.fetchedAt,
      startingCashUsd: numberJson(startingCashUsd),
      availableSeedCashUsd: numberJson(availableSeedCashUsd),
      buildActualSeedSpendUsd: numberJson(actualSeedSpendUsd),
      buildTargetBudgetUsd: numberJson(seed.targetQuoteBudgetUsd),
      buildTargetBudgetBaseQty: decimalJson(seed.targetBudgetBaseQty),
      buildBudgetDifferenceUsd: numberJson(seed.quoteBudgetDifferenceUsd),
      buildBudgetOverrunUsd: numberJson(seed.quoteBudgetOverrunUsd),
      buildBudgetUnderfillUsd: numberJson(seed.quoteBudgetUnderfillUsd),
      buildGrossBaseQty: decimalJson(seed.grossBaseQty),
      buildBuyFeeBaseQty: decimalJson(seed.buyFeeBaseQty),
      buildNetBaseQty: decimalJson(seed.netBaseQty),
      buildSellableBaseQty: decimalJson(seed.sellableBaseQty),
      buildUnsellableBaseQty: decimalJson(seed.unsellableBaseQty),
      buildMinimumSellableBaseQty: decimalJson(seed.minimumSellableBaseQty),
      buildMinimumGrossBaseQty: decimalJson(seed.minimumGrossBaseQty),
      buildMinimumQuoteUsd: numberJson(seed.minimumBuildQuoteUsd),
      buildInitialSellGrossQuoteUsd: numberJson(seed.initialSellGrossQuoteUsd),
      buildInitialSellNetQuoteUsd: numberJson(seed.initialSellNetQuoteUsd),
      buildFeeValueUsd: numberJson(seed.buyFeeValueUsd),
      buildFeeBps: numberJson(feeBps),
      buildQuoteSpentUsd: numberJson(seed.quoteSpentUsd),
      buildFeeUsd: numberJson(seed.buyFeeValueUsd),
      seedPartial: seed.partial,
      seedPartialReasons: seed.partialReasons.join('|'),
      usdtUsd: numberJson(cashAfterBuild),
      baseQty: decimalJson(baseQty),
      baseMarkPrice: numberJson(mark),
      cashCostUsd: numberJson(seed.quoteSpentUsd),
      baseCostBasisUsd: numberJson(seed.quoteSpentUsd.plus(seed.buyFeeValueUsd)),
      baseCostUsd: numberJson(seed.quoteSpentUsd.plus(seed.buyFeeValueUsd)),
    };
  }
  const cashAfterInitialBuild = [...states.values()].reduce(
    (sum, state) => sum.plus(state.usdt),
    new Decimal(0),
  );
  if (!cashAfterInitialBuild.plus(actualSeedSpendTotal).eq(initialNav)) {
    throw new Error('initial NAV invariant violated: cash plus actual seed spend must equal NAV');
  }

  const trades: TradePoint[] = [];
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
      const buyConstraint = input.constraints.get(buyVenueId)!;
      const sellConstraint = input.constraints.get(sellVenueId)!;
      const planned = planOrdinarySpotMatchedFill({
        buyAsks: buyBook.asks,
        sellBids: sellBook.bids,
        buyConstraint,
        sellConstraint,
        buyFeeBps,
        sellFeeBps,
        buyCashUsd: buyState.usdt,
        sellInventoryBase: sellState.base,
        clipQuoteUsd: input.tradeNotionalUsd,
      });
      if (!planned.ok) {
        increment(rejections, rejectionReasonForMatchFailure(planned.reason));
        continue;
      }
      const plannedFill = planned.fill;
      if (!takerNetPassesThreshold(plannedFill.netBps, input.minExecutableNetBps)) {
        increment(rejections, 'actual_below_executable_net');
        continue;
      }
      const buyConsumption = allocateAskConsumption(
        buyBook.asks,
        plannedFill.grossBuyBaseQty,
        plannedFill.buyQuoteUsd,
      );
      const sellConsumption = allocateBidConsumption(sellBook.bids, plannedFill.soldBaseQty);
      if (
        !sideHasAvailableDepth({
          ledger: sideConsumption,
          venueId: buyVenueId,
          symbol: buyBook.unifiedSymbol,
          side: 'asks',
          levels: buyBook.asks,
          requiredByPrice: buyConsumption,
        }) ||
        !sideHasAvailableDepth({
          ledger: sideConsumption,
          venueId: sellVenueId,
          symbol: sellBook.unifiedSymbol,
          side: 'bids',
          levels: sellBook.bids,
          requiredByPrice: sellConsumption,
        })
      ) {
        increment(rejections, 'duplicate_execution_opportunity');
        continue;
      }
      buyState.usdt = buyState.usdt.minus(plannedFill.buyQuoteUsd);
      buyState.base = buyState.base.plus(plannedFill.netBuyBaseQty);
      sellState.usdt = sellState.usdt.plus(plannedFill.sellNetQuoteUsd);
      sellState.base = sellState.base.minus(plannedFill.soldBaseQty);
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
            `buyQuote=${plannedFill.buyQuoteUsd.toFixed()}`,
            `buyGrossBase=${plannedFill.grossBuyBaseQty.toFixed()}`,
            `buyFeeBase=${plannedFill.buyFeeBaseQty.toFixed()}`,
            `buyNetBase=${plannedFill.netBuyBaseQty.toFixed()}`,
            `sellBase=${plannedFill.soldBaseQty.toFixed()}`,
            `sellQuote=${plannedFill.sellGrossQuoteUsd.toFixed()}`,
            `sellFee=${plannedFill.sellFeeQuoteUsd.toFixed()}`,
          ].join(' '),
        );
      }
      if (buyState.usdt.lt(buyState.minUsdt)) buyState.minUsdt = buyState.usdt;
      if (buyState.base.lt(buyState.minBase)) buyState.minBase = buyState.base;
      if (sellState.usdt.lt(sellState.minUsdt)) sellState.minUsdt = sellState.usdt;
      if (sellState.base.lt(sellState.minBase)) sellState.minBase = sellState.base;
      recordSideConsumption({
        ledger: sideConsumption,
        venueId: buyVenueId,
        symbol: buyBook.unifiedSymbol,
        side: 'asks',
        levels: buyBook.asks,
        consumedByPrice: buyConsumption,
      });
      recordSideConsumption({
        ledger: sideConsumption,
        venueId: sellVenueId,
        symbol: sellBook.unifiedSymbol,
        side: 'bids',
        levels: sellBook.bids,
        consumedByPrice: sellConsumption,
      });
      buyState.lastMid = midPrice(buyBook);
      sellState.lastMid = midPrice(sellBook);
      cumulativeCashFlow = cumulativeCashFlow.plus(plannedFill.cashFlowUsd);
      let equityPnl = new Decimal(0);
      let equityKnown = true;
      for (const [venueId, state] of states) {
        const mark = freshBookAtOrBefore(
          input.booksByVenue.get(venueId) ?? [],
          executionAt,
          input.maxBookAgeMs,
        );
        if (mark.status !== 'fresh' || mark.book === null) {
          unknown.push(`missing_equity_mark:${venueId}:${executionAt}`);
          equityKnown = false;
          continue;
        }
        state.lastMid = midPrice(mark.book);
        equityPnl = equityPnl.plus(state.usdt).plus(state.base.mul(state.lastMid));
      }
      equityPnl = equityPnl.minus(initialNav);
      if (!equityKnown) unknown.push(`unknown_equity_pnl:${executionAt}`);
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
        actualNetBps: plannedFill.netBps,
        baseAmount: plannedFill.soldBaseQty,
        soldBaseAmount: plannedFill.soldBaseQty,
        grossBuyBaseAmount: plannedFill.grossBuyBaseQty,
        buyFeeBaseAmount: plannedFill.buyFeeBaseQty,
        netBuyBaseAmount: plannedFill.netBuyBaseQty,
        buyFeeBps,
        sellFeeBps,
        buyQuoteUsd: plannedFill.buyQuoteUsd,
        buyFeeUsd: plannedFill.buyFeeValueUsd,
        sellQuoteUsd: plannedFill.sellGrossQuoteUsd,
        sellFeeUsd: plannedFill.sellFeeQuoteUsd,
        cashFlowUsd: plannedFill.cashFlowUsd,
        cumulativeCashFlowUsd: cumulativeCashFlow,
        equityPnlUsd: equityKnown ? equityPnl : null,
        buyBookReceivedAt: buyBook.fetchedAt,
        sellBookReceivedAt: sellBook.fetchedAt,
        buyBookAgeMs: selected.selection.buyBookAgeMs,
        sellBookAgeMs: selected.selection.sellBookAgeMs,
        bookGapMs: selected.selection.gapMs,
        partial: plannedFill.partial,
        partialReasons: plannedFill.partialReasons,
        buyLevelsConsumed: plannedFill.buyLevelsConsumed,
        sellLevelsConsumed: plannedFill.sellLevelsConsumed,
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

  const finalBeforeLiquidation: Record<
    string,
    Record<string, number | string | boolean | null>
  > = {};
  let totalBaseBeforeLiquidation = new Decimal(0);
  let markPnl = new Decimal(0);
  let terminalMarksComplete = true;
  for (const venueId of input.venues) {
    const state = states.get(venueId);
    if (state === undefined) {
      terminalMarksComplete = false;
      continue;
    }
    const terminalMark = freshBookAtOrBefore(
      input.booksByVenue.get(venueId) ?? [],
      endAt,
      input.maxBookAgeMs,
    );
    const terminalMarkPrice =
      terminalMark.status === 'fresh' && terminalMark.book !== null
        ? midPrice(terminalMark.book)
        : null;
    if (terminalMarkPrice === null) {
      terminalMarksComplete = false;
      unknown.push(`missing_final_mark:${venueId}`);
    } else {
      state.lastMid = terminalMarkPrice;
    }
    finalBeforeLiquidation[venueId] = serializeVenueState(state, terminalMarkPrice);
    totalBaseBeforeLiquidation = totalBaseBeforeLiquidation.plus(state.base);
    if (terminalMarkPrice !== null)
      markPnl = markPnl.plus(state.usdt).plus(state.base.mul(terminalMarkPrice));
  }
  markPnl = markPnl.minus(initialNav);

  const liquidationVenues: Record<string, unknown> = {};
  let liquidationComplete = true;
  let totalLiquidationProceeds = new Decimal(0);
  let totalLiquidationFees = new Decimal(0);
  let totalResidualBase = new Decimal(0);
  const liquidationFeeByVenue = new Map<string, Decimal>(
    input.venues.map((venueId) => [venueId, new Decimal(0)]),
  );
  for (const venueId of input.venues) {
    const state = states.get(venueId);
    const stateRecord: Record<string, unknown> = {};
    if (state === undefined) {
      liquidationComplete = false;
      stateRecord.unknown = `missing_initial_state:${venueId}`;
      liquidationVenues[venueId] = stateRecord;
      continue;
    }
    const terminalBook = freshBookAtOrBefore(
      input.booksByVenue.get(venueId) ?? [],
      endAt,
      input.maxBookAgeMs,
    );
    if (terminalBook.status !== 'fresh' || terminalBook.book === null) {
      liquidationComplete = false;
      unknown.push(`missing_final_book:${venueId}`);
      stateRecord.unknown = 'missing_final_book';
      liquidationVenues[venueId] = stateRecord;
      totalResidualBase = totalResidualBase.plus(state.base);
      continue;
    }
    const finalBook = terminalBook.book;
    const preBase = state.base;
    if (preBase.lt(0)) unknown.push(`negative_terminal_base:${venueId}`);
    const terminal = liquidateTakerTerminalInventory({
      cashUsd: state.usdt,
      baseQty: preBase,
      bids: unconsumedBookLevels({
        ledger: sideConsumption,
        venueId,
        symbol: finalBook.unifiedSymbol,
        side: 'bids',
        levels: finalBook.bids,
      }),
      constraint: input.constraints.get(venueId)!,
      feeBps: input.fees[venueId] ?? new Decimal(0),
    });
    state.base = terminal.residualBaseQty;
    state.usdt = terminal.cashAfterUsd;
    totalResidualBase = totalResidualBase.plus(terminal.residualBaseQty);
    totalLiquidationProceeds = totalLiquidationProceeds.plus(terminal.grossProceedsUsd);
    totalLiquidationFees = totalLiquidationFees.plus(terminal.feeUsd);
    liquidationFeeByVenue.set(venueId, liquidationFeeByVenue.get(venueId)!.plus(terminal.feeUsd));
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
    startingCashUsd: decimalJson(initialNav),
    actualSeedSpendUsd: decimalJson(actualSeedSpendTotal),
    cashAfterInitialBuildUsd: decimalJson(cashAfterInitialBuild),
    initialNavUsd: decimalJson(initialNav),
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
    const terminalBook = freshBookAtOrBefore(
      input.booksByVenue.get(venueId) ?? [],
      endAt,
      input.maxBookAgeMs,
    );
    if (terminalBook.status !== 'fresh' || terminalBook.book === null) {
      buyHoldComplete = false;
      unknown.push(`missing_final_mark:${venueId}`);
      venue.unknown = 'missing_final_mark';
      buyHoldResidualBase = buyHoldResidualBase.plus(state.initialBaseQty);
      buyHoldVenues[venueId] = venue;
      continue;
    }
    const finalBook = terminalBook.book;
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
    venue.initialCashUsd = numberJson(state.initialUsdtAfterBuild);
    venue.actualSeedSpendUsd = numberJson(state.seedActualSpendUsd);
    venue.seedBudgetUsd = numberJson(state.seedTargetBudgetUsd);
    venue.initialBaseMarkValueUsd = numberJson(state.initialBaseQty.mul(state.initialMarkPrice));
    venue.initialNavUsd = numberJson(
      state.initialUsdtAfterBuild.plus(state.initialBaseQty.mul(state.initialMarkPrice)),
    );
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
    {
      seedBuyFeeUsd: Decimal;
      seedBuyFeeBase: Decimal;
      seedBuyVolumeUsd: Decimal;
      tradeBuyFeeUsd: Decimal;
      tradeBuyVolumeUsd: Decimal;
      sellFeeUsd: Decimal;
      sellVolumeUsd: Decimal;
      liquidationFeeUsd: Decimal;
    }
  >();
  for (const venueId of input.venues) {
    const seed = seedFeeStats.get(venueId)!;
    feeStats.set(venueId, {
      seedBuyFeeUsd: seed.buyFeeUsd,
      seedBuyFeeBase: seed.buyFeeBase,
      seedBuyVolumeUsd: seed.buyVolumeUsd,
      tradeBuyFeeUsd: new Decimal(0),
      tradeBuyVolumeUsd: new Decimal(0),
      sellFeeUsd: new Decimal(0),
      sellVolumeUsd: new Decimal(0),
      liquidationFeeUsd: liquidationFeeByVenue.get(venueId) ?? new Decimal(0),
    });
  }
  for (const trade of trades) {
    const buy = feeStats.get(trade.buyVenueId)!;
    buy.tradeBuyFeeUsd = buy.tradeBuyFeeUsd.plus(trade.buyFeeUsd);
    buy.tradeBuyVolumeUsd = buy.tradeBuyVolumeUsd.plus(trade.buyQuoteUsd);
    const sell = feeStats.get(trade.sellVenueId)!;
    sell.sellFeeUsd = sell.sellFeeUsd.plus(trade.sellFeeUsd);
    sell.sellVolumeUsd = sell.sellVolumeUsd.plus(trade.sellQuoteUsd);
  }
  const feeSummary = {
    accounting: 'base_buy_fee_valued_at_actual_buy_price_plus_quote_sell_fee',
    byVenue: Object.fromEntries(
      input.venues.map((venueId) => {
        const stats = feeStats.get(venueId)!;
        const buyFeeUsd = stats.seedBuyFeeUsd.plus(stats.tradeBuyFeeUsd);
        const buyVolumeUsd = stats.seedBuyVolumeUsd.plus(stats.tradeBuyVolumeUsd);
        return [
          venueId,
          {
            takerBps: numberJson(input.fees[venueId] ?? new Decimal(0)),
            seedBuyFeeUsd: numberJson(stats.seedBuyFeeUsd),
            seedBuyFeeBaseQty: decimalJson(stats.seedBuyFeeBase),
            tradeBuyFeeUsd: numberJson(stats.tradeBuyFeeUsd),
            buyVolumeUsd: numberJson(buyVolumeUsd),
            sellVolumeUsd: numberJson(stats.sellVolumeUsd),
            buyFeeUsd: numberJson(buyFeeUsd),
            sellFeeUsd: numberJson(stats.sellFeeUsd),
            liquidationFeeUsd: numberJson(stats.liquidationFeeUsd),
            totalFeeUsd: numberJson(buyFeeUsd.plus(stats.sellFeeUsd).plus(stats.liquidationFeeUsd)),
          },
        ];
      }),
    ),
    totalFeeUsd: numberJson(
      [...feeStats.values()].reduce(
        (sum, stats) =>
          sum
            .plus(stats.seedBuyFeeUsd)
            .plus(stats.tradeBuyFeeUsd)
            .plus(stats.sellFeeUsd)
            .plus(stats.liquidationFeeUsd),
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
      twoLegFilledOrders: trades.filter((trade) => trade.partial === false).length,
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
    terminalMarksComplete,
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
      terminalMarkStatus: terminalMarksComplete ? 'COMPLETE' : 'MISSING_OR_STALE',
      markToMarketPnlUsd: terminalMarksComplete ? numberJson(markPnl) : null,
      strategyPnlUsd: strategyLiquidationPnl === null ? null : numberJson(strategyLiquidationPnl),
      complete: liquidationComplete,
    },
    curve: (() => {
      const curve = buildTakerNetValueCurve([
        { at: startAt, equityPnlUsd: new Decimal(0) },
        ...trades.flatMap((trade) =>
          trade.equityPnlUsd === null ? [] : [{ at: trade.at, equityPnlUsd: trade.equityPnlUsd }],
        ),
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
    trade.soldBaseAmount.toFixed(10),
    trade.grossBuyBaseAmount.toFixed(10),
    trade.buyFeeBaseAmount.toFixed(10),
    trade.netBuyBaseAmount.toFixed(10),
    trade.buyFeeBps.toFixed(6),
    trade.sellFeeBps.toFixed(6),
    trade.buyQuoteUsd.toFixed(10),
    trade.buyFeeUsd.toFixed(10),
    trade.sellQuoteUsd.toFixed(10),
    trade.sellFeeUsd.toFixed(10),
    trade.cashFlowUsd.toFixed(10),
    trade.cumulativeCashFlowUsd.toFixed(10),
    trade.equityPnlUsd === null ? 'UNKNOWN' : trade.equityPnlUsd.toFixed(10),
    '',
    '',
  ].join(',');
}

function terminalCsvRow(split: SplitResult): string {
  const liquidation = split.liquidation as Record<string, unknown>;
  const buyHold = split.buyHold as Record<string, unknown>;
  return [
    split.name,
    'terminal_liquidation',
    split.endAt,
    ...Array.from({ length: 11 }, () => ''),
    String(liquidation.totalBaseBefore),
    '',
    '',
    '',
    '',
    '',
    '',
    '',
    '',
    String(liquidation.totalGrossProceedsUsd),
    String(liquidation.totalFeesUsd),
    '',
    '',
    liquidation.strategyPnlUsd === null ? 'UNKNOWN' : String(liquidation.strategyPnlUsd),
    String(split.initialNavUsd),
    buyHold.liquidationPnlUsd === null ? 'UNKNOWN' : String(buyHold.liquidationPnlUsd),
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
  const feeCurrencyPolicyRaw = arg('--fee-currency-policy', 'received_asset');
  if (feeCurrencyPolicyRaw !== 'received_asset' && feeCurrencyPolicyRaw !== 'unknown') {
    throw new Error('--fee-currency-policy must be received_asset or unknown');
  }
  const feeCurrencyPolicy: SpotFeeCurrencyPolicy = feeCurrencyPolicyRaw;

  const feeEvidencePathRaw = arg('--fee-evidence', '');
  const feeEvidencePath = feeEvidencePathRaw === '' ? undefined : resolve(feeEvidencePathRaw);
  const metadataPath = resolve(arg('--market-metadata', 'data/backtests/dislocation-markets.json'));
  const metadataDocument = JSON.parse(
    readFileSync(metadataPath, 'utf8').replace(/^\uFEFF/, ''),
  ) as unknown;
  const assetIdentity = inspectReplayAssetIdentity(metadataDocument, venues, symbol);
  const metadata = parseMarketMetadataBundle(metadataDocument, venues, [symbol]);
  const constraints = new Map<string, TakerOrderConstraint>();
  const normalizedMarkets = new Map<string, ReturnType<typeof canonicalMarketForEvaluation>>();
  const rawMarkets = new Map<string, MarketMetadata>();
  for (const venueId of venues) {
    const market = metadata.get(makerMarketKey(venueId, symbol));
    if (market === undefined) {
      throw new Error(
        `missing market metadata: ${venueId} ${symbol}; capture current public metadata first`,
      );
    }
    if (market.quote.trim().toUpperCase() !== 'USDT')
      throw new Error(`USDT quote is required: ${market.quote}`);
    rawMarkets.set(venueId, market);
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
  const allBooks = asTickBooks(data.books).map((book) => {
    const market = rawMarkets.get(book.venueId)!;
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
  const firstAt = allBooks[0]?.fetchedAt ?? null;
  const lastAt = allBooks[allBooks.length - 1]?.fetchedAt ?? null;
  const snapshotStartRaw = arg('--snapshot-start', '');
  const snapshotEndRaw = arg('--snapshot-end', '');
  const snapshotStartValue = snapshotStartRaw === '' ? firstAt : Number(snapshotStartRaw);
  const snapshotEndValue = snapshotEndRaw === '' ? lastAt : Number(snapshotEndRaw);
  const cutoffOverrideRaw = arg('--cutoff-at', '');
  if (
    typeof snapshotStartValue !== 'number' ||
    typeof snapshotEndValue !== 'number' ||
    !Number.isInteger(snapshotStartValue) ||
    !Number.isInteger(snapshotEndValue)
  )
    throw new Error(
      '--snapshot-start and --snapshot-end must be integer Unix milliseconds when no books are available',
    );
  const snapshotStart = snapshotStartValue;
  const snapshotEnd = snapshotEndValue;
  if (snapshotStart >= snapshotEnd)
    throw new Error(
      `requested snapshot must be an ordered interval: start=${snapshotStart} end=${snapshotEnd} cutoff=${cutoffOverrideRaw} last=${lastAt}`,
    );
  const cutoffAt =
    cutoffOverrideRaw === ''
      ? snapshotStart + Math.floor((snapshotEnd - snapshotStart) * trainFraction)
      : Number(cutoffOverrideRaw);
  if (!Number.isInteger(cutoffAt) || cutoffAt <= snapshotStart || cutoffAt > snapshotEnd)
    throw new Error('--cutoff-at must be inside the snapshot interval');
  const firstBookInRange = (venueId: string, startAt: number, endBefore: number): number | null => {
    const book = booksByVenue
      .get(venueId)
      ?.find((entry) => entry.fetchedAt >= startAt && entry.fetchedAt < endBefore);
    return book?.fetchedAt ?? null;
  };
  const firstInitialBooks = venues.map((venueId) =>
    firstBookInRange(venueId, snapshotStart, cutoffAt),
  );
  const trainInitialAt = firstInitialBooks.every((at) => at !== null)
    ? Math.max(...(firstInitialBooks as number[]))
    : snapshotStart;
  const continuousInitialBooks = venues.map((venueId) =>
    firstBookInRange(venueId, snapshotStart, snapshotEnd),
  );
  const continuousInitialAt = continuousInitialBooks.every((at) => at !== null)
    ? Math.max(...(continuousInitialBooks as number[]))
    : snapshotStart;
  const trainBooks = allBooks.filter(
    (book) => book.fetchedAt > trainInitialAt && book.fetchedAt < cutoffAt,
  );
  const testBooks = allBooks.filter(
    (book) => book.fetchedAt > cutoffAt && book.fetchedAt <= snapshotEnd,
  );
  const continuousBooks = allBooks.filter(
    (book) => book.fetchedAt > continuousInitialAt && book.fetchedAt <= snapshotEnd,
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
    windowStartAt: snapshotStart,
    initialAt: trainInitialAt,
    endAt: cutoffAt,
  });
  const test = runSplit({
    ...common,
    name: 'test',
    triggerBooks: testBooks,
    windowStartAt: cutoffAt,
    initialAt: cutoffAt,
    endAt: snapshotEnd,
  });
  const continuous = runSplit({
    ...common,
    name: 'continuous',
    triggerBooks: continuousBooks,
    windowStartAt: snapshotStart,
    initialAt: continuousInitialAt,
    endAt: snapshotEnd,
    labelCutoffAt: cutoffAt,
  });

  const feeVerification = verifyOrdinarySpotReceivedAssetFeeModel({
    venues,
    feesBps: fees,
    feeCurrencyPolicy,
    ...(feeEvidencePath === undefined ? {} : { evidencePath: feeEvidencePath }),
  });
  const assetIdentityVerified = assetIdentity.verified;
  const feeCurrencyVerified = feeVerification.strictEligible;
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
    assetIdentity,
    feeModel: buildOrdinarySpotFeeModelPayload({
      venues,
      feesBps: fees,
      feeCurrencyPolicy,
      ...(feeEvidencePath === undefined ? {} : { evidencePath: feeEvidencePath }),
    }),
    latencyMs,
    maxBookAgeMs,
    trainFraction,
    initialBalances: {
      perVenueUsdtUsd: numberJson(initialUsdt),
      perVenueBaseBudgetUsd: numberJson(initialBaseUsd),
      perVenueTargetNavUsd: numberJson(initialUsdt.plus(initialBaseUsd)),
      portfolioTargetNavUsd: numberJson(initialUsdt.plus(initialBaseUsd).mul(venues.length)),
      seedBudgetIsActualInvestment: false,
      initialNavPolicy: 'per_venue_initial_usdt_plus_actual_seed_quote_spend',
      actualInitialNavBySplit: {
        train: train.initialNavUsd,
        test: test.initialNavUsd,
        continuous: continuous.initialNavUsd,
      },
      actualSeedSpendBySplit: {
        train: Number(train.cashConservation.actualSeedSpendUsd),
        test: Number(test.cashConservation.actualSeedSpendUsd),
        continuous: Number(continuous.cashConservation.actualSeedSpendUsd),
      },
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
    strict: evaluateStrictReadiness(train, test, feeCurrencyVerified, assetIdentityVerified),
    combined: {
      note: 'train and test are independent reset runs and their PnLs are not summed; continuous is the single-inventory full-sample path',
      trainInitialNavUsd: train.initialNavUsd,
      testInitialNavUsd: test.initialNavUsd,
      continuousInitialNavUsd: continuous.initialNavUsd,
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
      'Ordinary spot fees use received-asset accounting: buy fee reduces base inventory, sell fee reduces quote proceeds.',
      'Terminal liquidation and buy-hold are simulated at final book bid with quote sell fees.',
      'Gate/Bitget evidence covers ordinary spot with GT, point-card, BGB, coupon, and immediate-rebate deduction excluded; unknown venues and unmapped fee-coin aliases fail closed.',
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
    'split,event,at,buy_book_received_at,sell_book_received_at,buy_book_age_ms,sell_book_age_ms,book_gap_ms,trigger_venue,buy_venue,sell_venue,gross_signal_bps,executable_net_bps,actual_net_bps,base_amount,sold_base_amount,gross_buy_base_amount,buy_fee_base_amount,net_buy_base_amount,buy_fee_bps,sell_fee_bps,buy_quote_usd,buy_fee_usd,sell_quote_usd,sell_fee_usd,cash_flow_usd,cumulative_cash_flow_usd,equity_pnl_usd,initial_nav_usd,buyhold_liquidation_pnl_usd';
  const rows: string[] = [header];
  for (const trade of curve) rows.push(tradeCsvRow(trade));
  for (const split of [train, test]) rows.push(terminalCsvRow(split));
  writeFileSync(csvPath, `${rows.join('\n')}\n`, 'utf8');
  const continuousCsvPath = outPath.replace(/\.json$/i, '.continuous.csv');
  const continuousRows: string[] = [header];
  for (const trade of continuous.trades) continuousRows.push(tradeCsvRow(trade));
  continuousRows.push(terminalCsvRow(continuous));
  writeFileSync(continuousCsvPath, `${continuousRows.join('\n')}\n`, 'utf8');
  let evidenceSummary: Record<string, unknown> | null = null;
  const evidenceOutRaw = arg('--evidence-out', '');
  if (evidenceOutRaw !== '') {
    const runId = arg('--run-id', '').trim();
    if (runId === '') throw new Error('--run-id is required with --evidence-out');
    const identityEvidenceRaw = arg('--identity-evidence', '');
    if (identityEvidenceRaw === '') {
      throw new Error('--identity-evidence is required with --evidence-out');
    }
    if (feeEvidencePath === undefined) {
      throw new Error('--fee-evidence is required with --evidence-out');
    }

    const rootDir = resolve(arg('--evidence-root', '.'));
    const evidenceOut = resolve(evidenceOutRaw);
    const registryPath = resolve(arg('--registry', 'data/research/registry.jsonl'));
    const configPath = resolve(evidenceOut, 'config.json');
    const manifestPath = resolve(evidenceOut, 'manifest.json');
    const reportPath = resolve(evidenceOut, 'report.json');
    if (existsSync(configPath) || existsSync(manifestPath) || existsSync(reportPath)) {
      throw new Error(`research evidence output already exists: ${evidenceOut}`);
    }
    const loaderPackage = JSON.parse(
      readFileSync(resolve(rootDir, 'node_modules/tsx/package.json'), 'utf8'),
    ) as { version?: unknown };
    if (typeof loaderPackage.version !== 'string' || loaderPackage.version.trim() === '') {
      throw new Error('tsx loader version is unavailable');
    }

    const config = {
      schemaVersion: 1,
      db: dbPath,
      tradesDb: tradesDbPath,
      venues,
      symbol,
      latencyMs,
      maxBookAgeMs,
      trainFraction,
      depth: Number(arg('--depth', '20')),
      snapshot: {
        startAt: snapshotStart,
        endAt: snapshotEnd,
        cutoffAt,
      },
      initialUsdt: initialUsdt.toFixed(),
      initialBaseUsd: initialBaseUsd.toFixed(),
      tradeNotionalUsd: tradeNotionalUsd.toFixed(),
      minExecutableNetBps: minExecutableNetBps.toFixed(),
      feesBps: Object.fromEntries(venues.map((venueId) => [venueId, fees[venueId]!.toFixed()])),
      feeCurrencyPolicy,
    };
    mkdirSync(evidenceOut, { recursive: true });
    writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, {
      encoding: 'utf8',
      flag: 'wx',
    });

    const captureManifestRaw = arg('--capture-manifest', '');
    const written = writeResearchRunEvidence({
      rootDir,
      outputDir: evidenceOut,
      registryPath,
      runId,
      createdAt: new Date().toISOString(),
      snapshot: {
        booksPath: dbPath,
        tradesPath: tradesDbPath,
        metadataPath,
        ...(captureManifestRaw === '' ? {} : { captureManifestPath: resolve(captureManifestRaw) }),
        startAt: snapshotStart,
        endAt: snapshotEnd,
      },
      window: {
        trainStartAt: snapshotStart,
        trainEndAt: cutoffAt,
        testStartAt: cutoffAt,
        testEndAt: snapshotEnd,
      },
      identityEvidencePath: resolve(identityEvidenceRaw),
      feeEvidencePath,
      feeRatesBps: Object.fromEntries(venues.map((venueId) => [venueId, fees[venueId]!.toFixed()])),
      engine: buildReplayEngineIdentity({
        rootDir,
        sourcePaths: defaultReplayEngineSourcePaths(rootDir),
        entrypointPath: resolve(rootDir, 'scripts/replay-taker-inventory.ts'),
        artifactPaths: defaultReplayExecutedBuildArtifacts(rootDir),
        loaderVersion: loaderPackage.version,
      }),
      configPath,
      result: {
        verdict: replayResearchVerdict(payload.strict),
        report: payload,
      },
    });
    if (resolve(outPath) !== resolve(written.reportPath)) {
      writeFileSync(outPath, written.reportBytes);
    }
    evidenceSummary = {
      runId,
      verdict: written.manifest.verdict,
      manifest: written.manifestPath,
      report: written.reportPath,
      registry: written.registryPath,
      snapshotSha256: written.manifest.snapshot.sha256,
      executedBuildSha256: written.manifest.engine.executedBuild.sha256,
    };
  }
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
      ...(evidenceSummary === null ? {} : { evidence: evidenceSummary }),
    }),
  );
}

try {
  main();
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
