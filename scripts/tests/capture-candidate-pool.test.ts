import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { Decimal, type OrderBookSnapshot } from '@arb/core';
import {
  buildCandidateObservation,
  buildCandidateObservationError,
  buildCandidatePool,
  CandidatePoolStore,
  extractCandidateRows,
  extractGeneratedAt,
  knownSymbolConflict,
  summarizeCandidateEpisodes,
  type CandidateObservation,
  type CandidateSource,
  type CandidatePoolEntry,
  type EpisodeObservationInput,
} from '../lib/candidate-pool.js';

const D = (value: string | number): Decimal => new Decimal(value);

const IDENTITY = {
  chain: 'bsc',
  address: '0x1111111111111111111111111111111111111111',
};

const ADDRESS_BY_BASE: Record<string, string> = {
  KOR: '0x1111111111111111111111111111111111111111',
  ZKL: '0x2222222222222222222222222222222222222222',
  LIT: '0x3333333333333333333333333333333333333333',
  RAVE: '0x4444444444444444444444444444444444444444',
  UP: '0x5555555555555555555555555555555555555555',
  UNITAS: '0x6666666666666666666666666666666666666666',
  SYMBOLONLY: '0x7777777777777777777777777777777777777777',
};

function row(input: {
  base: string;
  buyVenueId: string;
  sellVenueId: string;
  notional?: string;
  netBps?: string;
  buyFeeBps?: string;
  sellFeeBps?: string;
  identity?: Record<string, unknown> | null;
  transfer?: Record<string, unknown> | null;
}): Record<string, unknown> {
  return {
    base: input.base,
    quote: 'USDT',
    buyVenueId: input.buyVenueId,
    sellVenueId: input.sellVenueId,
    buySymbol: `${input.base}/USDT`,
    sellSymbol: `${input.base}/USDT`,
    requestedNotionalUsd: input.notional ?? '20',
    grossBps: input.netBps ?? '100',
    netBps: input.netBps ?? '100',
    pnlUsd: '1',
    buyFeeBps: input.buyFeeBps ?? '10',
    sellFeeBps: input.sellFeeBps ?? '10',
    identity:
      input.identity === undefined
        ? {
            chain: 'bsc',
            address: ADDRESS_BY_BASE[input.base] ?? '0x9999999999999999999999999999999999999999',
          }
        : input.identity,
    transfer:
      input.transfer === undefined
        ? { symbol: input.base, verdict: 'blocked', reasons: [], routes: [] }
        : input.transfer,
    mode: 'inventory_only',
    executionStatus: 'PUBLIC_DEPTH_CANDIDATE_NOT_AN_ORDER_OR_REALIZED_PNL',
  };
}

function source(rows: readonly unknown[], path = 'fixture.json'): CandidateSource {
  return { path, generatedAt: '2026-12-01T00:00:00.000Z', rows };
}

function entry(overrides: Partial<CandidatePoolEntry> = {}): CandidatePoolEntry {
  return {
    key: 'KOR|kucoin|gateio',
    identityKey: 'base:0x1111111111111111111111111111111111111111',
    base: 'KOR',
    quote: 'USDT',
    buyVenueId: 'kucoin',
    sellVenueId: 'gateio',
    buySymbol: 'KOR/USDT',
    sellSymbol: 'KOR/USDT',
    seedGrossBps: '100',
    seedNetBps: '90',
    seedPnlUsd: '0.18',
    seedRequestedNotionalUsd: '20',
    buyFeeBps: '10',
    sellFeeBps: '10',
    identity: IDENTITY,
    transfer: { symbol: 'KOR', verdict: 'blocked', reasons: [], routes: [] },
    mode: 'inventory_only',
    executionStatus: 'PUBLIC_DEPTH_CANDIDATE_NOT_AN_ORDER_OR_REALIZED_PNL',
    variants: [
      {
        sourcePath: 'fixture.json',
        sourceGeneratedAt: '2026-12-01T00:00:00.000Z',
        requestedNotionalUsd: '20',
        grossBps: '100',
        netBps: '90',
        pnlUsd: '0.18',
        transferVerdict: 'blocked',
      },
    ],
    ...overrides,
  };
}

function book(input: {
  bids: Array<[string, string]>;
  asks: Array<[string, string]>;
  venueId?: string;
  fetchedAt?: number;
  receivedAt?: number;
  exchangeTimestamp?: number;
}): OrderBookSnapshot {
  return {
    venueId: input.venueId ?? 'kucoin',
    exchangeSymbol: 'KOR/USDT',
    fetchedAt: input.fetchedAt ?? 1000,
    receivedAt: input.receivedAt ?? input.fetchedAt ?? 1000,
    ...(input.exchangeTimestamp !== undefined
      ? { exchangeTimestamp: input.exchangeTimestamp }
      : {}),
    bids: input.bids.map(([price, amount]) => ({ price: D(price), amount: D(amount) })),
    asks: input.asks.map(([price, amount]) => ({ price: D(price), amount: D(amount) })),
    source: 'rest',
  };
}

describe('candidate pool loading', () => {
  it('dedupes by base+direction at one notional and selects different coins per direction', () => {
    const rows = [
      row({
        base: 'KOR',
        buyVenueId: 'kucoin',
        sellVenueId: 'gateio',
        notional: '5',
        netBps: '500',
      }),
      row({
        base: 'KOR',
        buyVenueId: 'kucoin',
        sellVenueId: 'gateio',
        notional: '20',
        netBps: '50',
      }),
      row({ base: 'KOR', buyVenueId: 'kucoin', sellVenueId: 'bitget', netBps: '40' }),
      row({ base: 'ZKL', buyVenueId: 'gateio', sellVenueId: 'bitget', netBps: '80' }),
      row({ base: 'LIT', buyVenueId: 'htx', sellVenueId: 'gateio', netBps: '70' }),
      row({ base: 'RAVE', buyVenueId: 'htx', sellVenueId: 'kucoin', netBps: '60' }),
      row({ base: 'UP', buyVenueId: 'gateio', sellVenueId: 'bitget', netBps: '9999' }),
      row({ base: 'SYMBOLONLY', buyVenueId: 'gateio', sellVenueId: 'kucoin', identity: null }),
    ];
    const result = buildCandidatePool([source(rows), source(rows.slice(0, 2), 'second.json')], {
      venues: ['gateio', 'bitget', 'kucoin', 'htx'],
      targetNotionalUsd: D('20'),
      maxCandidates: 10,
      maxPerBase: 1,
      maxPerDirection: 1,
    });
    expect(result.entries).toHaveLength(4);
    expect(result.entries.map((item) => item.base).sort()).toEqual(['KOR', 'LIT', 'RAVE', 'ZKL']);
    const kor = result.entries.find((item) => item.base === 'KOR')!;
    expect(kor.buyVenueId).toBe('kucoin');
    expect(kor.sellVenueId).toBe('gateio');
    expect(kor.seedRequestedNotionalUsd).toBe('20');
    expect(kor.variants.length).toBeGreaterThanOrEqual(2);
    expect(
      new Set(result.entries.map((item) => `${item.buyVenueId}>${item.sellVenueId}`)).size,
    ).toBe(result.entries.length);
    expect(result.stats.rowsRejected).toBe(2);
    expect(result.stats.duplicateRows).toBeGreaterThanOrEqual(2);
  });

  it('rejects the UP symbol collision and requires chain+address identity', () => {
    expect(knownSymbolConflict('UP', 'gateio', 'bitget')).toContain('Superform');
    expect(knownSymbolConflict('UNITAS', 'gateio', 'bitget')).toContain('UNITAS');
    const result = buildCandidatePool(
      [
        source([
          row({ base: 'UP', buyVenueId: 'bitget', sellVenueId: 'gateio' }),
          row({ base: 'UNITAS', buyVenueId: 'bitget', sellVenueId: 'gateio', identity: null }),
          row({ base: 'KOR', buyVenueId: 'kucoin', sellVenueId: 'gateio' }),
        ]),
      ],
      { venues: ['gateio', 'bitget', 'kucoin'], maxCandidates: 10 },
    );
    expect(result.entries.map((item) => item.base)).toEqual(['KOR']);
    expect(result.stats.rowsRejected).toBe(2);
  });

  it('allows different coins to share a venue direction by default', () => {
    const result = buildCandidatePool(
      [
        source([
          row({ base: 'KOR', buyVenueId: 'htx', sellVenueId: 'gateio', netBps: '100' }),
          row({ base: 'ZKL', buyVenueId: 'htx', sellVenueId: 'gateio', netBps: '90' }),
          row({ base: 'RAVE', buyVenueId: 'htx', sellVenueId: 'gateio', netBps: '80' }),
        ]),
      ],
      {
        venues: ['htx', 'gateio'],
        maxCandidates: 20,
        maxPerBase: 1,
        maxPerIdentity: 1,
      },
    );
    expect(result.entries.map((item) => item.base).sort()).toEqual(['KOR', 'RAVE', 'ZKL']);
  });

  it('extracts candidate rows and generatedAt from scanner reports', () => {
    const document = {
      generatedAt: '2026-12-01T12:44:51.722Z',
      executableInventoryCandidates: [{ base: 'KOR' }],
    };
    expect(extractCandidateRows(document)).toEqual([{ base: 'KOR' }]);
    expect(extractGeneratedAt(document)).toBe('2026-12-01T12:44:51.722Z');
    expect(() => extractCandidateRows({ other: [] })).toThrow('executableInventoryCandidates');
  });
});

describe('candidate observations', () => {
  it('records one notional per snapshot with fees, depth coverage, and observation error', () => {
    const observation = buildCandidateObservation({
      entry: entry(),
      cycle: 3,
      notionalUsd: D('10'),
      buyBook: book({
        bids: [['0.99', '100']],
        asks: [['1', '100']],
        venueId: 'kucoin',
        fetchedAt: 1000,
        receivedAt: 1001,
        exchangeTimestamp: 990,
      }),
      sellBook: book({
        bids: [['1.1', '100']],
        asks: [['1.11', '100']],
        venueId: 'gateio',
        fetchedAt: 1005,
        receivedAt: 1006,
        exchangeTimestamp: 1000,
      }),
      observedAt: 1100,
      maxBookAgeMs: 5000,
    });
    expect(observation.cycle).toBe(3);
    expect(observation.notionalUsd).toBe('10');
    expect(observation.executable.ok).toBe(true);
    expect(observation.executable.grossBps).toBe('1000');
    expect(observation.executable.netBps).toBe('979');
    expect(observation.executable.researchNetPnlUsdNotRealized).toBe('0.979');
    expect(observation.depth.depthCoverageRatio).toBe('10');
    expect(observation.depth.oneSidedDepth).toBe(false);
    expect(observation.observationError.legGapMs).toBe(5);
    expect(observation.observationError.buyBookAgeMs).toBe(99);
    expect(observation.observationError.sellBookAgeMs).toBe(94);
    expect(observation.observationError.exchangeTimestampGapMs).toBe(10);
    expect(observation.observationError.stale).toBe(false);
    expect(observation.researchOnly).toBe(true);
    expect(observation.pnlInterpretation).toBe(
      'single-snapshot-depth-estimate-not-realized-income',
    );
  });

  it('marks a missing sell leg as insufficient depth instead of inventing a profit', () => {
    const observation = buildCandidateObservation({
      entry: entry(),
      cycle: 0,
      notionalUsd: D('10'),
      buyBook: book({ bids: [['0.99', '100']], asks: [['1', '100']] }),
      sellBook: book({ bids: [['1.1', '1']], asks: [['1.11', '100']], venueId: 'gateio' }),
      observedAt: 2000,
    });
    expect(observation.executable.ok).toBe(false);
    expect(observation.executable.failure).toBe('insufficient_sell_depth');
    expect(observation.executable.netBps).toBeNull();
    expect(observation.executable.researchNetPnlUsdNotRealized).toBeNull();
  });

  it('computes book imbalance and depth within bps bounds', () => {
    const observation = buildCandidateObservation({
      entry: entry(),
      cycle: 0,
      notionalUsd: D('10'),
      buyBook: book({ bids: [['1', '10']], asks: [['1.01', '10']] }),
      sellBook: book({ bids: [['1.02', '10']], asks: [['1.03', '10']], venueId: 'gateio' }),
      observedAt: 3000,
    });
    expect(observation.depth.buyBook.bestBid).toBe('1');
    expect(observation.depth.buyBook.bestAsk).toBe('1.01');
    expect(observation.depth.buyBook.spreadBps).toBe('100');
    expect(Number(observation.depth.buyBook.top10Imbalance)).toBeCloseTo(-0.004975, 5);
    expect(observation.depth.buyBook.bidNotionalWithin100Bps).toBe('10');
    expect(observation.depth.buyBook.askNotionalWithin100Bps).toBe('10.1');
  });
});

describe('candidate pool persistence', () => {
  it('stores one row per candidate/cycle and never a cumulative PnL column', () => {
    const database = new DatabaseSync(':memory:');
    const store = new CandidatePoolStore({ database, clock: () => 5000 });
    try {
      store.recordRunStart({
        runId: 'run-1',
        startedAt: 1000,
        entries: [entry()],
        config: { test: true },
      });
      const observation = buildCandidateObservation({
        entry: entry(),
        cycle: 0,
        notionalUsd: D('10'),
        buyBook: book({ bids: [['0.99', '100']], asks: [['1', '100']] }),
        sellBook: book({ bids: [['1.1', '100']], asks: [['1.11', '100']], venueId: 'gateio' }),
        observedAt: 1100,
      });
      store.recordObservation('run-1', observation);
      store.recordError(
        'run-1',
        buildCandidateObservationError({
          entry: entry(),
          cycle: 1,
          notionalUsd: D('10'),
          observedAt: 1200,
          error: 'timeout',
        }),
      );
      store.recordCycle({
        runId: 'run-1',
        cycle: 0,
        startedAt: 1000,
        finishedAt: 1100,
        candidates: 1,
        observations: 1,
        errors: 0,
      });

      const columns = (
        database.prepare('PRAGMA table_info(candidate_pool_observations)').all() as Array<{
          name: string;
        }>
      ).map((column) => column.name);
      expect(columns).not.toContain('total_pnl');
      expect(columns).toContain('research_net_pnl_usd_not_realized');
      const rows = database
        .prepare(
          `SELECT cycle, candidate_key, identity_key, net_bps, error, payload_json
           FROM candidate_pool_observations ORDER BY cycle`,
        )
        .all() as Array<Record<string, unknown>>;
      expect(rows).toHaveLength(2);
      expect(rows[0]!.net_bps).toBe('979');
      expect(rows[0]!.identity_key).toBe(entry().identityKey);
      expect(rows[1]!.error).toBe('timeout');
      const payload = JSON.parse(String(rows[0]!.payload_json)) as CandidateObservation;
      expect(payload.researchOnly).toBe(true);
      expect(store.stats()).toMatchObject({
        totalRows: 2,
        validRows: 1,
        errorRows: 1,
        distinctCandidates: 1,
        distinctCycles: 2,
      });
    } finally {
      store.close();
    }
  });
});

describe('episode summaries', () => {
  it('segments contiguous opportunity cycles and measures reversion', () => {
    const observations: EpisodeObservationInput[] = [
      { candidateKey: entry().key, cycle: 0, observedAt: 1000, netBps: '10', error: null },
      { candidateKey: entry().key, cycle: 1, observedAt: 2000, netBps: '20', error: null },
      { candidateKey: entry().key, cycle: 2, observedAt: 3000, netBps: '4', error: null },
      { candidateKey: entry().key, cycle: 3, observedAt: 4000, netBps: '30', error: null },
      { candidateKey: entry().key, cycle: 4, observedAt: 5000, netBps: '40', error: null },
      { candidateKey: entry().key, cycle: 5, observedAt: 6000, netBps: '1', error: null },
    ];
    const [summary] = summarizeCandidateEpisodes({
      entries: [entry()],
      observations,
      thresholdBps: D('5'),
    });
    expect(summary!.episodeCount).toBe(2);
    expect(summary!.opportunityCycles).toBe(4);
    expect(summary!.opportunityRate).toBeCloseTo(4 / 6, 6);
    expect(summary!.episodes[0]!.reversionBps).toBe('16');
    expect(summary!.episodes[1]!.reversionBps).toBe('39');
    expect(summary!.medianReversionBps).toBe('27.5');
    expect(summary!.latestNetBps).toBe('1');
  });

  it('breaks an episode when cycle numbers skip', () => {
    const observations: EpisodeObservationInput[] = [
      { candidateKey: entry().key, cycle: 0, observedAt: 1000, netBps: '10', error: null },
      { candidateKey: entry().key, cycle: 2, observedAt: 3000, netBps: '20', error: null },
    ];
    const [summary] = summarizeCandidateEpisodes({
      entries: [entry()],
      observations,
      thresholdBps: D('5'),
    });
    expect(summary!.episodeCount).toBe(2);
  });
});
