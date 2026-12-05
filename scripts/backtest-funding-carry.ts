import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Decimal } from '@arb/core';
import {
  DAY_MS,
  DEFAULT_FUNDING_CARRY_GRID,
  aggregateFundingCarryMetrics,
  assessFundingCarryResult,
  dec,
  emptyFundingCarryMetrics,
  executeFundingCarryFourLegs,
  jsonSafe,
  prepareFundingCarryDataset,
  runFundingCarryBacktest,
  selectFundingCarryParams,
  type FundingCarryCostModel,
  type FundingCarryDataset,
  type FundingCarryEquityPoint,
  type FundingCarryMetrics,
  type FundingCarryParameterGrid,
  type FundingCarryRunResult,
  type FundingCarryTradeResult,
} from './lib/funding-carry.js';

interface DatasetCoverage {
  fundingStart?: number | null;
  fundingEnd?: number | null;
  spotStart?: number | null;
  spotEnd?: number | null;
  markStart?: number | null;
  markEnd?: number | null;
}

interface LoadedDataset extends FundingCarryDataset {
  schemaVersion?: number;
  coverage?: DatasetCoverage;
}

interface MarketMetadataEntry {
  venueId: string;
  unifiedSymbol: string;
  amountStep: string;
  minAmount: string;
  minNotional: string;
  feeTakerBps: string;
}

interface CliArgs {
  dataDir: string;
  outDir: string;
  reportDir: string;
  marketMetadata: string;
  venues: string[];
  testDays: number;
  trainDays: number;
  sleeveCapital: string;
  minTrainTrades: number;
  minTrainFundingSettlements: number;
  minTestTrades: number;
  gridMode: 'expanded' | 'legacy';
  basisDb: string;
  basisBases: string[];
  basisNotional: string;
}

const LEGACY_GRID: FundingCarryParameterGrid = {
  lookbackSettlements: [3, 7, 14],
  entryAprPercent: ['0', '10', '20'],
  exitAprPercent: ['-100', '0'],
  minHoldHours: ['168', '336', '720'],
  maxHoldHours: ['720', '1440', '2160'],
  minEntryBasisBps: ['-100', '0', '20'],
};

function argValue(args: readonly string[], name: string, fallback: string): string {
  const index = args.indexOf(name);
  const value = index >= 0 ? args[index + 1] : undefined;
  return value && !value.startsWith('--') ? value : fallback;
}

function numericArg(args: readonly string[], name: string, fallback: number): number {
  const parsed = Number(argValue(args, name, String(fallback)));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parseArgs(args: readonly string[]): CliArgs {
  const venues = argValue(args, '--venues', 'gateio,bitget')
    .split(',')
    .map((venue) => venue.trim().toLowerCase())
    .filter((venue) => venue === 'gateio' || venue === 'bitget');
  const outDir = argValue(args, '--out-dir', 'data/backtests/funding-carry-audit-20261202');
  return {
    dataDir: argValue(args, '--data-dir', 'data/backtests/strict-c-expanded'),
    outDir,
    reportDir: argValue(args, '--report-dir', outDir),
    marketMetadata: argValue(args, '--market-metadata', 'data/backtests/dislocation-markets.json'),
    venues: venues.length > 0 ? venues : ['gateio', 'bitget'],
    testDays: numericArg(args, '--test-days', 36),
    trainDays: numericArg(args, '--train-days', 140),
    sleeveCapital: argValue(args, '--sleeve-capital', '100'),
    minTrainTrades: Math.max(1, Math.floor(numericArg(args, '--min-train-trades', 2))),
    minTrainFundingSettlements: Math.max(
      1,
      Math.floor(numericArg(args, '--min-train-funding-settlements', 30)),
    ),
    minTestTrades: Math.max(1, Math.floor(numericArg(args, '--min-test-trades', 10))),
    gridMode: argValue(args, '--grid', 'expanded') === 'legacy' ? 'legacy' : 'expanded',
    basisDb: argValue(args, '--basis-db', 'data/ticks/strict-g/basis.sqlite'),
    basisBases: argValue(args, '--basis-bases', 'AKE,ARIA')
      .split(',')
      .map((base) => base.trim().toUpperCase())
      .filter(Boolean),
    basisNotional: argValue(args, '--basis-notional', '20'),
  };
}

function dataWindow(dataset: LoadedDataset): { start: number; end: number } | null {
  const starts = [
    dataset.coverage?.fundingStart,
    dataset.coverage?.spotStart,
    dataset.coverage?.markStart,
  ].filter((value): value is number => typeof value === 'number' && Number.isFinite(value));
  const ends = [
    dataset.coverage?.fundingEnd,
    dataset.coverage?.spotEnd,
    dataset.coverage?.markEnd,
  ].filter((value): value is number => typeof value === 'number' && Number.isFinite(value));
  if (starts.length !== 3 || ends.length !== 3) return null;
  const start = Math.max(...starts);
  const end = Math.min(...ends);
  return end > start ? { start, end } : null;
}

async function loadDatasets(dataDir: string, venues: readonly string[]): Promise<LoadedDataset[]> {
  const datasets: LoadedDataset[] = [];
  for (const venue of venues) {
    const directory = join(dataDir, 'raw', venue);
    if (!existsSync(directory)) continue;
    for (const file of await readdir(directory)) {
      if (!file.endsWith('.json')) continue;
      try {
        const dataset = JSON.parse(await readFile(join(directory, file), 'utf8')) as LoadedDataset;
        if (dataset.schemaVersion === 1) datasets.push(dataset);
      } catch {
        continue;
      }
    }
  }
  return datasets.sort(
    (left, right) =>
      String(left.venue).localeCompare(String(right.venue)) || left.base.localeCompare(right.base),
  );
}

async function loadMarketMetadata(path: string): Promise<Map<string, MarketMetadataEntry>> {
  const map = new Map<string, MarketMetadataEntry>();
  if (!existsSync(path)) return map;
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8')) as { markets?: MarketMetadataEntry[] };
    for (const entry of parsed.markets ?? []) {
      map.set(`${entry.venueId}:${entry.unifiedSymbol}`, entry);
    }
  } catch {
    return map;
  }
  return map;
}

function publicCosts(dataset: LoadedDataset): FundingCarryCostModel {
  return {
    spotFeeBps: dataset.spec.spotTakerBps,
    perpTakerBps: dataset.spec.perpTakerBps,
    perpFeeBps: dataset.spec.perpTakerBps,
    slippageBpsPerLeg: '2',
    regime: 'PUBLIC_CCXT',
  };
}

function accountCosts(dataset: LoadedDataset): FundingCarryCostModel {
  const venue = String(dataset.venue ?? '');
  const bps = venue === 'gateio' ? '2.97' : venue === 'bitget' ? '2' : null;
  if (bps === null) return publicCosts(dataset);
  return {
    spotFeeBps: bps,
    perpTakerBps: bps,
    perpFeeBps: bps,
    slippageBpsPerLeg: '2',
    regime: 'ACCOUNT_ASSUMPTION',
  };
}

function metricSummary(metrics: FundingCarryMetrics): Record<string, unknown> {
  return jsonSafe({
    trades: metrics.trades,
    fundingSettlements: metrics.fundingSettlements,
    netPnl: metrics.netPnl,
    returnBps: metrics.returnBps,
    fundingPnl: metrics.fundingPnl,
    spotPnl: metrics.spotPnl,
    perpPnl: metrics.perpPnl,
    fees: metrics.fees,
    slippageCost: metrics.slippageCost,
    buyHoldPnl: metrics.buyHoldPnl,
    netVsBuyHold: metrics.netVsBuyHold,
    maxDrawdownBps: metrics.maxDrawdownBps,
    sharpe: metrics.sharpe,
    liquidations: metrics.liquidations,
    forcedExits: metrics.forcedExits,
    missingFundingMarks: metrics.missingFundingMarks,
    unknownValuationPoints: metrics.unknownValuationPoints,
    negativeCashEvents: metrics.negativeCashEvents,
    terminalLiquidationComplete: metrics.terminalLiquidationComplete,
    residualSpotQty: metrics.residualSpotQty,
    residualPerpQty: metrics.residualPerpQty,
    finalEquity: metrics.finalEquity,
    timeInMarketDays: metrics.timeInMarketDays,
    averageHoldHours: metrics.averageHoldHours,
    winRate: metrics.winRate,
  }) as Record<string, unknown>;
}

function maxDrawdownBps(curve: readonly FundingCarryEquityPoint[]): Decimal {
  let peak: Decimal | null = null;
  let max = new Decimal(0);
  for (const point of curve) {
    if (peak === null || point.equity.gt(peak)) peak = point.equity;
    if (peak !== null && peak.gt(0)) {
      const drawdown = peak.minus(point.equity).div(peak).mul(10_000);
      if (drawdown.gt(max)) max = drawdown;
    }
  }
  return max;
}

function portfolioCurve(
  results: readonly FundingCarryRunResult[],
  initialCapital: Decimal,
): FundingCarryEquityPoint[] {
  if (results.length === 0) return [];
  const maps = results.map(
    (result) => new Map(result.equityCurve.map((point) => [point.timestamp, point])),
  );
  const timestamps = [
    ...new Set(results.flatMap((result) => result.equityCurve.map((point) => point.timestamp))),
  ].sort((left, right) => left - right);
  const last = new Map<number, FundingCarryEquityPoint>();
  const firstTimestamp = timestamps[0];
  if (firstTimestamp !== undefined) {
    for (let index = 0; index < results.length; index += 1) {
      const result = results[index]!;
      if (result.equityCurve.length === 0) continue;
      last.set(index, {
        timestamp: firstTimestamp,
        equity: result.sleeveCapital,
        returnBps: new Decimal(0),
        drawdownBps: new Decimal(0),
        buyHoldEquity: result.sleeveCapital,
        buyHoldReturnBps: new Decimal(0),
      });
    }
  }
  const curve: FundingCarryEquityPoint[] = [];
  let peak: Decimal | null = null;
  for (const timestamp of timestamps) {
    let equity = new Decimal(0);
    let buyHoldEquity = new Decimal(0);
    for (let index = 0; index < maps.length; index += 1) {
      const point = maps[index]!.get(timestamp) ?? last.get(index);
      if (!point) continue;
      if (maps[index]!.has(timestamp)) last.set(index, point);
      equity = equity.plus(point.equity);
      buyHoldEquity = buyHoldEquity.plus(point.buyHoldEquity);
    }
    if (peak === null || equity.gt(peak)) peak = equity;
    curve.push({
      timestamp,
      equity,
      returnBps: equity.div(initialCapital).minus(1).mul(10_000),
      drawdownBps:
        peak !== null && peak.gt(0) ? peak.minus(equity).div(peak).mul(10_000) : new Decimal(0),
      buyHoldEquity,
      buyHoldReturnBps: buyHoldEquity.div(initialCapital).minus(1).mul(10_000),
    });
  }
  return curve;
}

function sharpeFromCurve(curve: readonly FundingCarryEquityPoint[]): number | null {
  if (curve.length < 3) return null;
  const returns: number[] = [];
  for (let index = 1; index < curve.length; index += 1) {
    const previous = curve[index - 1]!.equity;
    const current = curve[index]!.equity;
    if (previous.gt(0)) returns.push(current.div(previous).minus(1).toNumber());
  }
  if (returns.length < 2) return null;
  const mean = returns.reduce((sum, value) => sum + value, 0) / returns.length;
  const variance =
    returns.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (returns.length - 1);
  const std = Math.sqrt(Math.max(0, variance));
  return std > 0 ? (mean / std) * Math.sqrt(365 * 24) : null;
}

function portfolioMetrics(input: {
  results: readonly FundingCarryRunResult[];
  initialCapital: Decimal;
  curve: readonly FundingCarryEquityPoint[];
}): FundingCarryMetrics {
  const metrics = aggregateFundingCarryMetrics(input.results, input.initialCapital);
  metrics.maxDrawdownBps = maxDrawdownBps(input.curve);
  metrics.sharpe = sharpeFromCurve(input.curve);
  if (input.curve.length > 0) metrics.finalEquity = input.curve[input.curve.length - 1]!.equity;
  metrics.returnBps = metrics.netPnl.div(input.initialCapital).mul(10_000);
  return metrics;
}
function toCsv(headers: readonly string[], rows: readonly Record<string, unknown>[]): string {
  const escape = (value: unknown): string => {
    if (value === null || value === undefined) return '';
    const text = String(value);
    return /[",\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
  };
  return (
    [
      headers.join(','),
      ...rows.map((row) => headers.map((header) => escape(row[header])).join(',')),
    ].join('\n') + '\n'
  );
}
function tradeRow(
  venue: string,
  base: string,
  trade: FundingCarryTradeResult,
): Record<string, unknown> {
  return {
    venue,
    base,
    entryTs: new Date(trade.entryTs).toISOString(),
    exitTs: new Date(trade.exitTs).toISOString(),
    baseQty: trade.baseQty.toFixed(),
    perpContracts: trade.perpContracts?.toFixed() ?? '',
    entrySpot: trade.entrySpot.toFixed(),
    exitSpot: trade.exitSpot.toFixed(),
    entryPerp: trade.entryPerp.toFixed(),
    exitPerp: trade.exitPerp.toFixed(),
    entryBasisBps: trade.entryBasisBps.toFixed(),
    exitBasisBps: trade.exitBasisBps.toFixed(),
    fundingPnl: trade.fundingPnl.toFixed(),
    spotPnl: trade.spotPnl.toFixed(),
    perpPnl: trade.perpPnl.toFixed(),
    fees: trade.fees.toFixed(),
    slippageCost: trade.slippageCost.toFixed(),
    liquidationPenalty: trade.liquidationPenalty.toFixed(),
    netPnl: trade.netPnl.toFixed(),
    returnBps: trade.returnBps.toFixed(),
    buyHoldPnl: trade.buyHoldPnl.toFixed(),
    netVsBuyHold: trade.netVsBuyHold.toFixed(),
    fundingSettlements: trade.fundingSettlements,
    missingFundingMarks: trade.missingFundingMarks,
    fundingDays: trade.fundingDays.toFixed(),
    maxMarginTopUp: trade.maxMarginTopUp.toFixed(),
    liquidated: trade.liquidated ? 1 : 0,
    forcedExit: trade.forcedExit ? 1 : 0,
    exitReason: trade.exitReason,
    valuationUnknown: trade.valuationUnknown ? 1 : 0,
    fillEvidence: trade.fillEvidence,
    depthVerified: trade.depthVerified ? 1 : 0,
    residualSpotQty: trade.residualSpotQty.toFixed(),
    residualPerpQty: trade.residualPerpQty.toFixed(),
  };
}
interface DepthBookRow {
  symbol: string;
  timestamp: number;
  at: number;
  bids: Array<{ price: Decimal; amount: Decimal }>;
  asks: Array<{ price: Decimal; amount: Decimal }>;
}

function parseDepthLevels(raw: string): Array<{ price: Decimal; amount: Decimal }> {
  const parsed = JSON.parse(raw) as unknown;
  if (!Array.isArray(parsed)) return [];
  return parsed.flatMap((entry) => {
    if (!Array.isArray(entry)) return [];
    const price = new Decimal(String(entry[0]));
    const amount = new Decimal(String(entry[1]));
    return price.gt(0) && amount.gt(0) ? [{ price, amount }] : [];
  });
}
async function main(): Promise<void> {
  const rawArgs = process.argv.slice(2);
  if (rawArgs.includes('--help') || rawArgs.includes('-h')) {
    console.log(
      [
        'Usage: npx tsx scripts/backtest-funding-carry.ts [options]',
        '  --data-dir data/backtests/strict-c-expanded',
        '  --out-dir data/backtests/funding-carry-audit-20261202',
        '  --market-metadata data/backtests/dislocation-markets.json',
        '  --venues gateio,bitget',
        '  --grid expanded|legacy',
        '  --test-days 36 --train-days 140 --sleeve-capital 100',
        '  --min-train-trades 2 --min-train-funding-settlements 30 --min-test-trades 10',
        '  --basis-db data/ticks/strict-g/basis.sqlite --basis-bases AKE,ARIA --basis-notional 20',
      ].join('\n'),
    );
    return;
  }
  const args = parseArgs(rawArgs);
  const datasets = await loadDatasets(args.dataDir, args.venues);
  if (datasets.length === 0) throw new Error(`no datasets under ${args.dataDir}`);
  const metadata = await loadMarketMetadata(args.marketMetadata);
  const windows = datasets
    .map((dataset) => ({ dataset, window: dataWindow(dataset) }))
    .filter(
      (entry): entry is { dataset: LoadedDataset; window: { start: number; end: number } } =>
        entry.window !== null,
    );
  const commonEnd = Math.min(...windows.map((entry) => entry.window.end));
  const commonStart = Math.max(...windows.map((entry) => entry.window.start));
  const testStart = commonEnd - args.testDays * DAY_MS;
  const grid = args.gridMode === 'legacy' ? LEGACY_GRID : DEFAULT_FUNDING_CARRY_GRID;
  const sleeveCapital = dec(args.sleeveCapital);
  const rows: Array<Record<string, unknown>> = [];
  const selected: Array<{
    dataset: LoadedDataset;
    train: FundingCarryRunResult;
    test: FundingCarryRunResult;
    continuous: FundingCarryRunResult;
    accountTest: FundingCarryRunResult | null;
    prepared: ReturnType<typeof prepareFundingCarryDataset>;
  }> = [];
  let fundingTimestampsValid = true;
  let contractUnitsVerified = true;
  const fundingAuditRows: Array<Record<string, unknown>> = [];
  const contractUnitRows: Array<Record<string, unknown>> = [];
  const dataFiles: string[] = [];

  for (const { dataset, window } of windows) {
    const venue = String(dataset.venue ?? '');
    const base = dataset.base;
    const metadataEntry = metadata.get(`${venue}:${dataset.spec.spotSymbol ?? `${base}/USDT`}`);
    const prepared = prepareFundingCarryDataset(dataset, {
      spotAmountStepOverride: metadataEntry?.amountStep ?? null,
    });
    const fundingValid = prepared.fundingValid;
    fundingTimestampsValid = fundingTimestampsValid && fundingValid;
    contractUnitsVerified = contractUnitsVerified && prepared.contractUnitIssues.length === 0;
    fundingAuditRows.push({
      venue,
      base,
      rawRows: prepared.fundingAudit.rawRows,
      normalizedRows: prepared.fundingAudit.normalizedRows,
      duplicateRows: prepared.fundingAudit.duplicateRows,
      conflictingRows: prepared.fundingAudit.conflictingRows,
      jitterRows: prepared.fundingAudit.jitterRows,
      maxJitterMs: prepared.fundingAudit.maxJitterMs,
      irregularGapRows: prepared.fundingAudit.irregularGapRows,
      declaredIntervalHours: prepared.fundingAudit.declaredIntervalHours?.toFixed() ?? '',
      observedIntervalHours: prepared.fundingAudit.observedIntervalHours?.toFixed() ?? '',
      intervals: prepared.fundingAudit.intervals
        .map((interval) => `${interval.hours}h:${interval.count}`)
        .join('|'),
      valid: fundingValid ? 1 : 0,
    });
    contractUnitRows.push({
      venue,
      base,
      datasetSpotAmountStep: dataset.spec.spotAmountStep ?? '',
      metadataSpotAmountStep: metadataEntry?.amountStep ?? '',
      effectiveSpotAmountStep: prepared.spec.spotAmountStep?.toFixed() ?? '',
      spotMinAmount: prepared.spec.spotMinAmount.toFixed(),
      perpAmountUnit: prepared.spec.perpAmountUnit,
      perpAmountStep: prepared.spec.perpAmountStep?.toFixed() ?? '',
      perpContractSize: prepared.spec.perpContractSize.toFixed(),
      perpMinAmountBase: prepared.spec.perpMinAmountBase.toFixed(),
      issues: prepared.contractUnitIssues.join('|'),
    });
    const trainStart = Math.max(window.start, testStart - args.trainDays * DAY_MS);
    if (testStart <= trainStart + 7 * DAY_MS) {
      rows.push({ venue, base, status: 'INSUFFICIENT_TRAIN_WINDOW' });
      continue;
    }
    try {
      const costs = publicCosts(dataset);
      const selection = selectFundingCarryParams({
        prepared,
        costs,
        windowStart: trainStart,
        windowEnd: testStart,
        sleeveCapital,
        grid,
        minTrades: args.minTrainTrades,
        minFundingSettlements: args.minTrainFundingSettlements,
        maintenanceMarginRateOverride: dataset.spec.maintenanceMarginRate ?? undefined,
      });
      if (selection === null) {
        rows.push({ venue, base, status: 'NO_TRAIN_EDGE', trainStart, testStart });
        continue;
      }
      const test = runFundingCarryBacktest({
        prepared,
        params: selection.params,
        costs,
        windowStart: testStart,
        windowEnd: commonEnd,
        sleeveCapital,
      });
      const continuous = runFundingCarryBacktest({
        prepared,
        params: selection.params,
        costs,
        windowStart: window.start,
        windowEnd: commonEnd,
        sleeveCapital,
      });
      const accountTest = runFundingCarryBacktest({
        prepared,
        params: selection.params,
        costs: accountCosts(dataset),
        windowStart: testStart,
        windowEnd: commonEnd,
        sleeveCapital,
      });
      selected.push({ dataset, train: selection.result, test, continuous, accountTest, prepared });
      rows.push({
        venue,
        base,
        status: 'SELECTED_ON_TRAIN_ONLY',
        dataStart: new Date(window.start).toISOString(),
        dataEnd: new Date(window.end).toISOString(),
        trainStart: new Date(trainStart).toISOString(),
        testStart: new Date(testStart).toISOString(),
        fundingIntervalHours: prepared.spec.perpFundingIntervalHours?.toFixed() ?? '',
        originalSpotAmountStep: dataset.spec.spotAmountStep ?? '',
        effectiveSpotAmountStep: prepared.spec.spotAmountStep?.toFixed() ?? '',
        contractUnitIssues: prepared.contractUnitIssues.join('|'),
        selectedParams: jsonSafe(selection.params),
        train: metricSummary(selection.result.metrics),
        test: metricSummary(test.metrics),
        continuous: metricSummary(continuous.metrics),
        accountFeeTest: accountTest ? metricSummary(accountTest.metrics) : null,
        skipped: selection.result.skipped,
      });
    } catch (error) {
      rows.push({ venue, base, status: 'ERROR', error: String(error) });
    }
  }

  const selectedTrainResults = selected.map((entry) => entry.train);
  const selectedTestResults = selected.map((entry) => entry.test);
  const selectedContinuousResults = selected.map((entry) => entry.continuous);
  const accountTestResults = selected
    .map((entry) => entry.accountTest)
    .filter((result): result is FundingCarryRunResult => result !== null);
  const totalCapital = sleeveCapital.mul(selected.length);
  const testCurve = portfolioCurve(selectedTestResults, totalCapital);
  const continuousCurve = portfolioCurve(selectedContinuousResults, totalCapital);
  const accountTestCurve = portfolioCurve(accountTestResults, totalCapital);
  const trainMetrics =
    selected.length > 0
      ? portfolioMetrics({
          results: selectedTrainResults,
          initialCapital: totalCapital,
          curve: portfolioCurve(selectedTrainResults, totalCapital),
        })
      : emptyFundingCarryMetrics(sleeveCapital);
  const testMetrics =
    selected.length > 0
      ? portfolioMetrics({
          results: selectedTestResults,
          initialCapital: totalCapital,
          curve: testCurve,
        })
      : emptyFundingCarryMetrics(sleeveCapital);
  const continuousMetrics =
    selected.length > 0
      ? portfolioMetrics({
          results: selectedContinuousResults,
          initialCapital: totalCapital,
          curve: continuousCurve,
        })
      : emptyFundingCarryMetrics(sleeveCapital);
  const accountTestMetrics =
    accountTestResults.length > 0
      ? portfolioMetrics({
          results: accountTestResults,
          initialCapital: totalCapital,
          curve: accountTestCurve,
        })
      : emptyFundingCarryMetrics(sleeveCapital);
  const assessment = assessFundingCarryResult({
    trainMetrics,
    testMetrics,
    continuousMetrics,
    minTradesPerSplit: args.minTestTrades,
    minFundingSettlementsPerSplit: 1,
    fundingTimestampsValid,
    contractUnitsVerified,
    depthVerified: false,
    privateFeesVerified: false,
    forwardValidated: false,
  });
  const strictSamplePass = trainMetrics.trades >= 50 && testMetrics.trades >= 50;
  const strictPass = assessment.strictPass && strictSamplePass;
  const strictReasons = [...assessment.reasons];
  if (!strictSamplePass) strictReasons.push('strict_50_trade_sample');
  const feeByBase = new Map<
    string,
    { spotFeeBps: string; perpFeeBps: string; perpContractSize: string }
  >();
  for (const dataset of datasets) {
    if (dataset.venue !== 'gateio') continue;
    feeByBase.set(dataset.base, {
      spotFeeBps: String(dataset.spec.spotTakerBps),
      perpFeeBps: String(dataset.spec.perpTakerBps),
      perpContractSize: String(dataset.spec.perpContractSize ?? 1),
    });
  }
  const forwardDepth = await auditBasisDepth({
    dbPath: args.basisDb,
    bases: args.basisBases,
    notional: args.basisNotional,
    feeByBase,
  });
  const outDir = resolve(args.outDir);
  const reportDir = resolve(args.reportDir);
  await mkdir(outDir, { recursive: true });
  await mkdir(reportDir, { recursive: true });
  for (const dataset of datasets) {
    const venue = String(dataset.venue);
    dataFiles.push(resolve(args.dataDir, 'raw', venue, `${dataset.base}.json`));
  }
  if (existsSync(args.marketMetadata)) dataFiles.push(resolve(args.marketMetadata));
  if (existsSync(args.basisDb)) dataFiles.push(resolve(args.basisDb));
  const manifest = dataManifest(dataFiles);
  const summary = {
    schemaVersion: 1,
    mode: 'FUNDING_CARRY_FORWARD_AUDIT_BACKTEST',
    researchOnly: true,
    simulationOnly: true,
    generatedAt: new Date().toISOString(),
    inputs: {
      dataDir: resolve(args.dataDir),
      marketMetadata: resolve(args.marketMetadata),
      basisDb: resolve(args.basisDb),
      venues: args.venues,
      gridMode: args.gridMode,
      testDays: args.testDays,
      trainDays: args.trainDays,
      sleeveCapital: sleeveCapital.toFixed(),
      minTrainTrades: args.minTrainTrades,
      minTrainFundingSettlements: args.minTrainFundingSettlements,
    },
    windows: {
      commonStart: new Date(commonStart).toISOString(),
      commonEnd: new Date(commonEnd).toISOString(),
      testStart: new Date(testStart).toISOString(),
    },
    universe: {
      datasets: datasets.length,
      selected: selected.length,
      noTrainEdge: rows.filter((row) => row.status === 'NO_TRAIN_EDGE').length,
      errors: rows.filter((row) => row.status === 'ERROR').length,
    },
    audit: {
      fundingTimestamps: {
        valid: fundingTimestampsValid,
        datasetsWithJitter: fundingAuditRows.filter((row) => Number(row.jitterRows) > 0).length,
        datasetsWithDuplicates: fundingAuditRows.filter((row) => Number(row.duplicateRows) > 0)
          .length,
        datasetsWithConflicts: fundingAuditRows.filter((row) => Number(row.conflictingRows) > 0)
          .length,
        maxJitterMs: Math.max(0, ...fundingAuditRows.map((row) => Number(row.maxJitterMs))),
        rows: fundingAuditRows,
      },
      contractUnits: {
        verified: contractUnitsVerified,
        issues: contractUnitRows.filter((row) => String(row.issues) !== ''),
        metadataOverrideCount: contractUnitRows.filter(
          (row) =>
            String(row.metadataSpotAmountStep) !== '' &&
            row.metadataSpotAmountStep !== row.datasetSpotAmountStep,
        ).length,
        rows: contractUnitRows,
      },
      fees: {
        primaryRegime: 'PUBLIC_CCXT',
        publicFeesUsedForStrictPass: true,
        accountFeeAssumption: {
          gateio: {
            spotBps: '2.97',
            perpBps: '2.97',
            source: 'docs/fee-rate-sources-2026-10-28.md',
          },
          bitget: {
            spotBps: '2',
            perpBps: '2',
            source: 'strict-c-backtest.ts ACCOUNT_FEE_ASSUMPTION',
          },
        },
        privateFeesVerified: false,
        note: 'Public taker fees from dataset metadata are used for the strict curve; account-tier rebates remain an unverified sensitivity scenario.',
      },
      depth: {
        historicalCandleDepth: 'UNKNOWN',
        historicalDepthVerified: false,
        forwardBasisAudit: forwardDepth,
      },
      exit: {
        trades: testMetrics.trades,
        forcedExits: testMetrics.forcedExits,
        liquidations: testMetrics.liquidations,
        residualSpotQty: testMetrics.residualSpotQty,
        residualPerpQty: testMetrics.residualPerpQty,
        terminalLiquidationComplete: testMetrics.terminalLiquidationComplete,
      },
      inventoryCash: {
        negativeCashEvents: testMetrics.negativeCashEvents + continuousMetrics.negativeCashEvents,
        terminalLiquidationComplete:
          testMetrics.terminalLiquidationComplete && continuousMetrics.terminalLiquidationComplete,
        residualSpotQty: testMetrics.residualSpotQty.plus(continuousMetrics.residualSpotQty),
        residualPerpQty: testMetrics.residualPerpQty.plus(continuousMetrics.residualPerpQty),
      },
    },
    portfolio: {
      publicFee: {
        selectedCount: selected.length,
        initialCapital: totalCapital.toFixed(),
        train: metricSummary(trainMetrics),
        test: metricSummary(testMetrics),
        continuous: metricSummary(continuousMetrics),
        accountFeeSensitivityTest: metricSummary(accountTestMetrics),
        testCurveFile: 'portfolio-test-curve.csv',
        continuousCurveFile: 'portfolio-continuous-curve.csv',
      },
    },
    gate: {
      strictPass,
      researchPass: assessment.researchPass,
      checks: assessment.checks,
      reasons: strictReasons,
      strictSamplePass,
    },
    results: rows,
    reproducibility: {
      dataManifestFile: 'data-manifest.json',
      manifest,
    },
  };
  const symbolRows = rows.map((row) => {
    const train = row.train as Record<string, unknown> | undefined;
    const test = row.test as Record<string, unknown> | undefined;
    return {
      venue: row.venue,
      base: row.base,
      status: row.status,
      trainTrades: train ? train.trades : '',
      trainNetPnl: train ? train.netPnl : '',
      testTrades: test ? test.trades : '',
      testNetPnl: test ? test.netPnl : '',
      testReturnBps: test ? test.returnBps : '',
      testBuyHoldPnl: test ? test.buyHoldPnl : '',
      testNetVsBuyHold: test ? test.netVsBuyHold : '',
      testMaxDrawdownBps: test ? test.maxDrawdownBps : '',
      testLiquidations: test ? test.liquidations : '',
      testForcedExits: test ? test.forcedExits : '',
      selectedParams: row.selectedParams ? JSON.stringify(row.selectedParams) : '',
    };
  });
  const tradeRows = selected.flatMap((entry) =>
    entry.test.trades.map((trade) =>
      tradeRow(String(entry.dataset.venue), entry.dataset.base, trade),
    ),
  );
  const curveRows = (curve: readonly FundingCarryEquityPoint[]) =>
    curve.map((point) => ({
      timestamp: new Date(point.timestamp).toISOString(),
      equity: point.equity.toFixed(),
      returnBps: point.returnBps.toFixed(),
      drawdownBps: point.drawdownBps.toFixed(),
      buyHoldEquity: point.buyHoldEquity.toFixed(),
      buyHoldReturnBps: point.buyHoldReturnBps.toFixed(),
    }));

  await writeFile(
    join(outDir, 'funding-carry-summary.json'),
    JSON.stringify(summary, null, 2),
    'utf8',
  );
  await writeFile(
    join(outDir, 'funding-timestamp-audit.csv'),
    toCsv(
      [
        'venue',
        'base',
        'rawRows',
        'normalizedRows',
        'duplicateRows',
        'conflictingRows',
        'jitterRows',
        'maxJitterMs',
        'irregularGapRows',
        'declaredIntervalHours',
        'observedIntervalHours',
        'intervals',
        'valid',
      ],
      fundingAuditRows,
    ),
    'utf8',
  );
  await writeFile(
    join(outDir, 'contract-unit-audit.csv'),
    toCsv(
      [
        'venue',
        'base',
        'datasetSpotAmountStep',
        'metadataSpotAmountStep',
        'effectiveSpotAmountStep',
        'spotMinAmount',
        'perpAmountUnit',
        'perpAmountStep',
        'perpContractSize',
        'perpMinAmountBase',
        'issues',
      ],
      contractUnitRows,
    ),
    'utf8',
  );
  await writeFile(
    join(outDir, 'symbol-results.csv'),
    toCsv(
      [
        'venue',
        'base',
        'status',
        'trainTrades',
        'trainNetPnl',
        'testTrades',
        'testNetPnl',
        'testReturnBps',
        'testBuyHoldPnl',
        'testNetVsBuyHold',
        'testMaxDrawdownBps',
        'testLiquidations',
        'testForcedExits',
        'selectedParams',
      ],
      symbolRows,
    ),
    'utf8',
  );
  await writeFile(
    join(outDir, 'selected-trades.csv'),
    toCsv(
      [
        'venue',
        'base',
        'entryTs',
        'exitTs',
        'baseQty',
        'perpContracts',
        'entrySpot',
        'exitSpot',
        'entryPerp',
        'exitPerp',
        'entryBasisBps',
        'exitBasisBps',
        'fundingPnl',
        'spotPnl',
        'perpPnl',
        'fees',
        'slippageCost',
        'liquidationPenalty',
        'netPnl',
        'returnBps',
        'buyHoldPnl',
        'netVsBuyHold',
        'fundingSettlements',
        'missingFundingMarks',
        'fundingDays',
        'maxMarginTopUp',
        'liquidated',
        'forcedExit',
        'exitReason',
        'valuationUnknown',
        'fillEvidence',
        'depthVerified',
        'residualSpotQty',
        'residualPerpQty',
      ],
      tradeRows,
    ),
    'utf8',
  );
  await writeFile(
    join(outDir, 'portfolio-test-curve.csv'),
    toCsv(
      ['timestamp', 'equity', 'returnBps', 'drawdownBps', 'buyHoldEquity', 'buyHoldReturnBps'],
      curveRows(testCurve),
    ),
    'utf8',
  );
  await writeFile(
    join(outDir, 'portfolio-continuous-curve.csv'),
    toCsv(
      ['timestamp', 'equity', 'returnBps', 'drawdownBps', 'buyHoldEquity', 'buyHoldReturnBps'],
      curveRows(continuousCurve),
    ),
    'utf8',
  );
  await writeFile(
    join(outDir, 'forward-depth-audit.json'),
    JSON.stringify(forwardDepth, null, 2),
    'utf8',
  );
  await writeFile(join(outDir, 'data-manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
  const report = [
    '# Funding Carry Forward Audit',
    '',
    `Generated: ${new Date().toISOString()}`,
    '',
    '## Verdict',
    '',
    `- strictPass: \`${strictPass}\``,
    `- researchPass: \`${assessment.researchPass}\``,
    `- selected symbols: ${selected.length} / ${datasets.length}`,
    `- public-fee test return: ${testMetrics.returnBps.toFixed(2)} bps (${testMetrics.netPnl.toFixed(4)} USDT)`,
    `- public-fee continuous return: ${continuousMetrics.returnBps.toFixed(2)} bps`,
    `- public-fee continuous max drawdown: ${continuousMetrics.maxDrawdownBps.toFixed(2)} bps`,
    `- public-fee test max drawdown: ${testMetrics.maxDrawdownBps.toFixed(2)} bps`,
    `- same-inventory buy-hold test PnL: ${testMetrics.buyHoldPnl.toFixed(4)} USDT`,
    `- net versus buy-hold: ${testMetrics.netVsBuyHold.toFixed(4)} USDT`,
    `- test liquidations: ${testMetrics.liquidations}; forced exits: ${testMetrics.forcedExits}`,
    `- terminal residual spot/perp: ${testMetrics.residualSpotQty.toFixed()} / ${testMetrics.residualPerpQty.toFixed()}`,
    '',
    '## Audit Findings',
    '',
    `- Funding rows: ${fundingAuditRows.reduce((sum, row) => sum + Number(row.rawRows), 0)} raw; ${fundingAuditRows.reduce((sum, row) => sum + Number(row.jitterRows), 0)} with sub-minute jitter; max jitter ${Math.max(0, ...fundingAuditRows.map((row) => Number(row.maxJitterMs)))} ms.`,
    `- Funding duplicate rows: ${fundingAuditRows.reduce((sum, row) => sum + Number(row.duplicateRows), 0)}; conflicting rows: ${fundingAuditRows.reduce((sum, row) => sum + Number(row.conflictingRows), 0)}.`,
    `- Spot amount-step metadata corrections: ${summary.audit.contractUnits.metadataOverrideCount} of ${datasets.length}.`,
    '- Historical candle depth is UNKNOWN; strictPass therefore cannot be true from this dataset alone.',
    `- Forward four-leg status: ${String((forwardDepth as Record<string, unknown>).status ?? 'UNKNOWN')} (capacity/diagnostic only, not a strategy return).`,
    '- Positive same-frame reversal samples are not opportunities; real exits require basis-lifecycle convergence/stop/max-hold/end-of-data liquidation.',
    '',
    '## Reproduce',
    '',
    '```powershell',
    'npx vitest run scripts/tests/funding-carry.test.ts',
    `npx tsx scripts/backtest-funding-carry.ts --data-dir data/backtests/strict-c-expanded --out-dir data/backtests/funding-carry-audit-20261202 --grid ${args.gridMode} --test-days 36 --train-days 140 --sleeve-capital 100`,
    'npx tsx scripts/backtest-basis-ws.ts --db data/ticks/strict-g/basis.sqlite --bases AKE,ARIA --notional-usd 20 --out data/backtests/funding-carry-audit-20261202/basis-lifecycle.json',
    '```',
  ].join('\n');
  await writeFile(join(reportDir, 'report.md'), report, 'utf8');

  console.log(
    JSON.stringify({
      outDir,
      datasets: datasets.length,
      selected: selected.length,
      testPnl: testMetrics.netPnl.toFixed(),
      testReturnBps: testMetrics.returnBps.toFixed(),
      maxDrawdownBps: testMetrics.maxDrawdownBps.toFixed(),
      researchPass: assessment.researchPass,
      strictPass,
    }),
  );
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

function quoteCapacity(levels: readonly { price: Decimal; amount: Decimal }[]): Decimal {
  return levels.reduce((sum, level) => sum.plus(level.price.mul(level.amount)), new Decimal(0));
}

function quantile(values: readonly number[], fraction: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((left, right) => left - right);
  const index = Math.min(
    sorted.length - 1,
    Math.max(0, Math.floor((sorted.length - 1) * fraction)),
  );
  return sorted[index] ?? null;
}
async function auditBasisDepth(input: {
  dbPath: string;
  bases: readonly string[];
  notional: string;
  feeByBase: Map<string, { spotFeeBps: string; perpFeeBps: string; perpContractSize: string }>;
}): Promise<Record<string, unknown>> {
  if (!existsSync(input.dbPath)) return { status: 'MISSING', path: input.dbPath };
  let database: DatabaseSync;
  try {
    database = new DatabaseSync(input.dbPath, { readOnly: true });
  } catch (error) {
    return { status: 'UNREADABLE', path: input.dbPath, error: String(error) };
  }
  try {
    const table = database
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='basis_books'")
      .get() as Record<string, unknown> | undefined;
    if (!table) return { status: 'NO_BASIS_TABLE', path: input.dbPath };
    const rows = database
      .prepare(
        'SELECT symbol, received_at, bids_json, asks_json FROM basis_books ORDER BY received_at, id',
      )
      .all() as Array<Record<string, unknown>>;
    const streams = new Map<string, DepthBookRow[]>();
    for (const row of rows) {
      const symbol = String(row.symbol);
      const base = symbol.split('/')[0]?.toUpperCase() ?? '';
      const contractSize = symbol.endsWith(':USDT')
        ? new Decimal(input.feeByBase.get(base)?.perpContractSize ?? '1')
        : new Decimal(1);
      const list = streams.get(symbol) ?? [];
      list.push({
        symbol,
        timestamp: Number(row.received_at),
        at: Number(row.received_at),
        bids: parseDepthLevels(String(row.bids_json)).map((level) => ({
          price: level.price,
          amount: level.amount.mul(contractSize),
        })),
        asks: parseDepthLevels(String(row.asks_json)).map((level) => ({
          price: level.price,
          amount: level.amount.mul(contractSize),
        })),
      });
      streams.set(symbol, list);
    }
    const notional = new Decimal(input.notional);
    const results: Array<Record<string, unknown>> = [];
    for (const base of input.bases) {
      const spot = streams.get(`${base}/USDT`) ?? [];
      const perp = streams.get(`${base}/USDT:USDT`) ?? [];
      const fees = input.feeByBase.get(base) ?? {
        spotFeeBps: '20',
        perpFeeBps: '7.5',
        perpContractSize: '1',
      };
      if (spot.length === 0 || perp.length === 0) {
        results.push({
          base,
          status: 'MISSING_STREAMS',
          spotBooks: spot.length,
          perpBooks: perp.length,
        });
        continue;
      }
      const pairedRows: Array<{ at: number; spot: DepthBookRow; perp: DepthBookRow }> = [];
      const maxNotionals: number[] = [];
      const netBps: number[] = [];
      let pass20 = 0;
      let pass50 = 0;
      let pass100 = 0;
      let positiveAfterFees = 0;
      let perpIndex = 0;
      for (const spotBook of spot) {
        while (perpIndex + 1 < perp.length && perp[perpIndex + 1]!.at <= spotBook.at)
          perpIndex += 1;
        let candidate: DepthBookRow | null = null;
        for (const offset of [0, -1, 1]) {
          const row = perp[perpIndex + offset];
          if (row && Math.abs(row.at - spotBook.at) <= 1000) {
            candidate = row;
            break;
          }
        }
        if (!candidate) continue;
        pairedRows.push({ at: spotBook.at, spot: spotBook, perp: candidate });
        const maxNotional = Decimal.min(
          quoteCapacity(spotBook.asks),
          quoteCapacity(candidate.bids),
          quoteCapacity(spotBook.bids),
          quoteCapacity(candidate.asks),
        );
        maxNotionals.push(maxNotional.toNumber());
        if (maxNotional.gte('20')) pass20 += 1;
        if (maxNotional.gte('50')) pass50 += 1;
        if (maxNotional.gte('100')) pass100 += 1;
      }
      for (let index = 0; index < pairedRows.length; index += 1) {
        const entry = pairedRows[index]!;
        let exitIndex = index + 1;
        while (exitIndex < pairedRows.length && pairedRows[exitIndex]!.at < entry.at + 250) {
          exitIndex += 1;
        }
        if (exitIndex >= pairedRows.length) continue;
        const exit = pairedRows[exitIndex]!;
        if (exit.at - entry.at > 2000) continue;
        const spotBid = entry.spot.bids[0]?.price;
        const spotAsk = entry.spot.asks[0]?.price;
        if (!spotBid || !spotAsk) continue;
        const spotMid = spotBid.plus(spotAsk).div(2);
        const targetBase = notional.div(spotMid);
        const fourLegs = executeFundingCarryFourLegs({
          entrySpotBook: entry.spot,
          entryPerpBook: entry.perp,
          exitSpotBook: exit.spot,
          exitPerpBook: exit.perp,
          baseQty: targetBase,
          spotFeeBps: fees.spotFeeBps,
          perpFeeBps: fees.perpFeeBps,
        });
        if (!fourLegs.complete) continue;
        const bps = fourLegs.netPnl.div(notional).mul(10_000).toNumber();
        netBps.push(bps);
        if (bps > 0) positiveAfterFees += 1;
      }
      const paired = pairedRows.length;
      results.push({
        base,
        status: paired >= 60 ? 'OBSERVED' : 'INSUFFICIENT_SAMPLE',
        spotBooks: spot.length,
        perpBooks: perp.length,
        pairedSnapshots: paired,
        firstAt: new Date(Math.min(spot[0]!.at, perp[0]!.at)).toISOString(),
        lastAt: new Date(
          Math.max(spot[spot.length - 1]!.at, perp[perp.length - 1]!.at),
        ).toISOString(),
        durationMinutes:
          (Math.max(spot[spot.length - 1]!.at, perp[perp.length - 1]!.at) -
            Math.min(spot[0]!.at, perp[0]!.at)) /
          60_000,
        depthPassCounts: { usd20: pass20, usd50: pass50, usd100: pass100 },
        maxFourLegNotionalUsd: {
          min: quantile(maxNotionals, 0),
          p10: quantile(maxNotionals, 0.1),
          median: quantile(maxNotionals, 0.5),
          p90: quantile(maxNotionals, 0.9),
          max: quantile(maxNotionals, 1),
        },
        sameFrameDiagnosticNetBps: {
          notional: input.notional,
          samples: netBps.length,
          min: quantile(netBps, 0),
          p10: quantile(netBps, 0.1),
          median: quantile(netBps, 0.5),
          p90: quantile(netBps, 0.9),
          max: quantile(netBps, 1),
          diagnosticPositiveSamples: positiveAfterFees,
          actionablePositiveSamples: 0,
        },
      });
    }
    return {
      status: 'READ_ONLY_FORWARD_DEPTH_CAPACITY_DIAGNOSTIC',
      path: input.dbPath,
      generatedAt: new Date().toISOString(),
      diagnosticOnly: true,
      notStrategyReturn: true,
      notTradeSignal: true,
      contractSizeApplied: true,
      note: 'Capacity/diagnostic only: entry spot ask and perp bid, then a fixed 250 ms reversal on spot bid and perp ask. It is not an executable strategy return and any positive same-frame sample is not an opportunity. Real exits must be replayed through scripts/lib/basis-lifecycle.ts / scripts/backtest-basis-ws.ts with convergence, stop-loss, max-hold or end-of-data liquidation.',
      recommendedReplay:
        'npx tsx scripts/backtest-basis-ws.ts --db data/ticks/strict-g/basis.sqlite --bases AKE,ARIA --out data/backtests/funding-carry-audit-20261202/basis-lifecycle.json',
      results,
    };
  } finally {
    database.close();
  }
}

function dataManifest(
  files: readonly string[],
): Array<{ path: string; bytes: number; sha256: string }> {
  return files.map((path) => {
    const buffer = readFileSync(path);
    return {
      path,
      bytes: buffer.byteLength,
      sha256: createHash('sha256').update(buffer).digest('hex'),
    };
  });
}
