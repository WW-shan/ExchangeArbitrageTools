import { describe, expect, it } from 'vitest';
import {
  Decimal,
  type CurrencyMetadata,
  type MarketMetadata,
  type OrderBookSnapshot,
  type TickerSnapshot,
} from '@arb/core';
import {
  buildAssetIdentityGroups,
  buildSpotGroups,
  buildSpotIdentityAnalysis,
  buildSymbolOnlyResearchGroups,
  depthBookKey,
  detectIsolatedSpotSignals,
  evaluateGroupDepth,
  screenCrossVenueSpreads,
  selectDepthTargets,
  simulateDepthTrade,
  type BuildSpotGroupsOptions,
  type CanonicalTicker,
  type VenueTickerInput,
} from '../discover-multivenue-live.js';

const D = (value: string | number): Decimal => new Decimal(value);
const NOW = 1_700_000_000_500;
const CONTRACT_X = `0x${'1'.repeat(40)}`;
const CONTRACT_Y = `0x${'2'.repeat(40)}`;
const CONTRACT_Z = `0x${'3'.repeat(40)}`;
const CONTRACT_CHECKSUM = `0x${'AbCd'.repeat(10)}`;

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

function multiCurrency(
  venueId: string,
  code: string,
  networks: ReadonlyArray<readonly [string, string]>,
): CurrencyMetadata {
  return {
    venueId,
    code,
    networks: networks.map(([network, address]) => ({
      network,
      nativeName: network,
      address,
      withdrawEnabled: true,
      depositEnabled: true,
      canArriveQuickly: true,
    })),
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

function sharedCurrenciesFor(
  rows: readonly VenueTickerInput[],
): Map<string, readonly CurrencyMetadata[]> {
  const bases = [
    ...new Set(
      rows
        .filter((row) => row.marketType === 'spot')
        .map((row) => row.market.base.trim().toUpperCase()),
    ),
  ].sort();
  const addressByBase = new Map(
    bases.map((base, index) => [base, `0x${(index + 1).toString(16).padStart(40, '0')}`]),
  );
  const byVenue = new Map<string, CurrencyMetadata[]>();
  for (const row of rows) {
    if (row.marketType !== 'spot') continue;
    const rowsForVenue = byVenue.get(row.venueId) ?? [];
    const base = row.market.base.trim().toUpperCase();
    if (!rowsForVenue.some((entry) => entry.code.trim().toUpperCase() === base)) {
      rowsForVenue.push(currency(row.venueId, base, 'BSC', addressByBase.get(base)!));
    }
    byVenue.set(row.venueId, rowsForVenue);
  }
  return byVenue;
}

function optionsFor(
  rows: readonly VenueTickerInput[],
  overrides: Partial<BuildSpotGroupsOptions> = {},
): BuildSpotGroupsOptions {
  return {
    quotes: ['USDT'],
    now: NOW,
    maxTickerAgeMs: 60_000,
    currenciesByVenue: sharedCurrenciesFor(rows),
    ...overrides,
  };
}

describe('multi-venue screening', () => {
  it('groups the same base across at least two venues and deduplicates per venue', () => {
    const rows = [
      input('gateio', '0.99', '1.00', { volume: '100' }),
      input('gateio', '0.98', '1.01', { volume: '5000' }),
      input('bitget', '1.02', '1.03'),
      input('mexc', '1.04', '1.05'),
      input('bybit', '1.06', '1.07', { base: 'ONLYONE' }),
    ];
    const groups = buildSpotGroups(rows, optionsFor(rows));
    expect(groups).toHaveLength(1);
    expect(groups[0]!.venues.map((venue) => venue.venueId)).toEqual(['bitget', 'gateio', 'mexc']);
    expect(groups[0]!.venues.find((venue) => venue.venueId === 'gateio')!.ask.toFixed()).toBe(
      '1.01',
    );
    expect(groups[0]!.identityStatus).toBe('verified');
    expect(groups[0]!.assetIdentityVerified).toBe(true);
  });

  it('computes every positive directed pair and net bps after fees', () => {
    const rows = [
      input('gateio', '0.99', '1.00'),
      input('bitget', '1.02', '1.03'),
      input('mexc', '1.04', '1.05'),
    ];
    const groups = buildSpotGroups(rows, optionsFor(rows));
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
    expect(gateToMexc.identityStatus).toBe('verified');
    expect(gateToMexc.assetIdentityVerified).toBe(true);
  });

  it('selects top spread bases and isolated bases without fixing a venue pair', () => {
    const rows = [
      input('gateio', '0.99', '1.00'),
      input('bitget', '1.02', '1.03'),
      input('mexc', '1.04', '1.05'),
      input('gateio', '0.49', '0.50', { base: 'XYZ' }),
      input('bitget', '0.70', '0.71', { base: 'XYZ' }),
    ];
    const groups = buildSpotGroups(rows, optionsFor(rows));
    const spreads = screenCrossVenueSpreads(groups, {
      minGrossBps: D('0'),
      minBboNetBps: D('0'),
      maxGrossBps: D('20000'),
      longtailBonus: false,
    });
    const xyzGroup = groups.find((group) => group.base === 'XYZ')!;
    const signals = [
      {
        groupKey: xyzGroup.key,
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
    expect(targets[0]!.base).toBe('XYZ');
    expect(targets[0]!.reason).toBe('isolated_spot');
    expect(targets).toHaveLength(2);
    expect(targets.every((target) => target.identityStatus === 'verified')).toBe(true);
  });
});

describe('isolated spot spike signals', () => {
  it('flags a Bitget spot spike when its own perp and other spot venues do not follow', () => {
    const rows = [
      input('gateio', '0.895', '0.905'),
      input('mexc', '0.894', '0.906'),
      input('bitget', '0.995', '1.005'),
    ];
    const groups = buildSpotGroups(rows, optionsFor(rows));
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
    const rows = [
      input('gateio', '1.095', '1.105'),
      input('mexc', '1.094', '1.106'),
      input('bitget', '1.095', '1.105'),
    ];
    const groups = buildSpotGroups(rows, optionsFor(rows));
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

describe('contract identity analysis', () => {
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
    const gate = currency('gateio', 'UP', 'BSC', CONTRACT_X);
    const bitgetUp = currency('bitget', 'UP', 'BASE', CONTRACT_Z);
    const bitgetUnitas = currency('bitget', 'UNITAS', 'BEP20', CONTRACT_X);
    const currencies = new Map([
      ['gateio', [gate]],
      ['bitget', [bitgetUp, bitgetUnitas]],
    ]);
    const analysis = buildSpotIdentityAnalysis(rows, {
      quotes: ['USDT'],
      now: NOW,
      maxTickerAgeMs: 60_000,
      currenciesByVenue: currencies,
    });
    const aliases = buildAssetIdentityGroups(rows, currencies);
    expect(analysis.verifiedGroups).toHaveLength(1);
    expect(analysis.verifiedGroups[0]!.baseSymbols).toEqual(['UNITAS', 'UP']);
    expect(analysis.verifiedGroups[0]!.venues.map((row) => row.exchangeSymbol).sort()).toEqual([
      'UNITAS/USDT',
      'UP/USDT',
    ]);
    expect(aliases.get('bitget|UNITAS/USDT')).toBe(aliases.get('gateio|UP/USDT'));
    expect(aliases.get('bitget|UP/USDT')).not.toBe(aliases.get('gateio|UP/USDT'));
    expect(analysis.identityConflicts).toHaveLength(1);
    expect(analysis.identityConflicts[0]!.base).toBe('UP');
  });

  it('merges multiple same-venue symbols that map to the same contract', () => {
    const rows = [
      input('gateio', '0.238', '0.239', { base: 'UP' }),
      input('gateio', '0.237', '0.238', { base: 'UNITAS' }),
      input('bitget', '0.238', '0.239', { base: 'UNITAS' }),
    ];
    const currencies = new Map([
      [
        'gateio',
        [
          currency('gateio', 'UP', 'BSC', CONTRACT_X),
          currency('gateio', 'UNITAS', 'BEP20', CONTRACT_X),
        ],
      ],
      ['bitget', [currency('bitget', 'UNITAS', 'BEP20', CONTRACT_X)]],
    ]);
    const groups = buildSpotGroups(rows, {
      quotes: ['USDT'],
      now: NOW,
      maxTickerAgeMs: 60_000,
      currenciesByVenue: currencies,
    });
    expect(groups).toHaveLength(1);
    expect(groups[0]!.venues).toHaveLength(2);
    expect(groups[0]!.baseSymbols).toEqual(['UNITAS', 'UP']);
  });

  it('normalizes base and quote casing and surrounding whitespace before matching', () => {
    const rows = [
      input('gateio', '0.238', '0.239', { base: '  aBc  ', quote: ' usdt ' }),
      input('bitget', '0.238', '0.239', { base: 'AbC', quote: 'Usdt' }),
    ];
    const currencies = new Map([
      ['gateio', [currency('gateio', '  abc  ', 'BSC', CONTRACT_X)]],
      ['bitget', [currency('bitget', 'ABC', 'BSC', CONTRACT_X)]],
    ]);
    const groups = buildSpotGroups(rows, {
      quotes: [' usdt '],
      now: NOW,
      maxTickerAgeMs: 60_000,
      currenciesByVenue: currencies,
    });
    expect(groups).toHaveLength(1);
    expect(groups[0]!.base).toBe('ABC');
    expect(groups[0]!.quote).toBe('USDT');
    expect(groups[0]!.venues.map((venue) => venue.base)).toEqual(['ABC', 'ABC']);
    expect(groups[0]!.venues.map((venue) => venue.quote)).toEqual(['USDT', 'USDT']);
  });

  it('matches BSC to BEP20 and EVM checksum addresses to lowercase addresses', () => {
    const rows = [input('gateio', '0.238', '0.239'), input('bitget', '0.238', '0.239')];
    const currencies = new Map([
      ['gateio', [currency('gateio', 'ABC', 'BSC', CONTRACT_CHECKSUM)]],
      ['bitget', [currency('bitget', 'abc', 'bep20', CONTRACT_CHECKSUM.toLowerCase())]],
    ]);
    const groups = buildSpotGroups(rows, {
      quotes: ['USDT'],
      now: NOW,
      maxTickerAgeMs: 60_000,
      currenciesByVenue: currencies,
    });
    expect(groups).toHaveLength(1);
    expect(groups[0]!.contract).toEqual({
      chain: 'bsc',
      address: CONTRACT_CHECKSUM.toLowerCase(),
    });
    expect(groups[0]!.venues).toHaveLength(2);
  });

  it('does not transitively merge a multi-network venue into one group', () => {
    const rows = [
      input('gateio', '0.99', '1.00'),
      input('bitget', '1.02', '1.03'),
      input('mexc', '1.04', '1.05'),
    ];
    const currencies = new Map([
      [
        'gateio',
        [
          multiCurrency('gateio', 'ABC', [
            ['BSC', CONTRACT_X],
            ['ETH', CONTRACT_Y],
          ]),
        ],
      ],
      ['bitget', [currency('bitget', 'ABC', 'BSC', CONTRACT_X)]],
      ['mexc', [currency('mexc', 'ABC', 'BEP20', CONTRACT_Y)]],
    ]);
    const analysis = buildSpotIdentityAnalysis(rows, {
      quotes: ['USDT'],
      now: NOW,
      maxTickerAgeMs: 60_000,
      currenciesByVenue: currencies,
    });
    expect(analysis.verifiedGroups).toHaveLength(0);
    expect(analysis.identityAmbiguous).toHaveLength(1);
    expect(analysis.identityAmbiguous[0]!.venueId).toBe('gateio');
    expect(analysis.identityAmbiguous[0]!.contracts).toHaveLength(2);
    expect(
      analysis.verifiedGroups.some(
        (group) =>
          group.venues.some((venue) => venue.venueId === 'bitget') &&
          group.venues.some((venue) => venue.venueId === 'mexc'),
      ),
    ).toBe(false);
  });

  it('marks invalid contract addresses as unknown and never as verified', () => {
    const rows = [input('gateio', '0.99', '1.00'), input('bitget', '1.02', '1.03')];
    const currencies = new Map([
      ['gateio', [currency('gateio', 'ABC', 'BSC', CONTRACT_X)]],
      ['bitget', [currency('bitget', 'ABC', 'BEP20', 'invalid-TWST-8701074-380')]],
    ]);
    const analysis = buildSpotIdentityAnalysis(rows, {
      quotes: ['USDT'],
      now: NOW,
      maxTickerAgeMs: 60_000,
      currenciesByVenue: currencies,
    });
    expect(analysis.verifiedGroups).toHaveLength(0);
    expect(analysis.unknownIdentityPairs).toHaveLength(1);
    expect(
      analysis.unknownIdentityPairs[0]!.reasons.some((reason) =>
        reason.includes('no_contract_address'),
      ),
    ).toBe(true);
    expect(analysis.symbolOnlyResearchGroups).toHaveLength(0);
    expect(buildAssetIdentityGroups(rows, currencies).get('bitget|ABC/USDT')).toContain('unknown:');
  });

  it('keeps symbol-only research available when currency metadata is absent', () => {
    const rows = [input('gateio', '0.99', '1.00'), input('bitget', '1.02', '1.03')];
    const options = { quotes: ['USDT'], now: NOW, maxTickerAgeMs: 60_000 };
    const research = buildSymbolOnlyResearchGroups(rows, options);
    expect(research).toHaveLength(1);
    expect(research[0]!.identityStatus).toBe('unknown');
    expect(research[0]!.assetIdentityVerified).toBe(false);
    expect(research[0]!.executable).toBe(false);
    expect(buildSpotGroups(rows, options)).toHaveLength(0);
  });

  it('reports disjoint contracts as conflicts without symbol-only research', () => {
    const rows = [input('gateio', '0.99', '1.00'), input('bitget', '1.02', '1.03')];
    const currencies = new Map([
      ['gateio', [currency('gateio', 'ABC', 'BSC', CONTRACT_X)]],
      ['bitget', [currency('bitget', 'ABC', 'BASE', CONTRACT_Y)]],
    ]);
    const analysis = buildSpotIdentityAnalysis(rows, {
      quotes: ['USDT'],
      now: NOW,
      maxTickerAgeMs: 60_000,
      currenciesByVenue: currencies,
    });
    expect(analysis.verifiedGroups).toHaveLength(0);
    expect(analysis.identityConflicts).toHaveLength(1);
    expect(analysis.identityConflicts[0]!.left.contracts).toHaveLength(1);
    expect(analysis.identityConflicts[0]!.right.contracts).toHaveLength(1);
    expect(analysis.symbolOnlyResearchGroups).toHaveLength(0);
  });

  it('keeps symbol-only unknown groups out of candidates', () => {
    const rows = [input('gateio', '0.99', '1.00'), input('bitget', '1.02', '1.03')];
    const currencies = new Map([
      ['gateio', [currency('gateio', 'ABC', 'BSC', 'invalid-gate-placeholder')]],
      ['bitget', [currency('bitget', 'ABC', 'BASE', 'invalid-bitget-placeholder')]],
    ]);
    const analysis = buildSpotIdentityAnalysis(rows, {
      quotes: ['USDT'],
      now: NOW,
      maxTickerAgeMs: 60_000,
      currenciesByVenue: currencies,
    });
    const research = analysis.symbolOnlyResearchGroups[0]!;
    expect(analysis.verifiedGroups).toHaveLength(0);
    expect(analysis.identityConflicts).toHaveLength(0);
    expect(analysis.symbolOnlyResearchGroups).toHaveLength(1);
    expect(research.identityStatus).toBe('unknown');
    expect(research.assetIdentityVerified).toBe(false);
    expect(research.executable).toBe(false);
    expect(
      screenCrossVenueSpreads([research], {
        minGrossBps: D('0'),
        minBboNetBps: D('0'),
        maxGrossBps: D('20000'),
        longtailBonus: false,
      }),
    ).toHaveLength(0);
    expect(selectDepthTargets([research], [], [], { topN: 10, maxIsolated: 10 })).toHaveLength(0);
    const books = new Map(
      research.venues.map((venue) => [
        depthBookKey(venue),
        {
          rawBook: book(venue.venueId, [['1.00', '100']], [['0.99', '100']]),
          book: book(venue.venueId, [['1.00', '100']], [['0.99', '100']]),
        },
      ]),
    );
    expect(
      evaluateGroupDepth(research, books, {
        notionals: [D('10')],
        minNetBps: D('0'),
        now: NOW,
      }).opportunities,
    ).toHaveLength(0);
  });

  it('keeps verified groups out of symbol-only research', () => {
    const rows = [
      input('gateio', '0.99', '1.00'),
      input('bitget', '1.02', '1.03'),
      input('gateio', '0.49', '0.50', { base: 'XYZ' }),
      input('bitget', '0.70', '0.71', { base: 'XYZ' }),
    ];
    const currencies = new Map([
      [
        'gateio',
        [
          currency('gateio', 'ABC', 'BSC', CONTRACT_X),
          currency('gateio', 'XYZ', 'BSC', 'invalid-gate-placeholder'),
        ],
      ],
      [
        'bitget',
        [
          currency('bitget', 'ABC', 'BEP20', CONTRACT_X),
          currency('bitget', 'XYZ', 'BSC', 'invalid-bitget-placeholder'),
        ],
      ],
    ]);
    const options = {
      quotes: ['USDT'],
      now: NOW,
      maxTickerAgeMs: 60_000,
      currenciesByVenue: currencies,
    };
    const analysis = buildSpotIdentityAnalysis(rows, options);
    expect(analysis.verifiedGroups.map((group) => group.base)).toEqual(['ABC']);
    expect(analysis.symbolOnlyResearchGroups.map((group) => group.base)).toEqual(['XYZ']);
    expect(analysis.symbolOnlyResearchGroups[0]!.identityStatus).toBe('unknown');
    expect(analysis.symbolOnlyResearchGroups[0]!.executable).toBe(false);
    expect(buildSymbolOnlyResearchGroups(rows, options).map((group) => group.base)).toEqual([
      'XYZ',
    ]);
  });

  it('excludes a venue/base with multiple same-code currency contracts as ambiguous', () => {
    const rows = [input('gateio', '0.99', '1.00'), input('bitget', '1.02', '1.03')];
    const currencies = new Map([
      ['gateio', [currency('gateio', 'ABC', 'BSC', CONTRACT_X)]],
      [
        'bitget',
        [
          currency('bitget', 'ABC', 'BASE', CONTRACT_Y),
          currency('bitget', 'ABC', 'BEP20', CONTRACT_Z),
        ],
      ],
    ]);
    const analysis = buildSpotIdentityAnalysis(rows, {
      quotes: ['USDT'],
      now: NOW,
      maxTickerAgeMs: 60_000,
      currenciesByVenue: currencies,
    });
    expect(analysis.verifiedGroups).toHaveLength(0);
    expect(analysis.identityAmbiguous).toHaveLength(1);
    expect(analysis.identityAmbiguous[0]!.venueId).toBe('bitget');
    expect(analysis.identityAmbiguous[0]!.contracts).toHaveLength(2);
    expect(analysis.unknownIdentityPairs).toHaveLength(0);
    expect(buildAssetIdentityGroups(rows, currencies).get('bitget|ABC/USDT')).toContain(
      'ambiguous:',
    );
  });

  it('reports same-symbol venues with disjoint contracts as identity conflicts', () => {
    const rows = [input('gateio', '0.99', '1.00'), input('bitget', '1.02', '1.03')];
    const currencies = new Map([
      ['gateio', [currency('gateio', 'ABC', 'BSC', CONTRACT_X)]],
      ['bitget', [currency('bitget', 'ABC', 'BEP20', CONTRACT_Y)]],
    ]);
    const analysis = buildSpotIdentityAnalysis(rows, {
      quotes: ['USDT'],
      now: NOW,
      maxTickerAgeMs: 60_000,
      currenciesByVenue: currencies,
    });
    expect(analysis.verifiedGroups).toHaveLength(0);
    expect(analysis.identityConflicts).toHaveLength(1);
    expect(analysis.identityConflicts[0]!.reason).toBe('no_shared_chain_and_address');
    expect(analysis.identityConflicts[0]!.left.contracts[0]!.address).not.toBe(
      analysis.identityConflicts[0]!.right.contracts[0]!.address,
    );
  });

  it('keeps unknown, conflict, and research groups out of every candidate output', () => {
    const rows = [
      input('gateio', '0.99', '1.00'),
      input('bitget', '1.09', '1.10'),
      input('gateio', '0.99', '1.00', { base: 'UNKNOWN' }),
      input('bitget', '1.09', '1.10', { base: 'UNKNOWN' }),
      input('gateio', '0.99', '1.00', { base: 'DIFFERENT' }),
      input('bitget', '1.09', '1.10', { base: 'DIFFERENT' }),
    ];
    const currencies = new Map([
      [
        'gateio',
        [
          currency('gateio', 'ABC', 'BSC', CONTRACT_X),
          currency('gateio', 'UNKNOWN', 'BSC', 'invalid-gate-placeholder'),
          currency('gateio', 'DIFFERENT', 'BSC', CONTRACT_Z),
        ],
      ],
      [
        'bitget',
        [
          currency('bitget', 'ABC', 'BEP20', CONTRACT_X),
          currency('bitget', 'UNKNOWN', 'BASE', 'invalid-placeholder'),
          currency('bitget', 'DIFFERENT', 'BASE', CONTRACT_Y),
        ],
      ],
    ]);
    const analysis = buildSpotIdentityAnalysis(rows, {
      quotes: ['USDT'],
      now: NOW,
      maxTickerAgeMs: 60_000,
      currenciesByVenue: currencies,
    });
    const topSpreadScreens = screenCrossVenueSpreads(analysis.verifiedGroups, {
      minGrossBps: D('0'),
      minBboNetBps: D('0'),
      maxGrossBps: D('20000'),
      longtailBonus: false,
    });
    const depthTargets = selectDepthTargets(analysis.verifiedGroups, topSpreadScreens, [], {
      topN: 10,
      maxIsolated: 10,
    });
    const allOpportunities = analysis.verifiedGroups.flatMap((group) => {
      const books = new Map(
        group.venues.map((venue) => [
          depthBookKey(venue),
          {
            rawBook: book(
              venue.venueId,
              venue.venueId === 'gateio' ? [['1.00', '100']] : [['1.10', '100']],
              venue.venueId === 'gateio' ? [['0.99', '100']] : [['1.09', '100']],
            ),
            book: book(
              venue.venueId,
              venue.venueId === 'gateio' ? [['1.00', '100']] : [['1.10', '100']],
              venue.venueId === 'gateio' ? [['0.99', '100']] : [['1.09', '100']],
            ),
          },
        ]),
      );
      return evaluateGroupDepth(group, books, {
        notionals: [D('10')],
        minNetBps: D('0'),
        now: NOW,
      }).opportunities;
    });
    expect(analysis.verifiedGroups).toHaveLength(1);
    expect(analysis.symbolOnlyResearchGroups.map((group) => group.base)).toEqual(['UNKNOWN']);
    expect(topSpreadScreens.every((row) => row.identityStatus === 'verified')).toBe(true);
    expect(depthTargets.every((row) => row.assetIdentityVerified === true)).toBe(true);
    expect(allOpportunities.every((row) => row.identityStatus === 'verified')).toBe(true);
    expect(topSpreadScreens.some((row) => row.base === 'UNKNOWN')).toBe(false);
    expect(allOpportunities.some((row) => row.base === 'UNKNOWN')).toBe(false);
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
    const rows = [
      input('gateio', '0.99', '1.00'),
      input('bitget', '1.09', '1.10'),
      input('mexc', '0.50', '0.51'),
    ];
    const groups = buildSpotGroups(rows, optionsFor(rows));
    const group = groups[0]!;
    const gate = group.venues.find((venue) => venue.venueId === 'gateio')!;
    const bitget = group.venues.find((venue) => venue.venueId === 'bitget')!;
    const mexc = group.venues.find((venue) => venue.venueId === 'mexc')!;
    const books = new Map([
      [
        depthBookKey(gate),
        {
          rawBook: book('gateio', [['1.00', '100']], [['0.99', '100']]),
          book: book('gateio', [['1.00', '100']], [['0.99', '100']]),
        },
      ],
      [
        depthBookKey(bitget),
        {
          rawBook: book('bitget', [['1.10', '100']], [['1.09', '100']]),
          book: book('bitget', [['1.10', '100']], [['1.09', '100']]),
        },
      ],
      [
        depthBookKey(mexc),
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

  it('binds order books to venue plus exchange symbol for alias symbols', () => {
    const rows = [input('gateio', '0.99', '1.00'), input('bitget', '1.09', '1.10')];
    rows[0]!.market.base = 'UP';
    rows[0]!.market.exchangeSymbol = 'UP/USDT';
    rows[1]!.market.base = 'UNITAS';
    rows[1]!.market.exchangeSymbol = 'UNITAS/USDT';
    const currencies = new Map([
      ['gateio', [currency('gateio', 'UP', 'BSC', CONTRACT_X)]],
      ['bitget', [currency('bitget', 'UNITAS', 'BEP20', CONTRACT_X)]],
    ]);
    const groups = buildSpotGroups(rows, {
      quotes: ['USDT'],
      now: NOW,
      maxTickerAgeMs: 60_000,
      currenciesByVenue: currencies,
    });
    const group = groups[0]!;
    const gate = group.venues.find((venue) => venue.venueId === 'gateio')!;
    const bitget = group.venues.find((venue) => venue.venueId === 'bitget')!;
    expect(depthBookKey(gate)).toBe('gateio|UP/USDT');
    expect(depthBookKey(bitget)).toBe('bitget|UNITAS/USDT');
    const books = new Map([
      [
        depthBookKey(gate),
        {
          rawBook: book('gateio', [['1.00', '100']], [['0.99', '100']]),
          book: book('gateio', [['1.00', '100']], [['0.99', '100']]),
        },
      ],
      [
        depthBookKey(bitget),
        {
          rawBook: book('bitget', [['1.10', '100']], [['1.09', '100']]),
          book: book('bitget', [['1.10', '100']], [['1.09', '100']]),
        },
      ],
    ]);
    expect(
      evaluateGroupDepth(group, books, {
        notionals: [D('10')],
        minNetBps: D('0'),
        now: NOW,
      }).opportunities.length,
    ).toBeGreaterThan(0);
  });
});
