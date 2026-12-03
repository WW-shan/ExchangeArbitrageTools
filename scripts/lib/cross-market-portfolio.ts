import {
  Decimal,
  canonicalMarketForEvaluation,
  normalizeBookForMarket,
  type MarketMetadata,
} from '@arb/core';
import { makerMarketKey, type MakerQueueBook, type MakerQueueTrade } from './maker-queue.js';
import {
  buildTakerNetValueCurve,
  fitTakerQuantity,
  liquidateTakerTerminalInventory,
  requireTakerOrderConstraint,
  type TakerOrderConstraint,
} from './taker-replay-audit.js';
import {
  latestBookAtOrBefore,
  walkBuyAsks,
  type BookLevel,
  type TickBook,
} from './tick-backtest.js';
import { takerNetPassesThreshold, walkBuyBaseWithinTakerBudget } from './taker-fill-budget.js';
import {
  buildOrdinarySpotFeeModelPayload,
  ordinarySpotBuyAccounting,
  planOrdinarySpotMatchedFill,
  verifyOrdinarySpotReceivedAssetFeeModel,
  type OrdinarySpotFeeModelPayload,
  type SpotFeeCurrencyPolicy,
} from './spot-fee-model.js';

export const CROSS_MARKET_MIN_COMPLETE_TWO_LEG_FILLS = 50;
export const CROSS_MARKET_MIN_SPLIT_DURATION_MS = 30 * 60 * 1_000;

export type CrossMarketSplitName = 'train' | 'test' | 'continuous';

export interface CrossMarketPortfolioInput {
  books: readonly MakerQueueBook[];
  trades: readonly MakerQueueTrade[];
  markets: ReadonlyMap<string, MarketMetadata>;
  venues: readonly string[];
  symbols: readonly string[];
  startAt: number;
  cutoffAt: number;
  endAt: number;
  maxBookAgeMs: number;
  latencyMs?: number;
  feesBps: Readonly<Record<string, Decimal>>;
  feeCurrencyPolicy?: SpotFeeCurrencyPolicy;
  feeEvidencePath?: string;
  initialUsdtByVenue: Readonly<Record<string, Decimal>>;
  initialBaseByVenueSymbol: Readonly<Record<string, Readonly<Record<string, Decimal>>>>;
  initialBaseBudgetUsd?: Decimal;
  clipQuoteUsd: Decimal;
  minNetBps: Decimal;
}

export interface CrossMarketBalances {
  cashByVenue: Record<string, Decimal>;
  baseByVenueSymbol: Record<string, Record<string, Decimal>>;
}

export interface CrossMarketFill {
  split: CrossMarketSplitName;
  at: number;
  triggerAt: number;
  executionAt: number;
  symbol: string;
  buyVenueId: string;
  sellVenueId: string;
  quantity: Decimal;
  soldQuantity: Decimal;
  grossBuyQuantity: Decimal;
  buyFeeBaseQuantity: Decimal;
  netBuyQuantity: Decimal;
  buyFeeBps: Decimal;
  sellFeeBps: Decimal;
  buyQuoteUsd: Decimal;
  buyFeeUsd: Decimal;
  sellQuoteUsd: Decimal;
  sellFeeUsd: Decimal;
  cashFlowUsd: Decimal;
  actualNetBps: Decimal;
  cumulativeCashFlowUsd: Decimal;
  equityPnlUsd: Decimal | null;
  buyBookAt: number;
  sellBookAt: number;
  buyBookAgeMs: number;
  sellBookAgeMs: number;
  bookGapMs: number;
  buyLevelsConsumed: number;
  sellLevelsConsumed: number;
  partial: boolean;
  partialReasons: string[];
  postCashByVenue: Record<string, Decimal>;
  postBaseByVenueSymbol: Record<string, Record<string, Decimal>>;
}

export interface CrossMarketLiquidationRow {
  venueId: string;
  symbol: string;
  beforeBaseQty: Decimal;
  soldBaseQty: Decimal;
  grossProceedsUsd: Decimal;
  feeUsd: Decimal;
  residualBaseQty: Decimal;
  cashAfterUsd: Decimal;
  complete: boolean;
  reasons: string[];
}

export interface CrossMarketCurvePoint {
  at: number;
  equityPnlUsd: Decimal;
  drawdownUsd: Decimal;
}

export interface CrossMarketCurve {
  points: CrossMarketCurvePoint[];
  maxDrawdownUsd: Decimal | null;
}

export interface CrossMarketBuyHoldVenueRow {
  venueId: string;
  symbol: string;
  initialBaseQty: Decimal;
  markPriceUsd: Decimal | null;
  markValueUsd: Decimal | null;
  liquidatedBaseQty: Decimal;
  liquidationProceedsUsd: Decimal;
  liquidationFeeUsd: Decimal;
  residualBaseQty: Decimal;
  complete: boolean;
  reasons: string[];
}

export interface CrossMarketBuyHoldResult {
  initialNavUsd: Decimal | null;
  finalMarkValueUsd: Decimal | null;
  finalCashUsd: Decimal | null;
  markToMarketPnlUsd: Decimal | null;
  liquidationPnlUsd: Decimal | null;
  complete: boolean;
  residualBaseQty: Decimal;
  rows: CrossMarketBuyHoldVenueRow[];
  unknown: string[];
}

export interface CrossMarketSplitReport {
  name: CrossMarketSplitName;
  startAt: number;
  endAt: number;
  eventsEvaluated: number;
  candidatesEvaluated: number;
  fills: CrossMarketFill[];
  completeTwoLegFillCount: number;
  directionKeys: string[];
  bidirectional: boolean;
  initialBalances: CrossMarketBalances;
  entryFills: Array<{
    venueId: string;
    symbol: string;
    requestedQuoteUsd: Decimal;
    baseQty: Decimal;
    grossBaseQty: Decimal;
    buyFeeBaseQty: Decimal;
    netBaseQty: Decimal;
    feeBps: Decimal;
    quoteSpentUsd: Decimal;
    feeUsd: Decimal;
    cashAfterUsd: Decimal;
    bookAt: number;
  }>;
  finalBeforeLiquidation: CrossMarketBalances;
  minimumBalances: CrossMarketBalances;
  finalBalances: CrossMarketBalances;
  fees: {
    byVenue: Record<
      string,
      {
        seedBuyFeeUsd: Decimal;
        tradeBuyFeeUsd: Decimal;
        sellFeeUsd: Decimal;
        liquidationFeeUsd: Decimal;
        totalFeeUsd: Decimal;
      }
    >;
    buyFeeBaseQuantityByVenueSymbol: Record<string, Record<string, Decimal>>;
    totalFeeUsd: Decimal;
  };
  initialNavUsd: Decimal | null;
  finalCashUsd: Decimal;
  liquidation: {
    rows: CrossMarketLiquidationRow[];
    complete: boolean;
    totalBaseBefore: Decimal;
    totalGrossProceedsUsd: Decimal;
    totalFeesUsd: Decimal;
    residualBaseQty: Decimal;
  };
  buyHold: CrossMarketBuyHoldResult;
  cashConservation: {
    initialCashUsd: Decimal;
    fillCashFlowUsd: Decimal;
    liquidationNetProceedsUsd: Decimal;
    expectedFinalCashUsd: Decimal;
    actualFinalCashUsd: Decimal;
    differenceUsd: Decimal;
    holds: boolean;
  };
  pnlUsd: Decimal | null;
  markToMarketPnlUsd: Decimal | null;
  curve: CrossMarketCurve;
  unknown: string[];
  complete: boolean;
}

export interface CrossMarketStrictChecks {
  trainComplete: boolean;
  trainDurationAtLeast30Min: boolean;
  trainMinimumFills: boolean;
  trainBidirectional: boolean;
  trainPnlKnown: boolean;
  trainPnlPositive: boolean;
  trainBeatsBuyHold: boolean;
  testComplete: boolean;
  testDurationAtLeast30Min: boolean;
  testMinimumFills: boolean;
  testBidirectional: boolean;
  testPnlKnown: boolean;
  testPnlPositive: boolean;
  testBeatsBuyHold: boolean;
  continuousComplete: boolean;
  continuousDurationAtLeast30Min: boolean;
  continuousMinimumFills: boolean;
  continuousBidirectional: boolean;
  continuousPnlKnown: boolean;
  continuousPnlPositive: boolean;
  continuousBeatsBuyHold: boolean;
  trainCashConservation: boolean;
  testCashConservation: boolean;
  continuousCashConservation: boolean;
  nonNegativeBalances: boolean;
  frozenParametersReused: boolean;
  feeCurrencyVerified: boolean;
}

export interface CrossMarketPortfolioResult {
  venues: string[];
  symbols: string[];
  startAt: number;
  cutoffAt: number;
  endAt: number;
  maxBookAgeMs: number;
  latencyMs: number;
  feesBps: Record<string, Decimal>;
  initialUsdtByVenue: Record<string, Decimal>;
  initialBaseByVenueSymbol: Record<string, Record<string, Decimal>>;
  initialBaseBudgetUsd: Decimal;
  clipQuoteUsd: Decimal;
  minNetBps: Decimal;
  parameterSelection: {
    mode: 'fixed_ex_ante_no_test_tuning';
    candidatesEvaluated: 1;
    selectedClipQuoteUsd: Decimal;
    selectedMinNetBps: Decimal;
    testRuns: 1;
  };
  train: CrossMarketSplitReport;
  test: CrossMarketSplitReport;
  continuous: CrossMarketSplitReport;
  continuousCurve: {
    kind: 'single_inventory_full_lifecycle';
    note: string;
    points: CrossMarketCurvePoint[];
  };
  strict: {
    strictPositiveReturn: boolean;
    checks: CrossMarketStrictChecks;
    reasons: string[];
  };
  feeModel: OrdinarySpotFeeModelPayload;
  unknown: string[];
}

interface PreparedMarket {
  venueId: string;
  symbol: string;
  rawMarket: MarketMetadata;
  canonicalMarket: MarketMetadata;
  constraint: TakerOrderConstraint;
  feeBps: Decimal;
}

interface PreparedBook extends TickBook {
  exchangeSymbol: string;
}

interface CandidateFill {
  symbol: string;
  buyVenueId: string;
  sellVenueId: string;
  buyBook: PreparedBook;
  sellBook: PreparedBook;
  quantity: Decimal;
  soldQuantity: Decimal;
  grossBuyQuantity: Decimal;
  buyFeeBaseQuantity: Decimal;
  netBuyQuantity: Decimal;
  buyFeeBps: Decimal;
  sellFeeBps: Decimal;
  buyQuoteUsd: Decimal;
  buyFeeUsd: Decimal;
  sellQuoteUsd: Decimal;
  sellFeeUsd: Decimal;
  cashFlowUsd: Decimal;
  actualNetBps: Decimal;
  triggerAt: number;
  executionAt: number;
  buyLevelsConsumed: number;
  sellLevelsConsumed: number;
  buyConsumedByPrice: Map<string, Decimal>;
  sellConsumedByPrice: Map<string, Decimal>;
  partial: boolean;
  partialReasons: string[];
}

interface MutableVenueState {
  cashUsd: Decimal;
  baseBySymbol: Map<string, Decimal>;
  minCashUsd: Decimal;
  minBaseBySymbol: Map<string, Decimal>;
}

interface RawBalances {
  cashByVenue: Map<string, Decimal>;
  baseByVenueSymbol: Map<string, Map<string, Decimal>>;
}
function normalizeVenues(venues: readonly string[]): string[] {
  const normalized = [...new Set(venues.map((venue) => venue.trim().toLowerCase()))].filter(
    Boolean,
  );
  if (normalized.length === 0) throw new Error('at least one venue is required');
  return normalized.sort();
}

function normalizeSymbols(symbols: readonly string[]): string[] {
  const normalized = [...new Set(symbols.map((symbol) => symbol.trim().toUpperCase()))].filter(
    Boolean,
  );
  if (normalized.length === 0) throw new Error('at least one symbol is required');
  return normalized.sort();
}

function requireInteger(value: number, label: string, minimum = 0): number {
  if (!Number.isInteger(value) || value < minimum) {
    throw new Error(`${label} must be an integer >= ${minimum}`);
  }
  return value;
}

function requireNonNegative(value: Decimal, label: string): Decimal {
  if (!value.isFinite() || value.lt(0)) throw new Error(`${label} must be non-negative and finite`);
  return value;
}

function requirePositive(value: Decimal, label: string): Decimal {
  if (!value.isFinite() || value.lte(0)) throw new Error(`${label} must be positive and finite`);
  return value;
}

function midPrice(book: Pick<TickBook, 'bids' | 'asks'>): Decimal | null {
  const bid = book.bids[0]?.price;
  const ask = book.asks[0]?.price;
  if (bid === undefined || ask === undefined || !bid.isFinite() || !ask.isFinite()) return null;
  if (bid.lte(0) || ask.lte(0)) return null;
  return bid.plus(ask).div(2);
}

function keyFor(venueId: string, symbol: string): string {
  return makerMarketKey(venueId, symbol);
}

function copyBalances(input: RawBalances): CrossMarketBalances {
  const cashByVenue: Record<string, Decimal> = {};
  for (const [venueId, cash] of input.cashByVenue) cashByVenue[venueId] = cash;
  const baseByVenueSymbol: Record<string, Record<string, Decimal>> = {};
  for (const [venueId, bySymbol] of input.baseByVenueSymbol) {
    baseByVenueSymbol[venueId] = Object.fromEntries(bySymbol);
  }
  return { cashByVenue, baseByVenueSymbol };
}

function balancesFromState(
  venues: readonly string[],
  symbols: readonly string[],
  states: ReadonlyMap<string, MutableVenueState>,
): RawBalances {
  const cashByVenue = new Map<string, Decimal>();
  const baseByVenueSymbol = new Map<string, Map<string, Decimal>>();
  for (const venueId of venues) {
    const state = states.get(venueId)!;
    cashByVenue.set(venueId, state.cashUsd);
    baseByVenueSymbol.set(
      venueId,
      new Map(symbols.map((symbol) => [symbol, state.baseBySymbol.get(symbol) ?? new Decimal(0)])),
    );
  }
  return { cashByVenue, baseByVenueSymbol };
}

function totalNavUsd(
  cashByVenue: ReadonlyMap<string, Decimal>,
  baseByVenueSymbol: ReadonlyMap<string, ReadonlyMap<string, Decimal>>,
  prices: ReadonlyMap<string, Decimal>,
): Decimal | null {
  let nav = new Decimal(0);
  for (const cash of cashByVenue.values()) nav = nav.plus(cash);
  for (const [venueId, bySymbol] of baseByVenueSymbol) {
    for (const [symbol, qty] of bySymbol) {
      if (qty.isZero()) continue;
      const price = prices.get(keyFor(venueId, symbol));
      if (price === undefined || !price.isFinite() || price.lte(0)) return null;
      nav = nav.plus(qty.mul(price));
    }
  }
  return nav;
}

function buildPreparedMarkets(
  markets: ReadonlyMap<string, MarketMetadata>,
  venues: readonly string[],
  symbols: readonly string[],
  feesBps: Readonly<Record<string, Decimal>>,
): Map<string, PreparedMarket> {
  const prepared = new Map<string, PreparedMarket>();
  for (const venueId of venues) {
    const feeBps = feesBps[venueId];
    if (feeBps === undefined) throw new Error(`missing taker fee for venue ${venueId}`);
    requireNonNegative(feeBps, `${venueId} taker fee`);
    for (const symbol of symbols) {
      const key = keyFor(venueId, symbol);
      const rawMarket = markets.get(key);
      if (rawMarket === undefined)
        throw new Error(`missing market metadata for ${venueId} ${symbol}`);
      if (!rawMarket.active) throw new Error(`inactive market metadata for ${venueId} ${symbol}`);
      if (rawMarket.quote.trim().toUpperCase() !== 'USDT') {
        throw new Error(`only USDT-quoted markets are supported: ${venueId} ${symbol}`);
      }
      const canonicalMarket = canonicalMarketForEvaluation(rawMarket);
      prepared.set(key, {
        venueId,
        symbol,
        rawMarket,
        canonicalMarket,
        constraint: requireTakerOrderConstraint(canonicalMarket),
        feeBps,
      });
    }
  }
  return prepared;
}

function prepareBooks(
  rawBooks: readonly MakerQueueBook[],
  markets: ReadonlyMap<string, PreparedMarket>,
): PreparedBook[] {
  const books: PreparedBook[] = [];
  for (const rawBook of rawBooks) {
    const market = markets.get(keyFor(rawBook.venueId, rawBook.symbol));
    if (market === undefined) continue;
    if (String(rawBook.exchangeSymbol).trim() !== String(market.rawMarket.exchangeSymbol).trim()) {
      throw new Error(
        `book exchange symbol mismatch for ${rawBook.venueId} ${rawBook.symbol}: ${rawBook.exchangeSymbol} != ${market.rawMarket.exchangeSymbol}`,
      );
    }
    const normalized = normalizeBookForMarket(
      {
        venueId: rawBook.venueId,
        exchangeSymbol: rawBook.exchangeSymbol,
        fetchedAt: rawBook.availableAt,
        receivedAt: rawBook.availableAt,
        asks: rawBook.asks,
        bids: rawBook.bids,
        source: 'websocket',
      },
      market.rawMarket,
    );
    books.push({
      id: rawBook.id,
      venueId: rawBook.venueId,
      unifiedSymbol: rawBook.symbol,
      exchangeSymbol: rawBook.exchangeSymbol,
      fetchedAt: rawBook.availableAt,
      bids: normalized.bids,
      asks: normalized.asks,
    });
  }
  books.sort((left, right) => left.fetchedAt - right.fetchedAt || left.id - right.id);
  return books;
}

function buildBooksByKey(
  books: readonly PreparedBook[],
  venues: readonly string[],
  symbols: readonly string[],
): Map<string, PreparedBook[]> {
  const result = new Map<string, PreparedBook[]>();
  for (const venueId of venues)
    for (const symbol of symbols) result.set(keyFor(venueId, symbol), []);
  for (const book of books) result.get(keyFor(book.venueId, book.unifiedSymbol))?.push(book);
  return result;
}

function initialStates(
  venues: readonly string[],
  symbols: readonly string[],
  input: CrossMarketPortfolioInput,
  markets: ReadonlyMap<string, PreparedMarket>,
  booksByKey: ReadonlyMap<string, readonly PreparedBook[]>,
  startAt: number,
  sideConsumption: Map<string, Decimal>,
): {
  states: Map<string, MutableVenueState>;
  entryFills: CrossMarketSplitReport['entryFills'];
} {
  const states = new Map<string, MutableVenueState>();
  const entryFills: CrossMarketSplitReport['entryFills'] = [];
  const budget = input.initialBaseBudgetUsd ?? new Decimal(0);
  requireNonNegative(budget, 'initial base budget');
  for (const venueId of venues) {
    const cash = input.initialUsdtByVenue[venueId];
    if (cash === undefined) throw new Error(`missing initial USDT for venue ${venueId}`);
    requireNonNegative(cash, `${venueId} initial USDT`);
    const bySymbol = new Map<string, Decimal>();
    const minBaseBySymbol = new Map<string, Decimal>();
    for (const symbol of symbols) {
      const qty = input.initialBaseByVenueSymbol[venueId]?.[symbol] ?? new Decimal(0);
      requireNonNegative(qty, `${venueId} ${symbol} initial base`);
      if (budget.gt(0) && qty.gt(0))
        throw new Error('initialBaseBudgetUsd and initialBaseByVenueSymbol are mutually exclusive');
      bySymbol.set(symbol, qty);
      minBaseBySymbol.set(symbol, qty);
    }
    states.set(venueId, {
      cashUsd: cash,
      baseBySymbol: bySymbol,
      minCashUsd: cash,
      minBaseBySymbol,
    });
  }
  if (budget.isZero()) return { states, entryFills };
  for (const venueId of venues) {
    const state = states.get(venueId)!;
    for (const symbol of symbols) {
      const book = latestBookAtOrBefore(booksByKey.get(keyFor(venueId, symbol)) ?? [], startAt) as
        PreparedBook | undefined;
      if (book === undefined || !bookFresh(book, startAt, input.maxBookAgeMs))
        throw new Error(`missing fresh initial book: ${venueId} ${symbol}`);
      const market = markets.get(keyFor(venueId, symbol));
      if (market === undefined) throw new Error(`missing initial market: ${venueId} ${symbol}`);
      if (state.cashUsd.lt(budget)) {
        throw new Error(`insufficient shared initial cash: ${venueId} ${symbol}`);
      }
      const available = walkBuyAsks(book.asks, budget);
      if (!available.filled)
        throw new Error(`insufficient initial buy depth: ${venueId} ${symbol}`);
      const quantity = fitTakerQuantity(
        available.baseAmount,
        available.baseAmount,
        market.constraint,
        book.asks[0]!.price,
      );
      if (quantity === null)
        throw new Error(`initial buy below order constraints: ${venueId} ${symbol}`);
      const buy = walkBuyBaseWithinTakerBudget(book.asks, quantity, budget);
      if (!buy.filled || buy.baseAmount.lt(quantity))
        throw new Error(`incomplete initial buy after rounding: ${venueId} ${symbol}`);
      const buyAccounting = ordinarySpotBuyAccounting({
        grossBaseQty: buy.baseAmount,
        quoteSpentUsd: buy.quoteSpent,
        feeBps: market.feeBps,
      });
      recordSideConsumption({
        ledger: sideConsumption,
        venueId,
        symbol,
        side: 'asks',
        levels: book.asks,
        consumedByPrice: allocateAskConsumption(book.asks, buy.baseAmount, buy.quoteSpent),
      });
      state.cashUsd = state.cashUsd.minus(buy.quoteSpent);
      state.baseBySymbol.set(symbol, buyAccounting.netBaseQty);
      state.minCashUsd = Decimal.min(state.minCashUsd, state.cashUsd);
      state.minBaseBySymbol.set(symbol, buyAccounting.netBaseQty);
      entryFills.push({
        venueId,
        symbol,
        requestedQuoteUsd: budget,
        baseQty: buyAccounting.netBaseQty,
        grossBaseQty: buyAccounting.grossBaseQty,
        buyFeeBaseQty: buyAccounting.buyFeeBaseQty,
        netBaseQty: buyAccounting.netBaseQty,
        feeBps: market.feeBps,
        quoteSpentUsd: buy.quoteSpent,
        feeUsd: buyAccounting.buyFeeValueUsd,
        cashAfterUsd: state.cashUsd,
        bookAt: book.fetchedAt,
      });
    }
  }
  return { states, entryFills };
}

function minBalancesFromState(
  venues: readonly string[],
  symbols: readonly string[],
  states: ReadonlyMap<string, MutableVenueState>,
): RawBalances {
  const cashByVenue = new Map<string, Decimal>();
  const baseByVenueSymbol = new Map<string, Map<string, Decimal>>();
  for (const venueId of venues) {
    const state = states.get(venueId)!;
    cashByVenue.set(venueId, state.minCashUsd);
    baseByVenueSymbol.set(
      venueId,
      new Map(
        symbols.map((symbol) => [symbol, state.minBaseBySymbol.get(symbol) ?? new Decimal(0)]),
      ),
    );
  }
  return { cashByVenue, baseByVenueSymbol };
}
function latestMapAt(
  booksByKey: ReadonlyMap<string, readonly PreparedBook[]>,
  venues: readonly string[],
  symbols: readonly string[],
  at: number,
): Map<string, PreparedBook> {
  const latest = new Map<string, PreparedBook>();
  for (const venueId of venues) {
    for (const symbol of symbols) {
      const key = keyFor(venueId, symbol);
      const list = booksByKey.get(key) ?? [];
      let selected: PreparedBook | undefined;
      for (const book of list) {
        if (book.fetchedAt > at) break;
        selected = book;
      }
      if (selected !== undefined) latest.set(key, selected);
    }
  }
  return latest;
}

function pricesFromLatest(
  latest: ReadonlyMap<string, PreparedBook>,
  venues: readonly string[],
  symbols: readonly string[],
  at: number,
  maxBookAgeMs: number,
): { prices: Map<string, Decimal>; unknown: string[] } {
  const prices = new Map<string, Decimal>();
  const unknown: string[] = [];
  for (const venueId of venues) {
    for (const symbol of symbols) {
      const key = keyFor(venueId, symbol);
      const book = latest.get(key);
      if (book === undefined) {
        unknown.push(`missing_mark_book:${venueId}:${symbol}`);
        continue;
      }
      if (at - book.fetchedAt > maxBookAgeMs) {
        unknown.push(`stale_mark_book:${venueId}:${symbol}`);
        continue;
      }
      const mid = midPrice(book);
      if (mid === null) {
        unknown.push(`invalid_mark_book:${venueId}:${symbol}`);
        continue;
      }
      prices.set(key, mid);
    }
  }
  return { prices, unknown };
}

function filterMarkUnknownsForHeldPositions(
  reasons: readonly string[],
  states: ReadonlyMap<string, MutableVenueState>,
  unknown: string[],
): void {
  for (const reason of reasons) {
    const [, venueId, symbol] = reason.split(':');
    if (venueId === undefined || symbol === undefined) continue;
    const qty = states.get(venueId)?.baseBySymbol.get(symbol) ?? new Decimal(0);
    if (!qty.isZero() && !unknown.includes(reason)) unknown.push(reason);
  }
}

function bookFresh(book: PreparedBook, at: number, maxBookAgeMs: number): boolean {
  return at >= book.fetchedAt && at - book.fetchedAt <= maxBookAgeMs;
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

function candidateForDirection(input: {
  symbol: string;
  buyVenueId: string;
  sellVenueId: string;
  buyBook: PreparedBook;
  sellBook: PreparedBook;
  buyConstraint: TakerOrderConstraint;
  sellConstraint: TakerOrderConstraint;
  buyFeeBps: Decimal;
  sellFeeBps: Decimal;
  buyCashUsd: Decimal;
  sellInventoryQty: Decimal;
  clipQuoteUsd: Decimal;
  at: number;
}): CandidateFill | null {
  if (input.buyBook.bids.length === 0 || input.buyBook.asks.length === 0) return null;
  if (input.sellBook.bids.length === 0 || input.sellBook.asks.length === 0) return null;
  if (input.buyCashUsd.lte(0) || input.sellInventoryQty.lte(0)) return null;
  if (input.sellBook.bids[0]!.price.lte(input.buyBook.asks[0]!.price)) return null;

  const planned = planOrdinarySpotMatchedFill({
    buyAsks: input.buyBook.asks,
    sellBids: input.sellBook.bids,
    buyConstraint: input.buyConstraint,
    sellConstraint: input.sellConstraint,
    buyFeeBps: input.buyFeeBps,
    sellFeeBps: input.sellFeeBps,
    buyCashUsd: input.buyCashUsd,
    sellInventoryBase: input.sellInventoryQty,
    clipQuoteUsd: input.clipQuoteUsd,
  });
  if (!planned.ok) return null;
  const fill = planned.fill;
  return {
    symbol: input.symbol,
    buyVenueId: input.buyVenueId,
    sellVenueId: input.sellVenueId,
    buyBook: input.buyBook,
    sellBook: input.sellBook,
    quantity: fill.soldBaseQty,
    soldQuantity: fill.soldBaseQty,
    grossBuyQuantity: fill.grossBuyBaseQty,
    buyFeeBaseQuantity: fill.buyFeeBaseQty,
    netBuyQuantity: fill.netBuyBaseQty,
    buyFeeBps: input.buyFeeBps,
    sellFeeBps: input.sellFeeBps,
    buyQuoteUsd: fill.buyQuoteUsd,
    buyFeeUsd: fill.buyFeeValueUsd,
    sellQuoteUsd: fill.sellGrossQuoteUsd,
    sellFeeUsd: fill.sellFeeQuoteUsd,
    cashFlowUsd: fill.cashFlowUsd,
    actualNetBps: fill.netBps,
    triggerAt: input.at,
    executionAt: input.at,
    buyLevelsConsumed: fill.buyLevelsConsumed,
    sellLevelsConsumed: fill.sellLevelsConsumed,
    buyConsumedByPrice: allocateAskConsumption(
      input.buyBook.asks,
      fill.grossBuyBaseQty,
      fill.buyQuoteUsd,
    ),
    sellConsumedByPrice: allocateBidConsumption(input.sellBook.bids, fill.soldBaseQty),
    partial: fill.partial,
    partialReasons: fill.partialReasons,
  };
}

function evaluateEventCandidates(input: {
  triggerAt: number;
  triggerBooks: readonly PreparedBook[];
  venues: readonly string[];
  symbols: readonly string[];
  latest: ReadonlyMap<string, PreparedBook>;
  states: ReadonlyMap<string, MutableVenueState>;
  markets: ReadonlyMap<string, PreparedMarket>;
  booksByKey: ReadonlyMap<string, readonly PreparedBook[]>;
  maxBookAgeMs: number;
  latencyMs: number;
  endAt: number;
  clipQuoteUsd: Decimal;
  minNetBps: Decimal;
  sideConsumption: ReadonlyMap<string, Decimal>;
}): CandidateFill | null {
  const signalDirections = new Map<
    string,
    { symbol: string; buyVenueId: string; sellVenueId: string }
  >();
  const addSignal = (inputSignal: {
    symbol: string;
    buyVenueId: string;
    sellVenueId: string;
    buyBook: PreparedBook;
    sellBook: PreparedBook;
  }): void => {
    if (!bookFresh(inputSignal.buyBook, input.triggerAt, input.maxBookAgeMs)) return;
    if (!bookFresh(inputSignal.sellBook, input.triggerAt, input.maxBookAgeMs)) return;
    if (
      Math.abs(inputSignal.buyBook.fetchedAt - inputSignal.sellBook.fetchedAt) > input.maxBookAgeMs
    ) {
      return;
    }
    const buyAsk = inputSignal.buyBook.asks[0]?.price;
    const sellBid = inputSignal.sellBook.bids[0]?.price;
    if (buyAsk === undefined || sellBid === undefined || buyAsk.lte(0) || sellBid.lte(buyAsk)) {
      return;
    }
    const key = `${inputSignal.symbol}|${inputSignal.buyVenueId}|${inputSignal.sellVenueId}`;
    if (!signalDirections.has(key)) {
      signalDirections.set(key, {
        symbol: inputSignal.symbol,
        buyVenueId: inputSignal.buyVenueId,
        sellVenueId: inputSignal.sellVenueId,
      });
    }
  };

  for (const triggerBook of input.triggerBooks) {
    const symbol = triggerBook.unifiedSymbol;
    if (!input.symbols.includes(symbol)) continue;
    for (const referenceVenueId of input.venues) {
      if (referenceVenueId === triggerBook.venueId) continue;
      const referenceBook = input.latest.get(keyFor(referenceVenueId, symbol));
      if (referenceBook === undefined) continue;
      addSignal({
        symbol,
        buyVenueId: triggerBook.venueId,
        sellVenueId: referenceVenueId,
        buyBook: triggerBook,
        sellBook: referenceBook,
      });
      addSignal({
        symbol,
        buyVenueId: referenceVenueId,
        sellVenueId: triggerBook.venueId,
        buyBook: referenceBook,
        sellBook: triggerBook,
      });
    }
  }

  const executionAt = input.triggerAt + input.latencyMs;
  if (executionAt > input.endAt) return null;
  const candidates: CandidateFill[] = [];
  const seenDirections = new Set<string>();
  for (const signal of signalDirections.values()) {
    const directionKey = `${signal.symbol}|${signal.buyVenueId}|${signal.sellVenueId}`;
    if (seenDirections.has(directionKey)) continue;
    seenDirections.add(directionKey);
    const buyBook = latestBookAtOrBefore(
      input.booksByKey.get(keyFor(signal.buyVenueId, signal.symbol)) ?? [],
      executionAt,
    ) as PreparedBook | undefined;
    const sellBook = latestBookAtOrBefore(
      input.booksByKey.get(keyFor(signal.sellVenueId, signal.symbol)) ?? [],
      executionAt,
    ) as PreparedBook | undefined;
    if (buyBook === undefined || sellBook === undefined) continue;
    if (!bookFresh(buyBook, executionAt, input.maxBookAgeMs)) continue;
    if (!bookFresh(sellBook, executionAt, input.maxBookAgeMs)) continue;
    if (Math.abs(buyBook.fetchedAt - sellBook.fetchedAt) > input.maxBookAgeMs) continue;
    const buyMarket = input.markets.get(keyFor(signal.buyVenueId, signal.symbol));
    const sellMarket = input.markets.get(keyFor(signal.sellVenueId, signal.symbol));
    const buyState = input.states.get(signal.buyVenueId);
    const sellState = input.states.get(signal.sellVenueId);
    if (
      buyMarket === undefined ||
      sellMarket === undefined ||
      buyState === undefined ||
      sellState === undefined
    ) {
      continue;
    }
    const candidate = candidateForDirection({
      symbol: signal.symbol,
      buyVenueId: signal.buyVenueId,
      sellVenueId: signal.sellVenueId,
      buyBook,
      sellBook,
      buyConstraint: buyMarket.constraint,
      sellConstraint: sellMarket.constraint,
      buyFeeBps: buyMarket.feeBps,
      sellFeeBps: sellMarket.feeBps,
      buyCashUsd: buyState.cashUsd,
      sellInventoryQty: sellState.baseBySymbol.get(signal.symbol) ?? new Decimal(0),
      clipQuoteUsd: input.clipQuoteUsd,
      at: executionAt,
    });
    if (candidate === null) continue;
    if (!takerNetPassesThreshold(candidate.actualNetBps, input.minNetBps)) continue;
    candidate.triggerAt = input.triggerAt;
    candidate.executionAt = executionAt;
    candidates.push(candidate);
  }
  const eligible = candidates.filter(
    (candidate) =>
      sideHasAvailableDepth({
        ledger: input.sideConsumption,
        venueId: candidate.buyVenueId,
        symbol: candidate.symbol,
        side: 'asks',
        levels: candidate.buyBook.asks,
        requiredByPrice: candidate.buyConsumedByPrice,
      }) &&
      sideHasAvailableDepth({
        ledger: input.sideConsumption,
        venueId: candidate.sellVenueId,
        symbol: candidate.symbol,
        side: 'bids',
        levels: candidate.sellBook.bids,
        requiredByPrice: candidate.sellConsumedByPrice,
      }),
  );
  eligible.sort(
    (left, right) =>
      right.actualNetBps.comparedTo(left.actualNetBps) ||
      left.symbol.localeCompare(right.symbol) ||
      left.buyVenueId.localeCompare(right.buyVenueId) ||
      left.sellVenueId.localeCompare(right.sellVenueId),
  );
  return eligible[0] ?? null;
}

function applyCandidate(candidate: CandidateFill, states: Map<string, MutableVenueState>): void {
  const buyState = states.get(candidate.buyVenueId)!;
  const sellState = states.get(candidate.sellVenueId)!;
  const sellInventory = sellState.baseBySymbol.get(candidate.symbol) ?? new Decimal(0);
  const buyDebit = candidate.buyQuoteUsd;
  const sellCredit = candidate.sellQuoteUsd.minus(candidate.sellFeeUsd);
  if (buyDebit.gt(buyState.cashUsd)) throw new Error('atomic fill blocked by shared venue cash');
  if (candidate.soldQuantity.gt(sellInventory))
    throw new Error('atomic fill blocked by coin inventory');
  if (candidate.netBuyQuantity.lt(candidate.soldQuantity)) {
    throw new Error('atomic fill sold more base than was received after the buy fee');
  }
  const nextBuyCash = buyState.cashUsd.minus(buyDebit);
  const nextSellCash = sellState.cashUsd.plus(sellCredit);
  const nextBuyBase = (buyState.baseBySymbol.get(candidate.symbol) ?? new Decimal(0)).plus(
    candidate.netBuyQuantity,
  );
  const nextSellBase = sellInventory.minus(candidate.soldQuantity);
  if (nextBuyCash.lt(0) || nextSellCash.lt(0) || nextBuyBase.lt(0) || nextSellBase.lt(0)) {
    throw new Error('inventory invariant violated: negative balance');
  }
  buyState.cashUsd = nextBuyCash;
  sellState.cashUsd = nextSellCash;
  buyState.baseBySymbol.set(candidate.symbol, nextBuyBase);
  sellState.baseBySymbol.set(candidate.symbol, nextSellBase);
  if (buyState.cashUsd.lt(buyState.minCashUsd)) buyState.minCashUsd = buyState.cashUsd;
  if (sellState.cashUsd.lt(sellState.minCashUsd)) sellState.minCashUsd = sellState.cashUsd;
  if (nextBuyBase.lt(buyState.minBaseBySymbol.get(candidate.symbol)!)) {
    buyState.minBaseBySymbol.set(candidate.symbol, nextBuyBase);
  }
  if (nextSellBase.lt(sellState.minBaseBySymbol.get(candidate.symbol)!)) {
    sellState.minBaseBySymbol.set(candidate.symbol, nextSellBase);
  }
}
function eventGroups(
  books: readonly PreparedBook[],
  startAt: number,
  endAt: number,
): Array<{ at: number; books: PreparedBook[] }> {
  const groups: Array<{ at: number; books: PreparedBook[] }> = [];
  let current: { at: number; books: PreparedBook[] } | null = null;
  for (const book of books) {
    if (book.fetchedAt <= startAt || book.fetchedAt > endAt) continue;
    if (current === null || current.at !== book.fetchedAt) {
      current = { at: book.fetchedAt, books: [] };
      groups.push(current);
    }
    current.books.push(book);
  }
  return groups;
}

function unconsumedLevels(input: {
  ledger: ReadonlyMap<string, Decimal>;
  venueId: string;
  symbol: string;
  side: BookSide;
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

function liquidatePortfolio(input: {
  endAt: number;
  venues: readonly string[];
  symbols: readonly string[];
  markets: ReadonlyMap<string, PreparedMarket>;
  latest: ReadonlyMap<string, PreparedBook>;
  states: Map<string, MutableVenueState>;
  sideConsumption: ReadonlyMap<string, Decimal>;
  maxBookAgeMs: number;
}): {
  rows: CrossMarketLiquidationRow[];
  complete: boolean;
  totalBaseBefore: Decimal;
  totalGrossProceedsUsd: Decimal;
  totalFeesUsd: Decimal;
  residualBaseQty: Decimal;
  unknown: string[];
} {
  const rows: CrossMarketLiquidationRow[] = [];
  const unknown: string[] = [];
  let complete = true;
  let totalBaseBefore = new Decimal(0);
  let totalGrossProceedsUsd = new Decimal(0);
  let totalFeesUsd = new Decimal(0);
  let residualBaseQty = new Decimal(0);
  for (const venueId of input.venues) {
    const state = input.states.get(venueId)!;
    for (const symbol of input.symbols) {
      const before = state.baseBySymbol.get(symbol) ?? new Decimal(0);
      totalBaseBefore = totalBaseBefore.plus(before);
      if (before.isZero()) {
        rows.push({
          venueId,
          symbol,
          beforeBaseQty: before,
          soldBaseQty: new Decimal(0),
          grossProceedsUsd: new Decimal(0),
          feeUsd: new Decimal(0),
          residualBaseQty: new Decimal(0),
          cashAfterUsd: state.cashUsd,
          complete: true,
          reasons: [],
        });
        continue;
      }
      const market = input.markets.get(keyFor(venueId, symbol));
      const book = input.latest.get(keyFor(venueId, symbol));
      if (market === undefined || book === undefined) {
        const reason = market === undefined ? 'missing_market_metadata' : 'missing_final_book';
        unknown.push(`${reason}:${venueId}:${symbol}`);
        complete = false;
        residualBaseQty = residualBaseQty.plus(before);
        rows.push({
          venueId,
          symbol,
          beforeBaseQty: before,
          soldBaseQty: new Decimal(0),
          grossProceedsUsd: new Decimal(0),
          feeUsd: new Decimal(0),
          residualBaseQty: before,
          cashAfterUsd: state.cashUsd,
          complete: false,
          reasons: [reason],
        });
        continue;
      }
      if (input.endAt - book.fetchedAt > input.maxBookAgeMs) {
        unknown.push(`stale_final_book:${venueId}:${symbol}`);
        complete = false;
        residualBaseQty = residualBaseQty.plus(before);
        rows.push({
          venueId,
          symbol,
          beforeBaseQty: before,
          soldBaseQty: new Decimal(0),
          grossProceedsUsd: new Decimal(0),
          feeUsd: new Decimal(0),
          residualBaseQty: before,
          cashAfterUsd: state.cashUsd,
          complete: false,
          reasons: ['stale_final_book'],
        });
        continue;
      }
      const terminal = liquidateTakerTerminalInventory({
        cashUsd: state.cashUsd,
        baseQty: before,
        bids: unconsumedLevels({
          ledger: input.sideConsumption,
          venueId,
          symbol,
          side: 'bids',
          levels: book.bids,
        }),
        constraint: market.constraint,
        feeBps: market.feeBps,
      });
      state.baseBySymbol.set(symbol, terminal.residualBaseQty);
      state.cashUsd = terminal.cashAfterUsd;
      residualBaseQty = residualBaseQty.plus(terminal.residualBaseQty);
      totalGrossProceedsUsd = totalGrossProceedsUsd.plus(terminal.grossProceedsUsd);
      totalFeesUsd = totalFeesUsd.plus(terminal.feeUsd);
      if (!terminal.complete) {
        complete = false;
        for (const reason of terminal.reasons) unknown.push(`${reason}:${venueId}:${symbol}`);
      }
      rows.push({
        venueId,
        symbol,
        beforeBaseQty: before,
        soldBaseQty: terminal.soldBaseQty,
        grossProceedsUsd: terminal.grossProceedsUsd,
        feeUsd: terminal.feeUsd,
        residualBaseQty: terminal.residualBaseQty,
        cashAfterUsd: terminal.cashAfterUsd,
        complete: terminal.complete,
        reasons: [...terminal.reasons],
      });
    }
  }
  return {
    rows,
    complete,
    totalBaseBefore,
    totalGrossProceedsUsd,
    totalFeesUsd,
    residualBaseQty,
    unknown,
  };
}

function computeBuyHold(input: {
  endAt: number;
  venues: readonly string[];
  symbols: readonly string[];
  markets: ReadonlyMap<string, PreparedMarket>;
  latest: ReadonlyMap<string, PreparedBook>;
  maxBookAgeMs: number;
  initialCashByVenue: Readonly<Record<string, Decimal>>;
  initialBaseByVenueSymbol: Readonly<Record<string, Readonly<Record<string, Decimal>>>>;
  initialNavUsd: Decimal | null;
}): CrossMarketBuyHoldResult {
  const rows: CrossMarketBuyHoldVenueRow[] = [];
  const unknown: string[] = [];
  const cash = new Map<string, Decimal>();
  let markValue = new Decimal(0);
  for (const venueId of input.venues) {
    const initialCash = input.initialCashByVenue[venueId] ?? new Decimal(0);
    cash.set(venueId, initialCash);
    markValue = markValue.plus(initialCash);
  }
  let markComplete = input.initialNavUsd !== null;
  let liquidationComplete = input.initialNavUsd !== null;
  let residualBaseQty = new Decimal(0);
  for (const venueId of input.venues) {
    for (const symbol of input.symbols) {
      const initialBase = input.initialBaseByVenueSymbol[venueId]?.[symbol] ?? new Decimal(0);
      const book = input.latest.get(keyFor(venueId, symbol));
      let markPrice: Decimal | null = null;
      let markValueUsd: Decimal | null = null;
      if (initialBase.gt(0)) {
        if (book === undefined) {
          unknown.push(`buyhold_missing_final_book:${venueId}:${symbol}`);
          markComplete = false;
        } else if (input.endAt - book.fetchedAt > input.maxBookAgeMs) {
          unknown.push(`buyhold_stale_final_book:${venueId}:${symbol}`);
          markComplete = false;
        } else {
          markPrice = midPrice(book);
          if (markPrice === null) {
            markComplete = false;
            unknown.push(`buyhold_invalid_final_mark:${venueId}:${symbol}`);
          } else {
            markValueUsd = initialBase.mul(markPrice);
            markValue = markValue.plus(markValueUsd);
          }
        }
      }
      const market = input.markets.get(keyFor(venueId, symbol));
      let soldBaseQty = new Decimal(0);
      let grossProceedsUsd = new Decimal(0);
      let feeUsd = new Decimal(0);
      let residual = initialBase;
      let terminalComplete = initialBase.isZero();
      const reasons: string[] = [];
      if (initialBase.gt(0)) {
        if (market === undefined || book === undefined) {
          liquidationComplete = false;
          residualBaseQty = residualBaseQty.plus(initialBase);
          reasons.push(market === undefined ? 'missing_market_metadata' : 'missing_final_book');
        } else if (input.endAt - book.fetchedAt > input.maxBookAgeMs || midPrice(book) === null) {
          liquidationComplete = false;
          reasons.push('stale_final_book');
          unknown.push(`buyhold_stale_final_book:${venueId}:${symbol}`);
        } else {
          const liquidation = liquidateTakerTerminalInventory({
            cashUsd: cash.get(venueId)!,
            baseQty: initialBase,
            bids: book.bids,
            constraint: market.constraint,
            feeBps: market.feeBps,
          });
          cash.set(venueId, liquidation.cashAfterUsd);
          soldBaseQty = liquidation.soldBaseQty;
          grossProceedsUsd = liquidation.grossProceedsUsd;
          feeUsd = liquidation.feeUsd;
          residual = liquidation.residualBaseQty;
          terminalComplete = liquidation.complete;
          reasons.push(...liquidation.reasons);
          residualBaseQty = residualBaseQty.plus(liquidation.residualBaseQty);
          if (!liquidation.complete) liquidationComplete = false;
        }
      } else if (book !== undefined && input.endAt - book.fetchedAt > input.maxBookAgeMs) {
        liquidationComplete = false;
        reasons.push('stale_final_book');
        unknown.push(`buyhold_stale_final_book:${venueId}:${symbol}`);
      }
      rows.push({
        venueId,
        symbol,
        initialBaseQty: initialBase,
        markPriceUsd: markPrice,
        markValueUsd,
        liquidatedBaseQty: soldBaseQty,
        liquidationProceedsUsd: grossProceedsUsd,
        liquidationFeeUsd: feeUsd,
        residualBaseQty: residual,
        complete: terminalComplete,
        reasons,
      });
    }
  }
  let finalCash: Decimal | null = input.initialNavUsd === null ? null : new Decimal(0);
  for (const value of cash.values()) finalCash = finalCash === null ? null : finalCash.plus(value);
  const finalMarkValue = markComplete && input.initialNavUsd !== null ? markValue : null;
  return {
    initialNavUsd: input.initialNavUsd,
    finalMarkValueUsd: finalMarkValue,
    finalCashUsd: liquidationComplete ? finalCash : null,
    markToMarketPnlUsd:
      finalMarkValue === null || input.initialNavUsd === null
        ? null
        : finalMarkValue.minus(input.initialNavUsd),
    liquidationPnlUsd:
      finalCash === null || input.initialNavUsd === null || !liquidationComplete
        ? null
        : finalCash.minus(input.initialNavUsd),
    complete: liquidationComplete && markComplete && unknown.length === 0,
    residualBaseQty,
    rows,
    unknown,
  };
}
function runSplit(input: {
  name: CrossMarketSplitName;
  config: CrossMarketPortfolioInput;
  venues: readonly string[];
  symbols: readonly string[];
  markets: ReadonlyMap<string, PreparedMarket>;
  books: readonly PreparedBook[];
  booksByKey: ReadonlyMap<string, readonly PreparedBook[]>;
  startAt: number;
  endAt: number;
  latencyMs: number;
}): CrossMarketSplitReport {
  const sideConsumption = new Map<string, Decimal>();
  const { states, entryFills } = initialStates(
    input.venues,
    input.symbols,
    input.config,
    input.markets,
    input.booksByKey,
    input.startAt,
    sideConsumption,
  );
  const initialRaw = balancesFromState(input.venues, input.symbols, states);
  const initialLatest = latestMapAt(input.booksByKey, input.venues, input.symbols, input.startAt);
  const initialMarks = pricesFromLatest(
    initialLatest,
    input.venues,
    input.symbols,
    input.startAt,
    input.config.maxBookAgeMs,
  );
  const unknown: string[] = [];
  filterMarkUnknownsForHeldPositions(initialMarks.unknown, states, unknown);
  const initialNav = (input.config.initialBaseBudgetUsd ?? new Decimal(0)).gt(0)
    ? Object.values(input.config.initialUsdtByVenue).reduce(
        (sum, cash) => sum.plus(cash),
        new Decimal(0),
      )
    : totalNavUsd(initialRaw.cashByVenue, initialRaw.baseByVenueSymbol, initialMarks.prices);
  const latest = new Map(initialLatest);
  const fills: CrossMarketFill[] = [];
  const curvePoints: Array<{ at: number; equityPnlUsd: Decimal }> = [];
  let cumulativeCashFlow = new Decimal(0);
  let eventsEvaluated = 0;
  let candidatesEvaluated = 0;
  if (initialNav !== null) curvePoints.push({ at: input.startAt, equityPnlUsd: new Decimal(0) });

  const groups = eventGroups(input.books, input.startAt, input.endAt);
  for (const group of groups) {
    eventsEvaluated += 1;
    for (const book of group.books) latest.set(keyFor(book.venueId, book.unifiedSymbol), book);
    const candidate = evaluateEventCandidates({
      triggerAt: group.at,
      triggerBooks: group.books,
      venues: input.venues,
      symbols: input.symbols,
      latest,
      states,
      markets: input.markets,
      booksByKey: input.booksByKey,
      maxBookAgeMs: input.config.maxBookAgeMs,
      latencyMs: input.latencyMs,
      endAt: input.endAt,
      clipQuoteUsd: input.config.clipQuoteUsd,
      minNetBps: input.config.minNetBps,
      sideConsumption,
    });
    if (candidate === null) continue;
    candidatesEvaluated += 1;
    applyCandidate(candidate, states);
    recordSideConsumption({
      ledger: sideConsumption,
      venueId: candidate.buyVenueId,
      symbol: candidate.symbol,
      side: 'asks',
      levels: candidate.buyBook.asks,
      consumedByPrice: candidate.buyConsumedByPrice,
    });
    recordSideConsumption({
      ledger: sideConsumption,
      venueId: candidate.sellVenueId,
      symbol: candidate.symbol,
      side: 'bids',
      levels: candidate.sellBook.bids,
      consumedByPrice: candidate.sellConsumedByPrice,
    });
    cumulativeCashFlow = cumulativeCashFlow.plus(candidate.cashFlowUsd);
    const executionLatest = latestMapAt(
      input.booksByKey,
      input.venues,
      input.symbols,
      candidate.executionAt,
    );
    const marks = pricesFromLatest(
      executionLatest,
      input.venues,
      input.symbols,
      candidate.executionAt,
      input.config.maxBookAgeMs,
    );
    filterMarkUnknownsForHeldPositions(marks.unknown, states, unknown);
    const postRaw = balancesFromState(input.venues, input.symbols, states);
    const nav = totalNavUsd(postRaw.cashByVenue, postRaw.baseByVenueSymbol, marks.prices);
    const equityPnl = nav !== null && initialNav !== null ? nav.minus(initialNav) : null;
    if (equityPnl !== null)
      curvePoints.push({ at: candidate.executionAt, equityPnlUsd: equityPnl });
    fills.push({
      split: input.name,
      at: candidate.executionAt,
      triggerAt: candidate.triggerAt,
      executionAt: candidate.executionAt,
      symbol: candidate.symbol,
      buyVenueId: candidate.buyVenueId,
      sellVenueId: candidate.sellVenueId,
      quantity: candidate.quantity,
      soldQuantity: candidate.soldQuantity,
      grossBuyQuantity: candidate.grossBuyQuantity,
      buyFeeBaseQuantity: candidate.buyFeeBaseQuantity,
      netBuyQuantity: candidate.netBuyQuantity,
      buyFeeBps: candidate.buyFeeBps,
      sellFeeBps: candidate.sellFeeBps,
      buyQuoteUsd: candidate.buyQuoteUsd,
      buyFeeUsd: candidate.buyFeeUsd,
      sellQuoteUsd: candidate.sellQuoteUsd,
      sellFeeUsd: candidate.sellFeeUsd,
      cashFlowUsd: candidate.cashFlowUsd,
      actualNetBps: candidate.actualNetBps,
      cumulativeCashFlowUsd: cumulativeCashFlow,
      equityPnlUsd: equityPnl,
      buyBookAt: candidate.buyBook.fetchedAt,
      sellBookAt: candidate.sellBook.fetchedAt,
      buyBookAgeMs: candidate.executionAt - candidate.buyBook.fetchedAt,
      sellBookAgeMs: candidate.executionAt - candidate.sellBook.fetchedAt,
      bookGapMs: Math.abs(candidate.buyBook.fetchedAt - candidate.sellBook.fetchedAt),
      buyLevelsConsumed: candidate.buyLevelsConsumed,
      sellLevelsConsumed: candidate.sellLevelsConsumed,
      partial: candidate.partial,
      partialReasons: candidate.partialReasons,
      postCashByVenue: copyBalances(postRaw).cashByVenue,
      postBaseByVenueSymbol: copyBalances(postRaw).baseByVenueSymbol,
    });
  }

  const finalBeforeRaw = balancesFromState(input.venues, input.symbols, states);
  const finalLatest = latestMapAt(input.booksByKey, input.venues, input.symbols, input.endAt);
  const finalMarks = pricesFromLatest(
    finalLatest,
    input.venues,
    input.symbols,
    input.endAt,
    input.config.maxBookAgeMs,
  );
  filterMarkUnknownsForHeldPositions(finalMarks.unknown, states, unknown);
  const markNav = totalNavUsd(
    finalBeforeRaw.cashByVenue,
    finalBeforeRaw.baseByVenueSymbol,
    finalMarks.prices,
  );
  const markPnl = markNav !== null && initialNav !== null ? markNav.minus(initialNav) : null;
  const liquidation = liquidatePortfolio({
    endAt: input.endAt,
    venues: input.venues,
    symbols: input.symbols,
    markets: input.markets,
    latest: finalLatest,
    states,
    sideConsumption,
    maxBookAgeMs: input.config.maxBookAgeMs,
  });
  for (const reason of liquidation.unknown) if (!unknown.includes(reason)) unknown.push(reason);
  const finalRaw = balancesFromState(input.venues, input.symbols, states);
  const finalCash = [...finalRaw.cashByVenue.values()].reduce(
    (sum, value) => sum.plus(value),
    new Decimal(0),
  );
  const pnl =
    initialNav !== null && liquidation.complete && unknown.length === 0
      ? finalCash.minus(initialNav)
      : null;
  const initialCash = [...initialRaw.cashByVenue.values()].reduce(
    (sum, value) => sum.plus(value),
    new Decimal(0),
  );
  const fillCashFlow = fills.reduce((sum, fill) => sum.plus(fill.cashFlowUsd), new Decimal(0));
  const liquidationNetProceeds = liquidation.rows.reduce(
    (sum, row) => sum.plus(row.grossProceedsUsd).minus(row.feeUsd),
    new Decimal(0),
  );
  const expectedFinalCash = initialCash.plus(fillCashFlow).plus(liquidationNetProceeds);
  const cashConservation = {
    initialCashUsd: initialCash,
    fillCashFlowUsd: fillCashFlow,
    liquidationNetProceedsUsd: liquidationNetProceeds,
    expectedFinalCashUsd: expectedFinalCash,
    actualFinalCashUsd: finalCash,
    differenceUsd: finalCash.minus(expectedFinalCash),
    holds: finalCash.eq(expectedFinalCash),
  };
  if (pnl !== null) curvePoints.push({ at: input.endAt, equityPnlUsd: pnl });
  const curve = buildTakerNetValueCurve(curvePoints);
  const minRaw = minBalancesFromState(input.venues, input.symbols, states);
  const directionKeys = [
    ...new Set(
      fills
        .filter((fill) => fill.partial === false)
        .map((fill) => `${fill.buyVenueId}->${fill.sellVenueId}`),
    ),
  ].sort();
  const buyHold = computeBuyHold({
    endAt: input.endAt,
    venues: input.venues,
    symbols: input.symbols,
    markets: input.markets,
    latest: finalLatest,
    maxBookAgeMs: input.config.maxBookAgeMs,
    initialCashByVenue: copyBalances(initialRaw).cashByVenue,
    initialBaseByVenueSymbol: copyBalances(initialRaw).baseByVenueSymbol,
    initialNavUsd: initialNav,
  });
  for (const reason of buyHold.unknown) if (!unknown.includes(reason)) unknown.push(reason);
  const complete =
    initialNav !== null && liquidation.complete && buyHold.complete && unknown.length === 0;
  const feeByVenue = new Map<
    string,
    {
      seedBuyFeeUsd: Decimal;
      tradeBuyFeeUsd: Decimal;
      sellFeeUsd: Decimal;
      liquidationFeeUsd: Decimal;
      totalFeeUsd: Decimal;
    }
  >();
  const buyFeeBaseQuantityByVenueSymbol: Record<string, Record<string, Decimal>> = {};
  for (const venueId of input.venues) {
    feeByVenue.set(venueId, {
      seedBuyFeeUsd: new Decimal(0),
      tradeBuyFeeUsd: new Decimal(0),
      sellFeeUsd: new Decimal(0),
      liquidationFeeUsd: new Decimal(0),
      totalFeeUsd: new Decimal(0),
    });
    buyFeeBaseQuantityByVenueSymbol[venueId] = Object.fromEntries(
      input.symbols.map((symbol) => [symbol, new Decimal(0)]),
    );
  }
  for (const entry of entryFills) {
    const stats = feeByVenue.get(entry.venueId)!;
    stats.seedBuyFeeUsd = stats.seedBuyFeeUsd.plus(entry.feeUsd);
    buyFeeBaseQuantityByVenueSymbol[entry.venueId]![entry.symbol] = buyFeeBaseQuantityByVenueSymbol[
      entry.venueId
    ]![entry.symbol]!.plus(entry.buyFeeBaseQty);
  }
  for (const fill of fills) {
    const stats = feeByVenue.get(fill.buyVenueId)!;
    stats.tradeBuyFeeUsd = stats.tradeBuyFeeUsd.plus(fill.buyFeeUsd);
    buyFeeBaseQuantityByVenueSymbol[fill.buyVenueId]![fill.symbol] =
      buyFeeBaseQuantityByVenueSymbol[fill.buyVenueId]![fill.symbol]!.plus(fill.buyFeeBaseQuantity);
    feeByVenue.get(fill.sellVenueId)!.sellFeeUsd = feeByVenue
      .get(fill.sellVenueId)!
      .sellFeeUsd.plus(fill.sellFeeUsd);
  }
  for (const row of liquidation.rows) {
    const stats = feeByVenue.get(row.venueId)!;
    stats.liquidationFeeUsd = stats.liquidationFeeUsd.plus(row.feeUsd);
  }
  for (const stats of feeByVenue.values()) {
    stats.totalFeeUsd = stats.seedBuyFeeUsd
      .plus(stats.tradeBuyFeeUsd)
      .plus(stats.sellFeeUsd)
      .plus(stats.liquidationFeeUsd);
  }
  return {
    name: input.name,
    startAt: input.startAt,
    endAt: input.endAt,
    eventsEvaluated,
    candidatesEvaluated,
    fills,
    completeTwoLegFillCount: fills.filter((fill) => fill.partial === false).length,
    directionKeys,
    bidirectional: directionKeys.length >= 2,
    initialBalances: copyBalances(initialRaw),
    entryFills,
    finalBeforeLiquidation: copyBalances(finalBeforeRaw),
    minimumBalances: copyBalances(minRaw),
    finalBalances: copyBalances(finalRaw),
    fees: {
      byVenue: Object.fromEntries(feeByVenue.entries()),
      buyFeeBaseQuantityByVenueSymbol,
      totalFeeUsd: [...feeByVenue.values()].reduce(
        (sum, stats) => sum.plus(stats.totalFeeUsd),
        new Decimal(0),
      ),
    },
    initialNavUsd: initialNav,
    finalCashUsd: finalCash,
    liquidation: {
      rows: liquidation.rows,
      complete: liquidation.complete,
      totalBaseBefore: liquidation.totalBaseBefore,
      totalGrossProceedsUsd: liquidation.totalGrossProceedsUsd,
      totalFeesUsd: liquidation.totalFeesUsd,
      residualBaseQty: liquidation.residualBaseQty,
    },
    buyHold,
    cashConservation,
    pnlUsd: pnl,
    markToMarketPnlUsd: markPnl,
    curve: {
      points: curve.points.map((point) => ({
        at: point.at,
        equityPnlUsd: point.equityPnlUsd,
        drawdownUsd: point.drawdownUsd,
      })),
      maxDrawdownUsd: curve.points.length === 0 ? null : curve.maxDrawdownUsd,
    },
    unknown,
    complete,
  };
}
function buildStrictResult(
  train: CrossMarketSplitReport,
  test: CrossMarketSplitReport,
  continuous: CrossMarketSplitReport,
  feeCurrencyVerified: boolean,
): CrossMarketPortfolioResult['strict'] {
  const trainPnl = train.pnlUsd;
  const testPnl = test.pnlUsd;
  const continuousPnl = continuous.pnlUsd;
  const trainBuyHold = train.buyHold.liquidationPnlUsd;
  const testBuyHold = test.buyHold.liquidationPnlUsd;
  const continuousBuyHold = continuous.buyHold.liquidationPnlUsd;
  const checks: CrossMarketStrictChecks = {
    trainComplete: train.complete,
    trainDurationAtLeast30Min: train.endAt - train.startAt >= CROSS_MARKET_MIN_SPLIT_DURATION_MS,
    trainMinimumFills: train.completeTwoLegFillCount >= CROSS_MARKET_MIN_COMPLETE_TWO_LEG_FILLS,
    trainBidirectional: train.bidirectional,
    trainPnlKnown: trainPnl !== null,
    trainPnlPositive: trainPnl !== null && trainPnl.gt(0),
    trainBeatsBuyHold: trainPnl !== null && trainBuyHold !== null && trainPnl.gt(trainBuyHold),
    testComplete: test.complete,
    testDurationAtLeast30Min: test.endAt - test.startAt >= CROSS_MARKET_MIN_SPLIT_DURATION_MS,
    testMinimumFills: test.completeTwoLegFillCount >= CROSS_MARKET_MIN_COMPLETE_TWO_LEG_FILLS,
    testBidirectional: test.bidirectional,
    testPnlKnown: testPnl !== null,
    testPnlPositive: testPnl !== null && testPnl.gt(0),
    testBeatsBuyHold: testPnl !== null && testBuyHold !== null && testPnl.gt(testBuyHold),
    continuousComplete: continuous.complete,
    continuousDurationAtLeast30Min:
      continuous.endAt - continuous.startAt >= CROSS_MARKET_MIN_SPLIT_DURATION_MS,
    continuousMinimumFills:
      continuous.completeTwoLegFillCount >= CROSS_MARKET_MIN_COMPLETE_TWO_LEG_FILLS,
    continuousBidirectional: continuous.bidirectional,
    continuousPnlKnown: continuousPnl !== null,
    continuousPnlPositive: continuousPnl !== null && continuousPnl.gt(0),
    continuousBeatsBuyHold:
      continuousPnl !== null && continuousBuyHold !== null && continuousPnl.gt(continuousBuyHold),
    trainCashConservation: train.cashConservation.holds,
    testCashConservation: test.cashConservation.holds,
    continuousCashConservation: continuous.cashConservation.holds,
    nonNegativeBalances: [train, test, continuous].every(
      (report) =>
        Object.values(report.minimumBalances.cashByVenue).every((value) => value.gte(0)) &&
        Object.values(report.minimumBalances.baseByVenueSymbol).every((bySymbol) =>
          Object.values(bySymbol).every((value) => value.gte(0)),
        ),
    ),
    feeCurrencyVerified,
    frozenParametersReused: true,
  };
  const reasons: string[] = [];
  if (!checks.trainComplete) reasons.push('train_complete_false');
  if (!checks.trainDurationAtLeast30Min) reasons.push('train_duration_below_30min');
  if (!checks.trainMinimumFills) reasons.push('train_fill_count_below_min');
  if (!checks.trainBidirectional) reasons.push('train_not_bidirectional');
  if (!checks.trainPnlKnown) reasons.push('train_pnl_unknown');
  if (!checks.trainPnlPositive) reasons.push('train_pnl_not_positive');
  if (!checks.trainBeatsBuyHold) reasons.push('train_not_better_than_buyhold');
  if (!checks.testComplete) reasons.push('test_complete_false');
  if (!checks.testDurationAtLeast30Min) reasons.push('test_duration_below_30min');
  if (!checks.testMinimumFills) reasons.push('test_fill_count_below_min');
  if (!checks.testBidirectional) reasons.push('test_not_bidirectional');
  if (!checks.testPnlKnown) reasons.push('test_pnl_unknown');
  if (!checks.testPnlPositive) reasons.push('test_pnl_not_positive');
  if (!checks.testBeatsBuyHold) reasons.push('test_not_better_than_buyhold');
  if (!checks.continuousComplete) reasons.push('continuous_complete_false');
  if (!checks.continuousDurationAtLeast30Min) reasons.push('continuous_duration_below_30min');
  if (!checks.continuousMinimumFills) reasons.push('continuous_fill_count_below_min');
  if (!checks.continuousBidirectional) reasons.push('continuous_not_bidirectional');
  if (!checks.continuousPnlKnown) reasons.push('continuous_pnl_unknown');
  if (!checks.continuousPnlPositive) reasons.push('continuous_pnl_not_positive');
  if (!checks.continuousBeatsBuyHold) reasons.push('continuous_not_better_than_buyhold');
  if (!checks.trainCashConservation) reasons.push('train_cash_conservation_failed');
  if (!checks.testCashConservation) reasons.push('test_cash_conservation_failed');
  if (!checks.continuousCashConservation) reasons.push('continuous_cash_conservation_failed');
  if (!checks.nonNegativeBalances) reasons.push('negative_balance_present');
  if (!checks.feeCurrencyVerified) reasons.push('fee_currency_unverified');
  return {
    strictPositiveReturn: Object.values(checks).every(Boolean),
    checks,
    reasons,
  };
}

export function runCrossMarketPortfolioReplay(
  input: CrossMarketPortfolioInput,
): CrossMarketPortfolioResult {
  const venues = normalizeVenues(input.venues);
  const symbols = normalizeSymbols(input.symbols);
  const startAt = requireInteger(input.startAt, 'startAt', 1);
  const cutoffAt = requireInteger(input.cutoffAt, 'cutoffAt', 1);
  const endAt = requireInteger(input.endAt, 'endAt', 1);
  if (!(startAt < cutoffAt && cutoffAt < endAt)) {
    throw new Error('startAt < cutoffAt < endAt is required; train and test must not overlap');
  }
  const maxBookAgeMs = requireInteger(input.maxBookAgeMs, 'maxBookAgeMs', 0);
  const latencyMs = requireInteger(input.latencyMs ?? 250, 'latencyMs', 0);
  requirePositive(input.clipQuoteUsd, 'clipQuoteUsd');
  if (!input.minNetBps.isFinite()) throw new Error('minNetBps must be finite');
  const feesBps: Record<string, Decimal> = {};
  for (const venueId of venues) {
    const fee = input.feesBps[venueId];
    if (fee === undefined) throw new Error(`missing taker fee for venue ${venueId}`);
    feesBps[venueId] = requireNonNegative(fee, `${venueId} taker fee`);
  }
  const initialUsdtByVenue: Record<string, Decimal> = {};
  for (const venueId of venues) {
    const cash = input.initialUsdtByVenue[venueId];
    if (cash === undefined) throw new Error(`missing initial USDT for venue ${venueId}`);
    initialUsdtByVenue[venueId] = requireNonNegative(cash, `${venueId} initial USDT`);
  }
  const initialBaseByVenueSymbol: Record<string, Record<string, Decimal>> = {};
  const initialBaseBudgetUsd = requireNonNegative(
    input.initialBaseBudgetUsd ?? new Decimal(0),
    'initialBaseBudgetUsd',
  );
  const feeCurrencyPolicy = input.feeCurrencyPolicy ?? 'received_asset';
  for (const venueId of venues) {
    initialBaseByVenueSymbol[venueId] = {};
    for (const symbol of symbols) {
      const qty = input.initialBaseByVenueSymbol[venueId]?.[symbol] ?? new Decimal(0);
      initialBaseByVenueSymbol[venueId]![symbol] = requireNonNegative(
        qty,
        `${venueId} ${symbol} initial base`,
      );
    }
  }
  const normalizedInput: CrossMarketPortfolioInput = {
    ...input,
    venues,
    symbols,
    feesBps,
    feeCurrencyPolicy,
    initialUsdtByVenue,
    initialBaseByVenueSymbol,
    initialBaseBudgetUsd,
    latencyMs,
  };
  const feeVerification = verifyOrdinarySpotReceivedAssetFeeModel({
    venues,
    feesBps,
    feeCurrencyPolicy,
    ...(input.feeEvidencePath === undefined ? {} : { evidencePath: input.feeEvidencePath }),
  });
  const feeCurrencyVerified = feeVerification.strictEligible;
  const markets = buildPreparedMarkets(input.markets, venues, symbols, feesBps);
  const books = prepareBooks(input.books, markets);
  const booksByKey = buildBooksByKey(books, venues, symbols);
  const train = runSplit({
    name: 'train',
    config: normalizedInput,
    venues,
    symbols,
    markets,
    books,
    booksByKey,
    startAt,
    endAt: cutoffAt,
    latencyMs,
  });
  const test = runSplit({
    name: 'test',
    config: normalizedInput,
    venues,
    symbols,
    markets,
    books,
    booksByKey,
    startAt: cutoffAt,
    endAt,
    latencyMs,
  });
  const continuous = runSplit({
    name: 'continuous',
    config: normalizedInput,
    venues,
    symbols,
    markets,
    books,
    booksByKey,
    startAt,
    endAt,
    latencyMs,
  });
  const strict = buildStrictResult(train, test, continuous, feeCurrencyVerified);
  const unknown = [...new Set([...train.unknown, ...test.unknown, ...continuous.unknown])];
  return {
    venues,
    symbols,
    startAt,
    cutoffAt,
    endAt,
    maxBookAgeMs,
    latencyMs,
    feesBps,
    initialUsdtByVenue,
    initialBaseByVenueSymbol,
    initialBaseBudgetUsd,
    clipQuoteUsd: input.clipQuoteUsd,
    minNetBps: input.minNetBps,
    parameterSelection: {
      mode: 'fixed_ex_ante_no_test_tuning',
      candidatesEvaluated: 1,
      selectedClipQuoteUsd: input.clipQuoteUsd,
      selectedMinNetBps: input.minNetBps,
      testRuns: 1,
    },
    train,
    test,
    continuous,
    continuousCurve: {
      kind: 'single_inventory_full_lifecycle',
      note: 'Single inventory path initialized once at startAt and run continuously through endAt; this is the portfolio lifecycle evidence.',
      points: continuous.curve.points,
    },
    strict,
    feeModel: buildOrdinarySpotFeeModelPayload({
      venues,
      feesBps,
      feeCurrencyPolicy,
      ...(input.feeEvidencePath === undefined ? {} : { evidencePath: input.feeEvidencePath }),
    }),
    unknown,
  };
}
function decimalJson(value: Decimal | null): string | null {
  if (value === null) return null;
  if (!value.isFinite()) throw new Error('cannot serialize a non-finite Decimal');
  return value.toFixed();
}

function serializeBalances(balances: CrossMarketBalances): {
  cashByVenue: Record<string, string>;
  baseByVenueSymbol: Record<string, Record<string, string>>;
} {
  return {
    cashByVenue: Object.fromEntries(
      Object.entries(balances.cashByVenue).map(([venueId, value]) => [venueId, value.toFixed()]),
    ),
    baseByVenueSymbol: Object.fromEntries(
      Object.entries(balances.baseByVenueSymbol).map(([venueId, bySymbol]) => [
        venueId,
        Object.fromEntries(
          Object.entries(bySymbol).map(([symbol, value]) => [symbol, value.toFixed()]),
        ),
      ]),
    ),
  };
}

function decimalRecord(values: Readonly<Record<string, Decimal>>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(values).map(([key, value]) => {
      if (!value.isFinite()) throw new Error('cannot serialize a non-finite Decimal');
      return [key, value.toFixed()];
    }),
  );
}

function decimalNestedRecord(
  values: Readonly<Record<string, Readonly<Record<string, Decimal>>>>,
): Record<string, Record<string, string>> {
  return Object.fromEntries(
    Object.entries(values).map(([venueId, bySymbol]) => [venueId, decimalRecord(bySymbol)]),
  );
}

function serializeSplit(report: CrossMarketSplitReport): Record<string, unknown> {
  return {
    name: report.name,
    startAt: report.startAt,
    endAt: report.endAt,
    eventsEvaluated: report.eventsEvaluated,
    candidatesEvaluated: report.candidatesEvaluated,
    completeTwoLegFillCount: report.completeTwoLegFillCount,
    directionKeys: report.directionKeys,
    bidirectional: report.bidirectional,
    initialBalances: serializeBalances(report.initialBalances),
    entryFills: report.entryFills.map((fill) => ({
      venueId: fill.venueId,
      symbol: fill.symbol,
      requestedQuoteUsd: fill.requestedQuoteUsd.toFixed(),
      baseQty: fill.baseQty.toFixed(),
      grossBaseQty: fill.grossBaseQty.toFixed(),
      buyFeeBaseQty: fill.buyFeeBaseQty.toFixed(),
      netBaseQty: fill.netBaseQty.toFixed(),
      feeBps: fill.feeBps.toFixed(),
      quoteSpentUsd: fill.quoteSpentUsd.toFixed(),
      feeUsd: fill.feeUsd.toFixed(),
      cashAfterUsd: fill.cashAfterUsd.toFixed(),
      bookAt: fill.bookAt,
    })),
    finalBeforeLiquidation: serializeBalances(report.finalBeforeLiquidation),
    minimumBalances: serializeBalances(report.minimumBalances),
    finalBalances: serializeBalances(report.finalBalances),
    fees: {
      byVenue: Object.fromEntries(
        Object.entries(report.fees.byVenue).map(([venueId, stats]) => [
          venueId,
          {
            seedBuyFeeUsd: stats.seedBuyFeeUsd.toFixed(),
            tradeBuyFeeUsd: stats.tradeBuyFeeUsd.toFixed(),
            sellFeeUsd: stats.sellFeeUsd.toFixed(),
            liquidationFeeUsd: stats.liquidationFeeUsd.toFixed(),
            totalFeeUsd: stats.totalFeeUsd.toFixed(),
          },
        ]),
      ),
      buyFeeBaseQuantityByVenueSymbol: decimalNestedRecord(
        report.fees.buyFeeBaseQuantityByVenueSymbol,
      ),
      totalFeeUsd: report.fees.totalFeeUsd.toFixed(),
    },
    initialNavUsd: decimalJson(report.initialNavUsd),
    finalCashUsd: report.finalCashUsd.toFixed(),
    fills: report.fills.map((fill) => ({
      at: fill.at,
      triggerAt: fill.triggerAt,
      executionAt: fill.executionAt,
      symbol: fill.symbol,
      buyVenueId: fill.buyVenueId,
      sellVenueId: fill.sellVenueId,
      quantity: fill.quantity.toFixed(),
      soldQuantity: fill.soldQuantity.toFixed(),
      grossBuyQuantity: fill.grossBuyQuantity.toFixed(),
      buyFeeBaseQuantity: fill.buyFeeBaseQuantity.toFixed(),
      netBuyQuantity: fill.netBuyQuantity.toFixed(),
      buyFeeBps: fill.buyFeeBps.toFixed(),
      sellFeeBps: fill.sellFeeBps.toFixed(),
      buyQuoteUsd: fill.buyQuoteUsd.toFixed(),
      buyFeeUsd: fill.buyFeeUsd.toFixed(),
      sellQuoteUsd: fill.sellQuoteUsd.toFixed(),
      sellFeeUsd: fill.sellFeeUsd.toFixed(),
      cashFlowUsd: fill.cashFlowUsd.toFixed(),
      actualNetBps: fill.actualNetBps.toFixed(),
      cumulativeCashFlowUsd: fill.cumulativeCashFlowUsd.toFixed(),
      equityPnlUsd: decimalJson(fill.equityPnlUsd),
      buyBookAt: fill.buyBookAt,
      sellBookAt: fill.sellBookAt,
      buyBookAgeMs: fill.buyBookAgeMs,
      sellBookAgeMs: fill.sellBookAgeMs,
      bookGapMs: fill.bookGapMs,
      buyLevelsConsumed: fill.buyLevelsConsumed,
      sellLevelsConsumed: fill.sellLevelsConsumed,
      partial: fill.partial,
      partialReasons: fill.partialReasons,
      postCashByVenue: decimalRecord(fill.postCashByVenue),
      postBaseByVenueSymbol: decimalNestedRecord(fill.postBaseByVenueSymbol),
    })),
    liquidation: {
      rows: report.liquidation.rows.map((row) => ({
        venueId: row.venueId,
        symbol: row.symbol,
        beforeBaseQty: row.beforeBaseQty.toFixed(),
        soldBaseQty: row.soldBaseQty.toFixed(),
        grossProceedsUsd: row.grossProceedsUsd.toFixed(),
        feeUsd: row.feeUsd.toFixed(),
        residualBaseQty: row.residualBaseQty.toFixed(),
        cashAfterUsd: row.cashAfterUsd.toFixed(),
        complete: row.complete,
        reasons: row.reasons,
      })),
      complete: report.liquidation.complete,
      totalBaseBefore: report.liquidation.totalBaseBefore.toFixed(),
      totalGrossProceedsUsd: report.liquidation.totalGrossProceedsUsd.toFixed(),
      totalFeesUsd: report.liquidation.totalFeesUsd.toFixed(),
      residualBaseQty: report.liquidation.residualBaseQty.toFixed(),
    },
    buyHold: {
      initialNavUsd: decimalJson(report.buyHold.initialNavUsd),
      finalMarkValueUsd: decimalJson(report.buyHold.finalMarkValueUsd),
      finalCashUsd: decimalJson(report.buyHold.finalCashUsd),
      markToMarketPnlUsd: decimalJson(report.buyHold.markToMarketPnlUsd),
      liquidationPnlUsd: decimalJson(report.buyHold.liquidationPnlUsd),
      complete: report.buyHold.complete,
      residualBaseQty: report.buyHold.residualBaseQty.toFixed(),
      unknown: report.buyHold.unknown,
      rows: report.buyHold.rows.map((row) => ({
        venueId: row.venueId,
        symbol: row.symbol,
        initialBaseQty: row.initialBaseQty.toFixed(),
        markPriceUsd: decimalJson(row.markPriceUsd),
        markValueUsd: decimalJson(row.markValueUsd),
        liquidatedBaseQty: row.liquidatedBaseQty.toFixed(),
        liquidationProceedsUsd: row.liquidationProceedsUsd.toFixed(),
        liquidationFeeUsd: row.liquidationFeeUsd.toFixed(),
        residualBaseQty: row.residualBaseQty.toFixed(),
        complete: row.complete,
        reasons: row.reasons,
      })),
    },
    cashConservation: {
      initialCashUsd: report.cashConservation.initialCashUsd.toFixed(),
      fillCashFlowUsd: report.cashConservation.fillCashFlowUsd.toFixed(),
      liquidationNetProceedsUsd: report.cashConservation.liquidationNetProceedsUsd.toFixed(),
      expectedFinalCashUsd: report.cashConservation.expectedFinalCashUsd.toFixed(),
      actualFinalCashUsd: report.cashConservation.actualFinalCashUsd.toFixed(),
      differenceUsd: report.cashConservation.differenceUsd.toFixed(),
      holds: report.cashConservation.holds,
    },
    pnlUsd: decimalJson(report.pnlUsd),
    markToMarketPnlUsd: decimalJson(report.markToMarketPnlUsd),
    curve: {
      points: report.curve.points.map((point) => ({
        at: point.at,
        equityPnlUsd: point.equityPnlUsd.toFixed(),
        drawdownUsd: point.drawdownUsd.toFixed(),
      })),
      maxDrawdownUsd: decimalJson(report.curve.maxDrawdownUsd),
    },
    unknown: report.unknown,
    complete: report.complete,
  };
}

export function serializeCrossMarketPortfolioResult(
  result: CrossMarketPortfolioResult,
): Record<string, unknown> {
  return {
    researchOnly: true,
    simulationOnly: true,
    executionModel: 'shared_cash_cross_market_taker_signal_then_fixed_latency_asof_received_books',
    venues: result.venues,
    symbols: result.symbols,
    startAt: result.startAt,
    cutoffAt: result.cutoffAt,
    endAt: result.endAt,
    maxBookAgeMs: result.maxBookAgeMs,
    latencyMs: result.latencyMs,
    feesBps: decimalRecord(result.feesBps),
    initialUsdtByVenue: decimalRecord(result.initialUsdtByVenue),
    initialBaseByVenueSymbol: decimalNestedRecord(result.initialBaseByVenueSymbol),
    initialBaseBudgetUsd: result.initialBaseBudgetUsd.toFixed(),
    clipQuoteUsd: result.clipQuoteUsd.toFixed(),
    minNetBps: result.minNetBps.toFixed(),
    parameterSelection: {
      ...result.parameterSelection,
      selectedClipQuoteUsd: result.parameterSelection.selectedClipQuoteUsd.toFixed(),
      selectedMinNetBps: result.parameterSelection.selectedMinNetBps.toFixed(),
    },
    train: serializeSplit(result.train),
    test: serializeSplit(result.test),
    continuous: serializeSplit(result.continuous),
    continuousCurve: {
      kind: result.continuousCurve.kind,
      note: result.continuousCurve.note,
      points: result.continuousCurve.points.map((point) => ({
        at: point.at,
        equityPnlUsd: point.equityPnlUsd.toFixed(),
        drawdownUsd: point.drawdownUsd.toFixed(),
      })),
    },
    strictPositiveReturn: result.strict.strictPositiveReturn,
    strict: {
      strictPositiveReturn: result.strict.strictPositiveReturn,
      checks: result.strict.checks,
      reasons: result.strict.reasons,
    },
    feeModel: result.feeModel,
    unknown: result.unknown,
  };
}
function csvEscape(value: unknown): string {
  const text = value === null || value === undefined ? '' : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function csvRow(values: readonly unknown[]): string {
  return values.map(csvEscape).join(',');
}

export function buildCrossMarketPortfolioCsv(result: CrossMarketPortfolioResult): string {
  const header = [
    'split',
    'record_type',
    'at',
    'trigger_at',
    'execution_at',
    'venue',
    'symbol',
    'buy_venue',
    'sell_venue',
    'base_qty',
    'cash_usd',
    'buy_quote_usd',
    'buy_fee_usd',
    'sell_quote_usd',
    'sell_fee_usd',
    'actual_net_bps',
    'cash_flow_usd',
    'equity_pnl_usd',
    'drawdown_usd',
    'pnl_usd',
    'buyhold_pnl_usd',
    'duration_ms',
    'expected_final_cash_usd',
    'cash_conservation_holds',
    'status',
    'unknown',
  ];
  const rows: string[] = [header.join(',')];
  const splits: CrossMarketSplitReport[] = [result.train, result.test, result.continuous];
  for (const report of splits) {
    const splitName = report.name;
    rows.push(
      csvRow([
        splitName,
        'split_summary',
        report.endAt,
        '',
        '',
        '',
        '',
        '',
        '',
        '',
        '',
        '',
        '',
        '',
        '',
        '',
        '',
        '',
        '',
        decimalJson(report.pnlUsd),
        decimalJson(report.buyHold.liquidationPnlUsd),
        report.endAt - report.startAt,
        report.cashConservation.expectedFinalCashUsd.toFixed(),
        report.cashConservation.holds,
        report.complete ? 'complete' : 'unknown',
        report.unknown.join('|'),
      ]),
    );
    for (const [venueId, cash] of Object.entries(report.initialBalances.cashByVenue)) {
      rows.push(
        csvRow([
          splitName,
          'cash_ledger_initial',
          report.startAt,
          '',
          '',
          venueId,
          '',
          '',
          '',
          '',
          cash.toFixed(),
        ]),
      );
    }
    for (const [venueId, bySymbol] of Object.entries(report.initialBalances.baseByVenueSymbol)) {
      for (const [symbol, qty] of Object.entries(bySymbol)) {
        rows.push(
          csvRow([
            splitName,
            'inventory_ledger_initial',
            report.startAt,
            '',
            '',
            venueId,
            symbol,
            '',
            '',
            qty.toFixed(),
          ]),
        );
      }
    }
    for (const fill of report.fills) {
      rows.push(
        csvRow([
          splitName,
          'fill',
          fill.at,
          fill.triggerAt,
          fill.executionAt,
          '',
          fill.symbol,
          fill.buyVenueId,
          fill.sellVenueId,
          fill.quantity.toFixed(),
          '',
          fill.buyQuoteUsd.toFixed(),
          fill.buyFeeUsd.toFixed(),
          fill.sellQuoteUsd.toFixed(),
          fill.sellFeeUsd.toFixed(),
          fill.actualNetBps.toFixed(),
          fill.cashFlowUsd.toFixed(),
          decimalJson(fill.equityPnlUsd),
        ]),
      );
    }
    for (const row of report.liquidation.rows) {
      rows.push(
        csvRow([
          splitName,
          'terminal_liquidation',
          report.endAt,
          '',
          '',
          row.venueId,
          row.symbol,
          '',
          '',
          row.beforeBaseQty.toFixed(),
          row.cashAfterUsd.toFixed(),
          '',
          '',
          row.grossProceedsUsd.toFixed(),
          row.feeUsd.toFixed(),
          '',
          '',
          '',
          '',
          decimalJson(report.pnlUsd),
          decimalJson(report.buyHold.liquidationPnlUsd),
          '',
          '',
          report.cashConservation.holds,
          row.complete ? 'complete' : 'unknown',
          row.reasons.join('|'),
        ]),
      );
    }
    for (const [venueId, cash] of Object.entries(report.finalBalances.cashByVenue)) {
      rows.push(
        csvRow([
          splitName,
          'cash_ledger_final',
          report.endAt,
          '',
          '',
          venueId,
          '',
          '',
          '',
          '',
          cash.toFixed(),
        ]),
      );
    }
    for (const [venueId, bySymbol] of Object.entries(report.finalBalances.baseByVenueSymbol)) {
      for (const [symbol, qty] of Object.entries(bySymbol)) {
        rows.push(
          csvRow([
            splitName,
            'inventory_ledger_final',
            report.endAt,
            '',
            '',
            venueId,
            symbol,
            '',
            '',
            qty.toFixed(),
          ]),
        );
      }
    }
    for (const point of report.curve.points) {
      rows.push(
        csvRow([
          splitName,
          'curve',
          point.at,
          '',
          '',
          '',
          '',
          '',
          '',
          '',
          '',
          '',
          '',
          '',
          '',
          '',
          '',
          point.equityPnlUsd.toFixed(),
          point.drawdownUsd.toFixed(),
          decimalJson(report.pnlUsd),
          decimalJson(report.buyHold.liquidationPnlUsd),
        ]),
      );
    }
  }
  return `${rows.join('\n')}\n`;
}
