import { describe, expect, it } from 'vitest';
import {
  DEFAULT_CLIPS,
  DEFAULT_MIN_NET_BPS,
  STRICT_MIN_SPLIT_MS,
  computeCutoffAt,
  decideTestRecordAction,
  evaluateVerdict,
  selectTrainRun,
  summarizeSplit,
  type SelectionCandidate,
  type TestRecord,
} from '../replay-new-candidate-pool.js';

function split(input: {
  pnl: number;
  trades: number;
  durationMs?: number;
  unknown?: string[];
  directions?: number;
  buyHold?: number;
  complete?: boolean;
}): Record<string, any> {
  const duration = input.durationMs ?? STRICT_MIN_SPLIT_MS;
  const directions = input.directions ?? 2;
  return {
    startAt: 1_000,
    endAt: 1_000 + duration,
    triggerCount: 100,
    signals: 50,
    trades: Array.from({ length: input.trades }, (_, index) => ({
      at: 1_001 + index,
      partial: false,
      buyVenueId: index % directions === 0 ? 'gateio' : 'bitget',
      sellVenueId: index % directions === 0 ? 'bitget' : 'gateio',
    })),
    unknown: input.unknown ?? [],
    liquidation: { strategyPnlUsd: input.pnl, complete: input.complete ?? true },
    buyHold: {
      markToMarketPnlUsd: input.buyHold ?? 0,
      liquidationPnlUsd: input.buyHold ?? 0,
      complete: input.complete ?? true,
    },
    strategyVsBuyHoldLiquidationPnlUsd: input.pnl - (input.buyHold ?? 0),
    curve: { maxDrawdownUsd: 0.25, points: [{ at: 1_000, equityPnlUsd: 0, drawdownUsd: 0 }] },
    minimumBalances: {
      gateio: { minUsdtUsd: 5, minBaseQty: 0.1 },
      bitget: { minUsdtUsd: 5, minBaseQty: 0.1 },
    },
    cashConservation: { balanced: true },
    ...(input.trades > 0
      ? {
          directions: Object.fromEntries(
            Array.from({ length: directions }, (_, index) => [
              index === 0 ? 'gateio->bitget' : 'bitget->gateio',
              { actualTradeCount: input.trades, actualCashFlowUsd: input.pnl / directions },
            ]),
          ),
        }
      : {}),
    validity: { status: 'VALID' },
  };
}

function candidate(
  name: string,
  clipUsd: string,
  minNetBps: string,
  trainPnl: number,
  trades = 10,
): SelectionCandidate {
  return {
    name,
    clipUsd,
    minNetBps,
    path: `${name}.json`,
    error: null,
    train: split({ pnl: trainPnl, trades }),
  };
}

function passingInput() {
  return {
    mode: 'FINAL' as const,
    selected: true,
    replayError: null,
    train: split({ pnl: 1, trades: 60 }),
    test: split({ pnl: 0.5, trades: 60, buyHold: -0.1 }),
    continuous: split({ pnl: 1.5, trades: 120, buyHold: -0.2 }),
  };
}

describe('new candidate pool parameter selection', () => {
  it('uses exactly the requested clip and min-net grid', () => {
    expect([...DEFAULT_CLIPS]).toEqual(['3', '5']);
    expect([...DEFAULT_MIN_NET_BPS]).toEqual(['0', '1']);
  });

  it('splits a snapshot at the train fraction boundary', () => {
    expect(computeCutoffAt(1_000, 11_000, 0.7)).toBe(8_000);
    expect(() => computeCutoffAt(10, 1, 0.7)).toThrow('invalid snapshot');
  });

  it('selects on train PnL only and never reads a higher test PnL', () => {
    const lowerTrain = candidate('a', '5', '0', 1, 60);
    (lowerTrain as SelectionCandidate & { test: Record<string, any> }).test = split({
      pnl: 999,
      trades: 60,
    });
    const higherTrain = candidate('b', '3', '1', 2, 60);
    (higherTrain as SelectionCandidate & { test: Record<string, any> }).test = split({
      pnl: -999,
      trades: 60,
    });
    const selection = selectTrainRun([lowerTrain, higherTrain]);
    expect(selection.selected?.name).toBe('b');
    expect(selection.reason).toBe('MAX_TRAIN_LIQUIDATION_PNL_ONLY');
  });

  it('requires a sufficient, bidirectional and buy-hold-beating training sample', () => {
    expect(selectTrainRun([candidate('small', '5', '0', 1, 49)]).selected).toBeNull();
    const oneWay = candidate('one-way', '5', '0', 1, 60);
    oneWay.train!.directions = {
      'gateio->bitget': { actualTradeCount: 60 },
    };
    expect(selectTrainRun([oneWay]).selected).toBeNull();
    const underperforms = candidate('underperforms', '5', '0', 0.1, 60);
    underperforms.train!.buyHold!.liquidationPnlUsd = 0.2;
    underperforms.train!.strategyVsBuyHoldLiquidationPnlUsd = -0.1;
    expect(selectTrainRun([underperforms]).selected).toBeNull();
    const eligible = candidate('eligible', '5', '0', 1, 60);
    eligible.train!.buyHold!.liquidationPnlUsd = -0.1;
    eligible.train!.strategyVsBuyHoldLiquidationPnlUsd = 1.1;
    expect(selectTrainRun([eligible]).selected?.name).toBe('eligible');
  });

  it('counts only fully sized two-leg executions toward the strict sample', () => {
    const partial = candidate('partial', '5', '0', 1, 60);
    partial.train!.trades = partial.train!.trades.map((trade: Json, index: number) => ({
      ...trade,
      partial: index < 11,
    }));
    expect(selectTrainRun([partial]).selected).toBeNull();
    const partialDirections = candidate('partial-directions', '5', '0', 1, 60);
    partialDirections.train!.trades = partialDirections.train!.trades.map((trade: Json) => ({
      ...trade,
      buyVenueId: 'gateio',
      sellVenueId: 'bitget',
    }));
    expect(selectTrainRun([partialDirections]).selected).toBeNull();
    const valid = evaluateVerdict(passingInput());
    expect(valid.status).toBe('STRICT_POSITIVE_CANDIDATE');
    const partialTest = passingInput();
    partialTest.test.trades = partialTest.test.trades.map((trade: Json, index: number) => ({
      ...trade,
      partial: index < 11,
    }));
    expect(evaluateVerdict(partialTest).status).toBe('DIAGNOSTIC_ONLY');
  });

  it('rejects unknown or negative train runs before selection', () => {
    const unknown = candidate('unknown', '3', '0', 10);
    unknown.train!.unknown = ['residual_base'];
    const negative = candidate('negative', '3', '0', 10);
    negative.train!.minimumBalances?.gateio &&
      (negative.train!.minimumBalances.gateio.minUsdtUsd = -1);
    expect(selectTrainRun([unknown, negative])).toEqual({
      selected: null,
      eligibleCount: 0,
      reason: 'NO_ELIGIBLE_TRAIN_RUN',
    });
    const empty = candidate('empty-balances', '3', '0', 10, 60);
    empty.train!.minimumBalances = {};
    expect(selectTrainRun([empty]).selected).toBeNull();
    const partial = candidate('partial', '3', '0', 10, 60);
    partial.train!.trades = partial.train!.trades!.map(() => ({ partial: true }));
    expect(selectTrainRun([partial]).selected).toBeNull();
  });
});

describe('new candidate pool verdicts and frozen windows', () => {
  it('summarizes trades, duration and two-way evidence', () => {
    const summary = summarizeSplit(split({ pnl: 1, trades: 55 }), 'test');
    expect(summary.tradeCount).toBe(55);
    expect(summary.durationMs).toBe(STRICT_MIN_SPLIT_MS);
    expect(summary.actualDirectionCount).toBe(2);
    expect(summary.bidirectional).toBe(true);
  });

  it('marks unknown as failure', () => {
    const input = passingInput();
    input.test = split({ pnl: 0.5, trades: 60, unknown: ['residual_base'] });
    expect(evaluateVerdict(input).status).toBe('UNKNOWN');
  });

  it('keeps short samples in diagnostic-only status', () => {
    const input = passingInput();
    input.test = split({ pnl: 0.5, trades: 60, durationMs: STRICT_MIN_SPLIT_MS - 1 });
    expect(evaluateVerdict({ ...input, mode: 'DIAGNOSTIC' }).status).toBe('DIAGNOSTIC_ONLY');
  });

  it('returns strict positive only when every gate passes', () => {
    expect(evaluateVerdict(passingInput()).status).toBe('STRICT_POSITIVE_CANDIDATE');
    const weak = passingInput();
    weak.test = split({ pnl: 0.1, trades: 60, buyHold: 0.2 });
    expect(evaluateVerdict(weak).status).toBe('FAIL');
  });

  it('allows one frozen test per coin window and reuses only an exact match', () => {
    const record: TestRecord = {
      base: 'AAVE',
      symbol: 'AAVE/USDT',
      mode: 'DIAGNOSTIC',
      snapshotStartAt: 1_000,
      snapshotEndAt: 10_000,
      testStartAt: 7_000,
      testEndAt: 10_000,
      clipUsd: '5',
      minNetBps: '0',
      ok: true,
      outputPath: 'frozen.json',
      createdAt: '2026-12-02T00:00:00.000Z',
    };
    const request = { ...record } as Omit<TestRecord, 'ok' | 'outputPath' | 'createdAt'>;
    expect(decideTestRecordAction(record, request).action).toBe('reuse');
    expect(decideTestRecordAction(record, { ...request, clipUsd: '3' })).toEqual({
      action: 'reject',
      reason: 'TEST_WINDOW_ALREADY_EVALUATED',
    });
    expect(
      decideTestRecordAction(record, { ...request, snapshotStartAt: 10_001, testStartAt: 10_001 })
        .action,
    ).toBe('run');
  });
});
