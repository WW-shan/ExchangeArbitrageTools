import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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

  it('rounds the gross buy down to its amount step while keeping the sell quantity executable', () => {
    const integerBuy: TakerOrderConstraint = {
      amountStep: new Decimal('1'),
      minAmount: new Decimal('1'),
      minNotional: new Decimal('0'),
    };
    const planned = planOrdinarySpotMatchedFill({
      buyAsks: levels([['1', '1000']]),
      sellBids: levels([['1.1', '1000']]),
      buyConstraint: integerBuy,
      sellConstraint: constraint,
      buyFeeBps: new Decimal('100'),
      sellFeeBps: new Decimal('0'),
      buyCashUsd: new Decimal('102'),
      sellInventoryBase: new Decimal('200'),
      clipQuoteUsd: new Decimal('102'),
    });

    expect(planned.ok).toBe(true);
    if (!planned.ok) return;
    expect(planned.fill.grossBuyBaseQty.toFixed()).toBe('102');
    expect(planned.fill.grossBuyBaseQty.div(integerBuy.amountStep).isInteger()).toBe(true);
    expect(planned.fill.netBuyBaseQty.toFixed()).toBe('100.98');
    expect(planned.fill.soldBaseQty.toFixed()).toBe('100.98');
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
    expect(seed.minimumSellableBaseQty.toFixed()).toBe('50');
    expect(seed.minimumGrossBaseQty.toFixed()).toBe('51');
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
      targetQuoteBudgetUsd: new Decimal('3.99'),
    });

    expect(planned.ok).toBe(false);
    if (planned.ok) return;
    expect(planned.reason).toBe('target_budget_below_minimum_legal_inventory');
    expect(planned.minimumSellableBaseQty?.toFixed()).toBe('3');
    expect(planned.minimumGrossBaseQty?.toFixed()).toBe('4');
    expect(planned.minimumBuildQuoteUsd?.toFixed()).toBe('4');
  });

  it('allows a seed sell whose gross notional reaches the venue minimum before fees', () => {
    const planned = planOrdinarySpotSeed({
      asks: levels([['1', '1000']]),
      bids: levels([['1', '1000']]),
      buyConstraint: {
        amountStep: new Decimal('1'),
        minAmount: new Decimal('1'),
        minNotional: new Decimal('3'),
      },
      sellConstraint: {
        amountStep: new Decimal('1'),
        minAmount: new Decimal('1'),
        minNotional: new Decimal('3'),
      },
      buyFeeBps: new Decimal('0'),
      sellFeeBps: new Decimal('100'),
      availableCashUsd: new Decimal('10'),
      targetQuoteBudgetUsd: new Decimal('3'),
    });

    expect(planned.ok).toBe(true);
    if (!planned.ok) return;
    expect(planned.seed.initialSellGrossQuoteUsd.toFixed()).toBe('3');
    expect(planned.seed.initialSellNetQuoteUsd.toFixed()).toBe('2.97');
  });

  it('rejects a seed budget that cannot submit the buy venue minimum order', () => {
    const planned = planOrdinarySpotSeed({
      asks: levels([['1', '1000']]),
      bids: levels([['1', '1000']]),
      buyConstraint: {
        amountStep: new Decimal('0.001'),
        minAmount: new Decimal('10'),
        minNotional: new Decimal('10'),
      },
      sellConstraint: constraint,
      buyFeeBps: new Decimal('0'),
      sellFeeBps: new Decimal('0'),
      availableCashUsd: new Decimal('20'),
      targetQuoteBudgetUsd: new Decimal('1'),
    });

    expect(planned.ok).toBe(false);
    if (planned.ok) return;
    expect(planned.reason).toBe('target_budget_below_minimum_legal_inventory');
    expect(planned.minimumGrossBaseQty?.toFixed()).toBe('10');
    expect(planned.minimumBuildQuoteUsd?.toFixed()).toBe('10');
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
  it('requires structured portable evidence before historical assumptions become strict eligible', () => {
    const verification = verifyOrdinarySpotReceivedAssetFeeModel({
      venues: ['gateio', 'bitget'],
      feesBps: { gateio: new Decimal('2.97'), bitget: new Decimal('2') },
    });
    expect(verification.verified).toBe(true);
    expect(verification.strictEligible).toBe(false);
    expect(verification.reasons).toContain('portable_fee_currency_evidence_unavailable');

    const root = mkdtempSync(join(tmpdir(), 'spot-fee-evidence-'));
    try {
      const evidencePath = join(root, 'report.json');
      writeFileSync(evidencePath, JSON.stringify({ orders: [] }));
      expect(
        verifyOrdinarySpotReceivedAssetFeeModel({
          venues: ['gateio', 'bitget'],
          feesBps: { gateio: new Decimal('2.97'), bitget: new Decimal('2') },
          evidencePath,
        }).strictEligible,
      ).toBe(false);

      const venues = Object.fromEntries(
        [
          ['gateio', '2.97', 57, 49],
          ['bitget', '2', 28, 17],
        ].map(([venueId, feeBps, buyOrders, sellOrders]) => [
          venueId,
          {
            takerBps: feeBps,
            orders: Number(buyOrders) + Number(sellOrders),
            buyOrders,
            sellOrders,
            buyFeeCurrency: 'base',
            sellFeeCurrency: 'quote',
            exclusions: ['coupon', 'platform_token', 'point_card', 'account_rebate'],
          },
        ]),
      );
      const evidenceBody = { schemaVersion: 1, product: 'ordinary_spot', venues };
      writeFileSync(
        evidencePath,
        JSON.stringify({
          ...evidenceBody,
          evidenceSha256: createHash('sha256').update(JSON.stringify(evidenceBody)).digest('hex'),
        }),
      );
      const verified = verifyOrdinarySpotReceivedAssetFeeModel({
        venues: ['gateio', 'bitget'],
        feesBps: { gateio: new Decimal('2.97'), bitget: new Decimal('2') },
        evidencePath,
      });
      expect(verified.strictEligible).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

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

  it('treats a known-venue zero fee as a diagnostic assumption, not strict evidence', () => {
    const zeroFee = verifyOrdinarySpotReceivedAssetFeeModel({
      venues: ['gateio', 'bitget'],
      feesBps: { gateio: new Decimal('0'), bitget: new Decimal('0') },
    });

    expect(zeroFee.verified).toBe(true);
    expect(zeroFee.strictEligible).toBe(false);
    expect(zeroFee.reasons).toEqual(
      expect.arrayContaining([
        'hypothetical_zero_fee_not_strict_eligible:gateio',
        'hypothetical_zero_fee_not_strict_eligible:bitget',
      ]),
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
  it('plans a fill when the buy step is coarser than the sell step (Gate whole-token buy vs Bitget 0.01 sell)', () => {
    // Real Phase-3 TCOM geometry: Gate amount_step = 1 whole token, Bitget amount_step = 0.01,
    // Gate taker 2.97 bps after rebate, 10 USDT clip at ~0.008173 USDT/token.
    // The gross buy quantity must round UP to a whole token, which can exceed the 10 USDT
    // budget; the retry loop then decrements by the SELL step (0.01) and cannot reach the
    // next whole-token boundary within its attempt budget, wrongly returning matched_zero.
    const gateBuy: TakerOrderConstraint = {
      amountStep: new Decimal('1'),
      minAmount: new Decimal('1'),
      minNotional: new Decimal('3'),
    };
    const bitgetSell: TakerOrderConstraint = {
      amountStep: new Decimal('0.01'),
      minAmount: new Decimal('0'),
      minNotional: new Decimal('1'),
    };
    const planned = planOrdinarySpotMatchedFill({
      buyAsks: levels([['0.008173', '1000000']]),
      sellBids: levels([['0.008400', '1000000']]),
      buyConstraint: gateBuy,
      sellConstraint: bitgetSell,
      buyFeeBps: new Decimal('2.97'),
      sellFeeBps: new Decimal('2'),
      buyCashUsd: new Decimal('10'),
      sellInventoryBase: new Decimal('1000000'),
      clipQuoteUsd: new Decimal('10'),
    });

    expect(planned.ok).toBe(true);
    if (!planned.ok) return;
    const fill = planned.fill;
    expect(fill.grossBuyBaseQty.div(gateBuy.amountStep).isInteger()).toBe(true);
    expect(fill.buyQuoteUsd.lte(new Decimal('10'))).toBe(true);
    expect(fill.netBuyBaseQty.gte(fill.soldBaseQty)).toBe(true);
    expect(fill.soldBaseQty.gt(0)).toBe(true);
  });
});
