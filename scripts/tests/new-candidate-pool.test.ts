import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_CLIPS,
  DEFAULT_MIN_NET_BPS,
  STRICT_MIN_SPLIT_MS,
  computeCutoffAt,
  computeExecutionFingerprint,
  computeFixedReplayWindow,
  decideTestRecordAction,
  decideTestRecordHistoryAction,
  replayEngineSha256,
  evaluateVerdict,
  selectTrainRun,
  summarizeSplit,
  trainEvidenceIsUnknown,
  windowCoverageReasons,
  type Json,
  type SelectionCandidate,
  type TestRecord,
  type TestRecordRequest,
} from '../replay-new-candidate-pool.js';

function split(input: {
  pnl: number;
  trades: number;
  durationMs?: number;
  unknown?: string[];
  directions?: number;
  buyHold?: number;
  complete?: boolean;
  buyHoldUnknown?: string[];
  replayerDefects?: string[];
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
    replayerDefects: input.replayerDefects ?? [],
    liquidation: { strategyPnlUsd: input.pnl, complete: input.complete ?? true },
    buyHold: {
      markToMarketPnlUsd: input.buyHold ?? 0,
      liquidationPnlUsd: input.buyHold ?? 0,
      complete: input.complete ?? true,
      unknown: input.buyHoldUnknown ?? [],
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
    feeCurrencyVerified: true,
    assetIdentityVerified: true,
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

  it('uses one pre-registered window instead of deriving a cutoff from coin coverage', () => {
    const fixed = computeFixedReplayWindow(1_000, 11_000, 0.5);
    expect(fixed).toEqual({
      snapshotStartAt: 1_000,
      snapshotEndAt: 11_000,
      cutoffAt: 6_000,
      trainDurationMs: 5_000,
      testDurationMs: 5_000,
    });
    expect(
      windowCoverageReasons({ tickRows: 100, venueCount: 2 }, { tickRows: 0, venueCount: 0 }),
    ).toEqual(['TRAIN_WINDOW_HAS_NO_BOOK_TICKS', 'TRAIN_WINDOW_HAS_LESS_THAN_TWO_VENUES']);
  });

  it('does not classify missing train evidence as a market failure', () => {
    const complete = candidate('complete', '5', '0', 1, 60);
    expect(trainEvidenceIsUnknown([complete])).toBe(false);

    const unknown = candidate('unknown', '5', '0', 1, 60);
    unknown.train!.unknown = ['missing_final_mark:gateio'];
    expect(trainEvidenceIsUnknown([complete, unknown])).toBe(true);
    expect(trainEvidenceIsUnknown([{ ...complete, error: 'replay crashed' }])).toBe(true);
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

  it('does not launder replayer defects into a strict positive verdict', () => {
    const input = passingInput();
    input.test = split({
      pnl: 0.5,
      trades: 60,
      buyHold: -0.1,
      replayerDefects: ['missing_final_book:gateio'],
    });

    const verdict = evaluateVerdict(input);
    expect(verdict.checks.unknownFree).toBe(false);
    expect(verdict.checks.replayerDefectFree).toBe(false);
    expect(verdict.status).toBe('UNKNOWN');
    expect(verdict.reasons).toContain('REPLAYER_DEFECT_PRESENT');
  });

  it('keeps short samples in diagnostic-only status', () => {
    const input = passingInput();
    input.test = split({ pnl: 0.5, trades: 60, durationMs: STRICT_MIN_SPLIT_MS - 1 });
    expect(evaluateVerdict({ ...input, mode: 'DIAGNOSTIC' }).status).toBe('DIAGNOSTIC_ONLY');
  });

  it('fails closed when cross-venue asset identity is missing', () => {
    const verdict = evaluateVerdict({ ...passingInput(), assetIdentityVerified: false });
    expect(verdict.status).toBe('UNKNOWN');
    expect(verdict.strictPositive).toBe(false);
    expect(verdict.reasons).toContain('ASSET_IDENTITY_UNVERIFIED');
    expect(verdict.checks.assetIdentityVerified).toBe(false);
  });

  it('returns strict positive only when every gate passes', () => {
    expect(evaluateVerdict(passingInput()).status).toBe('STRICT_POSITIVE_CANDIDATE');
    const weak = passingInput();
    weak.test = split({ pnl: 0.1, trades: 60, buyHold: 0.2 });
    expect(evaluateVerdict(weak).status).toBe('FAIL');
  });

  it('requires complete buy-hold evidence and a verified fee model in every split', () => {
    const incompleteTest = passingInput();
    incompleteTest.test = split({ pnl: 0.5, trades: 60, buyHold: -0.1, complete: false });
    expect(evaluateVerdict(incompleteTest).status).toBe('UNKNOWN');

    const incompleteContinuous = passingInput();
    incompleteContinuous.continuous = split({
      pnl: 1.5,
      trades: 120,
      buyHold: -0.2,
      complete: false,
    });
    expect(evaluateVerdict(incompleteContinuous).status).toBe('UNKNOWN');

    const buyHoldUnknown = passingInput();
    buyHoldUnknown.continuous = split({
      pnl: 1.5,
      trades: 120,
      buyHold: -0.2,
      buyHoldUnknown: ['buyhold_missing_final_book'],
    });
    expect(evaluateVerdict(buyHoldUnknown).status).toBe('UNKNOWN');

    expect(evaluateVerdict({ ...passingInput(), feeCurrencyVerified: false }).status).toBe(
      'UNKNOWN',
    );

    const trainUnderperforms = passingInput();
    trainUnderperforms.train = split({ pnl: 1, trades: 60, buyHold: 2 });
    expect(evaluateVerdict(trainUnderperforms).status).toBe('FAIL');

    const continuousOneWay = passingInput();
    continuousOneWay.continuous = split({ pnl: 1.5, trades: 120, buyHold: -0.2, directions: 1 });
    expect(evaluateVerdict(continuousOneWay).status).toBe('FAIL');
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
      executionFingerprint: 'fingerprint-v2',
      frozenPayloadSha256: 'frozen-hash',
      ok: true,
      outputPath: 'frozen.json',
      createdAt: '2026-12-02T00:00:00.000Z',
    };
    const request = { ...record } as TestRecordRequest;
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

  it('fails closed instead of discarding unverifiable historical records', () => {
    const manifest = {
      version: 2,
      records: [
        {
          base: 'AAA',
          symbol: 'AAA/USDT',
          mode: 'FINAL',
          snapshotStartAt: 0,
          snapshotEndAt: 20,
          testStartAt: 10,
          testEndAt: 20,
          clipUsd: '5',
          minNetBps: '0',
          ok: true,
          outputPath: 'old.json',
          createdAt: '2026-12-02T00:00:00.000Z',
        },
      ],
    };
    const request: TestRecordRequest = {
      base: 'AAA',
      symbol: 'AAA/USDT',
      mode: 'FINAL',
      snapshotStartAt: 0,
      snapshotEndAt: 20,
      testStartAt: 10,
      testEndAt: 20,
      clipUsd: '5',
      minNetBps: '0',
      executionFingerprint: 'new-fingerprint',
    };
    expect(decideTestRecordAction(manifest.records[0] as TestRecord, request)).toEqual({
      action: 'reject',
      reason: 'TEST_RECORD_INCOMPATIBLE',
    });
  });

  it('checks every historical record rather than only the newest current-window record', () => {
    const previous: TestRecord = {
      base: 'AAA',
      symbol: 'AAA/USDT',
      mode: 'FINAL',
      snapshotStartAt: 0,
      snapshotEndAt: 20,
      testStartAt: 10,
      testEndAt: 20,
      clipUsd: '5',
      minNetBps: '0',
      executionFingerprint: 'fingerprint-v1',
      frozenPayloadSha256: 'frozen-hash',
      ok: true,
      outputPath: 'frozen.json',
      createdAt: '2026-12-02T00:00:00.000Z',
    };
    const later = {
      ...previous,
      snapshotStartAt: 30,
      snapshotEndAt: 50,
      testStartAt: 40,
      testEndAt: 50,
    };
    expect(
      decideTestRecordHistoryAction([later, previous], {
        ...previous,
        snapshotStartAt: 20,
        snapshotEndAt: 40,
        testStartAt: 15,
        testEndAt: 40,
      }),
    ).toEqual({ action: 'reject', reason: 'TEST_WINDOW_ALREADY_EVALUATED' });
  });

  it('rejects same-window reuse for old or changed execution fingerprints', () => {
    const record: TestRecord = {
      base: 'AAVE',
      symbol: 'AAVE/USDT',
      mode: 'FINAL',
      snapshotStartAt: 1_000,
      snapshotEndAt: 10_000,
      testStartAt: 7_000,
      testEndAt: 10_000,
      clipUsd: '5',
      minNetBps: '0',
      executionFingerprint: 'fingerprint-v2',
      frozenPayloadSha256: 'frozen-hash',
      ok: true,
      outputPath: 'frozen.json',
      createdAt: '2026-12-02T00:00:00.000Z',
    };
    const request = { ...record } as TestRecordRequest;
    expect(
      decideTestRecordAction(
        { ...record, executionFingerprint: undefined } as unknown as TestRecord,
        request,
      ),
    ).toEqual({ action: 'reject', reason: 'TEST_RECORD_INCOMPATIBLE' });
    expect(
      decideTestRecordAction(record, { ...request, executionFingerprint: 'fingerprint-v3' }),
    ).toEqual({ action: 'reject', reason: 'TEST_EXECUTION_FINGERPRINT_MISMATCH' });
  });

  it('rejects a new test window that overlaps any earlier evaluated test window', () => {
    const base: TestRecordRequest = {
      base: 'AAA',
      symbol: 'AAA/USDT',
      mode: 'FINAL',
      snapshotStartAt: 0,
      snapshotEndAt: 20,
      testStartAt: 10,
      testEndAt: 20,
      clipUsd: '5',
      minNetBps: '0',
      executionFingerprint: 'same-engine',
    };
    const previous: TestRecord = {
      ...base,
      frozenPayloadSha256: 'frozen-hash',
      ok: true,
      outputPath: 'frozen.json',
      createdAt: '2026-12-02T00:00:00.000Z',
    };
    expect(
      decideTestRecordAction(previous, {
        ...base,
        snapshotStartAt: 20,
        snapshotEndAt: 40,
        testStartAt: 15,
        testEndAt: 40,
      }),
    ).toEqual({ action: 'reject', reason: 'TEST_WINDOW_ALREADY_EVALUATED' });
  });

  it('changes the replay identity when the shared spot fee model changes', () => {
    const engineSources = [
      'scripts/replay-taker-inventory.ts',
      'scripts/lib/maker-queue.ts',
      'scripts/lib/taker-replay-audit.ts',
      'scripts/lib/taker-fill-budget.ts',
      'scripts/lib/tick-backtest.ts',
      'scripts/lib/spot-fee-model.ts',
      'scripts/lib/replay-asset-identity.ts',
      'packages/core/src/asset-identity.ts',
      'packages/core/src/market-units.ts',
      'packages/core/src/precision.ts',
      'packages/core/src/money.ts',
      'packages/core/src/types.ts',
    ];
    const expected = createHash('sha256');
    for (const source of engineSources) {
      const path = resolve(source);
      expected.update(path.replaceAll('\\', '/'));
      expected.update('\0');
      expected.update(readFileSync(path));
      expected.update('\0');
    }

    expect(replayEngineSha256()).toBe(expected.digest('hex'));
  });

  it('binds fees, capital, latency, depth, metadata and engine hashes into the fingerprint', () => {
    const input = {
      symbol: 'AAVE/USDT',
      venues: ['gateio', 'bitget'],
      fees: 'gateio=2.97,bitget=2',
      initialUsdt: '5',
      initialBaseUsd: '5',
      latencyMs: 250,
      maxBookAgeMs: 5_000,
      depth: 20,
      metadataSha256: 'metadata-a',
      feeEvidenceSha256: null,
      booksSha256: 'books-a',
      tradesSha256: 'trades-a',
      feeCurrencyPolicy: 'received_asset',
      engineSha256: 'engine-a',
    };
    const baseline = computeExecutionFingerprint(input);
    const variants = [
      { ...input, fees: 'gateio=0,bitget=2' },
      { ...input, initialUsdt: '6' },
      { ...input, initialBaseUsd: '6' },
      { ...input, latencyMs: 251 },
      { ...input, depth: 21 },
      { ...input, metadataSha256: 'metadata-b' },
      { ...input, feeEvidenceSha256: 'fee-b' },
      { ...input, booksSha256: 'books-b' },
      { ...input, tradesSha256: 'trades-b' },
      { ...input, feeCurrencyPolicy: 'unknown' },
      { ...input, engineSha256: 'engine-b' },
    ];
    for (const variant of variants) expect(computeExecutionFingerprint(variant)).not.toBe(baseline);
    expect(
      computeExecutionFingerprint({
        ...input,
        fees: 'bitget=2.0,gateio=2.970',
        initialUsdt: '5.0',
        initialBaseUsd: '5.00',
      }),
    ).toBe(baseline);
  });
});
