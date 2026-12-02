import { readdirSync, readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  parameterCombinations,
  runSymbolBacktest,
  type BacktestResult,
  type CostModel,
  type ParameterGrid,
  type StrategyParams,
} from './strict-c-strategy.js';
import { DAY_MS, iso, type StrictCDataset, type VenueId } from './strict-c-lib.js';

function arg(name: string, fallback: string): string {
  const index = process.argv.indexOf(name);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1]! : fallback;
}

function durationDays(value: string, label: string): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) throw new Error(`${label} must be positive`);
  return parsed;
}

function bounds(dataset: StrictCDataset): { start: number; end: number } | null {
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
  if (starts.length !== 3 || ends.length !== 3) return null;
  const start = Math.max(...starts);
  const end = Math.min(...ends);
  return end > start ? { start, end } : null;
}

function metrics(result: BacktestResult): Record<string, unknown> {
  const equity = result.dailyEquity.map((point) => ({
    timestamp: point.timestamp,
    at: iso(point.timestamp),
    equity: point.equity,
    returnBps: point.returnBps,
  }));
  return {
    venue: result.dataset.venue,
    base: result.dataset.base,
    params: result.params,
    windowStart: iso(result.windowStart),
    windowEnd: iso(result.windowEnd),
    metrics: result.metrics,
    equity,
    tradeDetails: result.trades,
    orders: result.metrics.trades,
  };
}

function main(): void {
  const dataDir = arg('--data-dir', 'data/backtests/strict-c-expanded');
  const outputPath = resolve(arg('--out', 'data/backtests/strict-c-expanded/variants.json'));
  const testDays = durationDays(arg('--test-days', '36'), '--test-days');
  const trainDays = durationDays(arg('--train-days', '140'), '--train-days');
  const requestedVenues = new Set(
    arg('--venues', 'gateio,bitget')
      .split(',')
      .map((venue) => venue.trim().toLowerCase())
      .filter((venue): venue is VenueId => venue === 'gateio' || venue === 'bitget'),
  );
  const datasets: StrictCDataset[] = [];
  for (const venue of requestedVenues) {
    for (const file of readdirSync(join(dataDir, 'raw', venue))) {
      if (!file.endsWith('.json')) continue;
      const dataset = JSON.parse(
        readFileSync(join(dataDir, 'raw', venue, file), 'utf8'),
      ) as StrictCDataset;
      if (dataset.schemaVersion === 1 && bounds(dataset) !== null) datasets.push(dataset);
    }
  }
  datasets.sort((left, right) =>
    `${left.venue}:${left.base}`.localeCompare(`${right.venue}:${right.base}`),
  );
  const availableEnd = datasets.map((dataset) => bounds(dataset)!.end);
  const end = Math.min(...availableEnd);
  const testStart = end - testDays * DAY_MS;
  const grid: ParameterGrid = {
    lookbackSettlements: [1, 3, 7, 14],
    entryAprPercent: [0, 10, 20, 40],
    exitAprPercent: [-100, 0, 5],
    minHoldHours: [0, 4, 24, 72, 168],
    maxHoldHours: [24, 72, 168, 336, 720],
    minEntryBasisBps: [-100, 0, 20, 40],
  };
  const rows: Array<Record<string, unknown>> = [];
  const selected: Array<{ result: BacktestResult; train: BacktestResult }> = [];
  for (const dataset of datasets) {
    const data = bounds(dataset)!;
    const trainStart = Math.max(data.start, testStart - trainDays * DAY_MS);
    const costs: CostModel = {
      spotFeeBps: dataset.spec.spotTakerBps,
      perpFeeBps: dataset.spec.perpTakerBps,
      slippageBpsPerLeg: 2,
    };
    const training: Array<{ result: BacktestResult; params: StrategyParams }> = [];
    for (const params of parameterCombinations(grid)) {
      const result = runSymbolBacktest({
        dataset,
        params,
        costs,
        windowStart: trainStart,
        windowEnd: testStart - 1,
        sleeveCapital: 100,
      });
      if (result.metrics.trades < 2 || result.metrics.fundingSettlements < 30) continue;
      training.push({ result, params });
    }
    training.sort(
      (left, right) =>
        right.result.metrics.netPnl - left.result.metrics.netPnl ||
        right.result.metrics.fundingSettlements - left.result.metrics.fundingSettlements,
    );
    const best = training.find((entry) => entry.result.metrics.netPnl > 0);
    if (best === undefined) {
      rows.push({ venue: dataset.venue, base: dataset.base, status: 'NO_TRAIN_EDGE' });
      continue;
    }
    const test = runSymbolBacktest({
      dataset,
      params: best.params,
      costs,
      windowStart: testStart,
      windowEnd: data.end,
      sleeveCapital: 100,
    });
    const train = runSymbolBacktest({
      dataset,
      params: best.params,
      costs,
      windowStart: trainStart,
      windowEnd: testStart - 1,
      sleeveCapital: 100,
    });
    selected.push({ result: test, train });
    rows.push({
      venue: dataset.venue,
      base: dataset.base,
      status: 'SELECTED_ON_TRAIN_ONLY',
      selectedParams: best.params,
      train: metrics(train),
      test: metrics(test),
    });
  }
  const totalInitialCapital = selected.length * 100;
  const finalEquity = selected.reduce((sum, entry) => sum + entry.result.metrics.netPnl + 100, 0);
  const strictPass =
    selected.length >= 3 &&
    selected.every(
      (entry) =>
        entry.result.metrics.netPnl > 0 &&
        entry.result.metrics.liquidations === 0 &&
        entry.result.metrics.missingFundingCandles === 0,
    ) &&
    selected.reduce((sum, entry) => sum + entry.result.metrics.trades, 0) >= 50;
  mkdirSync(resolve(outputPath, '..'), { recursive: true });
  writeFileSync(
    outputPath,
    JSON.stringify(
      {
        schemaVersion: 1,
        researchOnly: true,
        simulationOnly: true,
        modelLimitations: [
          'Public 1h OHLCV and mark OHLCV, not historical executable order books.',
          'No prediction of next funding rate; trailing historical rates only.',
          'Liquidation timing is estimated from hourly marks and remains approximate.',
          'Results are not live-trading authorization.',
        ],
        selection: 'chronological train selection by net PnL, frozen test parameters',
        testStart: iso(testStart),
        testEnd: iso(end),
        trainDays,
        datasets: datasets.length,
        selectedCount: selected.length,
        totalInitialCapital,
        finalEquity,
        testPnl: finalEquity - totalInitialCapital,
        testReturnBps:
          totalInitialCapital > 0 ? (finalEquity / totalInitialCapital - 1) * 10_000 : null,
        strictPass,
        results: rows,
      },
      null,
      2,
    ),
  );
  console.log(
    JSON.stringify({
      outputPath,
      datasets: datasets.length,
      selectedCount: selected.length,
      testPnl: finalEquity - totalInitialCapital,
      strictPass,
    }),
  );
}

main();
