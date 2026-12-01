import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Decimal } from '@arb/core';
import {
  buildSymbolInitialization,
  loadLivePublicMetadata,
  loadMarketMetadataFile,
  marketConstraintsForSymbol,
  parsePortfolioCliArgs,
  splitPortfolioBooksByTime,
  validateMarketMetadataForSymbols,
  type MarketMetadataBundle,
  type MarketMetadataValidation,
  type PortfolioCliOptions,
} from './backtest-portfolio-db.js';
import { loadPortfolioTickBooks, PORTFOLIO_VENUES } from './lib/portfolio-db.js';
import type { PortfolioVenueId } from './lib/portfolio-backtest.js';
import {
  fitRotationPolicyFromTrain,
  type RotationPolicyTargets,
  type RotationTrainingObservation,
  type RotationVenueId,
} from './lib/rotation-policy.js';
import { runRotationRunner, type RotationRunnerResult } from './lib/rotation-runner.js';
import { strictJoinBooks, type TickBook } from './lib/tick-backtest.js';

const ZERO = new Decimal(0);

function jsonReplacer(_key: string, value: unknown): unknown {
  return value instanceof Decimal ? value.toFixed() : value;
}

function csvCell(value: string | number): string {
  const text = String(value);
  const quote = String.fromCharCode(34);
  if (text.includes(quote) || text.includes(',') || text.includes('\n') || text.includes('\r')) {
    return quote + text.replaceAll(quote, quote + quote) + quote;
  }
  return text;
}

function buildEquityCsv(report: RotationReport): string {
  const rows: string[] = [
    'split,symbol,at,executable_equity_usd,buy_hold_equity_usd,strategy_gain_usd,realized_pnl_usd,drawdown_usd',
  ];
  for (const symbol of report.symbols) {
    for (const split of ['train', 'test'] as const) {
      const result = symbol[split]?.result;
      if (result === undefined) continue;
      for (const point of result.equityCurve) {
        rows.push(
          [
            split,
            symbol.symbol,
            point.at,
            point.executableEquityUsd.toFixed(),
            point.buyHoldEquityUsd.toFixed(),
            point.strategyGainVsBuyHoldUsd.toFixed(),
            point.realizedPnlUsd.toFixed(),
            point.drawdownUsd.toFixed(),
          ]
            .map(csvCell)
            .join(','),
        );
      }
    }
  }
  return rows.join('\n') + '\n';
}

function buildActionsCsv(report: RotationReport): string {
  const rows: string[] = [
    'split,symbol,signal_at,attempted_at,executed_at,signal_action,executed_action,status,reason,planned_base_amount,executed_base_amount,proceeds_usd,realized_pnl_usd,policy_equity_delta_usd,actual_equity_delta_usd,sell_book_ids',
  ];
  for (const symbol of report.symbols) {
    for (const split of ['train', 'test'] as const) {
      const result = symbol[split]?.result;
      if (result === undefined) continue;
      for (const action of result.actions) {
        rows.push(
          [
            split,
            symbol.symbol,
            action.signalAt,
            action.attemptedAt ?? '',
            action.executedAt ?? '',
            action.signalAction,
            action.executedAction ?? '',
            action.status,
            action.rejectionReason ?? '',
            action.plannedBaseAmount.toFixed(),
            action.executedBaseAmount.toFixed(),
            action.proceedsUsd.toFixed(),
            action.realizedPnlUsd.toFixed(),
            action.policyPlannedEquityDeltaUsd.toFixed(),
            action.actualExecutableEquityDeltaUsd.toFixed(),
            action.sellBookIds.join('|'),
          ]
            .map(csvCell)
            .join(','),
        );
      }
    }
  }
  return rows.join('\n') + '\n';
}

function ensureParent(path: string): void {
  mkdirSync(dirname(path), { recursive: true });
}

function summaryForConsole(summary: RotationSplitSummary | null): Record<string, unknown> | null {
  if (summary === null) return null;
  return {
    observations: summary.observations,
    executedActions: summary.executedActions,
    rejectedActions: summary.rejectedActions,
    arbitrageSkippedCount: summary.arbitrageSkippedCount,
    initialExecutableEquityUsd: summary.initialExecutableEquityUsd.toFixed(),
    finalExecutableEquityUsd: summary.finalExecutableEquityUsd.toFixed(),
    absoluteEquityPnlUsd: summary.absoluteEquityPnlUsd.toFixed(),
    buyHoldPnlUsd: summary.buyHoldPnlUsd.toFixed(),
    strategyGainVsBuyHoldUsd: summary.strategyGainVsBuyHoldUsd.toFixed(),
    realizedPnlUsd: summary.realizedPnlUsd.toFixed(),
    unrealizedPnlUsd: summary.unrealizedPnlUsd.toFixed(),
    maxDrawdownUsd: summary.maxDrawdownUsd.toFixed(),
    positiveUnderInventoryOnlyModel: summary.positiveUnderInventoryOnlyModel,
    beatsBuyHold: summary.beatsBuyHold,
    accountingInvariantOk: summary.accountingInvariantOk,
  };
}

async function main(): Promise<void> {
  const options = parseRotationCliArgs(process.argv.slice(2));
  if (options.portfolio.pairs === 'all') {
    throw new Error(
      'explicit --pairs are required to avoid loading multiple large tick series at once',
    );
  }
  const loaded = loadPortfolioTickBooks(options.portfolio.dbPath, {
    symbols: options.portfolio.pairs,
  });
  if (loaded.books.length === 0) {
    throw new Error('no captured Gate/Bitget tick books matched the requested filters');
  }
  if (loaded.missingSymbols.length > 0) {
    throw new Error(`missing tick books for: ${loaded.missingSymbols.join(', ')}`);
  }
  let metadata: MarketMetadataBundle;
  if (options.portfolio.livePublicMetadata) {
    metadata = await loadLivePublicMetadata(options.portfolio.proxyUrl!);
  } else if (options.portfolio.marketMetadataPath !== undefined) {
    metadata = loadMarketMetadataFile(options.portfolio.marketMetadataPath);
  } else {
    throw new Error(
      'strict market constraints are required; pass --market-metadata or --live-public-metadata --proxy',
    );
  }
  const symbols = [
    ...new Set(loaded.books.map((book) => book.unifiedSymbol.trim().toUpperCase())),
  ].sort();
  const metadataValidation = validateMarketMetadataForSymbols(metadata, symbols);
  if (!metadataValidation.complete) {
    throw new Error(`market metadata incomplete: ${JSON.stringify(metadataValidation.missing)}`);
  }
  const grouped = groupBooksBySymbol(loaded.books);
  const symbolReports = symbols.map((symbol) => {
    const constraints = marketConstraintsForSymbol(metadataValidation, symbol);
    if (constraints === undefined) throw new Error(`market constraints missing for ${symbol}`);
    return runRotationSymbol({
      symbol,
      books: grouped[symbol]!,
      constraints,
      options,
    });
  });
  const firstAt = loaded.firstAt;
  const lastAt = loaded.lastAt;
  const cutoffAt =
    firstAt === null || lastAt === null
      ? null
      : firstAt + Math.floor((lastAt - firstAt) * options.portfolio.trainFraction);
  const report = buildReport({
    options,
    metadata,
    metadataValidation,
    symbolReports,
    cutoffAt,
  });
  mkdirSync(options.portfolio.outDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const jsonPath = join(options.portfolio.outDir, 'rotation-inventory-' + stamp + '.json');
  const equityCsvPath = join(
    options.portfolio.outDir,
    'rotation-inventory-equity-' + stamp + '.csv',
  );
  const actionsCsvPath = join(
    options.portfolio.outDir,
    'rotation-inventory-actions-' + stamp + '.csv',
  );
  ensureParent(jsonPath);
  ensureParent(equityCsvPath);
  ensureParent(actionsCsvPath);
  writeFileSync(jsonPath, JSON.stringify(report, jsonReplacer, 2) + '\n', 'utf8');
  writeFileSync(equityCsvPath, buildEquityCsv(report), 'utf8');
  writeFileSync(actionsCsvPath, buildActionsCsv(report), 'utf8');
  console.log(
    JSON.stringify({
      json: jsonPath,
      equityCsv: equityCsvPath,
      actionsCsv: actionsCsvPath,
      status: report.status,
      fullStrategyPnl: report.fullStrategyPnl,
      dbPath: report.dbPath,
      metadataSource: report.metadataSource,
      symbols: report.symbols.map((symbol) => symbol.symbol),
      cutoffAt: report.cutoffAt,
      train: summaryForConsole(report.totals.train),
      test: summaryForConsole(report.totals.test),
    }),
  );
}

export interface RotationCliOptions {
  portfolio: PortfolioCliOptions;
  targets: RotationPolicyTargets;
  targetBaseRatio: Decimal;
  deviationQuantile: number;
  minDeviationRatio: Decimal;
  maxDeviationRatioCap: Decimal;
}

export interface RotationSplitSummary {
  fitScope: 'train_only' | 'frozen_test';
  observations: number;
  executedActions: number;
  rejectedActions: number;
  arbitrageSkippedCount: number;
  realizedPnlUsd: Decimal;
  unrealizedPnlUsd: Decimal;
  absoluteEquityPnlUsd: Decimal;
  buyHoldPnlUsd: Decimal;
  strategyGainVsBuyHoldUsd: Decimal;
  maxDrawdownUsd: Decimal;
  totalProceedsUsd: Decimal;
  initialExecutableEquityUsd: Decimal;
  finalExecutableEquityUsd: Decimal;
  buyHoldFinalEquityUsd: Decimal;
  accountingInvariantOk: boolean;
  positiveUnderInventoryOnlyModel: boolean;
  beatsBuyHold: boolean;
  rejectionReasons: Record<string, number>;
}

export interface RotationSymbolReport {
  symbol: string;
  fit: {
    fitScope: 'train_only';
    sampleCount: number;
    targetBaseRatio: Decimal;
    maxDeviationRatio: Decimal;
  };
  train: { result: RotationRunnerResult; summary: RotationSplitSummary } | null;
  test: { result: RotationRunnerResult; summary: RotationSplitSummary } | null;
  skippedReason: string | null;
}

export interface RotationReport {
  generatedAt: string;
  kind: 'inventory_only_rotation_backtest';
  status: 'INVENTORY_ONLY_NOT_FULL_STRATEGY';
  fullStrategyPnl: 'NOT_EVALUATED';
  dbPath: string;
  metadataSource: string;
  metadataComplete: boolean;
  cutoffAt: number | null;
  symbols: RotationSymbolReport[];
  totals: {
    train: RotationSplitSummary | null;
    test: RotationSplitSummary | null;
  };
  notes: string[];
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

function parseFraction(raw: string, label: string): number {
  const value = Number(raw.trim());
  if (!Number.isFinite(value) || value < 0 || value > 1) {
    throw new Error(`${label} must be between 0 and 1`);
  }
  return value;
}

function parsePositiveInteger(raw: string, label: string): number {
  const value = Number(raw.trim());
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${label} must be a positive integer`);
  }
  return value;
}

export function parseRotationCliArgs(argv: readonly string[]): RotationCliOptions {
  const portfolio = parsePortfolioCliArgs(argv);
  const targetBaseRatio = parsePositiveDecimal(
    optionValue(argv, '--rotation-target-base-ratio') ?? '0.5',
    '--rotation-target-base-ratio',
  );
  if (targetBaseRatio.gt(1)) throw new Error('--rotation-target-base-ratio must be <= 1');
  const minUsdtReserveUsd = parseNonNegativeDecimal(
    optionValue(argv, '--rotation-min-usdt-reserve-usd') ?? '1',
    '--rotation-min-usdt-reserve-usd',
  );
  const targetUsdtReserveUsd = parseNonNegativeDecimal(
    optionValue(argv, '--rotation-target-usdt-reserve-usd') ?? '5',
    '--rotation-target-usdt-reserve-usd',
  );
  if (targetUsdtReserveUsd.lt(minUsdtReserveUsd)) {
    throw new Error('--rotation-target-usdt-reserve-usd must be >= minimum reserve');
  }
  const targets: RotationPolicyTargets = {
    targetBaseRatio,
    maxDeviationRatio: parseNonNegativeDecimal(
      optionValue(argv, '--rotation-max-deviation-ratio') ?? '0.2',
      '--rotation-max-deviation-ratio',
    ),
    minUsdtReserveUsd,
    targetUsdtReserveUsd,
    maxInventoryAgeMs: parsePositiveInteger(
      optionValue(argv, '--rotation-max-inventory-age-ms') ?? '86400000',
      '--rotation-max-inventory-age-ms',
    ),
    maxBookAgeMs: portfolio.maxGapMs,
    minArbitrageCashPnlUsd: parseNonNegativeDecimal(
      optionValue(argv, '--rotation-min-arbitrage-cash-pnl-usd') ?? '0.01',
      '--rotation-min-arbitrage-cash-pnl-usd',
    ),
    minEconomicPnlUsd: parseNonNegativeDecimal(
      optionValue(argv, '--rotation-min-economic-pnl-usd') ?? '0',
      '--rotation-min-economic-pnl-usd',
    ),
    exitCoverageRatio: parsePositiveDecimal(
      optionValue(argv, '--rotation-exit-coverage-ratio') ?? '1',
      '--rotation-exit-coverage-ratio',
    ),
    notionalCapUsd: portfolio.notionalCapUsd,
    ...(argv.includes('--rotation-require-positive-equity-delta')
      ? { requirePositiveExecutableEquityDelta: true }
      : {}),
    ...(argv.includes('--rotation-liquidate-on-max-age') ? { liquidateOnMaxAge: true } : {}),
  };
  return {
    portfolio,
    targets,
    targetBaseRatio,
    deviationQuantile: parseFraction(
      optionValue(argv, '--rotation-deviation-quantile') ?? '0.9',
      '--rotation-deviation-quantile',
    ),
    minDeviationRatio: parseNonNegativeDecimal(
      optionValue(argv, '--rotation-min-deviation-ratio') ?? '0.02',
      '--rotation-min-deviation-ratio',
    ),
    maxDeviationRatioCap: parseNonNegativeDecimal(
      optionValue(argv, '--rotation-max-deviation-ratio-cap') ?? '0.2',
      '--rotation-max-deviation-ratio-cap',
    ),
  };
}

function bookMid(book: TickBook): Decimal | undefined {
  const bid = book.bids[0]?.price;
  const ask = book.asks[0]?.price;
  if (bid !== undefined && ask !== undefined) return bid.plus(ask).div(2);
  return bid ?? ask;
}

function joinReferencePrice(left: TickBook, right: TickBook): Decimal | undefined {
  const values = [bookMid(left), bookMid(right)].filter(
    (value): value is Decimal => value !== undefined && value.gt(0),
  );
  if (values.length === 0) return undefined;
  return values.reduce((sum, value) => sum.plus(value), ZERO).div(values.length);
}

export function buildRotationObservations(input: {
  books: Readonly<Record<PortfolioVenueId, readonly TickBook[]>>;
  initialInventories: Readonly<
    Record<RotationVenueId, RotationTrainingObservation['venues']['gateio']>
  >;
  maxGapMs: number;
}): RotationTrainingObservation[] {
  const joins = strictJoinBooks(input.books.gateio, input.books.bitget, input.maxGapMs);
  const observations: RotationTrainingObservation[] = [];
  for (const join of joins) {
    const price = joinReferencePrice(join.left, join.right);
    if (price === undefined) continue;
    observations.push({
      venues: {
        gateio: {
          usdt: new Decimal(input.initialInventories.gateio.usdt),
          base: new Decimal(input.initialInventories.gateio.base),
          costBasisUsd: new Decimal(input.initialInventories.gateio.costBasisUsd),
        },
        bitget: {
          usdt: new Decimal(input.initialInventories.bitget.usdt),
          base: new Decimal(input.initialInventories.bitget.base),
          costBasisUsd: new Decimal(input.initialInventories.bitget.costBasisUsd),
        },
      },
      referencePriceUsd: price,
    });
  }
  return observations;
}

function runnerMarketRules(
  constraints: ReturnType<typeof marketConstraintsForSymbol>,
): Record<
  RotationVenueId,
  { priceStep: Decimal; amountStep: Decimal; minAmount?: Decimal; minNotional?: Decimal }
> {
  if (constraints === undefined) throw new Error('market constraints are required');
  return {
    gateio: {
      priceStep: constraints.gateio.priceStep,
      amountStep: constraints.gateio.amountStep,
      ...(constraints.gateio.minAmount !== undefined
        ? { minAmount: constraints.gateio.minAmount }
        : {}),
      ...(constraints.gateio.minNotional !== undefined
        ? { minNotional: constraints.gateio.minNotional }
        : {}),
    },
    bitget: {
      priceStep: constraints.bitget.priceStep,
      amountStep: constraints.bitget.amountStep,
      ...(constraints.bitget.minAmount !== undefined
        ? { minAmount: constraints.bitget.minAmount }
        : {}),
      ...(constraints.bitget.minNotional !== undefined
        ? { minNotional: constraints.bitget.minNotional }
        : {}),
    },
  };
}

export function summarizeRotationResult(
  result: RotationRunnerResult,
  fitScope: 'train_only' | 'frozen_test',
  observations: number,
): RotationSplitSummary {
  const executedActions = result.actions.filter((action) => action.status === 'executed').length;
  const arbitrageSkippedCount = result.actions.filter(
    (action) =>
      action.signalAction === 'ARBITRAGE' &&
      action.status === 'rejected' &&
      action.rejectionReason === 'arbitrage_requires_core_ledger',
  ).length;
  return {
    fitScope,
    observations,
    executedActions,
    rejectedActions: result.actions.length - executedActions,
    arbitrageSkippedCount,
    realizedPnlUsd: result.realizedPnlUsd,
    unrealizedPnlUsd: result.unrealizedPnlUsd,
    absoluteEquityPnlUsd: result.absoluteEquityPnlUsd,
    buyHoldPnlUsd: result.buyHoldPnlUsd,
    strategyGainVsBuyHoldUsd: result.strategyGainVsBuyHoldUsd,
    maxDrawdownUsd: result.maxDrawdownUsd,
    totalProceedsUsd: result.totalProceedsUsd,
    initialExecutableEquityUsd: result.initialExecutableEquityUsd,
    finalExecutableEquityUsd: result.finalExecutableEquityUsd,
    buyHoldFinalEquityUsd: result.buyHoldFinalEquityUsd,
    accountingInvariantOk: result.accountingInvariantOk,
    positiveUnderInventoryOnlyModel:
      result.absoluteEquityPnlUsd.gt(0) && result.strategyGainVsBuyHoldUsd.gt(0),
    beatsBuyHold: result.strategyGainVsBuyHoldUsd.gt(0),
    rejectionReasons: result.rejectionReasons,
  };
}

function sumRejections(summaries: readonly RotationSplitSummary[]): Record<string, number> {
  const merged: Record<string, number> = {};
  for (const summary of summaries) {
    for (const [reason, count] of Object.entries(summary.rejectionReasons)) {
      merged[reason] = (merged[reason] ?? 0) + count;
    }
  }
  return merged;
}

export function sumRotationSummaries(
  summaries: readonly RotationSplitSummary[],
  fitScope: 'train_only' | 'frozen_test',
  observations: number,
): RotationSplitSummary {
  const sum = (selector: (summary: RotationSplitSummary) => Decimal): Decimal =>
    summaries.reduce((total, summary) => total.plus(selector(summary)), ZERO);
  return {
    fitScope,
    observations,
    executedActions: summaries.reduce((total, summary) => total + summary.executedActions, 0),
    rejectedActions: summaries.reduce((total, summary) => total + summary.rejectedActions, 0),
    arbitrageSkippedCount: summaries.reduce(
      (total, summary) => total + summary.arbitrageSkippedCount,
      0,
    ),
    realizedPnlUsd: sum((summary) => summary.realizedPnlUsd),
    unrealizedPnlUsd: sum((summary) => summary.unrealizedPnlUsd),
    absoluteEquityPnlUsd: sum((summary) => summary.absoluteEquityPnlUsd),
    buyHoldPnlUsd: sum((summary) => summary.buyHoldPnlUsd),
    strategyGainVsBuyHoldUsd: sum((summary) => summary.strategyGainVsBuyHoldUsd),
    maxDrawdownUsd: sum((summary) => summary.maxDrawdownUsd),
    totalProceedsUsd: sum((summary) => summary.totalProceedsUsd),
    initialExecutableEquityUsd: sum((summary) => summary.initialExecutableEquityUsd),
    finalExecutableEquityUsd: sum((summary) => summary.finalExecutableEquityUsd),
    buyHoldFinalEquityUsd: sum((summary) => summary.buyHoldFinalEquityUsd),
    accountingInvariantOk: summaries.every((summary) => summary.accountingInvariantOk),
    positiveUnderInventoryOnlyModel:
      summaries.length > 0 &&
      sum((summary) => summary.absoluteEquityPnlUsd).gt(0) &&
      sum((summary) => summary.strategyGainVsBuyHoldUsd).gt(0),
    beatsBuyHold: summaries.length > 0 && sum((summary) => summary.strategyGainVsBuyHoldUsd).gt(0),
    rejectionReasons: sumRejections(summaries),
  };
}

function runnerSession(input: {
  symbol: string;
  books: Readonly<Record<PortfolioVenueId, readonly TickBook[]>>;
  initialInventories: Readonly<
    Record<RotationVenueId, RotationTrainingObservation['venues']['gateio']>
  >;
  constraints: NonNullable<ReturnType<typeof marketConstraintsForSymbol>>;
  options: RotationCliOptions;
  targets: RotationPolicyTargets;
  fitScope: 'train_only' | 'frozen_test';
  observations: number;
}): { result: RotationRunnerResult; summary: RotationSplitSummary } | null {
  if (input.books.gateio.length === 0 || input.books.bitget.length === 0) return null;
  const result = runRotationRunner({
    symbol: input.symbol,
    books: input.books,
    initialInventories: input.initialInventories,
    markets: runnerMarketRules(input.constraints),
    fees: input.options.portfolio.fees,
    targets: input.targets,
    executionLatencyMs: input.options.portfolio.executionLatencyMs,
    maxGapMs: input.options.portfolio.maxGapMs,
    equitySampleMs: 1_000,
  });
  return {
    result,
    summary: summarizeRotationResult(result, input.fitScope, input.observations),
  };
}

function groupBooksBySymbol(
  books: readonly TickBook[],
): Record<string, Record<PortfolioVenueId, TickBook[]>> {
  const grouped: Record<string, Record<PortfolioVenueId, TickBook[]>> = {};
  for (const book of books) {
    const symbol = book.unifiedSymbol.trim().toUpperCase();
    const entry = grouped[symbol] ?? { gateio: [], bitget: [] };
    grouped[symbol] = entry;
    if (book.venueId === 'gateio') entry.gateio.push(book);
    else if (book.venueId === 'bitget') entry.bitget.push(book);
  }
  for (const symbol of Object.keys(grouped)) {
    const entry = grouped[symbol];
    if (entry === undefined) continue;
    for (const venue of PORTFOLIO_VENUES) {
      entry[venue].sort((left, right) => left.fetchedAt - right.fetchedAt || left.id - right.id);
    }
  }
  return grouped;
}

export function runRotationSymbol(input: {
  symbol: string;
  books: Readonly<Record<PortfolioVenueId, readonly TickBook[]>>;
  constraints: NonNullable<ReturnType<typeof marketConstraintsForSymbol>>;
  options: RotationCliOptions;
}): RotationSymbolReport {
  const initialization = buildSymbolInitialization({
    symbol: input.symbol,
    books: input.books,
    options: input.options.portfolio,
  });
  const initialInventories = initialization.balances;
  const split = splitPortfolioBooksByTime(
    [...input.books.gateio, ...input.books.bitget],
    input.options.portfolio.trainFraction,
  );
  const trainBooks = split.train[input.symbol] ?? { gateio: [], bitget: [] };
  const testBooks = split.test[input.symbol] ?? { gateio: [], bitget: [] };
  const trainObservations = buildRotationObservations({
    books: trainBooks,
    initialInventories,
    maxGapMs: input.options.portfolio.maxGapMs,
  });
  const testObservations = buildRotationObservations({
    books: testBooks,
    initialInventories,
    maxGapMs: input.options.portfolio.maxGapMs,
  });
  const fit = fitRotationPolicyFromTrain(trainObservations, {
    targetBaseRatio: input.options.targetBaseRatio,
    deviationQuantile: input.options.deviationQuantile,
    minDeviationRatio: input.options.minDeviationRatio,
    maxDeviationRatioCap: input.options.maxDeviationRatioCap,
  });
  const targets: RotationPolicyTargets = {
    ...input.options.targets,
    targetBaseRatio: fit.targetBaseRatio,
    maxDeviationRatio: fit.maxDeviationRatio,
    maxBookAgeMs: input.options.portfolio.maxGapMs,
  };
  const train = runnerSession({
    symbol: input.symbol,
    books: trainBooks,
    initialInventories,
    constraints: input.constraints,
    options: input.options,
    targets,
    fitScope: 'train_only',
    observations: trainObservations.length,
  });
  const test = runnerSession({
    symbol: input.symbol,
    books: testBooks,
    initialInventories,
    constraints: input.constraints,
    options: input.options,
    targets,
    fitScope: 'frozen_test',
    observations: testObservations.length,
  });
  return {
    symbol: input.symbol,
    fit: {
      fitScope: 'train_only',
      sampleCount: fit.sampleCount,
      targetBaseRatio: fit.targetBaseRatio,
      maxDeviationRatio: fit.maxDeviationRatio,
    },
    train,
    test,
    skippedReason:
      train === null
        ? 'train_has_no_strict_two_venue_books'
        : test === null
          ? 'test_has_no_strict_two_venue_books'
          : null,
  };
}

function buildReport(input: {
  options: RotationCliOptions;
  metadata: MarketMetadataBundle;
  metadataValidation: MarketMetadataValidation;
  symbolReports: readonly RotationSymbolReport[];
  cutoffAt: number | null;
}): RotationReport {
  const trainSummaries = input.symbolReports.flatMap((report) =>
    report.train === null ? [] : [report.train.summary],
  );
  const testSummaries = input.symbolReports.flatMap((report) =>
    report.test === null ? [] : [report.test.summary],
  );
  const trainObservations = trainSummaries.reduce(
    (total, summary) => total + summary.observations,
    0,
  );
  const testObservations = testSummaries.reduce(
    (total, summary) => total + summary.observations,
    0,
  );
  return {
    generatedAt: new Date().toISOString(),
    kind: 'inventory_only_rotation_backtest',
    status: 'INVENTORY_ONLY_NOT_FULL_STRATEGY',
    fullStrategyPnl: 'NOT_EVALUATED',
    dbPath: input.options.portfolio.dbPath,
    metadataSource: input.metadata.source,
    metadataComplete: input.metadataValidation.complete,
    cutoffAt: input.cutoffAt,
    symbols: [...input.symbolReports],
    totals: {
      train:
        trainSummaries.length === 0
          ? null
          : sumRotationSummaries(trainSummaries, 'train_only', trainObservations),
      test:
        testSummaries.length === 0
          ? null
          : sumRotationSummaries(testSummaries, 'frozen_test', testObservations),
    },
    notes: [
      'This is an inventory-only research backtest, not a complete S1 strategy result.',
      'ARBITRAGE decisions are skipped and never counted as PnL because the core planner is not exported.',
      'Buy-and-hold uses the same initial inventories, fees, and final executable books.',
      'Fit parameters use train observations only; test uses the frozen train fit.',
      'Summed max drawdown is the sum of independent symbol drawdowns, not a portfolio-wide drawdown.',
    ],
  };
}

const invokedPath = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : '';
if (import.meta.url === invokedPath) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
