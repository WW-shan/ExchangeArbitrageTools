import { readdir, readFile, mkdir, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DAY_MS, iso, type StrictCDataset, type VenueId } from './strict-c-lib.js';
import {
  runSymbolBacktest,
  selectBestParams,
  type BacktestResult,
  type CostModel,
  type ParameterGrid,
  type StrategyParams,
  type TradeResult,
} from './strict-c-strategy.js';

const DEFAULT_DATA_DIR = 'data/backtests/strict-c';
const DEFAULT_REPORT_DIR = '.audit-tmp';

interface BacktestArgs {
  dataDir: string;
  reportDir: string;
  testDays: number;
  trainDays: number;
  sleeveCapital: number;
  minTrainTrades: number;
  venues: VenueId[];
}

function argValue(args: readonly string[], name: string, fallback: string): string {
  const index = args.indexOf(name);
  const value = index >= 0 ? args[index + 1] : undefined;
  return value && !value.startsWith('--') ? value : fallback;
}

function numericArg(args: readonly string[], name: string, fallback: number): number {
  const parsed = Number(argValue(args, name, String(fallback)));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function parseBacktestArgs(args: readonly string[]): BacktestArgs | null {
  if (args.includes('--help') || args.includes('-h')) return null;
  const venues = argValue(args, '--venues', 'gateio,bitget')
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter((item): item is VenueId => item === 'gateio' || item === 'bitget');
  return {
    dataDir: argValue(args, '--data-dir', DEFAULT_DATA_DIR),
    reportDir: argValue(args, '--report-dir', DEFAULT_REPORT_DIR),
    testDays: numericArg(args, '--test-days', 36),
    trainDays: numericArg(args, '--train-days', 140),
    sleeveCapital: numericArg(args, '--sleeve-capital', 100),
    minTrainTrades: Math.max(1, Math.floor(numericArg(args, '--min-train-trades', 2))),
    venues: venues.length > 0 ? venues : ['gateio', 'bitget'],
  };
}

const GRID: ParameterGrid = {
  lookbackSettlements: [3, 7, 14],
  entryAprPercent: [0, 10, 20],
  exitAprPercent: [-100, 0],
  minHoldHours: [7 * 24, 14 * 24, 30 * 24],
  maxHoldHours: [30 * 24, 60 * 24, 90 * 24],
  minEntryBasisBps: [-100, 0, 20],
};

const ACCOUNT_FEE_ASSUMPTION: Record<VenueId, CostModel> = {
  gateio: { spotFeeBps: 2.97, perpFeeBps: 2.97, slippageBpsPerLeg: 2 },
  bitget: { spotFeeBps: 2, perpFeeBps: 2, slippageBpsPerLeg: 2 },
};

function publicCosts(dataset: StrictCDataset): CostModel {
  return {
    spotFeeBps: dataset.spec.spotTakerBps,
    perpFeeBps: dataset.spec.perpTakerBps,
    slippageBpsPerLeg: 2,
  };
}

function datasetDataWindow(dataset: StrictCDataset): { start: number; end: number } | null {
  const starts = [
    dataset.coverage.fundingStart,
    dataset.coverage.spotStart,
    dataset.coverage.markStart,
  ].filter((value): value is number => value !== null);
  const ends = [
    dataset.coverage.fundingEnd,
    dataset.coverage.spotEnd,
    dataset.coverage.markEnd,
  ].filter((value): value is number => value !== null);
  if (starts.length === 0 || ends.length === 0) return null;
  const start = Math.max(...starts);
  const end = Math.min(...ends);
  if (end - start < 30 * DAY_MS) return null;
  return { start, end };
}

function dataQuality(dataset: StrictCDataset): string[] {
  const issues: string[] = [];
  if (
    dataset.coverage.fundingCoverageRatio !== null &&
    dataset.coverage.fundingCoverageRatio < 0.9
  ) {
    issues.push(`funding_coverage_${(dataset.coverage.fundingCoverageRatio * 100).toFixed(1)}pct`);
  }
  if (dataset.coverage.spotCoverageRatio !== null && dataset.coverage.spotCoverageRatio < 0.9) {
    issues.push(`spot_coverage_${(dataset.coverage.spotCoverageRatio * 100).toFixed(1)}pct`);
  }
  if (dataset.coverage.markCoverageRatio !== null && dataset.coverage.markCoverageRatio < 0.9) {
    issues.push(`mark_coverage_${(dataset.coverage.markCoverageRatio * 100).toFixed(1)}pct`);
  }
  if (!dataset.spec.perpFundingIntervalHours) {
    issues.push('funding_interval_unknown');
  }
  return issues;
}

function sumMetric(
  results: readonly BacktestResult[],
  key: keyof BacktestResult['metrics'],
): number {
  return results.reduce((sum, result) => {
    const value = result.metrics[key];
    return typeof value === 'number' && Number.isFinite(value) ? sum + value : sum;
  }, 0);
}

function portfolioCurve(
  results: readonly BacktestResult[],
  sleeveCapital: number,
): Array<{ timestamp: number; equity: number; returnBps: number }> {
  if (results.length === 0) return [];
  const timestamps = [
    ...new Set(results.flatMap((result) => result.dailyEquity.map((point) => point.timestamp))),
  ].sort((left, right) => left - right);
  return timestamps.map((timestamp) => {
    let equity = 0;
    for (const result of results) {
      const point = result.dailyEquity.find((item) => item.timestamp === timestamp);
      equity += point ? point.equity : sleeveCapital;
    }
    const capital = results.length * sleeveCapital;
    return { timestamp, equity, returnBps: (equity / capital - 1) * 10_000 };
  });
}

function maxDrawdownBps(curve: readonly { equity: number }[]): number {
  let peak = Number.NEGATIVE_INFINITY;
  let max = 0;
  for (const point of curve) {
    if (point.equity > peak) peak = point.equity;
    if (peak > 0) max = Math.max(max, ((peak - point.equity) / peak) * 10_000);
  }
  return max;
}

function dailySharpe(curve: readonly { equity: number }[]): number | null {
  if (curve.length < 3) return null;
  const returns: number[] = [];
  for (let index = 1; index < curve.length; index += 1) {
    const previous = curve[index - 1]?.equity ?? 0;
    const current = curve[index]?.equity ?? previous;
    if (previous > 0) returns.push(current / previous - 1);
  }
  if (returns.length < 2) return null;
  const mean = returns.reduce((sum, value) => sum + value, 0) / returns.length;
  const variance =
    returns.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (returns.length - 1);
  const std = Math.sqrt(Math.max(0, variance));
  return std > 0 ? (mean / std) * Math.sqrt(365) : null;
}

interface SymbolResultRow {
  venue: VenueId;
  base: string;
  status: string;
  dataStart: string | null;
  dataEnd: string | null;
  trainStart: string | null;
  testStart: string | null;
  fundingIntervalHours: number | null;
  publicSpotFeeBps: number;
  publicPerpFeeBps: number;
  trainTrades: number;
  trainReturnBps: number;
  testTrades: number;
  testReturnBps: number;
  testFundingPnl: number;
  testFees: number;
  testSharpe: number | null;
  testMaxDrawdownBps: number;
  testLiquidations: number;
  testForcedExits: number;
  selectedParams: StrategyParams | null;
  dataIssues: string[];
  error: string | null;
}

function tradeRows(result: BacktestResult): Array<Record<string, string | number>> {
  return result.trades.map((trade: TradeResult) => ({
    venue: result.dataset.venue,
    base: result.dataset.base,
    entryTs: iso(trade.entryTs) ?? '',
    exitTs: iso(trade.exitTs) ?? '',
    baseQty: trade.baseQty,
    entrySpot: trade.entrySpot,
    exitSpot: trade.exitSpot,
    entryPerp: trade.entryPerp,
    exitPerp: trade.exitPerp,
    entryBasisBps: trade.entryBasisBps,
    exitBasisBps: trade.exitBasisBps,
    fundingPnl: trade.fundingPnl,
    spotPnl: trade.spotPnl,
    perpPnl: trade.perpPnl,
    fees: trade.fees,
    netPnl: trade.netPnl,
    returnBps: trade.returnBps,
    fundingSettlements: trade.fundingSettlements,
    fundingDays: trade.fundingDays,
    maxMarginTopUp: trade.maxMarginTopUp,
    liquidated: trade.liquidated ? 1 : 0,
    forcedExit: trade.forcedExit ? 1 : 0,
    missingFundingCandles: trade.missingFundingCandles,
  }));
}

async function loadDatasets(
  dataDir: string,
  venues: readonly VenueId[],
): Promise<StrictCDataset[]> {
  const datasets: StrictCDataset[] = [];
  for (const venue of venues) {
    const directory = join(dataDir, 'raw', venue);
    if (!existsSync(directory)) continue;
    const files = (await readdir(directory)).filter((file) => file.endsWith('.json'));
    for (const file of files) {
      try {
        const dataset = JSON.parse(await readFile(join(directory, file), 'utf8')) as StrictCDataset;
        if (dataset.schemaVersion === 1) datasets.push(dataset);
      } catch {
        // malformed collection file is reported through its absence from the result table
      }
    }
  }
  return datasets.sort(
    (left, right) => left.venue.localeCompare(right.venue) || left.base.localeCompare(right.base),
  );
}

export async function runBacktest(args: BacktestArgs): Promise<{
  summary: Record<string, unknown>;
  rows: SymbolResultRow[];
  selected: BacktestResult[];
  all: BacktestResult[];
}> {
  const datasets = await loadDatasets(args.dataDir, args.venues);
  const rows: SymbolResultRow[] = [];
  const selected: BacktestResult[] = [];
  const all: BacktestResult[] = [];
  const dataEnd = datasets
    .map((dataset) => datasetDataWindow(dataset)?.end ?? null)
    .filter((value): value is number => value !== null);
  const end = dataEnd.length === 0 ? Date.now() : Math.min(...dataEnd);
  const commonTestStart = end - args.testDays * DAY_MS;
  for (const dataset of datasets) {
    const window = datasetDataWindow(dataset);
    if (!window) {
      rows.push({
        venue: dataset.venue,
        base: dataset.base,
        status: 'INSUFFICIENT_DATA_WINDOW',
        dataStart: iso(dataset.coverage.fundingStart),
        dataEnd: iso(dataset.coverage.fundingEnd),
        trainStart: null,
        testStart: iso(commonTestStart),
        fundingIntervalHours: dataset.coverage.fundingIntervalHours,
        publicSpotFeeBps: dataset.spec.spotTakerBps,
        publicPerpFeeBps: dataset.spec.perpTakerBps,
        trainTrades: 0,
        trainReturnBps: 0,
        testTrades: 0,
        testReturnBps: 0,
        testFundingPnl: 0,
        testFees: 0,
        testSharpe: null,
        testMaxDrawdownBps: 0,
        testLiquidations: 0,
        testForcedExits: 0,
        selectedParams: null,
        dataIssues: dataQuality(dataset),
        error: 'data window shorter than 30 days',
      });
      continue;
    }
    const issues = dataQuality(dataset);
    const testStart = commonTestStart;
    const trainStart = Math.max(window.start, testStart - args.trainDays * DAY_MS);
    if (testStart <= trainStart + 7 * DAY_MS) {
      rows.push({
        venue: dataset.venue,
        base: dataset.base,
        status: 'INSUFFICIENT_TRAIN_WINDOW',
        dataStart: iso(window.start),
        dataEnd: iso(window.end),
        trainStart: iso(trainStart),
        testStart: iso(testStart),
        fundingIntervalHours: dataset.coverage.fundingIntervalHours,
        publicSpotFeeBps: dataset.spec.spotTakerBps,
        publicPerpFeeBps: dataset.spec.perpTakerBps,
        trainTrades: 0,
        trainReturnBps: 0,
        testTrades: 0,
        testReturnBps: 0,
        testFundingPnl: 0,
        testFees: 0,
        testSharpe: null,
        testMaxDrawdownBps: 0,
        testLiquidations: 0,
        testForcedExits: 0,
        selectedParams: null,
        dataIssues: issues,
        error: 'train window too short',
      });
      continue;
    }
    const costs = publicCosts(dataset);
    const best = selectBestParams({
      dataset,
      costs,
      windowStart: trainStart,
      windowEnd: testStart - 1,
      sleeveCapital: args.sleeveCapital,
      grid: GRID,
      minTrades: args.minTrainTrades,
      minFundingSettlements: 30,
    });
    if (!best) {
      rows.push({
        venue: dataset.venue,
        base: dataset.base,
        status: 'NO_TRAIN_EDGE',
        dataStart: iso(window.start),
        dataEnd: iso(window.end),
        trainStart: iso(trainStart),
        testStart: iso(testStart),
        fundingIntervalHours: dataset.coverage.fundingIntervalHours,
        publicSpotFeeBps: dataset.spec.spotTakerBps,
        publicPerpFeeBps: dataset.spec.perpTakerBps,
        trainTrades: 0,
        trainReturnBps: 0,
        testTrades: 0,
        testReturnBps: 0,
        testFundingPnl: 0,
        testFees: 0,
        testSharpe: null,
        testMaxDrawdownBps: 0,
        testLiquidations: 0,
        testForcedExits: 0,
        selectedParams: null,
        dataIssues: issues,
        error: null,
      });
      continue;
    }
    const testResult = runSymbolBacktest({
      dataset,
      params: best.params,
      costs,
      windowStart: testStart,
      windowEnd: window.end,
      sleeveCapital: args.sleeveCapital,
    });
    all.push(testResult);
    selected.push(testResult);
    rows.push({
      venue: dataset.venue,
      base: dataset.base,
      status: issues.length > 0 ? 'SELECTED_WITH_DATA_WARNINGS' : 'SELECTED',
      dataStart: iso(window.start),
      dataEnd: iso(window.end),
      trainStart: iso(trainStart),
      testStart: iso(testStart),
      fundingIntervalHours: dataset.coverage.fundingIntervalHours,
      publicSpotFeeBps: dataset.spec.spotTakerBps,
      publicPerpFeeBps: dataset.spec.perpTakerBps,
      trainTrades: best.result.metrics.trades,
      trainReturnBps: best.result.metrics.returnBps,
      testTrades: testResult.metrics.trades,
      testReturnBps: testResult.metrics.returnBps,
      testFundingPnl: testResult.metrics.fundingPnl,
      testFees: testResult.metrics.fees,
      testSharpe: testResult.metrics.sharpe,
      testMaxDrawdownBps: testResult.metrics.maxDrawdownBps,
      testLiquidations: testResult.metrics.liquidations,
      testForcedExits: testResult.metrics.forcedExits,
      selectedParams: best.params,
      dataIssues: issues,
      error: null,
    });
  }

  const selectedCurve = portfolioCurve(selected, args.sleeveCapital);
  const allCurve = portfolioCurve(all, args.sleeveCapital);
  const selectedReturnBps =
    selectedCurve.length > 0 ? selectedCurve[selectedCurve.length - 1]!.returnBps : 0;
  const selectedSharpe = dailySharpe(selectedCurve);
  const selectedDrawdownBps = maxDrawdownBps(selectedCurve);
  const testTrades = selected.reduce((sum, result) => sum + result.metrics.trades, 0);
  const strictPass =
    selected.length >= 3 &&
    selectedReturnBps > 0 &&
    selectedSharpe !== null &&
    selectedSharpe > 0 &&
    selectedDrawdownBps < 1_500 &&
    testTrades >= 10 &&
    selected.every((result) => result.metrics.liquidations === 0) &&
    selected.every((result) => result.metrics.missingFundingCandles === 0);
  const summary = {
    mode: 'STRICT_C_SPOT_PERP_FUNDING_CARRY_BACKTEST',
    generatedAt: new Date().toISOString(),
    dataDir: resolve(args.dataDir),
    window: {
      testStart: iso(commonTestStart),
      testEnd: iso(end),
      testDays: args.testDays,
      trainDays: args.trainDays,
    },
    universe: {
      datasets: datasets.length,
      selectedSymbols: selected.length,
      noTrainEdge: rows.filter((row) => row.status === 'NO_TRAIN_EDGE').length,
      insufficientData: rows.filter((row) => row.status.startsWith('INSUFFICIENT')).length,
    },
    costModel: {
      publicStrict: 'venue public taker fees from market metadata plus 2 bps slippage per leg',
      accountFeeAssumption: ACCOUNT_FEE_ASSUMPTION,
      note: 'Account-fee scenario is a historical assumption, not proof of current private rates; strict pass uses public fees only.',
    },
    publicFeePortfolio: {
      selectedSymbols: selected.length,
      testTrades,
      testReturnBps: selectedReturnBps,
      testReturnPercent: selectedReturnBps / 100,
      testSharpe: selectedSharpe,
      testMaxDrawdownBps: selectedDrawdownBps,
      fundingPnl: sumMetric(selected, 'fundingPnl'),
      spotPnl: sumMetric(selected, 'spotPnl'),
      perpPnl: sumMetric(selected, 'perpPnl'),
      fees: sumMetric(selected, 'fees'),
      liquidations: sumMetric(selected, 'liquidations'),
      forcedExits: sumMetric(selected, 'forcedExits'),
      strictPass,
    },
    allUniversePortfolio: {
      symbols: all.length,
      testReturnBps: allCurve.length > 0 ? allCurve[allCurve.length - 1]!.returnBps : 0,
      testSharpe: dailySharpe(allCurve),
      testMaxDrawdownBps: maxDrawdownBps(allCurve),
    },
    strictGate: {
      selectedSymbolsAtLeast3: selected.length >= 3,
      publicFeeTestReturnPositive: selectedReturnBps > 0,
      sharpePositive: selectedSharpe !== null && selectedSharpe > 0,
      drawdownBelow15Pct: selectedDrawdownBps < 1_500,
      atLeast10TestTrades: testTrades >= 10,
      noLiquidations: selected.every((result) => result.metrics.liquidations === 0),
      noMissingFundingCandles: selected.every(
        (result) => result.metrics.missingFundingCandles === 0,
      ),
      strictPass,
    },
    unknowns: {
      borrow:
        'UNKNOWN - strict direction is spot long + perp short and requires no spot borrow; reverse direction is excluded.',
      privateFees:
        'UNKNOWN - public market fees used for strict pass; account-fee assumption reported separately.',
      transfer: 'UNKNOWN - same-venue spot/perp only; no cross-venue transfer assumed.',
      liquidation:
        'Modeled from 1h mark-price highs with 0.5% liquidation penalty; intra-hour spikes can be worse.',
    },
    dataNotes: [
      'Funding PnL uses the realized funding rate history and mark price at each settlement.',
      'Entry decisions use trailing funding only; test parameters are frozen from the training window.',
      'Public 1h OHLCV and mark OHLCV are used because historical order-book depth is unavailable; 2 bps per-leg slippage is an explicit assumption.',
      'Gate funding history is about 180 days; Bitget funding history is about 90 days; the common out-of-sample test window is shorter than both.',
    ],
  };
  return { summary, rows, selected, all };
}

function csvEscape(value: unknown): string {
  const text = value === null || value === undefined ? '' : String(value);
  return /[",\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

function toCsv(rows: readonly Record<string, unknown>[], headers: readonly string[]): string {
  return (
    [
      headers.join(','),
      ...rows.map((row) => headers.map((header) => csvEscape(row[header])).join(',')),
    ].join('\n') + '\n'
  );
}

function reportMarkdown(
  summary: Record<string, unknown>,
  rows: readonly SymbolResultRow[],
): string {
  const portfolio = summary['publicFeePortfolio'] as Record<string, unknown>;
  const gate = summary['strictGate'] as Record<string, unknown>;
  const top = [...rows]
    .filter((row) => row.testTrades > 0)
    .sort((left, right) => right.testReturnBps - left.testReturnBps)
    .slice(0, 15);
  return (
    `# Strict-C Spot/Perp Funding Carry Research\n\n` +
    `Generated: ${summary['generatedAt']}\n\n` +
    `## Public-fee result\n\n` +
    `- Selected symbols: ${portfolio['selectedSymbols']}\n` +
    `- Test trades: ${portfolio['testTrades']}\n` +
    `- Test return: ${Number(portfolio['testReturnBps']).toFixed(2)} bps (${Number(portfolio['testReturnPercent']).toFixed(4)}%)\n` +
    `- Test Sharpe: ${portfolio['testSharpe'] === null ? 'n/a' : Number(portfolio['testSharpe']).toFixed(2)}\n` +
    `- Test max drawdown: ${Number(portfolio['testMaxDrawdownBps']).toFixed(2)} bps\n` +
    `- Funding PnL: ${Number(portfolio['fundingPnl']).toFixed(4)} USDT\n` +
    `- Fees: ${Number(portfolio['fees']).toFixed(4)} USDT\n` +
    `- Liquidations: ${portfolio['liquidations']}\n` +
    `- Strict pass: ${gate['strictPass']}\n\n` +
    `## Top test symbols\n\n` +
    `| Venue | Base | Test trades | Test return bps | Sharpe | Max DD bps | Status |\n` +
    `|---|---|---:|---:|---:|---:|---|\n` +
    top
      .map(
        (row) =>
          `| ${row.venue} | ${row.base} | ${row.testTrades} | ${row.testReturnBps.toFixed(2)} | ${row.testSharpe === null ? 'n/a' : row.testSharpe.toFixed(2)} | ${row.testMaxDrawdownBps.toFixed(2)} | ${row.status} |`,
      )
      .join('\n') +
    `\n\n## Interpretation\n\n` +
    `This is a same-venue cash-and-carry research backtest. It assumes spot long plus perpetual short, no spot borrow, public taker fees, 2 bps slippage per leg, 2x perpetual leverage and a 30% spot-notional reserve. Reverse funding (spot short plus perp long) is excluded because spot borrow is UNKNOWN. A positive strict result would still require live fee verification, order-book depth checks, margin operations and a read-only soak before any production use.\n`
  );
}

async function main(): Promise<void> {
  const args = parseBacktestArgs(process.argv.slice(2));
  if (!args) {
    console.log(
      'Usage: npx tsx scripts/strict-c-backtest.ts [--data-dir data/backtests/strict-c] [--test-days 36] [--train-days 140] [--sleeve-capital 100]',
    );
    return;
  }
  const { summary, rows, selected } = await runBacktest(args);
  const reportDir = args.reportDir;
  await mkdir(reportDir, { recursive: true });
  await mkdir(args.dataDir, { recursive: true });
  await writeFile(join(reportDir, 'strict-c.json'), JSON.stringify(summary, null, 2), 'utf8');
  await writeFile(
    join(args.dataDir, 'backtest-summary.json'),
    JSON.stringify(summary, null, 2),
    'utf8',
  );
  const resultRows: Record<string, unknown>[] = rows.map((row) => ({
    ...row,
    selectedParams: row.selectedParams ? JSON.stringify(row.selectedParams) : '',
  }));
  await writeFile(
    join(args.dataDir, 'symbol-results.csv'),
    toCsv(resultRows, [
      'venue',
      'base',
      'status',
      'dataStart',
      'dataEnd',
      'trainStart',
      'testStart',
      'fundingIntervalHours',
      'publicSpotFeeBps',
      'publicPerpFeeBps',
      'trainTrades',
      'trainReturnBps',
      'testTrades',
      'testReturnBps',
      'testFundingPnl',
      'testFees',
      'testSharpe',
      'testMaxDrawdownBps',
      'testLiquidations',
      'testForcedExits',
      'selectedParams',
      'dataIssues',
      'error',
    ]),
    'utf8',
  );
  const trades = selected.flatMap((result) => tradeRows(result));
  await writeFile(
    join(args.dataDir, 'selected-trades.csv'),
    toCsv(trades, [
      'venue',
      'base',
      'entryTs',
      'exitTs',
      'baseQty',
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
      'netPnl',
      'returnBps',
      'fundingSettlements',
      'fundingDays',
      'maxMarginTopUp',
      'liquidated',
      'forcedExit',
      'missingFundingCandles',
    ]),
    'utf8',
  );
  const curve = portfolioCurve(selected, args.sleeveCapital).map((point) => ({
    timestamp: iso(point.timestamp) ?? '',
    equity: point.equity,
    returnBps: point.returnBps,
  }));
  await writeFile(
    join(args.dataDir, 'portfolio-test-curve.csv'),
    toCsv(curve, ['timestamp', 'equity', 'returnBps']),
    'utf8',
  );
  await writeFile(join(args.dataDir, 'report.md'), reportMarkdown(summary, rows), 'utf8');
  const portfolio = summary['publicFeePortfolio'] as Record<string, unknown>;
  console.log(
    `[strict-c] datasets=${rows.length} selected=${portfolio['selectedSymbols']} trades=${portfolio['testTrades']}`,
  );
  console.log(
    `[strict-c] test return=${Number(portfolio['testReturnBps']).toFixed(2)} bps sharpe=${portfolio['testSharpe'] === null ? 'n/a' : Number(portfolio['testSharpe']).toFixed(2)} maxDD=${Number(portfolio['testMaxDrawdownBps']).toFixed(2)} bps`,
  );
  console.log(`[strict-c] strictPass=${portfolio['strictPass']}`);
  console.log(`[strict-c] summary=${resolve(reportDir, 'strict-c.json')}`);
}

const invokedDirectly = process.argv[1]?.replaceAll('\\', '/').endsWith('/strict-c-backtest.ts');
if (invokedDirectly) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
