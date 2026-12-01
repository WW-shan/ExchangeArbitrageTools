import { describe, expect, it } from 'vitest';
import {
  Decimal,
  VenueHealthTracker,
  type MarketMetadata,
  type OrderBookSnapshot,
  type TickerSnapshot,
} from '@arb/core';
import { ArbitrageRepository, openDatabase, type MarketUniverseEntry } from '@arb/storage';
import type { CexAdapter } from '@arb/venues-cex';
import { ScannerService, type ScannerVenue } from '../src/scanner-service.js';

const now = 1_700_000_000_000;

function market(venueId: string, base: string): MarketMetadata {
  return {
    venueId,
    exchangeSymbol: `${base}/USDT`,
    unifiedSymbol: `${base}/USDT`,
    base,
    quote: 'USDT',
    active: true,
    pricePrecision: 3,
    amountPrecision: 3,
    amountStep: new Decimal('0.001'),
    priceStep: new Decimal('0.001'),
    minAmount: new Decimal('0.01'),
    minNotional: new Decimal('1'),
    feeTakerBps: new Decimal('10'),
    supportsIoc: true,
    supportsFok: false,
  };
}

function capabilities() {
  return {
    publicMarketData: true,
    orderBook: true,
    privateBalances: false,
    createOrder: false,
    fetchOrder: false,
    cancelOrder: false,
    websocket: true,
    ioc: true,
    fok: false,
  };
}

function waitAbort(signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setInterval(() => {
      if (signal?.aborted) {
        clearInterval(timer);
        resolve();
      }
    }, 5);
  });
}

function book(venueId: string, exchangeSymbol: string): OrderBookSnapshot {
  return {
    venueId,
    exchangeSymbol,
    fetchedAt: now,
    receivedAt: now,
    asks: [{ price: new Decimal('2.50'), amount: new Decimal('100') }],
    bids: [{ price: new Decimal('2.49'), amount: new Decimal('100') }],
    source: 'websocket',
  };
}

function venue(venueId: string, bases: readonly string[], watched: string[]): ScannerVenue {
  const markets = bases.map((base) => market(venueId, base));
  const tickers: TickerSnapshot[] = bases.map((base, index) => ({
    venueId,
    exchangeSymbol: `${base}/USDT`,
    quoteVolume: new Decimal(String(1_000_000 + index * 500_000)),
    timestamp: now,
  }));
  const adapter: CexAdapter = {
    venueId,
    tier: 'S',
    capabilities: capabilities(),
    loadMarkets: async () => markets,
    fetchTickers: async () => tickers,
    fetchOrderBook: async () => {
      throw new Error('REST should not be used for websocket books');
    },
    watchOrderBook: async (symbol, _depth, onBook, signal) => {
      watched.push(symbol);
      onBook(book(venueId, symbol));
      await waitAbort(signal);
    },
  };
  return { adapter, health: new VenueHealthTracker(), markets: [] };
}

function scannerOptions(
  venues: ScannerVenue[],
  repository: ArbitrageRepository,
  universeRefreshMs = 900_000,
) {
  return {
    venues,
    repository,
    settings: {
      minProfitUsd: new Decimal(0),
      safetyBufferBps: new Decimal(0),
      minNetProfitBps: new Decimal(0),
      maxOrderbookAgeMs: 3000,
      maxSlippageBps: new Decimal(50),
      maxGasCostUsd: new Decimal('0.50'),
      maxTransferTaxBps: new Decimal(0),
    },
    quoteCurrency: 'USDT',
    baseAssets: ['WARD'],
    assetUniverseMode: 'auto_candidate' as const,
    maxBaseAssets: 20,
    quoteCurrencies: ['USDT'],
    min24hQuoteVolumeUsd: new Decimal(0),
    candidateMinVolumeUsd: new Decimal(0),
    candidateMaxVolumeUsd: new Decimal('20000000'),
    candidateVenueCount: 2,
    candidateMaxTickerAgeMs: 900_000,
    universeRefreshMs,
    requestedNotional: new Decimal(10),
    orderBookDepth: 50,
    maxTriangularPaths: 0,
    persistSnapshots: false,
    paperSimulation: false,
    feedMode: 'websocket' as const,
    wsMaxBookAgeMs: 5000,
    wsMaxSubscriptions: 200,
    clock: () => now,
  };
}

describe('auto candidate evaluation', () => {
  it('keeps every selected base active and subscribes both venue legs when under the WS limit', async () => {
    const db = openDatabase(':memory:');
    const repo = new ArbitrageRepository(db);
    const bases = Array.from({ length: 20 }, (_, index) => `C${String(index).padStart(2, '0')}`);
    const watched: Record<string, string[]> = { gateio: [], mexc: [] };
    const scanner = new ScannerService(
      scannerOptions(
        [venue('gateio', bases, watched.gateio!), venue('mexc', bases, watched.mexc!)],
        repo,
      ),
    );

    await scanner.initialize();
    await new Promise((resolve) => setTimeout(resolve, 20));

    const universe = repo.listMarketUniverse();
    expect(universe).toHaveLength(40);
    const basesByVenue = new Map<string, string[]>();
    for (const entry of universe) {
      const rows = basesByVenue.get(entry.venueId) ?? [];
      rows.push(entry.base);
      basesByVenue.set(entry.venueId, rows);
    }
    expect(new Set(basesByVenue.get('gateio'))).toEqual(new Set(bases));
    expect(new Set(basesByVenue.get('mexc'))).toEqual(new Set(bases));
    expect(basesByVenue.get('gateio')).toHaveLength(20);
    expect(basesByVenue.get('mexc')).toHaveLength(20);

    const active = (
      scanner as unknown as {
        activeUniverse: (
          tiers: Set<'hot' | 'top100' | 'top500'>,
          at: number,
        ) => Map<string, MarketUniverseEntry[]>;
      }
    ).activeUniverse(new Set(['hot', 'top100', 'top500']), now);
    expect(active.get('gateio')).toHaveLength(20);
    expect(active.get('mexc')).toHaveLength(20);
    expect(new Set(active.get('gateio')!.map((entry) => entry.base))).toEqual(new Set(bases));
    expect(new Set(active.get('mexc')!.map((entry) => entry.base))).toEqual(new Set(bases));

    expect(watched.gateio).toHaveLength(20);
    expect(watched.mexc).toHaveLength(20);
    expect(new Set(watched.gateio)).toEqual(new Set(bases.map((base) => `${base}/USDT`)));
    expect(new Set(watched.mexc)).toEqual(new Set(bases.map((base) => `${base}/USDT`)));

    await scanner.close();
    repo.close();
  });

  it('refreshes an auto candidate universe on the configured interval', async () => {
    const db = openDatabase(':memory:');
    const repo = new ArbitrageRepository(db);
    const initialBases = ['AAA', 'BBB'];
    const nextBases = ['AAA', 'CCC'];
    let currentBases = initialBases;
    const watched: Record<string, string[]> = { gateio: [], mexc: [] };
    const makeVenue = (venueId: string): ScannerVenue => {
      const adapter: CexAdapter = {
        venueId,
        tier: 'S',
        capabilities: capabilities(),
        loadMarkets: async () => ['AAA', 'BBB', 'CCC'].map((base) => market(venueId, base)),
        fetchTickers: async () =>
          currentBases.map((base, index) => ({
            venueId,
            exchangeSymbol: `${base}/USDT`,
            quoteVolume: new Decimal(String(5_000_000 + index * 1_000_000)),
            timestamp: now,
          })),
        fetchOrderBook: async () => {
          throw new Error('REST should not be used for websocket books');
        },
        watchOrderBook: async (symbol, _depth, onBook, signal) => {
          watched[venueId]!.push(symbol);
          onBook(book(venueId, symbol));
          await waitAbort(signal);
        },
      };
      return { adapter, health: new VenueHealthTracker(), markets: [] };
    };
    const scanner = new ScannerService(
      scannerOptions([makeVenue('gateio'), makeVenue('mexc')], repo, 0),
    );
    await scanner.initialize();
    expect(
      repo
        .listMarketUniverse('gateio')
        .map((entry) => entry.base)
        .sort(),
    ).toEqual(['AAA', 'BBB']);

    currentBases = nextBases;
    (scanner as unknown as { refreshUniverses: () => Promise<void> }).refreshUniverses = (
      scanner as unknown as { refreshUniverses: () => Promise<void> }
    ).refreshUniverses.bind(scanner);
    await scanner.scanOnce();

    expect(
      repo
        .listMarketUniverse('gateio')
        .map((entry) => entry.base)
        .sort(),
    ).toEqual(['AAA', 'CCC']);
    expect(
      repo
        .listMarketUniverse('mexc')
        .map((entry) => entry.base)
        .sort(),
    ).toEqual(['AAA', 'CCC']);

    await scanner.close();
    repo.close();
  });
});
