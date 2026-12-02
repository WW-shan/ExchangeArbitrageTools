import { describe, expect, it } from 'vitest';
import { Decimal } from '@arb/core';
import {
  createBasisLedger,
  executeBasisEntry,
  executeBasisExit,
  matchedBaseStep,
  markBasisLedger,
  planMatchedBaseQuantity,
  positionLiquidationPnl,
  replayBasisStrategy,
  runBuyHold,
  selectBasisPair,
  walkPerpBuyAsks,
  walkPerpSellBids,
  type BasisBook,
  type BasisLevel,
  type BasisMarketSpec,
} from '../lib/basis-lifecycle.js';

const D = (value: string | number): Decimal => new Decimal(value);

function spec(overrides: Partial<BasisMarketSpec> = {}): BasisMarketSpec {
  return {
    spotAmountStep: D('0.001'),
    spotMinAmount: D('0.001'),
    spotMinCostUsd: D('1'),
    perpAmountStep: D('1'),
    perpMinAmount: D('1'),
    perpMinCostUsd: null,
    perpContractSize: D('10'),
    spotTakerBps: D('10'),
    perpTakerBps: D('5'),
    ...overrides,
  };
}

function level(price: string, amount: string): BasisLevel {
  return { price: D(price), amount: D(amount) };
}

function book(at: number, bids: BasisLevel[], asks: BasisLevel[]): BasisBook {
  return { at, bids, asks };
}

function carryBooks() {
  return {
    entrySpot: book(1_000, [level('99.9', '100')], [level('100', '100')]),
    entryPerp: book(1_000, [level('101', '10')], [level('100.9', '10')]),
    exitSpot: book(2_000, [level('100.2', '100')], [level('100.3', '100')]),
    exitPerp: book(2_000, [level('100', '10')], [level('100.1', '10')]),
  };
}

function reverseBooks() {
  return {
    entrySpot: book(1_000, [level('100.2', '100')], [level('100.3', '100')]),
    entryPerp: book(1_000, [level('100', '10')], [level('100.1', '10')]),
    exitSpot: book(2_000, [level('99.9', '100')], [level('100', '100')]),
    exitPerp: book(2_000, [level('101', '10')], [level('100.9', '10')]),
  };
}

describe('Gate perpetual contract units', () => {
  it('multiplies raw contract amounts by contract size before computing base and quote', () => {
    const gateSpec = spec({
      spotAmountStep: D('0.1'),
      spotMinAmount: D('1'),
      spotMinCostUsd: D('3'),
      perpAmountStep: D('1'),
      perpMinAmount: D('1'),
      perpContractSize: D('1000'),
      spotTakerBps: D('20'),
      perpTakerBps: D('7.5'),
    });
    const sell = walkPerpSellBids([level('0.001', '2')], D('2'), D('1000'));
    expect(sell.ok).toBe(true);
    expect(sell.contracts.toFixed()).toBe('2');
    expect(sell.baseAmount.toFixed()).toBe('2000');
    expect(sell.quoteAmount.toFixed()).toBe('2');
    const buy = walkPerpBuyAsks([level('0.0009', '3')], D('3'), D('1000'));
    expect(buy.ok).toBe(true);
    expect(buy.baseAmount.toFixed()).toBe('3000');
    expect(buy.quoteAmount.toFixed()).toBe('2.7');
    expect(matchedBaseStep(gateSpec).toFixed()).toBe('1000');
    expect(
      planMatchedBaseQuantity({
        targetNotionalUsd: D('20'),
        referencePrice: D('0.001'),
        spec: gateSpec,
      })?.toFixed(),
    ).toBe('20000');
    expect(
      planMatchedBaseQuantity({
        targetNotionalUsd: D('3.5'),
        referencePrice: D('0.001'),
        spec: gateSpec,
      })?.toFixed(),
    ).toBe('3000');
  });
  it('does not accept fractional contract steps', () => {
    const gateSpec = spec({
      spotAmountStep: D('0.1'),
      perpAmountStep: D('1'),
      perpContractSize: D('1000'),
    });
    const ledger = createBasisLedger({ usdt: '1000' });
    const result = executeBasisEntry({
      side: 'carry',
      baseQty: D('1500'),
      spotBook: book(1_000, [], [level('0.001', '10_000')]),
      perpBook: book(1_000, [level('0.001', '10')], []),
      spec: gateSpec,
      ledger,
      at: 1_000,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain('perp_amount_step');
  });

  it('rejects crossed books instead of treating them as executable liquidity', () => {
    const pair = selectBasisPair(
      [book(1_000, [level('99.9', '100')], [level('100', '100')])],
      [book(1_000, [level('102', '10')], [level('101.9', '10')])],
      1_000,
      5_000,
      1_000,
    );
    expect(pair.ok).toBe(false);
    if (!pair.ok) expect(pair.reason).toBe('perp_book_crossed');
  });
});

describe('four-leg coin cash ledger', () => {
  it('conserves cash exactly for spot buy plus perp short and its exit', () => {
    const books = carryBooks();
    const ledger = createBasisLedger({ usdt: '5000' });
    const entry = executeBasisEntry({
      side: 'carry',
      baseQty: D('10'),
      spotBook: books.entrySpot,
      perpBook: books.entryPerp,
      spec: spec(),
      ledger,
      at: 1_000,
    });
    expect(entry.ok).toBe(true);
    if (!entry.ok) return;
    expect(entry.position.contracts.toFixed()).toBe('1');
    expect(ledger.spotBase.toFixed()).toBe('10');
    expect(ledger.perpBase.toFixed()).toBe('-10');
    const exit = executeBasisExit({
      position: entry.position,
      spotBook: books.exitSpot,
      perpBook: books.exitPerp,
      spec: spec(),
      ledger,
      at: 2_000,
      reason: 'convergence',
    });
    expect(exit.ok).toBe(true);
    if (!exit.ok) return;
    expect(exit.trade.netPnlUsd.toFixed()).toBe('7.9925');
    expect(exit.trade.feesUsd.toFixed()).toBe('3.0075');
    expect(exit.trade.grossPnlUsd.toFixed()).toBe('11');
    expect(ledger.usdt.minus('5000').toFixed()).toBe(exit.trade.netPnlUsd.toFixed());
    expect(ledger.spotBase.toFixed()).toBe('0');
    expect(ledger.perpBase.toFixed()).toBe('0');
    expect(ledger.minimumUsdt.gte(0)).toBe(true);
    expect(ledger.minimumSpotBase.gte(0)).toBe(true);
    expect(exit.trade.legs).toHaveLength(4);
  });
  it('conserves cash exactly for reverse spot sell plus perp long and its exit', () => {
    const books = reverseBooks();
    const ledger = createBasisLedger({ usdt: '5000', spotBase: '10' });
    const entry = executeBasisEntry({
      side: 'reverse',
      baseQty: D('10'),
      spotBook: books.entrySpot,
      perpBook: books.entryPerp,
      spec: spec(),
      ledger,
      at: 1_000,
    });
    expect(entry.ok).toBe(true);
    if (!entry.ok) return;
    expect(ledger.spotBase.toFixed()).toBe('0');
    expect(ledger.perpBase.toFixed()).toBe('10');
    const exit = executeBasisExit({
      position: entry.position,
      spotBook: books.exitSpot,
      perpBook: books.exitPerp,
      spec: spec(),
      ledger,
      at: 2_000,
      reason: 'convergence',
    });
    expect(exit.ok).toBe(true);
    if (!exit.ok) return;
    expect(exit.trade.netPnlUsd.toFixed()).toBe('7.9925');
    expect(exit.trade.feesUsd.toFixed()).toBe('3.0075');
    expect(ledger.usdt.minus('5000').toFixed()).toBe(exit.trade.netPnlUsd.toFixed());
    expect(ledger.spotBase.toFixed()).toBe('10');
    expect(ledger.perpBase.toFixed()).toBe('0');
  });

  it('rejects a reverse entry without spot inventory and leaves the ledger untouched', () => {
    const books = reverseBooks();
    const ledger = createBasisLedger({ usdt: '5000' });
    const entry = executeBasisEntry({
      side: 'reverse',
      baseQty: D('10'),
      spotBook: books.entrySpot,
      perpBook: books.entryPerp,
      spec: spec(),
      ledger,
      at: 1_000,
    });
    expect(entry.ok).toBe(false);
    if (!entry.ok) expect(entry.reason).toContain('spot_inventory');
    expect(ledger.usdt.toFixed()).toBe('5000');
    expect(ledger.spotBase.toFixed()).toBe('0');
    expect(ledger.perpBase.toFixed()).toBe('0');
  });
});

describe('precision, minimum notional and independent depth', () => {
  it('enforces spot minimum notional before touching the ledger', () => {
    const ledger = createBasisLedger({ usdt: '5000' });
    const result = executeBasisEntry({
      side: 'carry',
      baseQty: D('1'),
      spotBook: book(1_000, [], [level('100', '10')]),
      perpBook: book(1_000, [level('101', '1')], []),
      spec: spec({ perpContractSize: D('1'), spotMinCostUsd: D('200') }),
      ledger,
      at: 1_000,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain('spot_min_cost');
    expect(ledger.usdt.toFixed()).toBe('5000');
  });
  it('enforces minimum contracts and independently checks perpetual depth', () => {
    const ledger = createBasisLedger({ usdt: '5000' });
    const tiny = executeBasisEntry({
      side: 'carry',
      baseQty: D('10'),
      spotBook: book(1_000, [], [level('100', '10')]),
      perpBook: book(1_000, [level('101', '10')], []),
      spec: spec({ perpMinAmount: D('2') }),
      ledger,
      at: 1_000,
    });
    expect(tiny.ok).toBe(false);
    if (!tiny.ok) expect(tiny.reason).toContain('perp_min_amount');

    const thin = executeBasisEntry({
      side: 'carry',
      baseQty: D('10'),
      spotBook: book(1_000, [], [level('100', '100')]),
      perpBook: book(1_000, [level('101', '0.5')], []),
      spec: spec(),
      ledger,
      at: 1_000,
    });
    expect(thin.ok).toBe(false);
    if (!thin.ok) expect(thin.reason).toContain('perp_depth');
    expect(ledger.usdt.toFixed()).toBe('5000');
  });
});

describe('full-depth liquidation marks', () => {
  it('walks every spot and perpetual level and returns UNKNOWN on insufficient depth', () => {
    const books = carryBooks();
    const ledger = createBasisLedger({ usdt: '5000' });
    const entry = executeBasisEntry({
      side: 'carry',
      baseQty: D('10'),
      spotBook: books.entrySpot,
      perpBook: books.entryPerp,
      spec: spec(),
      ledger,
      at: 1_000,
    });
    expect(entry.ok).toBe(true);
    if (!entry.ok) return;

    const mark = markBasisLedger({
      ledger,
      spotBook: book(2_000, [level('100.2', '4'), level('100.1', '6')], []),
      perpBook: book(2_000, [], [level('100.1', '1')]),
      spec: spec(),
    });
    expect(mark.status).toBe('OK');
    if (mark.status === 'OK') {
      const spotProceeds = D('4').mul('100.2').plus(D('6').mul('100.1'));
      const spotNet = spotProceeds.minus(spotProceeds.mul('0.001'));
      const perpCost = D('1').mul('10').mul('100.1');
      const perpNet = perpCost.neg().minus(perpCost.mul('0.0005'));
      expect(mark.equityUsd?.toFixed()).toBe(ledger.usdt.plus(spotNet).plus(perpNet).toFixed());
      expect(mark.complete).toBe(true);
    }

    const unknown = markBasisLedger({
      ledger,
      spotBook: book(2_000, [level('100.2', '10')], []),
      perpBook: book(2_000, [], [level('100.1', '0.5')]),
      spec: spec(),
    });
    expect(unknown.status).toBe('UNKNOWN');
    expect(unknown.reason).toContain('perp_depth');

    const positionMark = positionLiquidationPnl({
      position: entry.position,
      spotBook: book(2_000, [level('100.2', '10')], []),
      perpBook: book(2_000, [], [level('100.1', '1')]),
      spec: spec(),
    });
    expect(positionMark.ok).toBe(true);
    if (positionMark.ok) expect(positionMark.pnlUsd.toFixed()).toBe('7.9925');
  });
});

describe('buy-hold benchmark', () => {
  it('marks the initial spot inventory continuously and includes the full drawdown', () => {
    const holdSpec = spec({
      spotAmountStep: D('1'),
      spotMinAmount: D('1'),
      spotMinCostUsd: D('1'),
      spotTakerBps: D('0'),
      perpTakerBps: D('0'),
    });
    const result = runBuyHold({
      spotBooks: [
        book(0, [level('99', '10')], [level('100', '10')]),
        book(1_000, [level('90', '10')], [level('91', '10')]),
        book(2_000, [level('110', '10')], [level('111', '10')]),
      ],
      spec: holdSpec,
      ledger: createBasisLedger({ usdt: '0', spotBase: '1' }),
      startAt: 0,
      endAt: 2_000,
      maxAgeMs: 5_000,
      intervalMs: 1_000,
    });
    expect(result.initialEquityUsd?.toFixed()).toBe('99');
    expect(result.finalEquityUsd?.toFixed()).toBe('110');
    expect(result.pnlUsd?.toFixed()).toBe('11');
    expect(result.maxDrawdownUsd.toFixed()).toBe('9');
    expect(result.unknownEventCount).toBe(0);
  });
});

describe('event-driven replay exits', () => {
  it('holds until the executable basis converges instead of reversing after a fixed 500 ms', () => {
    const replaySpec = spec({
      spotAmountStep: D('1'),
      spotMinAmount: D('1'),
      spotMinCostUsd: D('1'),
      perpAmountStep: D('1'),
      perpMinAmount: D('1'),
      perpContractSize: D('1'),
      spotTakerBps: D('0'),
      perpTakerBps: D('0'),
    });
    const spotBooks = [
      book(0, [level('99.9', '100')], [level('100', '100')]),
      book(250, [level('99.9', '100')], [level('100', '100')]),
      book(500, [level('100', '100')], [level('100.1', '100')]),
      book(5_000, [level('100', '100')], [level('100.1', '100')]),
    ];
    const perpBooks = [
      book(0, [level('102', '10')], [level('102.1', '10')]),
      book(250, [level('102', '10')], [level('102.1', '10')]),
      book(500, [level('100.8', '10')], [level('100.9', '10')]),
      book(5_000, [level('99.6', '10')], [level('99.7', '10')]),
    ];
    const result = replayBasisStrategy({
      spotBooks,
      perpBooks,
      spec: replaySpec,
      params: {
        entryBps: D('50'),
        exitBps: D('0'),
        stopLossBps: D('1000'),
        maxHoldMs: 60_000,
        targetNotionalUsd: D('100'),
      },
      ledger: createBasisLedger({ usdt: '1000' }),
      startAt: 0,
      endAt: 5_500,
      latencyMs: 250,
      maxAgeMs: 5_000,
      maxSkewMs: 1_000,
      intervalMs: 250,
      sideMode: 'carry',
    });
    expect(result.trades).toHaveLength(1);
    expect(result.trades[0]?.openedAt).toBe(250);
    expect(result.trades[0]?.closedAt).toBe(5_250);
    expect(result.trades[0]?.exitReason).toBe('convergence');
    expect(result.unknownEvents).toHaveLength(0);
  });
  it('exits on max hold when the basis never converges', () => {
    const replaySpec = spec({
      spotAmountStep: D('1'),
      spotMinAmount: D('1'),
      spotMinCostUsd: D('1'),
      perpAmountStep: D('1'),
      perpMinAmount: D('1'),
      perpContractSize: D('1'),
      spotTakerBps: D('0'),
      perpTakerBps: D('0'),
    });
    const spotBooks = Array.from({ length: 41 }, (_, index) =>
      book(index * 250, [level('99.9', '100')], [level('100', '100')]),
    );
    const perpBooks = Array.from({ length: 41 }, (_, index) =>
      book(index * 250, [level('102', '10')], [level('102.1', '10')]),
    );
    const result = replayBasisStrategy({
      spotBooks,
      perpBooks,
      spec: replaySpec,
      params: {
        entryBps: D('50'),
        exitBps: D('0'),
        stopLossBps: D('1000'),
        maxHoldMs: 5_000,
        targetNotionalUsd: D('100'),
      },
      ledger: createBasisLedger({ usdt: '1000' }),
      startAt: 0,
      endAt: 5_500,
      latencyMs: 250,
      maxAgeMs: 5_000,
      maxSkewMs: 1_000,
      intervalMs: 250,
      sideMode: 'carry',
    });
    expect(result.trades).toHaveLength(1);
    expect(result.trades[0]?.exitReason).toBe('max_hold');
    expect(result.trades[0]?.closedAt).toBeGreaterThan(5_000);
  });
});
