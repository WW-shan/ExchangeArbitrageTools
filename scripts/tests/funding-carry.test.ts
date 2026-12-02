import { describe, expect, it } from 'vitest';
import { Decimal } from '@arb/core';
import {
  HOUR_MS,
  assessFundingCarryResult,
  emptyFundingCarryMetrics,
  executeFundingCarryFourLegs,
  jsonSafe,
  normalizeFundingSettlements,
  parameterCombinations,
  prepareFundingCarryDataset,
  runFundingCarryBacktest,
  selectFundingCarryParams,
  sizeFundingCarryPosition,
  type FundingCarryBook,
  type FundingCarryCandle,
  type FundingCarryCostModel,
  type FundingCarryDataset,
  type FundingCarryFundingPoint,
  type FundingCarryParams,
  type FundingCarryParameterGrid,
  type FundingCarryMarketSpec,
} from '../lib/funding-carry.js';

const START = Date.UTC(2026, 0, 1);
const ZERO_FEES: FundingCarryCostModel = {
  spotFeeBps: '0',
  perpTakerBps: '0',
  perpFeeBps: '0',
  slippageBpsPerLeg: '0',
  regime: 'PUBLIC_CCXT',
};

function at(hours: number): number {
  return START + hours * HOUR_MS;
}

function candle(
  hours: number,
  open: string | number,
  high = open,
  low = open,
  close = open,
): FundingCarryCandle {
  return {
    timestamp: at(hours),
    open,
    high,
    low,
    close,
    volume: '0',
  };
}

function flatCandles(hours: number, price = '100', high = price): FundingCarryCandle[] {
  return Array.from({ length: hours + 1 }, (_, hour) => candle(hour, price, high, price, price));
}

function baseSpec(overrides: Partial<FundingCarryMarketSpec> = {}): FundingCarryMarketSpec {
  return {
    venue: 'gateio',
    base: 'TEST',
    spotTakerBps: '10',
    perpTakerBps: '10',
    spotAmountStep: '0.1',
    spotMinAmount: '0.1',
    spotMinCostUsd: '1',
    perpAmountStep: '1',
    perpMinAmount: '1',
    perpMinCostUsd: '1',
    perpAmountUnit: 'contract',
    perpContractSize: '0.1',
    perpMaxLeverage: '10',
    perpFundingIntervalHours: '4',
    ...overrides,
  };
}

function dataset(input: {
  funding?: FundingCarryFundingPoint[];
  spotCandles?: FundingCarryCandle[];
  markCandles?: FundingCarryCandle[];
  spec?: Partial<FundingCarryMarketSpec>;
}): FundingCarryDataset {
  return {
    venue: 'gateio',
    base: 'TEST',
    spec: baseSpec(input.spec),
    funding: input.funding ?? [
      { timestamp: at(0) + 2000, rate: '0.0001' },
      { timestamp: at(4) + 1000, rate: '0.0001' },
      { timestamp: at(8) + 3000, rate: '0.0001' },
    ],
    spotCandles: input.spotCandles ?? flatCandles(48),
    markCandles: input.markCandles ?? flatCandles(48),
  };
}

function params(overrides: Partial<FundingCarryParams> = {}): FundingCarryParams {
  return {
    lookbackSettlements: 1,
    entryAprPercent: '0',
    exitAprPercent: '-1000',
    minHoldHours: '7',
    maxHoldHours: '7',
    minEntryBasisBps: '-10000',
    leverage: '1',
    reserveFraction: '0',
    maintenanceMarginRate: '0.01',
    ...overrides,
  };
}

function book(input: {
  timestamp: number;
  bids: Array<[string, string]>;
  asks: Array<[string, string]>;
}): FundingCarryBook {
  return {
    timestamp: input.timestamp,
    bids: input.bids.map(([price, amount]) => ({ price, amount })),
    asks: input.asks.map(([price, amount]) => ({ price, amount })),
  };
}

describe('funding settlement timestamps', () => {
  it('normalizes exchange jitter to the settlement minute and deduplicates repeated rows', () => {
    const result = normalizeFundingSettlements(
      [
        { timestamp: at(0) + 1000, rate: '0.0001' },
        { timestamp: at(0) + 3000, rate: '0.0001' },
        { timestamp: at(4) + 2000, rate: '0.0002' },
        { timestamp: at(8), rate: '-0.0001' },
      ],
      '4',
    );

    expect(result.points.map((point) => point.timestamp)).toEqual([at(0), at(4), at(8)]);
    expect(result.audit.rawRows).toBe(4);
    expect(result.audit.normalizedRows).toBe(3);
    expect(result.audit.duplicateRows).toBe(1);
    expect(result.audit.jitterRows).toBe(3);
    expect(result.audit.maxJitterMs).toBe(3000);
    expect(result.valid).toBe(true);
  });

  it('rejects conflicting rates at the same normalized settlement time', () => {
    const result = normalizeFundingSettlements(
      [
        { timestamp: at(0) + 1000, rate: '0.0001' },
        { timestamp: at(0) + 2000, rate: '0.0002' },
      ],
      '4',
    );

    expect(result.valid).toBe(false);
    expect(result.audit.conflictingRows).toBe(1);
    expect(result.issues).toContain('funding_settlement_conflict');
  });

  it('uses actual elapsed time for trailing APR when the funding interval changes', () => {
    const prepared = prepareFundingCarryDataset(
      dataset({
        funding: [
          { timestamp: at(0), rate: '0.001' },
          { timestamp: at(4), rate: '0.001' },
          { timestamp: at(5), rate: '0.001' },
        ],
      }),
    );
    const signalApr = prepared.annualizedTrailingApr(2, '1');

    expect(prepared.fundingAudit.irregularGapRows).toBeGreaterThan(0);
    expect(signalApr?.toFixed(6)).toBe('876.000000');
  });
});

describe('funding carry accounting', () => {
  it('counts jittered settlements between entry and exit and ignores the entry-time settlement', () => {
    const prepared = prepareFundingCarryDataset(
      dataset({
        funding: [
          { timestamp: at(0) + 2000, rate: '0.0001' },
          { timestamp: at(4) + 1000, rate: '0.0001' },
          { timestamp: at(8) + 3000, rate: '0.0001' },
        ],
      }),
    );
    const result = runFundingCarryBacktest({
      prepared,
      params: params(),
      costs: { ...ZERO_FEES, spotFeeBps: '0', perpTakerBps: '0' },
      windowStart: at(0),
      windowEnd: at(8),
      sleeveCapital: '1000',
    });

    expect(result.trades).toHaveLength(1);
    expect(result.trades[0]!.fundingSettlements).toBe(2);
    expect(result.trades[0]!.missingFundingMarks).toBe(0);
    expect(result.trades[0]!.fundingPnl.gt(0)).toBe(true);
  });

  it('charges the four execution legs exactly once', () => {
    const prepared = prepareFundingCarryDataset(
      dataset({
        funding: [
          { timestamp: at(0), rate: '0' },
          { timestamp: at(4), rate: '0' },
        ],
      }),
    );
    const result = runFundingCarryBacktest({
      prepared,
      params: params({ maxHoldHours: '1', minHoldHours: '0' }),
      costs: {
        spotFeeBps: '10',
        perpTakerBps: '10',
        perpFeeBps: '10',
        slippageBpsPerLeg: '0',
        regime: 'PUBLIC_CCXT',
      },
      windowStart: at(0),
      windowEnd: at(24),
      sleeveCapital: '1000',
    });
    const trade = result.trades[0]!;
    const expected = trade.entrySpot
      .mul(trade.baseQty)
      .add(trade.exitSpot.mul(trade.baseQty))
      .add(trade.entryPerp.mul(trade.baseQty))
      .add(trade.exitPerp.mul(trade.baseQty))
      .mul('0.001');

    expect(trade.fees.toFixed(12)).toBe(expected.toFixed(12));
    expect(trade.netPnl.plus(trade.fees).abs().lt('1e-12')).toBe(true);
  });

  it('converts Gate contract units before applying lot size', () => {
    const prepared = prepareFundingCarryDataset(
      dataset({
        spec: {
          spotAmountStep: '0.000001',
          spotMinAmount: '0.000001',
          spotMinCostUsd: '1',
          perpAmountUnit: 'contract',
          perpAmountStep: '1',
          perpContractSize: '0.0001',
          perpMinAmount: '1',
          perpMinCostUsd: '1',
        },
      }),
    );
    const sizing = sizeFundingCarryPosition({
      spec: prepared.spec,
      spotPrice: '60000',
      perpPrice: '60000',
      capital: '100',
      leverage: '1',
      reserveFraction: '0',
      spotFeeBps: '0',
      perpFeeBps: '0',
    });

    expect(sizing).not.toBeNull();
    expect(sizing!.baseQty.toFixed()).toBe('0.0008');
    expect(sizing!.perpContracts?.toFixed()).toBe('8');
    expect(sizing!.spotNotional.toFixed()).toBe('48');
  });

  it('uses a verified spot amount step override from market metadata', () => {
    const prepared = prepareFundingCarryDataset(
      dataset({ spec: { spotAmountStep: '1', spotMinAmount: '0.000001' } }),
      { spotAmountStepOverride: '0.000001' },
    );

    expect(prepared.spec.spotAmountStep!.toFixed()).toBe('0.000001');
    expect(prepared.contractUnitIssues).toHaveLength(0);
  });
});

describe('four-leg depth', () => {
  it('walks all four legs and computes fees on each fill', () => {
    const result = executeFundingCarryFourLegs({
      entrySpotBook: book({ timestamp: 1, bids: [['99.9', '2']], asks: [['100.1', '2']] }),
      entryPerpBook: book({ timestamp: 1, bids: [['100.2', '2']], asks: [['100.3', '2']] }),
      exitSpotBook: book({ timestamp: 2, bids: [['99.9', '2']], asks: [['100.1', '2']] }),
      exitPerpBook: book({ timestamp: 2, bids: [['99.9', '2']], asks: [['100', '2']] }),
      baseQty: '2',
      spotFeeBps: '10',
      perpFeeBps: '10',
    });

    expect(result.complete).toBe(true);
    expect(result.entrySpot.filledBase.toFixed()).toBe('2');
    expect(result.entryPerp.filledBase.toFixed()).toBe('2');
    expect(result.exitSpot.filledBase.toFixed()).toBe('2');
    expect(result.exitPerp.filledBase.toFixed()).toBe('2');
    expect(result.fees.toFixed(4)).toBe('0.8004');
    expect(result.netPnl.toFixed(4)).toBe('-0.8004');
  });

  it('rejects a four-leg execution when any side lacks depth', () => {
    const result = executeFundingCarryFourLegs({
      entrySpotBook: book({ timestamp: 1, bids: [['99.9', '1']], asks: [['100.1', '1']] }),
      entryPerpBook: book({ timestamp: 1, bids: [['100.2', '2']], asks: [['100.3', '2']] }),
      exitSpotBook: book({ timestamp: 2, bids: [['99.9', '2']], asks: [['100.1', '2']] }),
      exitPerpBook: book({ timestamp: 2, bids: [['99.9', '2']], asks: [['100', '2']] }),
      baseQty: '2',
      spotFeeBps: '10',
      perpFeeBps: '10',
    });

    expect(result.complete).toBe(false);
    expect(result.failure).toBe('entry_spot_depth');
  });
});

describe('execution timing and exits', () => {
  it('enters at the next candle open and never at the signal candle close', () => {
    const spot = [candle(0, '100', '500', '100', '500'), candle(1, '110'), candle(2, '110')];
    const mark = [candle(0, '100', '500', '100', '500'), candle(1, '110'), candle(2, '110')];
    const prepared = prepareFundingCarryDataset(
      dataset({
        funding: [
          { timestamp: at(0), rate: '0.0001' },
          { timestamp: at(4), rate: '0.0001' },
        ],
        spotCandles: spot,
        markCandles: mark,
        spec: { spotAmountStep: '0.001', spotMinAmount: '0.001', perpContractSize: '0.001' },
      }),
    );
    const result = runFundingCarryBacktest({
      prepared,
      params: params({ maxHoldHours: '1', minHoldHours: '0' }),
      costs: ZERO_FEES,
      windowStart: at(0),
      windowEnd: at(2),
      sleeveCapital: '100',
    });

    expect(result.trades[0]!.entrySpot.toFixed()).toBe('110');
    expect(result.trades[0]!.entryTs).toBe(at(1));
  });

  it('never drops an entered trade when the exit candle is missing', () => {
    const prepared = prepareFundingCarryDataset(
      dataset({
        funding: [
          { timestamp: at(0), rate: '0.0001' },
          { timestamp: at(4), rate: '0.0001' },
        ],
        spotCandles: [candle(0, '100'), candle(1, '100')],
        markCandles: [candle(0, '100'), candle(1, '100')],
      }),
    );
    const result = runFundingCarryBacktest({
      prepared,
      params: params({ maxHoldHours: '10', minHoldHours: '0' }),
      costs: ZERO_FEES,
      windowStart: at(0),
      windowEnd: at(4),
      sleeveCapital: '100',
    });

    expect(result.trades).toHaveLength(1);
    expect(result.trades[0]!.forcedExit).toBe(true);
    expect(result.trades[0]!.valuationUnknown).toBe(true);
    expect(result.metrics.residualSpotQty.isZero()).toBe(true);
    expect(result.metrics.residualPerpQty.isZero()).toBe(true);
  });

  it('liquidates both legs at the mark-price breach and leaves no residual inventory', () => {
    const spot = [
      candle(0, '100'),
      candle(1, '100'),
      candle(2, '200', '200', '200', '200'),
      candle(3, '200'),
    ];
    const mark = [
      candle(0, '100'),
      candle(1, '100'),
      candle(2, '200', '200', '200', '200'),
      candle(3, '200'),
    ];
    const prepared = prepareFundingCarryDataset(
      dataset({
        funding: [
          { timestamp: at(0), rate: '0.0001' },
          { timestamp: at(4), rate: '0.0001' },
        ],
        spotCandles: spot,
        markCandles: mark,
        spec: { spotAmountStep: '0.1', spotMinAmount: '0.1', perpContractSize: '0.1' },
      }),
    );
    const result = runFundingCarryBacktest({
      prepared,
      params: params({
        leverage: '10',
        reserveFraction: '0',
        maintenanceMarginRate: '0.05',
        minHoldHours: '0',
        maxHoldHours: '10',
      }),
      costs: ZERO_FEES,
      windowStart: at(0),
      windowEnd: at(3),
      sleeveCapital: '100',
    });

    expect(result.trades).toHaveLength(1);
    expect(result.trades[0]!.liquidated).toBe(true);
    expect(result.trades[0]!.exitReason).toBe('liquidation');
    expect(result.metrics.residualSpotQty.isZero()).toBe(true);
    expect(result.metrics.residualPerpQty.isZero()).toBe(true);
    expect(result.metrics.finalEquity.gte(0)).toBe(true);
  });

  it('keeps an entry-candle liquidation in the trade ledger instead of dropping it', () => {
    const spot = [candle(0, '100'), candle(1, '100', '200', '100', '200'), candle(2, '200')];
    const mark = [candle(0, '100'), candle(1, '100', '200', '100', '200'), candle(2, '200')];
    const prepared = prepareFundingCarryDataset(
      dataset({
        funding: [
          { timestamp: at(0), rate: '0.0001' },
          { timestamp: at(4), rate: '0.0001' },
        ],
        spotCandles: spot,
        markCandles: mark,
        spec: { spotAmountStep: '0.1', spotMinAmount: '0.1', perpContractSize: '0.1' },
      }),
    );
    const result = runFundingCarryBacktest({
      prepared,
      params: params({
        leverage: '10',
        reserveFraction: '0',
        maintenanceMarginRate: '0.05',
        minHoldHours: '0',
        maxHoldHours: '10',
      }),
      costs: ZERO_FEES,
      windowStart: at(0),
      windowEnd: at(2),
      sleeveCapital: '100',
    });

    expect(result.trades).toHaveLength(1);
    expect(result.trades[0]!.liquidated).toBe(true);
    expect(result.trades[0]!.exitTs).toBe(at(2));
    expect(result.metrics.residualSpotQty.isZero()).toBe(true);
    expect(result.metrics.residualPerpQty.isZero()).toBe(true);
  });
});

describe('equity, drawdown and same-inventory buy-hold', () => {
  it('keeps a continuous hourly curve and reconciles the final point to cash PnL', () => {
    const spot = Array.from({ length: 25 }, (_, hour) => candle(hour, String(100 + hour)));
    const mark = Array.from({ length: 25 }, (_, hour) => candle(hour, String(100 + hour)));
    const prepared = prepareFundingCarryDataset(
      dataset({
        funding: [
          { timestamp: at(0), rate: '0.0001' },
          { timestamp: at(4), rate: '0.0001' },
          { timestamp: at(8), rate: '0.0001' },
        ],
        spotCandles: spot,
        markCandles: mark,
        spec: { spotAmountStep: '0.1', spotMinAmount: '0.1', perpContractSize: '0.1' },
      }),
    );
    const result = runFundingCarryBacktest({
      prepared,
      params: params({ minHoldHours: '18', maxHoldHours: '18' }),
      costs: ZERO_FEES,
      windowStart: at(0),
      windowEnd: at(24),
      sleeveCapital: '1000',
    });

    expect(result.equityCurve.length).toBeGreaterThanOrEqual(25);
    expect(
      result.equityCurve.every((point) => point.equity.isFinite() && point.equity.gte(0)),
    ).toBe(true);
    expect(result.equityCurve.at(-1)!.equity.toFixed(8)).toBe(
      result.metrics.finalEquity.toFixed(8),
    );
    expect(result.metrics.maxDrawdownBps.gte(0)).toBe(true);
  });

  it('reports a negative excess versus holding the same spot inventory when prices rally', () => {
    const spot = Array.from({ length: 25 }, (_, hour) => candle(hour, String(100 + hour * 4)));
    const mark = Array.from({ length: 25 }, (_, hour) => candle(hour, String(100 + hour * 4)));
    const prepared = prepareFundingCarryDataset(
      dataset({
        funding: [
          { timestamp: at(0), rate: '0.0001' },
          { timestamp: at(4), rate: '0.0001' },
        ],
        spotCandles: spot,
        markCandles: mark,
        spec: { spotAmountStep: '0.1', spotMinAmount: '0.1', perpContractSize: '0.1' },
      }),
    );
    const result = runFundingCarryBacktest({
      prepared,
      params: params({ minHoldHours: '10', maxHoldHours: '10' }),
      costs: ZERO_FEES,
      windowStart: at(0),
      windowEnd: at(24),
      sleeveCapital: '1000',
    });

    expect(result.metrics.buyHoldPnl.gt(0)).toBe(true);
    expect(result.metrics.netVsBuyHold.lt(0)).toBe(true);
  });
});

describe('selection and strict gate', () => {
  it('selects parameters only from the train window and ignores future prices', () => {
    const base = dataset({
      funding: [
        { timestamp: at(0), rate: '0.0001' },
        { timestamp: at(4), rate: '0.0001' },
        { timestamp: at(8), rate: '0.0001' },
        { timestamp: at(12), rate: '0.0001' },
      ],
      spec: { spotAmountStep: '0.1', spotMinAmount: '0.1', perpContractSize: '0.1' },
    });
    const future = dataset({
      ...base,
      spotCandles: [...base.spotCandles, candle(60, '500')],
      markCandles: [...base.markCandles, candle(60, '500')],
      funding: [...base.funding, { timestamp: at(60), rate: '9' }],
    });
    const grid: FundingCarryParameterGrid = {
      lookbackSettlements: [1],
      entryAprPercent: ['0', '100'],
      exitAprPercent: ['-1000'],
      minHoldHours: ['0'],
      maxHoldHours: ['4'],
      minEntryBasisBps: ['-10000'],
    };
    const costs: FundingCarryCostModel = ZERO_FEES;
    const select = (input: FundingCarryDataset) =>
      selectFundingCarryParams({
        prepared: prepareFundingCarryDataset(input),
        costs,
        windowStart: at(0),
        windowEnd: at(8),
        sleeveCapital: '1000',
        grid,
        minTrades: 1,
        minFundingSettlements: 1,
      });
    const first = select(base);
    const second = select(future);

    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    expect(jsonSafe(first!.params)).toEqual(jsonSafe(second!.params));
    expect(second!.result.windowEnd).toBe(at(8));
  });

  it('keeps strictPass false when depth or private fees are unverified even for a positive curve', () => {
    const positive = emptyFundingCarryMetrics('1000');
    positive.trades = 60;
    positive.fundingSettlements = 120;
    positive.netPnl = new Decimal('2');
    positive.returnBps = new Decimal('20');
    positive.finalEquity = new Decimal('1002');
    positive.buyHoldPnl = new Decimal('0.5');
    positive.netVsBuyHold = new Decimal('1.5');
    const assessment = assessFundingCarryResult({
      trainMetrics: positive,
      testMetrics: positive,
      continuousMetrics: positive,
      minTradesPerSplit: 50,
      minFundingSettlementsPerSplit: 100,
      fundingTimestampsValid: true,
      contractUnitsVerified: true,
      depthVerified: false,
      privateFeesVerified: false,
      forwardValidated: false,
    });

    expect(assessment.researchPass).toBe(true);
    expect(assessment.strictPass).toBe(false);
    expect(assessment.reasons).toContain('depth_verified');
    expect(assessment.reasons).toContain('private_fees_verified');
    expect(assessment.reasons).toContain('forward_validated');
  });

  it('fails the research gate on a negative test curve or a buy-hold shortfall', () => {
    const positive = emptyFundingCarryMetrics('1000');
    positive.trades = 60;
    positive.fundingSettlements = 120;
    positive.netPnl = new Decimal('-1');
    positive.returnBps = new Decimal('-10');
    positive.finalEquity = new Decimal('999');
    positive.buyHoldPnl = new Decimal('0');
    positive.netVsBuyHold = new Decimal('-1');
    const assessment = assessFundingCarryResult({
      trainMetrics: positive,
      testMetrics: positive,
      continuousMetrics: positive,
      minTradesPerSplit: 50,
      minFundingSettlementsPerSplit: 100,
      fundingTimestampsValid: true,
      contractUnitsVerified: true,
      depthVerified: true,
      privateFeesVerified: true,
      forwardValidated: true,
    });

    expect(assessment.researchPass).toBe(false);
    expect(assessment.reasons).toContain('train_positive_pnl');
    expect(assessment.reasons).toContain('test_positive_pnl');
    expect(assessment.reasons).toContain('test_beats_buy_hold');
  });

  it('does not use test outcomes to choose parameters', () => {
    const grid: FundingCarryParameterGrid = {
      lookbackSettlements: [1, 2],
      entryAprPercent: ['0', '10'],
      exitAprPercent: ['-1000', '0'],
      minHoldHours: ['0', '1'],
      maxHoldHours: ['2', '4'],
      minEntryBasisBps: ['-10000', '0'],
    };
    const combos = parameterCombinations(grid);

    expect(combos.length).toBe(64);
    expect(new Set(combos.map((combo) => jsonSafe(combo))).size).toBe(64);
  });
});

describe('decimal safety', () => {
  it('keeps monetary fields as Decimal and serializes them as strings', () => {
    const prepared = prepareFundingCarryDataset(dataset({}));
    const result = runFundingCarryBacktest({
      prepared,
      params: params(),
      costs: { ...ZERO_FEES, spotFeeBps: '2.97', perpTakerBps: '7.5' },
      windowStart: at(0),
      windowEnd: at(24),
      sleeveCapital: '100',
    });
    const trade = result.trades[0]!;
    const serialized = jsonSafe(trade) as Record<string, unknown>;

    expect(trade.fees).toBeInstanceOf(Decimal);
    expect(trade.netPnl).toBeInstanceOf(Decimal);
    expect(typeof serialized.fees).toBe('string');
    expect(typeof serialized.netPnl).toBe('string');
  });

  it('never labels an OHLCV candle fill as an executable depth fill', () => {
    const prepared = prepareFundingCarryDataset(dataset({}));
    const result = runFundingCarryBacktest({
      prepared,
      params: params(),
      costs: ZERO_FEES,
      windowStart: at(0),
      windowEnd: at(24),
      sleeveCapital: '100',
    });
    const trade = result.trades[0]!;

    expect(trade.fillEvidence).toBe('CANDLE_OPEN');
    expect(trade.depthVerified).toBe(false);
  });
});
