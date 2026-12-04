import { describe, expect, it } from 'vitest';
import { Decimal } from '@arb/core';
import {
  buildEpisodes,
  classifyExitQuality,
  computeForwardReversal,
  dedupeObservations,
  midGapBps,
  parseCliArgs,
  planForObservation,
  runReservePolicy,
  selectPolicyFromTrain,
  splitObservations,
  summarizeDirectionStats,
  summarizePairStats,
  type ExitBook,
  type ExitObservation,
  type PolicySplitSummary,
  reconcileReservePolicyResult,
} from '../lib/candidate-pool-exit-quality.js';

const D = (value: string | number): Decimal => new Decimal(value);

function book(
  venueId: string,
  bids: Array<[string, string]>,
  asks: Array<[string, string]>,
  receivedAt = 0,
): ExitBook {
  return {
    venueId,
    receivedAt,
    bids: bids.map(([price, amount]) => ({ price: D(price), amount: D(amount) })),
    asks: asks.map(([price, amount]) => ({ price: D(price), amount: D(amount) })),
  };
}

function observation(input: {
  observedAt: number;
  buyBids?: Array<[string, string]>;
  buyAsks?: Array<[string, string]>;
  sellBids?: Array<[string, string]>;
  sellAsks?: Array<[string, string]>;
  buyVenueId?: string;
  sellVenueId?: string;
  candidateKey?: string;
  identityKey?: string;
  stale?: boolean;
  rowId?: number;
  buyBook?: ExitBook | null;
  sellBook?: ExitBook | null;
}): ExitObservation {
  const buyVenueId = input.buyVenueId ?? 'low';
  const sellVenueId = input.sellVenueId ?? 'high';
  return {
    rowId: input.rowId ?? input.observedAt,
    dbPath: 'test.sqlite',
    runId: 'run-1',
    cycle: 1,
    candidateKey: input.candidateKey ?? 'ABC|low|high',
    identityKey: input.identityKey ?? 'bsc:0x1111111111111111111111111111111111111111',
    base: 'ABC',
    buyVenueId,
    sellVenueId,
    observedAt: input.observedAt,
    buyFeeBps: D(10),
    sellFeeBps: D(10),
    buyBook:
      input.buyBook === undefined
        ? book(
            buyVenueId,
            input.buyBids ?? [['0.99', '1000']],
            input.buyAsks ?? [['1.00', '1000']],
            input.observedAt,
          )
        : input.buyBook,
    sellBook:
      input.sellBook === undefined
        ? book(
            sellVenueId,
            input.sellBids ?? [['1.02', '1000']],
            input.sellAsks ?? [['1.03', '1000']],
            input.observedAt,
          )
        : input.sellBook,
    identity: { chain: 'bsc', address: '0x1111111111111111111111111111111111111111' },
    transferVerdict: 'blocked',
    transferReasons: [],
    mode: 'inventory_only',
    stale: input.stale ?? false,
  };
}

const config = {
  minNetBps: D(5),
  targetNotionalUsd: D(20),
  episodeGapMs: 60_000,
  horizonsMs: [30_000, 60_000, 300_000],
  reserveFractions: [0.2, 0.3, 0.4],
  participationRates: [0.1, 0.25, 0.5],
  capitalPerIdentityUsd: D(100),
  initialInventoryPct: D('0.5'),
};

describe('direction and pair statistics', () => {
  it('counts samples, executable episodes, exit depth, participation and two-leg needs', () => {
    const observations = [
      observation({ observedAt: 0 }),
      observation({ observedAt: 20_000 }),
      observation({ observedAt: 100_000 }),
    ];
    const stats = summarizeDirectionStats(observations, config).find(
      (item) => item.storedDirection,
    )!;

    expect(stats.samples).toBe(3);
    expect(stats.validSamples).toBe(3);
    expect(stats.executableSamples).toBe(3);
    expect(stats.observableEpisodes).toBe(2);
    expect(stats.medianExitDepthBase!.toFixed()).toBe('1000');
    expect(stats.medianExitDepthUsd!.toFixed()).toBe('1020');
    expect(stats.medianBuyLegUsdtNeed!.toFixed()).toBe('20');
    expect(stats.medianSellLegBaseNeed!.toFixed()).toBe('20');
    expect(stats.medianSellablePrice!.toFixed()).toBe('1.02');
    expect(stats.medianBuybackPrice!.toFixed()).toBe('1.03');
  });

  it('keeps missing books and stale rows as UNKNOWN instead of zero', () => {
    const observations = [
      observation({ observedAt: 0 }),
      observation({ observedAt: 1_000, buyBook: null }),
      observation({ observedAt: 2_000, stale: true }),
    ];
    const stats = summarizeDirectionStats(observations, config).find(
      (item) => item.storedDirection,
    )!;

    expect(stats.samples).toBe(3);
    expect(stats.validSamples).toBe(2);
    expect(stats.missingBookSamples).toBe(1);
    expect(stats.staleSamples).toBe(1);
  });

  it('distinguishes forward-only from profitable two-way depth', () => {
    const oneWay = summarizePairStats([observation({ observedAt: 0 })], config)[0]!;
    expect(oneWay.forwardExecutableSamples).toBe(1);
    expect(oneWay.reverseExecutableSamples).toBe(0);
    expect(oneWay.twoWayDepthSamples).toBe(1);
    expect(oneWay.twoWayProfitableSamples).toBe(0);
    expect(oneWay.forwardOnlySamples).toBe(1);

    const twoWayObservation = observation({
      observedAt: 0,
      buyBids: [['1.20', '1000']],
      buyAsks: [['1.00', '1000']],
      sellBids: [['1.10', '1000']],
      sellAsks: [['1.05', '1000']],
    });
    const twoWay = summarizePairStats([twoWayObservation], config)[0]!;
    expect(twoWay.forwardExecutableSamples).toBe(1);
    expect(twoWay.reverseExecutableSamples).toBe(1);
    expect(twoWay.twoWayProfitableSamples).toBe(1);
  });

  it('reports all bid depth against the buyback cash need', () => {
    const stats = summarizePairStats([observation({ observedAt: 0 })], config)[0]!;
    expect(stats.medianAllBidDepthUsd!.toFixed()).toBe('2010');
    expect(stats.medianBuybackCashNeedUsd !== null).toBe(true);
    expect(stats.medianBidDepthToBuybackRatio !== null).toBe(true);
    expect(stats.medianBidDepthToBuybackRatio!.gt(50)).toBe(true);
  });
});

describe('dedupe and chronological split', () => {
  it('dedupes the same identity, direction and one-second bucket, keeping the later row', () => {
    const first = observation({ observedAt: 1_000, rowId: 1 });
    const second = { ...observation({ observedAt: 1_100, rowId: 2 }), buyFeeBps: D(20) };
    const result = dedupeObservations([first, second]);
    expect(result.observations).toHaveLength(1);
    expect(result.duplicateRows).toBe(1);
    expect(result.duplicateGroups).toBe(1);
    expect(result.observations[0]!.rowId).toBe(2);
  });

  it('splits by full time range and never puts a test row in train', () => {
    const observations = Array.from({ length: 10 }, (_, index) =>
      observation({ observedAt: index * 100 }),
    );
    const split = splitObservations(observations, 0.7);
    expect(split.cutoff).toBe(630);
    expect(split.train).toHaveLength(7);
    expect(split.test).toHaveLength(3);
    expect(split.train.every((item) => item.observedAt <= split.cutoff)).toBe(true);
    expect(split.test.every((item) => item.observedAt > split.cutoff)).toBe(true);
  });
});

describe('forward reversals', () => {
  it('uses a 20s snapshot for the 30s horizon and records observed reversion', () => {
    const entry = observation({ observedAt: 0 });
    const entryPlan = planForObservation(entry, 'forward', D(20));
    const horizon = observation({
      observedAt: 20_000,
      sellBids: [['1.00', '1000']],
      sellAsks: [['1.02', '1000']],
    });
    const reversal = computeForwardReversal({
      entry,
      entryPlan,
      observations: [entry, horizon],
      horizonMs: 30_000,
      splitEnd: 60_000,
      minNetBps: D(5),
    });
    expect(reversal.status).toBe('OBSERVED');
    expect(reversal.observedAt).toBe(20_000);
    expect(reversal.reversionBps!.gt(0)).toBe(true);
    expect(reversal.midReversionBps!.gt(0)).toBe(true);
  });

  it('marks missing future data as UNKNOWN instead of zero return', () => {
    const entry = observation({ observedAt: 0 });
    const entryPlan = planForObservation(entry, 'forward', D(20));
    const reversal = computeForwardReversal({
      entry,
      entryPlan,
      observations: [entry],
      horizonMs: 30_000,
      splitEnd: 300_000,
      minNetBps: D(5),
    });
    expect(reversal.status).toBe('UNKNOWN');
    expect(reversal.reason).toBe('missing_future_observation');
    expect(reversal.reversionBps).toBeNull();
  });

  it('marks a horizon that crosses the split end as UNKNOWN', () => {
    const entry = observation({ observedAt: 0 });
    const entryPlan = planForObservation(entry, 'forward', D(20));
    const reversal = computeForwardReversal({
      entry,
      entryPlan,
      observations: [entry, observation({ observedAt: 20_000 })],
      horizonMs: 30_000,
      splitEnd: 10_000,
      minNetBps: D(5),
    });
    expect(reversal.status).toBe('UNKNOWN');
    expect(reversal.reason).toBe('beyond_split_end');
  });

  it('walks ask depth by base quantity for the buyback leg (regression)', () => {
    const entry = observation({ observedAt: 0, sellBids: [['1.10', '1000']] });
    const entryPlan = planForObservation(entry, 'forward', D(20));
    const horizon = observation({
      observedAt: 20_000,
      buyBids: [['1.00', '1000']],
      sellBids: [['1.00', '1000']],
      sellAsks: [['100', '1000']],
    });
    const reversal = computeForwardReversal({
      entry,
      entryPlan,
      observations: [entry, horizon],
      horizonMs: 30_000,
      splitEnd: 60_000,
      minNetBps: D(5),
    });
    expect(reversal.status).toBe('OBSERVED');
    expect(reversal.reverseRoundTripBps!.lt(-10_000)).toBe(true);
    expect(reversal.trueReversal).toBe(false);
  });

  it('marks true reversal only when entry plus reverse unwind is non-negative', () => {
    const entry = observation({ observedAt: 0, sellBids: [['1.10', '1000']] });
    const entryPlan = planForObservation(entry, 'forward', D(20));
    const horizon = observation({
      observedAt: 20_000,
      buyBids: [['1.30', '1000']],
      sellBids: [['1.00', '1000']],
      sellAsks: [['0.80', '1000']],
    });
    const reversal = computeForwardReversal({
      entry,
      entryPlan,
      observations: [entry, horizon],
      horizonMs: 30_000,
      splitEnd: 60_000,
      minNetBps: D(5),
    });
    expect(reversal.status).toBe('OBSERVED');
    expect(reversal.reverseRoundTripBps!.gte(0)).toBe(true);
    expect(reversal.trueReversal).toBe(true);
  });
});

describe('reserve policy', () => {
  it('never sells the sell-venue inventory below the configured reserve floor', () => {
    const observations = Array.from({ length: 8 }, (_, index) =>
      observation({
        observedAt: index * 20_000,
        sellBids: [['1.20', '1000']],
        sellAsks: [['1.30', '1000']],
      }),
    );
    const result = runReservePolicy({
      observations,
      candidateKey: 'ABC|low|high',
      reserveFraction: 0.4,
      participationRate: 0.25,
      config,
    });
    expect(result.status).toBe('OK');
    expect(result.reserveBreaches).toBe(0);
    expect(result.minReservePct !== null).toBe(true);
    expect(result.minReservePct!.gte(0.4)).toBe(true);
    expect(result.forwardTrades).toBeGreaterThan(0);
    expect(result.reverseTrades).toBe(0);
  });

  it('includes mark-to-market loss on remaining inventory in net PnL', () => {
    const observations = [
      observation({
        observedAt: 0,
        sellBids: [['0.99', '1000']],
        sellAsks: [['1.01', '1000']],
      }),
      observation({
        observedAt: 20_000,
        buyBids: [['0.50', '1000']],
        buyAsks: [['0.51', '1000']],
        sellBids: [['0.50', '1000']],
        sellAsks: [['0.51', '1000']],
      }),
    ];
    const result = runReservePolicy({
      observations,
      candidateKey: 'ABC|low|high',
      reserveFraction: 0.4,
      participationRate: 0.25,
      config,
    });
    expect(result.status).toBe('OK');
    expect(result.forwardTrades).toBe(0);
    expect(result.netPnlUsd!.lt(-20)).toBe(true);
    expect(result.holdPnlUsd!.lt(-20)).toBe(true);
    expect(result.netPnlUsd!.toFixed()).toBe(result.holdPnlUsd!.toFixed());
  });

  it('reports maximum inventory offset, unhedged exposure and cash/base requirements', () => {
    const observations = Array.from({ length: 5 }, (_, index) =>
      observation({
        observedAt: index * 20_000,
        sellBids: [['1.20', '1000']],
        sellAsks: [['1.30', '1000']],
      }),
    );
    const result = runReservePolicy({
      observations,
      candidateKey: 'ABC|low|high',
      reserveFraction: 0.2,
      participationRate: 0.25,
      config,
    });
    expect(result.status).toBe('OK');
    expect(result.maxInventoryOffsetUsd.gt(0)).toBe(true);
    expect(result.unhedgedExposureUsd!.gt(0)).toBe(true);
    expect(result.cashRequirementUsd.gt(0)).toBe(true);
    expect(result.baseRequirementUsd.gt(0)).toBe(true);
    expect(result.initialBuyVenueUsdt.toFixed()).toBe('25');
    expect(result.initialSellVenueBaseUsd.toFixed()).toBe('25');
  });

  it('keeps a larger reserve for 40% than 20%', () => {
    const observations = Array.from({ length: 8 }, (_, index) =>
      observation({
        observedAt: index * 20_000,
        buyBids: [['0.99', '1000']],
        sellBids: [['1.20', '1000']],
        sellAsks: [['1.30', '1000']],
      }),
    );
    const lowReserve = runReservePolicy({
      observations,
      candidateKey: 'ABC|low|high',
      reserveFraction: 0.2,
      participationRate: 0.25,
      config,
    });
    const highReserve = runReservePolicy({
      observations,
      candidateKey: 'ABC|low|high',
      reserveFraction: 0.4,
      participationRate: 0.25,
      config,
    });
    expect(lowReserve.forwardTrades).toBeGreaterThan(highReserve.forwardTrades);
    expect(highReserve.minReservePct!.gte(0.4)).toBe(true);
  });
});

function policySummary(
  split: 'train' | 'test',
  reserveFraction: number,
  participationRate: number,
  netPnl: string,
): PolicySplitSummary {
  return {
    split,
    reserveFraction,
    participationRate,
    candidateCount: 1,
    unknownCandidates: 0,
    netPnlUsd: D(netPnl),
    holdPnlUsd: D(0),
    deltaVsHoldUsd: D(netPnl),
    signalSpreadPnlUsd: D(0),
    ledgerRealizedPnlUsd: D(0),
    forwardTrades: 1,
    reverseTrades: 0,
    filledVolumeUsd: D(0),
    maxInventoryOffsetUsd: D(0),
    unhedgedExposureUsd: D(0),
  };
}

describe('train/test and classification', () => {
  it('selects reserve and participation only from train summaries', () => {
    const summaries = [
      policySummary('train', 0.2, 0.1, '-5'),
      policySummary('train', 0.4, 0.25, '-1'),
      policySummary('test', 0.2, 0.1, '999'),
      policySummary('test', 0.4, 0.25, '-999'),
    ];
    expect(selectPolicyFromTrain(summaries)).toEqual({
      reserveFraction: 0.4,
      participationRate: 0.25,
    });
  });

  it('does not select a policy whose train PnL omits unknown candidates', () => {
    const known = policySummary('train', 0.2, 0.1, '-5');
    const incomplete = { ...policySummary('train', 0.4, 0.25, '0'), unknownCandidates: 1 };
    expect(selectPolicyFromTrain([known, incomplete])).toEqual({
      reserveFraction: 0.2,
      participationRate: 0.1,
    });
  });

  it('classifies deep one-way dislocations as permanent', () => {
    expect(
      classifyExitQuality({
        forwardExecutableSamples: 100,
        reverseExecutableSamples: 0,
        twoWayProfitableSamples: 0,
        reverseTrades: 0,
        trueReversalEpisodes: 0,
        medianReverseNetBps: D(-500),
        medianEntryGapBps: D(1200),
      }),
    ).toBe('PERMANENT_DISLOCATION');
  });

  it('classifies profitable two-way or true-reversal evidence as TWO_WAY', () => {
    expect(
      classifyExitQuality({
        forwardExecutableSamples: 10,
        reverseExecutableSamples: 3,
        twoWayProfitableSamples: 2,
        reverseTrades: 1,
        trueReversalEpisodes: 0,
        medianReverseNetBps: D(10),
        medianEntryGapBps: D(50),
      }),
    ).toBe('TWO_WAY');
    expect(
      classifyExitQuality({
        forwardExecutableSamples: 10,
        reverseExecutableSamples: 0,
        twoWayProfitableSamples: 0,
        reverseTrades: 0,
        trueReversalEpisodes: 1,
        medianReverseNetBps: D(-500),
        medianEntryGapBps: D(1200),
      }),
    ).toBe('TWO_WAY');
  });

  it('returns NO_SIGNAL when there is no forward executable sample', () => {
    expect(
      classifyExitQuality({
        forwardExecutableSamples: 0,
        reverseExecutableSamples: 0,
        twoWayProfitableSamples: 0,
        reverseTrades: 0,
        trueReversalEpisodes: 0,
        medianReverseNetBps: null,
        medianEntryGapBps: null,
      }),
    ).toBe('NO_SIGNAL');
  });
});

describe('CLI and helpers', () => {
  it('parses repeated --db and required option lists', () => {
    const options = parseCliArgs([
      '--db',
      'a.sqlite',
      '--db',
      'b.sqlite',
      '--out',
      'out',
      '--train-fraction',
      '0.7',
      '--reserve-fractions',
      '0.2,0.3,0.4',
      '--horizons-ms',
      '30000,60000,300000',
    ]);
    expect(options.dbPaths).toEqual(['a.sqlite', 'b.sqlite']);
    expect(options.outDir).toBe('out');
    expect(options.reserveFractions).toEqual([0.2, 0.3, 0.4]);
    expect(options.horizonsMs).toEqual([30_000, 60_000, 300_000]);
  });

  it('computes the mid-price gap in bps', () => {
    const gap = midGapBps(observation({ observedAt: 0 }));
    expect(gap!.gt(0)).toBe(true);
    expect(gap!.lt(500)).toBe(true);
  });

  it('builds one episode per contiguous signal run', () => {
    const observations = [
      observation({ observedAt: 0 }),
      observation({ observedAt: 20_000 }),
      observation({ observedAt: 100_000 }),
    ];
    const episodes = buildEpisodes({
      observations,
      candidateKey: 'ABC|low|high',
      direction: 'forward',
      config,
      splitEnd: 400_000,
    });
    expect(episodes).toHaveLength(2);
    expect(episodes[0]!.signalObservations).toBe(2);
    expect(episodes[1]!.signalObservations).toBe(1);
  });
});

describe('policy accounting reconciliation', () => {
  it('reconciles final cash plus exit value with realized and unrealized PnL', () => {
    const result = runReservePolicy({
      observations: Array.from({ length: 3 }, (_, index) =>
        observation({ observedAt: index * 20_000 }),
      ),
      candidateKey: 'ABC|low|high',
      reserveFraction: 0.4,
      participationRate: 0.25,
      config,
    });
    expect(result.status).toBe('OK');
    expect(reconcileReservePolicyResult(result)).toMatchObject({ valid: true, reason: null });
  });

  it('never converts an unknown result to zero PnL', () => {
    const result = runReservePolicy({
      observations: [observation({ observedAt: 0, buyBook: null })],
      candidateKey: 'ABC|low|high',
      reserveFraction: 0.4,
      participationRate: 0.25,
      config,
    });
    expect(result.status).toBe('UNKNOWN');
    expect(result.netPnlUsd).toBeNull();
    expect(reconcileReservePolicyResult(result).valid).toBe(false);
  });
});
