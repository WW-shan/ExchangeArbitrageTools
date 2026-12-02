import { describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import {
  Decimal,
  type MarketMetadata,
  type OrderBookSnapshot,
  type TickerSnapshot,
} from '@arb/core';
import type { CanonicalTicker, SpotGroup } from '../discover-multivenue-live.js';
import {
  TwoWayCandidateStore,
  bookFingerprint,
  buildTwoWayIdentityReport,
  evaluateTwoWayObservation,
  normalizeTwoWayBook,
  selectTwoWayCandidates,
  type TwoWayActivity,
  type TwoWayCandidate,
  type TwoWayObservation,
} from '../lib/two-way-candidates.js';

function market(venueId: string, fee = '10'): MarketMetadata {
  return {
    venueId,
    exchangeSymbol: 'NPC/USDT',
    unifiedSymbol: 'NPC/USDT',
    base: 'NPC',
    quote: 'USDT',
    active: true,
    pricePrecision: 4,
    amountPrecision: 4,
    feeTakerBps: new Decimal(fee),
    feeProvenance: 'ccxt',
  };
}

function ticker(
  venueId: string,
  bid: string,
  ask: string,
  volume = '1000000',
  fee = '10',
): CanonicalTicker {
  const row = market(venueId, fee);
  const snapshot: TickerSnapshot = {
    venueId,
    exchangeSymbol: row.exchangeSymbol,
    bid: new Decimal(bid),
    ask: new Decimal(ask),
    quoteVolume: new Decimal(volume),
    timestamp: 10_000,
  };
  return {
    venueId,
    marketType: 'spot',
    market: row,
    exchangeSymbol: row.exchangeSymbol,
    base: row.base,
    quote: row.quote,
    bid: snapshot.bid!,
    ask: snapshot.ask!,
    ...(snapshot.quoteVolume ? { quoteVolume: snapshot.quoteVolume } : {}),
    timestamp: snapshot.timestamp,
    takerFeeBps: new Decimal(fee),
    feeSource: 'market',
    rawTicker: snapshot,
  };
}

function group(left: CanonicalTicker, right: CanonicalTicker): SpotGroup {
  return {
    key: 'contract:USDT:ethereum:0xnpc',
    base: 'NPC',
    baseSymbols: ['NPC'],
    quote: 'USDT',
    venues: [left, right],
    identityStatus: 'verified',
    assetIdentityVerified: true,
    executable: true,
    contract: { chain: 'ethereum', address: '0xnpc' },
  };
}

function activity(): TwoWayActivity {
  return {
    evidence: 'BOTH_SIDES',
    windowMs: 60_000,
    byVenue: [
      {
        venueId: 'gateio',
        exchangeSymbol: 'NPC/USDT',
        state: 'ACTIVE',
        tradesPersisted: 60,
        nearbyTradeCount: 10,
        lastTradeReceivedAt: 9_000,
      },
      {
        venueId: 'bitget',
        exchangeSymbol: 'NPC/USDT',
        state: 'ACTIVE',
        tradesPersisted: 30,
        nearbyTradeCount: 5,
        lastTradeReceivedAt: 9_000,
      },
    ],
  };
}

function candidate(left: CanonicalTicker, right: CanonicalTicker): TwoWayCandidate {
  const selected = selectTwoWayCandidates([group(left, right)], {
    venues: ['gateio', 'bitget'],
    maxCandidates: 1,
    maxVenueSpreadBps: new Decimal(300),
    minVolumeUsd: new Decimal(1_000),
  });
  if (!selected[0]) throw new Error('candidate not selected');
  return selected[0];
}

function book(venueId: string, bid: string, ask: string, receivedAt: number): OrderBookSnapshot {
  return {
    venueId,
    exchangeSymbol: 'NPC/USDT',
    fetchedAt: receivedAt,
    receivedAt,
    exchangeTimestamp: receivedAt,
    bids: [{ price: new Decimal(bid), amount: new Decimal('1000') }],
    asks: [{ price: new Decimal(ask), amount: new Decimal('1000') }],
    source: 'websocket',
  };
}

describe('two-way candidate selection', () => {
  it('keeps an active one-way candidate even when the reverse cross is larger', () => {
    const selected = candidate(
      ticker('gateio', '100', '100.1'),
      ticker('bitget', '100.7', '101.1'),
    );
    expect(selected.base).toBe('NPC');
    expect(new Decimal(selected.maxAbsBboCrossBps!).gt(100)).toBe(true);
    expect(selected.bboDirections.some((row) => row.buyVenueId === 'gateio')).toBe(true);
    expect(selected.bboDirections.some((row) => row.buyVenueId === 'bitget')).toBe(true);
  });

  it('deduplicates economic book fingerprints while preserving raw timestamps separately', () => {
    const first = book('gateio', '100', '100.1', 10_000);
    const second = book('gateio', '100', '100.1', 20_000);
    expect(bookFingerprint(first)).toBe(bookFingerprint(second));
  });
});

describe('two-way evaluation', () => {
  it('keeps net and pnl UNKNOWN when either venue fee is unknown', () => {
    const selected = candidate(
      ticker('gateio', '100', '100.1', '1000000', '10'),
      ticker('bitget', '100.7', '101.1', '1000000', '0'),
    );
    const bitget = selected.venues.find((venue) => venue.venueId === 'bitget')!;
    bitget.feeSource = 'unknown';
    delete bitget.takerFeeBps;
    const books = new Map([
      [
        'gateio',
        normalizeTwoWayBook(
          book('gateio', '100', '100.1', 10_000),
          selected.venues[0]!,
          selected.identityKey,
        )!,
      ],
      [
        'bitget',
        normalizeTwoWayBook(
          book('bitget', '100.7', '101.1', 10_000),
          selected.venues[1]!,
          selected.identityKey,
        )!,
      ],
    ]);
    const observation = evaluateTwoWayObservation(selected, books, 10_500, {
      clipUsd: new Decimal(5),
      maxBookAgeMs: 5_000,
      maxPairSkewMs: 1_500,
      activity: activity(),
    });
    expect(observation.status).toBe('VALID');
    const gateToBitget = observation.directions.find(
      (row) => row.buyVenueId === 'gateio' && row.sellVenueId === 'bitget',
    )!;
    expect(gateToBitget.feeStatus).toBe('UNKNOWN');
    expect(gateToBitget.netBps).toBeNull();
    expect(gateToBitget.pnlUsd).toBeNull();
    expect(gateToBitget.grossBps).not.toBeUndefined();
  });
});

function observation(observedAt: number, positiveDirections: string[]): TwoWayObservation {
  return {
    identityKey: 'ethereum:0xnpc',
    observedAt,
    fingerprint: `fp-${observedAt}`,
    status: 'VALID',
    pairSkewMs: 0,
    exchangeSkewMs: 0,
    directions: [],
    bestDirection: positiveDirections[0] ?? null,
    positiveDirections,
    bothPositive: positiveDirections.length >= 2,
    activity: activity(),
  };
}

describe('two-way report', () => {
  it('does not count a direction change through a zero-positive observation as a crossing', () => {
    const selected = candidate(
      ticker('gateio', '100', '100.1'),
      ticker('bitget', '100.7', '101.1'),
    );
    const report = buildTwoWayIdentityReport(
      selected,
      [
        observation(10_000, ['gateio->bitget']),
        observation(11_000, []),
        observation(12_000, ['bitget->gateio']),
      ],
      activity(),
      0,
      { endAt: 13_000, minCycleObservations: 1 },
    );
    expect(report.priceCrossings).toBe(0);
  });

  it('counts adjacent single-direction flips as a crossing', () => {
    const selected = candidate(
      ticker('gateio', '100', '100.1'),
      ticker('bitget', '100.7', '101.1'),
    );
    const report = buildTwoWayIdentityReport(
      selected,
      [observation(10_000, ['gateio->bitget']), observation(11_000, ['bitget->gateio'])],
      activity(),
      0,
      { endAt: 12_000, minCycleObservations: 1 },
    );
    expect(report.priceCrossings).toBe(1);
  });

  it('returns null activity per minute for an empty short sample', () => {
    const selected = candidate(
      ticker('gateio', '100', '100.1'),
      ticker('bitget', '100.7', '101.1'),
    );
    const report = buildTwoWayIdentityReport(selected, [], activity(), 0, { endAt: 10_000 });
    expect(report.activityTradesPerMinute).toBeNull();
    expect(report.cycleStatus).toBe('INSUFFICIENT_DATA');
  });
});

describe('two-way persistence', () => {
  it('stores raw books and observations with identity and fee evidence', () => {
    const database = new DatabaseSync(':memory:');
    const selected = candidate(
      ticker('gateio', '100', '100.1'),
      ticker('bitget', '100.7', '101.1'),
    );
    const store = new TwoWayCandidateStore({ database, sessionId: 'test-session' });
    store.recordSession({ researchOnly: true }, 1);
    store.recordCandidate(selected);
    const normalized = normalizeTwoWayBook(
      book('gateio', '100', '100.1', 10_000),
      selected.venues[0]!,
      selected.identityKey,
    )!;
    store.recordBook(normalized);
    const observation = evaluateTwoWayObservation(
      selected,
      new Map([
        ['gateio', normalized],
        [
          'bitget',
          normalizeTwoWayBook(
            book('bitget', '100.7', '101.1', 10_000),
            selected.venues[1]!,
            selected.identityKey,
          )!,
        ],
      ]),
      10_500,
      {
        clipUsd: new Decimal(5),
        maxBookAgeMs: 5_000,
        maxPairSkewMs: 1_500,
        activity: activity(),
      },
    );
    store.recordObservation(observation);
    const raw = database
      .prepare(`SELECT identity_key, fee_source, received_at FROM two_way_books`)
      .get() as Record<string, unknown>;
    expect(raw.identity_key).toBe(selected.identityKey);
    expect(raw.fee_source).toBe('ccxt');
    expect(Number(raw.received_at)).toBe(10_000);
    const stored = database
      .prepare(`SELECT identity_key, status, directions_json FROM two_way_observations`)
      .get() as Record<string, unknown>;
    expect(stored.identity_key).toBe(selected.identityKey);
    expect(stored.status).toBe('VALID');
    expect(String(stored.directions_json)).toContain('gateio');
    database.close();
  });
});
