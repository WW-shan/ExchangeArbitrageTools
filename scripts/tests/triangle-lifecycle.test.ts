import { describe, expect, it } from 'vitest';
import { Decimal } from '@arb/core';
import {
  allTriangleDirections,
  bookIssues,
  computeMaxDrawdown,
  depthReturnBps,
  executeBuyLeg,
  executeSellLeg,
  executeTriangleCycle,
  feeFloorBps,
  liquidateInventory,
  markInventoryToUsdt,
  parseBookLevels,
  runInventoryLifecycle,
  runTrainTestLifecycle,
  scanTriangleUpperBound,
  walkBuy,
  walkSell,
  type BookLevel,
  type MarketRule,
  type TriangleBook,
  type TriangleDirection,
} from '../lib/triangle-lifecycle.js';

const D = (value: string | number): Decimal => new Decimal(value);

function levels(entries: Array<[string, string]>): BookLevel[] {
  return entries.map(([price, amount]) => ({ price: D(price), amount: D(amount) }));
}

function book(input: {
  symbol: string;
  at?: number;
  bid?: string;
  ask?: string;
  bidQty?: string;
  askQty?: string;
  bids?: Array<[string, string]>;
  asks?: Array<[string, string]>;
}): TriangleBook {
  return {
    id: 1,
    at: input.at ?? 0,
    symbol: input.symbol,
    bids: input.bids ? levels(input.bids) : levels([[input.bid ?? '99', input.bidQty ?? '1000']]),
    asks: input.asks ? levels(input.asks) : levels([[input.ask ?? '100', input.askQty ?? '1000']]),
  };
}

function rule(input?: Partial<MarketRule>): MarketRule {
  return {
    amountStep: input?.amountStep ?? D('0.0001'),
    minAmount: input?.minAmount ?? D('0.0001'),
    minNotional: input?.minNotional ?? D('1'),
  };
}

function direction(label: string): TriangleDirection {
  const found = allTriangleDirections().find((item) => item.label === label);
  if (found === undefined) throw new Error(`missing direction ${label}`);
  return found;
}

describe('triangle parsing and direction model', () => {
  it('parses decimal levels without float conversion and drops malformed entries', () => {
    const parsed = parseBookLevels(
      JSON.stringify([['1.10', '2.50'], ['0', '1'], ['2', '-1'], ['bad', '1'], ['3'], [1e3, 0.5]]),
    );
    expect(parsed).toHaveLength(2);
    expect(parsed[0]!.price.toFixed()).toBe('1.1');
    expect(parsed[0]!.amount.toFixed()).toBe('2.5');
    expect(parsed[1]!.price.toFixed()).toBe('1000');
    expect(Number.isInteger(parsed[1]!.price.toNumber())).toBe(true);
  });

  it('detects crossed, locked and unsorted books', () => {
    expect(
      bookIssues(book({ symbol: 'ABC/USDT', bids: [['101', '1']], asks: [['100', '1']] })),
    ).toContain('crossed');
    expect(
      bookIssues(book({ symbol: 'ABC/USDT', bids: [['100', '1']], asks: [['100', '1']] })),
    ).toContain('locked');
    expect(
      bookIssues(
        book({
          symbol: 'ABC/USDT',
          bids: [
            ['99', '1'],
            ['100', '1'],
          ],
          asks: [
            ['101', '1'],
            ['100', '1'],
          ],
        }),
      ),
    ).toEqual(expect.arrayContaining(['bids_not_descending', 'asks_not_ascending']));
  });

  it('derives the correct buy/sell sides for both directions', () => {
    expect(direction('ETH_BTC:forward').sides).toEqual(['buy', 'sell', 'sell']);
    expect(direction('ETH_BTC:reverse').sides).toEqual(['buy', 'buy', 'sell']);
    expect(direction('GT_BTC:forward').sides).toEqual(['buy', 'buy', 'sell']);
    expect(direction('GT_BTC:reverse').sides).toEqual(['buy', 'sell', 'sell']);
    for (const item of allTriangleDirections()) {
      expect(item.currencies[0]).toBe('USDT');
      expect(item.currencies[3]).toBe('USDT');
      for (let index = 0; index < 3; index += 1) {
        const [base, quote] = item.symbols[index]!.split('/');
        const from = item.currencies[index]!;
        const to = item.currencies[index + 1]!;
        const expected =
          base === from && quote === to
            ? 'sell'
            : base === to && quote === from
              ? 'buy'
              : 'invalid';
        expect(item.sides[index]).toBe(expected);
      }
    }
  });
});

describe('fee, depth and minimum-amount model', () => {
  it('computes the exact three-leg fee floor', () => {
    expect(feeFloorBps(D('0.002')).toFixed()).toBe('59.88008');
    expect(feeFloorBps(D('0')).toFixed()).toBe('0');
  });

  it('walks buy quote budget and sell base quantity across real levels', () => {
    const buy = walkBuy(
      book({
        symbol: 'ABC/USDT',
        asks: [
          ['100', '1'],
          ['101', '2'],
        ],
      }),
      D('250'),
    );
    expect(buy.filled).toBe(true);
    expect(buy.spentQuote.toFixed()).toBe('250');
    expect(buy.receivedBase.toNumber()).toBeCloseTo(1 + 150 / 101, 10);

    const sell = walkSell(
      book({
        symbol: 'ABC/USDT',
        bids: [
          ['99', '1'],
          ['98', '0.5'],
        ],
      }),
      D('2'),
    );
    expect(sell.filled).toBe(false);
    expect(sell.soldBase.toFixed()).toBe('1.5');
    expect(sell.receivedQuote.toFixed()).toBe('148');
  });

  it('floors quantities to amount step and preserves the residual input', () => {
    const execution = executeBuyLeg({
      book: book({ symbol: 'ABC/USDT', ask: '1000', askQty: '1000' }),
      rule: rule({ amountStep: D('0.03'), minAmount: D('0.001'), minNotional: D('1') }),
      budget: D('100'),
      feeRate: D('0'),
      inputAsset: 'USDT',
      outputAsset: 'ABC',
    });
    expect(execution.status).toBe('filled');
    expect(execution.grossOutput.toFixed()).toBe('0.09');
    expect(execution.executedInput.toFixed()).toBe('90');
    expect(execution.residualInput.toFixed()).toBe('10');
  });

  it('rejects below minimum amount or minimum notional', () => {
    const belowAmount = executeBuyLeg({
      book: book({ symbol: 'ABC/USDT', ask: '1000' }),
      rule: rule({ amountStep: D('1'), minAmount: D('1'), minNotional: D('1') }),
      budget: D('10'),
      feeRate: D('0'),
      inputAsset: 'USDT',
      outputAsset: 'ABC',
    });
    expect(belowAmount.status).toBe('rejected');
    expect(belowAmount.reason).toBe('amount_constraint');

    const belowNotional = executeSellLeg({
      book: book({ symbol: 'ABC/USDT', bid: '99' }),
      rule: rule({ amountStep: D('0.01'), minAmount: D('0.01'), minNotional: D('1000') }),
      amount: D('1'),
      feeRate: D('0'),
      inputAsset: 'ABC',
      outputAsset: 'USDT',
    });
    expect(belowNotional.status).toBe('rejected');
    expect(belowNotional.reason).toBe('min_notional');
    expect(belowNotional.residualInput.toFixed()).toBe('1');
  });

  it('charges taker fees on the received asset for both buy and sell legs', () => {
    const buy = executeBuyLeg({
      book: book({ symbol: 'ABC/USDT', ask: '1000' }),
      rule: rule({ amountStep: D('0.0001'), minAmount: D('0.001'), minNotional: D('1') }),
      budget: D('1000'),
      feeRate: D('0.002'),
      inputAsset: 'USDT',
      outputAsset: 'ABC',
    });
    expect(buy.grossOutput.toFixed()).toBe('1');
    expect(buy.feeOutput.toFixed()).toBe('0.002');
    expect(buy.netOutput.toFixed()).toBe('0.998');

    const sell = executeSellLeg({
      book: book({ symbol: 'ABC/USDT', bid: '1000' }),
      rule: rule({ amountStep: D('0.0001'), minAmount: D('0.001'), minNotional: D('1') }),
      amount: D('1'),
      feeRate: D('0.002'),
      inputAsset: 'ABC',
      outputAsset: 'USDT',
    });
    expect(sell.grossOutput.toFixed()).toBe('1000');
    expect(sell.feeOutput.toFixed()).toBe('2');
    expect(sell.netOutput.toFixed()).toBe('998');
  });
});

function ethBtcBooks(input: {
  at: number;
  ethBid?: string;
  ethAsk?: string;
  crossBid?: string;
  crossAsk?: string;
  crossBidQty?: string;
  btcBid?: string;
  btcAsk?: string;
}): Map<string, TriangleBook[]> {
  const at = input.at;
  return new Map([
    [
      'ETH/USDT',
      [
        book({
          symbol: 'ETH/USDT',
          at,
          bid: input.ethBid ?? '999',
          ask: input.ethAsk ?? '1000',
        }),
      ],
    ],
    [
      'ETH/BTC',
      [
        book({
          symbol: 'ETH/BTC',
          at,
          bid: input.crossBid ?? '0.02',
          ask: input.crossAsk ?? '0.0201',
          bidQty: input.crossBidQty ?? '1000',
        }),
      ],
    ],
    [
      'BTC/USDT',
      [
        book({
          symbol: 'BTC/USDT',
          at,
          bid: input.btcBid ?? '50000',
          ask: input.btcAsk ?? '50001',
        }),
      ],
    ],
  ]);
}

function ethBtcRules(): Map<string, MarketRule> {
  return new Map([
    ['ETH/USDT', rule({ amountStep: D('0.0001'), minAmount: D('0.001'), minNotional: D('1') })],
    [
      'ETH/BTC',
      rule({ amountStep: D('0.0001'), minAmount: D('0.0001'), minNotional: D('0.000001') }),
    ],
    [
      'BTC/USDT',
      rule({ amountStep: D('0.000001'), minAmount: D('0.000001'), minNotional: D('1') }),
    ],
  ]);
}

describe('inventory lifecycle residual accounting', () => {
  it('carries rounding residual quote forward instead of discarding it', () => {
    const books = ethBtcBooks({ at: 0 });
    const cycle = executeTriangleCycle({
      direction: direction('ETH_BTC:forward'),
      books: [books.get('ETH/USDT')![0]!, books.get('ETH/BTC')![0]!, books.get('BTC/USDT')![0]!],
      rules: ethBtcRules(),
      balances: new Map([['USDT', D('100.05')]]),
      desiredQuote: D('100.05'),
      feeRatePerLeg: D('0'),
    });
    expect(cycle.status).toBe('completed');
    expect(cycle.legs[0]!.residualInput.toFixed()).toBe('0.05');
    expect(cycle.finalBalances.USDT).toBe('100.05');
  });

  it('keeps partial-fill residual inventory and liquidates it at the terminal book', () => {
    const books = ethBtcBooks({ at: 0, crossBidQty: '0.05' });
    const cycle = executeTriangleCycle({
      direction: direction('ETH_BTC:forward'),
      books: [books.get('ETH/USDT')![0]!, books.get('ETH/BTC')![0]!, books.get('BTC/USDT')![0]!],
      rules: ethBtcRules(),
      balances: new Map([['USDT', D('100.05')]]),
      desiredQuote: D('100.05'),
      feeRatePerLeg: D('0'),
    });
    expect(cycle.status).toBe('completed');
    expect(cycle.legs[1]!.status).toBe('partial');
    expect(cycle.finalBalances.USDT).toBe('50.05');
    expect(cycle.residualAssets.ETH).toBe('0.05');

    const liquidation = liquidateInventory({
      balances: new Map(
        Object.entries(cycle.finalBalances).map(([asset, amount]) => [asset, D(amount)]),
      ),
      booksBySymbol: books,
      rules: ethBtcRules(),
      feeRate: D('0'),
      at: 0,
      maxAgeMs: 0,
    });
    expect(liquidation.complete).toBe(true);
    expect(liquidation.usdtBalance.toFixed()).toBe('100');
  });

  it('does not count unliquidated residual inventory as terminal cash', () => {
    const balances = new Map([
      ['USDT', D('50.05')],
      ['ETH', D('0.05')],
    ]);
    const liquidation = liquidateInventory({
      balances,
      booksBySymbol: new Map(),
      rules: ethBtcRules(),
      feeRate: D('0'),
      at: 0,
      maxAgeMs: 0,
    });
    expect(liquidation.complete).toBe(false);
    expect(liquidation.usdtBalance.toFixed()).toBe('50.05');
    expect(liquidation.finalBalances.ETH).toBe('0.05');
    expect(liquidation.unknownAssets).toEqual(['ETH']);
  });

  it('marks inventory at executable bid and computes max drawdown', () => {
    const books = new Map([
      ['ETH/USDT', [book({ symbol: 'ETH/USDT', at: 0, bid: '100', ask: '101', bidQty: '1000' })]],
    ]);
    const mark = markInventoryToUsdt({
      balances: new Map([
        ['USDT', D('100')],
        ['ETH', D('1')],
      ]),
      booksBySymbol: books,
      rules: new Map([['ETH/USDT', rule({ amountStep: D('0.0001') })]]),
      feeRate: D('0'),
      at: 0,
      maxAgeMs: 0,
    });
    expect(mark.navUsd.toFixed()).toBe('200');
    const drawdown = computeMaxDrawdown([D('100'), D('120'), D('90'), D('110')]);
    expect(drawdown.maxDrawdownUsd.toFixed()).toBe('30');
    expect(drawdown.maxDrawdownBps.toFixed()).toBe('2500');
    expect(drawdown.peakIndex).toBe(1);
    expect(drawdown.troughIndex).toBe(2);
  });
});

describe('signal gate and lifecycle execution', () => {
  it('shows that a sub-fee gross triangle is not a signal', () => {
    const books = ethBtcBooks({ at: 0, crossBid: '0.02' });
    const scan = scanTriangleUpperBound({
      direction: direction('ETH_BTC:forward'),
      booksBySymbol: books,
      window: { start: 0, end: 0 },
      sampleMs: 250,
      latencyMs: 250,
      maxAgeMs: 5000,
      feeFloorBps: D('59.88008'),
    });
    expect(scan.maxGrossBps?.toFixed()).toBe('0');
    expect(scan.signalSamples).toBe(0);
  });

  it('detects a gross signal above the fee floor and respects depth', () => {
    const books = ethBtcBooks({ at: 0, crossBid: '0.0202' });
    const scan = scanTriangleUpperBound({
      direction: direction('ETH_BTC:forward'),
      booksBySymbol: books,
      window: { start: 0, end: 0 },
      sampleMs: 250,
      latencyMs: 250,
      maxAgeMs: 5000,
      feeFloorBps: D('59.88008'),
    });
    expect(scan.maxGrossBps?.toFixed()).toBe('100');
    expect(scan.signalSamples).toBe(1);
    const depth = depthReturnBps({
      direction: direction('ETH_BTC:forward'),
      books: [books.get('ETH/USDT')![0]!, books.get('ETH/BTC')![0]!, books.get('BTC/USDT')![0]!],
      notionalUsd: D('100'),
    });
    expect(depth?.toFixed()).toBe('100');
  });

  it('runs a full inventory cycle only when the signal clears fees', () => {
    const times = [0, 250, 500, 750, 800];
    const books = new Map<string, TriangleBook[]>();
    for (const symbol of ['ETH/USDT', 'ETH/BTC', 'BTC/USDT']) books.set(symbol, []);
    for (const at of times) {
      const snapshot = ethBtcBooks({ at, crossBid: '0.0202' });
      for (const [symbol, stream] of snapshot) {
        const existing = books.get(symbol) ?? [];
        const next = stream[0]!;
        next.id = existing.length + 1;
        existing.push(next);
        books.set(symbol, existing);
      }
    }
    const summary = runInventoryLifecycle({
      direction: direction('ETH_BTC:forward'),
      booksBySymbol: books,
      rules: ethBtcRules(),
      window: { start: 0, end: 800 },
      options: {
        initialUsdt: D('1000'),
        desiredQuote: D('1000'),
        feeRatePerLeg: D('0.002'),
        latencyMs: 250,
        sampleMs: 250,
        maxAgeMs: 5000,
        minSignalBps: D('0'),
      },
    });
    expect(summary.cycles).toHaveLength(1);
    expect(summary.completedCycles).toBe(1);
    expect(summary.realizedPnlUsd.gt(0)).toBe(true);
    expect(summary.terminal.complete).toBe(false);
    const dust = summary.terminal.finalBalances.BTC;
    expect(dust).toBeDefined();
    expect(new Decimal(dust!).gt(0)).toBe(true);
    expect(new Decimal(dust!).lt(D('0.000001'))).toBe(true);
    expect(summary.buyHold.complete).toBe(true);
    expect(summary.buyHold.returnBps).not.toBeNull();
  });

  it('selects parameters on train and freezes them for test', () => {
    const trainTimes = [0, 250, 500, 750, 800];
    const testTimes = [900, 1250, 1500, 1700];
    const books = new Map<string, TriangleBook[]>();
    for (const symbol of ['ETH/USDT', 'ETH/BTC', 'BTC/USDT']) books.set(symbol, []);
    for (const at of trainTimes) {
      const snapshot = ethBtcBooks({ at, crossBid: '0.0202' });
      for (const [symbol, stream] of snapshot) {
        const existing = books.get(symbol) ?? [];
        const next = stream[0]!;
        next.id = existing.length + 1;
        existing.push(next);
        books.set(symbol, existing);
      }
    }
    for (const at of testTimes) {
      const snapshot = ethBtcBooks({ at, crossBid: '0.02' });
      for (const [symbol, stream] of snapshot) {
        const existing = books.get(symbol) ?? [];
        const next = stream[0]!;
        next.id = existing.length + 1;
        existing.push(next);
        books.set(symbol, existing);
      }
    }
    const result = runTrainTestLifecycle({
      direction: direction('ETH_BTC:forward'),
      booksBySymbol: books,
      rules: ethBtcRules(),
      trainWindow: { start: 0, end: 800 },
      testWindow: { start: 900, end: 1700 },
      initialUsdt: D('1000'),
      feeRatePerLeg: D('0'),
      latencyMs: 250,
      sampleMs: 250,
      maxAgeMs: 5000,
      parameterGrid: [
        { desiredQuote: D('100'), minSignalBps: D('0') },
        { desiredQuote: D('500'), minSignalBps: D('0') },
        { desiredQuote: D('1000'), minSignalBps: D('0') },
      ],
    });
    expect(result.selected).not.toBeNull();
    expect(result.testFrozen).toBe(true);
    expect(result.test).not.toBeNull();
    expect(result.test!.cycles).toHaveLength(0);
    expect(result.test!.realizedPnlUsd.toFixed()).toBe('0');
  });
});
