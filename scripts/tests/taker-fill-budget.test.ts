import { describe, expect, it } from 'vitest';
import { Decimal } from '@arb/core';
import {
  claimTakerExecutionOpportunity,
  takerBuyQuoteBudget,
  takerExecutionNetBps,
  takerExecutionOpportunityKey,
  takerFeeUsd,
  takerNetPassesThreshold,
  takerTradeActivityAtOrBefore,
  takerTradeVolumeAtOrBefore,
  walkBuyBaseWithinTakerBudget,
} from '../lib/taker-fill-budget.js';

function levels(entries: ReadonlyArray<readonly [price: string, amount: string]>) {
  return entries.map(([price, amount]) => ({
    price: new Decimal(price),
    amount: new Decimal(amount),
  }));
}

function book(amount: string) {
  return {
    venueId: 'gateio',
    unifiedSymbol: 'BTW/USDT',
    bids: levels([['2.31', '100']]),
    asks: levels([['2.32', amount]]),
  };
}

describe('taker fill budget', () => {
  it('reserves the proportional fee inside the cash budget', () => {
    const cash = new Decimal(5);
    const feeBps = new Decimal('9.9');
    const budget = takerBuyQuoteBudget(cash, feeBps);
    const fee = takerFeeUsd(budget, feeBps);

    expect(budget.plus(fee).lte(cash)).toBe(true);
  });

  it('rounds the budget down when prior accounting left cash below a full unit', () => {
    const cash = new Decimal('4.999999999999999999999999999999999999999');
    const feeBps = new Decimal('9.9');
    const budget = takerBuyQuoteBudget(cash, feeBps);
    const fee = takerFeeUsd(budget, feeBps);

    expect(budget.plus(fee).lte(cash)).toBe(true);
  });

  it('never overspends cash when a level is cut by the quote budget', () => {
    const cash = new Decimal(5);
    const feeBps = new Decimal('9.9');
    const budget = takerBuyQuoteBudget(cash, feeBps);
    const walk = walkBuyBaseWithinTakerBudget(
      levels([
        ['2.32055', '0.5'],
        ['2.320551', '100'],
      ]),
      new Decimal('10'),
      budget,
    );
    const fee = takerFeeUsd(walk.quoteSpent, feeBps);

    expect(walk.quoteSpent.lte(budget)).toBe(true);
    expect(walk.quoteSpent.plus(fee).lte(cash)).toBe(true);
    expect(walk.filled).toBe(false);
  });
});

describe('actual taker execution validation', () => {
  it('computes post-fee net bps from the actual clipped fill', () => {
    const net = takerExecutionNetBps({
      buyQuoteUsd: new Decimal(100),
      buyFeeUsd: new Decimal('0.099'),
      sellQuoteUsd: new Decimal('100.2'),
      sellFeeUsd: new Decimal('0.1002'),
    });

    expect(net.toFixed(8)).toBe('0.08000000');
    expect(takerNetPassesThreshold(net, new Decimal('0.08'))).toBe(false);
    expect(takerNetPassesThreshold(net, new Decimal('0.079'))).toBe(true);
  });

  it('rejects signal-positive TRUMP trades whose 250ms execution net is negative', () => {
    const cases = [
      {
        buyQuoteUsd: new Decimal('4.9954209635'),
        buyFeeUsd: new Decimal('0.00148364'),
        sellQuoteUsd: new Decimal('4.9870694119'),
        sellFeeUsd: new Decimal('0.0009974139'),
      },
      {
        buyQuoteUsd: new Decimal(1),
        buyFeeUsd: new Decimal('0.000297'),
        sellQuoteUsd: new Decimal('0.9985666507'),
        sellFeeUsd: new Decimal('0.0001997133'),
      },
    ];

    for (const fill of cases) {
      const executionNet = takerExecutionNetBps(fill);
      expect(executionNet.lt(0)).toBe(true);
      expect(takerNetPassesThreshold(executionNet, new Decimal(0))).toBe(false);
    }
  });
});

describe('execution book deduplication', () => {
  it('requires both-side public volume to replenish prior simulated consumption', () => {
    const seen = new Map<string, any>();
    const original = takerExecutionOpportunityKey({
      buyBook: book('100'),
      sellBook: {
        venueId: 'bitget',
        unifiedSymbol: 'BTW/USDT',
        bids: levels([['2.33', '100']]),
        asks: levels([['2.34', '100']]),
      },
    });
    const activity = {
      buyVenueBuyAggressorCount: 1,
      sellVenueSellAggressorCount: 1,
      buyVenueBuyAggressorBaseQty: new Decimal(0),
      sellVenueSellAggressorBaseQty: new Decimal(0),
      requiredBuyVenueBuyBaseQty: new Decimal(2),
      requiredSellVenueSellBaseQty: new Decimal(2),
    };
    expect(claimTakerExecutionOpportunity(seen, original, activity)).toBe(true);
    expect(
      claimTakerExecutionOpportunity(seen, original, {
        ...activity,
        buyVenueBuyAggressorCount: 2,
        sellVenueSellAggressorCount: 2,
        buyVenueBuyAggressorBaseQty: new Decimal('0.1'),
        sellVenueSellAggressorBaseQty: new Decimal(3),
      }),
    ).toBe(false);
    expect(
      claimTakerExecutionOpportunity(seen, original, {
        ...activity,
        buyVenueBuyAggressorCount: 3,
        sellVenueSellAggressorCount: 3,
        buyVenueBuyAggressorBaseQty: new Decimal(2),
        sellVenueSellAggressorBaseQty: new Decimal(3),
      }),
    ).toBe(true);
  });

  it('uses content, not row timestamps, as snapshot identity', () => {
    const first = takerExecutionOpportunityKey({
      buyBook: book('100'),
      sellBook: {
        venueId: 'bitget',
        unifiedSymbol: 'BTW/USDT',
        bids: levels([['2.33', '100']]),
        asks: levels([['2.34', '100']]),
      },
    });
    const second = takerExecutionOpportunityKey({
      buyBook: book('100'),
      sellBook: {
        venueId: 'bitget',
        unifiedSymbol: 'BTW/USDT',
        bids: levels([['2.33', '100']]),
        asks: levels([['2.34', '100']]),
      },
    });

    expect(second).toBe(first);
  });

  it('allows a changed depth snapshot through but rejects a repeated content pair', () => {
    const seen = new Map<
      string,
      { buyVenueBuyAggressorCount: number; sellVenueSellAggressorCount: number }
    >();
    const first = takerExecutionOpportunityKey({
      buyBook: book('100'),
      sellBook: {
        venueId: 'bitget',
        unifiedSymbol: 'BTW/USDT',
        bids: levels([['2.33', '100']]),
        asks: levels([['2.34', '100']]),
      },
    });
    const changed = takerExecutionOpportunityKey({
      buyBook: book('99'),
      sellBook: {
        venueId: 'bitget',
        unifiedSymbol: 'BTW/USDT',
        bids: levels([['2.33', '100']]),
        asks: levels([['2.34', '100']]),
      },
    });

    const noNewTrades = { buyVenueBuyAggressorCount: 4, sellVenueSellAggressorCount: 7 };
    const newPublicTrade = { buyVenueBuyAggressorCount: 5, sellVenueSellAggressorCount: 7 };

    expect(claimTakerExecutionOpportunity(seen, first, noNewTrades)).toBe(true);
    expect(claimTakerExecutionOpportunity(seen, first, noNewTrades)).toBe(false);
    expect(claimTakerExecutionOpportunity(seen, first, newPublicTrade)).toBe(false);
    expect(
      claimTakerExecutionOpportunity(seen, first, {
        buyVenueBuyAggressorCount: 5,
        sellVenueSellAggressorCount: 8,
      }),
    ).toBe(true);
    expect(claimTakerExecutionOpportunity(seen, changed, newPublicTrade)).toBe(true);
  });

  it('ignores changes on the non-executable side of either book', () => {
    const seen = new Map<
      string,
      { buyVenueBuyAggressorCount: number; sellVenueSellAggressorCount: number }
    >();
    const original = takerExecutionOpportunityKey({
      buyBook: {
        venueId: 'gateio',
        unifiedSymbol: 'BTW/USDT',
        bids: levels([['2.31', '100']]),
        asks: levels([['2.32', '100']]),
      },
      sellBook: {
        venueId: 'bitget',
        unifiedSymbol: 'BTW/USDT',
        bids: levels([['2.33', '100']]),
        asks: levels([['2.34', '100']]),
      },
    });
    const nonExecutableSidesChanged = takerExecutionOpportunityKey({
      buyBook: {
        venueId: 'gateio',
        unifiedSymbol: 'BTW/USDT',
        bids: levels([['2.305', '75']]),
        asks: levels([['2.32', '100']]),
      },
      sellBook: {
        venueId: 'bitget',
        unifiedSymbol: 'BTW/USDT',
        bids: levels([['2.33', '100']]),
        asks: levels([['2.345', '125']]),
      },
    });
    const noNewTrades = { buyVenueBuyAggressorCount: 4, sellVenueSellAggressorCount: 7 };

    expect(nonExecutableSidesChanged).toBe(original);
    expect(claimTakerExecutionOpportunity(seen, original, noNewTrades)).toBe(true);
    expect(claimTakerExecutionOpportunity(seen, nonExecutableSidesChanged, noNewTrades)).toBe(
      false,
    );
  });

  it('allows a changed buy ask or sell bid without new public trades', () => {
    const seen = new Map<
      string,
      { buyVenueBuyAggressorCount: number; sellVenueSellAggressorCount: number }
    >();
    const original = takerExecutionOpportunityKey({
      buyBook: book('100'),
      sellBook: {
        venueId: 'bitget',
        unifiedSymbol: 'BTW/USDT',
        bids: levels([['2.33', '100']]),
        asks: levels([['2.34', '100']]),
      },
    });
    const buyAsksChanged = takerExecutionOpportunityKey({
      buyBook: book('99'),
      sellBook: {
        venueId: 'bitget',
        unifiedSymbol: 'BTW/USDT',
        bids: levels([['2.33', '100']]),
        asks: levels([['2.34', '100']]),
      },
    });
    const sellBidsChanged = takerExecutionOpportunityKey({
      buyBook: book('100'),
      sellBook: {
        venueId: 'bitget',
        unifiedSymbol: 'BTW/USDT',
        bids: levels([['2.331', '90']]),
        asks: levels([['2.34', '100']]),
      },
    });
    const noNewTrades = { buyVenueBuyAggressorCount: 4, sellVenueSellAggressorCount: 7 };

    expect(buyAsksChanged).not.toBe(original);
    expect(sellBidsChanged).not.toBe(original);
    expect(claimTakerExecutionOpportunity(seen, original, noNewTrades)).toBe(true);
    expect(claimTakerExecutionOpportunity(seen, buyAsksChanged, noNewTrades)).toBe(true);
    expect(claimTakerExecutionOpportunity(seen, sellBidsChanged, noNewTrades)).toBe(true);
  });

  it('counts only public trades already received at the execution timestamp', () => {
    const activity = takerTradeActivityAtOrBefore(
      [
        { availableAt: 100, aggressorSide: 'buy' },
        { availableAt: 200, aggressorSide: 'sell' },
        { availableAt: 300, aggressorSide: 'buy' },
      ],
      250,
    );

    expect(activity).toEqual({ buyAggressorCount: 1, sellAggressorCount: 1 });
    expect(
      takerTradeVolumeAtOrBefore(
        [
          { availableAt: 100, aggressorSide: 'buy', quantity: new Decimal('0.25') },
          { availableAt: 200, aggressorSide: 'sell', quantity: new Decimal('0.5') },
          { availableAt: 300, aggressorSide: 'buy', quantity: new Decimal(100) },
        ],
        250,
      ),
    ).toEqual({
      buyAggressorBaseQty: new Decimal('0.25'),
      sellAggressorBaseQty: new Decimal('0.5'),
    });
  });
});
