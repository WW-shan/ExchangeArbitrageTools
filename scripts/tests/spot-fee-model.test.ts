import { describe, expect, it } from 'vitest';
import { Decimal } from '@arb/core';
import {
  classifyObservedOrdinarySpotFeeAsset,
  ordinarySpotBuyAccounting,
  ordinarySpotCashFlowUsd,
  ordinarySpotNetBps,
  ordinarySpotSellAccounting,
  planOrdinarySpotMatchedFill,
  planOrdinarySpotSeed,
  verifyOrdinarySpotReceivedAssetFeeModel,
} from '../lib/spot-fee-model.js';
import type { TakerOrderConstraint } from '../lib/taker-replay-audit.js';

function levels(entries: ReadonlyArray<readonly [price: string, amount: string]>) {
  return entries.map(([price, amount]) => ({
    price: new Decimal(price),
    amount: new Decimal(amount),
  }));
}

const constraint: TakerOrderConstraint = {
  amountStep: new Decimal('0.001'),
  minAmount: new Decimal(0),
  minNotional: new Decimal(0),
};

describe('ordinary spot base-buy / quote-sell fee model', () => {
  it('deducts the buy fee from received base and values it at the actual average buy price', () => {
    const buy = ordinarySpotBuyAccounting({
      grossBaseQty: new Decimal(100),
      quoteSpentUsd: new Decimal(100),
      feeBps: new Decimal(10),
    });

    expect(buy.buyFeeBaseQty.toFixed()).toBe('0.1');
    expect(buy.netBaseQty.toFixed()).toBe('99.9');
    expect(buy.buyFeeValueUsd.toFixed()).toBe('0.1');
  });

  it('deducts the sell fee from received quote and leaves cash flow fee-free at the buy leg', () => {
    const sell = ordinarySpotSellAccounting({
      grossQuoteUsd: new Decimal('109.89'),
      feeBps: new Decimal(10),
    });
    const cashFlow = ordinarySpotCashFlowUsd({
      buyQuoteUsd: new Decimal(100),
      sellNetQuoteUsd: sell.netQuoteUsd,
    });
    const netBps = ordinarySpotNetBps({
      buyQuoteUsd: new Decimal(100),
      sellNetQuoteUsd: sell.netQuoteUsd,
    });

    expect(sell.sellFeeQuoteUsd.toFixed()).toBe('0.10989');
    expect(sell.netQuoteUsd.toFixed()).toBe('109.78011');
    expect(cashFlow.toFixed()).toBe('9.78011');
    expect(netBps.toFixed(6)).toBe('978.011000');
  });

  it('caps the sold quantity by the sell venue post-fee inventory, not gross bought quantity', () => {
    const planned = planOrdinarySpotMatchedFill({
      buyAsks: levels([['1', '100']]),
      sellBids: levels([['1.1', '100']]),
      buyConstraint: constraint,
      sellConstraint: constraint,
      buyFeeBps: new Decimal(10),
      sellFeeBps: new Decimal(10),
      buyCashUsd: new Decimal(100),
      sellInventoryBase: new Decimal(50),
      clipQuoteUsd: new Decimal(100),
    });

    expect(planned.ok).toBe(true);
    if (!planned.ok) return;
    const fill = planned.fill;
    expect(fill.soldBaseQty.toFixed()).toBe('50');
    expect(fill.grossBuyBaseQty.gt(fill.soldBaseQty)).toBe(true);
    expect(fill.netBuyBaseQty.gte(fill.soldBaseQty)).toBe(true);
    expect(fill.buyFeeBaseQty.gt(0)).toBe(true);
    expect(fill.buyFeeValueUsd.eq(fill.buyQuoteUsd.mul(new Decimal('0.001')))).toBe(true);
    expect(fill.cashFlowUsd.eq(fill.sellNetQuoteUsd.minus(fill.buyQuoteUsd))).toBe(true);
    expect(fill.partial).toBe(true);
    expect(fill.partialReasons).toContain('sell_inventory');
  });

  it('keeps cash debit at gross quote and inventory at net base for equal-fee venues', () => {
    const planned = planOrdinarySpotMatchedFill({
      buyAsks: levels([['1', '100']]),
      sellBids: levels([['1.1', '100']]),
      buyConstraint: constraint,
      sellConstraint: constraint,
      buyFeeBps: new Decimal(100),
      sellFeeBps: new Decimal(100),
      buyCashUsd: new Decimal(100),
      sellInventoryBase: new Decimal(100),
      clipQuoteUsd: new Decimal(100),
    });

    expect(planned.ok).toBe(true);
    if (!planned.ok) return;
    const fill = planned.fill;
    expect(fill.buyQuoteUsd.toFixed()).toBe('100');
    expect(fill.grossBuyBaseQty.toFixed()).toBe('100');
    expect(fill.buyFeeBaseQty.toFixed()).toBe('1');
    expect(fill.netBuyBaseQty.toFixed()).toBe('99');
    expect(fill.soldBaseQty.toFixed()).toBe('99');
    expect(fill.netBps.toFixed(6)).toBe('781.100000');
  });

  it('checks the buy leg actual gross quote against its own minNotional', () => {
    const planned = planOrdinarySpotMatchedFill({
      buyAsks: levels([
        ['2', '1'],
        ['1.5', '100'],
      ]),
      sellBids: levels([['2', '100']]),
      buyConstraint: {
        amountStep: new Decimal('0.001'),
        minAmount: new Decimal(0),
        minNotional: new Decimal(15),
      },
      sellConstraint: {
        amountStep: new Decimal('0.001'),
        minAmount: new Decimal(0),
        minNotional: new Decimal(0),
      },
      buyFeeBps: new Decimal(0),
      sellFeeBps: new Decimal(0),
      buyCashUsd: new Decimal(16),
      sellInventoryBase: new Decimal(8),
      clipQuoteUsd: new Decimal(16),
    });

    expect(planned.ok).toBe(false);
    if (planned.ok) return;
    expect(planned.reason).toBe('below_order_constraints');
  });

  it('checks the sell leg actual gross quote against its own minNotional', () => {
    const planned = planOrdinarySpotMatchedFill({
      buyAsks: levels([['2', '100']]),
      sellBids: levels([
        ['2', '1'],
        ['1.5', '100'],
      ]),
      buyConstraint: {
        amountStep: new Decimal('0.001'),
        minAmount: new Decimal(0),
        minNotional: new Decimal(0),
      },
      sellConstraint: {
        amountStep: new Decimal('0.001'),
        minAmount: new Decimal(0),
        minNotional: new Decimal(15),
      },
      buyFeeBps: new Decimal(0),
      sellFeeBps: new Decimal(0),
      buyCashUsd: new Decimal(16),
      sellInventoryBase: new Decimal(8),
      clipQuoteUsd: new Decimal(16),
    });

    expect(planned.ok).toBe(false);
    if (planned.ok) return;
    expect(planned.reason).toBe('below_order_constraints');
  });

  it('carries unsellable step dust across fills and sells it once the balance is legal', () => {
    const gateStepOne: TakerOrderConstraint = {
      amountStep: new Decimal(1),
      minAmount: new Decimal(0),
      minNotional: new Decimal(0),
    };
    const fine: TakerOrderConstraint = {
      amountStep: new Decimal('0.001'),
      minAmount: new Decimal(0),
      minNotional: new Decimal(0),
    };
    const startingDust = new Decimal('0.8');
    expect(startingDust.div(1).floor().toFixed()).toBe('0');

    const buyOnGate = planOrdinarySpotMatchedFill({
      buyAsks: levels([['1', '100']]),
      sellBids: levels([['2', '100']]),
      buyConstraint: gateStepOne,
      sellConstraint: fine,
      buyFeeBps: new Decimal(100),
      sellFeeBps: new Decimal(0),
      buyCashUsd: new Decimal(2),
      sellInventoryBase: new Decimal(10),
      clipQuoteUsd: new Decimal(2),
    });
    expect(buyOnGate.ok).toBe(true);
    if (!buyOnGate.ok) return;
    expect(buyOnGate.fill.netBuyBaseQty.toFixed()).toBe('1.98');

    const accumulatedGateInventory = startingDust.plus(buyOnGate.fill.netBuyBaseQty);
    expect(accumulatedGateInventory.toFixed()).toBe('2.78');
    expect(accumulatedGateInventory.div(1).floor().toFixed()).toBe('2');

    const sellFromGate = planOrdinarySpotMatchedFill({
      buyAsks: levels([['1', '100']]),
      sellBids: levels([['1', '100']]),
      buyConstraint: fine,
      sellConstraint: gateStepOne,
      buyFeeBps: new Decimal(0),
      sellFeeBps: new Decimal(0),
      buyCashUsd: new Decimal(3),
      sellInventoryBase: accumulatedGateInventory,
      clipQuoteUsd: new Decimal(3),
    });
    expect(sellFromGate.ok).toBe(true);
    if (!sellFromGate.ok) return;
    expect(sellFromGate.fill.soldBaseQty.toFixed()).toBe('2');
    const finalDust = accumulatedGateInventory.minus(sellFromGate.fill.soldBaseQty);
    expect(finalDust.toFixed()).toBe('0.78');
    expect(finalDust.div(1).floor().toFixed()).toBe('0');
  });
});

describe('ordinary spot seed planning with received-asset buy fees', () => {
  const stepOneConstraint: TakerOrderConstraint = {
    amountStep: new Decimal(1),
    minAmount: new Decimal(1),
    minNotional: new Decimal(3),
  };

  it('buys a legal gross amount whose post-fee base can actually be sold at amountStep=1', () => {
    const planned = planOrdinarySpotSeed({
      asks: levels([['0.0505', '1000000']]),
      bids: levels([['0.06', '1000000']]),
      buyConstraint: stepOneConstraint,
      sellConstraint: stepOneConstraint,
      buyFeeBps: new Decimal(100),
      sellFeeBps: new Decimal(100),
      availableCashUsd: new Decimal(10),
      targetQuoteBudgetUsd: new Decimal(5),
    });

    expect(planned.ok).toBe(true);
    if (!planned.ok) return;
    const seed = planned.seed;
    expect(seed.grossBaseQty.toFixed()).toBe('100');
    expect(seed.buyFeeBaseQty.toFixed()).toBe('1');
    expect(seed.netBaseQty.toFixed()).toBe('99');
    expect(seed.sellableBaseQty.toFixed()).toBe('99');
    expect(seed.unsellableBaseQty.toFixed()).toBe('0');
    expect(seed.quoteSpentUsd.toFixed()).toBe('5.05');
    expect(seed.quoteBudgetDifferenceUsd.toFixed()).toBe('0.05');
    expect(seed.quoteBudgetOverrunUsd.toFixed()).toBe('0.05');
    expect(seed.quoteBudgetUnderfillUsd.toFixed()).toBe('0');
    expect(seed.minimumSellableBaseQty.toFixed()).toBe('51');
    expect(seed.minimumGrossBaseQty.toFixed()).toBe('52');
    expect(seed.initialSellGrossQuoteUsd.toFixed()).toBe('5.94');
    expect(seed.initialSellNetQuoteUsd.toFixed()).toBe('5.8806');
    expect(seed.partial).toBe(false);
  });

  it('keeps the venue UNKNOWN when the target budget cannot cover the minimum legal inventory', () => {
    const planned = planOrdinarySpotSeed({
      asks: levels([['1', '1000000']]),
      bids: levels([['1', '1000000']]),
      buyConstraint: stepOneConstraint,
      sellConstraint: stepOneConstraint,
      buyFeeBps: new Decimal(100),
      sellFeeBps: new Decimal(100),
      availableCashUsd: new Decimal(10),
      targetQuoteBudgetUsd: new Decimal('4.99'),
    });

    expect(planned.ok).toBe(false);
    if (planned.ok) return;
    expect(planned.reason).toBe('target_budget_below_minimum_legal_inventory');
    expect(planned.minimumSellableBaseQty?.toFixed()).toBe('4');
    expect(planned.minimumGrossBaseQty?.toFixed()).toBe('5');
    expect(planned.minimumBuildQuoteUsd?.toFixed()).toBe('5');
  });

  it('builds a partial but sellable seed when real depth cannot absorb the full budget', () => {
    const planned = planOrdinarySpotSeed({
      asks: levels([['0.0505', '80']]),
      bids: levels([['0.06', '1000000']]),
      buyConstraint: stepOneConstraint,
      sellConstraint: stepOneConstraint,
      buyFeeBps: new Decimal(100),
      sellFeeBps: new Decimal(100),
      availableCashUsd: new Decimal(10),
      targetQuoteBudgetUsd: new Decimal(5),
    });

    expect(planned.ok).toBe(true);
    if (!planned.ok) return;
    const seed = planned.seed;
    expect(seed.grossBaseQty.toFixed()).toBe('80');
    expect(seed.netBaseQty.toFixed()).toBe('79.2');
    expect(seed.sellableBaseQty.toFixed()).toBe('79');
    expect(seed.unsellableBaseQty.toFixed()).toBe('0.2');
    expect(seed.quoteSpentUsd.toFixed()).toBe('4.04');
    expect(seed.quoteBudgetDifferenceUsd.toFixed()).toBe('-0.96');
    expect(seed.partial).toBe(true);
    expect(seed.partialReasons).toContain('budget_underfill');
    expect(seed.partialReasons).toContain('buy_depth');
    expect(seed.initialSellNetQuoteUsd.gte(stepOneConstraint.minNotional!)).toBe(true);
  });
});

describe('ordinary spot fee-currency verification', () => {
  it('verifies non-zero ordinary spot fees from evidence rather than fee waivers', () => {
    const verified = verifyOrdinarySpotReceivedAssetFeeModel({
      venues: ['gateio', 'bitget'],
      feesBps: { gateio: new Decimal('2.97'), bitget: new Decimal(2) },
    });

    expect(verified.verified).toBe(true);
    expect(verified.feeCurrencyPolicy).toBe('received_asset');
    expect(verified.evidence?.venues.gateio?.orders).toBe(106);
    expect(verified.evidence?.venues.bitget?.orders).toBe(45);
    expect(verified.evidence?.venues.bitget?.excludedAliasOrders).toBe(1);
    expect(verified.evidence?.exclusions).toContain('gate_gt_deduction');
    expect(verified.evidence?.exclusions).toContain('bitget_bgb_deduction');
  });

  it('does not treat a zero fee at an unknown venue as verified evidence', () => {
    const zeroFeeUnknown = verifyOrdinarySpotReceivedAssetFeeModel({
      venues: ['unknown_venue'],
      feesBps: { unknown_venue: new Decimal(0) },
    });
    expect(zeroFeeUnknown.verified).toBe(false);
    expect(zeroFeeUnknown.reasons).toContain(
      'ordinary_spot_fee_currency_evidence_missing:unknown_venue',
    );
  });

  it('fails closed when the caller requests an unknown fee-currency policy', () => {
    const verification = verifyOrdinarySpotReceivedAssetFeeModel({
      venues: ['gateio', 'bitget'],
      feesBps: { gateio: new Decimal('2.97'), bitget: new Decimal(2) },
      feeCurrencyPolicy: 'unknown',
    });
    expect(verification.verified).toBe(false);
    expect(verification.reasons).toContain('fee_currency_policy_not_received_asset');
  });
});

describe('observed fee asset alias handling', () => {
  it('rejects unmapped aliases such as KATNEW instead of inferring KAT', () => {
    const observed = classifyObservedOrdinarySpotFeeAsset({
      feeAsset: 'KATNEW',
      canonicalBase: 'KAT',
      canonicalQuote: 'USDT',
    });
    expect(observed.classification).toBe('unknown_alias');
    expect(observed.accepted).toBe(false);
    expect(observed.reason).toBe('unmapped_fee_asset_alias:KATNEW');
  });

  it('accepts an alias only when an explicit canonical mapping is supplied', () => {
    const observed = classifyObservedOrdinarySpotFeeAsset({
      feeAsset: 'KATNEW',
      canonicalBase: 'KAT',
      canonicalQuote: 'USDT',
      canonicalAliases: { KATNEW: 'KAT' },
    });
    expect(observed.classification).toBe('base');
    expect(observed.accepted).toBe(true);
  });

  it('rejects platform tokens and accepts the ordinary base and quote assets', () => {
    expect(
      classifyObservedOrdinarySpotFeeAsset({
        feeAsset: 'GT',
        canonicalBase: 'GT',
        canonicalQuote: 'USDT',
      }).classification,
    ).toBe('platform_token');
    expect(
      classifyObservedOrdinarySpotFeeAsset({
        feeAsset: 'KAT',
        canonicalBase: 'KAT',
        canonicalQuote: 'USDT',
      }).classification,
    ).toBe('base');
    expect(
      classifyObservedOrdinarySpotFeeAsset({
        feeAsset: 'USDT',
        canonicalBase: 'KAT',
        canonicalQuote: 'USDT',
      }).classification,
    ).toBe('quote');
  });
});
