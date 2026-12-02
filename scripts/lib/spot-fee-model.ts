import { Decimal, TEN_THOUSAND } from '@arb/core';
import { floorToStep } from '@arb/core';
import { walkBuyBaseWithinTakerBudget } from './taker-fill-budget.js';
import { commonTakerOrderConstraint, type TakerOrderConstraint } from './taker-replay-audit.js';
import { walkBuyAsks, walkSellBids, type BookLevel } from './tick-backtest.js';

export const ORDINARY_SPOT_FEE_CURRENCY_POLICY = 'received_asset' as const;
export type SpotFeeCurrencyPolicy = typeof ORDINARY_SPOT_FEE_CURRENCY_POLICY | 'unknown';

export const ORDINARY_SPOT_FEE_SOURCE = 'data/backtests/ds-fee-currency-audit/report.json';

export const ORDINARY_SPOT_FEE_EXCLUSIONS = [
  'gate_gt_deduction',
  'gate_point_card_deduction',
  'bitget_bgb_deduction',
  'coupon',
  'account_level_rebate_settlement',
] as const;

export type OrdinarySpotFeeExclusion = (typeof ORDINARY_SPOT_FEE_EXCLUSIONS)[number];

export interface OrdinarySpotVenueFeeEvidence {
  venueId: string;
  source: string;
  orders: number;
  buyOrders: number;
  sellOrders: number;
  excludedAliasOrders: number;
  buyFeeCurrency: 'base';
  sellFeeCurrency: 'quote';
  platformTokenDeductionObserved: false;
  pointCardDeductionObserved: false;
  couponDeductionObserved: false;
  immediateRebateObserved: false;
}

const ORDINARY_SPOT_VENUE_EVIDENCE: Readonly<Record<string, OrdinarySpotVenueFeeEvidence>> = {
  gateio: {
    venueId: 'gateio',
    source: ORDINARY_SPOT_FEE_SOURCE,
    orders: 106,
    buyOrders: 57,
    sellOrders: 49,
    excludedAliasOrders: 0,
    buyFeeCurrency: 'base',
    sellFeeCurrency: 'quote',
    platformTokenDeductionObserved: false,
    pointCardDeductionObserved: false,
    couponDeductionObserved: false,
    immediateRebateObserved: false,
  },
  bitget: {
    venueId: 'bitget',
    source: ORDINARY_SPOT_FEE_SOURCE,
    orders: 45,
    buyOrders: 28,
    sellOrders: 17,
    excludedAliasOrders: 1,
    buyFeeCurrency: 'base',
    sellFeeCurrency: 'quote',
    platformTokenDeductionObserved: false,
    pointCardDeductionObserved: false,
    couponDeductionObserved: false,
    immediateRebateObserved: false,
  },
};

export interface OrdinarySpotFeeCurrencyVerification {
  requestedPolicy: SpotFeeCurrencyPolicy;
  feeCurrencyPolicy: 'received_asset' | 'UNKNOWN';
  buyFeeCurrency: 'base' | 'UNKNOWN';
  sellFeeCurrency: 'quote' | 'UNKNOWN';
  verified: boolean;
  strictEligible: boolean;
  evidence: {
    product: 'ordinary_spot';
    source: string;
    venues: Record<string, OrdinarySpotVenueFeeEvidence>;
    exclusions: OrdinarySpotFeeExclusion[];
    aliasPolicy: 'reject_unmapped_aliases';
  } | null;
  reasons: string[];
}

export interface OrdinarySpotFeeModelPayload {
  feeCurrencyPolicy: 'received_asset' | 'UNKNOWN';
  accounting: 'base_buy_fee_plus_quote_sell_fee';
  buyFeeCurrency: 'base' | 'UNKNOWN';
  sellFeeCurrency: 'quote' | 'UNKNOWN';
  verified: boolean;
  strictEligible: boolean;
  source: string | null;
  evidence: OrdinarySpotFeeCurrencyVerification['evidence'];
  exclusions: OrdinarySpotFeeExclusion[];
  aliasPolicy: 'reject_unmapped_aliases';
  note: string;
}

function requireFiniteNonNegative(value: Decimal, label: string): void {
  if (!value.isFinite() || value.lt(0)) {
    throw new Error(`${label} must be a non-negative finite Decimal`);
  }
}

function requireTakerFeeBps(value: Decimal, label: string): void {
  requireFiniteNonNegative(value, label);
  if (value.gte(TEN_THOUSAND)) {
    throw new Error(`${label} must be below ${TEN_THOUSAND.toFixed()} bps`);
  }
}

export function ceilToStep(value: Decimal, step: Decimal): Decimal {
  if (!value.isFinite() || value.lt(0)) {
    throw new Error('step-ceiling value must be a non-negative finite Decimal');
  }
  if (!step.isFinite() || step.lte(0)) {
    throw new Error('amount step must be a positive finite Decimal');
  }
  return value.div(step).ceil().mul(step);
}

export interface OrdinarySpotBuyAccounting {
  grossBaseQty: Decimal;
  buyFeeBaseQty: Decimal;
  netBaseQty: Decimal;
  quoteSpentUsd: Decimal;
  buyFeeValueUsd: Decimal;
}

/**
 * The ordinary-spot buy fee is charged in the base asset received. The cash
 * debit is the gross quote notional only; the fee is a non-cash reduction of
 * received inventory. Its USD value uses the actual average buy price, which is
 * quoteSpent / grossBase, so feeValue = feeBase * (quoteSpent / grossBase).
 */
export function ordinarySpotBuyAccounting(input: {
  grossBaseQty: Decimal;
  quoteSpentUsd: Decimal;
  feeBps: Decimal;
}): OrdinarySpotBuyAccounting {
  requireFiniteNonNegative(input.grossBaseQty, 'grossBaseQty');
  requireFiniteNonNegative(input.quoteSpentUsd, 'quoteSpentUsd');
  requireTakerFeeBps(input.feeBps, 'buy feeBps');
  const feeRate = input.feeBps.div(TEN_THOUSAND);
  const buyFeeBaseQty = input.grossBaseQty.mul(feeRate);
  const netBaseQty = input.grossBaseQty.minus(buyFeeBaseQty);
  if (netBaseQty.lt(0)) throw new Error('buy fee exceeds gross base quantity');
  return {
    grossBaseQty: input.grossBaseQty,
    buyFeeBaseQty,
    netBaseQty,
    quoteSpentUsd: input.quoteSpentUsd,
    buyFeeValueUsd: input.quoteSpentUsd.mul(feeRate),
  };
}

export interface OrdinarySpotSellAccounting {
  grossQuoteUsd: Decimal;
  sellFeeQuoteUsd: Decimal;
  netQuoteUsd: Decimal;
}

export function ordinarySpotSellAccounting(input: {
  grossQuoteUsd: Decimal;
  feeBps: Decimal;
}): OrdinarySpotSellAccounting {
  requireFiniteNonNegative(input.grossQuoteUsd, 'grossQuoteUsd');
  requireTakerFeeBps(input.feeBps, 'sell feeBps');
  const sellFeeQuoteUsd = input.grossQuoteUsd.mul(input.feeBps).div(TEN_THOUSAND);
  return {
    grossQuoteUsd: input.grossQuoteUsd,
    sellFeeQuoteUsd,
    netQuoteUsd: input.grossQuoteUsd.minus(sellFeeQuoteUsd),
  };
}

export function ordinarySpotCashFlowUsd(input: {
  buyQuoteUsd: Decimal;
  sellNetQuoteUsd: Decimal;
}): Decimal {
  requireFiniteNonNegative(input.buyQuoteUsd, 'buyQuoteUsd');
  requireFiniteNonNegative(input.sellNetQuoteUsd, 'sellNetQuoteUsd');
  return input.sellNetQuoteUsd.minus(input.buyQuoteUsd);
}

/**
 * Realized cash-flow return. The base buy fee is already reflected in the
 * smaller base quantity sold, so subtracting its USD value again would
 * double-count it. The non-cash value belongs in fee statistics, not cash PnL.
 */
export function ordinarySpotNetBps(input: {
  buyQuoteUsd: Decimal;
  sellNetQuoteUsd: Decimal;
}): Decimal {
  if (!input.buyQuoteUsd.isFinite() || input.buyQuoteUsd.lte(0)) {
    throw new Error('buyQuoteUsd must be a positive finite Decimal');
  }
  return ordinarySpotCashFlowUsd(input).div(input.buyQuoteUsd).mul(TEN_THOUSAND);
}

export type OrdinarySpotSeedFailureReason =
  | 'target_budget_below_minimum_legal_inventory'
  | 'insufficient_initial_buy_depth'
  | 'insufficient_initial_cash'
  | 'insufficient_initial_sell_depth'
  | 'initial_inventory_not_liquidatable';

export type OrdinarySpotSeedPartialReason = 'buy_depth' | 'buy_cash' | 'budget_underfill';

export interface OrdinarySpotSeedInput {
  asks: readonly BookLevel[];
  bids: readonly BookLevel[];
  buyConstraint: TakerOrderConstraint;
  sellConstraint: TakerOrderConstraint;
  buyFeeBps: Decimal;
  sellFeeBps: Decimal;
  availableCashUsd: Decimal;
  targetQuoteBudgetUsd: Decimal;
}

export interface OrdinarySpotSeedPlan {
  grossBaseQty: Decimal;
  buyFeeBaseQty: Decimal;
  netBaseQty: Decimal;
  sellableBaseQty: Decimal;
  unsellableBaseQty: Decimal;
  quoteSpentUsd: Decimal;
  buyFeeValueUsd: Decimal;
  targetBudgetBaseQty: Decimal;
  targetQuoteBudgetUsd: Decimal;
  quoteBudgetDifferenceUsd: Decimal;
  quoteBudgetOverrunUsd: Decimal;
  quoteBudgetUnderfillUsd: Decimal;
  minimumSellableBaseQty: Decimal;
  minimumGrossBaseQty: Decimal;
  minimumBuildQuoteUsd: Decimal;
  maxBuildableGrossBaseQty: Decimal;
  initialSellGrossQuoteUsd: Decimal;
  initialSellNetQuoteUsd: Decimal;
  partial: boolean;
  partialReasons: OrdinarySpotSeedPartialReason[];
}

export interface OrdinarySpotSeedFailure {
  ok: false;
  reason: OrdinarySpotSeedFailureReason;
  targetQuoteBudgetUsd: Decimal;
  availableCashUsd: Decimal;
  minimumSellableBaseQty: Decimal | null;
  minimumGrossBaseQty: Decimal | null;
  minimumBuildQuoteUsd: Decimal | null;
}

export type OrdinarySpotSeedPlanResult =
  { ok: true; seed: OrdinarySpotSeedPlan } | OrdinarySpotSeedFailure;

interface MinimumLiquidatableInventory {
  ok: true;
  sellableBaseQty: Decimal;
  grossQuoteUsd: Decimal;
  netQuoteUsd: Decimal;
}

function minimumLiquidatableInventory(input: {
  bids: readonly BookLevel[];
  constraint: TakerOrderConstraint;
  sellFeeBps: Decimal;
}): MinimumLiquidatableInventory | { ok: false; reason: OrdinarySpotSeedFailureReason } {
  const { amountStep, minAmount, minNotional } = input.constraint;
  if (!amountStep.isFinite() || amountStep.lte(0)) {
    throw new Error('sell amountStep must be a positive finite Decimal');
  }
  if (input.bids.length === 0) {
    return { ok: false, reason: 'insufficient_initial_sell_depth' };
  }
  const totalBidCapacity = input.bids.reduce(
    (sum, level) => sum.plus(level.amount),
    new Decimal(0),
  );
  const maxSteps = totalBidCapacity.div(amountStep).floor();
  const minimumAmount = Decimal.max(amountStep, minAmount ?? new Decimal(0));
  const minimumSteps = ceilToStep(minimumAmount, amountStep).div(amountStep);
  if (minimumSteps.lte(0) || maxSteps.lt(minimumSteps)) {
    return { ok: false, reason: 'insufficient_initial_sell_depth' };
  }

  const saleAt = (steps: Decimal) => {
    const quantity = steps.mul(amountStep);
    const sale = walkSellBids(input.bids, quantity);
    if (!sale.filled || sale.baseAmount.lt(quantity)) return null;
    if (minAmount !== null && quantity.lt(minAmount)) return null;
    const accounting = ordinarySpotSellAccounting({
      grossQuoteUsd: sale.quoteReceived,
      feeBps: input.sellFeeBps,
    });
    if (minNotional !== null && accounting.netQuoteUsd.lt(minNotional)) return null;
    return { quantity, sale, accounting };
  };

  const atMaximum = saleAt(maxSteps);
  if (atMaximum === null) return { ok: false, reason: 'insufficient_initial_sell_depth' };
  const atMinimum = saleAt(minimumSteps);
  if (atMinimum !== null) {
    return {
      ok: true,
      sellableBaseQty: atMinimum.quantity,
      grossQuoteUsd: atMinimum.sale.quoteReceived,
      netQuoteUsd: atMinimum.accounting.netQuoteUsd,
    };
  }

  let low = minimumSteps.plus(1);
  let high = maxSteps;
  while (low.lt(high)) {
    const middle = low.plus(high).div(2).floor();
    if (saleAt(middle) === null) low = middle.plus(1);
    else high = middle;
  }
  const found = saleAt(low);
  if (found === null) return { ok: false, reason: 'insufficient_initial_sell_depth' };
  return {
    ok: true,
    sellableBaseQty: found.quantity,
    grossQuoteUsd: found.sale.quoteReceived,
    netQuoteUsd: found.accounting.netQuoteUsd,
  };
}

function requireNonNegativeSeedInput(value: Decimal, label: string): void {
  if (!value.isFinite() || value.lt(0)) {
    throw new Error(`${label} must be a non-negative finite Decimal`);
  }
}

/**
 * Plans a legal initial inventory build for ordinary spot where the buy fee is
 * deducted from received base. The budget is converted to a gross base order
 * goal at the initial asks and stepped upward to a legal order amount. The
 * post-fee net inventory is then checked against the minimum quantity that can
 * actually be sold under the sell venue's amount step, minimum amount, minimum
 * notional and initial bid depth. Actual quote spend may exceed the target
 * budget by the cost of that legal gross amount, and the difference is
 * returned. A build is rejected when the budget cannot cover the minimum legal
 * sellable inventory at the initial book.
 */
export function planOrdinarySpotSeed(input: OrdinarySpotSeedInput): OrdinarySpotSeedPlanResult {
  requireNonNegativeSeedInput(input.targetQuoteBudgetUsd, 'targetQuoteBudgetUsd');
  requireNonNegativeSeedInput(input.availableCashUsd, 'availableCashUsd');
  requireTakerFeeBps(input.buyFeeBps, 'seed buy feeBps');
  requireTakerFeeBps(input.sellFeeBps, 'seed sell feeBps');
  if (!input.buyConstraint.amountStep.isFinite() || input.buyConstraint.amountStep.lte(0)) {
    throw new Error('buy amountStep must be a positive finite Decimal');
  }
  if (input.asks.length === 0) {
    return {
      ok: false,
      reason: 'insufficient_initial_buy_depth',
      targetQuoteBudgetUsd: input.targetQuoteBudgetUsd,
      availableCashUsd: input.availableCashUsd,
      minimumSellableBaseQty: null,
      minimumGrossBaseQty: null,
      minimumBuildQuoteUsd: null,
    };
  }

  const minimumSell = minimumLiquidatableInventory({
    bids: input.bids,
    constraint: input.sellConstraint,
    sellFeeBps: input.sellFeeBps,
  });
  if (!minimumSell.ok) {
    return {
      ok: false,
      reason: minimumSell.reason,
      targetQuoteBudgetUsd: input.targetQuoteBudgetUsd,
      availableCashUsd: input.availableCashUsd,
      minimumSellableBaseQty: null,
      minimumGrossBaseQty: null,
      minimumBuildQuoteUsd: null,
    };
  }

  const buyFeeRate = input.buyFeeBps.div(TEN_THOUSAND);
  const netBaseFactor = new Decimal(1).minus(buyFeeRate);
  if (netBaseFactor.lte(0)) throw new Error('seed buy fee must be below 100%');
  let minimumGross = ceilToStep(
    minimumSell.sellableBaseQty.div(netBaseFactor),
    input.buyConstraint.amountStep,
  );
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const net = ordinarySpotBuyAccounting({
      grossBaseQty: minimumGross,
      quoteSpentUsd: minimumGross,
      feeBps: input.buyFeeBps,
    }).netBaseQty;
    if (net.gte(minimumSell.sellableBaseQty)) break;
    minimumGross = minimumGross.plus(input.buyConstraint.amountStep);
  }

  const minimumBuild = walkBuyBaseWithinTakerBudget(
    input.asks,
    minimumGross,
    input.availableCashUsd,
  );
  if (!minimumBuild.filled || minimumBuild.baseAmount.lt(minimumGross)) {
    const totalAskCapacity = input.asks.reduce(
      (sum, level) => sum.plus(level.amount),
      new Decimal(0),
    );
    const reason =
      totalAskCapacity.lt(minimumGross) || input.availableCashUsd.lt(minimumBuild.quoteSpent)
        ? 'insufficient_initial_buy_depth'
        : 'insufficient_initial_cash';
    return {
      ok: false,
      reason,
      targetQuoteBudgetUsd: input.targetQuoteBudgetUsd,
      availableCashUsd: input.availableCashUsd,
      minimumSellableBaseQty: minimumSell.sellableBaseQty,
      minimumGrossBaseQty: minimumGross,
      minimumBuildQuoteUsd: minimumBuild.quoteSpent,
    };
  }
  const minimumBuildQuoteUsd = minimumBuild.quoteSpent;
  if (input.targetQuoteBudgetUsd.lt(minimumBuildQuoteUsd)) {
    return {
      ok: false,
      reason: 'target_budget_below_minimum_legal_inventory',
      targetQuoteBudgetUsd: input.targetQuoteBudgetUsd,
      availableCashUsd: input.availableCashUsd,
      minimumSellableBaseQty: minimumSell.sellableBaseQty,
      minimumGrossBaseQty: minimumGross,
      minimumBuildQuoteUsd,
    };
  }

  const targetFill = walkBuyAsks(input.asks, input.targetQuoteBudgetUsd);
  const targetBudgetBaseQty = targetFill.baseAmount;
  const desiredGross = Decimal.max(
    ceilToStep(targetBudgetBaseQty, input.buyConstraint.amountStep),
    minimumGross,
  );
  const maxAvailable = walkBuyAsks(input.asks, input.availableCashUsd);
  const maxBuildableGross = floorToStep(maxAvailable.baseAmount, input.buyConstraint.amountStep);
  const grossBaseQty = Decimal.min(desiredGross, maxBuildableGross);
  if (grossBaseQty.lt(minimumGross)) {
    return {
      ok: false,
      reason: maxAvailable.filled ? 'insufficient_initial_cash' : 'insufficient_initial_buy_depth',
      targetQuoteBudgetUsd: input.targetQuoteBudgetUsd,
      availableCashUsd: input.availableCashUsd,
      minimumSellableBaseQty: minimumSell.sellableBaseQty,
      minimumGrossBaseQty: minimumGross,
      minimumBuildQuoteUsd,
    };
  }

  const build = walkBuyBaseWithinTakerBudget(input.asks, grossBaseQty, input.availableCashUsd);
  if (!build.filled || build.baseAmount.lt(grossBaseQty)) {
    return {
      ok: false,
      reason: 'insufficient_initial_buy_depth',
      targetQuoteBudgetUsd: input.targetQuoteBudgetUsd,
      availableCashUsd: input.availableCashUsd,
      minimumSellableBaseQty: minimumSell.sellableBaseQty,
      minimumGrossBaseQty: minimumGross,
      minimumBuildQuoteUsd,
    };
  }

  const buyAccounting = ordinarySpotBuyAccounting({
    grossBaseQty,
    quoteSpentUsd: build.quoteSpent,
    feeBps: input.buyFeeBps,
  });
  const sellableBaseQty = floorToStep(buyAccounting.netBaseQty, input.sellConstraint.amountStep);
  if (sellableBaseQty.lt(minimumSell.sellableBaseQty) || sellableBaseQty.lte(0)) {
    return {
      ok: false,
      reason: 'initial_inventory_not_liquidatable',
      targetQuoteBudgetUsd: input.targetQuoteBudgetUsd,
      availableCashUsd: input.availableCashUsd,
      minimumSellableBaseQty: minimumSell.sellableBaseQty,
      minimumGrossBaseQty: minimumGross,
      minimumBuildQuoteUsd,
    };
  }

  const initialSell = walkSellBids(input.bids, sellableBaseQty);
  const initialSellAccounting = ordinarySpotSellAccounting({
    grossQuoteUsd: initialSell.quoteReceived,
    feeBps: input.sellFeeBps,
  });
  if (
    !initialSell.filled ||
    initialSell.baseAmount.lt(sellableBaseQty) ||
    (input.sellConstraint.minNotional !== null &&
      initialSellAccounting.netQuoteUsd.lt(input.sellConstraint.minNotional))
  ) {
    return {
      ok: false,
      reason: 'initial_inventory_not_liquidatable',
      targetQuoteBudgetUsd: input.targetQuoteBudgetUsd,
      availableCashUsd: input.availableCashUsd,
      minimumSellableBaseQty: minimumSell.sellableBaseQty,
      minimumGrossBaseQty: minimumGross,
      minimumBuildQuoteUsd,
    };
  }

  const quoteBudgetDifferenceUsd = build.quoteSpent.minus(input.targetQuoteBudgetUsd);
  const partialReasons: OrdinarySpotSeedPartialReason[] = [];
  if (grossBaseQty.lt(desiredGross)) {
    partialReasons.push(maxAvailable.filled ? 'buy_cash' : 'buy_depth');
  }
  if (build.quoteSpent.lt(input.targetQuoteBudgetUsd)) {
    partialReasons.push('budget_underfill');
    if (!targetFill.filled && !partialReasons.includes('buy_depth')) {
      partialReasons.push('buy_depth');
    }
  }

  return {
    ok: true,
    seed: {
      grossBaseQty,
      buyFeeBaseQty: buyAccounting.buyFeeBaseQty,
      netBaseQty: buyAccounting.netBaseQty,
      sellableBaseQty,
      unsellableBaseQty: buyAccounting.netBaseQty.minus(sellableBaseQty),
      quoteSpentUsd: build.quoteSpent,
      buyFeeValueUsd: buyAccounting.buyFeeValueUsd,
      targetBudgetBaseQty,
      targetQuoteBudgetUsd: input.targetQuoteBudgetUsd,
      quoteBudgetDifferenceUsd,
      quoteBudgetOverrunUsd: Decimal.max(quoteBudgetDifferenceUsd, new Decimal(0)),
      quoteBudgetUnderfillUsd: Decimal.max(quoteBudgetDifferenceUsd.neg(), new Decimal(0)),
      minimumSellableBaseQty: minimumSell.sellableBaseQty,
      minimumGrossBaseQty: minimumGross,
      minimumBuildQuoteUsd,
      maxBuildableGrossBaseQty: maxBuildableGross,
      initialSellGrossQuoteUsd: initialSell.quoteReceived,
      initialSellNetQuoteUsd: initialSellAccounting.netQuoteUsd,
      partial: partialReasons.length > 0,
      partialReasons,
    },
  };
}

export type OrdinarySpotMatchFailureReason =
  | 'no_buy_cash'
  | 'no_buy_depth'
  | 'no_sell_inventory'
  | 'no_sell_depth'
  | 'below_order_constraints'
  | 'buy_rounding_exceeded'
  | 'matched_zero';

export interface OrdinarySpotMatchedFill {
  grossBuyBaseQty: Decimal;
  buyFeeBaseQty: Decimal;
  netBuyBaseQty: Decimal;
  soldBaseQty: Decimal;
  buyQuoteUsd: Decimal;
  buyFeeValueUsd: Decimal;
  sellGrossQuoteUsd: Decimal;
  sellFeeQuoteUsd: Decimal;
  sellNetQuoteUsd: Decimal;
  cashFlowUsd: Decimal;
  netBps: Decimal;
  buyLevelsConsumed: number;
  sellLevelsConsumed: number;
  buyDepthBaseCapacity: Decimal;
  sellDepthBaseCapacity: Decimal;
  sellInventoryBase: Decimal;
  partial: boolean;
  partialReasons: string[];
}

export interface OrdinarySpotMatchedFillInput {
  buyAsks: readonly BookLevel[];
  sellBids: readonly BookLevel[];
  buyConstraint: TakerOrderConstraint;
  sellConstraint: TakerOrderConstraint;
  buyFeeBps: Decimal;
  sellFeeBps: Decimal;
  buyCashUsd: Decimal;
  sellInventoryBase: Decimal;
  clipQuoteUsd: Decimal;
}

function fitBaseQuantityByStepAndMinimum(
  requested: Decimal,
  available: Decimal,
  constraint: TakerOrderConstraint,
): Decimal | null {
  const quantity = floorToStep(Decimal.min(requested, available), constraint.amountStep);
  if (quantity.lte(0)) return null;
  if (constraint.minAmount !== null && quantity.lt(constraint.minAmount)) return null;
  return quantity;
}

/**
 * Plans a matched two-leg ordinary-spot fill where the buy fee is deducted from
 * received base before the sell leg. The sell quantity is capped by the sell
 * venue's actual post-fee inventory, not by the gross quantity bought.
 */
export function planOrdinarySpotMatchedFill(
  input: OrdinarySpotMatchedFillInput,
):
  | { ok: true; fill: OrdinarySpotMatchedFill }
  | { ok: false; reason: OrdinarySpotMatchFailureReason } {
  requireFiniteNonNegative(input.buyCashUsd, 'buyCashUsd');
  requireFiniteNonNegative(input.sellInventoryBase, 'sellInventoryBase');
  requireFiniteNonNegative(input.clipQuoteUsd, 'clipQuoteUsd');
  requireTakerFeeBps(input.buyFeeBps, 'buyFeeBps');
  requireTakerFeeBps(input.sellFeeBps, 'sellFeeBps');
  if (input.buyCashUsd.lte(0)) return { ok: false, reason: 'no_buy_cash' };
  if (input.sellInventoryBase.lte(0)) return { ok: false, reason: 'no_sell_inventory' };
  if (input.buyAsks.length === 0) return { ok: false, reason: 'no_buy_depth' };
  if (input.sellBids.length === 0) return { ok: false, reason: 'no_sell_depth' };

  const buyBudget = Decimal.min(input.buyCashUsd, input.clipQuoteUsd);
  if (buyBudget.lte(0)) return { ok: false, reason: 'no_buy_cash' };
  const maxBuy = walkBuyAsks(input.buyAsks, buyBudget);
  if (maxBuy.baseAmount.lte(0)) return { ok: false, reason: 'no_buy_depth' };
  const buyFeeRate = input.buyFeeBps.div(TEN_THOUSAND);
  const maxBuyNet = maxBuy.baseAmount.mul(new Decimal(1).minus(buyFeeRate));
  if (maxBuyNet.lte(0)) return { ok: false, reason: 'no_buy_depth' };

  const maxSell = walkSellBids(input.sellBids, input.sellInventoryBase);
  if (maxSell.baseAmount.lte(0)) return { ok: false, reason: 'no_sell_depth' };

  const commonConstraint = commonTakerOrderConstraint(input.buyConstraint, input.sellConstraint);
  let soldBaseQty = fitBaseQuantityByStepAndMinimum(
    Decimal.min(maxBuyNet, maxSell.baseAmount),
    Decimal.min(maxBuyNet, maxSell.baseAmount),
    commonConstraint,
  );
  if (soldBaseQty === null) return { ok: false, reason: 'below_order_constraints' };

  let buy = walkBuyAsks(input.buyAsks, buyBudget);
  let grossBuyBaseQty = new Decimal(0);
  for (let attempt = 0; attempt < 4; attempt += 1) {
    grossBuyBaseQty = ceilToStep(
      soldBaseQty.div(new Decimal(1).minus(buyFeeRate)),
      input.buyConstraint.amountStep,
    );
    buy = walkBuyBaseWithinTakerBudget(input.buyAsks, grossBuyBaseQty, buyBudget);
    if (buy.filled && buy.baseAmount.gte(grossBuyBaseQty)) break;
    soldBaseQty = soldBaseQty.minus(commonConstraint.amountStep);
    if (soldBaseQty.lte(0)) return { ok: false, reason: 'matched_zero' };
  }
  if (!buy.filled || buy.baseAmount.lt(grossBuyBaseQty) || grossBuyBaseQty.lte(0)) {
    return { ok: false, reason: 'buy_rounding_exceeded' };
  }

  const buyAccounting = ordinarySpotBuyAccounting({
    grossBaseQty: grossBuyBaseQty,
    quoteSpentUsd: buy.quoteSpent,
    feeBps: input.buyFeeBps,
  });
  if (buyAccounting.netBaseQty.lt(soldBaseQty)) {
    return { ok: false, reason: 'buy_rounding_exceeded' };
  }

  const sell = walkSellBids(input.sellBids, soldBaseQty);
  if (!sell.filled || sell.baseAmount.lt(soldBaseQty)) {
    return { ok: false, reason: 'no_sell_depth' };
  }
  if (
    buy.quoteSpent.lt(input.buyConstraint.minNotional ?? new Decimal(0)) ||
    sell.quoteReceived.lt(input.sellConstraint.minNotional ?? new Decimal(0))
  ) {
    return { ok: false, reason: 'below_order_constraints' };
  }
  const sellAccounting = ordinarySpotSellAccounting({
    grossQuoteUsd: sell.quoteReceived,
    feeBps: input.sellFeeBps,
  });
  const cashFlowUsd = ordinarySpotCashFlowUsd({
    buyQuoteUsd: buy.quoteSpent,
    sellNetQuoteUsd: sellAccounting.netQuoteUsd,
  });
  const netBps = ordinarySpotNetBps({
    buyQuoteUsd: buy.quoteSpent,
    sellNetQuoteUsd: sellAccounting.netQuoteUsd,
  });

  const partialReasons: string[] = [];
  if (input.buyCashUsd.lt(input.clipQuoteUsd)) partialReasons.push('buy_cash');
  if (!maxBuy.filled) partialReasons.push('buy_depth');
  if (maxSell.baseAmount.lt(maxBuyNet)) {
    if (input.sellInventoryBase.lt(maxBuyNet)) partialReasons.push('sell_inventory');
    if (!maxSell.filled) partialReasons.push('sell_depth');
  }

  return {
    ok: true,
    fill: {
      grossBuyBaseQty,
      buyFeeBaseQty: buyAccounting.buyFeeBaseQty,
      netBuyBaseQty: buyAccounting.netBaseQty,
      soldBaseQty: sell.baseAmount,
      buyQuoteUsd: buy.quoteSpent,
      buyFeeValueUsd: buyAccounting.buyFeeValueUsd,
      sellGrossQuoteUsd: sell.quoteReceived,
      sellFeeQuoteUsd: sellAccounting.sellFeeQuoteUsd,
      sellNetQuoteUsd: sellAccounting.netQuoteUsd,
      cashFlowUsd,
      netBps,
      buyLevelsConsumed: buy.levelsConsumed,
      sellLevelsConsumed: sell.levelsConsumed,
      buyDepthBaseCapacity: maxBuy.baseAmount,
      sellDepthBaseCapacity: maxSell.baseAmount,
      sellInventoryBase: input.sellInventoryBase,
      partial: partialReasons.length > 0,
      partialReasons: [...new Set(partialReasons)],
    },
  };
}

export type ObservedOrdinarySpotFeeAssetClass =
  'base' | 'quote' | 'platform_token' | 'unknown_alias' | 'unknown';

export interface ObservedOrdinarySpotFeeAssetClassification {
  classification: ObservedOrdinarySpotFeeAssetClass;
  canonicalAsset: string | null;
  accepted: boolean;
  reason: string | null;
}

function normalizeAsset(value: string): string {
  return value.trim().toUpperCase();
}

/**
 * Classifies an observed per-order fee asset for ordinary spot. Aliases are
 * never inferred from substrings (KATNEW is not KAT); callers must supply an
 * explicit canonical mapping, otherwise the observation is rejected.
 */
export function classifyObservedOrdinarySpotFeeAsset(input: {
  feeAsset: string | null | undefined;
  canonicalBase: string;
  canonicalQuote: string;
  platformTokens?: readonly string[];
  canonicalAliases?: Readonly<Record<string, string>>;
}): ObservedOrdinarySpotFeeAssetClassification {
  const base = normalizeAsset(input.canonicalBase);
  const quote = normalizeAsset(input.canonicalQuote);
  if (!base || !quote) throw new Error('canonical base and quote are required');
  if (input.feeAsset === null || input.feeAsset === undefined || input.feeAsset.trim() === '') {
    return {
      classification: 'unknown',
      canonicalAsset: null,
      accepted: false,
      reason: 'missing_fee_asset',
    };
  }
  const raw = normalizeAsset(input.feeAsset);
  const platformTokens = new Set(
    (input.platformTokens ?? ['GT', 'BGB']).map((token) => normalizeAsset(token)),
  );
  if (platformTokens.has(raw)) {
    return {
      classification: 'platform_token',
      canonicalAsset: raw,
      accepted: false,
      reason: `platform_token_deduction_not_excluded:${raw}`,
    };
  }
  if (raw === base || raw === quote) {
    return {
      classification: raw === base ? 'base' : 'quote',
      canonicalAsset: raw,
      accepted: true,
      reason: null,
    };
  }
  const aliases = input.canonicalAliases ?? {};
  const mapped = aliases[raw];
  if (mapped !== undefined) {
    const canonical = normalizeAsset(mapped);
    if (platformTokens.has(canonical)) {
      return {
        classification: 'platform_token',
        canonicalAsset: canonical,
        accepted: false,
        reason: `platform_token_deduction_not_excluded:${canonical}`,
      };
    }
    if (canonical === base || canonical === quote) {
      return {
        classification: canonical === base ? 'base' : 'quote',
        canonicalAsset: canonical,
        accepted: true,
        reason: null,
      };
    }
    return {
      classification: 'unknown_alias',
      canonicalAsset: canonical,
      accepted: false,
      reason: `fee_asset_alias_not_canonical:${raw}->${canonical}`,
    };
  }
  return {
    classification: 'unknown_alias',
    canonicalAsset: null,
    accepted: false,
    reason: `unmapped_fee_asset_alias:${raw}`,
  };
}

export function verifyOrdinarySpotReceivedAssetFeeModel(input: {
  venues: readonly string[];
  feesBps: Readonly<Record<string, Decimal>>;
  feeCurrencyPolicy?: SpotFeeCurrencyPolicy;
}): OrdinarySpotFeeCurrencyVerification {
  const requestedPolicy = input.feeCurrencyPolicy ?? ORDINARY_SPOT_FEE_CURRENCY_POLICY;
  const venues = [...new Set(input.venues.map((venue) => venue.trim().toLowerCase()))].filter(
    Boolean,
  );
  if (venues.length === 0) throw new Error('at least one venue is required');
  const reasons: string[] = [];
  if (requestedPolicy !== ORDINARY_SPOT_FEE_CURRENCY_POLICY) {
    reasons.push('fee_currency_policy_not_received_asset');
  }
  const evidenceVenues: Record<string, OrdinarySpotVenueFeeEvidence> = {};
  for (const venueId of venues) {
    const fee = input.feesBps[venueId];
    if (fee === undefined) throw new Error(`missing taker fee for venue ${venueId}`);
    requireTakerFeeBps(fee, `${venueId} taker fee`);
    const evidence = ORDINARY_SPOT_VENUE_EVIDENCE[venueId];
    if (evidence === undefined) {
      reasons.push(`ordinary_spot_fee_currency_evidence_missing:${venueId}`);
      continue;
    }
    evidenceVenues[venueId] = evidence;
  }
  const verified = reasons.length === 0;
  return {
    requestedPolicy,
    feeCurrencyPolicy: verified ? ORDINARY_SPOT_FEE_CURRENCY_POLICY : 'UNKNOWN',
    buyFeeCurrency: verified ? 'base' : 'UNKNOWN',
    sellFeeCurrency: verified ? 'quote' : 'UNKNOWN',
    verified,
    strictEligible: verified,
    evidence: verified
      ? {
          product: 'ordinary_spot',
          source: ORDINARY_SPOT_FEE_SOURCE,
          venues: evidenceVenues,
          exclusions: [...ORDINARY_SPOT_FEE_EXCLUSIONS],
          aliasPolicy: 'reject_unmapped_aliases',
        }
      : null,
    reasons,
  };
}

export function buildOrdinarySpotFeeModelPayload(input: {
  venues: readonly string[];
  feesBps: Readonly<Record<string, Decimal>>;
  feeCurrencyPolicy?: SpotFeeCurrencyPolicy;
}): OrdinarySpotFeeModelPayload {
  const verification = verifyOrdinarySpotReceivedAssetFeeModel(input);
  return {
    feeCurrencyPolicy: verification.feeCurrencyPolicy,
    accounting: 'base_buy_fee_plus_quote_sell_fee',
    buyFeeCurrency: verification.buyFeeCurrency,
    sellFeeCurrency: verification.sellFeeCurrency,
    verified: verification.verified,
    strictEligible: verification.strictEligible,
    source: verification.evidence?.source ?? null,
    evidence: verification.evidence,
    exclusions: [...ORDINARY_SPOT_FEE_EXCLUSIONS],
    aliasPolicy: 'reject_unmapped_aliases',
    note: verification.verified
      ? 'Ordinary spot: buy fee is deducted from received base, sell fee from received quote. GT/point-card/BGB/coupon/rebate deduction and unmapped fee-coin aliases are excluded.'
      : 'Fee-currency evidence is missing or the requested policy is not ordinary-spot received-asset; the result is not strict-eligible.',
  };
}
