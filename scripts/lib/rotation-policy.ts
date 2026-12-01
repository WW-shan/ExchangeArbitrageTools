import { Decimal, TEN_THOUSAND, ZERO, ceilToStep, commonAmountStep, floorToStep } from '@arb/core';
import { walkBuyAsks, walkSellBids, type BookLevel, type TickBook } from './tick-backtest.js';

/**
 * Pure inventory-rotation policy for the two-venue S1 research ledgers.
 *
 * Accounting invariant: selling base is a conversion of inventory into cash,
 * not revenue. `proceedsUsd` is therefore reported separately from
 * `realizedPnlUsd` and `equityDeltaUsd`. A liquidation that raises $80 from
 * inventory with $100 cost basis is a -$20 realization, never +$80 of profit.
 *
 * Integration contract:
 * - Call `planRotation` once per decision tick.
 * - Only `ARBITRAGE` authorises a new two-leg batch. `REBALANCE` and
 *   `LIQUIDATE` are inventory-only actions.
 * - If the action is not `ARBITRAGE`, the caller must skip the normal S1 signal
 *   selector for that tick.
 * - When `ARBITRAGE` is returned, use `direction` and `plannedBaseAmount` as a
 *   planning hint only. The live executor must still re-read the book at fill
 *   time and enforce FOK/order constraints.
 * - Fit tunable band parameters with `fitRotationPolicyFromTrain` on the train
 *   split only, then freeze them for the test split. `planRotation` is stateless
 *   and never looks ahead: every input book/reference timestamp must be at or
 *   before `decisionAt`.
 */

export const ROTATION_VENUES = ['gateio', 'bitget'] as const;
export type RotationVenueId = (typeof ROTATION_VENUES)[number];
const ONE = new Decimal(1);
const MAX_FEE_BPS = new Decimal(10_000);
const EPSILON = new Decimal('1e-12');

export interface RotationVenueInventory {
  usdt: Decimal;
  base: Decimal;
  costBasisUsd: Decimal;
}

export interface RotationMarketRules {
  amountStep: Decimal;
  minAmount?: Decimal;
  minNotional?: Decimal;
}

export interface RotationDirection {
  buyVenueId: RotationVenueId;
  sellVenueId: RotationVenueId;
}

export interface RotationPreviousBatch {
  direction: RotationDirection;
  executedAt: number;
}

export interface RotationReferencePrice {
  priceUsd: Decimal;
  observedAt: number;
  source: 'mid' | 'mark' | 'last';
}

export interface RotationPolicyTargets {
  /** Target share of each venue's equity held as base, e.g. 0.5 for two-way rotation. */
  targetBaseRatio: Decimal;
  /** Allowed absolute deviation from targetBaseRatio before inventory is considered imbalanced. */
  maxDeviationRatio: Decimal;
  minUsdtReserveUsd: Decimal;
  targetUsdtReserveUsd: Decimal;
  maxInventoryAgeMs: number;
  maxBookAgeMs: number;
  minArbitrageCashPnlUsd: Decimal;
  minEconomicPnlUsd: Decimal;
  /** Cash pnl must cover this multiple of the acquired inventory's executable exit cost. */
  exitCoverageRatio: Decimal;
  notionalCapUsd?: Decimal;
  requirePositiveExecutableEquityDelta?: boolean;
  /** Opt-in terminal age rule. It realizes a real loss and must not be counted as revenue. */
  liquidateOnMaxAge?: boolean;
}

export interface RotationPolicyInput {
  symbol: string;
  decisionAt: number;
  books: Readonly<Record<RotationVenueId, TickBook>>;
  inventories: Readonly<Record<RotationVenueId, RotationVenueInventory>>;
  markets: Readonly<Record<RotationVenueId, RotationMarketRules>>;
  fees: Readonly<Record<RotationVenueId, Decimal>>;
  inventoryAgeMs: Readonly<Record<RotationVenueId, number>>;
  targets: RotationPolicyTargets;
  /** Same initial balances used to measure buy-and-hold opportunity cost at current books. */
  buyHoldInitialInventories?: Readonly<Record<RotationVenueId, RotationVenueInventory>>;
  referencePrice?: RotationReferencePrice;
  previousBatch?: RotationPreviousBatch;
  forceFullLiquidation?: boolean;
}

export type RotationAction = 'WAIT' | 'ARBITRAGE' | 'REBALANCE' | 'LIQUIDATE';

export type RotationReasonCode =
  | 'arbitrage_after_exit_cost'
  | 'arbitrage_below_min_cash_pnl'
  | 'arbitrage_below_exit_coverage'
  | 'arbitrage_worsens_inventory'
  | 'cash_reserve_restored'
  | 'excess_inventory_reduced'
  | 'inventory_age_exceeded'
  | 'forced_full_liquidation'
  | 'minimum_size_blocked'
  | 'insufficient_depth'
  | 'insufficient_buy_balance'
  | 'insufficient_sell_inventory'
  | 'below_min_amount'
  | 'below_min_notional'
  | 'notional_cap_exceeded'
  | 'negative_executable_equity_delta'
  | 'stale_or_future_book'
  | 'no_reference_price'
  | 'no_arbitrage'
  | 'target_satisfied'
  | 'no_executable_action';

export type RotationCandidateRejection =
  | 'insufficient_buy_balance'
  | 'insufficient_sell_inventory'
  | 'insufficient_depth'
  | 'below_min_amount'
  | 'below_min_notional'
  | 'notional_cap_exceeded'
  | 'arbitrage_below_min_cash_pnl'
  | 'arbitrage_below_exit_coverage'
  | 'arbitrage_worsens_inventory'
  | 'negative_executable_equity_delta';

export interface RotationVenueSnapshot {
  venueId: RotationVenueId;
  usdt: Decimal;
  base: Decimal;
  costBasisUsd: Decimal;
  baseValueUsd: Decimal;
  equityUsd: Decimal;
  executableExitProceedsUsd: Decimal;
  executableEquityUsd: Decimal;
  liquidatableBase: Decimal;
  unliquidatableBase: Decimal;
  inventoryRealizablePnlUsd: Decimal;
  baseRatio: Decimal;
  deviationRatio: Decimal;
  cashReserveOk: boolean;
}

export interface RotationInventorySnapshot {
  referencePriceUsd: Decimal;
  referencePriceSource: 'provided' | 'mid';
  venues: Record<RotationVenueId, RotationVenueSnapshot>;
  totalUsdtUsd: Decimal;
  totalBase: Decimal;
  totalBaseValueUsd: Decimal;
  totalEquityUsd: Decimal;
  totalExecutableExitProceedsUsd: Decimal;
  totalExecutableEquityUsd: Decimal;
  totalCostBasisUsd: Decimal;
  totalInventoryRealizablePnlUsd: Decimal;
  buyHoldEquityUsd: Decimal | null;
  strategyGainVsBuyHoldUsd: Decimal | null;
  maxDeviationRatio: Decimal;
  cashShortVenueIds: RotationVenueId[];
  overweightVenueIds: RotationVenueId[];
  underweightVenueIds: RotationVenueId[];
  oldestInventoryAgeMs: number;
}

export interface RotationVenueProjection {
  usdt: Decimal;
  base: Decimal;
  costBasisUsd: Decimal;
  baseValueUsd: Decimal;
  equityUsd: Decimal;
  baseRatio: Decimal;
  deviationRatio: Decimal;
}

export interface RotationBuyLeg {
  venueId: RotationVenueId;
  bookId: number;
  baseAmount: Decimal;
  costUsd: Decimal;
  baseFeeAmount: Decimal;
  baseFeeValueUsd: Decimal;
  baseNetAmount: Decimal;
  averagePriceUsd: Decimal;
}

export interface RotationSellLeg {
  venueId: RotationVenueId;
  bookId: number;
  baseAmount: Decimal;
  grossProceedsUsd: Decimal;
  feeUsd: Decimal;
  netProceedsUsd: Decimal;
  costBasisRemovedUsd: Decimal;
  realizedPnlUsd: Decimal;
  averagePriceUsd: Decimal;
}

export interface RotationArbitrageAssessment {
  direction: RotationDirection;
  plannedBaseAmount: Decimal;
  buyBookId: number;
  sellBookId: number;
  buyCostUsd: Decimal;
  buyBaseNetAmount: Decimal;
  buyFeeValueUsd: Decimal;
  sellGrossProceedsUsd: Decimal;
  sellFeeUsd: Decimal;
  sellNetProceedsUsd: Decimal;
  sellCostBasisRemovedUsd: Decimal;
  sellRealizedPnlUsd: Decimal;
  batchCashPnlUsd: Decimal;
  batchCashPnlBps: Decimal;
  acquiredInventoryExitValueUsd: Decimal;
  acquiredInventoryExitCostUsd: Decimal;
  coveragePnlUsd: Decimal;
  executableEquityDeltaUsd: Decimal;
  deviationBefore: Decimal;
  deviationAfter: Decimal;
  projectedVenues: Record<RotationVenueId, RotationVenueProjection>;
  accepted: boolean;
  rejectionReasons: RotationCandidateRejection[];
  reversalOfPrevious: boolean;
}

export type RotationPlanKind = 'arbitrage' | 'raise_cash' | 'reduce_inventory' | 'liquidate';

export interface RotationPlan {
  kind: RotationPlanKind;
  direction: RotationDirection | null;
  plannedBaseAmount: Decimal;
  buyLeg: RotationBuyLeg | null;
  sellLegs: RotationSellLeg[];
  projectedVenues: Record<RotationVenueId, RotationVenueProjection>;
  /** Cash raised/returned by sells. This is inventory conversion, not profit. */
  proceedsUsd: Decimal;
  /** Realized pnl versus cost basis. It can be negative even when proceedsUsd is positive. */
  realizedPnlUsd: Decimal;
  /** Cash spread of an arbitrage batch; not the total-equity pnl. */
  batchCashPnlUsd: Decimal;
  acquiredInventoryExitCostUsd: Decimal;
  /** batchCashPnlUsd minus acquiredInventoryExitCostUsd. */
  coveragePnlUsd: Decimal;
  /** Change in total liquidation equity at the current executable books. */
  executableEquityDeltaUsd: Decimal;
  warnings: string[];
}

export interface RotationDecision {
  action: RotationAction;
  reasonCode: RotationReasonCode;
  reason: string;
  snapshot: RotationInventorySnapshot | null;
  bestArbitrage: RotationArbitrageAssessment | null;
  plan: RotationPlan | null;
  previousDirection: RotationDirection | null;
  arbitrageRejections: Record<string, number>;
  warnings: string[];
}

export interface RotationTrainingObservation {
  venues: Record<RotationVenueId, RotationVenueInventory>;
  referencePriceUsd: Decimal;
}

export interface RotationFitOptions {
  targetBaseRatio?: Decimal;
  deviationQuantile?: number;
  minDeviationRatio?: Decimal;
  maxDeviationRatioCap?: Decimal;
}

export interface RotationFitResult {
  targetBaseRatio: Decimal;
  maxDeviationRatio: Decimal;
  sampleCount: number;
  fitScope: 'train_only';
}

export interface BuyAndHoldBaselineInput {
  symbol: string;
  inventories: Readonly<Record<RotationVenueId, RotationVenueInventory>>;
  books: Readonly<Record<RotationVenueId, TickBook>>;
  fees: Readonly<Record<RotationVenueId, Decimal>>;
}

export interface BuyAndHoldBaseline {
  usdtUsd: Decimal;
  executableExitProceedsUsd: Decimal;
  equityUsd: Decimal;
}

type InternalBook = TickBook;

interface SellWalk {
  baseAmount: Decimal;
  grossProceedsUsd: Decimal;
  feeUsd: Decimal;
  netProceedsUsd: Decimal;
  filled: boolean;
}

interface RebalanceAttempt {
  ok: true;
  plan: RotationPlan;
  reasonCode: RotationReasonCode;
  warnings: string[];
}

type RebalanceAttemptResult =
  RebalanceAttempt | { ok: false; reason: RotationCandidateRejection; warnings: string[] };

function assertFinite(value: Decimal, label: string): void {
  if (!value.isFinite()) throw new Error(`${label} must be finite`);
}

function assertNonNegative(value: Decimal, label: string): void {
  assertFinite(value, label);
  if (value.lt(0)) throw new Error(`${label} must be non-negative`);
}

function assertPositive(value: Decimal, label: string): void {
  assertFinite(value, label);
  if (value.lte(0)) throw new Error(`${label} must be positive`);
}

function assertRatio(value: Decimal, label: string): void {
  assertFinite(value, label);
  if (value.lt(0) || value.gt(1)) throw new Error(`${label} must be between 0 and 1`);
}

function maxDecimal(...values: Decimal[]): Decimal {
  let result = values[0]!;
  for (const value of values.slice(1)) if (value.gt(result)) result = value;
  return result;
}

function minDecimal(...values: Decimal[]): Decimal {
  let result = values[0]!;
  for (const value of values.slice(1)) if (value.lt(result)) result = value;
  return result;
}

function feeRate(feeBps: Decimal): Decimal {
  return feeBps.div(TEN_THOUSAND);
}

function normalizeLevels(
  levels: readonly BookLevel[],
  side: 'bids' | 'asks',
  bookId: number,
): BookLevel[] {
  const normalized = levels.map((level) => {
    const price = new Decimal(level.price);
    const amount = new Decimal(level.amount);
    assertPositive(price, `book ${bookId} ${side} price`);
    assertPositive(amount, `book ${bookId} ${side} amount`);
    return { price, amount };
  });
  normalized.sort((left, right) =>
    side === 'bids' ? right.price.comparedTo(left.price) : left.price.comparedTo(right.price),
  );
  return normalized;
}

function normalizeBook(book: TickBook, venueId: RotationVenueId, symbol: string): InternalBook {
  if (book.venueId !== venueId) {
    throw new Error(`book ${book.id} has venue ${book.venueId}, expected ${venueId}`);
  }
  if (book.unifiedSymbol.trim().toUpperCase() !== symbol) {
    throw new Error(`book ${book.id} has symbol ${book.unifiedSymbol}, expected ${symbol}`);
  }
  if (!Number.isInteger(book.id) || book.id < 0) {
    throw new Error('book id must be a non-negative integer');
  }
  if (!Number.isFinite(book.fetchedAt) || book.fetchedAt < 0) {
    throw new Error(`book ${book.id} fetchedAt must be a non-negative finite number`);
  }
  return {
    ...book,
    bids: normalizeLevels(book.bids, 'bids', book.id),
    asks: normalizeLevels(book.asks, 'asks', book.id),
  };
}

function validateInput(input: RotationPolicyInput): void {
  if (input.symbol.trim() === '') throw new Error('symbol must not be empty');
  if (!Number.isFinite(input.decisionAt) || input.decisionAt < 0) {
    throw new Error('decisionAt must be a non-negative finite number');
  }
  const targets = input.targets;
  assertRatio(targets.targetBaseRatio, 'targetBaseRatio');
  assertRatio(targets.maxDeviationRatio, 'maxDeviationRatio');
  assertNonNegative(targets.minUsdtReserveUsd, 'minUsdtReserveUsd');
  assertNonNegative(targets.targetUsdtReserveUsd, 'targetUsdtReserveUsd');
  if (targets.targetUsdtReserveUsd.lt(targets.minUsdtReserveUsd)) {
    throw new Error('targetUsdtReserveUsd must be at least minUsdtReserveUsd');
  }
  if (!Number.isFinite(targets.maxInventoryAgeMs) || targets.maxInventoryAgeMs < 0) {
    throw new Error('maxInventoryAgeMs must be a non-negative finite number');
  }
  if (!Number.isFinite(targets.maxBookAgeMs) || targets.maxBookAgeMs < 0) {
    throw new Error('maxBookAgeMs must be a non-negative finite number');
  }
  assertNonNegative(targets.minArbitrageCashPnlUsd, 'minArbitrageCashPnlUsd');
  assertNonNegative(targets.minEconomicPnlUsd, 'minEconomicPnlUsd');
  assertPositive(targets.exitCoverageRatio, 'exitCoverageRatio');
  if (targets.exitCoverageRatio.lt(1)) {
    throw new Error('exitCoverageRatio must be at least 1');
  }
  if (targets.notionalCapUsd !== undefined) {
    assertPositive(targets.notionalCapUsd, 'notionalCapUsd');
  }
  if (
    targets.requirePositiveExecutableEquityDelta !== undefined &&
    typeof targets.requirePositiveExecutableEquityDelta !== 'boolean'
  ) {
    throw new Error('requirePositiveExecutableEquityDelta must be a boolean');
  }
  if (targets.liquidateOnMaxAge !== undefined && typeof targets.liquidateOnMaxAge !== 'boolean') {
    throw new Error('liquidateOnMaxAge must be a boolean');
  }
  if (input.referencePrice !== undefined) {
    assertPositive(input.referencePrice.priceUsd, 'referencePrice.priceUsd');
    if (!Number.isFinite(input.referencePrice.observedAt) || input.referencePrice.observedAt < 0) {
      throw new Error('referencePrice.observedAt must be a non-negative finite number');
    }
  }
  if (input.buyHoldInitialInventories !== undefined) {
    for (const venue of ROTATION_VENUES) {
      const inventory = input.buyHoldInitialInventories[venue];
      assertNonNegative(inventory.usdt, `${venue} buyHoldInitial usdt`);
      assertNonNegative(inventory.base, `${venue} buyHoldInitial base`);
      assertNonNegative(inventory.costBasisUsd, `${venue} buyHoldInitial costBasisUsd`);
    }
  }
  if (input.previousBatch !== undefined) {
    if (!Number.isFinite(input.previousBatch.executedAt) || input.previousBatch.executedAt < 0) {
      throw new Error('previousBatch.executedAt must be a non-negative finite number');
    }
    if (input.previousBatch.direction.buyVenueId === input.previousBatch.direction.sellVenueId) {
      throw new Error('previousBatch direction must use two different venues');
    }
  }
  for (const venue of ROTATION_VENUES) {
    const inventory = input.inventories[venue];
    assertNonNegative(inventory.usdt, `${venue} usdt`);
    assertNonNegative(inventory.base, `${venue} base`);
    assertNonNegative(inventory.costBasisUsd, `${venue} costBasisUsd`);
    const market = input.markets[venue];
    if (market === undefined) throw new Error(`${venue} market rules are required`);
    assertPositive(market.amountStep, `${venue} amountStep`);
    if (market.minAmount !== undefined) assertNonNegative(market.minAmount, `${venue} minAmount`);
    if (market.minNotional !== undefined) {
      assertNonNegative(market.minNotional, `${venue} minNotional`);
    }
    const feeBps = input.fees[venue];
    assertNonNegative(feeBps, `${venue} feeBps`);
    if (feeBps.gte(MAX_FEE_BPS)) throw new Error(`${venue} feeBps must be below 10000`);
    const age = input.inventoryAgeMs[venue];
    if (!Number.isFinite(age) || age < 0) {
      throw new Error(`${venue} inventoryAgeMs must be a non-negative finite number`);
    }
  }
}

function bookMid(book: InternalBook): Decimal | undefined {
  const bestBid = book.bids[0]?.price;
  const bestAsk = book.asks[0]?.price;
  if (bestBid !== undefined && bestAsk !== undefined) return bestBid.plus(bestAsk).div(2);
  return bestBid ?? bestAsk;
}

function resolveReferencePrice(
  input: RotationPolicyInput,
  books: Readonly<Record<RotationVenueId, InternalBook>>,
):
  | { ok: true; price: Decimal; source: 'provided' | 'mid' }
  | { ok: false; reason: RotationReasonCode; warnings: string[] } {
  if (input.referencePrice !== undefined) {
    if (input.referencePrice.observedAt > input.decisionAt) {
      return {
        ok: false,
        reason: 'stale_or_future_book',
        warnings: ['reference_price_observed_after_decision'],
      };
    }
    if (input.decisionAt - input.referencePrice.observedAt > input.targets.maxBookAgeMs) {
      return {
        ok: false,
        reason: 'stale_or_future_book',
        warnings: ['reference_price_stale'],
      };
    }
    return { ok: true, price: input.referencePrice.priceUsd, source: 'provided' };
  }
  const gateMid = bookMid(books.gateio);
  const bitgetMid = bookMid(books.bitget);
  if (gateMid === undefined && bitgetMid === undefined) {
    return { ok: false, reason: 'no_reference_price', warnings: ['books_have_no_price'] };
  }
  if (gateMid !== undefined && bitgetMid !== undefined) {
    return { ok: true, price: gateMid.plus(bitgetMid).div(2), source: 'mid' };
  }
  return { ok: true, price: gateMid ?? bitgetMid!, source: 'mid' };
}

function sellWalk(book: InternalBook, base: Decimal, feeBps: Decimal): SellWalk {
  if (base.lte(0)) {
    return {
      baseAmount: ZERO,
      grossProceedsUsd: ZERO,
      feeUsd: ZERO,
      netProceedsUsd: ZERO,
      filled: true,
    };
  }
  const sell = walkSellBids(book.bids, base);
  const feeUsd = sell.quoteReceived.mul(feeRate(feeBps));
  return {
    baseAmount: sell.baseAmount,
    grossProceedsUsd: sell.quoteReceived,
    feeUsd,
    netProceedsUsd: sell.quoteReceived.minus(feeUsd),
    filled: sell.filled,
  };
}

function buyHoldEquity(
  inventories: Readonly<Record<RotationVenueId, RotationVenueInventory>>,
  books: Readonly<Record<RotationVenueId, InternalBook>>,
  fees: Readonly<Record<RotationVenueId, Decimal>>,
): BuyAndHoldBaseline {
  let usdtUsd = ZERO;
  let executableExitProceedsUsd = ZERO;
  for (const venue of ROTATION_VENUES) {
    const inventory = inventories[venue];
    const exit = sellWalk(books[venue], inventory.base, fees[venue]);
    usdtUsd = usdtUsd.plus(inventory.usdt);
    executableExitProceedsUsd = executableExitProceedsUsd.plus(exit.netProceedsUsd);
  }
  return {
    usdtUsd,
    executableExitProceedsUsd,
    equityUsd: usdtUsd.plus(executableExitProceedsUsd),
  };
}

function projectVenue(
  inventory: RotationVenueInventory,
  price: Decimal,
  targetBaseRatio: Decimal,
): RotationVenueProjection {
  const baseValueUsd = inventory.base.mul(price);
  const equityUsd = inventory.usdt.plus(baseValueUsd);
  const baseRatio = equityUsd.gt(0) ? baseValueUsd.div(equityUsd) : ZERO;
  return {
    usdt: inventory.usdt,
    base: inventory.base,
    costBasisUsd: inventory.costBasisUsd,
    baseValueUsd,
    equityUsd,
    baseRatio,
    deviationRatio: baseRatio.minus(targetBaseRatio),
  };
}

function projectVenues(
  inventories: Readonly<Record<RotationVenueId, RotationVenueInventory>>,
  price: Decimal,
  targetBaseRatio: Decimal,
): Record<RotationVenueId, RotationVenueProjection> {
  return {
    gateio: projectVenue(inventories.gateio, price, targetBaseRatio),
    bitget: projectVenue(inventories.bitget, price, targetBaseRatio),
  };
}

function maxAbsDeviation(projections: Record<RotationVenueId, RotationVenueProjection>): Decimal {
  return maxDecimal(
    projections.gateio.deviationRatio.abs(),
    projections.bitget.deviationRatio.abs(),
  );
}

function computeSnapshot(
  input: RotationPolicyInput,
  books: Readonly<Record<RotationVenueId, InternalBook>>,
  price: Decimal,
  source: 'provided' | 'mid',
): RotationInventorySnapshot {
  const venues = {} as Record<RotationVenueId, RotationVenueSnapshot>;
  let totalUsdt = ZERO;
  let totalBase = ZERO;
  let totalBaseValue = ZERO;
  let totalEquity = ZERO;
  let totalExecutableExit = ZERO;
  let totalCostBasis = ZERO;
  let oldestAge = 0;
  const cashShortVenueIds: RotationVenueId[] = [];
  const overweightVenueIds: RotationVenueId[] = [];
  const underweightVenueIds: RotationVenueId[] = [];

  for (const venue of ROTATION_VENUES) {
    const inventory = input.inventories[venue];
    const baseValueUsd = inventory.base.mul(price);
    const equityUsd = inventory.usdt.plus(baseValueUsd);
    const baseRatio = equityUsd.gt(0) ? baseValueUsd.div(equityUsd) : ZERO;
    const deviationRatio = baseRatio.minus(input.targets.targetBaseRatio);
    const exit = sellWalk(books[venue], inventory.base, input.fees[venue]);
    const liquidatableBase = minDecimal(inventory.base, exit.baseAmount);
    const unliquidatableBase = inventory.base.minus(liquidatableBase);
    const inventoryRealizablePnlUsd = exit.netProceedsUsd.minus(inventory.costBasisUsd);
    const cashReserveOk = inventory.usdt.gte(input.targets.minUsdtReserveUsd);
    venues[venue] = {
      venueId: venue,
      usdt: inventory.usdt,
      base: inventory.base,
      costBasisUsd: inventory.costBasisUsd,
      baseValueUsd,
      equityUsd,
      executableExitProceedsUsd: exit.netProceedsUsd,
      executableEquityUsd: inventory.usdt.plus(exit.netProceedsUsd),
      liquidatableBase,
      unliquidatableBase,
      inventoryRealizablePnlUsd,
      baseRatio,
      deviationRatio,
      cashReserveOk,
    };
    totalUsdt = totalUsdt.plus(inventory.usdt);
    totalBase = totalBase.plus(inventory.base);
    totalBaseValue = totalBaseValue.plus(baseValueUsd);
    totalEquity = totalEquity.plus(equityUsd);
    totalExecutableExit = totalExecutableExit.plus(exit.netProceedsUsd);
    totalCostBasis = totalCostBasis.plus(inventory.costBasisUsd);
    if (inventory.base.gt(0)) {
      oldestAge = Math.max(oldestAge, input.inventoryAgeMs[venue]);
    }
    if (!cashReserveOk) cashShortVenueIds.push(venue);
    if (deviationRatio.gt(input.targets.maxDeviationRatio)) overweightVenueIds.push(venue);
    if (deviationRatio.lt(input.targets.maxDeviationRatio.neg())) underweightVenueIds.push(venue);
  }

  const totalExecutableEquityUsd = totalUsdt.plus(totalExecutableExit);
  const buyHold =
    input.buyHoldInitialInventories === undefined
      ? null
      : buyHoldEquity(input.buyHoldInitialInventories, books, input.fees);

  return {
    referencePriceUsd: price,
    referencePriceSource: source,
    venues,
    totalUsdtUsd: totalUsdt,
    totalBase,
    totalBaseValueUsd: totalBaseValue,
    totalEquityUsd: totalEquity,
    totalExecutableExitProceedsUsd: totalExecutableExit,
    totalExecutableEquityUsd,
    totalCostBasisUsd: totalCostBasis,
    totalInventoryRealizablePnlUsd: totalExecutableExit.minus(totalCostBasis),
    buyHoldEquityUsd: buyHold?.equityUsd ?? null,
    strategyGainVsBuyHoldUsd:
      buyHold === null ? null : totalExecutableEquityUsd.minus(buyHold.equityUsd),
    maxDeviationRatio: maxAbsDeviation(
      projectVenues(input.inventories, price, input.targets.targetBaseRatio),
    ),
    cashShortVenueIds,
    overweightVenueIds,
    underweightVenueIds,
    oldestInventoryAgeMs: oldestAge,
  };
}

function quoteRequiredForBase(
  asks: readonly BookLevel[],
  baseAmount: Decimal,
): Decimal | undefined {
  if (baseAmount.lte(0)) return undefined;
  let remainingBase = baseAmount;
  let quote = ZERO;
  for (const level of asks) {
    if (remainingBase.lte(0)) break;
    const take = minDecimal(remainingBase, level.amount);
    quote = quote.plus(take.mul(level.price));
    remainingBase = remainingBase.minus(take);
  }
  return remainingBase.lte(0) ? quote : undefined;
}

function maxBaseForQuote(asks: readonly BookLevel[], quoteCap: Decimal): Decimal {
  if (quoteCap.lte(0) || asks.length === 0) return ZERO;
  return walkBuyAsks(asks, quoteCap).baseAmount;
}

function totalBidBase(bids: readonly BookLevel[]): Decimal {
  return bids.reduce((sum, level) => sum.plus(level.amount), ZERO);
}

function collectArbCandidates(
  bookBuy: InternalBook,
  bookSell: InternalBook,
  buyVenueId: RotationVenueId,
  sellVenueId: RotationVenueId,
  buyInventory: RotationVenueInventory,
  sellInventory: RotationVenueInventory,
  input: RotationPolicyInput,
): Decimal[] {
  const commonStep = commonAmountStep(
    input.markets[buyVenueId].amountStep,
    input.markets[sellVenueId].amountStep,
  );
  const candidates = new Map<string, Decimal>();
  const addDown = (value: Decimal): void => {
    if (!value.isFinite() || value.lte(0)) return;
    const aligned = floorToStep(value, commonStep);
    if (aligned.gt(0)) candidates.set(aligned.toFixed(), aligned);
  };
  const addUp = (value: Decimal): void => {
    if (!value.isFinite() || value.lte(0)) return;
    const aligned = ceilToStep(value, commonStep);
    if (aligned.gt(0)) candidates.set(aligned.toFixed(), aligned);
  };

  addDown(sellInventory.base);
  addDown(maxBaseForQuote(bookBuy.asks, buyInventory.usdt));
  if (input.targets.notionalCapUsd !== undefined) {
    addDown(maxBaseForQuote(bookBuy.asks, input.targets.notionalCapUsd));
  }

  let cumulativeAskBase = ZERO;
  for (const level of bookBuy.asks) {
    cumulativeAskBase = cumulativeAskBase.plus(level.amount);
    addDown(cumulativeAskBase);
    addDown(cumulativeAskBase.minus(commonStep));
  }
  let cumulativeBidBase = ZERO;
  for (const level of bookSell.bids) {
    cumulativeBidBase = cumulativeBidBase.plus(level.amount);
    addDown(cumulativeBidBase);
    addDown(cumulativeBidBase.minus(commonStep));
  }

  const minAmount = maxDecimal(
    input.markets[buyVenueId].minAmount ?? ZERO,
    input.markets[sellVenueId].minAmount ?? ZERO,
  );
  addUp(minAmount);
  const topAsk = bookBuy.asks[0]?.price;
  const topBid = bookSell.bids[0]?.price;
  const buyMinNotional = input.markets[buyVenueId].minNotional;
  const sellMinNotional = input.markets[sellVenueId].minNotional;
  const minNotionalBase = maxDecimal(
    buyMinNotional !== undefined && buyMinNotional.gt(0) && topAsk !== undefined
      ? buyMinNotional.div(topAsk)
      : ZERO,
    sellMinNotional !== undefined && sellMinNotional.gt(0) && topBid !== undefined
      ? sellMinNotional.div(topBid)
      : ZERO,
  );
  addUp(minNotionalBase);

  return [...candidates.values()].sort((left, right) => left.comparedTo(right));
}

function removeCostBasis(inventory: RotationVenueInventory, soldBase: Decimal): Decimal {
  if (inventory.base.lte(0) || soldBase.lte(0)) return ZERO;
  if (soldBase.gte(inventory.base)) return inventory.costBasisUsd;
  return inventory.costBasisUsd.mul(soldBase).div(inventory.base);
}

function directionForVenues(
  buyVenueId: RotationVenueId,
  sellVenueId: RotationVenueId,
): RotationDirection {
  return { buyVenueId, sellVenueId };
}

function isSameDirection(left: RotationDirection, right: RotationDirection): boolean {
  return left.buyVenueId === right.buyVenueId && left.sellVenueId === right.sellVenueId;
}

function buildArbCandidate(
  input: RotationPolicyInput,
  books: Readonly<Record<RotationVenueId, InternalBook>>,
  snapshot: RotationInventorySnapshot,
  direction: RotationDirection,
  plannedBaseAmount: Decimal,
):
  | { ok: true; assessment: RotationArbitrageAssessment }
  | { ok: false; reason: RotationCandidateRejection } {
  const buyBook = books[direction.buyVenueId];
  const sellBook = books[direction.sellVenueId];
  const buyInventory = input.inventories[direction.buyVenueId];
  const sellInventory = input.inventories[direction.sellVenueId];
  const buyMarket = input.markets[direction.buyVenueId];
  const sellMarket = input.markets[direction.sellVenueId];
  if (!plannedBaseAmount.isFinite() || plannedBaseAmount.lte(0)) {
    return { ok: false, reason: 'below_min_amount' };
  }
  if (plannedBaseAmount.gt(sellInventory.base)) {
    return { ok: false, reason: 'insufficient_sell_inventory' };
  }
  const minAmount = maxDecimal(buyMarket.minAmount ?? ZERO, sellMarket.minAmount ?? ZERO);
  if (plannedBaseAmount.lt(minAmount)) return { ok: false, reason: 'below_min_amount' };
  const buyCostUsd = quoteRequiredForBase(buyBook.asks, plannedBaseAmount);
  if (buyCostUsd === undefined) return { ok: false, reason: 'insufficient_depth' };
  if (buyCostUsd.gt(buyInventory.usdt)) return { ok: false, reason: 'insufficient_buy_balance' };
  if (input.targets.notionalCapUsd !== undefined && buyCostUsd.gt(input.targets.notionalCapUsd)) {
    return { ok: false, reason: 'notional_cap_exceeded' };
  }
  const sell = walkSellBids(sellBook.bids, plannedBaseAmount);
  if (!sell.filled) return { ok: false, reason: 'insufficient_depth' };
  if (
    buyMarket.minNotional !== undefined &&
    buyMarket.minNotional.gt(0) &&
    buyCostUsd.lt(buyMarket.minNotional)
  ) {
    return { ok: false, reason: 'below_min_notional' };
  }
  if (
    sellMarket.minNotional !== undefined &&
    sellMarket.minNotional.gt(0) &&
    sell.quoteReceived.lt(sellMarket.minNotional)
  ) {
    return { ok: false, reason: 'below_min_notional' };
  }

  const buyFeeBps = input.fees[direction.buyVenueId];
  const sellFeeBps = input.fees[direction.sellVenueId];
  const buyFeeAmount = plannedBaseAmount.mul(feeRate(buyFeeBps));
  const buyBaseNetAmount = plannedBaseAmount.minus(buyFeeAmount);
  const buyFeeValueUsd = buyCostUsd.mul(feeRate(buyFeeBps));
  const sellFeeUsd = sell.quoteReceived.mul(feeRate(sellFeeBps));
  const sellNetProceedsUsd = sell.quoteReceived.minus(sellFeeUsd);
  const sellCostBasisRemovedUsd = removeCostBasis(sellInventory, plannedBaseAmount);
  const sellRealizedPnlUsd = sellNetProceedsUsd.minus(sellCostBasisRemovedUsd);
  const batchCashPnlUsd = sellNetProceedsUsd.minus(buyCostUsd).minus(buyFeeValueUsd);
  const batchCashPnlBps = buyCostUsd.gt(0)
    ? batchCashPnlUsd.div(buyCostUsd).mul(TEN_THOUSAND)
    : ZERO;

  const acquiredExit = sellWalk(buyBook, buyBaseNetAmount, buyFeeBps);
  const acquiredInventoryExitValueUsd = acquiredExit.netProceedsUsd;
  const acquiredInventoryExitCostUsd = maxDecimal(
    ZERO,
    buyCostUsd.minus(acquiredInventoryExitValueUsd),
  );
  const coveragePnlUsd = batchCashPnlUsd.minus(acquiredInventoryExitCostUsd);

  const nextInventories: Record<RotationVenueId, RotationVenueInventory> = {
    gateio: {
      usdt: new Decimal(input.inventories.gateio.usdt),
      base: new Decimal(input.inventories.gateio.base),
      costBasisUsd: new Decimal(input.inventories.gateio.costBasisUsd),
    },
    bitget: {
      usdt: new Decimal(input.inventories.bitget.usdt),
      base: new Decimal(input.inventories.bitget.base),
      costBasisUsd: new Decimal(input.inventories.bitget.costBasisUsd),
    },
  };
  const buyState = nextInventories[direction.buyVenueId];
  const sellState = nextInventories[direction.sellVenueId];
  buyState.usdt = buyState.usdt.minus(buyCostUsd);
  buyState.base = buyState.base.plus(buyBaseNetAmount);
  buyState.costBasisUsd = buyState.costBasisUsd.plus(buyCostUsd);
  sellState.usdt = sellState.usdt.plus(sellNetProceedsUsd);
  sellState.base = sellState.base.minus(plannedBaseAmount);
  sellState.costBasisUsd = sellState.costBasisUsd.minus(sellCostBasisRemovedUsd);
  if (sellState.base.isZero()) sellState.costBasisUsd = ZERO;

  const projected = projectVenues(
    nextInventories,
    snapshot.referencePriceUsd,
    input.targets.targetBaseRatio,
  );
  const deviationAfter = maxAbsDeviation(projected);
  const afterExecutableEquity = ROTATION_VENUES.reduce((sum, venue) => {
    const exit = sellWalk(books[venue], nextInventories[venue].base, input.fees[venue]);
    return sum.plus(nextInventories[venue].usdt).plus(exit.netProceedsUsd);
  }, ZERO);
  const executableEquityDeltaUsd = afterExecutableEquity.minus(snapshot.totalExecutableEquityUsd);
  const rejectionReasons: RotationCandidateRejection[] = [];
  if (batchCashPnlUsd.lt(input.targets.minArbitrageCashPnlUsd)) {
    rejectionReasons.push('arbitrage_below_min_cash_pnl');
  }
  if (coveragePnlUsd.lt(input.targets.minEconomicPnlUsd)) {
    rejectionReasons.push('arbitrage_below_exit_coverage');
  }
  if (
    acquiredInventoryExitCostUsd.gt(0) &&
    batchCashPnlUsd.lt(acquiredInventoryExitCostUsd.mul(input.targets.exitCoverageRatio)) &&
    !rejectionReasons.includes('arbitrage_below_exit_coverage')
  ) {
    rejectionReasons.push('arbitrage_below_exit_coverage');
  }
  if (
    input.targets.requirePositiveExecutableEquityDelta === true &&
    executableEquityDeltaUsd.lte(0)
  ) {
    rejectionReasons.push('negative_executable_equity_delta');
  }
  if (
    deviationAfter.gt(input.targets.maxDeviationRatio.plus(EPSILON)) &&
    deviationAfter.gt(snapshot.maxDeviationRatio.plus(EPSILON))
  ) {
    rejectionReasons.push('arbitrage_worsens_inventory');
  }
  const reversalOfPrevious =
    input.previousBatch !== undefined && !isSameDirection(input.previousBatch.direction, direction);

  return {
    ok: true,
    assessment: {
      direction,
      plannedBaseAmount,
      buyBookId: buyBook.id,
      sellBookId: sellBook.id,
      buyCostUsd,
      buyBaseNetAmount,
      buyFeeValueUsd,
      sellGrossProceedsUsd: sell.quoteReceived,
      sellFeeUsd,
      sellNetProceedsUsd,
      sellCostBasisRemovedUsd,
      sellRealizedPnlUsd,
      batchCashPnlUsd,
      batchCashPnlBps,
      acquiredInventoryExitValueUsd,
      acquiredInventoryExitCostUsd,
      coveragePnlUsd,
      executableEquityDeltaUsd,
      deviationBefore: snapshot.maxDeviationRatio,
      deviationAfter,
      projectedVenues: projected,
      accepted: rejectionReasons.length === 0,
      rejectionReasons,
      reversalOfPrevious,
    },
  };
}

function evaluateArbitrage(
  input: RotationPolicyInput,
  books: Readonly<Record<RotationVenueId, InternalBook>>,
  snapshot: RotationInventorySnapshot,
): {
  bestAccepted: RotationArbitrageAssessment | null;
  bestAssessed: RotationArbitrageAssessment | null;
  rejections: Record<string, number>;
} {
  const directions: RotationDirection[] = [
    directionForVenues('gateio', 'bitget'),
    directionForVenues('bitget', 'gateio'),
  ];
  let bestAccepted: RotationArbitrageAssessment | null = null;
  let bestAssessed: RotationArbitrageAssessment | null = null;
  const rejections: Record<string, number> = {};
  const record = (reason: string): void => {
    rejections[reason] = (rejections[reason] ?? 0) + 1;
  };

  for (const direction of directions) {
    const candidates = collectArbCandidates(
      books[direction.buyVenueId],
      books[direction.sellVenueId],
      direction.buyVenueId,
      direction.sellVenueId,
      input.inventories[direction.buyVenueId],
      input.inventories[direction.sellVenueId],
      input,
    );
    for (const candidate of candidates) {
      const result = buildArbCandidate(input, books, snapshot, direction, candidate);
      if (!result.ok) {
        record(result.reason);
        continue;
      }
      const assessment = result.assessment;
      if (!assessment.accepted) for (const reason of assessment.rejectionReasons) record(reason);
      if (
        bestAssessed === null ||
        assessment.coveragePnlUsd.gt(bestAssessed.coveragePnlUsd) ||
        (assessment.coveragePnlUsd.eq(bestAssessed.coveragePnlUsd) &&
          assessment.deviationAfter.lt(bestAssessed.deviationAfter))
      ) {
        bestAssessed = assessment;
      }
      if (
        assessment.accepted &&
        (bestAccepted === null ||
          assessment.coveragePnlUsd.gt(bestAccepted.coveragePnlUsd) ||
          (assessment.coveragePnlUsd.eq(bestAccepted.coveragePnlUsd) &&
            assessment.deviationAfter.lt(bestAccepted.deviationAfter)))
      ) {
        bestAccepted = assessment;
      }
    }
  }
  return { bestAccepted, bestAssessed, rejections };
}

function buildArbitragePlan(assessment: RotationArbitrageAssessment): RotationPlan {
  return {
    kind: 'arbitrage',
    direction: assessment.direction,
    plannedBaseAmount: assessment.plannedBaseAmount,
    buyLeg: {
      venueId: assessment.direction.buyVenueId,
      bookId: assessment.buyBookId,
      baseAmount: assessment.plannedBaseAmount,
      costUsd: assessment.buyCostUsd,
      baseFeeAmount: assessment.plannedBaseAmount.minus(assessment.buyBaseNetAmount),
      baseFeeValueUsd: assessment.buyFeeValueUsd,
      baseNetAmount: assessment.buyBaseNetAmount,
      averagePriceUsd: assessment.buyCostUsd.div(assessment.plannedBaseAmount),
    },
    sellLegs: [
      {
        venueId: assessment.direction.sellVenueId,
        bookId: assessment.sellBookId,
        baseAmount: assessment.plannedBaseAmount,
        grossProceedsUsd: assessment.sellGrossProceedsUsd,
        feeUsd: assessment.sellFeeUsd,
        netProceedsUsd: assessment.sellNetProceedsUsd,
        costBasisRemovedUsd: assessment.sellCostBasisRemovedUsd,
        realizedPnlUsd: assessment.sellRealizedPnlUsd,
        averagePriceUsd: assessment.sellGrossProceedsUsd.div(assessment.plannedBaseAmount),
      },
    ],
    projectedVenues: assessment.projectedVenues,
    proceedsUsd: assessment.sellNetProceedsUsd,
    realizedPnlUsd: assessment.sellRealizedPnlUsd,
    batchCashPnlUsd: assessment.batchCashPnlUsd,
    acquiredInventoryExitCostUsd: assessment.acquiredInventoryExitCostUsd,
    coveragePnlUsd: assessment.coveragePnlUsd,
    executableEquityDeltaUsd: assessment.executableEquityDeltaUsd,
    warnings: [
      'proceeds_are_inventory_conversion_not_profit',
      'batch_cash_pnl_is_not_total_equity_pnl',
    ],
  };
}

function buildSellOnlyPlan(input: {
  policy: RotationPolicyInput;
  books: Readonly<Record<RotationVenueId, InternalBook>>;
  snapshot: RotationInventorySnapshot;
  venueId: RotationVenueId;
  desiredBase: Decimal;
  kind: 'raise_cash' | 'reduce_inventory';
}): RebalanceAttemptResult {
  const inventory = input.policy.inventories[input.venueId];
  const market = input.policy.markets[input.venueId];
  const book = input.books[input.venueId];
  if (inventory.base.lte(0)) {
    return { ok: false, reason: 'insufficient_sell_inventory', warnings: [] };
  }
  const maxAmount = floorToStep(inventory.base, market.amountStep);
  if (maxAmount.lte(0)) return { ok: false, reason: 'below_min_amount', warnings: [] };
  let amount = ceilToStep(input.desiredBase, market.amountStep);
  const warnings: string[] = [];
  if (amount.lte(0)) return { ok: false, reason: 'below_min_amount', warnings };
  if (amount.gt(maxAmount)) {
    amount = maxAmount;
    warnings.push('inventory_request_capped_by_available_base');
  }
  if (amount.lt(market.minAmount ?? ZERO)) {
    return { ok: false, reason: 'below_min_amount', warnings };
  }
  let sell = walkSellBids(book.bids, amount);
  if (!sell.filled) {
    const maxBidBase = floorToStep(
      minDecimal(inventory.base, totalBidBase(book.bids)),
      market.amountStep,
    );
    if (maxBidBase.lt(amount)) {
      amount = maxBidBase;
      warnings.push('sell_amount_capped_by_book_depth');
    }
    if (amount.lt(market.minAmount ?? ZERO)) {
      return { ok: false, reason: 'below_min_amount', warnings };
    }
    sell = walkSellBids(book.bids, amount);
    if (!sell.filled) return { ok: false, reason: 'insufficient_depth', warnings };
  }
  if (
    market.minNotional !== undefined &&
    market.minNotional.gt(0) &&
    sell.quoteReceived.lt(market.minNotional)
  ) {
    return { ok: false, reason: 'below_min_notional', warnings };
  }
  const feeUsd = sell.quoteReceived.mul(feeRate(input.policy.fees[input.venueId]));
  const netProceedsUsd = sell.quoteReceived.minus(feeUsd);
  const costBasisRemovedUsd = removeCostBasis(inventory, amount);
  const realizedPnlUsd = netProceedsUsd.minus(costBasisRemovedUsd);

  const nextInventories: Record<RotationVenueId, RotationVenueInventory> = {
    gateio: {
      usdt: new Decimal(input.policy.inventories.gateio.usdt),
      base: new Decimal(input.policy.inventories.gateio.base),
      costBasisUsd: new Decimal(input.policy.inventories.gateio.costBasisUsd),
    },
    bitget: {
      usdt: new Decimal(input.policy.inventories.bitget.usdt),
      base: new Decimal(input.policy.inventories.bitget.base),
      costBasisUsd: new Decimal(input.policy.inventories.bitget.costBasisUsd),
    },
  };
  const state = nextInventories[input.venueId];
  state.usdt = state.usdt.plus(netProceedsUsd);
  state.base = state.base.minus(amount);
  state.costBasisUsd = state.costBasisUsd.minus(costBasisRemovedUsd);
  if (state.base.isZero()) state.costBasisUsd = ZERO;
  const projected = projectVenues(
    nextInventories,
    input.snapshot.referencePriceUsd,
    input.policy.targets.targetBaseRatio,
  );
  const afterExecutableEquity = ROTATION_VENUES.reduce((sum, venue) => {
    const exit = sellWalk(
      input.books[venue],
      nextInventories[venue].base,
      input.policy.fees[venue],
    );
    return sum.plus(nextInventories[venue].usdt).plus(exit.netProceedsUsd);
  }, ZERO);
  const executableEquityDeltaUsd = afterExecutableEquity.minus(
    input.snapshot.totalExecutableEquityUsd,
  );
  const plan: RotationPlan = {
    kind: input.kind,
    direction: null,
    plannedBaseAmount: amount,
    buyLeg: null,
    sellLegs: [
      {
        venueId: input.venueId,
        bookId: book.id,
        baseAmount: amount,
        grossProceedsUsd: sell.quoteReceived,
        feeUsd,
        netProceedsUsd,
        costBasisRemovedUsd,
        realizedPnlUsd,
        averagePriceUsd: sell.quoteReceived.div(amount),
      },
    ],
    projectedVenues: projected,
    proceedsUsd: netProceedsUsd,
    realizedPnlUsd,
    batchCashPnlUsd: ZERO,
    acquiredInventoryExitCostUsd: ZERO,
    coveragePnlUsd: ZERO,
    executableEquityDeltaUsd,
    warnings: [...warnings, 'proceeds_are_inventory_conversion_not_profit'],
  };
  return {
    ok: true,
    plan,
    reasonCode: input.kind === 'raise_cash' ? 'cash_reserve_restored' : 'excess_inventory_reduced',
    warnings,
  };
}

function buildLiquidationPlan(input: {
  policy: RotationPolicyInput;
  books: Readonly<Record<RotationVenueId, InternalBook>>;
  snapshot: RotationInventorySnapshot;
}):
  | { ok: true; plan: RotationPlan }
  | { ok: false; reason: RotationCandidateRejection; warnings: string[] } {
  const warnings: string[] = [];
  const nextInventories: Record<RotationVenueId, RotationVenueInventory> = {
    gateio: {
      usdt: new Decimal(input.policy.inventories.gateio.usdt),
      base: new Decimal(input.policy.inventories.gateio.base),
      costBasisUsd: new Decimal(input.policy.inventories.gateio.costBasisUsd),
    },
    bitget: {
      usdt: new Decimal(input.policy.inventories.bitget.usdt),
      base: new Decimal(input.policy.inventories.bitget.base),
      costBasisUsd: new Decimal(input.policy.inventories.bitget.costBasisUsd),
    },
  };
  const sellLegs: RotationSellLeg[] = [];
  let totalProceeds = ZERO;
  let totalRealized = ZERO;
  for (const venue of ROTATION_VENUES) {
    const inventory = input.policy.inventories[venue];
    if (inventory.base.lte(0)) continue;
    const market = input.policy.markets[venue];
    const amount = floorToStep(inventory.base, market.amountStep);
    if (amount.lt(market.minAmount ?? ZERO) || amount.lte(0)) {
      return { ok: false, reason: 'below_min_amount', warnings };
    }
    if (amount.lt(inventory.base)) {
      return { ok: false, reason: 'below_min_amount', warnings: ['dust_below_amount_step'] };
    }
    const sell = walkSellBids(input.books[venue].bids, amount);
    if (!sell.filled) return { ok: false, reason: 'insufficient_depth', warnings };
    if (
      market.minNotional !== undefined &&
      market.minNotional.gt(0) &&
      sell.quoteReceived.lt(market.minNotional)
    ) {
      return { ok: false, reason: 'below_min_notional', warnings };
    }
    const feeUsd = sell.quoteReceived.mul(feeRate(input.policy.fees[venue]));
    const netProceedsUsd = sell.quoteReceived.minus(feeUsd);
    const costBasisRemovedUsd = removeCostBasis(inventory, amount);
    const realizedPnlUsd = netProceedsUsd.minus(costBasisRemovedUsd);
    totalProceeds = totalProceeds.plus(netProceedsUsd);
    totalRealized = totalRealized.plus(realizedPnlUsd);
    sellLegs.push({
      venueId: venue,
      bookId: input.books[venue].id,
      baseAmount: amount,
      grossProceedsUsd: sell.quoteReceived,
      feeUsd,
      netProceedsUsd,
      costBasisRemovedUsd,
      realizedPnlUsd,
      averagePriceUsd: sell.quoteReceived.div(amount),
    });
    const state = nextInventories[venue];
    state.usdt = state.usdt.plus(netProceedsUsd);
    state.base = ZERO;
    state.costBasisUsd = ZERO;
  }
  if (sellLegs.length === 0) {
    return { ok: false, reason: 'insufficient_sell_inventory', warnings };
  }
  const projected = projectVenues(
    nextInventories,
    input.snapshot.referencePriceUsd,
    input.policy.targets.targetBaseRatio,
  );
  const afterExecutableEquity = ROTATION_VENUES.reduce((sum, venue) => {
    const exit = sellWalk(
      input.books[venue],
      nextInventories[venue].base,
      input.policy.fees[venue],
    );
    return sum.plus(nextInventories[venue].usdt).plus(exit.netProceedsUsd);
  }, ZERO);
  const executableEquityDeltaUsd = afterExecutableEquity.minus(
    input.snapshot.totalExecutableEquityUsd,
  );
  const plan: RotationPlan = {
    kind: 'liquidate',
    direction: null,
    plannedBaseAmount: sellLegs.reduce((sum, leg) => sum.plus(leg.baseAmount), ZERO),
    buyLeg: null,
    sellLegs,
    projectedVenues: projected,
    proceedsUsd: totalProceeds,
    realizedPnlUsd: totalRealized,
    batchCashPnlUsd: ZERO,
    acquiredInventoryExitCostUsd: ZERO,
    coveragePnlUsd: ZERO,
    executableEquityDeltaUsd,
    warnings: [
      'proceeds_are_inventory_conversion_not_profit',
      'liquidation_realizes_loss_vs_cost_basis',
    ],
  };
  return { ok: true, plan };
}

function chooseRebalancePlan(
  input: RotationPolicyInput,
  books: Readonly<Record<RotationVenueId, InternalBook>>,
  snapshot: RotationInventorySnapshot,
): { attempt: RebalanceAttempt | null; rejections: Record<string, number> } {
  const rejections: Record<string, number> = {};
  const record = (reason: string): void => {
    rejections[reason] = (rejections[reason] ?? 0) + 1;
  };
  const attempts: Array<{
    venueId: RotationVenueId;
    desiredBase: Decimal;
    kind: 'raise_cash' | 'reduce_inventory';
  }> = [];
  const upperRatio = minDecimal(
    ONE,
    input.targets.targetBaseRatio.plus(input.targets.maxDeviationRatio),
  );
  for (const venue of ROTATION_VENUES) {
    const inventory = input.inventories[venue];
    const snapshotVenue = snapshot.venues[venue];
    const cashShortfall = maxDecimal(
      ZERO,
      input.targets.targetUsdtReserveUsd.minus(inventory.usdt),
    );
    const topBid = books[venue].bids[0]?.price;
    const cashBase =
      topBid !== undefined && topBid.gt(0) && cashShortfall.gt(0)
        ? cashShortfall.div(topBid.mul(ONE.minus(feeRate(input.fees[venue]))))
        : ZERO;
    const upperBase =
      snapshotVenue.equityUsd.gt(0) && snapshot.referencePriceUsd.gt(0)
        ? upperRatio.mul(snapshotVenue.equityUsd).div(snapshot.referencePriceUsd)
        : ZERO;
    const excessBase = maxDecimal(ZERO, inventory.base.minus(upperBase));
    if (!snapshotVenue.cashReserveOk && cashBase.gt(0)) {
      attempts.push({
        venueId: venue,
        desiredBase: maxDecimal(cashBase, excessBase),
        kind: 'raise_cash',
      });
    } else if (
      snapshotVenue.deviationRatio.gt(input.targets.maxDeviationRatio) &&
      excessBase.gt(0)
    ) {
      attempts.push({ venueId: venue, desiredBase: excessBase, kind: 'reduce_inventory' });
    }
  }
  attempts.sort((left, right) => {
    if (left.kind !== right.kind) return left.kind === 'raise_cash' ? -1 : 1;
    return right.desiredBase.comparedTo(left.desiredBase);
  });
  for (const attempt of attempts) {
    const result = buildSellOnlyPlan({
      policy: input,
      books,
      snapshot,
      venueId: attempt.venueId,
      desiredBase: attempt.desiredBase,
      kind: attempt.kind,
    });
    if (result.ok) return { attempt: result, rejections };
    record(result.reason);
  }
  return { attempt: null, rejections };
}

function quantile(values: readonly Decimal[], fraction: number): Decimal {
  if (values.length === 0) return ZERO;
  if (!Number.isFinite(fraction) || fraction < 0 || fraction > 1) {
    throw new Error('quantile fraction must be between 0 and 1');
  }
  const sorted = [...values].sort((left, right) => left.comparedTo(right));
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(fraction * sorted.length) - 1));
  return sorted[index]!;
}

export function computeBuyAndHoldBaseline(input: BuyAndHoldBaselineInput): BuyAndHoldBaseline {
  if (input.symbol.trim() === '') throw new Error('symbol must not be empty');
  const symbol = input.symbol.trim().toUpperCase();
  const books: Record<RotationVenueId, InternalBook> = {
    gateio: normalizeBook(input.books.gateio, 'gateio', symbol),
    bitget: normalizeBook(input.books.bitget, 'bitget', symbol),
  };
  for (const venue of ROTATION_VENUES) {
    const inventory = input.inventories[venue];
    assertNonNegative(inventory.usdt, `${venue} usdt`);
    assertNonNegative(inventory.base, `${venue} base`);
    assertNonNegative(inventory.costBasisUsd, `${venue} costBasisUsd`);
    assertNonNegative(input.fees[venue], `${venue} feeBps`);
    if (input.fees[venue].gte(MAX_FEE_BPS)) throw new Error(`${venue} feeBps must be below 10000`);
  }
  return buyHoldEquity(input.inventories, books, input.fees);
}

/**
 * Fit the inventory band from the training split only. The caller must not pass
 * test observations here. The result is deliberately marked `train_only` so it
 * can be recorded with a backtest report and audited.
 */
export function fitRotationPolicyFromTrain(
  trainObservations: readonly RotationTrainingObservation[],
  options: RotationFitOptions = {},
): RotationFitResult {
  const targetBaseRatio = options.targetBaseRatio ?? new Decimal('0.5');
  assertRatio(targetBaseRatio, 'targetBaseRatio');
  const deviationQuantile = options.deviationQuantile ?? 0.9;
  const minDeviation = options.minDeviationRatio ?? new Decimal('0.02');
  const maxCap = options.maxDeviationRatioCap ?? new Decimal('0.2');
  assertNonNegative(minDeviation, 'minDeviationRatio');
  assertNonNegative(maxCap, 'maxDeviationRatioCap');
  if (maxCap.lt(minDeviation)) {
    throw new Error('maxDeviationRatioCap must be at least minDeviationRatio');
  }
  const deviations: Decimal[] = [];
  for (const observation of trainObservations) {
    assertPositive(observation.referencePriceUsd, 'observation.referencePriceUsd');
    for (const venue of ROTATION_VENUES) {
      const inventory = observation.venues[venue];
      assertNonNegative(inventory.usdt, `${venue} usdt`);
      assertNonNegative(inventory.base, `${venue} base`);
      assertNonNegative(inventory.costBasisUsd, `${venue} costBasisUsd`);
      const baseValue = inventory.base.mul(observation.referencePriceUsd);
      const equity = inventory.usdt.plus(baseValue);
      if (equity.lte(0)) continue;
      deviations.push(baseValue.div(equity).minus(targetBaseRatio).abs());
    }
  }
  const fitted = quantile(deviations, deviationQuantile);
  return {
    targetBaseRatio,
    maxDeviationRatio: minDecimal(maxCap, maxDecimal(minDeviation, fitted)),
    sampleCount: deviations.length,
    fitScope: 'train_only',
  };
}

export function planRotation(input: RotationPolicyInput): RotationDecision {
  validateInput(input);
  const symbol = input.symbol.trim().toUpperCase();
  const books: Record<RotationVenueId, InternalBook> = {
    gateio: normalizeBook(input.books.gateio, 'gateio', symbol),
    bitget: normalizeBook(input.books.bitget, 'bitget', symbol),
  };
  const staleWarnings: string[] = [];
  for (const venue of ROTATION_VENUES) {
    const book = books[venue];
    if (book.fetchedAt > input.decisionAt)
      staleWarnings.push(`${venue}_book_fetched_after_decision`);
    else if (input.decisionAt - book.fetchedAt > input.targets.maxBookAgeMs) {
      staleWarnings.push(`${venue}_book_stale`);
    }
  }
  if (staleWarnings.length > 0) {
    return {
      action: 'WAIT',
      reasonCode: 'stale_or_future_book',
      reason: 'A book is stale or was observed after decisionAt; no decision was made.',
      snapshot: null,
      bestArbitrage: null,
      plan: null,
      previousDirection: input.previousBatch?.direction ?? null,
      arbitrageRejections: {},
      warnings: staleWarnings,
    };
  }
  const reference = resolveReferencePrice(input, books);
  if (!reference.ok) {
    return {
      action: 'WAIT',
      reasonCode: reference.reason,
      reason: 'No usable reference price is available; no decision was made.',
      snapshot: null,
      bestArbitrage: null,
      plan: null,
      previousDirection: input.previousBatch?.direction ?? null,
      arbitrageRejections: {},
      warnings: reference.warnings,
    };
  }
  const snapshot = computeSnapshot(input, books, reference.price, reference.source);
  const warnings: string[] = [];
  const previousDirection = input.previousBatch?.direction ?? null;
  const baseDecision: Omit<RotationDecision, 'action' | 'reasonCode' | 'reason' | 'plan'> = {
    snapshot,
    bestArbitrage: null,
    previousDirection,
    arbitrageRejections: {},
    warnings,
  };

  if (input.forceFullLiquidation === true) {
    if (snapshot.totalBase.lte(0)) {
      return {
        ...baseDecision,
        action: 'WAIT',
        reasonCode: 'target_satisfied',
        reason: 'Full liquidation was requested but there is no base inventory.',
        plan: null,
      };
    }
    const liquidation = buildLiquidationPlan({ policy: input, books, snapshot });
    if (liquidation.ok) {
      warnings.push('forced_full_liquidation');
      return {
        ...baseDecision,
        action: 'LIQUIDATE',
        reasonCode: 'forced_full_liquidation',
        reason: 'Full inventory exit requested; proceeds are inventory conversion, not profit.',
        plan: liquidation.plan,
      };
    }
    warnings.push(`forced_liquidation_blocked:${liquidation.reason}`);
    return {
      ...baseDecision,
      action: 'WAIT',
      reasonCode:
        liquidation.reason === 'insufficient_depth' ? 'insufficient_depth' : 'minimum_size_blocked',
      reason:
        'Full liquidation is not executable at the current books; no fake partial liquidation was returned.',
      plan: null,
    };
  }

  const arbitrage = evaluateArbitrage(input, books, snapshot);
  baseDecision.bestArbitrage = arbitrage.bestAccepted ?? arbitrage.bestAssessed;
  baseDecision.arbitrageRejections = arbitrage.rejections;
  if (arbitrage.bestAccepted !== null) {
    const assessment = arbitrage.bestAccepted;
    return {
      ...baseDecision,
      action: 'ARBITRAGE',
      reasonCode: 'arbitrage_after_exit_cost',
      reason: `Cash edge covers executable inventory exit cost (coverage ${assessment.coveragePnlUsd.toFixed()} USD).`,
      plan: buildArbitragePlan(assessment),
    };
  }

  const ageExceeded =
    snapshot.oldestInventoryAgeMs > input.targets.maxInventoryAgeMs && snapshot.totalBase.gt(0);
  if (ageExceeded && input.targets.liquidateOnMaxAge === true) {
    const liquidation = buildLiquidationPlan({ policy: input, books, snapshot });
    if (liquidation.ok) {
      warnings.push('inventory_age_exceeded');
      return {
        ...baseDecision,
        action: 'LIQUIDATE',
        reasonCode: 'inventory_age_exceeded',
        reason:
          'Inventory age exceeded the configured turnover limit; full exit is explicit and realizes a loss versus cost basis.',
        plan: liquidation.plan,
      };
    }
    warnings.push(`age_liquidation_blocked:${liquidation.reason}`);
  }

  const rebalance = chooseRebalancePlan(input, books, snapshot);
  for (const [reason, count] of Object.entries(rebalance.rejections)) {
    baseDecision.arbitrageRejections[reason] =
      (baseDecision.arbitrageRejections[reason] ?? 0) + count;
  }
  if (rebalance.attempt !== null) {
    if (ageExceeded) warnings.push('inventory_age_exceeded');
    return {
      ...baseDecision,
      action: 'REBALANCE',
      reasonCode: rebalance.attempt.reasonCode,
      reason:
        rebalance.attempt.reasonCode === 'cash_reserve_restored'
          ? 'Selling base on the cash-starved venue restores two-way execution capacity.'
          : 'Selling excess base above the target band reduces inventory drag; proceeds are not profit.',
      plan: rebalance.attempt.plan,
    };
  }

  if (snapshot.totalBase.gt(0) && ageExceeded) {
    return {
      ...baseDecision,
      action: 'WAIT',
      reasonCode:
        Object.keys(rebalance.rejections).length > 0
          ? 'minimum_size_blocked'
          : 'inventory_age_exceeded',
      reason:
        'Inventory is old but no executable rebalance size exists at the current minimums; no fake order was returned.',
      plan: null,
    };
  }
  if (snapshot.cashShortVenueIds.length > 0) {
    return {
      ...baseDecision,
      action: 'WAIT',
      reasonCode: 'minimum_size_blocked',
      reason: 'A venue is short of USDT but no executable base sale meets its minimum order size.',
      plan: null,
    };
  }
  return {
    ...baseDecision,
    action: 'WAIT',
    reasonCode:
      Object.keys(rebalance.rejections).length > 0
        ? 'minimum_size_blocked'
        : snapshot.maxDeviationRatio.gt(input.targets.maxDeviationRatio)
          ? 'no_executable_action'
          : 'target_satisfied',
    reason: snapshot.maxDeviationRatio.gt(input.targets.maxDeviationRatio)
      ? 'Inventory is outside the target band but no size is executable at current books.'
      : 'Inventory is inside the target band and no arbitrage covers its exit cost.',
    plan: null,
  };
}
