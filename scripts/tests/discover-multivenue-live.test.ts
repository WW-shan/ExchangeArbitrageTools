import { describe, expect, it } from 'vitest';
import {
  Decimal,
  type CurrencyMetadata,
  type MarketMetadata,
  type OrderBookSnapshot,
  type TickerSnapshot,
} from '@arb/core';
import {
  buildSpotGroups,
  buildAssetIdentityGroups,
  detectIsolatedSpotSignals,
  evaluateGroupDepth,
  screenCrossVenueSpreads,
  selectDepthTargets,
  simulateDepthTrade,
  type CanonicalTicker,
  type VenueTickerInput,
} from '../discover-multivenue-live.js';

const D = (value: string | number): Decimal => new Decimal(value);

function currency(
  venueId: string,
  code: string,
  network: string,
  address: string,
): CurrencyMetadata {
  return {
    venueId,
    code,
    networks: [
      {
        network,
        nativeName: network,
        address,
        withdrawEnabled: true,
        depositEnabled: true,
        canArriveQuickly: true,
      },
    ],
  };
}

function market(
  venueId: string,
  base = 'ABC',
  quote = 'USDT',
  overrides: Partial<MarketMetadata> = {},
): MarketMetadata {
  return {
    venueId,
    exchangeSymbol: `${base}/${quote}`,
    unifiedSymbol: `${base}/${quote}`,
    base,
    quote,
    active: true,
    pricePrecision: 8,
    amountPrecision: 8,
    minAmount: D('0.0001'),
    minNotional: D('1'),
    amountStep: D('0.0001'),
    priceStep: D('0.00000001'),
    feeTakerBps: D('10'),
    feeProvenance: 'ccxt',
    ...overrides,
  };
}

function ticker(
  venueId: string,
  bid: string,
  ask: string,
  options: { base?: string; quote?: string; timestamp?: number; volume?: string } = {},
): TickerSnapshot {
  return {
    venueId,
    exchangeSymbol: `${options.base ?? 'ABC'}/${options.quote ?? 'USDT'}`,
    bid: D(bid),
    ask: D(ask),
    last: D(bid).plus(D(ask)).div(2),
    quoteVolume: D(options.volume ?? '1000000'),
    timestamp: options.timestamp ?? 1_700_000_000_000,
  };
}

function input(
  venueId: string,
  bid: string,
  ask: string,
  options: {
    base?: string;
    quote?: string;
    timestamp?: number;
    volume?: string;
    fee?: string;
  } = {},
): VenueTickerInput {
  const base = options.base ?? 'ABC';
  const quote = options.quote ?? 'USDT';
  return {
    venueId,
    marketType: 'spot',
    market: market(venueId, base, quote, options.fee ? { feeTakerBps: D(options.fee) } : {}),
    ticker: ticker(venueId, bid, ask, { base, quote, ...options }),
  };
}

function perpInput(venueId: string, bid: string, ask: string, base = 'ABC'): VenueTickerInput {
  return {
    venueId,
    marketType: 'perp',
    market: market(venueId, base, 'USDT', { exchangeSymbol: `${base}/USDT:USDT` }),
    ticker: { ...ticker(venueId, bid, ask, { base }), exchangeSymbol: `${base}/USDT:USDT` },
  };
}

function book(
  venueId: string,
  asks: ReadonlyArray<readonly [string, string]>,
  bids: ReadonlyArray<readonly [string, string]>,
  fetchedAt = 1_700_000_000_100,
): OrderBookSnapshot {
  return {
    venueId,
    exchangeSymbol: 'ABC/USDT',
    fetchedAt,
    receivedAt: fetchedAt,
    asks: asks.map(([price, amount]) => ({ price: D(price), amount: D(amount) })),
    bids: bids.map(([price, amount]) => ({ price: D(price), amount: D(amount) })),
    source: 'rest',
  };
}

describe('multi-venue screening', () => {
  it('groups the same base across at least two venues and deduplicates per venue', () => {
    const groups = buildSpotGroups(
      [
        input('gateio', '0.99', '1.00', { volume: '100' }),
        input('gateio', '0.98', '1.01', { volume: '5000' }),
        input('bitget', '1.02', '1.03'),
        input('mexc', '1.04', '1.05'),
        input('bybit', '1.06', '1.07', { base: 'ONLYONE' }),
      ],
      { quotes: ['USDT'], now: 1_700_000_000_500, maxTickerAgeMs: 60_000 },
    );
    expect(groups).toHaveLength(1);
    expect(groups[0]!.venues.map((venue) => venue.venueId)).toEqual(['bitget', 'gateio', 'mexc']);
    expect(groups[0]!.venues.find((venue) => venue.venueId === 'gateio')!.ask.toFixed()).toBe(
      '1.01',
    );
  });

  it('computes every positive directed pair and net bps after fees', () => {
    const groups = buildSpotGroups(
      [
        input('gateio', '0.99', '1.00'),
        input('bitget', '1.02', '1.03'),
        input('mexc', '1.04', '1.05'),
      ],
      { quotes: ['USDT'], now: 1_700_000_000_500, maxTickerAgeMs: 60_000 },
    );
    const spreads = screenCrossVenueSpreads(groups, {
      minGrossBps: D('0'),
      minBboNetBps: D('0'),
      maxGrossBps: D('20000'),
      longtailBonus: false,
    });
    expect(spreads).toHaveLength(3);
    const gateToMexc = spreads.find(
      (spread) => spread.buyVenueId === 'gateio' && spread.sellVenueId === 'mexc',
    )!;
    expect(gateToMexc.grossBps.toFixed(2)).toBe('400.00');
    expect(gateToMexc.estimatedNetBps.toFixed(2)).toBe('380.00');
  });

  it('selects top spread bases and isolated bases without fixing a venue pair', () => {
    const groups = buildSpotGroups(
      [
        input('gateio', '0.99', '1.00'),
        input('bitget', '1.02', '1.03'),
        input('mexc', '1.04', '1.05'),
        input('gateio', '0.49', '0.50', { base: 'XYZ' }),
        input('bitget', '0.70', '0.71', { base: 'XYZ' }),
      ],
      { quotes: ['USDT'], now: 1_700_000_000_500, maxTickerAgeMs: 60_000 },
    );
    const spreads = screenCrossVenueSpreads(groups, {
      minGrossBps: D('0'),
      minBboNetBps: D('0'),
      maxGrossBps: D('20000'),
      longtailBonus: false,
    });
    const signals = [
      {
        groupKey: 'XYZ/USDT',
        base: 'XYZ',
        quote: 'USDT',
        venueId: 'bitget',
        side: 'spot_premium' as const,
        action: 'withdraw_to_sell' as const,
        spotMid: D('0.705'),
        peerMedianMid: D('0.495'),
        spotVsPeerMedianBps: D('4242'),
        peerMaxDeviationBps: D('0'),
        perpConfirmed: true,
        score: D('4742'),
        rawTickers: [],
      },
    ];
    const targets = selectDepthTargets(groups, spreads, signals, { topN: 2, maxIsolated: 1 });
    expect(targets[0]!.key).toBe('XYZ/USDT');
    expect(targets[0]!.reason).toBe('isolated_spot');
    expect(targets).toHaveLength(2);
  });
});

describe('isolated spot spike signals', () => {
  it('flags a Bitget spot spike when its own perp and other spot venues do not follow', () => {
    const groups = buildSpotGroups(
      [
        input('gateio', '0.895', '0.905'),
        input('mexc', '0.894', '0.906'),
        input('bitget', '0.995', '1.005'),
      ],
      { quotes: ['USDT'], now: 1_700_000_000_500, maxTickerAgeMs: 60_000 },
    );
    const perp = perpInput('bitget', '0.900', '0.910');
    const perpTicker: CanonicalTicker = {
      venueId: 'bitget',
      marketType: 'perp',
      market: perp.market,
      exchangeSymbol: perp.market.exchangeSymbol,
      base: 'ABC',
      quote: 'USDT',
      bid: D('0.900'),
      ask: D('0.910'),
      timestamp: 1_700_000_000_000,
      takerFeeBps: D('10'),
      feeSource: 'market',
      rawTicker: perp.ticker,
    };
    const signals = detectIsolatedSpotSignals(groups, [perpTicker], {
      minIsolatedBps: D('300'),
      peerMaxDeviationBps: D('150'),
      spotPerpMinDivergenceBps: D('200'),
      requirePerpConfirmation: true,
    });
    expect(signals).toHaveLength(1);
    expect(signals[0]!.venueId).toBe('bitget');
    expect(signals[0]!.side).toBe('spot_premium');
    expect(signals[0]!.perpConfirmed).toBe(true);
    expect(signals[0]!.rawTickers).toHaveLength(3);
    expect(signals[0]!.rawPerpTicker?.marketType).toBe('perp');
  });

  it('does not flag a market-wide move where every venue and the perp move together', () => {
    const groups = buildSpotGroups(
      [
        input('gateio', '1.095', '1.105'),
        input('mexc', '1.094', '1.106'),
        input('bitget', '1.095', '1.105'),
      ],
      { quotes: ['USDT'], now: 1_700_000_000_500, maxTickerAgeMs: 60_000 },
    );
    const perpTicker: CanonicalTicker = {
      venueId: 'bitget',
      marketType: 'perp',
      market: market('bitget', 'ABC', 'USDT', { exchangeSymbol: 'ABC/USDT:USDT' }),
      exchangeSymbol: 'ABC/USDT:USDT',
      base: 'ABC',
      quote: 'USDT',
      bid: D('1.095'),
      ask: D('1.105'),
      timestamp: 1_700_000_000_000,
      takerFeeBps: D('10'),
      feeSource: 'market',
      rawTicker: ticker('bitget', '1.095', '1.105'),
    };
    const signals = detectIsolatedSpotSignals(groups, [perpTicker], {
      minIsolatedBps: D('300'),
      peerMaxDeviationBps: D('150'),
      spotPerpMinDivergenceBps: D('200'),
      requirePerpConfirmation: true,
    });
    expect(signals).toHaveLength(0);
  });
});

describe('contract identity aliases', () => {
  it('joins Gate UP to Bitget UNITAS but keeps Bitget UP as a different asset', () => {
    const rows = [
      input('gateio', '0.238', '0.239'),
      input('bitget', '0.04', '0.041'),
      input('bitget', '0.238', '0.239'),
    ];
    rows[0]!.market.base = 'UP';
    rows[0]!.market.exchangeSymbol = 'UP/USDT';
    rows[1]!.market.base = 'UP';
    rows[1]!.market.exchangeSymbol = 'UP/USDT';
    rows[2]!.market.base = 'UNITAS';
    rows[2]!.market.exchangeSymbol = 'UNITAS/USDT';
    const gate = currency('gateio', 'UP', 'BSC', '0x000008d2175f9aeaddb2430c26f8a6f73c5a0000');
    const bitgetUp = currency('bitget', 'UP', 'BASE', '0x5b2193fdc451c1f847be09ca9d13a4bf60f8c86b');
    const bitgetUnitas = currency(
      'bitget',
      'UNITAS',
      'BEP20',
      '0x000008d2175f9aeaddb2430c26f8a6f73c5a0000',
    );
    const currencies = new Map([
      ['gateio', [gate]],
      ['bitget', [bitgetUp, bitgetUnitas]],
    ]);
    const groups = buildSpotGroups(rows, {
      quotes: ['USDT'],
      now: 1_700_000_000_500,
      maxTickerAgeMs: 60_000,
      currenciesByVenue: currencies,
    });
    const aliases = buildAssetIdentityGroups(rows, currencies);
    expect(groups).toHaveLength(1);
    expect(groups[0]!.baseSymbols).toEqual(['UNITAS', 'UP']);
    expect(groups[0]!.venues.map((row) => row.exchangeSymbol).sort()).toEqual([
      'UNITAS/USDT',
      'UP/USDT',
    ]);
    expect(aliases.get('bitget|UP/USDT')).not.toBe(aliases.get('gateio|UP/USDT'));
  });
});

describe('real depth PnL', () => {
  it('fills 10 USDT against multiple levels and reports positive net PnL after fees', () => {
    const result = simulateDepthTrade({
      base: 'ABC',
      quote: 'USDT',
      buyVenueId: 'gateio',
      sellVenueId: 'bitget',
      buyMarket: market('gateio'),
      sellMarket: market('bitget'),
      buyBook: book(
        'gateio',
        [
          ['1.00', '5'],
          ['1.01', '100'],
        ],
        [],
      ),
      sellBook: book('bitget', [], [['1.10', '100']]),
      notionalUsd: D('10'),
      buyFeeBps: D('10'),
      sellFeeBps: D('10'),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.reason);
    expect(result.trade.baseAmount.toFixed(4)).toBe('9.9504');
    expect(result.trade.pnlUsd.gt(0)).toBe(true);
    expect(result.trade.netBps.gt(0)).toBe(true);
    expect(result.trade.buyLevelsConsumed).toBe(2);
    expect(result.trade.sellLevelsConsumed).toBe(1);
  });

  it('rejects a partial sell because the full bought amount cannot be sold', () => {
    const result = simulateDepthTrade({
      base: 'ABC',
      quote: 'USDT',
      buyVenueId: 'gateio',
      sellVenueId: 'bitget',
      buyMarket: market('gateio'),
      sellMarket: market('bitget'),
      buyBook: book('gateio', [['1.00', '100']], []),
      sellBook: book('bitget', [], [['1.10', '1']]),
      notionalUsd: D('10'),
      buyFeeBps: D('10'),
      sellFeeBps: D('10'),
    });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected failure');
    expect(result.reason).toBe('insufficient_sell_depth');
  });

  it('rejects a trade below the venue minimum notional', () => {
    const result = simulateDepthTrade({
      base: 'ABC',
      quote: 'USDT',
      buyVenueId: 'gateio',
      sellVenueId: 'bitget',
      buyMarket: market('gateio', 'ABC', 'USDT', { minNotional: D('10') }),
      sellMarket: market('bitget'),
      buyBook: book('gateio', [['1.00', '100']], []),
      sellBook: book('bitget', [], [['1.10', '100']]),
      notionalUsd: D('3'),
      buyFeeBps: D('10'),
      sellFeeBps: D('10'),
    });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected failure');
    expect(result.reason).toBe('below_min_notional');
  });

  it('evaluates all venue pairs in a group and never emits negative opportunities', () => {
    const groups = buildSpotGroups(
      [
        input('gateio', '0.99', '1.00'),
        input('bitget', '1.09', '1.10'),
        input('mexc', '0.50', '0.51'),
      ],
      { quotes: ['USDT'], now: 1_700_000_000_500, maxTickerAgeMs: 60_000 },
    );
    const group = groups[0]!;
    const books = new Map([
      [
        'gateio',
        {
          rawBook: book('gateio', [['1.00', '100']], [['0.99', '100']]),
          book: book('gateio', [['1.00', '100']], [['0.99', '100']]),
        },
      ],
      [
        'bitget',
        {
          rawBook: book('bitget', [['1.10', '100']], [['1.09', '100']]),
          book: book('bitget', [['1.10', '100']], [['1.09', '100']]),
        },
      ],
      [
        'mexc',
        {
          rawBook: book('mexc', [['0.51', '100']], [['0.50', '100']]),
          book: book('mexc', [['0.51', '100']], [['0.50', '100']]),
        },
      ],
    ]);
    const result = evaluateGroupDepth(group, books, {
      notionals: [D('3'), D('5'), D('10'), D('20')],
      minNetBps: D('0'),
      now: 1_700_000_000_200,
    });
    expect(result.opportunities.length).toBeGreaterThan(0);
    expect(result.opportunities.every((opportunity) => opportunity.pnlUsd.gt(0))).toBe(true);
    expect(
      new Set(
        result.opportunities.map(
          (opportunity) => `${opportunity.buyVenueId}->${opportunity.sellVenueId}`,
        ),
      ),
    ).toContain('gateio->bitget');
  });
});
