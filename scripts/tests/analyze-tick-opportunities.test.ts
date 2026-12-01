import { describe, expect, it } from 'vitest';
import { Decimal } from '@arb/core';
import {
  analyzeFullFillDepth,
  buildOpportunityEpisodes,
  buildOpportunityObservations,
  fullFillDepthCandidates,
  maxFullFillNotionalUsd,
  splitObservationsByTime,
  summarizeOpportunityEpisodes,
  type OpportunityBook,
  type OpportunityObservation,
} from '../analyze-tick-opportunities.js';

const ZERO = new Decimal(0);
const SYMBOL = 'WARD/USDT';

function levels(entries: ReadonlyArray<readonly [price: string, amount: string]>) {
  return entries.map(([price, amount]) => ({
    price: new Decimal(price),
    amount: new Decimal(amount),
  }));
}

function book(
  id: number,
  tickId: string,
  venueId: string,
  fetchedAt: number,
  asks: ReadonlyArray<readonly [string, string]>,
  bids: ReadonlyArray<readonly [string, string]>,
): OpportunityBook {
  return {
    id,
    tickId,
    venueId,
    unifiedSymbol: SYMBOL,
    fetchedAt,
    asks: levels(asks),
    bids: levels(bids),
  };
}

const zeroFees = { gateio: ZERO, bitget: ZERO };

function optionSet(overrides: Partial<Parameters<typeof buildOpportunityObservations>[1]> = {}) {
  return {
    venues: ['gateio', 'bitget'] as const,
    tickSequence: [
      { tickId: 't0', tickAt: 1_000 },
      { tickId: 't1', tickAt: 1_200 },
      { tickId: 't2', tickAt: 1_400 },
    ],
    feesBps: zeroFees,
    probeNotionalUsd: new Decimal(5),
    minNetBps: ZERO,
    executionLatencyMs: 50,
    maxExecutionBookAgeMs: 500,
    maxCrossVenueGapMs: 500,
    ...overrides,
  };
}

function liveScenario(): OpportunityBook[] {
  return [
    book(1, 't0', 'gateio', 1_000, [['100', '100']], [['90', '100']]),
    book(2, 't0', 'bitget', 1_050, [['120', '100']], [['110', '100']]),
    book(3, 't1', 'gateio', 1_200, [['101', '100']], [['100', '100']]),
    book(4, 't1', 'bitget', 1_250, [['95', '100']], [['90', '100']]),
    book(5, 't2', 'gateio', 1_400, [['102', '100']], [['90', '100']]),
    book(6, 't2', 'bitget', 1_450, [['125', '100']], [['120', '100']]),
  ];
}

function positiveObservation(
  base: OpportunityObservation,
  tickIndex: number,
  decisionAt: number,
  executionNetBps: string,
): OpportunityObservation {
  return {
    ...base,
    tickId: `synthetic-${tickIndex}`,
    tickIndex,
    decisionAt,
    executionAt: decisionAt + 50,
    executionNetBps: new Decimal(executionNetBps),
    maxFullFillNotionalUsd: new Decimal(100),
    bestPnlNotionalUsd: new Decimal(10),
    bestPnlUsd: new Decimal('0.01'),
    status: 'positive',
  };
}

describe('full-fill depth', () => {
  it('caps full-fill notional by both ask liquidity and bid-side base capacity', () => {
    const asks = levels([['100', '2']]);
    const oneBaseBid = levels([['105', '1']]);
    expect(maxFullFillNotionalUsd(asks, oneBaseBid).toFixed()).toBe('100');

    const deepBids = levels([
      ['105', '1'],
      ['104', '10'],
    ]);
    expect(maxFullFillNotionalUsd(asks, deepBids).toFixed()).toBe('200');
  });

  it('finds the best profitable size without mistaking loss-making depth for executable edge', () => {
    const buy = book(
      1,
      't0',
      'gateio',
      1_000,
      [
        ['100', '2'],
        ['120', '100'],
      ],
      [['90', '100']],
    );
    const sell = book(
      2,
      't0',
      'bitget',
      1_000,
      [['130', '100']],
      [
        ['110', '1'],
        ['80', '100'],
      ],
    );

    const result = analyzeFullFillDepth({
      buyBook: buy,
      sellBook: sell,
      buyFeeBps: ZERO,
      sellFeeBps: ZERO,
      extraNotionals: [new Decimal(50)],
    });

    expect(result.maxFullFillNotionalUsd.toFixed()).toBe('12080');
    expect(result.bestPnlNotionalUsd.toFixed()).toBe('100');
    expect(result.bestPnlUsd.toFixed()).toBe('10');
    expect(result.bestNetBps.toFixed()).toBe('1000');
    expect(
      fullFillDepthCandidates(buy.asks, sell.bids, [new Decimal(50)]).map((value) =>
        value.toFixed(),
      ),
    ).toContain('50');
  });
});

describe('non-future opportunity observations', () => {
  it('uses the current tick for the decision and never a book after execution time', () => {
    const observations = buildOpportunityObservations(liveScenario(), optionSet());
    const first = observations.find(
      (observation) => observation.tickId === 't0' && observation.direction === 'gateio->bitget',
    );

    expect(first?.status).toBe('positive');
    expect(first?.decisionBuyFetchedAt).toBe(1_000);
    expect(first?.decisionSellFetchedAt).toBe(1_050);
    expect(first?.executionAt).toBe(1_100);
    expect(first?.executionBuyFetchedAt).toBe(1_000);
    expect(first?.executionSellFetchedAt).toBe(1_050);
    expect(first?.decisionNetBps.gt(0)).toBe(true);
    expect(first?.executionNetBps.gt(0)).toBe(true);
  });

  it('rejects stale execution books under the configured age limit', () => {
    const observations = buildOpportunityObservations(
      liveScenario(),
      optionSet({ maxExecutionBookAgeMs: 20 }),
    );
    const first = observations.find(
      (observation) => observation.tickId === 't0' && observation.direction === 'gateio->bitget',
    );
    expect(first?.status).toBe('execution_book_stale');
  });
});

describe('episode construction and time split', () => {
  it('a non-positive sample breaks an episode even when the time gap is small', () => {
    const observations = buildOpportunityObservations(liveScenario(), optionSet());
    const direct = buildOpportunityEpisodes(
      observations.filter((observation) => observation.direction === 'gateio->bitget'),
      { maxEpisodeGapMs: 1_000 },
    );

    expect(direct).toHaveLength(2);
    expect(direct.map((episode) => episode.sampleCount)).toEqual([1, 1]);
    expect(direct.every((episode) => episode.durationMs === 0)).toBe(true);
  });

  it('groups contiguous positive samples and reports duration, median, depth, and upper-bound PnL', () => {
    const base = buildOpportunityObservations(liveScenario(), optionSet()).find(
      (observation) => observation.status === 'positive',
    )!;
    const positive = [
      positiveObservation(base, 0, 1_000, '2'),
      positiveObservation(base, 1, 1_100, '4'),
      positiveObservation(base, 2, 1_200, '6'),
    ];
    positive[2] = { ...positive[2]!, bestPnlUsd: new Decimal('0.05') };
    const episodes = buildOpportunityEpisodes(positive, { maxEpisodeGapMs: 500 });

    expect(episodes).toHaveLength(1);
    expect(episodes[0]!.sampleCount).toBe(3);
    expect(episodes[0]!.durationMs).toBe(200);
    expect(episodes[0]!.maxNetBps.toFixed()).toBe('6');
    expect(episodes[0]!.medianNetBps.toFixed()).toBe('4');
    expect(episodes[0]!.maxFullFillNotionalUsd.toFixed()).toBe('100');
    expect(episodes[0]!.maxBestPnlNotionalUsd.toFixed()).toBe('10');
    expect(episodes[0]!.theoreticalPnlUpperBoundUsd.toFixed()).toBe('0.07');
    expect(episodes[0]!.firstPositiveSampleOnlyPnlUpperBoundUsd.toFixed()).toBe('0.01');

    const summaries = summarizeOpportunityEpisodes(episodes);
    expect(summaries[0]!.theoreticalPnlUpperBoundUsd.toFixed()).toBe('0.07');
    expect(summaries[0]!.firstPositiveSampleOnlyPnlUpperBoundUsd.toFixed()).toBe('0.01');
  });

  it('breaks on a missing capture tick and uses the last 30 percent as test', () => {
    const base = buildOpportunityObservations(liveScenario(), optionSet()).find(
      (observation) => observation.status === 'positive',
    )!;
    const observations = [
      positiveObservation(base, 0, 1_000, '2'),
      positiveObservation(base, 2, 1_100, '3'),
      positiveObservation(base, 3, 1_200, '4'),
    ];
    const episodes = buildOpportunityEpisodes(observations, { maxEpisodeGapMs: 500 });
    expect(episodes.map((episode) => episode.sampleCount)).toEqual([2, 1]);

    const split = splitObservationsByTime(observations, 0.3);
    expect(split.boundaryAt).toBe(1_140);
    expect(split.train.map((observation) => observation.tickIndex)).toEqual([0, 2]);
    expect(split.test.map((observation) => observation.tickIndex)).toEqual([3]);
  });

  it('finds time bounds without spreading tens of thousands of arguments', () => {
    const base = buildOpportunityObservations(liveScenario(), optionSet()).find(
      (observation) => observation.status === 'positive',
    )!;
    const observations = Array.from({ length: 50_000 }, (_, index) => ({
      ...base,
      tickIndex: index,
      decisionAt: index * 10,
      executionAt: index * 10 + 50,
    }));

    const split = splitObservationsByTime(observations, 0.3);
    expect(split.train[0]!.decisionAt).toBe(0);
    expect(split.test.at(-1)!.decisionAt).toBe(499_990);
    expect(split.train.length + split.test.length).toBe(observations.length);
  });
});
