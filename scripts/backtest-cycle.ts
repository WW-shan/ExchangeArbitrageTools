/**
 * Rank coins by completed two-venue inventory cycles, not by raw spread hits.
 *
 * A cycle requires:
 *   buy cheap / sell rich -> later sell the acquired base / buy it back at the
 *   other venue -> inventory restored.
 *
 * Entries above 200 bps are intentionally not filtered out. The caller supplies
 * the threshold sweep and the recovery/holding policy. The simulation uses the
 * next candle open after a signal, never the signal close, and charges both
 * taker fees plus the configured slippage and safety buffer.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import {
  Decimal,
  assessTransferability,
  matchAssetAcrossVenues,
  type CurrencyMetadata,
  type MarketMetadata,
  type OhlcvCandle,
} from '@arb/core';
import {
  applyFeeOverride,
  createCexAdapter,
  createPublicRuntime,
  mergeAccountFeeFile,
  type CexAdapter,
} from '@arb/venues-cex';
import { loadConfig } from '../apps/scanner/src/config.js';
import { loadExecutorConfig } from '../apps/executor/src/config.js';
import {
  analyzeCyclePair,
  rankCyclePairs,
  rankCyclePairsByProfit,
  type CyclePairResult,
} from '../apps/scanner/src/cycle-backtest.js';
import {
  analyzeInventoryCycle,
  isInventoryCycleRecommendable,
  type InventoryCycleResult,
  type InventoryMarketRules,
  type InventoryTransferPlan,
  type InventoryTransferRoute,
} from '../apps/scanner/src/inventory-cycle-backtest.js';
import {
  collectHistoricalCandles,
  historicalMaxLookbackDays,
  historicalTimeframeMs,
} from '../apps/scanner/src/historical-data.js';

const EXCLUDED_BASES = new Set([
  'USDT',
  'USDC',
  'DAI',
  'FDUSD',
  'TUSD',
  'USDP',
  'BUSD',
  'EUR',
  'GBP',
]);

function arg(name: string, fallback: string): string {
  const index = process.argv.indexOf(name);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1]! : fallback;
}

function listArg(name: string, fallback: string): string[] {
  return arg(name, fallback)
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
}

function baseListArg(name: string, fallback: string): string[] {
  return listArg(name, fallback).map((value) => value.toUpperCase());
}

function decimalArg(name: string, fallback: string): Decimal {
  const value = new Decimal(arg(name, fallback));
  if (!value.isFinite()) throw new Error(`${name} must be a finite decimal`);
  return value;
}

function jsonSafe(value: unknown): unknown {
  if (Decimal.isDecimal(value)) return value.toFixed();
  if (Array.isArray(value)) return value.map((entry) => jsonSafe(entry));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, jsonSafe(entry)]));
  }
  return value;
}

function fmt(value: Decimal | undefined, digits = 2): string {
  return value ? value.toFixed(digits) : '-';
}

async function withRetry<T>(operation: () => Promise<T>, label: string, attempts = 3): Promise<T> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      if (attempt < attempts) {
        await new Promise((resolveSleep) => setTimeout(resolveSleep, 750 * attempt));
      }
    }
  }
  throw new Error(`${label} failed after ${attempts} attempts: ${String(lastError)}`);
}

async function fetchHistoricalCandles(
  adapter: CexAdapter,
  exchangeSymbol: string,
  timeframe: string,
  since: number,
  until: number,
): Promise<OhlcvCandle[]> {
  if (!adapter.fetchOHLCV) throw new Error(`${adapter.venueId} does not expose OHLCV`);
  const timeframeMs = historicalTimeframeMs(timeframe);
  const limit = adapter.venueId === 'hotcoin' ? 500 : 1000;
  return collectHistoricalCandles(
    {
      fetchPage: (cursor, pageLimit) =>
        withRetry(
          () => adapter.fetchOHLCV!(exchangeSymbol, timeframe, cursor, pageLimit),
          `${adapter.venueId} ${exchangeSymbol} ${timeframe}`,
        ),
    },
    timeframeMs,
    since,
    until,
    limit,
  );
}

async function mapWithConcurrency<T, R>(
  values: readonly T[],
  concurrency: number,
  worker: (value: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(values.length);
  let nextIndex = 0;
  async function run(): Promise<void> {
    while (true) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= values.length) return;
      results[index] = await worker(values[index]!, index);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, values.length) }, () => run()));
  return results;
}

interface VenueData {
  adapter: CexAdapter;
  markets: MarketMetadata[];
  currencies: CurrencyMetadata[];
  tickers: Map<string, Decimal>;
}

interface ThresholdResult {
  thresholdBps: Decimal;
  result: CyclePairResult;
}

interface InventoryReport {
  mode: 'reverse' | 'transfer';
  thresholdBps: Decimal;
  buyVenue: string;
  sellVenue: string;
  transferPlan?: InventoryTransferPlan;
  result: InventoryCycleResult;
}

interface PairReport {
  base: string;
  quote: string;
  venues: [string, string];
  identity: {
    kind: string;
    shared?: { chain: string; address: string };
    reasons: string[];
  };
  transferability: {
    verdict: string;
    routes: Array<{
      from: string;
      to: string;
      chain: string;
      withdrawFee?: string;
      minWithdrawAmount?: string;
    }>;
    reasons: string[];
  };
  quoteTransferability: {
    verdict: string;
    routes: Array<{
      from: string;
      to: string;
      chain: string;
      withdrawFee?: string;
      minWithdrawAmount?: string;
    }>;
    reasons: string[];
  };
  candleCounts: Record<string, number>;
  coverage: Record<string, string>;
  feesBps: Record<string, string>;
  thresholds: ThresholdResult[];
  inventory: InventoryReport[];
}

function marketForBase(data: VenueData, base: string, quote: string): MarketMetadata | undefined {
  return data.markets
    .filter(
      (market) =>
        market.active &&
        market.base.trim().toUpperCase() === base &&
        market.quote.trim().toUpperCase() === quote,
    )
    .sort((left, right) => {
      const leftVolume = data.tickers.get(left.exchangeSymbol) ?? new Decimal(0);
      const rightVolume = data.tickers.get(right.exchangeSymbol) ?? new Decimal(0);
      return rightVolume.comparedTo(leftVolume);
    })[0];
}

function floorToStep(value: Decimal, step: Decimal): Decimal {
  if (!step.isFinite() || step.lte(0)) return value;
  return value.div(step).floor().mul(step);
}

function inventoryRules(market: MarketMetadata): InventoryMarketRules | undefined {
  if (!market.feeTakerBps) return undefined;
  const amountStep = market.amountStep ?? new Decimal('0.00000001');
  if (!amountStep.gt(0)) return undefined;
  return {
    feeBps: market.feeTakerBps,
    buyFeeCharge: 'base',
    sellFeeCharge: 'quote',
    amountStep,
    ...(market.minAmount ? { minAmount: market.minAmount } : {}),
    ...(market.minNotional ? { minNotional: market.minNotional } : {}),
  };
}

function seedInventory(input: {
  buyVenue: string;
  sellVenue: string;
  buyCandles: readonly OhlcvCandle[];
  sellCandles: readonly OhlcvCandle[];
  buyRules: InventoryMarketRules;
  sellRules: InventoryMarketRules;
  notional: Decimal;
  sizingMode: 'notional' | 'balances';
  buyQuoteBalanceUsd: Decimal;
  sellBaseBalance: Decimal;
}):
  | {
      balances: Record<string, { base: Decimal; quote: Decimal }>;
      seedPrice: Decimal;
      seedBase: Decimal;
    }
  | undefined {
  const sellTimes = new Set(input.sellCandles.map((candle) => candle.timestamp));
  const first = input.buyCandles.find((candle) => sellTimes.has(candle.timestamp));
  if (!first) return undefined;
  const seedPrice = first.open;
  if (!seedPrice.gt(0)) return undefined;
  const step = Decimal.max(input.buyRules.amountStep, input.sellRules.amountStep);
  const seedBase =
    input.sizingMode === 'balances'
      ? floorToStep(input.sellBaseBalance, step)
      : floorToStep(input.notional.div(seedPrice), step);
  if (!seedBase.gt(0)) return undefined;
  if (input.sellRules.minAmount && seedBase.lt(input.sellRules.minAmount)) return undefined;
  if (input.sellRules.minNotional && seedBase.mul(seedPrice).lt(input.sellRules.minNotional)) {
    return undefined;
  }
  return {
    balances: {
      [input.buyVenue]: {
        base: new Decimal(0),
        quote:
          input.sizingMode === 'balances'
            ? input.buyQuoteBalanceUsd
            : input.notional.mul(new Decimal('1.02')),
      },
      [input.sellVenue]: { base: seedBase, quote: new Decimal(0) },
    },
    seedPrice,
    seedBase,
  };
}

function makeTransferRoute(input: {
  asset: 'base' | 'quote';
  routes: ReadonlyArray<{
    from: string;
    to: string;
    chain: string;
    withdrawFee?: string;
    minWithdrawAmount?: string;
  }>;
  fromVenue: string;
  toVenue: string;
  amount: Decimal;
  assetPrice: Decimal;
}): InventoryTransferRoute | undefined {
  const candidates = input.routes
    .filter(
      (route) =>
        route.from === input.fromVenue &&
        route.to === input.toVenue &&
        route.withdrawFee !== undefined &&
        (route.minWithdrawAmount === undefined ||
          input.amount.gte(new Decimal(route.minWithdrawAmount))),
    )
    .map((route) => ({
      route,
      feeUsd: new Decimal(route.withdrawFee!).mul(input.assetPrice),
    }))
    .sort((left, right) => left.feeUsd.comparedTo(right.feeUsd));
  const selected = candidates[0]?.route;
  if (!selected || selected.withdrawFee === undefined) return undefined;
  return {
    asset: input.asset,
    fromVenue: input.fromVenue,
    toVenue: input.toVenue,
    withdrawFee: new Decimal(selected.withdrawFee),
    ...(selected.minWithdrawAmount
      ? { minWithdrawAmount: new Decimal(selected.minWithdrawAmount) }
      : {}),
  };
}

function makeTransferPlan(input: {
  baseRoutes: ReadonlyArray<{
    from: string;
    to: string;
    chain: string;
    withdrawFee?: string;
    minWithdrawAmount?: string;
  }>;
  quoteRoutes: ReadonlyArray<{
    from: string;
    to: string;
    chain: string;
    withdrawFee?: string;
    minWithdrawAmount?: string;
  }>;
  buyVenue: string;
  sellVenue: string;
  baseAmount: Decimal;
  quoteAmount: Decimal;
  basePrice: Decimal;
  latencyMs: number;
}): InventoryTransferPlan | undefined {
  const base = makeTransferRoute({
    asset: 'base',
    routes: input.baseRoutes,
    fromVenue: input.buyVenue,
    toVenue: input.sellVenue,
    amount: input.baseAmount,
    assetPrice: input.basePrice,
  });
  const quote = makeTransferRoute({
    asset: 'quote',
    routes: input.quoteRoutes,
    fromVenue: input.sellVenue,
    toVenue: input.buyVenue,
    amount: input.quoteAmount,
    assetPrice: new Decimal(1),
  });
  return base && quote ? { base, quote, latencyMs: input.latencyMs } : undefined;
}

function commonBases(venues: readonly VenueData[], quote: string): string[] {
  const counts = new Map<string, number>();
  for (const data of venues) {
    const seen = new Set<string>();
    for (const market of data.markets) {
      if (!market.active || market.quote.trim().toUpperCase() !== quote) continue;
      seen.add(market.base.trim().toUpperCase());
    }
    for (const base of seen) counts.set(base, (counts.get(base) ?? 0) + 1);
  }
  return [...counts.entries()]
    .filter(([base, count]) => count >= 2 && !EXCLUDED_BASES.has(base))
    .map(([base]) => base)
    .sort((left, right) => left.localeCompare(right));
}

async function main(): Promise<void> {
  const configPath = arg('--config', process.env.ARB_CONFIG ?? 'config/longtail.toml');
  const config = loadConfig(configPath);
  const executorConfig = loadExecutorConfig(configPath);
  const quote = arg('--quote', config.scanner.quoteCurrency).trim().toUpperCase();
  const venuesArg = listArg('--venues', config.scanner.enabledVenues.join(','));
  if (venuesArg.length < 2) throw new Error('at least two venues are required');
  const venues = [...new Set(venuesArg.map((venue) => venue.trim().toLowerCase()))];
  const timeframe = arg('--timeframe', '1m');
  const timeframeMs = historicalTimeframeMs(timeframe);
  const days = Math.max(1, Number(arg('--days', '6')));
  if (!Number.isInteger(days)) throw new Error('--days must be an integer');
  const maxLookbackDays = historicalMaxLookbackDays(timeframe);
  if (days > maxLookbackDays) {
    throw new Error(
      `${timeframe} history is limited to ${maxLookbackDays} days; pass --days ${maxLookbackDays} or less`,
    );
  }
  const until = Date.parse(arg('--until', new Date().toISOString()));
  if (!Number.isFinite(until)) throw new Error('--until must be an ISO timestamp');
  const since = until - days * 24 * 60 * 60_000;
  const sizingMode = arg('--sizing-mode', 'notional');
  if (sizingMode !== 'notional' && sizingMode !== 'balances') {
    throw new Error('--sizing-mode must be notional or balances');
  }
  const notional = new Decimal(arg('--notional', config.scanner.requestedNotional.toFixed()));
  const buyQuoteBalanceUsd = decimalArg(
    '--buy-quote-balance-usd',
    executorConfig.autoRotation.pairs[0]?.maxNotional.toFixed() ?? '0',
  );
  if (buyQuoteBalanceUsd.lte(0)) {
    throw new Error('--buy-quote-balance-usd must be positive');
  }
  const sellBaseBalance = decimalArg('--sell-base-balance', '0');
  if (sellBaseBalance.lte(0)) {
    throw new Error('--sell-base-balance must be positive');
  }
  const maxCycleNotional = decimalArg('--max-cycle-notional', '0');
  if (maxCycleNotional.lt(0)) {
    throw new Error('--max-cycle-notional must be non-negative');
  }
  const minProfitUsd = decimalArg('--min-profit-usd', '0.01');
  const safetyBufferBps = decimalArg('--safety-buffer-bps', '2');
  const extraSlippageBps = decimalArg('--extra-slippage-bps', '10');
  const minCandleVolumeUsd = decimalArg('--min-candle-volume-usd', '20');
  const recoveryMinNetBps = decimalArg('--recovery-min-bps', '-50');
  const minCycleNetBps = decimalArg('--min-cycle-net-bps', '0');
  if (minCycleNetBps.lt(0)) throw new Error('--min-cycle-net-bps must be non-negative');
  const maxUnhedgedBaseUsd = decimalArg('--max-unhedged-base-usd', '0.02');
  if (maxUnhedgedBaseUsd.lt(0)) {
    throw new Error('--max-unhedged-base-usd must be non-negative');
  }
  const transferLatencyMs = Math.max(0, Number(arg('--transfer-latency-ms', '900000')));
  if (!Number.isInteger(transferLatencyMs)) {
    throw new Error('--transfer-latency-ms must be an integer');
  }
  const maxHoldMs = Math.max(1, Number(arg('--max-hold-ms', '3600000')));
  if (!Number.isInteger(maxHoldMs)) throw new Error('--max-hold-ms must be an integer');
  const thresholds = [
    ...new Set(
      listArg('--thresholds-bps', '50,100,150,200,300,500,800,1000').map((value) => {
        const threshold = new Decimal(value);
        if (!threshold.isFinite() || threshold.lt(0)) {
          throw new Error('--thresholds-bps must contain non-negative finite values');
        }
        return threshold;
      }),
    ),
  ].sort((left, right) => left.comparedTo(right));
  const minCycles = Math.max(1, Number(arg('--min-cycles', '2')));
  const minCoverage = decimalArg('--min-history-coverage', '0.5');
  if (minCoverage.lt(0) || minCoverage.gt(1)) {
    throw new Error('--min-history-coverage must be between 0 and 1');
  }
  const requireCompleteCoverage = process.argv.includes('--require-complete-coverage');
  const allowUnknownAssets = process.argv.includes('--allow-unknown-assets');
  const timeoutMs = Math.max(1000, Number(arg('--timeout-ms', '60000')));
  const concurrency = Math.max(1, Number(arg('--concurrency', '3')));
  const requestedBases = new Set(baseListArg('--bases', ''));
  const outputPath = resolve(arg('--out', `data/backtest-cycle-${timeframe}.json`));
  const feeOverrides = mergeAccountFeeFile(config.fees, config.scanner.feeFile);

  const adapters = new Map<string, CexAdapter>();
  const venueData = new Map<string, VenueData>();
  const loadErrors: string[] = [];
  try {
    for (const venueId of venues) {
      const adapter = createCexAdapter(venueId, createPublicRuntime(4), {
        readOnly: true,
        timeoutMs,
      });
      adapters.set(venueId, adapter);
      try {
        const [loadedMarkets, tickers, currencies] = await Promise.all([
          adapter.loadMarkets(),
          adapter.fetchTickers ? adapter.fetchTickers() : Promise.resolve([]),
          adapter.fetchCurrencies ? adapter.fetchCurrencies() : Promise.resolve([]),
        ]);
        const markets = loadedMarkets.map((market) => applyFeeOverride(market, feeOverrides));
        venueData.set(venueId, {
          adapter,
          markets,
          currencies,
          tickers: new Map(
            tickers.map((ticker) => [
              ticker.exchangeSymbol,
              ticker.quoteVolume ?? (ticker.last ? ticker.last.mul(0) : new Decimal(0)),
            ]),
          ),
        });
      } catch (error) {
        loadErrors.push(`${venueId}: ${String(error)}`);
      }
    }

    const usableVenues = venues.filter((venueId) => venueData.has(venueId));
    if (usableVenues.length < 2) throw new Error('fewer than two venue datasets loaded');
    const requested = [...requestedBases].filter((base) => !EXCLUDED_BASES.has(base));
    const baseCandidates =
      requested.length > 0
        ? requested.filter(
            (base) =>
              usableVenues.filter((venueId) => marketForBase(venueData.get(venueId)!, base, quote))
                .length >= 2,
          )
        : commonBases(
            usableVenues.map((venueId) => venueData.get(venueId)!),
            quote,
          ).slice(0, Math.max(1, Number(arg('--max-bases', '30'))));
    if (baseCandidates.length === 0) {
      throw new Error('no base has active quote markets on at least two venues');
    }

    const candleCache = new Map<string, Promise<OhlcvCandle[]>>();
    const getCandles = (venueId: string, exchangeSymbol: string): Promise<OhlcvCandle[]> => {
      const key = `${venueId}|${exchangeSymbol}|${timeframe}|${since}|${until}`;
      const existing = candleCache.get(key);
      if (existing) return existing;
      const promise = fetchHistoricalCandles(
        venueData.get(venueId)!.adapter,
        exchangeSymbol,
        timeframe,
        since,
        until,
      );
      candleCache.set(key, promise);
      return promise;
    };

    let completed = 0;
    const exclusions: Array<{
      base: string;
      venues: [string, string];
      reason: string;
      details: string[];
    }> = [];
    const reports = await mapWithConcurrency(baseCandidates, concurrency, async (base) => {
      const pairReports: PairReport[] = [];
      for (let leftIndex = 0; leftIndex < usableVenues.length; leftIndex += 1) {
        for (let rightIndex = leftIndex + 1; rightIndex < usableVenues.length; rightIndex += 1) {
          const leftVenue = usableVenues[leftIndex]!;
          const rightVenue = usableVenues[rightIndex]!;
          const leftData = venueData.get(leftVenue)!;
          const rightData = venueData.get(rightVenue)!;
          const leftMarket = marketForBase(leftData, base, quote);
          const rightMarket = marketForBase(rightData, base, quote);
          if (!leftMarket || !rightMarket) continue;

          const identity = matchAssetAcrossVenues({
            symbol: base,
            left: leftData.currencies,
            right: rightData.currencies,
          });
          if (
            identity.kind === 'different-asset' ||
            (identity.kind === 'unknown' && !allowUnknownAssets)
          ) {
            continue;
          }
          const transferability = assessTransferability({
            symbol: base,
            leftVenue,
            rightVenue,
            left: leftData.currencies,
            right: rightData.currencies,
          });
          const quoteTransferability = assessTransferability({
            symbol: quote,
            leftVenue,
            rightVenue,
            left: leftData.currencies,
            right: rightData.currencies,
          });
          const leftFee = leftMarket.feeTakerBps;
          const rightFee = rightMarket.feeTakerBps;
          if (!leftFee || !rightFee) {
            exclusions.push({
              base,
              venues: [leftVenue, rightVenue],
              reason: 'fee_not_configured',
              details: [],
            });
            continue;
          }

          try {
            const [leftCandles, rightCandles] = await Promise.all([
              getCandles(leftVenue, leftMarket.exchangeSymbol),
              getCandles(rightVenue, rightMarket.exchangeSymbol),
            ]);
            if (leftCandles.length < 2 || rightCandles.length < 2) {
              exclusions.push({
                base,
                venues: [leftVenue, rightVenue],
                reason: 'insufficient_history',
                details: [
                  `${leftVenue}=${leftCandles.length}`,
                  `${rightVenue}=${rightCandles.length}`,
                ],
              });
              continue;
            }
            const expectedCandles = Math.max(1, Math.ceil((until - since) / timeframeMs));
            const coverage = {
              [leftVenue]: new Decimal(leftCandles.length).div(expectedCandles).toFixed(4),
              [rightVenue]: new Decimal(rightCandles.length).div(expectedCandles).toFixed(4),
            };
            const leftRules = inventoryRules(leftMarket);
            const rightRules = inventoryRules(rightMarket);
            const inventory: InventoryReport[] = [];
            if (leftRules && rightRules) {
              const seeds = [
                seedInventory({
                  buyVenue: leftVenue,
                  sellVenue: rightVenue,
                  buyCandles: leftCandles,
                  sellCandles: rightCandles,
                  buyRules: leftRules,
                  sellRules: rightRules,
                  notional,
                  sizingMode,
                  buyQuoteBalanceUsd,
                  sellBaseBalance,
                }),
                seedInventory({
                  buyVenue: rightVenue,
                  sellVenue: leftVenue,
                  buyCandles: rightCandles,
                  sellCandles: leftCandles,
                  buyRules: rightRules,
                  sellRules: leftRules,
                  notional,
                  sizingMode,
                  buyQuoteBalanceUsd,
                  sellBaseBalance,
                }),
              ];
              for (const [seedIndex, seed] of seeds.entries()) {
                if (!seed) continue;
                const buyVenue = seedIndex === 0 ? leftVenue : rightVenue;
                const sellVenue = seedIndex === 0 ? rightVenue : leftVenue;
                const transferPlan = makeTransferPlan({
                  baseRoutes: transferability.routes,
                  quoteRoutes: quoteTransferability.routes,
                  buyVenue,
                  sellVenue,
                  baseAmount: seed.seedBase,
                  quoteAmount: notional.mul(new Decimal('1.02')),
                  basePrice: seed.seedPrice,
                  latencyMs: transferLatencyMs,
                });
                for (const thresholdBps of thresholds) {
                  inventory.push({
                    mode: 'reverse',
                    thresholdBps,
                    buyVenue,
                    sellVenue,
                    result: analyzeInventoryCycle({
                      base,
                      quote,
                      venues: [leftVenue, rightVenue],
                      candlesByVenue: {
                        [leftVenue]: leftCandles,
                        [rightVenue]: rightCandles,
                      },
                      rulesByVenue: {
                        [leftVenue]: leftRules,
                        [rightVenue]: rightRules,
                      },
                      initialBalances: seed.balances,
                      entryBuyVenue: buyVenue,
                      entrySellVenue: sellVenue,
                      entryBuyBalance: {
                        base: new Decimal(0),
                        quote: buyQuoteBalanceUsd,
                      },
                      entrySellBalance: {
                        base: sellBaseBalance,
                        quote: new Decimal(0),
                      },
                      maxCycleNotionalUsd: maxCycleNotional,
                      timeframeMs,
                      notional,
                      sizingMode,
                      extraSlippageBps,
                      safetyBufferBps,
                      minCandleQuoteVolumeUsd: minCandleVolumeUsd,
                      minProfitUsd,
                      entryThresholdBps: thresholdBps,
                      recoveryMinNetBps,
                      minCycleNetBps,
                      maxHoldMs,
                      maxUnhedgedBaseUsd,
                    }),
                  });
                  if (transferPlan) {
                    inventory.push({
                      mode: 'transfer',
                      thresholdBps,
                      buyVenue,
                      sellVenue,
                      transferPlan,
                      result: analyzeInventoryCycle({
                        base,
                        quote,
                        venues: [leftVenue, rightVenue],
                        candlesByVenue: {
                          [leftVenue]: leftCandles,
                          [rightVenue]: rightCandles,
                        },
                        rulesByVenue: {
                          [leftVenue]: leftRules,
                          [rightVenue]: rightRules,
                        },
                        initialBalances: seed.balances,
                        entryBuyVenue: buyVenue,
                        entrySellVenue: sellVenue,
                        entryBuyBalance: {
                          base: new Decimal(0),
                          quote: buyQuoteBalanceUsd,
                        },
                        entrySellBalance: {
                          base: sellBaseBalance,
                          quote: new Decimal(0),
                        },
                        maxCycleNotionalUsd: maxCycleNotional,
                        timeframeMs,
                        notional,
                        sizingMode,
                        extraSlippageBps,
                        safetyBufferBps,
                        minCandleQuoteVolumeUsd: minCandleVolumeUsd,
                        minProfitUsd,
                        entryThresholdBps: thresholdBps,
                        recoveryMinNetBps,
                        minCycleNetBps,
                        maxHoldMs,
                        maxUnhedgedBaseUsd,
                        rebalanceMode: 'transfer',
                        transferPlan,
                      }),
                    });
                  }
                }
              }
            }
            const thresholdsForPair = thresholds.map((thresholdBps) => ({
              thresholdBps,
              result: analyzeCyclePair({
                base,
                quote,
                venues: [leftVenue, rightVenue],
                candlesByVenue: {
                  [leftVenue]: leftCandles,
                  [rightVenue]: rightCandles,
                },
                feeBpsByVenue: {
                  [leftVenue]: leftFee,
                  [rightVenue]: rightFee,
                },
                timeframeMs,
                notional: notional.gt(0) ? notional : new Decimal(1),
                safetyBufferBps,
                extraSlippageBps,
                minCandleQuoteVolumeUsd: minCandleVolumeUsd,
                minProfitUsd,
                entryThresholdBps: thresholdBps,
                recoveryMinNetBps,
                minCycleNetBps,
                maxHoldMs,
              }),
            }));
            pairReports.push({
              base,
              quote,
              venues: [leftVenue, rightVenue],
              identity: {
                kind: identity.kind,
                ...(identity.shared ? { shared: identity.shared } : {}),
                reasons: identity.reasons,
              },
              transferability: {
                verdict: transferability.verdict,
                routes: transferability.routes.map((route) => ({
                  from: route.from,
                  to: route.to,
                  chain: route.chain,
                  ...(route.withdrawFee ? { withdrawFee: route.withdrawFee } : {}),
                  ...(route.minWithdrawAmount
                    ? { minWithdrawAmount: route.minWithdrawAmount }
                    : {}),
                })),
                reasons: transferability.reasons,
              },
              quoteTransferability: {
                verdict: quoteTransferability.verdict,
                routes: quoteTransferability.routes.map((route) => ({
                  from: route.from,
                  to: route.to,
                  chain: route.chain,
                  ...(route.withdrawFee ? { withdrawFee: route.withdrawFee } : {}),
                  ...(route.minWithdrawAmount
                    ? { minWithdrawAmount: route.minWithdrawAmount }
                    : {}),
                })),
                reasons: quoteTransferability.reasons,
              },
              candleCounts: {
                [leftVenue]: leftCandles.length,
                [rightVenue]: rightCandles.length,
              },
              coverage,
              feesBps: {
                [leftVenue]: leftFee.toFixed(),
                [rightVenue]: rightFee.toFixed(),
              },
              thresholds: thresholdsForPair,
              inventory,
            });
          } catch (error) {
            const message = `${base} ${leftVenue}-${rightVenue}: ${String(error)}`;
            loadErrors.push(message);
            exclusions.push({
              base,
              venues: [leftVenue, rightVenue],
              reason: 'history_fetch_failed',
              details: [String(error)],
            });
          }
        }
      }
      completed += 1;
      if (completed % 5 === 0 || completed === baseCandidates.length) {
        console.error(`progress ${completed}/${baseCandidates.length}`);
      }
      return pairReports;
    });

    const allReports = reports.flat();
    const allResults = allReports.flatMap((report) =>
      report.thresholds.map((entry) => entry.result),
    );
    const rankedByCycles = rankCyclePairs(allResults);
    const rankedByProfit = rankCyclePairsByProfit(allResults);
    const eligible = rankedByProfit.filter((result) => result.completedCycles >= minCycles);
    const meetsCoverage = (result: CyclePairResult): boolean => {
      const report = allReports.find(
        (entry) =>
          entry.base === result.base &&
          entry.quote === result.quote &&
          entry.venues[0] === result.venues[0] &&
          entry.venues[1] === result.venues[1],
      );
      if (!report) return false;
      return Object.values(report.coverage).every((value) =>
        new Decimal(value).gte(requireCompleteCoverage ? 1 : minCoverage),
      );
    };
    const recommendable = eligible.filter(meetsCoverage);
    const best = recommendable[0];

    const inventoryResults = allReports.flatMap((report) =>
      report.inventory.map((entry) => entry.result),
    );
    const inventoryRanked = [...inventoryResults].sort((left, right) => {
      if (left.clean !== right.clean) return left.clean ? -1 : 1;
      const bySpread = right.spreadCapturePnlUsd.comparedTo(left.spreadCapturePnlUsd);
      if (bySpread !== 0) return bySpread;
      const byAccountPnl = right.accountPnlUsd.comparedTo(left.accountPnlUsd);
      if (byAccountPnl !== 0) return byAccountPnl;
      if (left.completedCycles !== right.completedCycles) {
        return right.completedCycles - left.completedCycles;
      }
      return left.entryBuyVenue.localeCompare(right.entryBuyVenue);
    });
    const inventoryCoverage = (result: InventoryCycleResult): boolean => {
      const report = allReports.find(
        (entry) =>
          entry.base === result.base &&
          entry.quote === result.quote &&
          entry.venues[0] === result.venues[0] &&
          entry.venues[1] === result.venues[1],
      );
      if (!report) return false;
      return Object.values(report.coverage).every((value) =>
        new Decimal(value).gte(requireCompleteCoverage ? 1 : minCoverage),
      );
    };
    const inventoryRecommendable = inventoryRanked.filter(
      (result) => isInventoryCycleRecommendable(result, minCycles) && inventoryCoverage(result),
    );
    const inventoryBest = inventoryRecommendable[0];

    const report = {
      generatedAt: new Date().toISOString(),
      mode: 'bps_model_plus_inventory_ledger',
      parameters: {
        configPath,
        venues,
        quote,
        timeframe,
        days,
        since,
        until,
        notional: notional.toFixed(),
        sizingMode,
        buyQuoteBalanceUsd: buyQuoteBalanceUsd.toFixed(),
        sellBaseBalance: sellBaseBalance.toFixed(),
        maxCycleNotional: maxCycleNotional.toFixed(),
        thresholdsBps: thresholds.map((value) => value.toFixed()),
        recoveryMinNetBps: recoveryMinNetBps.toFixed(),
        minCycleNetBps: minCycleNetBps.toFixed(),
        maxUnhedgedBaseUsd: maxUnhedgedBaseUsd.toFixed(),
        inventoryFeeModel: 'buy-fee-base,sell-fee-quote',
        transferLatencyMs,
        maxHoldMs,
        minCandleVolumeUsd: minCandleVolumeUsd.toFixed(),
        safetyBufferBps: safetyBufferBps.toFixed(),
        extraSlippageBps: extraSlippageBps.toFixed(),
        minProfitUsd: minProfitUsd.toFixed(),
        minCycles,
        minCoverage: minCoverage.toFixed(4),
        coverageFloor: (requireCompleteCoverage ? new Decimal(1) : minCoverage).toFixed(4),
        requireCompleteCoverage,
        allowUnknownAssets,
      },
      loadErrors,
      candidateBases: baseCandidates,
      pairReports: allReports,
      exclusions,
      rankedByCycles,
      rankedByProfit,
      recommendable,
      best: best ?? null,
      inventoryRanked,
      inventoryRecommendable,
      inventoryBest: inventoryBest ?? null,
    };

    mkdirSync(dirname(outputPath), { recursive: true });
    writeFileSync(outputPath, `${JSON.stringify(jsonSafe(report), null, 2)}\n`, 'utf8');

    console.log(
      'inventory-ledger: base direction threshold cycles entries completion accountPnl spreadCapture capital returnBps tradeFees withdrawFees maxUnhedged open expired coverage',
    );
    for (const result of inventoryRanked.slice(0, 40)) {
      const pairReport = allReports.find(
        (entry) =>
          entry.base === result.base &&
          entry.quote === result.quote &&
          entry.venues[0] === result.venues[0] &&
          entry.venues[1] === result.venues[1],
      );
      const coverage = pairReport ? Object.values(pairReport.coverage).join('/') : '-';
      console.log(
        [
          `${result.base}/${result.quote}`,
          `${result.entryBuyVenue}->${result.entrySellVenue}`,
          `mode=${result.rebalanceMode}`,
          `thr=${result.entryThresholdBps.toFixed()}`,
          `cycles=${result.completedCycles}`,
          `entries=${result.entrySignals}`,
          `completion=${result.completionRate.toFixed(4)}`,
          `accountPnl=${result.accountPnlUsd.toFixed(4)}`,
          `spreadPnl=${result.spreadCapturePnlUsd.toFixed(4)}`,
          `completedPnl=${result.spreadCaptureCompletedCyclesPnlUsd.toFixed(4)}`,
          `pendingPnl=${result.spreadCapturePendingCyclesPnlUsd.toFixed(4)}`,
          `pendingEntryNotional=${result.pendingEntryNotionalUsd.toFixed(2)}`,
          `capital=${result.initialInventoryValueUsd.toFixed(2)}`,
          `spreadReturnBps=${result.spreadReturnOnInventoryBps.toFixed(2)}`,
          `accountReturnBps=${result.returnOnInventoryBps.toFixed(2)}`,
          `tradeFees=${result.tradingFeesPaidUsd.toFixed(4)}`,
          `withdrawFees=${result.withdrawalFeesPaidUsd.toFixed(4)}`,
          `unhedged=${result.unhedgedBaseUsd.toFixed(4)}`,
          `clean=${result.clean}`,
          `open=${result.openEntries}`,
          `expired=${result.expiredEntries}`,
          `coverage=${coverage}`,
        ].join(' '),
      );
    }
    if (inventoryBest) {
      console.log(
        `inventory-best=${inventoryBest.base}/${inventoryBest.quote} ` +
          `${inventoryBest.entryBuyVenue}->${inventoryBest.entrySellVenue} ` +
          `threshold=${inventoryBest.entryThresholdBps.toFixed()}bps ` +
          `cycles=${inventoryBest.completedCycles} ` +
          `accountPnl=${inventoryBest.accountPnlUsd.toFixed(4)} ` +
          `spreadPnl=${inventoryBest.spreadCapturePnlUsd.toFixed(4)} ` +
          `entryNotional=${inventoryBest.effectiveCycleNotionalUsd.toFixed(4)} ` +
          `spreadReturnBps=${inventoryBest.spreadReturnOnInventoryBps.toFixed(2)} ` +
          `accountReturnBps=${inventoryBest.returnOnInventoryBps.toFixed(2)}`,
      );
    } else {
      console.log(
        `inventory-ledger: no recommendable coin with >=${minCycles} completed cycles` +
          (requireCompleteCoverage ? ` and coverage >= ${minCoverage.toFixed(2)}` : ''),
      );
    }
    console.log(
      'bps-model [legacy fixed-notional spread estimate; not account PnL]: base pair transfer threshold cycles entries completion pnl/day maxDD medianCycleBps medianHoldMin open expired coverage',
    );
    for (const result of eligible.slice(0, 40)) {
      const matching = allReports.filter(
        (entry) =>
          entry.base === result.base &&
          entry.quote === result.quote &&
          entry.venues[0] === result.venues[0] &&
          entry.venues[1] === result.venues[1],
      );
      const pairReport = matching[0];
      const coverage = pairReport ? Object.values(pairReport.coverage).join('/') : '-';
      const observedDays = new Decimal(result.observedMs).div(86_400_000);
      const pnlPerDay = observedDays.gt(0)
        ? result.totalNetPnlUsd.div(observedDays)
        : new Decimal(0);
      console.log(
        [
          `${result.base}/${result.quote}`,
          result.venues.join('-'),
          pairReport?.transferability.verdict ?? '-',
          `thr=${result.entryThresholdBps.toFixed()}`,
          `cycles=${result.completedCycles}`,
          `entries=${result.entrySignals}`,
          `completion=${result.completionRate.toFixed(4)}`,
          `pnl/day=${pnlPerDay.toFixed(4)}`,
          `maxDD=${result.maxDrawdownUsd.toFixed(4)}`,
          `medianCycleBps=${fmt(result.medianCycleNetBps)}`,
          `medianHoldMin=${result.medianCycleDurationMs === undefined ? '-' : (result.medianCycleDurationMs / 60_000).toFixed(1)}`,
          `open=${result.openEntries}`,
          `expired=${result.expiredEntries}`,
          `coverage=${coverage}`,
        ].join(' '),
      );
    }
    if (exclusions.length > 0) {
      const counts = new Map<string, number>();
      for (const exclusion of exclusions) {
        counts.set(exclusion.reason, (counts.get(exclusion.reason) ?? 0) + 1);
      }
      console.log(
        `exclusions=${[...counts.entries()]
          .sort(([left], [right]) => left.localeCompare(right))
          .map(([reason, count]) => `${reason}:${count}`)
          .join(' ')}`,
      );
    }
    if (!best) {
      console.log(
        `no recommendable coin: need >=${minCycles} completed cycles` +
          (requireCompleteCoverage ? ` and coverage >= ${minCoverage.toFixed(2)}` : ''),
      );
    } else {
      console.log(
        `bps-model-best=${best.base}/${best.quote} ${best.venues.join('-')} ` +
          `threshold=${best.entryThresholdBps.toFixed()}bps ` +
          `completedCycles=${best.completedCycles} ` +
          `spreadCapturePnl=${best.totalNetPnlUsd.toFixed(4)}`,
      );
    }
    console.log(`wrote ${outputPath}`);
  } finally {
    await Promise.all(
      [...adapters.values()].map((adapter) => adapter.close?.().catch(() => undefined)),
    );
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
