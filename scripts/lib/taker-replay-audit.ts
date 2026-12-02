import {
  Decimal,
  TEN_THOUSAND,
  commonAmountStep,
  floorToStep,
  type MarketMetadata,
} from '@arb/core';
import { walkSellBids, type BookLevel } from './tick-backtest.js';

export interface TakerOrderConstraint {
  amountStep: Decimal;
  minAmount: Decimal | null;
  minNotional: Decimal | null;
}

export function commonTakerOrderConstraint(
  buy: TakerOrderConstraint,
  sell: TakerOrderConstraint,
): TakerOrderConstraint {
  return {
    amountStep: commonAmountStep(buy.amountStep, sell.amountStep),
    minAmount: Decimal.max(buy.minAmount ?? new Decimal(0), sell.minAmount ?? new Decimal(0)),
    minNotional: Decimal.max(buy.minNotional ?? new Decimal(0), sell.minNotional ?? new Decimal(0)),
  };
}

export interface TakerNetValuePoint {
  at: number;
  equityPnlUsd: Decimal;
  drawdownUsd: Decimal;
}

export interface TakerNetValueCurve {
  points: TakerNetValuePoint[];
  maxDrawdownUsd: Decimal;
}

export function requireTakerOrderConstraint(market: MarketMetadata): TakerOrderConstraint {
  const { amountStep, minAmount, minNotional, venueId, unifiedSymbol } = market;
  if (
    amountStep === undefined ||
    !amountStep.isFinite() ||
    amountStep.lte(0) ||
    minNotional === undefined ||
    !minNotional.isFinite() ||
    minNotional.lt(0)
  ) {
    throw new Error(`${venueId} ${unifiedSymbol} has incomplete executable order constraints`);
  }
  return { amountStep, minAmount: minAmount ?? null, minNotional };
}

export function fitTakerQuantity(
  requested: Decimal,
  available: Decimal,
  constraint: TakerOrderConstraint,
  referencePrice: Decimal,
): Decimal | null {
  if (!requested.isFinite() || requested.lte(0) || !available.isFinite() || available.lt(0)) {
    throw new Error('invalid taker quantity input');
  }
  if (!referencePrice.isFinite() || referencePrice.lte(0)) {
    throw new Error('invalid taker reference price');
  }
  const quantity = floorToStep(Decimal.min(requested, available), constraint.amountStep);
  if (quantity.lte(0)) return null;
  if (constraint.minAmount !== null && quantity.lt(constraint.minAmount)) return null;
  if (constraint.minNotional !== null && quantity.mul(referencePrice).lt(constraint.minNotional)) {
    return null;
  }
  return quantity;
}

export function floorLiquidationQuantity(
  quantity: Decimal,
  constraint: TakerOrderConstraint,
): Decimal | null {
  const floored = floorToStep(quantity, constraint.amountStep);
  if (floored.lte(0)) return null;
  if (constraint.minAmount !== null && floored.lt(constraint.minAmount)) return null;
  return floored;
}

export type TakerTerminalLiquidationReason =
  | 'below_liquidation_amount'
  | 'below_liquidation_notional'
  | 'residual_liquidation_rounding'
  | 'insufficient_end_depth';

export interface TakerTerminalLiquidationInput {
  cashUsd: Decimal;
  baseQty: Decimal;
  bids: readonly BookLevel[];
  constraint: TakerOrderConstraint;
  feeBps: Decimal;
}

export interface TakerTerminalLiquidation {
  cashAfterUsd: Decimal;
  soldBaseQty: Decimal;
  grossProceedsUsd: Decimal;
  feeUsd: Decimal;
  netProceedsUsd: Decimal;
  residualBaseQty: Decimal;
  complete: boolean;
  reasons: TakerTerminalLiquidationReason[];
}

function requireNonNegative(value: Decimal, label: string): void {
  if (!value.isFinite() || value.lt(0)) {
    throw new Error(`${label} must be a non-negative finite Decimal`);
  }
}

/**
 * Executes a terminal market sell only when the complete order is valid at the
 * supplied book. A valid order may partially fill on insufficient depth; in
 * that case only the filled quantity and its actual quote proceeds affect the
 * returned balances. Invalid orders are rejected atomically before any cash or
 * base mutation, and any residual inventory makes the result incomplete.
 */
export function liquidateTakerTerminalInventory(
  input: TakerTerminalLiquidationInput,
): TakerTerminalLiquidation {
  requireNonNegative(input.cashUsd, 'cashUsd');
  requireNonNegative(input.baseQty, 'baseQty');
  requireNonNegative(input.feeBps, 'feeBps');
  const { amountStep, minAmount, minNotional } = input.constraint;
  if (!amountStep.isFinite() || amountStep.lte(0)) {
    throw new Error('amountStep must be a positive finite Decimal');
  }
  if (minAmount !== null) requireNonNegative(minAmount, 'minAmount');
  if (minNotional !== null) requireNonNegative(minNotional, 'minNotional');

  const unchanged = (
    reasons: TakerTerminalLiquidationReason[],
    complete = false,
  ): TakerTerminalLiquidation => ({
    cashAfterUsd: input.cashUsd,
    soldBaseQty: new Decimal(0),
    grossProceedsUsd: new Decimal(0),
    feeUsd: new Decimal(0),
    netProceedsUsd: new Decimal(0),
    residualBaseQty: input.baseQty,
    complete,
    reasons,
  });

  if (input.baseQty.isZero()) return unchanged([], true);
  if (input.bids.length === 0) return unchanged(['insufficient_end_depth']);

  const executableQty = floorToStep(input.baseQty, amountStep);
  if (executableQty.lte(0) || (minAmount !== null && executableQty.lt(minAmount))) {
    return unchanged(['below_liquidation_amount']);
  }

  const sale = walkSellBids(input.bids, executableQty);
  if (sale.baseAmount.lte(0)) return unchanged(['insufficient_end_depth']);
  if (minNotional !== null && sale.quoteReceived.lt(minNotional)) {
    return unchanged(['below_liquidation_notional']);
  }

  const grossProceedsUsd = sale.quoteReceived;
  const feeUsd = grossProceedsUsd.mul(input.feeBps).div(TEN_THOUSAND);
  const netProceedsUsd = grossProceedsUsd.minus(feeUsd);
  const residualBaseQty = input.baseQty.minus(sale.baseAmount);
  const reasons: TakerTerminalLiquidationReason[] = [];
  if (!sale.filled || sale.baseAmount.lt(executableQty)) {
    reasons.push('insufficient_end_depth');
  }
  if (executableQty.lt(input.baseQty)) reasons.push('residual_liquidation_rounding');
  return {
    cashAfterUsd: input.cashUsd.plus(netProceedsUsd),
    soldBaseQty: sale.baseAmount,
    grossProceedsUsd,
    feeUsd,
    netProceedsUsd,
    residualBaseQty,
    complete: residualBaseQty.isZero() && reasons.length === 0,
    reasons,
  };
}

export function buildTakerNetValueCurve(
  points: readonly { at: number; equityPnlUsd: Decimal }[],
): TakerNetValueCurve {
  let peak: Decimal | null = null;
  let maxDrawdownUsd = new Decimal(0);
  const curve: TakerNetValuePoint[] = [];
  for (const point of points) {
    if (!Number.isInteger(point.at) || point.at < 0) throw new Error('invalid curve timestamp');
    if (!point.equityPnlUsd.isFinite()) throw new Error('non-finite equity point');
    const previous = curve[curve.length - 1];
    if (previous && point.at < previous.at) throw new Error('curve timestamps must be ordered');
    peak = peak === null || point.equityPnlUsd.gt(peak) ? point.equityPnlUsd : peak;
    const drawdownUsd = peak.minus(point.equityPnlUsd);
    if (drawdownUsd.gt(maxDrawdownUsd)) maxDrawdownUsd = drawdownUsd;
    curve.push({ at: point.at, equityPnlUsd: point.equityPnlUsd, drawdownUsd });
  }
  return { points: curve, maxDrawdownUsd };
}
