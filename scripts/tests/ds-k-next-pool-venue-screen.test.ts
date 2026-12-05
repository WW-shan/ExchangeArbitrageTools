import { describe, expect, it } from 'vitest';
import { Decimal, type OrderBookSnapshot } from '@arb/core';
import { screenVenueTradability, topOfBookNotionalUsd } from '../ds-k-next-pool.js';

interface VenueScreenMetrics {
  venueId: string;
  quoteVolumeUsd: Decimal | null;
  liveTradesPerMinute: number | null;
  historicalTradesPerMinute: number | null;
  bestBidNotionalUsd: Decimal | null;
  bestAskNotionalUsd: Decimal | null;
}

function metrics(overrides: Partial<VenueScreenMetrics> = {}): VenueScreenMetrics {
  return {
    venueId: 'gateio',
    quoteVolumeUsd: new Decimal(50_000),
    liveTradesPerMinute: 1,
    historicalTradesPerMinute: null,
    bestBidNotionalUsd: new Decimal(50),
    bestAskNotionalUsd: new Decimal(50),
    ...overrides,
  };
}

const thresholds = {
  minVenueVolumeUsd: new Decimal(50_000),
  minVenueTradesPerMinute: new Decimal(1),
  minTopOfBookNotionalUsd: new Decimal(50),
};

describe('ds-k-next-pool per-venue tradability screen', () => {
  it('admits both venues only when every floor is met', () => {
    expect(
      screenVenueTradability([metrics(), metrics({ venueId: 'bitget' })], thresholds),
    ).toBeNull();
  });

  it('rejects a venue below the quote-volume floor', () => {
    expect(
      screenVenueTradability(
        [
          metrics({ venueId: 'gateio', quoteVolumeUsd: new Decimal(100_000) }),
          metrics({ venueId: 'bitget', quoteVolumeUsd: new Decimal(49_999) }),
        ],
        thresholds,
      ),
    ).toEqual({ venueId: 'bitget', reason: 'below_min_venue_volume_usd:bitget' });
  });

  it('rejects a venue whose quote volume is unknown', () => {
    expect(
      screenVenueTradability(
        [metrics({ venueId: 'gateio', quoteVolumeUsd: null }), metrics({ venueId: 'bitget' })],
        thresholds,
      ),
    ).toEqual({ venueId: 'gateio', reason: 'missing_venue_volume_usd:gateio' });
  });

  it('rejects a venue below the public-trade-frequency floor', () => {
    expect(
      screenVenueTradability(
        [
          metrics({ venueId: 'gateio', liveTradesPerMinute: 1.5 }),
          metrics({ venueId: 'bitget', liveTradesPerMinute: 0.99 }),
        ],
        thresholds,
      ),
    ).toEqual({
      venueId: 'bitget',
      reason: 'below_min_venue_trades_per_minute:bitget',
    });
  });

  it('uses historical venue evidence when live evidence is unavailable', () => {
    expect(
      screenVenueTradability(
        [
          metrics({ venueId: 'gateio', liveTradesPerMinute: null, historicalTradesPerMinute: 2 }),
          metrics({ venueId: 'bitget', liveTradesPerMinute: null, historicalTradesPerMinute: 1 }),
        ],
        thresholds,
      ),
    ).toBeNull();
  });

  it('rejects a venue whose trade frequency cannot be measured', () => {
    expect(
      screenVenueTradability(
        [
          metrics({ venueId: 'gateio', liveTradesPerMinute: 2, historicalTradesPerMinute: null }),
          metrics({
            venueId: 'bitget',
            liveTradesPerMinute: null,
            historicalTradesPerMinute: null,
          }),
        ],
        thresholds,
      ),
    ).toEqual({
      venueId: 'bitget',
      reason: 'missing_venue_trades_per_minute:bitget',
    });
  });

  it('rejects a venue below the best-bid notional floor', () => {
    expect(
      screenVenueTradability(
        [
          metrics({ venueId: 'gateio', bestBidNotionalUsd: new Decimal(49) }),
          metrics({ venueId: 'bitget' }),
        ],
        thresholds,
      ),
    ).toEqual({
      venueId: 'gateio',
      reason: 'below_min_top_of_book_notional_usd:gateio:bid',
    });
  });

  it('rejects a venue below the best-ask notional floor', () => {
    expect(
      screenVenueTradability(
        [
          metrics({ venueId: 'gateio' }),
          metrics({ venueId: 'bitget', bestAskNotionalUsd: new Decimal(49) }),
        ],
        thresholds,
      ),
    ).toEqual({
      venueId: 'bitget',
      reason: 'below_min_top_of_book_notional_usd:bitget:ask',
    });
  });

  it('rejects a venue whose best-book side is unmeasurable', () => {
    expect(
      screenVenueTradability(
        [metrics({ venueId: 'gateio', bestBidNotionalUsd: null }), metrics({ venueId: 'bitget' })],
        thresholds,
      ),
    ).toEqual({
      venueId: 'gateio',
      reason: 'missing_top_of_book_notional_usd:gateio:bid',
    });
  });
});

describe('ds-k-next-pool top-of-book notional measurement', () => {
  it('uses the best bid and best ask even when levels are unsorted', () => {
    const book: OrderBookSnapshot = {
      venueId: 'gateio',
      exchangeSymbol: 'ABC/USDT',
      fetchedAt: 1,
      source: 'rest',
      bids: [
        { price: new Decimal(90), amount: new Decimal(1) },
        { price: new Decimal(100), amount: new Decimal(0.3) },
      ],
      asks: [
        { price: new Decimal(110), amount: new Decimal(0.2) },
        { price: new Decimal(105), amount: new Decimal(0.6) },
      ],
    };

    expect(topOfBookNotionalUsd(book)).toEqual({
      bestBidNotionalUsd: new Decimal(30),
      bestAskNotionalUsd: new Decimal(63),
    });
  });

  it('returns unknown for a missing book side', () => {
    const book: OrderBookSnapshot = {
      venueId: 'gateio',
      exchangeSymbol: 'ABC/USDT',
      fetchedAt: 1,
      source: 'rest',
      bids: [],
      asks: [{ price: new Decimal(1), amount: new Decimal(50) }],
    };

    expect(topOfBookNotionalUsd(book)).toEqual({
      bestBidNotionalUsd: null,
      bestAskNotionalUsd: new Decimal(50),
    });
  });
});
