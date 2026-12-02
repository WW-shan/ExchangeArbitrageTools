import { describe, expect, it } from 'vitest';
import {
  buildCoverageSegments,
  selectTrainingRun,
  type SelectionRun,
} from '../research-historical-sweep.js';

function run(
  label: string,
  input: {
    trainPnl: number;
    trainTrades: number;
    directions?: number;
    testPnl?: number;
    unknown?: string[];
    durationMs?: number;
  },
): SelectionRun {
  return {
    label,
    clipUsd: '5',
    minNetBps: '0',
    train: {
      trades: input.trainTrades,
      actualDirectionCount: input.directions ?? 2,
      durationMs: input.durationMs ?? 31 * 60 * 1_000,
      strategyPnlUsd: input.trainPnl,
      liquidationComplete: true,
      unknown: input.unknown ?? [],
      nonNegativeBalances: true,
    },
    test: { strategyPnlUsd: input.testPnl ?? 0 },
  };
}

describe('historical sweep coverage', () => {
  it('requires both venues to be fresh before opening a segment', () => {
    const segments = buildCoverageSegments(
      [
        { at: 1_000, venueId: 'gateio' },
        { at: 1_500, venueId: 'bitget' },
        { at: 2_500, venueId: 'gateio' },
        { at: 3_000, venueId: 'bitget' },
      ],
      5_000,
    );

    expect(segments).toEqual([{ startAt: 1_500, endAt: 3_000, durationMs: 1_500 }]);
  });

  it('breaks coverage when one venue exceeds max age', () => {
    const segments = buildCoverageSegments(
      [
        { at: 0, venueId: 'gateio' },
        { at: 1_000, venueId: 'bitget' },
        { at: 2_000, venueId: 'gateio' },
        { at: 10_000, venueId: 'bitget' },
        { at: 11_000, venueId: 'gateio' },
        { at: 12_000, venueId: 'bitget' },
      ],
      5_000,
    );

    expect(segments).toHaveLength(2);
    expect(segments[0]).toEqual({ startAt: 1_000, endAt: 2_000, durationMs: 1_000 });
    expect(segments[1]?.startAt).toBe(11_000);
  });

  it('returns no segment when only one venue has books', () => {
    expect(
      buildCoverageSegments(
        [
          { at: 1_000, venueId: 'gateio' },
          { at: 2_000, venueId: 'gateio' },
        ],
        5_000,
      ),
    ).toEqual([]);
  });
});

describe('historical sweep train-only selection', () => {
  it('selects by train PnL and never by test PnL', () => {
    const selection = selectTrainingRun([
      run('train-good-test-bad', { trainPnl: 5, trainTrades: 60, testPnl: -100 }),
      run('train-bad-test-good', { trainPnl: 1, trainTrades: 80, testPnl: 1_000 }),
    ]);

    expect(selection.selected?.label).toBe('train-good-test-bad');
    expect(selection.mode).toBe('STRICT_TRAIN_SAMPLE');
  });

  it('falls back to the best non-empty train run but marks insufficient sample', () => {
    const selection = selectTrainingRun([
      run('tiny', { trainPnl: 2, trainTrades: 5 }),
      run('smaller', { trainPnl: 1, trainTrades: 10 }),
    ]);

    expect(selection.selected?.label).toBe('tiny');
    expect(selection.mode).toBe('FALLBACK_TRAIN_PNL');
    expect(selection.eligibleCount).toBe(0);
  });

  it('rejects runs with unknown execution or negative inventory', () => {
    const withUnknown = run('unknown', {
      trainPnl: 100,
      trainTrades: 100,
      unknown: ['below_liquidation_notional:bitget'],
    });
    const negative = run('negative', { trainPnl: 50, trainTrades: 100 });
    negative.train.nonNegativeBalances = false;

    const selection = selectTrainingRun([withUnknown, negative]);

    expect(selection.selected).toBeNull();
    expect(selection.mode).toBe('NONE');
  });
});
