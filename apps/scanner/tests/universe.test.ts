import { describe, expect, it } from 'vitest';
import { Decimal, type MarketMetadata, type TickerSnapshot } from '@arb/core';
import { buildAutoCandidateUniverse, buildMarketUniverse } from '../src/universe.js';

const now = 1_700_000_000_000;

function market(venueId: string, base: string, quote: string): MarketMetadata {
  return {
    venueId,
    exchangeSymbol: `${base}/${quote}`,
    unifiedSymbol: `${base}/${quote}`,
    base,
    quote,
    active: true,
    pricePrecision: 3,
    amountPrecision: 3,
    amountStep: new Decimal('0.001'),
    priceStep: new Decimal('0.001'),
    feeTakerBps: new Decimal(10),
  };
}

function ticker(venueId: string, symbol: string, quoteVolume: string): TickerSnapshot {
  return {
    venueId,
    exchangeSymbol: symbol,
    quoteVolume: new Decimal(quoteVolume),
    timestamp: now,
  };
}

describe('market universe builder', () => {
  it('ranks by quote volume, filters small markets and applies tiers', () => {
    const markets = [
      market('gateio', 'CAKE', 'USDT'),
      market('gateio', 'ETH', 'USDT'),
      market('gateio', 'DOGE', 'USDT'),
      market('gateio', 'CAKE', 'USDC'),
    ];
    const tickers = [
      ticker('gateio', 'CAKE/USDT', '5000000'),
      ticker('gateio', 'ETH/USDT', '20000000'),
      ticker('gateio', 'DOGE/USDT', '100000'),
      ticker('gateio', 'CAKE/USDC', '2000000'),
    ];
    const universe = buildMarketUniverse({
      markets,
      tickers,
      quoteCurrencies: ['USDT', 'USDC'],
      maxBaseAssets: 2,
      minQuoteVolumeUsd: new Decimal('1000000'),
      now,
    });
    const usdt = universe.filter((entry) => entry.quote === 'USDT');
    expect(usdt.map((entry) => entry.base)).toEqual(['ETH', 'CAKE']);
    expect(usdt.every((entry) => entry.tier === 'top100')).toBe(true);
    expect(
      universe.find((entry) => entry.base === 'DOGE' && entry.quote === 'USDT'),
    ).toBeUndefined();
    expect(
      universe
        .find((entry) => entry.base === 'CAKE' && entry.quote === 'USDC')
        ?.quoteVolume24h?.toFixed(),
    ).toBe('2000000');
  });

  it('restricts the universe to explicit bases when configured', () => {
    const universe = buildMarketUniverse({
      markets: [market('gateio', 'CAKE', 'USDT'), market('gateio', 'ETH', 'USDT')],
      tickers: [],
      quoteCurrencies: ['USDT'],
      maxBaseAssets: 100,
      minQuoteVolumeUsd: new Decimal(0),
      explicitBaseAssets: ['CAKE'],
      now,
    });
    expect(universe.map((entry) => entry.base)).toEqual(['CAKE']);
  });

  it('keeps markets without ticker volume instead of dropping them', () => {
    const universe = buildMarketUniverse({
      markets: [market('gateio', 'CAKE', 'USDT')],
      tickers: [],
      quoteCurrencies: ['USDT'],
      maxBaseAssets: 10,
      minQuoteVolumeUsd: new Decimal('1000000'),
      now,
    });
    expect(universe).toHaveLength(1);
    expect(universe[0]?.quoteVolume24h).toBeUndefined();
  });
});

describe('auto candidate universe builder', () => {
  it('excludes high-volume BTC at the group ceiling but keeps a low-volume shared pair', () => {
    const venues = [
      {
        venueId: 'gateio',
        markets: [market('gateio', 'BTC', 'USDT'), market('gateio', 'CAKE', 'USDT')],
        tickers: [
          ticker('gateio', 'BTC/USDT', '25000000'),
          ticker('gateio', 'CAKE/USDT', '2000000'),
        ],
      },
      {
        venueId: 'bitget',
        markets: [market('bitget', 'BTC', 'USDT'), market('bitget', 'CAKE', 'USDT')],
        tickers: [
          ticker('bitget', 'BTC/USDT', '8000000'),
          ticker('bitget', 'CAKE/USDT', '3000000'),
        ],
      },
      {
        venueId: 'mexc',
        markets: [market('mexc', 'BTC', 'USDT')],
        tickers: [ticker('mexc', 'BTC/USDT', '9000000')],
      },
    ];

    const universe = buildAutoCandidateUniverse({
      venues,
      quoteCurrencies: ['USDT'],
      maxBaseAssets: 20,
      minQuoteVolumeUsd: new Decimal('1000000'),
      maxQuoteVolumeUsd: new Decimal('20000000'),
      minVenueCount: 2,
      now,
    });

    expect(universe.map((entry) => entry.base)).not.toContain('BTC');
    expect(universe.filter((entry) => entry.base === 'CAKE')).toHaveLength(2);
  });

  it('requires a shared pair to meet the configured minimum venue count', () => {
    const venues = [
      {
        venueId: 'gateio',
        markets: [market('gateio', 'AAA', 'USDT'), market('gateio', 'BBB', 'USDT')],
        tickers: [ticker('gateio', 'AAA/USDT', '2000000'), ticker('gateio', 'BBB/USDT', '5000000')],
      },
      {
        venueId: 'bitget',
        markets: [market('bitget', 'AAA', 'USDT'), market('bitget', 'BBB', 'USDT')],
        tickers: [ticker('bitget', 'AAA/USDT', '3000000'), ticker('bitget', 'BBB/USDT', '6000000')],
      },
      {
        venueId: 'mexc',
        markets: [market('mexc', 'AAA', 'USDT')],
        tickers: [ticker('mexc', 'AAA/USDT', '4000000')],
      },
    ];

    const universe = buildAutoCandidateUniverse({
      venues,
      quoteCurrencies: ['USDT'],
      maxBaseAssets: 20,
      minQuoteVolumeUsd: new Decimal('1000000'),
      minVenueCount: 3,
      now,
    });

    expect(new Set(universe.map((entry) => entry.base))).toEqual(new Set(['AAA']));
  });

  it('uses seed assets only as fallback slots instead of a permanent filter', () => {
    const venues = [
      {
        venueId: 'gateio',
        markets: [market('gateio', 'AAA', 'USDT'), market('gateio', 'WARD', 'USDT')],
        tickers: [
          ticker('gateio', 'AAA/USDT', '10000000'),
          ticker('gateio', 'WARD/USDT', '2000000'),
        ],
      },
      {
        venueId: 'bitget',
        markets: [market('bitget', 'AAA', 'USDT'), market('bitget', 'WARD', 'USDT')],
        tickers: [
          ticker('bitget', 'AAA/USDT', '9000000'),
          ticker('bitget', 'WARD/USDT', '1500000'),
        ],
      },
    ];

    const options = {
      venues,
      quoteCurrencies: ['USDT'],
      minQuoteVolumeUsd: new Decimal('1000000'),
      seedBaseAssets: ['WARD'],
      now,
    };
    const oneSlot = buildAutoCandidateUniverse({ ...options, maxBaseAssets: 1 });
    const twoSlots = buildAutoCandidateUniverse({ ...options, maxBaseAssets: 2 });

    expect(new Set(oneSlot.map((entry) => entry.base))).toEqual(new Set(['AAA']));
    expect(new Set(twoSlots.map((entry) => entry.base))).toEqual(new Set(['AAA', 'WARD']));
  });
});
