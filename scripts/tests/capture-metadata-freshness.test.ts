import { describe, expect, it } from 'vitest';
import {
  Decimal,
  type CurrencyMetadata,
  type MarketMetadata,
  type OrderBookSnapshot,
  type TickerSnapshot,
} from '@arb/core';
import {
  buildSpotIdentityAnalysis,
  type BuildSpotGroupsOptions,
  type VenueTickerInput,
} from '../discover-multivenue-live.js';
import {
  buildTwoWayIdentityReport,
  evaluateTwoWayObservation,
  normalizeTwoWayBook,
  selectTwoWayCandidates,
  type TwoWayActivity,
} from '../lib/two-way-candidates.js';

const D = (value: string | number): Decimal => new Decimal(value);
const NOW = 1_700_000_000_000;
const CONTRACT = `0x${'a'.repeat(40)}`;

function market(
  venueId: string,
  options: { fee?: string; feeProvenance?: MarketMetadata['feeProvenance'] } = {},
): MarketMetadata {
  return {
    venueId,
    exchangeSymbol: 'CTR/USDT',
    unifiedSymbol: 'CTR/USDT',
    base: 'CTR',
    quote: 'USDT',
    active: true,
    pricePrecision: 8,
    amountPrecision: 8,
    ...(options.fee
      ? { feeTakerBps: D(options.fee), feeProvenance: options.feeProvenance ?? 'ccxt' }
      : {}),
  };
}

function ticker(
  venueId: string,
  timestamp: number,
  bid = '0.99',
  ask = '1.00',
  volume = '1000000',
): TickerSnapshot {
  return {
    venueId,
    exchangeSymbol: 'CTR/USDT',
    bid: D(bid),
    ask: D(ask),
    quoteVolume: D(volume),
    timestamp,
  };
}

function input(
  venueId: string,
  timestamp: number,
  options: { fee?: string; feeProvenance?: MarketMetadata['feeProvenance']; volume?: string } = {},
): VenueTickerInput {
  return {
    venueId,
    marketType: 'spot',
    market: market(venueId, options),
    ticker: ticker(venueId, timestamp, '0.99', '1.00', options.volume),
  };
}

function currencies(): Map<string, readonly CurrencyMetadata[]> {
  return new Map(
    ['weex', 'gateio'].map((venueId) => [
      venueId,
      [
        {
          venueId,
          code: 'CTR',
          networks: [
            {
              network: 'BSC',
              nativeName: 'BSC',
              address: CONTRACT,
              withdrawEnabled: true,
              depositEnabled: true,
              canArriveQuickly: true,
            },
          ],
        },
      ],
    ]),
  );
}

function options(allowStaleMetadataForResearch: boolean): BuildSpotGroupsOptions {
  return {
    quotes: ['USDT'],
    now: NOW,
    maxTickerAgeMs: 120_000,
    allowStaleMetadataForResearch,
    currenciesByVenue: currencies(),
  };
}

function activity(): TwoWayActivity {
  return {
    evidence: 'BOTH_SIDES',
    windowMs: 60_000,
    byVenue: ['weex', 'gateio'].map((venueId) => ({
      venueId,
      exchangeSymbol: 'CTR/USDT',
      state: 'ACTIVE',
      tradesPersisted: 10,
      nearbyTradeCount: 2,
      lastTradeReceivedAt: 9_000,
    })),
  };
}

function book(venueId: string, bid: string, ask: string, receivedAt: number): OrderBookSnapshot {
  return {
    venueId,
    exchangeSymbol: 'CTR/USDT',
    fetchedAt: receivedAt,
    receivedAt,
    exchangeTimestamp: receivedAt,
    bids: [{ price: D(bid), amount: D('10000') }],
    asks: [{ price: D(ask), amount: D('10000') }],
    source: 'websocket',
  };
}

function candidateWith(allowStaleMetadataForResearch: boolean, fee?: string) {
  const analysis = buildSpotIdentityAnalysis(
    [
      input('weex', NOW - 600_000, fee ? { fee } : {}),
      input('gateio', NOW - 5_000, fee ? { fee } : {}),
    ],
    options(allowStaleMetadataForResearch),
  );
  const candidate = selectTwoWayCandidates(analysis.verifiedGroups, {
    venues: ['weex', 'gateio'],
    bases: ['CTR'],
    maxCandidates: 1,
    minVolumeUsd: D('0'),
    maxVenueSpreadBps: D('10000'),
  })[0];
  if (!candidate) throw new Error('candidate not selected');
  return candidate;
}

describe('metadata freshness versus book freshness', () => {
  it('excludes stale ticker metadata by default', () => {
    const analysis = buildSpotIdentityAnalysis(
      [input('weex', NOW - 600_000), input('gateio', NOW - 5_000)],
      options(false),
    );
    expect(analysis.verifiedGroups).toHaveLength(0);
  });

  it('retains stale metadata only as an explicit research warning', () => {
    const analysis = buildSpotIdentityAnalysis(
      [input('weex', NOW - 600_000), input('gateio', NOW - 5_000)],
      options(true),
    );
    expect(analysis.verifiedGroups).toHaveLength(1);
    const weex = analysis.verifiedGroups[0]!.venues.find((venue) => venue.venueId === 'weex')!;
    expect(weex.metadataFreshness).toBe('stale');
    expect(weex.metadataAgeMs).toBe(600_000);

    const candidate = selectTwoWayCandidates(analysis.verifiedGroups, {
      venues: ['weex', 'gateio'],
      bases: ['CTR'],
      maxCandidates: 1,
    })[0]!;
    expect(candidate.metadataWarnings).toEqual(['stale_ticker_metadata:weex:600000ms']);
    expect(candidate.autoExecutionEligible).toBe(false);
  });

  it('keeps unknown fees UNKNOWN instead of substituting a default', () => {
    const candidate = candidateWith(true);
    expect(candidate.venues.map((venue) => venue.feeSource)).toEqual(['unknown', 'unknown']);
    expect(candidate.autoExecutionBlockers).toContain('unknown_taker_fee:weex');
    expect(candidate.autoExecutionBlockers).toContain('unknown_taker_fee:gateio');
  });

  it('allows fresh book observations for stale metadata but blocks auto execution', () => {
    const candidate = candidateWith(true, '10');
    const books = new Map([
      [
        'weex',
        normalizeTwoWayBook(
          book('weex', '1.05', '1.06', 10_000),
          candidate.venues.find((venue) => venue.venueId === 'weex')!,
          candidate.identityKey,
        )!,
      ],
      [
        'gateio',
        normalizeTwoWayBook(
          book('gateio', '0.99', '1.00', 10_010),
          candidate.venues.find((venue) => venue.venueId === 'gateio')!,
          candidate.identityKey,
        )!,
      ],
    ]);
    const observation = evaluateTwoWayObservation(candidate, books, 10_100, {
      clipUsd: D('5'),
      maxBookAgeMs: 5_000,
      maxPairSkewMs: 100,
      activity: activity(),
    });
    expect(observation.status).toBe('VALID');

    const report = buildTwoWayIdentityReport(candidate, [observation], activity(), 0, {
      endAt: 10_100,
      minCycleObservations: 1,
    });
    expect(report.metadataFreshness).toBe('stale');
    expect(report.autoExecutionEligible).toBe(false);
    expect(report.metadataWarnings).toContain('stale_ticker_metadata:weex:600000ms');
  });

  it('still rejects a stale WebSocket book even when ticker metadata is fresh', () => {
    const analysis = buildSpotIdentityAnalysis(
      [input('weex', NOW - 5_000, { fee: '10' }), input('gateio', NOW - 5_000, { fee: '10' })],
      options(true),
    );
    const candidate = selectTwoWayCandidates(analysis.verifiedGroups, {
      venues: ['weex', 'gateio'],
      bases: ['CTR'],
      maxCandidates: 1,
    })[0]!;
    const books = new Map([
      [
        'weex',
        normalizeTwoWayBook(
          book('weex', '1.05', '1.06', 9_000),
          candidate.venues.find((venue) => venue.venueId === 'weex')!,
          candidate.identityKey,
        )!,
      ],
      [
        'gateio',
        normalizeTwoWayBook(
          book('gateio', '0.99', '1.00', 9_000),
          candidate.venues.find((venue) => venue.venueId === 'gateio')!,
          candidate.identityKey,
        )!,
      ],
    ]);
    const observation = evaluateTwoWayObservation(candidate, books, 10_100, {
      clipUsd: D('5'),
      maxBookAgeMs: 1_000,
      maxPairSkewMs: 100,
      activity: activity(),
    });
    expect(observation.status).toBe('STALE_BOOK');
  });
});
