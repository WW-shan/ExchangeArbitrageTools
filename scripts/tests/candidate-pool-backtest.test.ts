import { describe, expect, it } from 'vitest';
import { Decimal } from '@arb/core';
import {
  buildHoldBaseline,
  compareStrategyToHold,
  computeDirectionReadiness,
  dedupeCandidateEvents,
  determineCandidatePoolVerdict,
  measureBidExitCapacity,
  prepareInitialAccount,
  runCandidatePoolBacktest,
  type CandidateBookSnapshot,
  type CandidateEvent,
  type CandidateMarket,
  type CandidatePoolBacktestConfig,
  type CandidateRecord,
  type PortfolioState,
} from '../lib/candidate-pool-backtest.js';

const D = (value: string | number): Decimal => new Decimal(value);

function market(
  venueId: string,
  base = 'ABC',
  overrides: Partial<CandidateMarket> = {},
): CandidateMarket {
  return {
    venueId,
    unifiedSymbol: `${base}/USDT`,
    exchangeSymbol: `${base}/USDT`,
    active: true,
    priceStep: D('0.0001'),
    amountStep: D('0.01'),
    minAmount: D('0.01'),
    minNotional: D('1'),
    ...overrides,
  };
}

function book(input: {
  venueId: string;
  base?: string;
  fetchedAt: number;
  receivedAt?: number;
  bids: Array<[string, string]>;
  asks: Array<[string, string]>;
  exchangeTimestamp?: number | null;
}): CandidateBookSnapshot {
  return {
    venueId: input.venueId,
    exchangeSymbol: `${input.base ?? 'ABC'}/USDT`,
    fetchedAt: input.fetchedAt,
    receivedAt: input.receivedAt ?? input.fetchedAt,
    exchangeTimestamp: input.exchangeTimestamp ?? input.fetchedAt,
    bids: input.bids.map(([price, amount]) => ({ price: D(price), amount: D(amount) })),
    asks: input.asks.map(([price, amount]) => ({ price: D(price), amount: D(amount) })),
  };
}

function record(input: {
  candidateKey?: string;
  identityKey?: string;
  base?: string;
  buyVenueId: string;
  sellVenueId: string;
  observedAt: number;
  buyBook: CandidateBookSnapshot;
  sellBook: CandidateBookSnapshot;
  buyFeeBps?: string;
  sellFeeBps?: string;
  rowId?: number;
}): CandidateRecord {
  const base = input.base ?? 'ABC';
  const buyBook = { ...input.buyBook, venueId: input.buyVenueId };
  const sellBook = { ...input.sellBook, venueId: input.sellVenueId };
  return {
    rowId: input.rowId ?? 1,
    runId: 'run-1',
    cycle: 1,
    candidateKey: input.candidateKey ?? `${base}|${input.buyVenueId}|${input.sellVenueId}`,
    identityKey: input.identityKey ?? `bsc:0x${'1'.repeat(40)}`,
    base,
    quote: 'USDT',
    buyVenueId: input.buyVenueId,
    sellVenueId: input.sellVenueId,
    buySymbol: `${base}/USDT`,
    sellSymbol: `${base}/USDT`,
    observedAt: input.observedAt,
    createdAt: input.observedAt + 1,
    buyFeeBps: D(input.buyFeeBps ?? '10'),
    sellFeeBps: D(input.sellFeeBps ?? '10'),
    books: { [input.buyVenueId]: buyBook, [input.sellVenueId]: sellBook },
    identity: { chain: 'bsc', address: `0x${'1'.repeat(40)}` },
    transfer: { symbol: base, verdict: 'blocked', reasons: [], routes: [] },
    mode: 'inventory_only',
    stale: false,
    sourceNetBps: D('100'),
    sourceGrossBps: D('110'),
  };
}

function eventOf(recordValue: CandidateRecord): CandidateEvent {
  return dedupeCandidateEvents([recordValue], 1_000).events[0]!;
}

function state(input: {
  gateioUsdt?: string;
  kucoinUsdt?: string;
  gateioBase?: string;
  kucoinBase?: string;
  base?: string;
}): PortfolioState {
  const base = input.base ?? 'ABC';
  return {
    venues: {
      gateio: {
        usdt: D(input.gateioUsdt ?? '100'),
        positions: {
          [base]: {
            amount: D(input.gateioBase ?? '10'),
            costBasisUsd: D(input.gateioBase ?? '10'),
          },
        },
      },
      kucoin: {
        usdt: D(input.kucoinUsdt ?? '100'),
        positions: {
          [base]: {
            amount: D(input.kucoinBase ?? '10'),
            costBasisUsd: D(input.kucoinBase ?? '10'),
          },
        },
      },
    },
  };
}

function config(overrides: Partial<CandidatePoolBacktestConfig> = {}): CandidatePoolBacktestConfig {
  return {
    executionLatencyMs: 0,
    maxBookAgeMs: 5_000,
    maxGapMs: 2_000,
    maxExchangeTimestampGapMs: 5_000,
    markMaxAgeMs: 60_000,
    minNetBps: D('5'),
    maxBatchFraction: D('0.5'),
    eventWindowMs: 1_000,
    episodeGapMs: 60_000,
    minIndependentEpisodes: 2,
    ...overrides,
  };
}

function positiveEvent(
  input: {
    observedAt?: number;
    buyVenueId?: string;
    sellVenueId?: string;
    buyPrice?: string;
    sellPrice?: string;
    buyFeeBps?: string;
    sellFeeBps?: string;
    rowId?: number;
    identityKey?: string;
    candidateKey?: string;
    base?: string;
  } = {},
): CandidateEvent {
  const observedAt = input.observedAt ?? 1_000;
  const buyVenueId = input.buyVenueId ?? 'gateio';
  const sellVenueId = input.sellVenueId ?? 'kucoin';
  const buyPrice = input.buyPrice ?? '1';
  const sellPrice = input.sellPrice ?? '1.1';
  return eventOf(
    record({
      ...(input.rowId !== undefined ? { rowId: input.rowId } : {}),
      ...(input.identityKey !== undefined ? { identityKey: input.identityKey } : {}),
      ...(input.candidateKey !== undefined ? { candidateKey: input.candidateKey } : {}),
      ...(input.base !== undefined ? { base: input.base } : {}),
      buyVenueId,
      sellVenueId,
      observedAt,
      buyFeeBps: input.buyFeeBps ?? '10',
      sellFeeBps: input.sellFeeBps ?? '10',
      buyBook: book({
        venueId: buyVenueId,
        fetchedAt: observedAt,
        bids: [[D(buyPrice).minus('0.1').toFixed(), '100']],
        asks: [[buyPrice, '100']],
      }),
      sellBook: book({
        venueId: sellVenueId,
        fetchedAt: observedAt,
        bids: [[sellPrice, '100']],
        asks: [[D(sellPrice).plus('0.1').toFixed(), '100']],
      }),
    }),
  );
}

describe('candidate-pool backtest event integrity', () => {
  it('dedupes duplicate rows in one price window exactly once', () => {
    const first = record({
      buyVenueId: 'gateio',
      sellVenueId: 'kucoin',
      observedAt: 1_000,
      rowId: 1,
      buyBook: book({
        venueId: 'gateio',
        fetchedAt: 1_000,
        bids: [['0.9', '10']],
        asks: [['1', '10']],
      }),
      sellBook: book({
        venueId: 'kucoin',
        fetchedAt: 1_000,
        bids: [['1.1', '10']],
        asks: [['1.2', '10']],
      }),
    });
    const duplicate = { ...first, rowId: 2, observedAt: 1_200 };
    const result = dedupeCandidateEvents([first, duplicate], 1_000);
    expect(result.rawRows).toBe(2);
    expect(result.duplicateRows).toBe(1);
    expect(result.events).toHaveLength(1);
  });

  it('requires both directions to be funded with independent venue cash and base', () => {
    const readiness = computeDirectionReadiness({
      state: state({}),
      base: 'ABC',
      venues: ['gateio', 'kucoin'],
      markets: [market('gateio'), market('kucoin')],
    });
    expect(readiness.gateioToKucoin!.ready).toBe(true);
    expect(readiness.kucoinToGateio!.ready).toBe(true);

    const depleted = computeDirectionReadiness({
      state: state({ kucoinBase: '0' }),
      base: 'ABC',
      venues: ['gateio', 'kucoin'],
      markets: [market('gateio'), market('kucoin')],
    });
    expect(depleted.kucoinToGateio!.ready).toBe(false);
  });

  it('uses one shared account and denies reuse of sold inventory', () => {
    const first = positiveEvent({ observedAt: 1_000, rowId: 1 });
    const second = positiveEvent({ observedAt: 2_000, rowId: 2 });
    const result = runCandidatePoolBacktest({
      name: 'shared-account',
      events: [first, second],
      history: [first, second],
      initialState: state({ kucoinBase: '10', gateioUsdt: '20' }),
      initialCapitalUsd: D('200'),
      markets: [market('gateio'), market('kucoin')],
      config: config({ maxBatchFraction: D('0.5') }),
      startAt: 1_000,
      endAt: 2_000,
    });
    expect(result.batches).toHaveLength(1);
    expect(result.rejections.some((item) => item.reason === 'insufficient_inventory')).toBe(true);
    expect(result.directionSamples).toBe(4);
  });
});

describe('candidate-pool execution causality and failures', () => {
  it('re-reads the latest known books after latency and does not use future books', () => {
    const good = positiveEvent({ observedAt: 1_000, rowId: 1 });
    const bad = positiveEvent({
      observedAt: 2_000,
      rowId: 2,
      buyPrice: '1.3',
      sellPrice: '0.9',
    });
    const future = positiveEvent({
      observedAt: 2_600,
      rowId: 3,
      buyPrice: '0.5',
      sellPrice: '2',
    });
    const result = runCandidatePoolBacktest({
      name: 'latency',
      events: [good, bad, future],
      history: [good, bad, future],
      initialState: state({}),
      initialCapitalUsd: D('200'),
      markets: [market('gateio'), market('kucoin')],
      config: config({ executionLatencyMs: 1_500 }),
      startAt: 1_000,
      endAt: 2_600,
    });
    expect(result.batches).toHaveLength(0);
    expect(
      result.rejections.some(
        (item) =>
          item.reason === 'below_min_net_at_execution' || item.reason === 'batch_in_progress',
      ),
    ).toBe(true);
  });

  it('does not fill a stale execution book', () => {
    const stale = positiveEvent({ observedAt: 1_000 });
    const result = runCandidatePoolBacktest({
      name: 'stale',
      events: [stale],
      history: [stale],
      initialState: state({}),
      initialCapitalUsd: D('200'),
      markets: [market('gateio'), market('kucoin')],
      config: config({ executionLatencyMs: 6_000, maxBookAgeMs: 5_000 }),
      startAt: 1_000,
      endAt: 7_000,
    });
    expect(result.batches).toHaveLength(0);
    expect(result.rejectionReasons.stale_execution_book).toBe(1);
  });

  it('does not fill a cross-venue timestamp gap', () => {
    const gapped = eventOf(
      record({
        buyVenueId: 'gateio',
        sellVenueId: 'kucoin',
        observedAt: 1_500,
        buyBook: book({
          venueId: 'gateio',
          fetchedAt: 1_000,
          bids: [['0.9', '100']],
          asks: [['1', '100']],
        }),
        sellBook: book({
          venueId: 'kucoin',
          fetchedAt: 1_500,
          bids: [['1.1', '100']],
          asks: [['1.2', '100']],
        }),
      }),
    );
    const result = runCandidatePoolBacktest({
      name: 'gap',
      events: [gapped],
      history: [gapped],
      initialState: state({}),
      initialCapitalUsd: D('200'),
      markets: [market('gateio'), market('kucoin')],
      config: config({ maxGapMs: 250 }),
      startAt: 1_000,
      endAt: 1_500,
    });
    expect(result.batches).toHaveLength(0);
    expect(result.rejectionReasons.decision_gap_exceeded).toBe(1);
  });

  it('does not fill one-sided depth', () => {
    const oneSided = eventOf(
      record({
        buyVenueId: 'gateio',
        sellVenueId: 'kucoin',
        observedAt: 1_000,
        buyBook: book({
          venueId: 'gateio',
          fetchedAt: 1_000,
          bids: [['0.9', '10']],
          asks: [['1', '10']],
        }),
        sellBook: book({ venueId: 'kucoin', fetchedAt: 1_000, bids: [], asks: [['1.2', '10']] }),
      }),
    );
    const result = runCandidatePoolBacktest({
      name: 'one-sided',
      events: [oneSided],
      history: [oneSided],
      initialState: state({}),
      initialCapitalUsd: D('200'),
      markets: [market('gateio'), market('kucoin')],
      config: config(),
      startAt: 1_000,
      endAt: 1_000,
    });
    expect(result.batches).toHaveLength(0);
    expect(result.rejectionReasons.one_sided_depth).toBe(1);
  });
});

describe('candidate-pool accounting', () => {
  it('charges the buy fee in base and sells only the net amount', () => {
    const trade = positiveEvent({
      buyPrice: '1',
      sellPrice: '1.2',
      buyFeeBps: '100',
      sellFeeBps: '100',
    });
    const result = runCandidatePoolBacktest({
      name: 'base-fee',
      events: [trade],
      history: [trade],
      initialState: state({ gateioUsdt: '100', kucoinBase: '100' }),
      initialCapitalUsd: D('200'),
      markets: [
        market('gateio', 'ABC', { amountStep: D('1'), minAmount: D('1') }),
        market('kucoin', 'ABC', { amountStep: D('0.1'), minAmount: D('0.1') }),
      ],
      config: config({ maxBatchFraction: D('1') }),
      startAt: 1_000,
      endAt: 1_000,
    });
    const batch = result.batches[0]!;
    expect(batch.buyGrossBase.toFixed()).toBe('100');
    expect(batch.buyFeeBase.toFixed()).toBe('1');
    expect(batch.buyNetBase.toFixed()).toBe('99');
    expect(batch.soldBase.toFixed()).toBe('99');
  });

  it('marks inventory at the executable bid net of fee and depth, never at mid or ask', () => {
    const hold = buildHoldBaseline({
      name: 'mark',
      initialState: {
        venues: {
          gateio: {
            usdt: D('0'),
            positions: {
              ABC: { amount: D('10'), costBasisUsd: D('100') },
            },
          },
        },
      },
      history: [
        eventOf(
          record({
            buyVenueId: 'gateio',
            sellVenueId: 'kucoin',
            observedAt: 1_000,
            buyBook: book({
              venueId: 'gateio',
              fetchedAt: 1_000,
              bids: [['9', '5']],
              asks: [['11', '100']],
            }),
            sellBook: book({
              venueId: 'kucoin',
              fetchedAt: 1_000,
              bids: [['10', '100']],
              asks: [['10.1', '100']],
            }),
            sellFeeBps: '100',
          }),
        ),
      ],
      markets: [market('gateio', 'ABC', { amountStep: D('1') }), market('kucoin')],
      at: [1_000],
      initialCapitalUsd: D('100'),
      markMaxAgeMs: 60_000,
    });
    expect(hold.points[0]!.inventoryMarkUsd.toFixed()).toBe('44.55');
    expect(hold.points[0]!.depthShortfallPositions).toContain('gateio:ABC');
    expect(hold.points[0]!.unpricedPositions).toContain('gateio:ABC');
  });

  it('measures two-way exit capacity as filled base coverage at planned notional', () => {
    const full = book({
      venueId: 'gateio',
      fetchedAt: 1_000,
      bids: [['0.9', '5']],
      asks: [['1', '10']],
    });
    const partial = book({
      venueId: 'gateio',
      fetchedAt: 1_000,
      bids: [['0.9', '4']],
      asks: [['1', '10']],
    });
    expect(measureBidExitCapacity(full, D('5')).coverageRatio.toFixed()).toBe('1');
    expect(measureBidExitCapacity(partial, D('5')).coverageRatio.toFixed()).toBe('0.8');
  });
  it('removes sell-venue cost basis proportionally when only part of the lot is sold', () => {
    const trade = positiveEvent({
      buyPrice: '1',
      sellPrice: '1.1',
      buyFeeBps: '0',
      sellFeeBps: '0',
    });
    const initial: PortfolioState = {
      venues: {
        gateio: { usdt: D('1'), positions: {} },
        kucoin: {
          usdt: D('0'),
          positions: { ABC: { amount: D('2'), costBasisUsd: D('5.76') } },
        },
      },
    };
    const result = runCandidatePoolBacktest({
      name: 'proportional-cost-basis',
      events: [trade],
      history: [trade],
      initialState: initial,
      initialCapitalUsd: D('100'),
      markets: [market('gateio'), market('kucoin')],
      config: config({ maxBatchFraction: D('1') }),
      startAt: 1_000,
      endAt: 1_000,
    });
    expect(result.batches[0]!.soldBase.toFixed()).toBe('1');
    expect(result.finalMark.venues.kucoin!.positions.ABC!.costBasisUsd.toFixed()).toBe('2.88');
  });
  it('builds a buy-and-hold baseline with identical cash, inventory, fees, timestamps and marks', () => {
    const event = positiveEvent({ observedAt: 1_000 });
    const initial = state({
      gateioUsdt: '100',
      kucoinUsdt: '100',
      gateioBase: '10',
      kucoinBase: '10',
    });
    const hold = buildHoldBaseline({
      name: 'hold',
      initialState: initial,
      history: [event],
      markets: [market('gateio'), market('kucoin')],
      at: [1_000],
      initialCapitalUsd: D('220'),
      markMaxAgeMs: 60_000,
    });
    const strategy = runCandidatePoolBacktest({
      name: 'hold',
      events: [],
      history: [event],
      initialState: initial,
      initialCapitalUsd: D('220'),
      markets: [market('gateio'), market('kucoin')],
      config: config(),
      startAt: 1_000,
      endAt: 1_000,
    });
    const comparison = compareStrategyToHold(strategy.equityCurve, hold.points);
    expect(comparison.complete).toBe(true);
    expect(comparison.points[0]!.deltaUsd.toFixed()).toBe('0');
  });

  it('records a one-leg failure and marks the residual inventory', () => {
    const trade = positiveEvent({ buyPrice: '1', sellPrice: '1.1' });
    const result = runCandidatePoolBacktest({
      name: 'one-leg',
      events: [trade],
      history: [trade],
      initialState: state({}),
      initialCapitalUsd: D('200'),
      markets: [market('gateio'), market('kucoin')],
      config: config({ failLeg: 'sell' }),
      startAt: 1_000,
      endAt: 1_000,
    });
    expect(result.batches).toHaveLength(1);
    expect(result.batches[0]!.status).toBe('sell_leg_failed');
    expect(result.batches[0]!.residualBase.gt(0)).toBe(true);
    expect(result.oneLegRiskCount).toBe(1);
  });
});

describe('candidate-pool initial account and verdicts', () => {
  it('seeds initial inventory from one global capital pool without adding capital', () => {
    const first = positiveEvent({
      observedAt: 1_000,
      rowId: 1,
      identityKey: `bsc:0x${'1'.repeat(40)}`,
      candidateKey: 'ABC|gateio|kucoin',
    });
    const second = positiveEvent({
      observedAt: 1_000,
      rowId: 2,
      identityKey: `bsc:0x${'2'.repeat(40)}`,
      candidateKey: 'DEF|gateio|kucoin',
      base: 'DEF',
    });
    const initial = prepareInitialAccount({
      events: [first, second],
      markets: [
        market('gateio'),
        market('kucoin'),
        market('gateio', 'DEF'),
        market('kucoin', 'DEF'),
      ],
      initialCapitalUsd: D('100'),
      initialInventoryPct: D('0.5'),
      maxBookAgeMs: 5_000,
      maxGapMs: 2_000,
      maxExchangeTimestampGapMs: 5_000,
    });
    let total = initial.state.venues.gateio!.usdt.plus(initial.state.venues.kucoin!.usdt);
    for (const venue of Object.values(initial.state.venues)) {
      for (const position of Object.values(venue.positions))
        total = total.plus(position.costBasisUsd);
    }
    expect(total.toFixed()).toBe('100');
    expect(initial.seedTrades.length).toBeGreaterThan(0);
  });

  it('returns SAMPLE_INSUFFICIENT before any strict-positive claim', () => {
    const verdict = determineCandidatePoolVerdict({
      trainIndependentEpisodes: 2,
      testIndependentEpisodes: 2,
      minIndependentEpisodes: 10,
      trainFilledBatches: 2,
      testFilledBatches: 2,
      trainNetPnlUsd: D('10'),
      testNetPnlUsd: D('10'),
      testDeltaVsHoldUsd: D('5'),
      metadataComplete: true,
      strictExecutionEvidence: true,
      oneLegStressPassed: true,
      upperBoundEpisodeCount: 2,
    });
    expect(verdict.verdict).toBe('SAMPLE_INSUFFICIENT');
  });

  it('labels public L2 depth as an observed upper bound, not strict positive', () => {
    const verdict = determineCandidatePoolVerdict({
      trainIndependentEpisodes: 20,
      testIndependentEpisodes: 20,
      minIndependentEpisodes: 10,
      trainFilledBatches: 20,
      testFilledBatches: 20,
      trainNetPnlUsd: D('10'),
      testNetPnlUsd: D('10'),
      testDeltaVsHoldUsd: D('5'),
      metadataComplete: true,
      strictExecutionEvidence: false,
      oneLegStressPassed: true,
      upperBoundEpisodeCount: 20,
    });
    expect(verdict.verdict).toBe('OBSERVED_UPPER_BOUND');
  });

  it('requires positive train, test and hold delta for strict positive evidence', () => {
    const positive = determineCandidatePoolVerdict({
      trainIndependentEpisodes: 20,
      testIndependentEpisodes: 20,
      minIndependentEpisodes: 10,
      trainFilledBatches: 20,
      testFilledBatches: 20,
      trainNetPnlUsd: D('10'),
      testNetPnlUsd: D('10'),
      testDeltaVsHoldUsd: D('5'),
      metadataComplete: true,
      strictExecutionEvidence: true,
      oneLegStressPassed: true,
      upperBoundEpisodeCount: 20,
    });
    expect(positive.verdict).toBe('STRICT_POSITIVE');

    const negative = determineCandidatePoolVerdict({
      trainIndependentEpisodes: 20,
      testIndependentEpisodes: 20,
      minIndependentEpisodes: 10,
      trainFilledBatches: 20,
      testFilledBatches: 20,
      trainNetPnlUsd: D('10'),
      testNetPnlUsd: D('-1'),
      testDeltaVsHoldUsd: D('-2'),
      metadataComplete: true,
      strictExecutionEvidence: true,
      oneLegStressPassed: true,
      upperBoundEpisodeCount: 20,
    });
    expect(negative.verdict).toBe('NEGATIVE');
  });
});
