import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Decimal, type MarketMetadata } from '@arb/core';
import { createCexAdapter, createPublicRuntime } from '@arb/venues-cex';
import { parseTrainFraction, splitByObservationTime } from './lib/backtest-split.js';
import {
  runPortfolioBacktest,
  type PortfolioBacktestResult,
  type PortfolioBatch,
  type PortfolioEquityCurveSampling,
  type PortfolioEquityPoint,
  type PortfolioMarketConstraints,
  type PortfolioVenueBalance,
  type PortfolioVenueId,
} from './lib/portfolio-backtest.js';
import {
  loadPortfolioTickBooks,
  PORTFOLIO_VENUES,
  type PortfolioTickLoadResult,
} from './lib/portfolio-db.js';
import type { TickBook } from './lib/tick-backtest.js';
import {
  buildBuyAndHoldBenchmark,
  comparePortfolioToBuyHold,
  type PortfolioBenchmarkComparisonPoint,
} from './lib/portfolio-benchmark.js';

const ZERO = new Decimal(0);
const DEFAULT_FEES = 'gateio=2.97,bitget=2';
const DEFAULT_INITIAL_AMOUNTS = 'gateio=0,bitget=0';

export type PortfolioReportStatus =
  'NO_EDGE' | 'INSUFFICIENT_SAMPLE' | 'CANDIDATE_POSITIVE' | 'NOT_STRICT';

export interface PortfolioCliOptions {
  dbPath: string;
  pairs: readonly string[] | 'all';
  fees: Record<PortfolioVenueId, Decimal>;
  maxGapMs: number;
  executionLatencyMs: number;
  minNetBps: Decimal;
  trainFraction: number;
  notionalCapUsd: Decimal;
  maxEquityPoints: number;
  initialUsdt: Record<PortfolioVenueId, Decimal>;
  initialBase: Record<PortfolioVenueId, Decimal>;
  initialCostUsd: Record<PortfolioVenueId, Decimal>;
  baseValueUsd: Record<PortfolioVenueId, Decimal> | undefined;
  initialBaseValueUsd: Record<PortfolioVenueId, Decimal> | undefined;
  initialBasePriceUsd: Decimal | undefined;
  singleLegFailure: { failOnBatch: number; failedLeg: 'buy' | 'sell' } | undefined;
  marketMetadataPath: string | undefined;
  livePublicMetadata: boolean;
  marketMetadataOut: string | undefined;
  proxyUrl: string | undefined;
  outDir: string;
  equityCsvPath: string | undefined;
  batchCsvPath: string | undefined;
}

export interface MarketMetadataBundle {
  source: 'file' | 'live_public_load_markets';
  capturedAt: string | null;
  proxyUrl: string | null;
  markets: MarketMetadata[];
}

export interface MarketMetadataValidation {
  complete: boolean;
  matchedMarkets: Array<{
    venueId: PortfolioVenueId;
    unifiedSymbol: string;
    exchangeSymbol: string;
    priceStep: Decimal;
    amountStep: Decimal;
    minAmount: Decimal;
    minNotional: Decimal;
  }>;
  missing: Array<{ venueId: PortfolioVenueId; symbol: string; field: string }>;
  assetIdentityVerified: false;
  executionCapabilityVerified: false;
}

export interface InitializationValuation {
  venueId: PortfolioVenueId;
  baseAmount: Decimal;
  costBasisUsd: Decimal;
  baseValueUsd: Decimal;
  priceUsd: Decimal;
  priceSource: 'explicit_cost_basis' | 'base_value_usd' | 'first_book_mid' | 'explicit_price';
  inventorySource: 'explicit_inventory' | 'derived_research_inventory';
}

export interface SymbolInitialization {
  symbol: string;
  mode: 'explicit_inventory' | 'derived_research_inventory';
  researchOnly: true;
  notRealAccount: true;
  venues: Record<PortfolioVenueId, InitializationValuation>;
  directionReadiness: {
    gateioToBitget: boolean;
    bitgetToGateio: boolean;
  };
  tradableInventory: boolean;
  totalUsdt: Decimal;
  totalBaseValueUsd: Decimal;
  totalCostBasisUsd: Decimal;
}

function optionValue(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index < 0) return undefined;
  const value = args[index + 1];
  if (value === undefined || value.startsWith('--')) {
    throw new Error(`${name} requires a value`);
  }
  return value;
}

function parseDecimal(raw: string, label: string): Decimal {
  const value = new Decimal(raw.trim());
  if (!value.isFinite()) throw new Error(`${label} must be finite`);
  return value;
}

function parseNonNegativeDecimal(raw: string, label: string): Decimal {
  const value = parseDecimal(raw, label);
  if (value.lt(0)) throw new Error(`${label} must be non-negative`);
  return value;
}

function parsePositiveDecimal(raw: string, label: string): Decimal {
  const value = parseDecimal(raw, label);
  if (value.lte(0)) throw new Error(`${label} must be positive`);
  return value;
}

function parseInteger(raw: string, label: string): number {
  const value = Number(raw.trim());
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`${label} must be a non-negative integer`);
  }
  return value;
}

function parsePositiveInteger(raw: string, label: string): number {
  const value = parseInteger(raw, label);
  if (value <= 0) throw new Error(`${label} must be a positive integer`);
  return value;
}

export function parseVenueAmounts(
  raw: string,
  label: string,
  options: { allowScalar: boolean },
): Partial<Record<PortfolioVenueId, Decimal>> {
  const text = raw.trim();
  if (!text) throw new Error(`${label} must not be empty`);
  const result: Partial<Record<PortfolioVenueId, Decimal>> = {};
  if (!text.includes('=')) {
    if (!options.allowScalar) throw new Error(`${label} must use venue=value entries`);
    const value = parseNonNegativeDecimal(text, label);
    for (const venue of PORTFOLIO_VENUES) result[venue] = value;
    return result;
  }
  for (const entry of text.split(',')) {
    const part = entry.trim();
    if (!part) continue;
    const equals = part.indexOf('=');
    if (equals <= 0 || equals === part.length - 1) {
      throw new Error(`invalid ${label} entry ${part}; expected venue=value`);
    }
    const venue = part.slice(0, equals).trim().toLowerCase();
    if (venue !== 'gateio' && venue !== 'bitget') {
      throw new Error(`unsupported venue ${venue} in ${label}; expected gateio or bitget`);
    }
    if (result[venue] !== undefined) throw new Error(`duplicate venue ${venue} in ${label}`);
    result[venue] = parseNonNegativeDecimal(part.slice(equals + 1), `${label} ${venue}`);
  }
  if (Object.keys(result).length === 0) throw new Error(`${label} must contain at least one entry`);
  return result;
}

function completeVenueAmounts(
  amounts: Partial<Record<PortfolioVenueId, Decimal>>,
  label: string,
  fallback: Decimal = ZERO,
): Record<PortfolioVenueId, Decimal> {
  const result: Partial<Record<PortfolioVenueId, Decimal>> = {};
  for (const venue of PORTFOLIO_VENUES) result[venue] = amounts[venue] ?? fallback;
  for (const venue of PORTFOLIO_VENUES) {
    if (result[venue] === undefined) throw new Error(`${label} is missing ${venue}`);
  }
  return result as Record<PortfolioVenueId, Decimal>;
}

function parsePairs(raw: string): readonly string[] | 'all' {
  if (raw.trim().toLowerCase() === 'all') return 'all';
  const pairs = [...new Set(raw.split(',').map((value) => value.trim().toUpperCase()))].filter(
    Boolean,
  );
  if (pairs.length === 0) throw new Error('--pairs must contain at least one symbol or all');
  return pairs;
}

function validateFees(
  fees: Partial<Record<PortfolioVenueId, Decimal>>,
): Record<PortfolioVenueId, Decimal> {
  const missing = PORTFOLIO_VENUES.filter((venue) => fees[venue] === undefined);
  if (missing.length > 0) {
    throw new Error(`missing taker fee for venue(s): ${missing.join(', ')}; pass --fees`);
  }
  const complete = completeVenueAmounts(fees, '--fees');
  for (const venue of PORTFOLIO_VENUES) {
    if (complete[venue].gte(10_000)) throw new Error(`--fees ${venue} must be below 10000 bps`);
  }
  return complete;
}

export function validatePortfolioCliOptions(options: PortfolioCliOptions): void {
  if (options.initialBaseValueUsd !== undefined) {
    if (options.initialBasePriceUsd !== undefined && options.initialBasePriceUsd.lte(0)) {
      throw new Error('--initial-base-price-usd must be positive');
    }
    if (PORTFOLIO_VENUES.some((venue) => options.initialBase[venue].gt(0))) {
      throw new Error('--initial-base-value-usd cannot be combined with non-zero --initial-base');
    }
    if (PORTFOLIO_VENUES.some((venue) => options.initialCostUsd[venue].gt(0))) {
      throw new Error(
        '--initial-base-value-usd cannot be combined with non-zero --initial-cost-usd',
      );
    }
    if (
      options.baseValueUsd !== undefined &&
      PORTFOLIO_VENUES.some((venue) => options.baseValueUsd![venue].gt(0))
    ) {
      throw new Error('--initial-base-value-usd cannot be combined with --base-value-usd');
    }
    return;
  }
  for (const venue of PORTFOLIO_VENUES) {
    const base = options.initialBase[venue];
    const cost = options.initialCostUsd[venue];
    const value = options.baseValueUsd?.[venue] ?? ZERO;
    if (base.isZero() && cost.gt(0)) {
      throw new Error(`initial cost basis without initial base for ${venue}`);
    }
    if (base.gt(0) && cost.isZero() && value.isZero()) {
      throw new Error(
        `missing initial cost basis for ${venue}; pass --initial-cost-usd or --base-value-usd`,
      );
    }
  }
}

export function parsePortfolioCliArgs(argv: readonly string[]): PortfolioCliOptions {
  const args = [...argv];
  const fees = validateFees(
    parseVenueAmounts(optionValue(args, '--fees') ?? DEFAULT_FEES, '--fees', {
      allowScalar: false,
    }),
  );
  const initialBaseValueRaw = optionValue(args, '--initial-base-value-usd');
  const baseValueRaw = optionValue(args, '--base-value-usd');
  const basePriceRaw = optionValue(args, '--initial-base-price-usd');
  const failSellRaw = optionValue(args, '--fail-sell-batch');
  const failBuyRaw = optionValue(args, '--fail-buy-batch');
  if (failSellRaw !== undefined && failBuyRaw !== undefined) {
    throw new Error('--fail-sell-batch and --fail-buy-batch cannot be combined');
  }
  const options: PortfolioCliOptions = {
    dbPath: resolve(optionValue(args, '--db') ?? 'data/ticks/backtest-ticks.sqlite'),
    pairs: parsePairs(optionValue(args, '--pairs') ?? 'all'),
    fees,
    maxGapMs: parseInteger(optionValue(args, '--max-gap-ms') ?? '250', '--max-gap-ms'),
    executionLatencyMs: parseInteger(
      optionValue(args, '--execution-latency-ms') ?? '250',
      '--execution-latency-ms',
    ),
    minNetBps: parseDecimal(optionValue(args, '--min-net-bps') ?? '5', '--min-net-bps'),
    trainFraction: parseTrainFraction(optionValue(args, '--train-fraction') ?? '0.7'),
    notionalCapUsd: parsePositiveDecimal(
      optionValue(args, '--notional-cap-usd') ?? '20',
      '--notional-cap-usd',
    ),
    maxEquityPoints: (() => {
      const value = parsePositiveInteger(
        optionValue(args, '--max-equity-points') ?? '1000',
        '--max-equity-points',
      );
      if (value < 2) throw new Error('--max-equity-points must be at least 2');
      return value;
    })(),
    initialUsdt: completeVenueAmounts(
      parseVenueAmounts(
        optionValue(args, '--initial-usdt') ?? DEFAULT_INITIAL_AMOUNTS,
        '--initial-usdt',
        { allowScalar: true },
      ),
      '--initial-usdt',
    ),
    initialBase: completeVenueAmounts(
      parseVenueAmounts(
        optionValue(args, '--initial-base') ?? DEFAULT_INITIAL_AMOUNTS,
        '--initial-base',
        { allowScalar: true },
      ),
      '--initial-base',
    ),
    initialCostUsd: completeVenueAmounts(
      parseVenueAmounts(
        optionValue(args, '--initial-cost-usd') ?? DEFAULT_INITIAL_AMOUNTS,
        '--initial-cost-usd',
        { allowScalar: true },
      ),
      '--initial-cost-usd',
    ),
    baseValueUsd:
      baseValueRaw === undefined
        ? undefined
        : completeVenueAmounts(
            parseVenueAmounts(baseValueRaw, '--base-value-usd', { allowScalar: false }),
            '--base-value-usd',
          ),
    initialBaseValueUsd:
      initialBaseValueRaw === undefined
        ? undefined
        : completeVenueAmounts(
            parseVenueAmounts(initialBaseValueRaw, '--initial-base-value-usd', {
              allowScalar: true,
            }),
            '--initial-base-value-usd',
          ),
    initialBasePriceUsd:
      basePriceRaw === undefined
        ? undefined
        : parsePositiveDecimal(basePriceRaw, '--initial-base-price-usd'),
    singleLegFailure:
      failSellRaw !== undefined
        ? { failOnBatch: parsePositiveInteger(failSellRaw, '--fail-sell-batch'), failedLeg: 'sell' }
        : failBuyRaw !== undefined
          ? { failOnBatch: parsePositiveInteger(failBuyRaw, '--fail-buy-batch'), failedLeg: 'buy' }
          : undefined,
    marketMetadataPath:
      optionValue(args, '--market-metadata') === undefined
        ? undefined
        : resolve(optionValue(args, '--market-metadata')!),
    livePublicMetadata: args.includes('--live-public-metadata'),
    marketMetadataOut:
      optionValue(args, '--market-metadata-out') === undefined
        ? undefined
        : resolve(optionValue(args, '--market-metadata-out')!),
    proxyUrl: optionValue(args, '--proxy'),
    outDir: resolve(optionValue(args, '--out') ?? 'data/backtests'),
    equityCsvPath: optionValue(args, '--equity-csv'),
    batchCsvPath: optionValue(args, '--batch-csv'),
  };
  if (options.livePublicMetadata && options.marketMetadataPath !== undefined) {
    throw new Error('--live-public-metadata cannot be combined with --market-metadata');
  }
  if (options.livePublicMetadata && !options.proxyUrl) {
    throw new Error('--live-public-metadata requires an explicit --proxy');
  }
  if (options.marketMetadataOut !== undefined && !options.livePublicMetadata) {
    throw new Error('--market-metadata-out requires --live-public-metadata');
  }
  validatePortfolioCliOptions(options);
  return options;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function optionalDecimalField(value: unknown, label: string): Decimal | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  try {
    const parsed = new Decimal(String(value));
    if (!parsed.isFinite() || parsed.lt(0)) throw new Error('not a non-negative decimal');
    return parsed;
  } catch {
    throw new Error(`${label} must be a non-negative decimal`);
  }
}

function optionalNumberField(value: unknown, fallback: number, label: string): number {
  if (value === undefined || value === null || value === '') return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) throw new Error(`${label} must be finite`);
  return parsed;
}

function requiredStringField(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`${label} is required`);
  return value.trim();
}

function marketFromRaw(value: unknown, index: number): MarketMetadata {
  if (!isRecord(value)) throw new Error(`market metadata entry ${index} must be an object`);
  const venueId = requiredStringField(value.venueId ?? value.venue, `market[${index}].venueId`);
  if (venueId !== 'gateio' && venueId !== 'bitget') {
    throw new Error(`market metadata entry ${index} has unsupported venue ${venueId}`);
  }
  const exchangeSymbol = requiredStringField(
    value.exchangeSymbol ?? value.symbol,
    `market[${index}].exchangeSymbol`,
  );
  const unifiedSymbol = requiredStringField(
    value.unifiedSymbol ?? value.unified ?? exchangeSymbol,
    `market[${index}].unifiedSymbol`,
  ).toUpperCase();
  const priceStep = optionalDecimalField(
    value.priceStep ?? value.precision?.toString?.(),
    `market[${index}].priceStep`,
  );
  const amountStep = optionalDecimalField(value.amountStep, `market[${index}].amountStep`);
  const minAmount = optionalDecimalField(value.minAmount, `market[${index}].minAmount`);
  const minNotional = optionalDecimalField(value.minNotional, `market[${index}].minNotional`);
  const feeTakerBps = optionalDecimalField(value.feeTakerBps, `market[${index}].feeTakerBps`);
  const makerFeeBps = optionalDecimalField(value.makerFeeBps, `market[${index}].makerFeeBps`);
  const market: MarketMetadata = {
    venueId,
    exchangeSymbol,
    unifiedSymbol,
    base: requiredStringField(value.base, `market[${index}].base`).toUpperCase(),
    quote: requiredStringField(value.quote, `market[${index}].quote`).toUpperCase(),
    active: value.active === undefined ? true : Boolean(value.active),
    pricePrecision: optionalNumberField(value.pricePrecision, 0, `market[${index}].pricePrecision`),
    amountPrecision: optionalNumberField(
      value.amountPrecision,
      0,
      `market[${index}].amountPrecision`,
    ),
    ...(priceStep !== undefined ? { priceStep } : {}),
    ...(amountStep !== undefined ? { amountStep } : {}),
    ...(minAmount !== undefined ? { minAmount } : {}),
    ...(minNotional !== undefined ? { minNotional } : {}),
    ...(feeTakerBps !== undefined ? { feeTakerBps } : {}),
    ...(makerFeeBps !== undefined ? { makerFeeBps } : {}),
    ...(value.supportsIoc === undefined ? {} : { supportsIoc: Boolean(value.supportsIoc) }),
    ...(value.supportsFok === undefined ? {} : { supportsFok: Boolean(value.supportsFok) }),
  };
  return market;
}

function marketsFromJson(value: unknown): { markets: MarketMetadata[]; capturedAt: string | null } {
  if (Array.isArray(value)) {
    return { markets: value.map((entry, index) => marketFromRaw(entry, index)), capturedAt: null };
  }
  if (!isRecord(value)) throw new Error('market metadata JSON must be an array or object');
  const capturedAt =
    typeof value.generatedAt === 'string'
      ? value.generatedAt
      : typeof value.capturedAt === 'string'
        ? value.capturedAt
        : null;
  if (Array.isArray(value.markets)) {
    return {
      markets: value.markets.map((entry, index) => marketFromRaw(entry, index)),
      capturedAt,
    };
  }
  const flattened: unknown[] = [];
  for (const venue of PORTFOLIO_VENUES) {
    const entries = value[venue];
    if (Array.isArray(entries)) {
      for (const entry of entries) {
        flattened.push(isRecord(entry) ? { ...entry, venueId: entry.venueId ?? venue } : entry);
      }
    }
  }
  if (flattened.length === 0) {
    throw new Error('market metadata JSON contains no markets array');
  }
  return { markets: flattened.map((entry, index) => marketFromRaw(entry, index)), capturedAt };
}

export function loadMarketMetadataFile(path: string): MarketMetadataBundle {
  if (!existsSync(path)) throw new Error(`market metadata file not found: ${path}`);
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown;
  const result = marketsFromJson(parsed);
  return {
    source: 'file',
    capturedAt: result.capturedAt,
    proxyUrl: null,
    markets: result.markets,
  };
}

export async function loadLivePublicMetadata(proxyUrl: string): Promise<MarketMetadataBundle> {
  const markets: MarketMetadata[] = [];
  for (const venueId of PORTFOLIO_VENUES) {
    const adapter = createCexAdapter(venueId, createPublicRuntime(4), {
      readOnly: true,
      proxyUrl,
    });
    try {
      markets.push(...(await adapter.loadMarkets()));
    } finally {
      await adapter.close?.();
    }
  }
  return {
    source: 'live_public_load_markets',
    capturedAt: new Date().toISOString(),
    proxyUrl,
    markets,
  };
}

function redactProxy(proxyUrl: string | null): string | null {
  if (!proxyUrl) return null;
  try {
    const url = new URL(proxyUrl);
    if (url.password) url.password = '***';
    return url.toString();
  } catch {
    return proxyUrl;
  }
}

export function serializeMarketMetadataBundle(
  bundle: MarketMetadataBundle,
): Record<string, unknown> {
  const markets = bundle.markets.map((market) => ({
    venueId: market.venueId,
    exchangeSymbol: market.exchangeSymbol,
    unifiedSymbol: market.unifiedSymbol,
    base: market.base,
    quote: market.quote,
    active: market.active,
    pricePrecision: market.pricePrecision,
    amountPrecision: market.amountPrecision,
    priceStep: market.priceStep?.toFixed() ?? null,
    amountStep: market.amountStep?.toFixed() ?? null,
    minAmount: market.minAmount?.toFixed() ?? null,
    minNotional: market.minNotional?.toFixed() ?? null,
    feeTakerBps: market.feeTakerBps?.toFixed() ?? null,
    makerFeeBps: market.makerFeeBps?.toFixed() ?? null,
    supportsIoc: market.supportsIoc ?? null,
    supportsFok: market.supportsFok ?? null,
  }));
  return {
    generatedAt: bundle.capturedAt,
    source: bundle.source,
    proxyUrl: redactProxy(bundle.proxyUrl),
    markets,
  };
}

export function validateMarketMetadataForSymbols(
  bundle: MarketMetadataBundle | undefined,
  symbols: readonly string[],
): MarketMetadataValidation {
  const missing: Array<{ venueId: PortfolioVenueId; symbol: string; field: string }> = [];
  const matchedMarkets: MarketMetadataValidation['matchedMarkets'] = [];
  if (bundle === undefined) {
    for (const symbol of symbols) {
      for (const venueId of PORTFOLIO_VENUES) missing.push({ venueId, symbol, field: 'metadata' });
    }
    return {
      complete: false,
      matchedMarkets,
      missing,
      assetIdentityVerified: false,
      executionCapabilityVerified: false,
    };
  }
  for (const symbol of symbols) {
    for (const venueId of PORTFOLIO_VENUES) {
      const market = bundle.markets.find(
        (entry) => entry.venueId === venueId && entry.unifiedSymbol.trim().toUpperCase() === symbol,
      );
      if (!market) {
        missing.push({ venueId, symbol, field: 'market' });
        continue;
      }
      if (!market.active) missing.push({ venueId, symbol, field: 'active' });
      if (!market.priceStep || market.priceStep.lte(0)) {
        missing.push({ venueId, symbol, field: 'priceStep' });
      }
      if (!market.amountStep || market.amountStep.lte(0)) {
        missing.push({ venueId, symbol, field: 'amountStep' });
      }
      if (market.minAmount === undefined || market.minAmount.lt(0)) {
        missing.push({ venueId, symbol, field: 'minAmount' });
      }
      if (market.minNotional === undefined || market.minNotional.lt(0)) {
        missing.push({ venueId, symbol, field: 'minNotional' });
      }
      if (
        market.priceStep &&
        market.amountStep &&
        market.minAmount !== undefined &&
        market.minNotional !== undefined
      ) {
        matchedMarkets.push({
          venueId,
          unifiedSymbol: symbol,
          exchangeSymbol: market.exchangeSymbol,
          priceStep: market.priceStep,
          amountStep: market.amountStep,
          minAmount: market.minAmount,
          minNotional: market.minNotional,
        });
      }
    }
  }
  return {
    complete: missing.length === 0 && symbols.length > 0,
    matchedMarkets,
    missing,
    assetIdentityVerified: false,
    executionCapabilityVerified: false,
  };
}

export interface FirstBookMid {
  price: Decimal;
  bookId: number;
  venueId: PortfolioVenueId;
  fetchedAt: number;
}

function firstBookMid(
  books: Readonly<Record<PortfolioVenueId, readonly TickBook[]>>,
): FirstBookMid | undefined {
  const all = [...books.gateio, ...books.bitget].sort(
    (left, right) => left.fetchedAt - right.fetchedAt || left.id - right.id,
  );
  for (const book of all) {
    const bestBid = book.bids[0];
    const bestAsk = book.asks[0];
    if (!bestBid || !bestAsk) continue;
    const price = bestBid.price.plus(bestAsk.price).div(2);
    if (price.lte(0)) continue;
    return {
      price,
      bookId: book.id,
      venueId: book.venueId as PortfolioVenueId,
      fetchedAt: book.fetchedAt,
    };
  }
  return undefined;
}

export function buildSymbolInitialization(input: {
  symbol: string;
  books: Readonly<Record<PortfolioVenueId, readonly TickBook[]>>;
  options: PortfolioCliOptions;
}): {
  balances: Record<PortfolioVenueId, PortfolioVenueBalance>;
  initialization: SymbolInitialization;
} {
  validatePortfolioCliOptions(input.options);
  const derived = input.options.initialBaseValueUsd !== undefined;
  let derivedPrice: Decimal | undefined;
  let firstMid: FirstBookMid | undefined;
  if (derived && input.options.initialBasePriceUsd === undefined) {
    firstMid = firstBookMid(input.books);
    if (!firstMid) {
      throw new Error(
        `cannot derive initial base price for ${input.symbol}: no two-sided book; pass --initial-base-price-usd`,
      );
    }
    derivedPrice = firstMid.price;
  }
  const venues: Partial<Record<PortfolioVenueId, InitializationValuation>> = {};
  const balances: Partial<Record<PortfolioVenueId, PortfolioVenueBalance>> = {};
  for (const venueId of PORTFOLIO_VENUES) {
    const usdt = input.options.initialUsdt[venueId];
    if (derived) {
      const baseValueUsd = input.options.initialBaseValueUsd![venueId];
      const priceUsd = input.options.initialBasePriceUsd ?? derivedPrice!;
      const baseAmount = priceUsd.gt(0) ? baseValueUsd.div(priceUsd) : ZERO;
      venues[venueId] = {
        venueId,
        baseAmount,
        costBasisUsd: baseValueUsd,
        baseValueUsd,
        priceUsd,
        priceSource:
          input.options.initialBasePriceUsd !== undefined ? 'explicit_price' : 'first_book_mid',
        inventorySource: 'derived_research_inventory',
      };
      balances[venueId] = { usdt, base: baseAmount, costBasisUsd: baseValueUsd };
      continue;
    }
    const baseAmount = input.options.initialBase[venueId];
    const explicitCost = input.options.initialCostUsd[venueId];
    const marketValue = input.options.baseValueUsd?.[venueId];
    const costBasisUsd = baseAmount.gt(0)
      ? explicitCost.gt(0)
        ? explicitCost
        : (marketValue ?? ZERO)
      : ZERO;
    const baseValueUsd = baseAmount.gt(0) ? (marketValue ?? costBasisUsd) : ZERO;
    venues[venueId] = {
      venueId,
      baseAmount,
      costBasisUsd,
      baseValueUsd,
      priceUsd: baseAmount.gt(0) ? baseValueUsd.div(baseAmount) : ZERO,
      priceSource: marketValue !== undefined ? 'base_value_usd' : 'explicit_cost_basis',
      inventorySource: 'explicit_inventory',
    };
    balances[venueId] = { usdt, base: baseAmount, costBasisUsd };
  }
  const completeBalances = balances as Record<PortfolioVenueId, PortfolioVenueBalance>;
  const completeVenues = venues as Record<PortfolioVenueId, InitializationValuation>;
  const gateioToBitget = completeBalances.gateio.base.gt(0) && completeBalances.bitget.usdt.gt(0);
  const bitgetToGateio = completeBalances.bitget.base.gt(0) && completeBalances.gateio.usdt.gt(0);
  const totalUsdt = PORTFOLIO_VENUES.reduce(
    (total, venue) => total.plus(completeBalances[venue].usdt),
    ZERO,
  );
  const totalBaseValueUsd = PORTFOLIO_VENUES.reduce(
    (total, venue) => total.plus(completeVenues[venue].baseValueUsd),
    ZERO,
  );
  const totalCostBasisUsd = PORTFOLIO_VENUES.reduce(
    (total, venue) => total.plus(completeBalances[venue].costBasisUsd),
    ZERO,
  );
  return {
    balances: completeBalances,
    initialization: {
      symbol: input.symbol,
      mode: derived ? 'derived_research_inventory' : 'explicit_inventory',
      researchOnly: true,
      notRealAccount: true,
      venues: completeVenues,
      directionReadiness: { gateioToBitget, bitgetToGateio },
      tradableInventory: gateioToBitget || bitgetToGateio,
      totalUsdt,
      totalBaseValueUsd,
      totalCostBasisUsd,
    },
  };
}

export interface PortfolioBooksSplit {
  cutoffAt: number | null;
  trainStart: number | null;
  trainEnd: number | null;
  testStart: number | null;
  testEnd: number | null;
  trainObservationCount: number;
  testObservationCount: number;
  symbols: string[];
  train: Record<string, Record<PortfolioVenueId, TickBook[]>>;
  test: Record<string, Record<PortfolioVenueId, TickBook[]>>;
}

function emptyGroupedBooks(
  symbols: readonly string[],
): Record<string, Record<PortfolioVenueId, TickBook[]>> {
  const grouped: Record<string, Record<PortfolioVenueId, TickBook[]>> = {};
  for (const symbol of symbols) grouped[symbol] = { gateio: [], bitget: [] };
  return grouped;
}

function groupBooks(
  books: readonly TickBook[],
  symbols: readonly string[],
): Record<string, Record<PortfolioVenueId, TickBook[]>> {
  const grouped = emptyGroupedBooks(symbols);
  for (const book of books) {
    const symbol = book.unifiedSymbol.trim().toUpperCase();
    const target = grouped[symbol] ?? (grouped[symbol] = { gateio: [], bitget: [] });
    if (book.venueId === 'gateio' || book.venueId === 'bitget') target[book.venueId].push(book);
  }
  return grouped;
}

export function splitPortfolioBooksByTime(
  books: readonly TickBook[],
  trainFraction: number,
): PortfolioBooksSplit {
  const split = splitByObservationTime(books, trainFraction);
  const symbols = [...new Set(books.map((book) => book.unifiedSymbol.trim().toUpperCase()))].sort();
  return {
    cutoffAt: split.cutoffAt,
    trainStart: split.trainStart,
    trainEnd: split.trainEnd,
    testStart: split.testStart,
    testEnd: split.testEnd,
    trainObservationCount: split.train.length,
    testObservationCount: split.test.length,
    symbols,
    train: groupBooks(split.train, symbols),
    test: groupBooks(split.test, symbols),
  };
}

export interface SymbolSplitOutcome {
  eligible: boolean;
  reason: 'ok' | 'missing_books' | 'market_metadata_missing';
  missingVenues: PortfolioVenueId[];
  observations: { total: number; gateio: number; bitget: number };
  initialBalances: Record<PortfolioVenueId, PortfolioVenueBalance>;
  books: Readonly<Record<PortfolioVenueId, readonly TickBook[]>>;
  result: PortfolioBacktestResult | null;
}

export function marketConstraintsForSymbol(
  validation: MarketMetadataValidation,
  symbol: string,
): Record<PortfolioVenueId, PortfolioMarketConstraints> | undefined {
  const constraints: Partial<Record<PortfolioVenueId, PortfolioMarketConstraints>> = {};
  for (const venueId of PORTFOLIO_VENUES) {
    const market = validation.matchedMarkets.find(
      (entry) => entry.venueId === venueId && entry.unifiedSymbol === symbol,
    );
    if (!market) return undefined;
    constraints[venueId] = {
      priceStep: market.priceStep,
      amountStep: market.amountStep,
      minAmount: market.minAmount,
      minNotional: market.minNotional,
    };
  }
  return constraints as Record<PortfolioVenueId, PortfolioMarketConstraints>;
}

export function runSymbolSplit(input: {
  symbol: string;
  books: Readonly<Record<PortfolioVenueId, readonly TickBook[]>>;
  initialBalances: Record<PortfolioVenueId, PortfolioVenueBalance>;
  markets: Record<PortfolioVenueId, PortfolioMarketConstraints> | undefined;
  options: PortfolioCliOptions;
}): SymbolSplitOutcome {
  const observations = {
    total: input.books.gateio.length + input.books.bitget.length,
    gateio: input.books.gateio.length,
    bitget: input.books.bitget.length,
  };
  const missingVenues: PortfolioVenueId[] = [];
  if (input.books.gateio.length === 0) missingVenues.push('gateio');
  if (input.books.bitget.length === 0) missingVenues.push('bitget');
  if (missingVenues.length > 0) {
    return {
      eligible: false,
      reason: 'missing_books',
      missingVenues,
      observations,
      initialBalances: input.initialBalances,
      books: input.books,
      result: null,
    };
  }
  if (input.markets === undefined) {
    return {
      eligible: false,
      reason: 'market_metadata_missing',
      missingVenues,
      observations,
      initialBalances: input.initialBalances,
      books: input.books,
      result: null,
    };
  }
  return {
    eligible: true,
    reason: 'ok',
    missingVenues,
    observations,
    initialBalances: input.initialBalances,
    books: input.books,
    result: runPortfolioBacktest({
      executionMode: 'parallel_fok',
      symbol: input.symbol,
      books: input.books,
      initialBalances: input.initialBalances,
      markets: input.markets,
      feeBps: input.options.fees,
      executionLatencyMs: input.options.executionLatencyMs,
      maxGapMs: input.options.maxGapMs,
      minNetBps: input.options.minNetBps,
      notionalCapUsd: input.options.notionalCapUsd,
      maxEquityPoints: input.options.maxEquityPoints,
      ...(input.options.singleLegFailure !== undefined
        ? { singleLegFailure: input.options.singleLegFailure }
        : {}),
    }),
  };
}

export interface PortfolioStatusInput {
  trainTotalPnl: Decimal;
  testTotalPnl: Decimal;
  testObservationCount: number;
  testEligibleSymbolCount: number;
  testBatchCount: number;
  testClosedBatchCount: number;
  metadataComplete: boolean;
  coreMarketsWired: boolean;
}

export interface PortfolioStatusDecision {
  status: PortfolioReportStatus;
  reasons: string[];
}

export const PORTFOLIO_STATUS_CRITERIA = {
  minIndependentClosedTestBatches: 3,
  requirePositiveTestTotalPnl: true,
  requirePositiveTrainTotalPnl: true,
  strictStatus: 'not_emitted',
  notStrictWhenMarketMetadataMissingOrIncomplete: true,
  notStrictWhenCoreMarketConstraintsNotWired: true,
} as const;

export function determinePortfolioStatus(input: PortfolioStatusInput): PortfolioStatusDecision {
  if (!input.metadataComplete) {
    return {
      status: 'NOT_STRICT',
      reasons: ['market_metadata_missing_or_incomplete'],
    };
  }
  if (!input.coreMarketsWired) {
    return { status: 'NOT_STRICT', reasons: ['core_markets_constraints_not_wired'] };
  }
  if (input.testObservationCount === 0) {
    return { status: 'INSUFFICIENT_SAMPLE', reasons: ['test_empty'] };
  }
  if (input.testEligibleSymbolCount === 0) {
    return { status: 'INSUFFICIENT_SAMPLE', reasons: ['test_no_two_sided_symbols'] };
  }
  if (input.testBatchCount === 0) {
    return { status: 'NO_EDGE', reasons: ['test_no_batches'] };
  }
  if (input.testClosedBatchCount < PORTFOLIO_STATUS_CRITERIA.minIndependentClosedTestBatches) {
    return {
      status: 'INSUFFICIENT_SAMPLE',
      reasons: [
        `test_closed_batches_below_${PORTFOLIO_STATUS_CRITERIA.minIndependentClosedTestBatches}`,
      ],
    };
  }
  if (input.testTotalPnl.lte(0)) {
    return { status: 'NO_EDGE', reasons: ['test_total_pnl_not_positive'] };
  }
  if (input.trainTotalPnl.lte(0)) {
    return { status: 'NO_EDGE', reasons: ['train_total_pnl_not_positive'] };
  }
  return { status: 'CANDIDATE_POSITIVE', reasons: [] };
}

export interface PortfolioSplitTotals {
  symbolCount: number;
  batchCount: number;
  closedBatchCount: number;
  hedgedBatchCount: number;
  hedgedPartialBatchCount: number;
  unhedgedBatchCount: number;
  initialEquityUsd: Decimal;
  finalLiquidationEquityUsd: Decimal;
  realizedPnlUsd: Decimal;
  unrealizedPnlUsd: Decimal;
  totalPnlUsd: Decimal;
  maxSymbolDrawdownUsd: Decimal;
  returnPct: Decimal;
  rejections: Record<string, number>;
}

export function aggregateSplitTotals(
  outcomes: readonly SymbolSplitOutcome[],
): PortfolioSplitTotals {
  let initialEquityUsd = ZERO;
  let finalLiquidationEquityUsd = ZERO;
  let realizedPnlUsd = ZERO;
  let unrealizedPnlUsd = ZERO;
  let totalPnlUsd = ZERO;
  let maxSymbolDrawdownUsd = ZERO;
  let batchCount = 0;
  let closedBatchCount = 0;
  let hedgedBatchCount = 0;
  let hedgedPartialBatchCount = 0;
  let unhedgedBatchCount = 0;
  const rejections: Record<string, number> = {};
  let symbolCount = 0;
  for (const outcome of outcomes) {
    if (!outcome.result) continue;
    symbolCount += 1;
    const result = outcome.result;
    initialEquityUsd = initialEquityUsd.plus(result.initialEquityUsd);
    finalLiquidationEquityUsd = finalLiquidationEquityUsd.plus(result.finalLiquidationValueUsd);
    realizedPnlUsd = realizedPnlUsd.plus(result.realizedPnlUsd);
    unrealizedPnlUsd = unrealizedPnlUsd.plus(result.unrealizedPnlUsd);
    totalPnlUsd = totalPnlUsd.plus(result.totalPnlUsd);
    if (result.maxDrawdownUsd.gt(maxSymbolDrawdownUsd)) {
      maxSymbolDrawdownUsd = result.maxDrawdownUsd;
    }
    batchCount += result.batches.length;
    for (const batch of result.batches) {
      if (batch.status === 'closed') closedBatchCount += 1;
      else if (batch.status === 'hedged') hedgedBatchCount += 1;
      else if (batch.status === 'hedged_partial') hedgedPartialBatchCount += 1;
      else unhedgedBatchCount += 1;
    }
    for (const [reason, count] of Object.entries(result.rejectionReasons)) {
      rejections[reason] = (rejections[reason] ?? 0) + count;
    }
  }
  const returnPct = initialEquityUsd.gt(0) ? totalPnlUsd.div(initialEquityUsd).mul(100) : ZERO;
  return {
    symbolCount,
    batchCount,
    closedBatchCount,
    hedgedBatchCount,
    hedgedPartialBatchCount,
    unhedgedBatchCount,
    initialEquityUsd,
    finalLiquidationEquityUsd,
    realizedPnlUsd,
    unrealizedPnlUsd,
    totalPnlUsd,
    maxSymbolDrawdownUsd,
    returnPct,
    rejections,
  };
}

function numberJson(value: Decimal, digits = 12): number {
  const parsed = Number(value.toFixed(digits));
  return Object.is(parsed, -0) ? 0 : parsed;
}

export interface SerializedVenueBalance {
  usdt: number;
  base: number;
  costBasisUsd: number;
}

export interface SerializedEquityPoint {
  kind: 'initial' | 'mark';
  at: number;
  venues: Record<PortfolioVenueId, SerializedVenueBalance>;
  totalUsdt: number;
  totalBase: number;
  equityUsd: number;
  realizedPnlUsd: number;
  unrealizedPnlUsd: number;
  drawdownUsd: number;
}

export interface SerializedPostBatch {
  at: number;
  equityUsd: number;
  drawdownUsd: number;
  realizedPnlUsd: number;
  unrealizedPnlUsd: number;
  totalUsdt: number;
  totalBase: number;
  venues: Record<PortfolioVenueId, SerializedVenueBalance>;
}

export interface SerializedPortfolioBatch {
  batchId: number;
  status: PortfolioBatch['status'];
  direction: string;
  buyVenueId: PortfolioVenueId;
  sellVenueId: PortfolioVenueId;
  signalAt: number;
  executedAt: number;
  closedAt: number | null;
  buyBookId: number;
  sellBookId: number;
  hedgeBookId: number | null;
  hedgeVenueId: PortfolioVenueId | null;
  hedgeMode: PortfolioBatch['hedgeMode'];
  plannedBaseAmount: number;
  buyQuoteSpent: number;
  buyBaseAmount: number;
  buyBaseFeeAmount: number;
  buyBaseNetAmount: number;
  soldBaseAmount: number;
  sellGrossQuoteUsd: number;
  sellFeeUsd: number;
  sellNetQuoteUsd: number;
  hedgeQuoteSpent: number;
  hedgeBaseAmount: number;
  hedgeBaseFeeAmount: number;
  netPnlUsd: number;
  netBps: number;
  residualBaseAmount: number;
  baseShortfallAmount: number;
  postBatch: SerializedPostBatch | null;
}

export interface SerializedPortfolioSplit {
  start: number | null;
  end: number | null;
  observations: { total: number; gateio: number; bitget: number };
  initialEquityUsd: number;
  finalLiquidationEquityUsd: number;
  realizedPnlUsd: number;
  unrealizedPnlUsd: number;
  totalPnlUsd: number;
  returnPct: number;
  maxDrawdownUsd: number;
  batchCount: number;
  closedBatchCount: number;
  statusCounts: Record<string, number>;
  rejections: Record<string, number>;
  finalBalances: Record<PortfolioVenueId, SerializedVenueBalance>;
  finalLiquidatableBase: Record<PortfolioVenueId, number>;
  finalUnliquidatableBase: Record<PortfolioVenueId, number>;
  batches: SerializedPortfolioBatch[];
  equityCurve: SerializedEquityPoint[];
  equityCurveSampling: PortfolioEquityCurveSampling;
  buyHoldBenchmark?: {
    initialEquityUsd: number | null;
    finalEquityUsd: number | null;
    totalPnlUsd: number | null;
    strategyGainVsBuyHoldUsd: number | null;
    strategyBeatsBuyHold: boolean | null;
    complete: boolean;
    initialComplete: boolean;
    finalComplete: boolean;
    strategyFirstAt: number | null;
    strategyLastAt: number | null;
    baselineFirstAt: number | null;
    baselineLastAt: number | null;
    baselineFirstKnownAt: number | null;
    baselineLastKnownAt: number | null;
    missingBaselineTimestamps: number[];
    incompleteReasons: string[];
  };
  benchmarkCurve?: Array<{
    at: number;
    buyHoldEquityUsd: number;
    buyHoldTotalPnlUsd: number;
    strategyGainVsBuyHoldUsd: number;
  }>;
}

function serializeVenueBalance(balance: PortfolioVenueBalance): SerializedVenueBalance {
  return {
    usdt: numberJson(balance.usdt),
    base: numberJson(balance.base),
    costBasisUsd: numberJson(balance.costBasisUsd),
  };
}

function serializePoint(point: PortfolioEquityPoint): SerializedEquityPoint {
  return {
    kind: point.kind,
    at: point.at,
    venues: {
      gateio: serializeVenueBalance(point.venues.gateio),
      bitget: serializeVenueBalance(point.venues.bitget),
    },
    totalUsdt: numberJson(point.totalUsdt),
    totalBase: numberJson(point.totalBase),
    equityUsd: numberJson(point.equityUsd),
    realizedPnlUsd: numberJson(point.realizedPnlUsd),
    unrealizedPnlUsd: numberJson(point.unrealizedPnlUsd),
    drawdownUsd: numberJson(point.drawdownUsd),
  };
}

function postBatchPoint(
  result: PortfolioBacktestResult,
  batch: PortfolioBatch,
): PortfolioEquityPoint | undefined {
  const target = batch.closedAt ?? batch.executedAt;
  let found: PortfolioEquityPoint | undefined;
  for (const point of result.equityCurve) {
    if (point.at === target) found = point;
  }
  return found;
}

function serializePostBatch(point: PortfolioEquityPoint | undefined): SerializedPostBatch | null {
  if (!point) return null;
  return {
    at: point.at,
    equityUsd: numberJson(point.equityUsd),
    drawdownUsd: numberJson(point.drawdownUsd),
    realizedPnlUsd: numberJson(point.realizedPnlUsd),
    unrealizedPnlUsd: numberJson(point.unrealizedPnlUsd),
    totalUsdt: numberJson(point.totalUsdt),
    totalBase: numberJson(point.totalBase),
    venues: {
      gateio: serializeVenueBalance(point.venues.gateio),
      bitget: serializeVenueBalance(point.venues.bitget),
    },
  };
}

function serializeBatch(
  result: PortfolioBacktestResult,
  batch: PortfolioBatch,
): SerializedPortfolioBatch {
  return {
    batchId: batch.batchId,
    status: batch.status,
    direction: `${batch.buyVenueId}->${batch.sellVenueId}`,
    buyVenueId: batch.buyVenueId,
    sellVenueId: batch.sellVenueId,
    signalAt: batch.signalAt,
    executedAt: batch.executedAt,
    closedAt: batch.closedAt,
    buyBookId: batch.buyBookId,
    sellBookId: batch.sellBookId,
    hedgeBookId: batch.hedgeBookId,
    hedgeVenueId: batch.hedgeVenueId,
    hedgeMode: batch.hedgeMode,
    plannedBaseAmount: numberJson(batch.plannedBaseAmount),
    buyQuoteSpent: numberJson(batch.buyQuoteSpent),
    buyBaseAmount: numberJson(batch.buyBaseAmount),
    buyBaseFeeAmount: numberJson(batch.buyBaseFeeAmount),
    buyBaseNetAmount: numberJson(batch.buyBaseNetAmount),
    soldBaseAmount: numberJson(batch.soldBaseAmount),
    sellGrossQuoteUsd: numberJson(batch.sellGrossQuoteUsd),
    sellFeeUsd: numberJson(batch.sellFeeUsd),
    sellNetQuoteUsd: numberJson(batch.sellNetQuoteUsd),
    hedgeQuoteSpent: numberJson(batch.hedgeQuoteSpent),
    hedgeBaseAmount: numberJson(batch.hedgeBaseAmount),
    hedgeBaseFeeAmount: numberJson(batch.hedgeBaseFeeAmount),
    netPnlUsd: numberJson(batch.netPnlUsd),
    netBps: numberJson(batch.netBps),
    residualBaseAmount: numberJson(batch.residualBaseAmount),
    baseShortfallAmount: numberJson(batch.baseShortfallAmount),
    postBatch: serializePostBatch(postBatchPoint(result, batch)),
  };
}

export function serializePortfolioSplit(input: {
  result: PortfolioBacktestResult;
  initialBalances: Record<PortfolioVenueId, PortfolioVenueBalance>;
  start: number | null;
  end: number | null;
  observations: { total: number; gateio: number; bitget: number };
  fees: Readonly<Record<PortfolioVenueId, Decimal>>;
  books?: Readonly<Record<PortfolioVenueId, readonly TickBook[]>>;
  exitBooks?: Readonly<Partial<Record<PortfolioVenueId, TickBook>>>;
}): SerializedPortfolioSplit {
  const statusCounts: Record<string, number> = {};
  for (const batch of input.result.batches) {
    statusCounts[batch.status] = (statusCounts[batch.status] ?? 0) + 1;
  }
  const firstPoint = input.result.equityCurve[0];
  const at = input.start ?? firstPoint?.at ?? 0;

  const serializedCurveByTimestamp = new Map<number, SerializedEquityPoint>();
  for (const point of input.result.equityCurve) {
    const normalized =
      point.kind === 'initial' && input.start !== null ? { ...point, at: input.start } : point;
    const serialized = serializePoint(normalized);
    const existing = serializedCurveByTimestamp.get(serialized.at);
    if (existing === undefined || serialized.kind === 'initial') {
      serializedCurveByTimestamp.set(serialized.at, serialized);
    }
  }
  const equityCurve = [...serializedCurveByTimestamp.values()].sort(
    (left, right) => left.at - right.at,
  );
  if (equityCurve.length !== input.result.equityCurveSampling.sampledPoints) {
    throw new Error(
      `serialized equity curve length ${equityCurve.length} does not match sampledPoints ${input.result.equityCurveSampling.sampledPoints}`,
    );
  }

  const strategyByTimestamp = new Map<
    number,
    { timestamp: number; equityUsd: Decimal; totalPnlUsd: Decimal }
  >();
  strategyByTimestamp.set(at, {
    timestamp: at,
    equityUsd: input.result.initialEquityUsd,
    totalPnlUsd: ZERO,
  });
  for (const point of input.result.equityCurve) {
    if (point.at === at) continue;
    strategyByTimestamp.set(point.at, {
      timestamp: point.at,
      equityUsd: point.equityUsd,
      totalPnlUsd: point.equityUsd.minus(input.result.initialEquityUsd),
    });
  }
  const strategyPoints = [...strategyByTimestamp.values()].sort(
    (left, right) => left.timestamp - right.timestamp,
  );

  const benchmark = input.books
    ? comparePortfolioToBuyHold(
        strategyPoints,
        buildBuyAndHoldBenchmark({
          initialInventories: input.initialBalances,
          books: input.books,
          feeBps: input.fees,
          initialAt: at,
          timeline: strategyPoints.map((point) => point.timestamp),
          ...(input.exitBooks !== undefined ? { exitBooks: input.exitBooks } : {}),
        }),
      )
    : undefined;
  const benchmarkCurve = benchmark?.points.map((point: PortfolioBenchmarkComparisonPoint) => ({
    at: point.timestamp,
    buyHoldEquityUsd: numberJson(point.baselineEquityUsd),
    buyHoldTotalPnlUsd: numberJson(point.baselineTotalPnlUsd),
    strategyGainVsBuyHoldUsd: numberJson(point.strategyGainVsBuyHoldUsd),
  }));

  const benchmarkSummary = benchmark
    ? (() => {
        const complete =
          benchmark.complete &&
          benchmark.initialComplete &&
          benchmark.finalComplete &&
          benchmark.strategyFirstAt !== null &&
          benchmark.strategyLastAt !== null &&
          benchmark.baselineFirstKnownAt === benchmark.strategyFirstAt &&
          benchmark.baselineLastKnownAt === benchmark.strategyLastAt;
        const firstComparison = benchmark.points.find(
          (point) => point.timestamp === benchmark.strategyFirstAt,
        );
        const lastComparison = benchmark.points.find(
          (point) => point.timestamp === benchmark.strategyLastAt,
        );
        if (!complete || firstComparison === undefined || lastComparison === undefined) {
          return {
            initialEquityUsd: null,
            finalEquityUsd: null,
            totalPnlUsd: null,
            strategyGainVsBuyHoldUsd: null,
            strategyBeatsBuyHold: null,
            complete: false,
            initialComplete: benchmark.initialComplete,
            finalComplete: benchmark.finalComplete,
            strategyFirstAt: benchmark.strategyFirstAt,
            strategyLastAt: benchmark.strategyLastAt,
            baselineFirstAt: benchmark.baselineFirstAt,
            baselineLastAt: benchmark.baselineLastAt,
            baselineFirstKnownAt: benchmark.baselineFirstKnownAt,
            baselineLastKnownAt: benchmark.baselineLastKnownAt,
            missingBaselineTimestamps: benchmark.missingBaselineTimestamps,
            incompleteReasons:
              benchmark.incompleteReasons.length > 0
                ? benchmark.incompleteReasons
                : ['benchmark_incomplete'],
          };
        }
        return {
          initialEquityUsd: numberJson(firstComparison.baselineEquityUsd),
          finalEquityUsd: numberJson(lastComparison.baselineEquityUsd),
          totalPnlUsd: numberJson(lastComparison.baselineTotalPnlUsd),
          strategyGainVsBuyHoldUsd: numberJson(lastComparison.strategyGainVsBuyHoldUsd),
          strategyBeatsBuyHold: lastComparison.strategyGainVsBuyHoldUsd.gt(0),
          complete: true,
          initialComplete: true,
          finalComplete: true,
          strategyFirstAt: benchmark.strategyFirstAt,
          strategyLastAt: benchmark.strategyLastAt,
          baselineFirstAt: benchmark.baselineFirstAt,
          baselineLastAt: benchmark.baselineLastAt,
          baselineFirstKnownAt: benchmark.baselineFirstKnownAt,
          baselineLastKnownAt: benchmark.baselineLastKnownAt,
          missingBaselineTimestamps: [],
          incompleteReasons: [],
        };
      })()
    : undefined;

  return {
    start: input.start,
    end: input.end,
    observations: input.observations,
    initialEquityUsd: numberJson(input.result.initialEquityUsd),
    finalLiquidationEquityUsd: numberJson(input.result.finalLiquidationValueUsd),
    realizedPnlUsd: numberJson(input.result.realizedPnlUsd),
    unrealizedPnlUsd: numberJson(input.result.unrealizedPnlUsd),
    totalPnlUsd: numberJson(input.result.totalPnlUsd),
    returnPct: input.result.initialEquityUsd.gt(0)
      ? numberJson(input.result.totalPnlUsd.div(input.result.initialEquityUsd).mul(100))
      : 0,
    maxDrawdownUsd: numberJson(input.result.maxDrawdownUsd),
    batchCount: input.result.batches.length,
    closedBatchCount: input.result.batches.filter((batch) => batch.status === 'closed').length,
    statusCounts,
    rejections: input.result.rejectionReasons,
    finalBalances: {
      gateio: serializeVenueBalance(input.result.finalVenues.gateio),
      bitget: serializeVenueBalance(input.result.finalVenues.bitget),
    },
    finalLiquidatableBase: {
      gateio: numberJson(input.result.finalLiquidatableBase.gateio),
      bitget: numberJson(input.result.finalLiquidatableBase.bitget),
    },
    finalUnliquidatableBase: {
      gateio: numberJson(input.result.finalUnliquidatableBase.gateio),
      bitget: numberJson(input.result.finalUnliquidatableBase.bitget),
    },
    batches: input.result.batches.map((batch) => serializeBatch(input.result!, batch)),
    equityCurve,
    equityCurveSampling: input.result.equityCurveSampling,
    ...(benchmarkSummary ? { buyHoldBenchmark: benchmarkSummary } : {}),
    ...(benchmarkCurve ? { benchmarkCurve } : {}),
  };
}

export interface SerializedSymbolSplitUnavailable {
  status: 'INSUFFICIENT_DATA';
  reason: SymbolSplitOutcome['reason'];
  missingVenues: PortfolioVenueId[];
  observations: { total: number; gateio: number; bitget: number };
}

export type SerializedSymbolSplit = SerializedPortfolioSplit | SerializedSymbolSplitUnavailable;

export interface SerializedSymbolReport {
  symbol: string;
  initialization: Record<string, unknown>;
  train: SerializedSymbolSplit;
  test: SerializedSymbolSplit;
}

export interface PortfolioReportPayload {
  generatedAt: string;
  db: string;
  status: PortfolioReportStatus;
  statusReasons: string[];
  statusCriteria: typeof PORTFOLIO_STATUS_CRITERIA;
  strictReady: false;
  strictBlockers: string[];
  assessment: string;
  tradable: false;
  executionReady: false;
  metadata: Record<string, unknown>;
  initialization: Record<string, unknown>;
  stress: Record<string, unknown>;
  data: Record<string, unknown>;
  split: Record<string, unknown>;
  totals: Record<string, unknown>;
  symbols: SerializedSymbolReport[];
  disclaimer: string;
}

function serializeInitialization(initialization: SymbolInitialization): Record<string, unknown> {
  return {
    symbol: initialization.symbol,
    mode: initialization.mode,
    researchOnly: initialization.researchOnly,
    notRealAccount: initialization.notRealAccount,
    venues: Object.fromEntries(
      PORTFOLIO_VENUES.map((venueId) => {
        const valuation = initialization.venues[venueId];
        return [
          venueId,
          {
            baseAmount: numberJson(valuation.baseAmount),
            costBasisUsd: numberJson(valuation.costBasisUsd),
            baseValueUsd: numberJson(valuation.baseValueUsd),
            priceUsd: numberJson(valuation.priceUsd),
            priceSource: valuation.priceSource,
            inventorySource: valuation.inventorySource,
          },
        ];
      }),
    ),
    directionReadiness: initialization.directionReadiness,
    tradableInventory: initialization.tradableInventory,
    totalUsdt: numberJson(initialization.totalUsdt),
    totalBaseValueUsd: numberJson(initialization.totalBaseValueUsd),
    totalCostBasisUsd: numberJson(initialization.totalCostBasisUsd),
  };
}

function serializeTotals(totals: PortfolioSplitTotals): Record<string, unknown> {
  return {
    symbolCount: totals.symbolCount,
    batchCount: totals.batchCount,
    closedBatchCount: totals.closedBatchCount,
    hedgedBatchCount: totals.hedgedBatchCount,
    hedgedPartialBatchCount: totals.hedgedPartialBatchCount,
    unhedgedBatchCount: totals.unhedgedBatchCount,
    initialEquityUsd: numberJson(totals.initialEquityUsd),
    finalLiquidationEquityUsd: numberJson(totals.finalLiquidationEquityUsd),
    realizedPnlUsd: numberJson(totals.realizedPnlUsd),
    unrealizedPnlUsd: numberJson(totals.unrealizedPnlUsd),
    totalPnlUsd: numberJson(totals.totalPnlUsd),
    maxSymbolDrawdownUsd: numberJson(totals.maxSymbolDrawdownUsd),
    returnPct: numberJson(totals.returnPct),
    rejections: totals.rejections,
  };
}

function groupedRange(group: Readonly<Record<PortfolioVenueId, readonly TickBook[]>>): {
  start: number | null;
  end: number | null;
} {
  let start: number | null = null;
  let end: number | null = null;
  for (const book of [...group.gateio, ...group.bitget]) {
    if (start === null || book.fetchedAt < start) start = book.fetchedAt;
    if (end === null || book.fetchedAt > end) end = book.fetchedAt;
  }
  return { start, end };
}

function serializeMetadataInfo(input: {
  options: PortfolioCliOptions;
  metadata: MarketMetadataBundle | undefined;
  validation: MarketMetadataValidation;
}): Record<string, unknown> {
  return {
    provided: input.metadata !== undefined,
    source: input.metadata?.source ?? null,
    capturedAt: input.metadata?.capturedAt ?? null,
    path: input.options.marketMetadataPath ?? null,
    proxyUrl: redactProxy(input.metadata?.proxyUrl ?? null),
    complete: input.validation.complete,
    assetIdentityVerified: input.validation.assetIdentityVerified,
    executionCapabilityVerified: input.validation.executionCapabilityVerified,
    matchedMarkets: input.validation.matchedMarkets.map((market) => ({
      venueId: market.venueId,
      unifiedSymbol: market.unifiedSymbol,
      exchangeSymbol: market.exchangeSymbol,
      priceStep: market.priceStep.toFixed(),
      amountStep: market.amountStep.toFixed(),
      minAmount: market.minAmount.toFixed(),
      minNotional: market.minNotional.toFixed(),
    })),
    missing: input.validation.missing,
  };
}

export interface BuildPortfolioReportInput {
  options: PortfolioCliOptions;
  loaded: PortfolioTickLoadResult;
  metadata: MarketMetadataBundle | undefined;
  metadataValidation: MarketMetadataValidation;
  coreMarketsWired: boolean;
}

export function buildPortfolioReport(input: BuildPortfolioReportInput): PortfolioReportPayload {
  const split = splitPortfolioBooksByTime(input.loaded.books, input.options.trainFraction);
  const allBySymbol = groupBooks(input.loaded.books, split.symbols);
  const symbolReports: SerializedSymbolReport[] = [];
  const initializations: SymbolInitialization[] = [];
  const trainOutcomes: SymbolSplitOutcome[] = [];
  const testOutcomes: SymbolSplitOutcome[] = [];

  for (const symbol of split.symbols) {
    const symbolBooks = allBySymbol[symbol]!;
    const markets = marketConstraintsForSymbol(input.metadataValidation, symbol);
    const built = buildSymbolInitialization({
      symbol,
      books: symbolBooks,
      options: input.options,
    });
    initializations.push(built.initialization);
    const train = runSymbolSplit({
      symbol,
      books: split.train[symbol]!,
      initialBalances: built.balances,
      markets,
      options: input.options,
    });
    const test = runSymbolSplit({
      symbol,
      books: split.test[symbol]!,
      initialBalances: built.balances,
      markets,
      options: input.options,
    });
    trainOutcomes.push(train);
    testOutcomes.push(test);
    const trainRange = groupedRange(split.train[symbol]!);
    const testRange = groupedRange(split.test[symbol]!);
    const serializeSplit = (
      outcome: SymbolSplitOutcome,
      range: { start: number | null; end: number | null },
    ): SerializedSymbolSplit => {
      if (!outcome.result) {
        return {
          status: 'INSUFFICIENT_DATA',
          reason: outcome.reason,
          missingVenues: outcome.missingVenues,
          observations: outcome.observations,
        };
      }
      return serializePortfolioSplit({
        result: outcome.result,
        initialBalances: outcome.initialBalances,
        start: range.start,
        end: range.end,
        observations: outcome.observations,
        fees: input.options.fees,
        books: outcome.books,
      });
    };
    symbolReports.push({
      symbol,
      initialization: serializeInitialization(built.initialization),
      train: serializeSplit(train, trainRange),
      test: serializeSplit(test, testRange),
    });
  }

  const trainTotals = aggregateSplitTotals(trainOutcomes);
  const testTotals = aggregateSplitTotals(testOutcomes);
  const statusDecision = determinePortfolioStatus({
    trainTotalPnl: trainTotals.totalPnlUsd,
    testTotalPnl: testTotals.totalPnlUsd,
    testObservationCount: split.testObservationCount,
    testEligibleSymbolCount: testOutcomes.filter((outcome) => outcome.result !== null).length,
    testBatchCount: testTotals.batchCount,
    testClosedBatchCount: testTotals.closedBatchCount,
    metadataComplete: input.metadataValidation.complete,
    coreMarketsWired: input.coreMarketsWired,
  });
  const strictBlockers: string[] = [];
  if (!input.metadataValidation.complete) {
    strictBlockers.push('market_metadata_missing_or_incomplete');
  }
  strictBlockers.push('asset_identity_unverified');
  strictBlockers.push('execution_capability_unverified');
  if (!input.coreMarketsWired) strictBlockers.push('core_markets_constraints_not_wired');
  strictBlockers.push(
    'fok_full_fill_assumed_per_leg',
    'single_leg_failure_not_exhaustively_simulated',
    'maker_queue_and_adverse_selection_not_modeled',
    'research_initialized_inventory_not_real_account',
    'per_symbol_capital_isolation_not_live_allocation',
    'tick_capture_clock_quality_unverified',
  );

  return {
    generatedAt: new Date().toISOString(),
    db: input.options.dbPath,
    status: statusDecision.status,
    statusReasons: statusDecision.reasons,
    statusCriteria: PORTFOLIO_STATUS_CRITERIA,
    strictReady: false,
    strictBlockers,
    assessment:
      statusDecision.status === 'CANDIDATE_POSITIVE'
        ? 'research_candidate_only_not_execution_ready'
        : 'diagnostic_only',
    tradable: false,
    executionReady: false,
    metadata: serializeMetadataInfo({
      options: input.options,
      metadata: input.metadata,
      validation: input.metadataValidation,
    }),
    initialization: {
      mode:
        input.options.initialBaseValueUsd !== undefined
          ? 'derived_research_inventory'
          : 'explicit_inventory',
      researchOnly: true,
      notRealAccount: true,
      stateIsolation: 'per_symbol',
      policy:
        '--initial-base is authoritative actual inventory. --base-value-usd only values existing inventory. --initial-base-value-usd creates clearly labeled research inventory at the first book mid and is never treated as a real account.',
      symbols: initializations.map(serializeInitialization),
    },
    stress: {
      singleLegFailure: input.options.singleLegFailure ?? null,
      scope: 'per_symbol_per_split_batch_number',
    },
    data: {
      observationCount: input.loaded.books.length,
      symbols: split.symbols,
      missingSymbols: input.loaded.missingSymbols,
      rowsRead: input.loaded.rowsRead,
      errorRows: input.loaded.errorRows,
      invalidRows: input.loaded.invalidRows,
      venueBookCounts: input.loaded.venueBookCounts,
      firstAt: input.loaded.firstAt,
      lastAt: input.loaded.lastAt,
    },
    split: {
      mode: 'global_chronological_time',
      trainFraction: input.options.trainFraction,
      cutoffAt: split.cutoffAt,
      trainStart: split.trainStart,
      trainEnd: split.trainEnd,
      testStart: split.testStart,
      testEnd: split.testEnd,
      trainObservationCount: split.trainObservationCount,
      testObservationCount: split.testObservationCount,
      stateResetBetweenSplits: true,
    },
    totals: {
      ledgerScope: 'sum_of_per_symbol_isolated_research_ledgers',
      note: 'Per-symbol portfolios use the same initial balances independently; totals are not one live account.',
      train: serializeTotals(trainTotals),
      test: serializeTotals(testTotals),
    },
    symbols: symbolReports,
    disclaimer:
      'This report is a portfolio-aware research backtest. It is not a live-account statement, does not verify asset identity or real order capability, and never lowers fees or invents inventory from valuation flags.',
  };
}

function csvCell(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return '';
  const text = String(value);
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

const EQUITY_CSV_HEADER =
  'split,symbol,kind,at,equity_usd,drawdown_usd,realized_pnl_usd,unrealized_pnl_usd,total_usdt,total_base,gateio_usdt,gateio_base,gateio_cost_usd,bitget_usdt,bitget_base,bitget_cost_usd';

export function buildPortfolioEquityCsv(symbols: readonly SerializedSymbolReport[]): string {
  const rows: string[] = [EQUITY_CSV_HEADER];
  for (const symbol of symbols) {
    for (const splitName of ['train', 'test'] as const) {
      const split = symbol[splitName];
      if (!('equityCurve' in split)) continue;
      for (const point of split.equityCurve) {
        rows.push(
          [
            splitName,
            symbol.symbol,
            point.kind,
            point.at,
            point.equityUsd,
            point.drawdownUsd,
            point.realizedPnlUsd,
            point.unrealizedPnlUsd,
            point.totalUsdt,
            point.totalBase,
            point.venues.gateio.usdt,
            point.venues.gateio.base,
            point.venues.gateio.costBasisUsd,
            point.venues.bitget.usdt,
            point.venues.bitget.base,
            point.venues.bitget.costBasisUsd,
          ]
            .map(csvCell)
            .join(','),
        );
      }
    }
  }
  return `${rows.join('\n')}\n`;
}

const BATCH_CSV_HEADER =
  'split,symbol,batch_id,status,direction,signal_at,executed_at,closed_at,planned_base,buy_quote_spent,buy_base_net,sold_base,sell_net_quote,hedge_quote_spent,net_pnl_usd,net_bps,post_equity_usd,post_drawdown_usd,post_total_usdt,post_total_base,gateio_usdt,gateio_base,bitget_usdt,bitget_base';

export function buildPortfolioBatchCsv(symbols: readonly SerializedSymbolReport[]): string {
  const rows: string[] = [BATCH_CSV_HEADER];
  for (const symbol of symbols) {
    for (const splitName of ['train', 'test'] as const) {
      const split = symbol[splitName];
      if (!('batches' in split)) continue;
      for (const batch of split.batches) {
        rows.push(
          [
            splitName,
            symbol.symbol,
            batch.batchId,
            batch.status,
            batch.direction,
            batch.signalAt,
            batch.executedAt,
            batch.closedAt,
            batch.plannedBaseAmount,
            batch.buyQuoteSpent,
            batch.buyBaseNetAmount,
            batch.soldBaseAmount,
            batch.sellNetQuoteUsd,
            batch.hedgeQuoteSpent,
            batch.netPnlUsd,
            batch.netBps,
            batch.postBatch?.equityUsd,
            batch.postBatch?.drawdownUsd,
            batch.postBatch?.totalUsdt,
            batch.postBatch?.totalBase,
            batch.postBatch?.venues.gateio.usdt,
            batch.postBatch?.venues.gateio.base,
            batch.postBatch?.venues.bitget.usdt,
            batch.postBatch?.venues.bitget.base,
          ]
            .map(csvCell)
            .join(','),
        );
      }
    }
  }
  return `${rows.join('\n')}\n`;
}

function resolveCsvPath(raw: string | undefined, outputDir: string, fileName: string): string {
  const trimmed = raw?.trim();
  if (!trimmed) return join(outputDir, fileName);
  const target = resolve(trimmed);
  return /\.csv$/i.test(trimmed) ? target : join(target, fileName);
}

function ensureParent(path: string): void {
  mkdirSync(dirname(path), { recursive: true });
}

const HELP_TEXT = [
  'Usage: tsx scripts/backtest-portfolio-db.ts [options]',
  '',
  'Required for strict evaluation:',
  '  --market-metadata <path>       JSON generated from public read-only loadMarkets',
  '  or --live-public-metadata --proxy <url>',
  '',
  'Core options:',
  '  --db <path>                    Tick DB (default data/ticks/backtest-ticks.sqlite)',
  '  --pairs <symbols|all>          Comma-separated unified symbols (default all)',
  '  --fees gateio=2.97,bitget=2    Taker fees in bps (never lowered by the tool)',
  '  --max-gap-ms 250               Maximum cross-venue book gap',
  '  --execution-latency-ms 250     Signal-to-execution latency',
  '  --min-net-bps 5                Minimum net edge after fees',
  '  --train-fraction 0.7           Chronological train fraction',
  '  --notional-cap-usd 20          Per-batch notional cap',
  '  --max-equity-points 1000       Maximum sampled equity points (batch points always kept)',
  '  --fail-sell-batch <N>          Stress: fail sell leg on batch N (per symbol/split)',
  '  --fail-buy-batch <N>           Stress: fail buy leg on batch N (per symbol/split)',
  '',
  'Initial state (research only):',
  '  --initial-usdt gateio=5,bitget=5',
  '  --initial-base gateio=0,bitget=0',
  '  --initial-cost-usd gateio=0,bitget=0',
  '  --base-value-usd gateio=100,bitget=100',
  '  --initial-base-value-usd 100 [--initial-base-price-usd <price>]',
  '',
  'Output:',
  '  --out <dir>                    Output directory (default data/backtests)',
  '  --equity-csv <path>            Equity curve CSV path or directory',
  '  --batch-csv <path>             Per-batch cash/inventory CSV path or directory',
].join('\n');

export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
  if (argv.includes('--help')) {
    console.log(HELP_TEXT);
    return;
  }
  const options = parsePortfolioCliArgs(argv);
  const loaded = loadPortfolioTickBooks(options.dbPath, { symbols: options.pairs });
  if (loaded.books.length === 0) {
    throw new Error('no captured Gate/Bitget tick books matched the requested filters');
  }
  let metadata: MarketMetadataBundle | undefined;
  if (options.livePublicMetadata) {
    metadata = await loadLivePublicMetadata(options.proxyUrl!);
  } else if (options.marketMetadataPath !== undefined) {
    metadata = loadMarketMetadataFile(options.marketMetadataPath);
  }
  if (options.marketMetadataOut !== undefined && metadata !== undefined) {
    ensureParent(options.marketMetadataOut);
    writeFileSync(
      options.marketMetadataOut,
      `${JSON.stringify(serializeMarketMetadataBundle(metadata), null, 2)}\n`,
      'utf8',
    );
  }
  const symbols = [
    ...new Set(loaded.books.map((book) => book.unifiedSymbol.trim().toUpperCase())),
  ].sort();
  const metadataValidation = validateMarketMetadataForSymbols(metadata, symbols);
  const report = buildPortfolioReport({
    options,
    loaded,
    metadata,
    metadataValidation,
    coreMarketsWired: true,
  });

  mkdirSync(options.outDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const jsonPath = join(options.outDir, `portfolio-backtest-${stamp}.json`);
  const equityCsvPath = resolveCsvPath(
    options.equityCsvPath,
    options.outDir,
    `portfolio-equity-${stamp}.csv`,
  );
  const batchCsvPath = resolveCsvPath(
    options.batchCsvPath,
    options.outDir,
    `portfolio-batches-${stamp}.csv`,
  );
  ensureParent(jsonPath);
  ensureParent(equityCsvPath);
  ensureParent(batchCsvPath);
  writeFileSync(jsonPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  writeFileSync(equityCsvPath, buildPortfolioEquityCsv(report.symbols), 'utf8');
  writeFileSync(batchCsvPath, buildPortfolioBatchCsv(report.symbols), 'utf8');
  const totals = report.totals as {
    train: Record<string, unknown>;
    test: Record<string, unknown>;
  };
  console.log(
    JSON.stringify({
      json: jsonPath,
      equityCsv: equityCsvPath,
      batchCsv: batchCsvPath,
      status: report.status,
      statusReasons: report.statusReasons,
      metadataComplete: metadataValidation.complete,
      strictBlockers: report.strictBlockers,
      cutoffAt: report.split.cutoffAt,
      symbols: report.data.symbols,
      train: totals.train,
      test: totals.test,
    }),
  );
}

const invokedPath = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : '';
if (import.meta.url === invokedPath) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
