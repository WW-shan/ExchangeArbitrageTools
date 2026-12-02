import { createHash } from 'node:crypto';
import { mkdirSync, statSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Decimal } from '@arb/core';
import {
  BARD_TRAINING_SYMBOL,
  BARD_TRAINING_WINDOW,
  BARD_VENUE_IDS,
  BARD_VENUE_SPECS,
  assessBardTrainingCandidate,
  assertNonNegativeBalances,
  assertWithinTrainingWindow,
  isBardVenueId,
  meanNetBps,
  simulateBardTraining,
  sortBardTrainingResults,
  type BardBook,
  type BardParameters,
  type BardPublicTrade,
  type BardSimulationResult,
  type BardVenueId,
  type BardCandidateAssessment,
} from './lib/bard-training.js';
import { parseBookLevels } from './lib/tick-backtest.js';

const DEFAULT_TICKS_DB = 'data/ticks/strict-j/ws-ticks.sqlite';
const DEFAULT_TRADES_DB = 'data/ticks/strict-j/public-trades.sqlite';
const DEFAULT_OUT_DIR = 'data/backtests/strict-j/bard-training';
const LATENCY_MS = 250;
const MAX_BOOK_AGE_MS = 1_000;
const INITIAL_CASH_USD = new Decimal(5);
const INITIAL_BASE_USD = new Decimal(5);

interface LoadedData {
  booksByVenue: ReadonlyMap<BardVenueId, readonly BardBook[]>;
  publicTradesByVenue: ReadonlyMap<BardVenueId, readonly BardPublicTrade[]>;
  audit: Record<string, unknown>;
}

interface GridRun {
  result: BardSimulationResult;
  assessment: BardCandidateAssessment;
}

function arg(name: string, fallback: string): string {
  const index = process.argv.indexOf(name);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1]! : fallback;
}

function tableExists(database: DatabaseSync, table: string): boolean {
  return (
    database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table) !==
    undefined
  );
}

function requireTable(database: DatabaseSync, table: string, path: string): void {
  if (!tableExists(database, table)) throw new Error(`database has no ${table} table: ${path}`);
}

function decimalString(value: Decimal | null): string | null {
  return value === null ? null : value.toFixed();
}

function iso(value: number): string {
  return new Date(value).toISOString();
}

function fingerprintRows(input: {
  books: readonly BardBook[];
  trades: readonly BardPublicTrade[];
}): string {
  const hash = createHash('sha256');
  for (const book of input.books) {
    hash.update(
      [
        'B',
        book.id,
        book.venueId,
        book.fetchedAt,
        book.bids.map((level) => `${level.price.toFixed()}:${level.amount.toFixed()}`).join(','),
        book.asks.map((level) => `${level.price.toFixed()}:${level.amount.toFixed()}`).join(','),
      ].join('|'),
    );
    hash.update('\n');
  }
  for (const trade of input.trades) {
    hash.update(
      ['T', trade.venueId, trade.availableAt, trade.aggressorSide, trade.quantity.toFixed()].join(
        '|',
      ),
    );
    hash.update('\n');
  }
  return hash.digest('hex');
}

function loadBooks(path: string): {
  booksByVenue: Map<BardVenueId, BardBook[]>;
  audit: Record<string, number>;
} {
  const database = new DatabaseSync(path, { readOnly: true });
  try {
    requireTable(database, 'tick_books', path);
    const venuePlaceholders = BARD_VENUE_IDS.map(() => '?').join(', ');
    const rows = database
      .prepare(
        `SELECT id, venue_id, unified_symbol, fetched_at, bids_json, asks_json
         FROM tick_books
         WHERE venue_id IN (${venuePlaceholders})
           AND unified_symbol = ?
           AND fetched_at >= ?
           AND fetched_at <= ?
           AND source = 'websocket'
           AND error IS NULL
           AND bids_json IS NOT NULL
           AND asks_json IS NOT NULL
         ORDER BY fetched_at ASC, id ASC`,
      )
      .all(
        ...BARD_VENUE_IDS,
        BARD_TRAINING_SYMBOL,
        BARD_TRAINING_WINDOW.startAt,
        BARD_TRAINING_WINDOW.endAt,
      ) as Array<Record<string, unknown>>;
    const booksByVenue = new Map<BardVenueId, BardBook[]>(
      BARD_VENUE_IDS.map((venueId) => [venueId, []]),
    );
    let firstAt: number | null = null;
    let lastAt: number | null = null;
    for (const row of rows) {
      const venueId = String(row.venue_id).trim().toLowerCase();
      if (!isBardVenueId(venueId)) throw new Error(`unexpected BARD venue: ${venueId}`);
      const fetchedAt = Number(row.fetched_at);
      assertWithinTrainingWindow(fetchedAt);
      if (String(row.unified_symbol).toUpperCase() !== BARD_TRAINING_SYMBOL) {
        throw new Error(`unexpected symbol in BARD book query: ${String(row.unified_symbol)}`);
      }
      const book: BardBook = {
        id: Number(row.id),
        venueId,
        unifiedSymbol: BARD_TRAINING_SYMBOL,
        fetchedAt,
        bids: parseBookLevels(String(row.bids_json), 'bids'),
        asks: parseBookLevels(String(row.asks_json), 'asks'),
      };
      if (book.bids.length === 0 || book.asks.length === 0) continue;
      booksByVenue.get(venueId)!.push(book);
      firstAt = firstAt === null ? fetchedAt : Math.min(firstAt, fetchedAt);
      lastAt = lastAt === null ? fetchedAt : Math.max(lastAt, fetchedAt);
    }
    return {
      booksByVenue,
      audit: {
        rowsLoaded: rows.length,
        firstAt: firstAt ?? Number.NaN,
        lastAt: lastAt ?? Number.NaN,
        gateioRows: booksByVenue.get('gateio')!.length,
        bitgetRows: booksByVenue.get('bitget')!.length,
      },
    };
  } finally {
    database.close();
  }
}

function loadPublicTrades(path: string): {
  publicTradesByVenue: Map<BardVenueId, BardPublicTrade[]>;
  audit: Record<string, number>;
} {
  const database = new DatabaseSync(path, { readOnly: true });
  try {
    requireTable(database, 'public_trades', path);
    const venuePlaceholders = BARD_VENUE_IDS.map(() => '?').join(', ');
    const rows = database
      .prepare(
        `SELECT venue_id, local_received_at, amount, aggressor_side
         FROM public_trades
         WHERE venue_id IN (${venuePlaceholders})
           AND unified_symbol = ?
           AND local_received_at >= ?
           AND local_received_at <= ?
           AND aggressor_side IN ('buy', 'sell')
         ORDER BY local_received_at ASC, id ASC`,
      )
      .all(
        ...BARD_VENUE_IDS,
        BARD_TRAINING_SYMBOL,
        BARD_TRAINING_WINDOW.startAt,
        BARD_TRAINING_WINDOW.endAt,
      ) as Array<Record<string, unknown>>;
    const publicTradesByVenue = new Map<BardVenueId, BardPublicTrade[]>(
      BARD_VENUE_IDS.map((venueId) => [venueId, []]),
    );
    let firstAt: number | null = null;
    let lastAt: number | null = null;
    for (const row of rows) {
      const venueId = String(row.venue_id).trim().toLowerCase();
      if (!isBardVenueId(venueId)) throw new Error(`unexpected trade venue: ${venueId}`);
      const availableAt = Number(row.local_received_at);
      assertWithinTrainingWindow(availableAt);
      const aggressorSide = String(row.aggressor_side).trim().toLowerCase();
      if (aggressorSide !== 'buy' && aggressorSide !== 'sell') {
        throw new Error(`unexpected aggressor side: ${aggressorSide}`);
      }
      const quantity = new Decimal(String(row.amount));
      if (!quantity.isFinite() || quantity.lte(0))
        throw new Error(`invalid BARD public trade amount: ${String(row.amount)}`);
      publicTradesByVenue.get(venueId)!.push({ venueId, availableAt, aggressorSide, quantity });
      firstAt = firstAt === null ? availableAt : Math.min(firstAt, availableAt);
      lastAt = lastAt === null ? availableAt : Math.max(lastAt, availableAt);
    }
    return {
      publicTradesByVenue,
      audit: {
        rowsLoaded: rows.length,
        firstAt: firstAt ?? Number.NaN,
        lastAt: lastAt ?? Number.NaN,
        gateioRows: publicTradesByVenue.get('gateio')!.length,
        bitgetRows: publicTradesByVenue.get('bitget')!.length,
      },
    };
  } finally {
    database.close();
  }
}

function loadData(ticksPath: string, tradesPath: string): LoadedData {
  const books = loadBooks(ticksPath);
  const trades = loadPublicTrades(tradesPath);
  const allBooks = [...books.booksByVenue.values()].flat();
  const allTrades = [...trades.publicTradesByVenue.values()].flat();
  for (const book of allBooks) assertWithinTrainingWindow(book.fetchedAt);
  for (const trade of allTrades) assertWithinTrainingWindow(trade.availableAt);
  if (allBooks.length === 0) throw new Error('no BARD books in the immutable training window');
  if (allTrades.length === 0)
    throw new Error('no BARD public trades in the immutable training window');
  return {
    booksByVenue: books.booksByVenue,
    publicTradesByVenue: trades.publicTradesByVenue,
    audit: {
      symbol: BARD_TRAINING_SYMBOL,
      windowStartAt: BARD_TRAINING_WINDOW.startAt,
      windowEndAt: BARD_TRAINING_WINDOW.endAt,
      windowStartUtc: iso(BARD_TRAINING_WINDOW.startAt),
      windowEndUtc: iso(BARD_TRAINING_WINDOW.endAt),
      windowStartSingapore: new Date(BARD_TRAINING_WINDOW.startAt).toLocaleString('en-SG', {
        timeZone: 'Asia/Singapore',
        hour12: false,
      }),
      windowEndSingapore: new Date(BARD_TRAINING_WINDOW.endAt).toLocaleString('en-SG', {
        timeZone: 'Asia/Singapore',
        hour12: false,
      }),
      allLoadedRowsWithinWindow: true,
      postWindowRowsRequested: 0,
      queryBoundary:
        'Every books/trades query binds fetched_at/local_received_at between startAt and endAt inclusive.',
      ticksDbPath: resolve(ticksPath),
      tradesDbPath: resolve(tradesPath),
      ticksDbBytes: statSync(ticksPath).size,
      tradesDbBytes: statSync(tradesPath).size,
      books: books.audit,
      trades: trades.audit,
      datasetFingerprint: fingerprintRows({ books: allBooks, trades: allTrades }),
    },
  };
}

function buildCoordinatedGrid(): BardParameters[] {
  const steps = ['1', '2', '5', '10'];
  const clips = ['3', '3.5', '4', '4.5', '5'];
  const minimumSells = ['3', '3.5', '4', '4.5', '5'];
  const thresholds = ['1', '2', '5'];
  const parameters: BardParameters[] = [];
  for (const step of steps) {
    for (const clip of clips) {
      for (const minSell of minimumSells) {
        if (new Decimal(minSell).gt(clip)) continue;
        for (const threshold of thresholds) {
          parameters.push({
            label: `common_step=${step};clip=${clip};min_sell=${minSell};min_net=${threshold}`,
            commonStep: new Decimal(step),
            clipUsd: new Decimal(clip),
            minSellUsd: new Decimal(minSell),
            minNetBps: new Decimal(threshold),
            initialInventoryRounding: 'common_step',
            dustGuard: true,
          });
        }
      }
    }
  }
  return parameters;
}

function baselineParameters(): BardParameters {
  return {
    label: 'reconstructed_baseline=venue_rounding;clip=5;no_dust_guard;min_net=1',
    commonStep: new Decimal(1),
    clipUsd: new Decimal(5),
    minSellUsd: new Decimal(0),
    minNetBps: new Decimal(1),
    initialInventoryRounding: 'venue_step',
    dustGuard: false,
  };
}

function runGrid(input: LoadedData, parameters: readonly BardParameters[]): GridRun[] {
  return parameters.map((candidate) => {
    const result = simulateBardTraining({
      booksByVenue: input.booksByVenue,
      publicTradesByVenue: input.publicTradesByVenue,
      startAt: BARD_TRAINING_WINDOW.startAt,
      endAt: BARD_TRAINING_WINDOW.endAt,
      latencyMs: LATENCY_MS,
      maxBookAgeMs: MAX_BOOK_AGE_MS,
      initialCashUsd: INITIAL_CASH_USD,
      initialBaseUsd: INITIAL_BASE_USD,
      parameters: candidate,
      recordCurve: false,
    });
    if (result.initializationComplete) assertNonNegativeBalances(result);
    return { result, assessment: assessBardTrainingCandidate(result) };
  });
}

function rerunWithCurve(input: LoadedData, parameters: BardParameters): BardSimulationResult {
  return simulateBardTraining({
    booksByVenue: input.booksByVenue,
    publicTradesByVenue: input.publicTradesByVenue,
    startAt: BARD_TRAINING_WINDOW.startAt,
    endAt: BARD_TRAINING_WINDOW.endAt,
    latencyMs: LATENCY_MS,
    maxBookAgeMs: MAX_BOOK_AGE_MS,
    initialCashUsd: INITIAL_CASH_USD,
    initialBaseUsd: INITIAL_BASE_USD,
    parameters,
    recordCurve: true,
  });
}

function directionSummary(result: BardSimulationResult): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(result.directions).map(([key, direction]) => [
      key,
      {
        triggerEvaluations: direction.triggerEvaluations,
        positiveSignals: direction.positiveSignals,
        candidatePlans: direction.candidatePlans,
        actualTradeCount: direction.actualTradeCount,
        actualNetMeanBps: decimalString(meanNetBps(direction.actualNetBps)),
      },
    ]),
  );
}

function compactResult(
  result: BardSimulationResult,
  assessment: BardCandidateAssessment,
): Record<string, unknown> {
  const residuals = result.terminal.reduce(
    (sum, venue) => sum.plus(venue.residualBaseQty),
    new Decimal(0),
  );
  const residualValues = result.terminal.reduce(
    (sum, venue) => sum.plus(venue.residualValueUsd),
    new Decimal(0),
  );
  return {
    label: result.parameters.label,
    parameters: {
      commonStep: result.parameters.commonStep.toFixed(),
      clipUsd: result.parameters.clipUsd.toFixed(),
      minSellUsd: result.parameters.minSellUsd.toFixed(),
      minNetBps: result.parameters.minNetBps.toFixed(),
      initialInventoryRounding: result.parameters.initialInventoryRounding,
      dustGuard: result.parameters.dustGuard,
    },
    initializationComplete: result.initializationComplete,
    trades: result.trades.length,
    directions: directionSummary(result),
    strategyMarkPnlUsd: decimalString(result.strategyMarkPnlUsd),
    strategyLiquidationPnlUsd: decimalString(result.strategyLiquidationPnlUsd),
    liquidationPnlStatus: result.liquidationComplete ? 'KNOWN' : 'UNKNOWN',
    buyHoldMarkPnlUsd: decimalString(result.buyHoldMarkPnlUsd),
    buyHoldLiquidationPnlUsd: decimalString(result.buyHoldLiquidationPnlUsd),
    excessOverBuyHoldLiquidationUsd: decimalString(result.excessOverBuyHoldLiquidationUsd),
    maxDrawdownUsd: decimalString(result.maxDrawdownUsd),
    maxDrawdownBps: decimalString(result.maxDrawdownBps),
    buyHoldMaxDrawdownUsd: decimalString(result.buyHoldMaxDrawdownUsd),
    liquidationComplete: result.liquidationComplete,
    buyHoldComplete: result.buyHoldComplete,
    terminalResidualBaseQty: residuals.toFixed(),
    terminalResidualValueUsd: residualValues.toFixed(),
    terminalResidualStatus: residuals.gt(0) ? 'UNKNOWN' : 'NONE',
    terminalReasons: result.terminalReasons,
    cashConservation: {
      expectedFinalCashUsd: result.cashConservation.expectedFinalCashUsd.toFixed(),
      actualFinalCashUsd: result.cashConservation.actualFinalCashUsd.toFixed(),
      differenceUsd: result.cashConservation.differenceUsd.toFixed(),
      ok: result.cashConservation.ok,
    },
    negativeBalanceObserved: result.negativeBalanceObserved,
    rejections: Object.fromEntries(
      Object.entries(result.rejections)
        .filter(([, count]) => count > 0)
        .sort((left, right) => right[1] - left[1]),
    ),
    assessment: {
      qualified: assessment.qualified,
      reasons: assessment.reasons,
      checks: assessment.checks,
    },
  };
}

function fullDiagnostic(result: BardSimulationResult): Record<string, unknown> {
  return {
    label: result.parameters.label,
    initializationAt: result.initializationAt,
    initialNavUsd: result.initialNavUsd.toFixed(),
    liquidationPnlStatus: result.liquidationComplete ? 'KNOWN' : 'UNKNOWN',
    strategyLiquidationPnlUsd: decimalString(result.strategyLiquidationPnlUsd),
    terminalResidualStatus: result.terminal.some((venue) => venue.residualBaseQty.gt(0))
      ? 'UNKNOWN'
      : 'NONE',
    accounts: result.accounts.map((account) => ({
      venueId: account.venueId,
      startingCashUsd: account.startingCashUsd.toFixed(),
      initialBuildQuoteUsd: account.initialBuildQuoteUsd.toFixed(),
      initialBuildFeeUsd: account.initialBuildFeeUsd.toFixed(),
      cashAfterBuildUsd: account.cashAfterBuildUsd.toFixed(),
      initialBaseQty: account.initialBaseQty.toFixed(),
      finalCashUsd: account.finalCashUsd.toFixed(),
      finalBaseQty: account.finalBaseQty.toFixed(),
      minCashUsd: account.minCashUsd.toFixed(),
      minBaseQty: account.minBaseQty.toFixed(),
    })),
    trades: result.trades.map((trade) => ({
      at: trade.at,
      executionAt: trade.executionAt,
      triggerVenueId: trade.triggerVenueId,
      buyVenueId: trade.buyVenueId,
      sellVenueId: trade.sellVenueId,
      signalGrossBps: trade.signalGrossBps.toFixed(),
      actualNetBps: trade.actualNetBps.toFixed(),
      baseAmount: trade.baseAmount.toFixed(),
      buyQuoteUsd: trade.buyQuoteUsd.toFixed(),
      buyFeeUsd: trade.buyFeeUsd.toFixed(),
      sellQuoteUsd: trade.sellQuoteUsd.toFixed(),
      sellFeeUsd: trade.sellFeeUsd.toFixed(),
      cashFlowUsd: trade.cashFlowUsd.toFixed(),
      residualSellBaseQty: trade.residualSellBaseQty.toFixed(),
      buyBookFetchedAt: trade.buyBookFetchedAt,
      sellBookFetchedAt: trade.sellBookFetchedAt,
      buyBookAgeMs: trade.buyBookAgeMs,
      sellBookAgeMs: trade.sellBookAgeMs,
      bookGapMs: trade.bookGapMs,
    })),
    terminal: result.terminal.map((venue) => ({
      venueId: venue.venueId,
      requestedBaseQty: venue.requestedBaseQty.toFixed(),
      soldBaseQty: venue.soldBaseQty.toFixed(),
      grossProceedsUsd: venue.grossProceedsUsd.toFixed(),
      feeUsd: venue.feeUsd.toFixed(),
      residualBaseQty: venue.residualBaseQty.toFixed(),
      residualValueUsd: venue.residualValueUsd.toFixed(),
      complete: venue.complete,
      reason: venue.reason,
    })),
    buyHoldTerminal: result.buyHoldTerminal.map((venue) => ({
      venueId: venue.venueId,
      requestedBaseQty: venue.requestedBaseQty.toFixed(),
      soldBaseQty: venue.soldBaseQty.toFixed(),
      grossProceedsUsd: venue.grossProceedsUsd.toFixed(),
      feeUsd: venue.feeUsd.toFixed(),
      residualBaseQty: venue.residualBaseQty.toFixed(),
      residualValueUsd: venue.residualValueUsd.toFixed(),
      complete: venue.complete,
      reason: venue.reason,
    })),
  };
}

function gridCsvRows(results: readonly GridRun[]): string {
  const header = [
    'label',
    'common_step',
    'clip_usd',
    'min_sell_usd',
    'min_net_bps',
    'initial_rounding',
    'dust_guard',
    'trades',
    'gateio_to_bitget_trades',
    'bitget_to_gateio_trades',
    'strategy_liquidation_pnl_usd',
    'buy_hold_liquidation_pnl_usd',
    'excess_usd',
    'max_drawdown_usd',
    'max_drawdown_bps',
    'liquidation_complete',
    'buy_hold_complete',
    'cash_conserved',
    'negative_balance',
    'initialization_complete',
    'qualified',
    'reasons',
    'terminal_residual_base_qty',
    'terminal_residual_value_usd',
  ].join(',');
  const rows = results.map(({ result, assessment }) => {
    const terminalResidual = result.terminal.reduce(
      (sum, venue) => sum.plus(venue.residualBaseQty),
      new Decimal(0),
    );
    const terminalResidualValue = result.terminal.reduce(
      (sum, venue) => sum.plus(venue.residualValueUsd),
      new Decimal(0),
    );
    return [
      result.parameters.label,
      result.parameters.commonStep.toFixed(),
      result.parameters.clipUsd.toFixed(),
      result.parameters.minSellUsd.toFixed(),
      result.parameters.minNetBps.toFixed(),
      result.parameters.initialInventoryRounding,
      String(result.parameters.dustGuard),
      String(result.trades.length),
      String(result.directions['gateio->bitget']?.actualTradeCount ?? 0),
      String(result.directions['bitget->gateio']?.actualTradeCount ?? 0),
      result.strategyLiquidationPnlUsd?.toFixed() ?? '',
      result.buyHoldLiquidationPnlUsd?.toFixed() ?? '',
      result.excessOverBuyHoldLiquidationUsd?.toFixed() ?? '',
      result.maxDrawdownUsd?.toFixed() ?? '',
      result.maxDrawdownBps?.toFixed() ?? '',
      String(result.liquidationComplete),
      String(result.buyHoldComplete),
      String(result.cashConservation.ok),
      String(result.negativeBalanceObserved),
      String(result.initializationComplete),
      String(assessment.qualified),
      assessment.reasons.join('|'),
      terminalResidual.toFixed(),
      terminalResidualValue.toFixed(),
    ].join(',');
  });
  return [header, ...rows].join('\n');
}

function tradesCsv(result: BardSimulationResult): string {
  const header = [
    'decision_at',
    'execution_at',
    'trigger_venue',
    'buy_venue',
    'sell_venue',
    'signal_gross_bps',
    'actual_net_bps',
    'base_amount',
    'buy_quote_usd',
    'buy_fee_usd',
    'sell_quote_usd',
    'sell_fee_usd',
    'cash_flow_usd',
    'residual_sell_base_qty',
    'buy_book_fetched_at',
    'sell_book_fetched_at',
    'buy_book_age_ms',
    'sell_book_age_ms',
    'book_gap_ms',
  ].join(',');
  const rows = result.trades.map((trade) =>
    [
      trade.at,
      trade.executionAt,
      trade.triggerVenueId,
      trade.buyVenueId,
      trade.sellVenueId,
      trade.signalGrossBps.toFixed(),
      trade.actualNetBps.toFixed(),
      trade.baseAmount.toFixed(),
      trade.buyQuoteUsd.toFixed(),
      trade.buyFeeUsd.toFixed(),
      trade.sellQuoteUsd.toFixed(),
      trade.sellFeeUsd.toFixed(),
      trade.cashFlowUsd.toFixed(),
      trade.residualSellBaseQty.toFixed(),
      trade.buyBookFetchedAt,
      trade.sellBookFetchedAt,
      trade.buyBookAgeMs,
      trade.sellBookAgeMs,
      trade.bookGapMs,
    ].join(','),
  );
  return [header, ...rows].join('\n');
}

function equityCsv(result: BardSimulationResult): string {
  const header = [
    'at',
    'strategy_cash_usd',
    'strategy_base_value_usd',
    'strategy_equity_usd',
    'strategy_pnl_usd',
    'strategy_drawdown_usd',
    'buy_hold_equity_usd',
    'buy_hold_pnl_usd',
    'buy_hold_drawdown_usd',
  ].join(',');
  const rows = (result.curve ?? []).map((point) =>
    [
      point.at,
      point.strategyCashUsd.toFixed(),
      point.strategyBaseValueUsd.toFixed(),
      point.strategyEquityUsd.toFixed(),
      point.strategyPnlUsd.toFixed(),
      point.strategyDrawdownUsd.toFixed(),
      point.buyHoldEquityUsd.toFixed(),
      point.buyHoldPnlUsd.toFixed(),
      point.buyHoldDrawdownUsd.toFixed(),
    ].join(','),
  );
  return [header, ...rows].join('\n');
}

function main(): void {
  const ticksDbPath = resolve(arg('--ticks-db', DEFAULT_TICKS_DB));
  const tradesDbPath = resolve(arg('--trades-db', DEFAULT_TRADES_DB));
  const outDir = resolve(arg('--out-dir', DEFAULT_OUT_DIR));
  mkdirSync(outDir, { recursive: true });

  const data = loadData(ticksDbPath, tradesDbPath);
  const baseline = runGrid(data, [baselineParameters()])[0]!;
  const coordinated = runGrid(data, buildCoordinatedGrid());
  const all = [baseline, ...coordinated];
  const qualified = all
    .filter((run) => run.assessment.qualified)
    .sort((left, right) => sortBardTrainingResults(left.result, right.result));
  const selected = qualified[0] ?? null;

  const complete = all
    .filter(
      (run) =>
        run.result.liquidationComplete &&
        run.result.buyHoldComplete &&
        run.result.strategyLiquidationPnlUsd !== null,
    )
    .sort((left, right) => sortBardTrainingResults(left.result, right.result));
  const diagnosticRun = selected ?? complete[0] ?? all[0]!;
  const diagnostic = rerunWithCurve(data, diagnosticRun.result.parameters);
  assertNonNegativeBalances(diagnostic);
  const diagnosticAssessment = assessBardTrainingCandidate(diagnostic);

  const decision =
    selected === null
      ? {
          status: 'reject',
          reason: 'no_training_parameter_meets_all_qualification_checks',
          qualifiedCount: 0,
          selectedLabel: null,
          liveTradingAllowed: false,
          forwardTestRequired: true,
          validationStatus: 'not_validated_no_out_of_sample_data_read',
        }
      : {
          status: 'training_candidate',
          reason: 'training_only_candidate_requires_unseen_forward_test',
          qualifiedCount: qualified.length,
          selectedLabel: selected.result.parameters.label,
          liveTradingAllowed: false,
          forwardTestRequired: true,
          validationStatus: 'not_validated_no_out_of_sample_data_read',
        };

  const rejectionsAcrossGrid = new Map<string, number>();
  for (const run of all) {
    for (const [reason, count] of Object.entries(run.result.rejections)) {
      rejectionsAcrossGrid.set(reason, (rejectionsAcrossGrid.get(reason) ?? 0) + count);
    }
  }
  const rejectionSummary = Object.fromEntries(
    [...rejectionsAcrossGrid.entries()].sort((left, right) => right[1] - left[1]),
  );
  const positiveComplete = complete.filter(
    (run) =>
      run.result.strategyLiquidationPnlUsd !== null && run.result.strategyLiquidationPnlUsd.gt(0),
  ).length;
  const beatsBuyHold = complete.filter(
    (run) =>
      run.result.excessOverBuyHoldLiquidationUsd !== null &&
      run.result.excessOverBuyHoldLiquidationUsd.gt(0),
  ).length;

  const report = {
    generatedAt: new Date().toISOString(),
    research: {
      question:
        'BARD training-window sizing and inventory coordination with complete terminal liquidation, cash conservation, buy-hold and drawdown',
      symbol: BARD_TRAINING_SYMBOL,
      immutableTrainingOnly: true,
      latencyMs: LATENCY_MS,
      maxBookAgeMs: MAX_BOOK_AGE_MS,
      initialCashUsdPerVenue: INITIAL_CASH_USD.toFixed(),
      initialBaseUsdPerVenue: INITIAL_BASE_USD.toFixed(),
      initialNavUsd: INITIAL_CASH_USD.plus(INITIAL_BASE_USD).mul(BARD_VENUE_IDS.length).toFixed(),
      qualification: {
        minimumTwoLegFills: 50,
        bothDirectionsRequired: true,
        completeTerminalLiquidationRequired: true,
        cashConservationRequired: true,
        positiveAbsoluteLiquidationPnlRequired: true,
        mustBeatSameInventoryBuyHoldRequired: true,
      },
    },
    constraints: Object.fromEntries(
      BARD_VENUE_IDS.map((venueId) => {
        const spec = BARD_VENUE_SPECS[venueId];
        return [
          venueId,
          {
            amountStep: spec.amountStep.toFixed(),
            minAmount: spec.minAmount.toFixed(),
            minNotionalUsd: spec.minNotional.toFixed(),
            takerFeeBpsAssumption: spec.feeBps.toFixed(),
          },
        ];
      }),
    ),
    dataAudit: data.audit,
    methodology: {
      entry:
        'Trigger on a real BARD book update; require a positive top-of-book cross-venue signal; execute both legs against the latest as-of book at trigger time + 250 ms.',
      duplicateSuppression:
        'An unchanged executable-side content pair is reusable only after new relevant public trades on both execution sides have covered the prior simulated base-quantity consumption.',
      sizing:
        'Target clip and actual order quantity are bounded jointly by buy-venue cash, sell-venue base inventory, both-leg executable depth, the common BARD quantity step, venue minimum amounts/notionals, and the requested minimum sell notional.',
      dustPolicy:
        'A sale leaving positive sell-venue inventory below that venue minimum executable order is rejected. Terminal liquidation sells a residual only when the full order satisfies amount step, minimum amount, minimum notional and available depth; otherwise the residual remains explicit and the run is not liquidatable.',
      accounting:
        'Decimal only. Cash is debited for buy quote plus fee and credited for sell quote minus fee. Per-venue base and cash must remain non-negative. A transaction-level expected cash total is compared with actual cash.',
      buyHold:
        'Same initial cash and taker-built base inventory per venue. Terminal sale uses the final as-of bid and taker fee, with the same minimum-order checks.',
      search:
        'Full 27-minute training window only. The grid varies common step, clip, minimum sell notional and net-bps threshold. No post-13:50:45 row is queried or used to select parameters.',
    },
    grid: {
      coordinatedParameterSets: coordinated.length,
      totalRunsIncludingBaseline: all.length,
      initializationComplete: all.filter((run) => run.result.initializationComplete).length,
      completeLiquidationRuns: complete.length,
      completePositiveRuns: positiveComplete,
      completeRunsBeatingBuyHold: beatsBuyHold,
      qualifiedRuns: qualified.length,
      rejectionSummary,
      runs: all
        .sort((left, right) => sortBardTrainingResults(left.result, right.result))
        .map((run) => compactResult(run.result, run.assessment)),
    },
    baseline: compactResult(baseline.result, baseline.assessment),
    decision,
    diagnostic: {
      label: diagnostic.parameters.label,
      qualification: diagnosticAssessment,
      summary: compactResult(diagnostic, diagnosticAssessment),
      details: fullDiagnostic(diagnostic),
    },
    caveats: [
      'Public websocket L2 and public trades only; no private order acknowledgements, queue position, rejection probability, or exchange IOC/FOK response.',
      'Gate 2.97 bps and Bitget 2 bps are historical fee assumptions, not new private fee evidence.',
      'No asset transfer or borrowing is assumed. Each venue inventory is independent.',
      'No data at or after the 13:50:45 Singapore training cutoff was read; therefore nothing in this report is an out-of-sample validation.',
      'Repeated displayed liquidity is not treated as repeated independent arbitrage unless relevant public trade activity changes on both executable sides.',
    ],
  };

  const reportPath = resolve(outDir, 'report.json');
  const gridPath = resolve(outDir, 'grid.csv');
  const tradesPath = resolve(outDir, `${selected === null ? 'diagnostic' : 'selected'}-trades.csv`);
  const equityPath = resolve(outDir, `${selected === null ? 'diagnostic' : 'selected'}-equity.csv`);
  writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  writeFileSync(gridPath, `${gridCsvRows(all)}\n`, 'utf8');
  writeFileSync(tradesPath, `${tradesCsv(diagnostic)}\n`, 'utf8');
  writeFileSync(equityPath, `${equityCsv(diagnostic)}\n`, 'utf8');

  console.log(
    JSON.stringify(
      {
        outDir,
        report: reportPath,
        grid: gridPath,
        trades: tradesPath,
        equity: equityPath,
        dataAudit: {
          windowStartUtc: report.dataAudit.windowStartUtc,
          windowEndUtc: report.dataAudit.windowEndUtc,
          books: report.dataAudit.books,
          trades: report.dataAudit.trades,
          datasetFingerprint: report.dataAudit.datasetFingerprint,
        },
        decision,
        baseline: {
          trades: baseline.result.trades.length,
          strategyPnl: baseline.result.strategyLiquidationPnlUsd?.toFixed() ?? null,
          buyHoldPnl: baseline.result.buyHoldLiquidationPnlUsd?.toFixed() ?? null,
          terminalReasons: baseline.result.terminalReasons,
        },
        diagnostic: {
          label: diagnostic.parameters.label,
          trades: diagnostic.trades.length,
          strategyPnl: diagnostic.strategyLiquidationPnlUsd?.toFixed() ?? null,
          buyHoldPnl: diagnostic.buyHoldLiquidationPnlUsd?.toFixed() ?? null,
          maxDrawdown: diagnostic.maxDrawdownUsd?.toFixed() ?? null,
          reasons: diagnosticAssessment.reasons,
        },
      },
      null,
      2,
    ),
  );
}

try {
  main();
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
