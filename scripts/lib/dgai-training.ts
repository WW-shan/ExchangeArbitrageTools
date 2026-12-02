import { DatabaseSync } from 'node:sqlite';
import { Decimal, TEN_THOUSAND } from '@arb/core';
import {
  latestBookAtOrBefore,
  parseBookLevels,
  selectExecutionBooksAt,
  walkBuyAsks,
  walkSellBids,
  type TickBook,
} from './tick-backtest.js';
import {
  commonTakerOrderConstraint,
  fitTakerQuantity,
  floorLiquidationQuantity,
  type TakerOrderConstraint,
} from './taker-replay-audit.js';
import {
  takerBuyQuoteBudget,
  takerExecutionNetBps,
  takerExecutionOpportunityKey,
  takerNetPassesThreshold,
  walkBuyBaseWithinTakerBudget,
} from './taker-fill-budget.js';

export const DGAI_SYMBOL = 'DGAI/USDT';
export const DGAI_VENUES = ['gateio', 'bitget'] as const;
export const DGAI_TRAINING_WINDOW_MS = 35 * 60 * 1_000;
export const DGAI_LATENCY_MS = 250;
export const DGAI_MAX_BOOK_AGE_MS = 5_000;
export const DGAI_DEFAULT_MIN_TRADES = 50;
export const DGAI_MIN_TRAINING_DURATION_MS = 30 * 60 * 1_000;

export type DgaiVenueId = (typeof DGAI_VENUES)[number];
export type DgaiInventoryPolicy = 'none' | 'liquidatable_residual_guard';
export type DgaiOrderConstraint = TakerOrderConstraint;

export interface DgaiConstraints {
  readonly gateio: DgaiOrderConstraint;
  readonly bitget: DgaiOrderConstraint;
}

export const DGAI_FEES_BPS: Readonly<Record<DgaiVenueId, Decimal>> = Object.freeze({
  gateio: new Decimal('2.97'),
  bitget: new Decimal('2'),
});

export const DGAI_CONSTRAINTS: DgaiConstraints = Object.freeze({
  gateio: {
    amountStep: new Decimal('0.1'),
    minAmount: new Decimal('0.1'),
    minNotional: new Decimal('3'),
  },
  bitget: {
    amountStep: new Decimal('0.01'),
    minAmount: null,
    minNotional: new Decimal('1'),
  },
});

export interface DgaiTrainingWindow {
  dbPath: string;
  captureStartAt: number;
  cutoffAt: number;
  windowMs: number;
  books: TickBook[];
  rowsRead: number;
  venueBookCounts: Record<string, number>;
  firstAt: number;
  lastAt: number;
}

interface TickBookRow {
  id: number;
  venue_id: string;
  fetched_at: number;
  bids_json: string;
  asks_json: string;
}

function requireFiniteNonNegative(value: Decimal, label: string): void {
  if (!value.isFinite() || value.lt(0)) {
    throw new Error(`${label} must be a non-negative finite Decimal`);
  }
}

function requirePositive(value: Decimal, label: string): void {
  if (!value.isFinite() || value.lte(0)) {
    throw new Error(`${label} must be a positive finite Decimal`);
  }
}

function increment(counter: Record<string, number>, reason: string): void {
  counter[reason] = (counter[reason] ?? 0) + 1;
}

function midPrice(book: TickBook): Decimal {
  return book.bids[0]!.price.plus(book.asks[0]!.price).div(2);
}

export function computeDgaiTrainingCutoff(
  captureStartAt: number,
  windowMs = DGAI_TRAINING_WINDOW_MS,
): number {
  if (!Number.isSafeInteger(captureStartAt) || captureStartAt < 0) {
    throw new Error('captureStartAt must be a non-negative safe integer');
  }
  if (!Number.isSafeInteger(windowMs) || windowMs <= 0) {
    throw new Error('windowMs must be a positive safe integer');
  }
  return captureStartAt + windowMs;
}

export function loadDgaiTrainingWindow(
  dbPath: string,
  windowMs = DGAI_TRAINING_WINDOW_MS,
): DgaiTrainingWindow {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const range = db.prepare('SELECT MIN(fetched_at) AS first_at FROM tick_books').get() as
      { first_at?: number | bigint | null } | undefined;
    const firstCapture = range?.first_at;
    if (firstCapture === undefined || firstCapture === null) {
      throw new Error('tick_books is empty');
    }
    const captureStartAt = Number(firstCapture);
    const cutoffAt = computeDgaiTrainingCutoff(captureStartAt, windowMs);
    const rows = db
      .prepare(
        `SELECT id, venue_id, fetched_at, bids_json, asks_json
           FROM tick_books
          WHERE UPPER(base) = 'DGAI'
            AND unified_symbol = ?
            AND venue_id IN ('gateio', 'bitget')
            AND fetched_at >= ?
            AND fetched_at <= ?
          ORDER BY fetched_at ASC, id ASC`,
      )
      .all(DGAI_SYMBOL, captureStartAt, cutoffAt) as unknown as TickBookRow[];

    const books: TickBook[] = [];
    const venueBookCounts: Record<string, number> = { gateio: 0, bitget: 0 };
    for (const row of rows) {
      const fetchedAt = Number(row.fetched_at);
      if (!Number.isSafeInteger(fetchedAt) || fetchedAt < captureStartAt || fetchedAt > cutoffAt) {
        throw new Error(`training query returned an out-of-window row at ${fetchedAt}`);
      }
      const venueId = String(row.venue_id);
      if (venueId !== 'gateio' && venueId !== 'bitget') {
        throw new Error(`unexpected venue in training query: ${venueId}`);
      }
      books.push({
        id: Number(row.id),
        venueId,
        unifiedSymbol: DGAI_SYMBOL,
        fetchedAt,
        bids: parseBookLevels(String(row.bids_json), 'bids'),
        asks: parseBookLevels(String(row.asks_json), 'asks'),
      });
      venueBookCounts[venueId] = (venueBookCounts[venueId] ?? 0) + 1;
    }
    if (books.length === 0) throw new Error('no DGAI training books found');
    const firstAt = books[0]!.fetchedAt;
    const lastAt = books[books.length - 1]!.fetchedAt;
    if (lastAt > cutoffAt) throw new Error('training books exceed the fixed 35-minute cutoff');
    return {
      dbPath,
      captureStartAt,
      cutoffAt,
      windowMs,
      books,
      rowsRead: books.length,
      venueBookCounts,
      firstAt,
      lastAt,
    };
  } finally {
    db.close();
  }
}

export interface DgaiVenueState {
  venueId: DgaiVenueId;
  usdt: Decimal;
  base: Decimal;
  initialBaseQty: Decimal;
  initialMarkPrice: Decimal;
  lastMid: Decimal;
  minUsdt: Decimal;
  minBase: Decimal;
}

export interface DgaiInitialBuildRecord {
  buildBookId: number;
  buildBookFetchedAt: number;
  startingCashUsd: Decimal;
  buildQuoteSpentUsd: Decimal;
  buildFeeUsd: Decimal;
  usdtAfterBuildUsd: Decimal;
  baseQty: Decimal;
  baseMarkPrice: Decimal;
  baseCostUsd: Decimal;
}

export interface DgaiInitialInventory {
  state: DgaiVenueState;
  record: DgaiInitialBuildRecord;
}

export function buildInitialDgaiInventory(input: {
  venueId: DgaiVenueId;
  book: TickBook;
  initialUsdt: Decimal;
  initialBaseUsd: Decimal;
  feeBps: Decimal;
  constraint: DgaiOrderConstraint;
}): { ok: true; value: DgaiInitialInventory } | { ok: false; reason: string } {
  requireFiniteNonNegative(input.initialUsdt, 'initialUsdt');
  requirePositive(input.initialBaseUsd, 'initialBaseUsd');
  requireFiniteNonNegative(input.feeBps, 'feeBps');
  if (input.book.asks.length === 0 || input.book.bids.length === 0) {
    return { ok: false, reason: 'empty_initial_book' };
  }
  const mark = midPrice(input.book);
  if (mark.lte(0)) return { ok: false, reason: 'invalid_initial_mark' };

  const startingCashUsd = input.initialUsdt.plus(input.initialBaseUsd);
  const buildQuoteBudget = input.initialBaseUsd
    .mul(TEN_THOUSAND)
    .div(TEN_THOUSAND.plus(input.feeBps));
  const rawBuild = walkBuyAsks(input.book.asks, buildQuoteBudget);
  const buildQuantity = fitTakerQuantity(
    rawBuild.baseAmount,
    rawBuild.baseAmount,
    input.constraint,
    input.book.asks[0]!.price,
  );
  if (buildQuantity === null) return { ok: false, reason: 'below_initial_order_constraints' };
  const build = walkBuyBaseWithinTakerBudget(input.book.asks, buildQuantity, buildQuoteBudget);
  if (!build.filled || build.baseAmount.lt(buildQuantity)) {
    return { ok: false, reason: 'insufficient_initial_depth' };
  }

  const sellable = floorLiquidationQuantity(build.baseAmount, input.constraint);
  if (sellable === null || sellable.lt(build.baseAmount)) {
    return { ok: false, reason: 'initial_inventory_not_liquidatable' };
  }
  const sale = walkSellBids(input.book.bids, build.baseAmount);
  if (!sale.filled || sale.quoteReceived.lt(input.constraint.minNotional ?? new Decimal(0))) {
    return { ok: false, reason: 'initial_inventory_not_liquidatable' };
  }

  const buildFee = build.quoteSpent.mul(input.feeBps).div(TEN_THOUSAND);
  const cashAfterBuild = startingCashUsd.minus(build.quoteSpent).minus(buildFee);
  const state: DgaiVenueState = {
    venueId: input.venueId,
    usdt: cashAfterBuild,
    base: build.baseAmount,
    initialBaseQty: build.baseAmount,
    initialMarkPrice: mark,
    lastMid: mark,
    minUsdt: cashAfterBuild,
    minBase: build.baseAmount,
  };
  return {
    ok: true,
    value: {
      state,
      record: {
        buildBookId: input.book.id,
        buildBookFetchedAt: input.book.fetchedAt,
        startingCashUsd,
        buildQuoteSpentUsd: build.quoteSpent,
        buildFeeUsd: buildFee,
        usdtAfterBuildUsd: cashAfterBuild,
        baseQty: build.baseAmount,
        baseMarkPrice: mark,
        baseCostUsd: build.quoteSpent.plus(buildFee),
      },
    },
  };
}

export function isResidualLiquidatable(input: {
  quantity: Decimal;
  book: TickBook;
  constraint: DgaiOrderConstraint;
}): boolean {
  if (!input.quantity.isFinite() || input.quantity.lt(0)) {
    throw new Error('residual quantity must be a non-negative finite Decimal');
  }
  if (input.quantity.eq(0)) return true;
  if (input.book.bids.length === 0) return false;
  const liquidatable = floorLiquidationQuantity(input.quantity, input.constraint);
  if (liquidatable === null || liquidatable.lt(input.quantity)) return false;
  const bestBidNotional = liquidatable.mul(input.book.bids[0]!.price);
  if (bestBidNotional.lt(input.constraint.minNotional ?? new Decimal(0))) return false;
  const sale = walkSellBids(input.book.bids, liquidatable);
  if (!sale.filled) return false;
  return sale.quoteReceived.gte(input.constraint.minNotional ?? new Decimal(0));
}

export interface DgaiLiquidationSale {
  soldBaseQty: Decimal;
  grossProceedsUsd: Decimal;
  feeUsd: Decimal;
  residualBaseQty: Decimal;
  complete: boolean;
  unknown: string[];
}

export function simulateDgaiLiquidationSale(input: {
  quantity: Decimal;
  book: TickBook;
  constraint: DgaiOrderConstraint;
  feeBps: Decimal;
  label: string;
}): DgaiLiquidationSale {
  requireFiniteNonNegative(input.quantity, 'liquidation quantity');
  if (input.quantity.eq(0)) {
    return {
      soldBaseQty: new Decimal(0),
      grossProceedsUsd: new Decimal(0),
      feeUsd: new Decimal(0),
      residualBaseQty: new Decimal(0),
      complete: true,
      unknown: [],
    };
  }
  const unknown: string[] = [];
  if (input.book.bids.length === 0) {
    return {
      soldBaseQty: new Decimal(0),
      grossProceedsUsd: new Decimal(0),
      feeUsd: new Decimal(0),
      residualBaseQty: input.quantity,
      complete: false,
      unknown: [`missing_final_bid:${input.label}`],
    };
  }
  const liquidatable = floorLiquidationQuantity(input.quantity, input.constraint);
  if (liquidatable === null) {
    return {
      soldBaseQty: new Decimal(0),
      grossProceedsUsd: new Decimal(0),
      feeUsd: new Decimal(0),
      residualBaseQty: input.quantity,
      complete: false,
      unknown: [`below_liquidation_amount:${input.label}`],
    };
  }
  if (liquidatable.lt(input.quantity)) {
    unknown.push(`residual_liquidation_rounding:${input.label}`);
  }
  const bestBidNotional = liquidatable.mul(input.book.bids[0]!.price);
  if (bestBidNotional.lt(input.constraint.minNotional ?? new Decimal(0))) {
    return {
      soldBaseQty: new Decimal(0),
      grossProceedsUsd: new Decimal(0),
      feeUsd: new Decimal(0),
      residualBaseQty: input.quantity,
      complete: false,
      unknown: [...unknown, `below_liquidation_notional:${input.label}`],
    };
  }
  const sale = walkSellBids(input.book.bids, liquidatable);
  if (!sale.filled) unknown.push(`insufficient_end_depth:${input.label}`);
  if (sale.quoteReceived.lt(input.constraint.minNotional ?? new Decimal(0))) {
    return {
      soldBaseQty: new Decimal(0),
      grossProceedsUsd: new Decimal(0),
      feeUsd: new Decimal(0),
      residualBaseQty: input.quantity,
      complete: false,
      unknown: [...unknown, `below_liquidation_notional:${input.label}`],
    };
  }
  const fee = sale.quoteReceived.mul(input.feeBps).div(TEN_THOUSAND);
  const residual = input.quantity.minus(sale.baseAmount);
  return {
    soldBaseQty: sale.baseAmount,
    grossProceedsUsd: sale.quoteReceived,
    feeUsd: fee,
    residualBaseQty: residual,
    complete: unknown.length === 0 && residual.eq(0),
    unknown,
  };
}

export interface DgaiTrade {
  at: number;
  triggerId: number;
  triggerFetchedAt: number;
  triggerVenueId: DgaiVenueId;
  buyVenueId: DgaiVenueId;
  sellVenueId: DgaiVenueId;
  executionOpportunityKey: string;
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
  buyBookId: number;
  sellBookId: number;
  buyBookFetchedAt: number;
  sellBookFetchedAt: number;
  buyBookAgeMs: number;
  sellBookAgeMs: number;
  bookGapMs: number;
  partial: boolean;
  partialReasons: string[];
  buyLevelsConsumed: number;
  sellLevelsConsumed: number;
  postTradeBuyBase: Decimal;
  postTradeSellBase: Decimal;
}

export interface DgaiDirectionAudit {
  triggerEvaluations: number;
  grossSignalCount: number;
  probeAttempts: number;
  probeNetPositiveCount: number;
  actualTradeCount: number;
  actualCashFlowUsd: Decimal;
}

export interface DgaiCashConservation {
  initialNavUsd: Decimal;
  initialBaseCostUsd: Decimal;
  initialCashAfterBuildUsd: Decimal;
  tradeCashFlowUsd: Decimal;
  liquidationGrossProceedsUsd: Decimal;
  liquidationFeesUsd: Decimal;
  finalCashUsd: Decimal;
  preLiquidationCashIdentityResidualUsd: Decimal;
  finalCashIdentityResidualUsd: Decimal;
  pnlIdentityResidualUsd: Decimal;
  totalBaseBeforeTrades: Decimal;
  totalBaseAfterTrades: Decimal;
  totalBaseBeforeLiquidation: Decimal;
  balanced: boolean;
}

export interface DgaiRunOptions {
  clipUsd: Decimal;
  minNetBps: Decimal;
  inventoryPolicy: DgaiInventoryPolicy;
  latencyMs?: number;
  maxBookAgeMs?: number;
  initialUsdt?: Decimal;
  initialBaseUsd?: Decimal;
  fees?: Readonly<Record<string, Decimal>>;
  constraints?: Readonly<Record<string, DgaiOrderConstraint>>;
}

export interface DgaiRunResult {
  window: Pick<
    DgaiTrainingWindow,
    | 'captureStartAt'
    | 'cutoffAt'
    | 'windowMs'
    | 'firstAt'
    | 'lastAt'
    | 'rowsRead'
    | 'venueBookCounts'
  >;
  options: {
    clipUsd: Decimal;
    minNetBps: Decimal;
    inventoryPolicy: DgaiInventoryPolicy;
    latencyMs: number;
    maxBookAgeMs: number;
    initialUsdt: Decimal;
    initialBaseUsd: Decimal;
    feesBps: Record<string, Decimal>;
  };
  initial: Record<string, DgaiInitialBuildRecord>;
  initialNavUsd: Decimal;
  trades: DgaiTrade[];
  rejections: Record<string, number>;
  unknown: string[];
  directions: Record<string, DgaiDirectionAudit>;
  minimumBalances: Record<string, { minUsdtUsd: Decimal; minBaseQty: Decimal }>;
  finalBeforeLiquidation: Record<
    string,
    { usdtUsd: Decimal; baseQty: Decimal; lastMidPrice: Decimal; baseValueUsd: Decimal }
  >;
  liquidation: {
    at: number;
    venues: Record<
      string,
      {
        preBaseQty: Decimal;
        soldBaseQty: Decimal;
        grossProceedsUsd: Decimal;
        feeUsd: Decimal;
        residualBaseQty: Decimal;
        cashAfterUsd: Decimal;
        complete: boolean;
        unknown: string[];
      }
    >;
    totalBaseBefore: Decimal;
    totalGrossProceedsUsd: Decimal;
    totalFeesUsd: Decimal;
    residualBaseQty: Decimal;
    finalCashUsd: Decimal;
    complete: boolean;
    strategyPnlUsd: Decimal | null;
  };
  buyHold: {
    venues: Record<
      string,
      {
        finalMidPrice: Decimal;
        finalBidPrice: Decimal;
        initialBaseQty: Decimal;
        markValueUsd: Decimal;
        liquidationValueUsd: Decimal;
        residualBaseQty: Decimal;
        complete: boolean;
        unknown: string[];
      }
    >;
    markToMarketPnlUsd: Decimal | null;
    liquidationPnlUsd: Decimal | null;
    residualBaseQty: Decimal;
    complete: boolean;
  };
  cashConservation: DgaiCashConservation;
  eventAudit: {
    policy: 'one_execution_book_pair_once';
    candidateExecutionKeys: number;
    acceptedTrades: number;
    duplicateExecutionKeysRejected: number;
    uniqueAcceptedKeys: number;
  };
  metrics: {
    tradeCount: number;
    directionCount: number;
    twoWay: boolean;
    completeLiquidation: boolean;
    strategyPnlUsd: Decimal | null;
    buyHoldLiquidationPnlUsd: Decimal | null;
    beatsBuyHoldLiquidation: boolean | null;
  };
}

interface ExecutableProbe {
  grossBps: Decimal;
  netBps: Decimal;
  baseAmount: Decimal;
  quoteSpent: Decimal;
}

function evaluateExecutableProbe(input: {
  buyBook: TickBook;
  sellBook: TickBook;
  requestedQuoteUsd: Decimal;
  buyFeeBps: Decimal;
  sellFeeBps: Decimal;
}): ExecutableProbe | null {
  const buy = walkBuyAsks(input.buyBook.asks, input.requestedQuoteUsd);
  if (!buy.filled) return null;
  const sell = walkSellBids(input.sellBook.bids, buy.baseAmount);
  if (!sell.filled) return null;
  const buyFee = buy.quoteSpent.mul(input.buyFeeBps).div(TEN_THOUSAND);
  const sellFee = sell.quoteReceived.mul(input.sellFeeBps).div(TEN_THOUSAND);
  const grossProfit = sell.quoteReceived.minus(buy.quoteSpent);
  const netProfit = grossProfit.minus(buyFee).minus(sellFee);
  return {
    grossBps: grossProfit.div(buy.quoteSpent).mul(TEN_THOUSAND),
    netBps: netProfit.div(buy.quoteSpent).mul(TEN_THOUSAND),
    baseAmount: buy.baseAmount,
    quoteSpent: buy.quoteSpent,
  };
}

function compareBooks(left: TickBook, right: TickBook): number {
  return left.fetchedAt - right.fetchedAt || left.id - right.id;
}

export function simulateDgaiInventoryRun(
  window: DgaiTrainingWindow,
  options: DgaiRunOptions,
): DgaiRunResult {
  requirePositive(options.clipUsd, 'clipUsd');
  if (!options.minNetBps.isFinite()) throw new Error('minNetBps must be finite');
  const latencyMs = options.latencyMs ?? DGAI_LATENCY_MS;
  const maxBookAgeMs = options.maxBookAgeMs ?? DGAI_MAX_BOOK_AGE_MS;
  if (!Number.isInteger(latencyMs) || latencyMs < 0) {
    throw new Error('latencyMs must be a non-negative integer');
  }
  if (!Number.isInteger(maxBookAgeMs) || maxBookAgeMs < 0) {
    throw new Error('maxBookAgeMs must be a non-negative integer');
  }
  const initialUsdt = options.initialUsdt ?? new Decimal('5');
  const initialBaseUsd = options.initialBaseUsd ?? new Decimal('5');
  const fees = options.fees ?? DGAI_FEES_BPS;
  const constraints = options.constraints ?? DGAI_CONSTRAINTS;
  requireFiniteNonNegative(initialUsdt, 'initialUsdt');
  requirePositive(initialBaseUsd, 'initialBaseUsd');
  for (const venueId of DGAI_VENUES) {
    if (fees[venueId] === undefined) throw new Error(`missing fee for ${venueId}`);
    if (constraints[venueId] === undefined) throw new Error(`missing constraints for ${venueId}`);
  }

  const booksByVenue = new Map<DgaiVenueId, TickBook[]>();
  for (const venueId of DGAI_VENUES) booksByVenue.set(venueId, []);
  for (const book of window.books) {
    if (book.venueId !== 'gateio' && book.venueId !== 'bitget') continue;
    booksByVenue.get(book.venueId)!.push(book);
  }
  for (const books of booksByVenue.values()) books.sort(compareBooks);

  const firstBooks = DGAI_VENUES.map((venueId) => booksByVenue.get(venueId)?.[0]);
  if (firstBooks.some((book) => book === undefined)) {
    throw new Error('missing initial book for a DGAI venue');
  }
  const initialAt = Math.max(...firstBooks.map((book) => book!.fetchedAt));
  const endAt = window.cutoffAt;
  const states = new Map<DgaiVenueId, DgaiVenueState>();
  const initial: Record<string, DgaiInitialBuildRecord> = {};
  const unknown: string[] = [];
  let initialBaseCost = new Decimal(0);
  let initialCashAfterBuild = new Decimal(0);
  let totalBaseBeforeTrades = new Decimal(0);

  for (const venueId of DGAI_VENUES) {
    const markBook = latestBookAtOrBefore(booksByVenue.get(venueId)!, initialAt);
    if (markBook === undefined) {
      unknown.push(`missing_initial_book:${venueId}`);
      continue;
    }
    const built = buildInitialDgaiInventory({
      venueId,
      book: markBook,
      initialUsdt,
      initialBaseUsd,
      feeBps: fees[venueId]!,
      constraint: constraints[venueId]!,
    });
    if (built.ok === false) {
      unknown.push(`${built.reason}:${venueId}`);
      continue;
    }
    states.set(venueId, built.value.state);
    initial[venueId] = built.value.record;
    initialBaseCost = initialBaseCost.plus(built.value.record.baseCostUsd);
    initialCashAfterBuild = initialCashAfterBuild.plus(built.value.record.usdtAfterBuildUsd);
    totalBaseBeforeTrades = totalBaseBeforeTrades.plus(built.value.record.baseQty);
  }
  const initialNav = initialUsdt.plus(initialBaseUsd).mul(DGAI_VENUES.length);

  const rejections: Record<string, number> = {};
  const directions: Record<string, DgaiDirectionAudit> = {};
  for (const buyVenueId of DGAI_VENUES) {
    for (const sellVenueId of DGAI_VENUES) {
      if (buyVenueId === sellVenueId) continue;
      directions[`${buyVenueId}->${sellVenueId}`] = {
        triggerEvaluations: 0,
        grossSignalCount: 0,
        probeAttempts: 0,
        probeNetPositiveCount: 0,
        actualTradeCount: 0,
        actualCashFlowUsd: new Decimal(0),
      };
    }
  }

  const trades: DgaiTrade[] = [];
  const seenExecutionKeys = new Set<string>();
  let candidateExecutionKeys = 0;
  let duplicateExecutionKeysRejected = 0;
  let cumulativeCashFlow = new Decimal(0);
  const triggerBooks = window.books.filter(
    (book) => book.fetchedAt >= initialAt && book.fetchedAt <= endAt,
  );

  if (states.size === DGAI_VENUES.length) {
    for (const trigger of triggerBooks) {
      const referenceVenueId: DgaiVenueId = trigger.venueId === 'gateio' ? 'bitget' : 'gateio';
      const referenceBooks = booksByVenue.get(referenceVenueId)!;
      const reference = latestBookAtOrBefore(referenceBooks, trigger.fetchedAt);
      if (reference === undefined) {
        increment(rejections, 'no_reference_book');
        continue;
      }
      if (trigger.fetchedAt - reference.fetchedAt > maxBookAgeMs) {
        increment(rejections, 'stale_reference_book');
        continue;
      }
      if (
        trigger.bids.length === 0 ||
        trigger.asks.length === 0 ||
        reference.bids.length === 0 ||
        reference.asks.length === 0
      ) {
        increment(rejections, 'empty_execution_book');
        continue;
      }
      for (const direction of [
        'buy_reference_sell_trigger',
        'buy_trigger_sell_reference',
      ] as const) {
        const buyVenueId = (
          direction === 'buy_reference_sell_trigger' ? referenceVenueId : trigger.venueId
        ) as DgaiVenueId;
        const sellVenueId = (
          direction === 'buy_reference_sell_trigger' ? trigger.venueId : referenceVenueId
        ) as DgaiVenueId;
        const audit = directions[`${buyVenueId}->${sellVenueId}`]!;
        audit.triggerEvaluations += 1;

        const buySignalPrice =
          buyVenueId === trigger.venueId ? trigger.asks[0]!.price : reference.asks[0]!.price;
        const sellSignalPrice =
          sellVenueId === trigger.venueId ? trigger.bids[0]!.price : reference.bids[0]!.price;
        const signalGrossBps = sellSignalPrice
          .minus(buySignalPrice)
          .div(buySignalPrice)
          .mul(TEN_THOUSAND);
        if (signalGrossBps.gt(0)) audit.grossSignalCount += 1;

        const executionAt = trigger.fetchedAt + latencyMs;
        const selected = selectExecutionBooksAt({
          buyBooks: booksByVenue.get(buyVenueId)!,
          sellBooks: booksByVenue.get(sellVenueId)!,
          executionTime: executionAt,
          maxGapMs: maxBookAgeMs,
        });
        if (selected.ok === false) {
          increment(
            rejections,
            selected.reason === 'no_execution_book'
              ? 'execution_book_missing'
              : selected.reason === 'stale_execution_book'
                ? 'execution_book_stale'
                : 'execution_gap_exceeded',
          );
          continue;
        }
        const buyBook = selected.selection.buyBook;
        const sellBook = selected.selection.sellBook;
        if (buyBook.asks.length === 0 || sellBook.bids.length === 0) {
          increment(rejections, 'empty_execution_book');
          continue;
        }
        const buyFeeBps = fees[buyVenueId]!;
        const sellFeeBps = fees[sellVenueId]!;
        const probe = evaluateExecutableProbe({
          buyBook,
          sellBook,
          requestedQuoteUsd: options.clipUsd,
          buyFeeBps,
          sellFeeBps,
        });
        if (probe === null) {
          increment(rejections, 'insufficient_executable_depth');
          continue;
        }
        audit.probeAttempts += 1;
        if (probe.netBps.gt(0)) audit.probeNetPositiveCount += 1;
        if (!takerNetPassesThreshold(probe.netBps, options.minNetBps)) {
          increment(rejections, 'below_executable_net');
          continue;
        }

        const buyState = states.get(buyVenueId)!;
        const sellState = states.get(sellVenueId)!;
        const spendableQuote = takerBuyQuoteBudget(buyState.usdt, buyFeeBps);
        const buyBudget = spendableQuote.lt(options.clipUsd) ? spendableQuote : options.clipUsd;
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
        const commonConstraint = commonTakerOrderConstraint(
          constraints[buyVenueId]!,
          constraints[sellVenueId]!,
        );
        const quantity = fitTakerQuantity(
          targetBase,
          sellState.base,
          commonConstraint,
          Decimal.min(buyBook.asks[0]!.price, sellBook.bids[0]!.price),
        );
        if (quantity === null) {
          increment(rejections, 'below_order_constraints');
          continue;
        }
        const buy = walkBuyBaseWithinTakerBudget(buyBook.asks, quantity, buyBudget);
        if (buy.baseAmount.lt(quantity)) {
          increment(rejections, 'matched_zero');
          continue;
        }
        const sell = walkSellBids(sellBook.bids, buy.baseAmount);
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
        if (!takerNetPassesThreshold(actualNetBps, options.minNetBps)) {
          increment(rejections, 'actual_below_executable_net');
          continue;
        }

        candidateExecutionKeys += 1;
        const executionKey = takerExecutionOpportunityKey({ buyBook, sellBook });
        if (seenExecutionKeys.has(executionKey)) {
          duplicateExecutionKeysRejected += 1;
          increment(rejections, 'duplicate_execution_event');
          continue;
        }
        const postTradeSellBase = sellState.base.minus(sell.baseAmount);
        if (
          options.inventoryPolicy === 'liquidatable_residual_guard' &&
          !isResidualLiquidatable({
            quantity: postTradeSellBase,
            book: sellBook,
            constraint: constraints[sellVenueId]!,
          })
        ) {
          increment(rejections, 'unsafe_residual_inventory');
          continue;
        }

        const partialReasons: string[] = [];
        if (spendableQuote.lt(options.clipUsd)) partialReasons.push('buy_cash');
        if (sellState.base.lt(buyAtBudget.baseAmount)) partialReasons.push('sell_inventory');
        if (!buyAtBudget.filled) partialReasons.push('buy_depth');
        if (!sellAtInventory.filled) partialReasons.push('sell_depth');

        seenExecutionKeys.add(executionKey);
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
            `negative balance after ${buyVenueId}->${sellVenueId} at trigger ${trigger.id}`,
          );
        }
        if (buyState.usdt.lt(buyState.minUsdt)) buyState.minUsdt = buyState.usdt;
        if (sellState.usdt.lt(sellState.minUsdt)) sellState.minUsdt = sellState.usdt;
        if (buyState.base.lt(buyState.minBase)) buyState.minBase = buyState.base;
        if (sellState.base.lt(sellState.minBase)) sellState.minBase = sellState.base;
        cumulativeCashFlow = cumulativeCashFlow.plus(cashFlow);
        audit.actualTradeCount += 1;
        audit.actualCashFlowUsd = audit.actualCashFlowUsd.plus(cashFlow);
        trades.push({
          at: executionAt,
          triggerId: trigger.id,
          triggerFetchedAt: trigger.fetchedAt,
          triggerVenueId: trigger.venueId as DgaiVenueId,
          buyVenueId,
          sellVenueId,
          executionOpportunityKey: executionKey,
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
          buyBookId: buyBook.id,
          sellBookId: sellBook.id,
          buyBookFetchedAt: buyBook.fetchedAt,
          sellBookFetchedAt: sellBook.fetchedAt,
          buyBookAgeMs: selected.selection.buyBookAgeMs,
          sellBookAgeMs: selected.selection.sellBookAgeMs,
          bookGapMs: selected.selection.gapMs,
          partial: partialReasons.length > 0,
          partialReasons: [...new Set(partialReasons)],
          buyLevelsConsumed: buy.levelsConsumed,
          sellLevelsConsumed: sell.levelsConsumed,
          postTradeBuyBase: buyState.base,
          postTradeSellBase: sellState.base,
        });
      }
    }
  }

  let preLiquidationCash = new Decimal(0);
  let totalBaseAfterTrades = new Decimal(0);
  const finalBeforeLiquidation: DgaiRunResult['finalBeforeLiquidation'] = {};
  for (const venueId of DGAI_VENUES) {
    const state = states.get(venueId);
    if (state === undefined) continue;
    const finalBook = latestBookAtOrBefore(booksByVenue.get(venueId)!, endAt);
    if (finalBook !== undefined) state.lastMid = midPrice(finalBook);
    finalBeforeLiquidation[venueId] = {
      usdtUsd: state.usdt,
      baseQty: state.base,
      lastMidPrice: state.lastMid,
      baseValueUsd: state.base.mul(state.lastMid),
    };
    preLiquidationCash = preLiquidationCash.plus(state.usdt);
    totalBaseAfterTrades = totalBaseAfterTrades.plus(state.base);
  }

  const liquidationVenues: DgaiRunResult['liquidation']['venues'] = {};
  let totalLiquidationProceeds = new Decimal(0);
  let totalLiquidationFees = new Decimal(0);
  let totalResidualBase = new Decimal(0);
  let liquidationComplete = states.size === DGAI_VENUES.length;
  let totalBaseBeforeLiquidation = new Decimal(0);
  for (const venueId of DGAI_VENUES) {
    const state = states.get(venueId);
    if (state === undefined) {
      liquidationComplete = false;
      liquidationVenues[venueId] = {
        preBaseQty: new Decimal(0),
        soldBaseQty: new Decimal(0),
        grossProceedsUsd: new Decimal(0),
        feeUsd: new Decimal(0),
        residualBaseQty: new Decimal(0),
        cashAfterUsd: new Decimal(0),
        complete: false,
        unknown: [`missing_initial_state:${venueId}`],
      };
      continue;
    }
    const preBase = state.base;
    totalBaseBeforeLiquidation = totalBaseBeforeLiquidation.plus(preBase);
    const finalBook = latestBookAtOrBefore(booksByVenue.get(venueId)!, endAt);
    if (finalBook === undefined) {
      liquidationComplete = false;
      unknown.push(`missing_final_book:${venueId}`);
      liquidationVenues[venueId] = {
        preBaseQty: preBase,
        soldBaseQty: new Decimal(0),
        grossProceedsUsd: new Decimal(0),
        feeUsd: new Decimal(0),
        residualBaseQty: preBase,
        cashAfterUsd: state.usdt,
        complete: false,
        unknown: [`missing_final_book:${venueId}`],
      };
      totalResidualBase = totalResidualBase.plus(preBase);
      continue;
    }
    const sale = simulateDgaiLiquidationSale({
      quantity: preBase,
      book: finalBook,
      constraint: constraints[venueId]!,
      feeBps: fees[venueId]!,
      label: venueId,
    });
    if (!sale.complete) liquidationComplete = false;
    for (const reason of sale.unknown) unknown.push(reason);
    state.base = state.base.minus(sale.soldBaseQty);
    state.usdt = state.usdt.plus(sale.grossProceedsUsd).minus(sale.feeUsd);
    totalResidualBase = totalResidualBase.plus(sale.residualBaseQty);
    totalLiquidationProceeds = totalLiquidationProceeds.plus(sale.grossProceedsUsd);
    totalLiquidationFees = totalLiquidationFees.plus(sale.feeUsd);
    liquidationVenues[venueId] = {
      preBaseQty: preBase,
      soldBaseQty: sale.soldBaseQty,
      grossProceedsUsd: sale.grossProceedsUsd,
      feeUsd: sale.feeUsd,
      residualBaseQty: sale.residualBaseQty,
      cashAfterUsd: state.usdt,
      complete: sale.complete,
      unknown: sale.unknown,
    };
  }
  if (totalResidualBase.gt(0)) liquidationComplete = false;
  let finalCash = new Decimal(0);
  for (const state of states.values()) finalCash = finalCash.plus(state.usdt);
  const strategyPnl = liquidationComplete ? finalCash.minus(initialNav) : null;

  const buyHoldVenues: DgaiRunResult['buyHold']['venues'] = {};
  let buyHoldMarkValue = new Decimal(0);
  let buyHoldLiquidationValue = new Decimal(0);
  let buyHoldResidual = new Decimal(0);
  let buyHoldComplete = states.size === DGAI_VENUES.length;
  for (const venueId of DGAI_VENUES) {
    const state = states.get(venueId);
    if (state === undefined) {
      buyHoldComplete = false;
      continue;
    }
    const finalBook = latestBookAtOrBefore(booksByVenue.get(venueId)!, endAt);
    if (finalBook === undefined) {
      buyHoldComplete = false;
      unknown.push(`missing_buyhold_final_book:${venueId}`);
      continue;
    }
    const build = initial[venueId];
    if (build === undefined) {
      buyHoldComplete = false;
      unknown.push(`missing_buyhold_initial_build:${venueId}`);
      continue;
    }
    const cashAfterBuild = initialUsdt.plus(initialBaseUsd).minus(build.baseCostUsd);
    const finalMid = midPrice(finalBook);
    const markValue = cashAfterBuild.plus(state.initialBaseQty.mul(finalMid));
    buyHoldMarkValue = buyHoldMarkValue.plus(markValue);
    const sale = simulateDgaiLiquidationSale({
      quantity: state.initialBaseQty,
      book: finalBook,
      constraint: constraints[venueId]!,
      feeBps: fees[venueId]!,
      label: `buyhold_${venueId}`,
    });
    if (!sale.complete) buyHoldComplete = false;
    for (const reason of sale.unknown) unknown.push(reason);
    const liquidationValue = cashAfterBuild.plus(sale.grossProceedsUsd).minus(sale.feeUsd);
    buyHoldLiquidationValue = buyHoldLiquidationValue.plus(liquidationValue);
    buyHoldResidual = buyHoldResidual.plus(sale.residualBaseQty);
    buyHoldVenues[venueId] = {
      finalMidPrice: finalMid,
      finalBidPrice: finalBook.bids[0]!.price,
      initialBaseQty: state.initialBaseQty,
      markValueUsd: markValue,
      liquidationValueUsd: liquidationValue,
      residualBaseQty: sale.residualBaseQty,
      complete: sale.complete,
      unknown: sale.unknown,
    };
  }
  if (buyHoldResidual.gt(0)) buyHoldComplete = false;
  const buyHoldMarkPnl = buyHoldComplete ? buyHoldMarkValue.minus(initialNav) : null;
  const buyHoldLiquidationPnl = buyHoldComplete ? buyHoldLiquidationValue.minus(initialNav) : null;

  const preLiquidationCashIdentityResidual = preLiquidationCash
    .minus(initialCashAfterBuild)
    .minus(cumulativeCashFlow);
  const finalCashIdentityResidual = finalCash
    .minus(initialCashAfterBuild)
    .minus(cumulativeCashFlow)
    .minus(totalLiquidationProceeds)
    .plus(totalLiquidationFees);
  const pnlIdentityResidual = finalCash
    .minus(initialNav)
    .minus(cumulativeCashFlow)
    .minus(totalLiquidationProceeds)
    .plus(totalLiquidationFees)
    .plus(initialBaseCost);
  const tolerance = new Decimal('1e-18');
  const cashBalanced =
    preLiquidationCashIdentityResidual.abs().lte(tolerance) &&
    finalCashIdentityResidual.abs().lte(tolerance) &&
    pnlIdentityResidual.abs().lte(tolerance) &&
    totalBaseAfterTrades.eq(totalBaseBeforeTrades);

  const minimumBalances: DgaiRunResult['minimumBalances'] = {};
  for (const venueId of DGAI_VENUES) {
    const state = states.get(venueId);
    if (state === undefined) continue;
    minimumBalances[venueId] = { minUsdtUsd: state.minUsdt, minBaseQty: state.minBase };
  }
  const directionCount = Object.values(directions).filter(
    (direction) => direction.actualTradeCount > 0,
  ).length;
  const uniqueAcceptedKeys = new Set(trades.map((trade) => trade.executionOpportunityKey)).size;
  if (uniqueAcceptedKeys !== trades.length) {
    throw new Error('single-event policy violated: duplicate accepted execution key');
  }

  return {
    window: {
      captureStartAt: window.captureStartAt,
      cutoffAt: window.cutoffAt,
      windowMs: window.windowMs,
      firstAt: window.firstAt,
      lastAt: window.lastAt,
      rowsRead: window.rowsRead,
      venueBookCounts: window.venueBookCounts,
    },
    options: {
      clipUsd: options.clipUsd,
      minNetBps: options.minNetBps,
      inventoryPolicy: options.inventoryPolicy,
      latencyMs,
      maxBookAgeMs,
      initialUsdt,
      initialBaseUsd,
      feesBps: Object.fromEntries(DGAI_VENUES.map((venueId) => [venueId, fees[venueId]!])),
    },
    initial,
    initialNavUsd: initialNav,
    trades,
    rejections,
    unknown,
    directions,
    minimumBalances,
    finalBeforeLiquidation,
    liquidation: {
      at: endAt,
      venues: liquidationVenues,
      totalBaseBefore: totalBaseBeforeLiquidation,
      totalGrossProceedsUsd: totalLiquidationProceeds,
      totalFeesUsd: totalLiquidationFees,
      residualBaseQty: totalResidualBase,
      finalCashUsd: finalCash,
      complete: liquidationComplete,
      strategyPnlUsd: strategyPnl,
    },
    buyHold: {
      venues: buyHoldVenues,
      markToMarketPnlUsd: buyHoldMarkPnl,
      liquidationPnlUsd: buyHoldLiquidationPnl,
      residualBaseQty: buyHoldResidual,
      complete: buyHoldComplete,
    },
    cashConservation: {
      initialNavUsd: initialNav,
      initialBaseCostUsd: initialBaseCost,
      initialCashAfterBuildUsd: initialCashAfterBuild,
      tradeCashFlowUsd: cumulativeCashFlow,
      liquidationGrossProceedsUsd: totalLiquidationProceeds,
      liquidationFeesUsd: totalLiquidationFees,
      finalCashUsd: finalCash,
      preLiquidationCashIdentityResidualUsd: preLiquidationCashIdentityResidual,
      finalCashIdentityResidualUsd: finalCashIdentityResidual,
      pnlIdentityResidualUsd: pnlIdentityResidual,
      totalBaseBeforeTrades,
      totalBaseAfterTrades,
      totalBaseBeforeLiquidation,
      balanced: cashBalanced,
    },
    eventAudit: {
      policy: 'one_execution_book_pair_once',
      candidateExecutionKeys,
      acceptedTrades: trades.length,
      duplicateExecutionKeysRejected,
      uniqueAcceptedKeys,
    },
    metrics: {
      tradeCount: trades.length,
      directionCount,
      twoWay: directionCount >= 2,
      completeLiquidation: liquidationComplete,
      strategyPnlUsd: strategyPnl,
      buyHoldLiquidationPnlUsd: buyHoldLiquidationPnl,
      beatsBuyHoldLiquidation:
        strategyPnl === null || buyHoldLiquidationPnl === null
          ? null
          : strategyPnl.gt(buyHoldLiquidationPnl),
    },
  };
}

export interface DgaiSelectionCandidate {
  id: string;
  clipUsd: Decimal;
  minNetBps: Decimal;
  inventoryPolicy: DgaiInventoryPolicy;
  durationMs: number;
  tradeCount: number;
  directionCount: number;
  completeLiquidation: boolean;
  strategyPnlUsd: Decimal | null;
  buyHoldLiquidationPnlUsd: Decimal | null;
  cashBalanced: boolean;
  unknown: string[];
}

export interface DgaiSelectionCriteria {
  minTrainingTrades: number;
  minDirections: number;
  minDurationMs: number;
}

export interface DgaiSelectionResult {
  status:
    | 'SELECTED_FOR_FORWARD_TEST'
    | 'REJECTED_INSUFFICIENT_TRAINING_TRADES'
    | 'REJECTED_NO_COMPLETE_POSITIVE_LIQUIDATION'
    | 'REJECTED_CASH_OR_UNKNOWN';
  selected: DgaiSelectionCandidate | null;
  bestObserved: DgaiSelectionCandidate | null;
  eligibleIds: string[];
  reasons: string[];
}

export function selectDgaiTrainingParameters(
  candidates: readonly DgaiSelectionCandidate[],
  criteria: DgaiSelectionCriteria = {
    minTrainingTrades: DGAI_DEFAULT_MIN_TRADES,
    minDirections: 2,
    minDurationMs: DGAI_MIN_TRAINING_DURATION_MS,
  },
): DgaiSelectionResult {
  if (candidates.length === 0) {
    return {
      status: 'REJECTED_INSUFFICIENT_TRAINING_TRADES',
      selected: null,
      bestObserved: null,
      eligibleIds: [],
      reasons: ['no_candidates'],
    };
  }
  const completePositive = candidates.filter(
    (candidate) =>
      candidate.completeLiquidation &&
      candidate.strategyPnlUsd !== null &&
      candidate.strategyPnlUsd.gt(0) &&
      (candidate.buyHoldLiquidationPnlUsd === null ||
        candidate.strategyPnlUsd.gt(candidate.buyHoldLiquidationPnlUsd)),
  );
  const bestObserved =
    completePositive.length === 0
      ? null
      : [...completePositive].sort((left, right) =>
          right.strategyPnlUsd!.comparedTo(left.strategyPnlUsd!),
        )[0]!;
  const eligible = candidates.filter(
    (candidate) =>
      candidate.completeLiquidation &&
      candidate.cashBalanced &&
      candidate.unknown.length === 0 &&
      candidate.strategyPnlUsd !== null &&
      candidate.strategyPnlUsd.gt(0) &&
      candidate.buyHoldLiquidationPnlUsd !== null &&
      candidate.strategyPnlUsd.gt(candidate.buyHoldLiquidationPnlUsd) &&
      candidate.tradeCount >= criteria.minTrainingTrades &&
      candidate.directionCount >= criteria.minDirections &&
      candidate.durationMs >= criteria.minDurationMs,
  );
  if (eligible.length > 0) {
    const selected = [...eligible].sort((left, right) =>
      right.strategyPnlUsd!.comparedTo(left.strategyPnlUsd!),
    )[0]!;
    return {
      status: 'SELECTED_FOR_FORWARD_TEST',
      selected,
      bestObserved,
      eligibleIds: eligible.map((candidate) => candidate.id),
      reasons: [],
    };
  }
  const hasCompletePositive = completePositive.length > 0;
  const cashOrUnknownFailure = candidates.every(
    (candidate) => !candidate.cashBalanced || candidate.unknown.length > 0,
  );
  const reasons: string[] = [];
  if (!hasCompletePositive) {
    reasons.push('no_complete_positive_liquidation');
    return {
      status: 'REJECTED_NO_COMPLETE_POSITIVE_LIQUIDATION',
      selected: null,
      bestObserved,
      eligibleIds: [],
      reasons,
    };
  }
  if (cashOrUnknownFailure) {
    reasons.push('cash_or_unknown_failure');
    return {
      status: 'REJECTED_CASH_OR_UNKNOWN',
      selected: null,
      bestObserved,
      eligibleIds: [],
      reasons,
    };
  }
  const maxTrades = Math.max(...candidates.map((candidate) => candidate.tradeCount));
  const maxDirections = Math.max(...candidates.map((candidate) => candidate.directionCount));
  if (maxTrades < criteria.minTrainingTrades) reasons.push('trade_count_below_minimum');
  if (maxDirections < criteria.minDirections) reasons.push('two_way_direction_evidence_missing');
  if (Math.max(...candidates.map((candidate) => candidate.durationMs)) < criteria.minDurationMs) {
    reasons.push('training_duration_below_minimum');
  }
  for (const candidate of completePositive) {
    if (candidate.tradeCount < criteria.minTrainingTrades) {
      reasons.push(`candidate_trade_count_below_minimum:${candidate.id}`);
    }
  }
  return {
    status: 'REJECTED_INSUFFICIENT_TRAINING_TRADES',
    selected: null,
    bestObserved,
    eligibleIds: [],
    reasons,
  };
}
