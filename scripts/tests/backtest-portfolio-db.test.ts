import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { Decimal } from '@arb/core';
import {
  aggregateSplitTotals,
  buildPortfolioBatchCsv,
  buildPortfolioEquityCsv,
  buildSymbolInitialization,
  determinePortfolioStatus,
  loadMarketMetadataFile,
  marketConstraintsForSymbol,
  parsePortfolioCliArgs,
  serializePortfolioSplit,
  splitPortfolioBooksByTime,
  validateMarketMetadataForSymbols,
  type MarketMetadataBundle,
  type PortfolioCliOptions,
  type SerializedSymbolReport,
} from '../backtest-portfolio-db.js';
import { runPortfolioBacktest } from '../lib/portfolio-backtest.js';
import { readPortfolioTickBooks } from '../lib/portfolio-db.js';
import type { BookLevel, TickBook } from '../lib/tick-backtest.js';

const D = (value: string | number): Decimal => new Decimal(value);
const cleanup: string[] = [];

afterEach(() => {
  for (const path of cleanup.splice(0)) rmSync(path, { recursive: true, force: true });
});

function levels(entries: ReadonlyArray<readonly [string, string]>): BookLevel[] {
  return entries.map(([price, amount]) => ({ price: D(price), amount: D(amount) }));
}

function book(input: {
  id: number;
  venueId: 'gateio' | 'bitget';
  fetchedAt: number;
  symbol?: string;
  ask?: string;
  bid?: string;
}): TickBook {
  return {
    id: input.id,
    venueId: input.venueId,
    unifiedSymbol: input.symbol ?? 'WARD/USDT',
    fetchedAt: input.fetchedAt,
    asks: levels([[input.ask ?? '100', '100']]),
    bids: levels([[input.bid ?? '99', '100']]),
  };
}

function baseOptions(overrides: Partial<PortfolioCliOptions> = {}): PortfolioCliOptions {
  return {
    dbPath: 'data/ticks/backtest-ticks.sqlite',
    pairs: 'all',
    fees: { gateio: D('2.97'), bitget: D('2') },
    maxGapMs: 250,
    executionLatencyMs: 250,
    minNetBps: D('5'),
    trainFraction: 0.7,
    notionalCapUsd: D('20'),
    maxEquityPoints: 1000,
    initialUsdt: { gateio: D('5'), bitget: D('5') },
    initialBase: { gateio: D('0'), bitget: D('0') },
    initialCostUsd: { gateio: D('0'), bitget: D('0') },
    baseValueUsd: undefined,
    initialBaseValueUsd: undefined,
    initialBasePriceUsd: undefined,
    singleLegFailure: undefined,
    marketMetadataPath: undefined,
    livePublicMetadata: false,
    marketMetadataOut: undefined,
    proxyUrl: undefined,
    outDir: 'data/backtests',
    equityCsvPath: undefined,
    batchCsvPath: undefined,
    ...overrides,
  };
}

describe('portfolio backtest CLI arguments', () => {
  it('parses the complete supported option set without changing fees', () => {
    const options = parsePortfolioCliArgs([
      '--db',
      'data/ticks/backtest-ticks.sqlite',
      '--pairs',
      'WARD/USDT,IR/USDT',
      '--fees',
      'gateio=2.97,bitget=2',
      '--max-gap-ms',
      '250',
      '--execution-latency-ms',
      '250',
      '--min-net-bps',
      '5',
      '--train-fraction',
      '.7',
      '--notional-cap-usd',
      '20',
      '--initial-usdt',
      'gateio=5,bitget=5',
      '--initial-base',
      'gateio=0,bitget=0',
      '--initial-cost-usd',
      'gateio=0,bitget=0',
      '--base-value-usd',
      'gateio=100,bitget=100',
      '--market-metadata',
      'data/market-metadata.json',
      '--out',
      'data/backtests/custom',
    ]);

    expect(options.pairs).toEqual(['WARD/USDT', 'IR/USDT']);
    expect(options.fees.gateio.toFixed()).toBe('2.97');
    expect(options.fees.bitget.toFixed()).toBe('2');
    expect(options.maxGapMs).toBe(250);
    expect(options.executionLatencyMs).toBe(250);
    expect(options.trainFraction).toBe(0.7);
    expect(options.baseValueUsd?.gateio.toFixed()).toBe('100');
    expect(options.baseValueUsd?.bitget.toFixed()).toBe('100');
    expect(options.marketMetadataPath).toContain('market-metadata.json');
  });

  it('parses and validates the max equity point budget', () => {
    expect(parsePortfolioCliArgs(['--max-equity-points', '3']).maxEquityPoints).toBe(3);
    expect(() => parsePortfolioCliArgs(['--max-equity-points', '1'])).toThrow(/at least 2/i);
  });

  it('fails closed when a venue fee is missing', () => {
    expect(() => parsePortfolioCliArgs(['--fees', 'gateio=2.97'])).toThrow(
      /missing taker fee.*bitget/i,
    );
  });

  it('requires an explicit proxy for live public metadata', () => {
    expect(() => parsePortfolioCliArgs(['--live-public-metadata'])).toThrow(
      /requires an explicit --proxy/i,
    );
  });

  it('passes through single-leg failure stress options', () => {
    expect(parsePortfolioCliArgs(['--fail-sell-batch', '3']).singleLegFailure).toEqual({
      failOnBatch: 3,
      failedLeg: 'sell',
    });
    expect(parsePortfolioCliArgs(['--fail-buy-batch', '2']).singleLegFailure).toEqual({
      failOnBatch: 2,
      failedLeg: 'buy',
    });
    expect(() =>
      parsePortfolioCliArgs(['--fail-sell-batch', '1', '--fail-buy-batch', '1']),
    ).toThrow(/cannot be combined/i);
  });

  it('rejects unknown venues and negative amounts', () => {
    expect(() => parsePortfolioCliArgs(['--fees', 'gateio=2.97,bitget=2,weex=10'])).toThrow(
      /unsupported venue weex/i,
    );
    expect(() => parsePortfolioCliArgs(['--initial-usdt', 'gateio=-1,bitget=5'])).toThrow(
      /non-negative/i,
    );
  });
});

describe('initial inventory and valuation', () => {
  it('does not turn base-value-usd into inventory when explicit base is zero', () => {
    const options = baseOptions({
      baseValueUsd: { gateio: D('100'), bitget: D('100') },
    });
    const built = buildSymbolInitialization({
      symbol: 'WARD/USDT',
      books: {
        gateio: [book({ id: 1, venueId: 'gateio', fetchedAt: 1_000, ask: '2.01', bid: '1.99' })],
        bitget: [book({ id: 2, venueId: 'bitget', fetchedAt: 1_000, ask: '2.02', bid: '2.00' })],
      },
      options,
    });
    expect(built.balances.gateio.base.toFixed()).toBe('0');
    expect(built.balances.bitget.base.toFixed()).toBe('0');
    expect(built.initialization.tradableInventory).toBe(false);
    expect(built.initialization.totalBaseValueUsd.toFixed()).toBe('0');
  });

  it('derives clearly-labeled research inventory from the first book mid', () => {
    const options = baseOptions({
      initialBaseValueUsd: { gateio: D('100'), bitget: D('100') },
    });
    const built = buildSymbolInitialization({
      symbol: 'WARD/USDT',
      books: {
        gateio: [book({ id: 1, venueId: 'gateio', fetchedAt: 1_000, ask: '2.01', bid: '1.99' })],
        bitget: [book({ id: 2, venueId: 'bitget', fetchedAt: 1_001, ask: '2.02', bid: '2.00' })],
      },
      options,
    });
    expect(built.balances.gateio.base.toFixed()).toBe('50');
    expect(built.balances.bitget.base.toFixed()).toBe('50');
    expect(built.balances.gateio.costBasisUsd.toFixed()).toBe('100');
    expect(built.initialization.mode).toBe('derived_research_inventory');
    expect(built.initialization.researchOnly).toBe(true);
    expect(built.initialization.venues.gateio.priceSource).toBe('first_book_mid');
    expect(built.initialization.tradableInventory).toBe(true);
  });

  it('requires a cost basis or valuation for explicit base inventory', () => {
    expect(() =>
      buildSymbolInitialization({
        symbol: 'WARD/USDT',
        books: { gateio: [], bitget: [] },
        options: baseOptions({
          initialBase: { gateio: D('2'), bitget: D('0') },
        }),
      }),
    ).toThrow(/missing initial cost basis/i);
  });
});

describe('chronological split', () => {
  it('splits by observation time and keeps symbols and venues grouped', () => {
    const books: TickBook[] = [];
    for (let index = 1; index <= 10; index += 1) {
      books.push(book({ id: index * 2, venueId: 'gateio', fetchedAt: index }));
      books.push(book({ id: index * 2 + 1, venueId: 'bitget', fetchedAt: index + 0.5 }));
    }
    const split = splitPortfolioBooksByTime(books, 0.7);
    expect(split.cutoffAt).toBe(7);
    expect(split.trainObservationCount).toBe(13);
    expect(split.testObservationCount).toBe(7);
    expect(split.symbols).toEqual(['WARD/USDT']);
    expect(split.train['WARD/USDT']?.gateio).toHaveLength(7);
    expect(split.train['WARD/USDT']?.bitget).toHaveLength(6);
    expect(split.test['WARD/USDT']?.gateio).toHaveLength(3);
    expect(split.test['WARD/USDT']?.bitget).toHaveLength(4);
    expect(
      split.train['WARD/USDT']!.gateio.every((entry) => entry.fetchedAt <= split.cutoffAt!),
    ).toBe(true);
    expect(
      split.test['WARD/USDT']!.gateio.every((entry) => entry.fetchedAt > split.cutoffAt!),
    ).toBe(true);
  });
});

describe('status rules', () => {
  const base = {
    trainTotalPnl: D('1'),
    testTotalPnl: D('1'),
    testObservationCount: 100,
    testEligibleSymbolCount: 1,
    testBatchCount: 3,
    testClosedBatchCount: 3,
    metadataComplete: true,
    coreMarketsWired: true,
  };

  it('is NOT_STRICT without complete market metadata', () => {
    expect(determinePortfolioStatus({ ...base, metadataComplete: false }).status).toBe(
      'NOT_STRICT',
    );
  });

  it('is INSUFFICIENT_SAMPLE when test has no observations', () => {
    expect(
      determinePortfolioStatus({
        ...base,
        testObservationCount: 0,
        testEligibleSymbolCount: 0,
        testBatchCount: 0,
        testClosedBatchCount: 0,
      }).status,
    ).toBe('INSUFFICIENT_SAMPLE');
  });

  it('is NO_EDGE when enough test observations exist but no batch traded', () => {
    expect(
      determinePortfolioStatus({ ...base, testBatchCount: 0, testClosedBatchCount: 0 }).status,
    ).toBe('NO_EDGE');
  });

  it('never becomes CANDIDATE_POSITIVE with fewer than three closed test batches', () => {
    expect(
      determinePortfolioStatus({ ...base, testBatchCount: 2, testClosedBatchCount: 2 }).status,
    ).toBe('INSUFFICIENT_SAMPLE');
  });

  it('requires positive test pnl and positive train pnl', () => {
    expect(determinePortfolioStatus({ ...base, testTotalPnl: D('0') }).status).toBe('NO_EDGE');
    expect(determinePortfolioStatus({ ...base, trainTotalPnl: D('-1') }).status).toBe('NO_EDGE');
    expect(determinePortfolioStatus(base).status).toBe('CANDIDATE_POSITIVE');
  });
});

describe('market metadata', () => {
  const egl1Gate = {
    venueId: 'gateio',
    exchangeSymbol: 'EGL1/USDT',
    unifiedSymbol: 'EGL1/USDT',
    base: 'EGL1',
    quote: 'USDT',
    active: true,
    pricePrecision: 6,
    amountPrecision: 0,
    priceStep: '0.000001',
    amountStep: '1',
    minAmount: '1',
    minNotional: '3',
  };
  const egl1Bitget = {
    ...egl1Gate,
    venueId: 'bitget',
    exchangeSymbol: 'EGL1USDT',
    pricePrecision: 5,
    amountPrecision: 2,
    priceStep: '0.00001',
    amountStep: '0.01',
    minNotional: '1',
  };

  it('loads real Gate/Bitget step and minimum constraints', () => {
    const bundle: MarketMetadataBundle = {
      source: 'file',
      capturedAt: '2026-12-01T00:00:00.000Z',
      proxyUrl: null,
      markets: [egl1Gate, egl1Bitget].map((market) => ({
        ...market,
        priceStep: D(market.priceStep),
        amountStep: D(market.amountStep),
        minAmount: D(market.minAmount),
        minNotional: D(market.minNotional),
      })),
    };
    const validation = validateMarketMetadataForSymbols(bundle, ['EGL1/USDT']);
    expect(validation.complete).toBe(true);
    expect(validation.missing).toEqual([]);
    expect(validation.assetIdentityVerified).toBe(false);
    expect(validation.executionCapabilityVerified).toBe(false);
    const constraints = marketConstraintsForSymbol(validation, 'EGL1/USDT');
    expect(constraints?.gateio.priceStep.toFixed()).toBe('0.000001');
    expect(constraints?.gateio.amountStep.toFixed()).toBe('1');
    expect(constraints?.gateio.minNotional?.toFixed()).toBe('3');
    expect(constraints?.bitget.priceStep.toFixed()).toBe('0.00001');
    expect(constraints?.bitget.amountStep.toFixed()).toBe('0.01');
    expect(constraints?.bitget.minNotional?.toFixed()).toBe('1');
  });

  it('marks missing steps or missing venues incomplete instead of guessing', () => {
    const bundle: MarketMetadataBundle = {
      source: 'file',
      capturedAt: null,
      proxyUrl: null,
      markets: [
        {
          venueId: 'gateio',
          exchangeSymbol: 'EGL1/USDT',
          unifiedSymbol: 'EGL1/USDT',
          base: 'EGL1',
          quote: 'USDT',
          active: true,
          pricePrecision: 6,
          amountPrecision: 0,
          amountStep: D('1'),
          minAmount: D('1'),
          minNotional: D('3'),
        },
      ],
    };
    const validation = validateMarketMetadataForSymbols(bundle, ['EGL1/USDT']);
    expect(validation.complete).toBe(false);
    expect(validation.missing).toEqual(
      expect.arrayContaining([
        { venueId: 'gateio', symbol: 'EGL1/USDT', field: 'priceStep' },
        { venueId: 'bitget', symbol: 'EGL1/USDT', field: 'market' },
      ]),
    );
  });

  it('loads a public-loadMarkets JSON file without accepting metadata as identity proof', () => {
    const dir = mkdtempSync(join(tmpdir(), 'portfolio-metadata-'));
    cleanup.push(dir);
    const path = join(dir, 'markets.json');
    writeFileSync(
      path,
      JSON.stringify({ generatedAt: '2026-12-01T00:00:00.000Z', markets: [egl1Gate, egl1Bitget] }),
      'utf8',
    );
    const bundle = loadMarketMetadataFile(path);
    expect(bundle.markets).toHaveLength(2);
    expect(bundle.capturedAt).toBe('2026-12-01T00:00:00.000Z');
    const validation = validateMarketMetadataForSymbols(bundle, ['EGL1/USDT']);
    expect(validation.complete).toBe(true);
    expect(validation.assetIdentityVerified).toBe(false);
    expect(validation.executionCapabilityVerified).toBe(false);
  });
});

describe('tick DB loading and report output', () => {
  it('reads only Gate/Bitget valid tick books and counts bad rows', () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(`
        CREATE TABLE tick_books (
          id INTEGER PRIMARY KEY,
          venue_id TEXT NOT NULL,
          unified_symbol TEXT NOT NULL,
          fetched_at INTEGER NOT NULL,
          bids_json TEXT,
          asks_json TEXT,
          error TEXT
        )
      `);
      const insert = db.prepare(
        `INSERT INTO tick_books (id, venue_id, unified_symbol, fetched_at, bids_json, asks_json, error)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      insert.run(1, 'gateio', 'WARD/USDT', 1_000, '[["99","2"]]', '[["100","2"]]', null);
      insert.run(2, 'bitget', 'WARD/USDT', 1_001, '[["99","2"]]', '[["100","2"]]', null);
      insert.run(3, 'gateio', 'WARD/USDT', 1_002, null, null, 'network_error');
      insert.run(4, 'bitget', 'WARD/USDT', 1_003, 'not-json', '[]', null);
      insert.run(5, 'gateio', 'OTHER/USDT', 1_004, '[["1","1"]]', '[["2","1"]]', null);
      const result = readPortfolioTickBooks(db, { symbols: ['WARD/USDT'] });
      expect(result.books).toHaveLength(2);
      expect(result.rowsRead).toBe(4);
      expect(result.errorRows).toBe(1);
      expect(result.invalidRows).toBe(1);
      expect(result.symbols).toEqual(['WARD/USDT']);
      expect(result.missingSymbols).toEqual([]);
      expect(result.venueBookCounts).toEqual({ gateio: 1, bitget: 1 });
    } finally {
      db.close();
    }
  });

  it('serializes initial equity and CSV headers without inventing batches', () => {
    const initialBalances = {
      gateio: { usdt: D('100'), base: D('0'), costBasisUsd: D('0') },
      bitget: { usdt: D('100'), base: D('0'), costBasisUsd: D('0') },
    };
    const result = runPortfolioBacktest({
      executionMode: 'parallel_fok',
      symbol: 'WARD/USDT',
      books: { gateio: [], bitget: [] },
      initialBalances,
      markets: {
        gateio: {
          priceStep: D('0.0001'),
          amountStep: D('0.01'),
          minAmount: D('0.01'),
          minNotional: D('1'),
        },
        bitget: {
          priceStep: D('0.0001'),
          amountStep: D('0.01'),
          minAmount: D('0.01'),
          minNotional: D('1'),
        },
      },
      feeBps: { gateio: D('2.97'), bitget: D('2') },
      executionLatencyMs: 250,
      maxGapMs: 250,
      minNetBps: D('5'),
      notionalCapUsd: D('20'),
    });
    const split = serializePortfolioSplit({
      result,
      initialBalances,
      start: 1_000,
      end: 2_000,
      observations: { total: 0, gateio: 0, bitget: 0 },
      fees: { gateio: D('2.97'), bitget: D('2') },
    });
    expect(split.initialEquityUsd).toBe(200);
    expect(split.finalLiquidationEquityUsd).toBe(200);
    expect(split.batchCount).toBe(0);
    expect(split.equityCurve[0]?.kind).toBe('initial');
    expect(split.equityCurve.filter((point) => point.kind === 'initial')).toHaveLength(1);
    expect(new Set(split.equityCurve.map((point) => point.at)).size).toBe(split.equityCurve.length);
    expect(split.equityCurve).toHaveLength(split.equityCurveSampling.sampledPoints);
    const symbol: SerializedSymbolReport = {
      symbol: 'WARD/USDT',
      initialization: {},
      train: split,
      test: {
        status: 'INSUFFICIENT_DATA',
        reason: 'missing_books',
        missingVenues: ['bitget'],
        observations: { total: 0, gateio: 0, bitget: 0 },
      },
    };
    expect(buildPortfolioEquityCsv([symbol])).toContain('split,symbol,kind,at,equity_usd');
    expect(buildPortfolioBatchCsv([symbol])).toContain('split,symbol,batch_id,status');
    expect(
      aggregateSplitTotals([
        {
          eligible: true,
          reason: 'ok',
          missingVenues: [],
          observations: { total: 0, gateio: 0, bitget: 0 },
          initialBalances,
          books: { gateio: [], bitget: [] },
          result,
        },
      ]).initialEquityUsd.toFixed(),
    ).toBe('200');
  });

  it('keeps benchmark summary values null when the initial baseline is unknown', () => {
    const initialBalances = {
      gateio: { usdt: D('0'), base: D('1'), costBasisUsd: D('100') },
      bitget: { usdt: D('100'), base: D('0'), costBasisUsd: D('0') },
    };
    const result = runPortfolioBacktest({
      executionMode: 'parallel_fok',
      symbol: 'WARD/USDT',
      books: {
        gateio: [book({ id: 1, venueId: 'gateio', fetchedAt: 1_000 })],
        bitget: [book({ id: 2, venueId: 'bitget', fetchedAt: 1_000 })],
      },
      initialBalances,
      markets: {
        gateio: { priceStep: D('0.0001'), amountStep: D('0.01') },
        bitget: { priceStep: D('0.0001'), amountStep: D('0.01') },
      },
      feeBps: { gateio: D('0'), bitget: D('0') },
      executionLatencyMs: 0,
      maxGapMs: 250,
      minNetBps: D('5'),
      notionalCapUsd: D('20'),
    });
    const split = serializePortfolioSplit({
      result,
      initialBalances,
      start: 500,
      end: 1_000,
      observations: { total: 2, gateio: 1, bitget: 1 },
      fees: { gateio: D('0'), bitget: D('0') },
      books: {
        gateio:
          result.batches.length > 0 ? [] : [book({ id: 1, venueId: 'gateio', fetchedAt: 1_000 })],
        bitget:
          result.batches.length > 0 ? [] : [book({ id: 2, venueId: 'bitget', fetchedAt: 1_000 })],
      },
    });

    expect(split.buyHoldBenchmark?.complete).toBe(false);
    expect(split.buyHoldBenchmark?.initialComplete).toBe(false);
    expect(split.buyHoldBenchmark?.strategyBeatsBuyHold).toBeNull();
    expect(split.buyHoldBenchmark?.initialEquityUsd).toBeNull();
    expect(split.buyHoldBenchmark?.finalEquityUsd).toBeNull();
    expect(split.buyHoldBenchmark?.totalPnlUsd).toBeNull();
    expect(split.buyHoldBenchmark?.incompleteReasons.length).toBeGreaterThan(0);
    expect(split.equityCurve).toHaveLength(split.equityCurveSampling.sampledPoints);
  });
});
