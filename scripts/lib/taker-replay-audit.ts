import { Decimal, commonAmountStep, floorToStep, type MarketMetadata } from '@arb/core';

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
  if (quantity.mul(referencePrice).lt(constraint.minNotional)) return null;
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
