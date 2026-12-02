import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Decimal } from '@arb/core';
import {
  DGAI_CONSTRAINTS,
  DGAI_FEES_BPS,
  DGAI_LATENCY_MS,
  DGAI_MAX_BOOK_AGE_MS,
  DGAI_TRAINING_WINDOW_MS,
  loadDgaiTrainingWindow,
  selectDgaiTrainingParameters,
  simulateDgaiInventoryRun,
  type DgaiInventoryPolicy,
  type DgaiRunResult,
  type DgaiSelectionCandidate,
} from './lib/dgai-training.js';

function arg(name: string, fallback: string): string {
  const index = process.argv.indexOf(name);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1]! : fallback;
}

function decimalString(value: Decimal | null): string | null {
  return value === null ? null : value.toFixed();
}

function policySlug(policy: DgaiInventoryPolicy): string {
  return policy === 'none' ? 'baseline' : 'residual-guard';
}

function candidateId(clipUsd: Decimal, minNetBps: Decimal, policy: DgaiInventoryPolicy): string {
  return `dgai-clip${clipUsd.toFixed()}-min${minNetBps.toFixed()}-${policySlug(policy)}`;
}

function serializeRun(id: string, result: DgaiRunResult): Record<string, unknown> {
  return {
    id,
    clipUsd: result.options.clipUsd.toFixed(),
    minNetBps: result.options.minNetBps.toFixed(),
    inventoryPolicy: result.options.inventoryPolicy,
    latencyMs: result.options.latencyMs,
    maxBookAgeMs: result.options.maxBookAgeMs,
    initialUsdtUsd: result.options.initialUsdt.toFixed(),
    initialBaseUsd: result.options.initialBaseUsd.toFixed(),
    feesBps: Object.fromEntries(
      Object.entries(result.options.feesBps).map(([venueId, value]) => [venueId, value.toFixed()]),
    ),
    window: {
      captureStartAt: result.window.captureStartAt,
      captureStartIso: new Date(result.window.captureStartAt).toISOString(),
      cutoffAt: result.window.cutoffAt,
      cutoffIso: new Date(result.window.cutoffAt).toISOString(),
      windowMs: result.window.windowMs,
      firstAt: result.window.firstAt,
      firstIso: new Date(result.window.firstAt).toISOString(),
      lastAt: result.window.lastAt,
      lastIso: new Date(result.window.lastAt).toISOString(),
      rowsRead: result.window.rowsRead,
      venueBookCounts: result.window.venueBookCounts,
    },
    initial: Object.fromEntries(
      Object.entries(result.initial).map(([venueId, record]) => [
        venueId,
        {
          buildBookId: record.buildBookId,
          buildBookFetchedAt: record.buildBookFetchedAt,
          startingCashUsd: record.startingCashUsd.toFixed(),
          buildQuoteSpentUsd: record.buildQuoteSpentUsd.toFixed(),
          buildFeeUsd: record.buildFeeUsd.toFixed(),
          usdtAfterBuildUsd: record.usdtAfterBuildUsd.toFixed(),
          baseQty: record.baseQty.toFixed(),
          baseMarkPrice: record.baseMarkPrice.toFixed(),
          baseCostUsd: record.baseCostUsd.toFixed(),
        },
      ]),
    ),
    initialNavUsd: result.initialNavUsd.toFixed(),
    tradeCount: result.metrics.tradeCount,
    directionCount: result.metrics.directionCount,
    twoWay: result.metrics.twoWay,
    completeLiquidation: result.metrics.completeLiquidation,
    strategyPnlUsd: decimalString(result.metrics.strategyPnlUsd),
    buyHoldLiquidationPnlUsd: decimalString(result.metrics.buyHoldLiquidationPnlUsd),
    beatsBuyHoldLiquidation: result.metrics.beatsBuyHoldLiquidation,
    unknown: result.unknown,
    rejections: result.rejections,
    directions: Object.fromEntries(
      Object.entries(result.directions).map(([key, value]) => [
        key,
        {
          triggerEvaluations: value.triggerEvaluations,
          grossSignalCount: value.grossSignalCount,
          probeAttempts: value.probeAttempts,
          probeNetPositiveCount: value.probeNetPositiveCount,
          actualTradeCount: value.actualTradeCount,
          actualCashFlowUsd: value.actualCashFlowUsd.toFixed(),
        },
      ]),
    ),
    minimumBalances: Object.fromEntries(
      Object.entries(result.minimumBalances).map(([venueId, value]) => [
        venueId,
        {
          minUsdtUsd: value.minUsdtUsd.toFixed(),
          minBaseQty: value.minBaseQty.toFixed(),
        },
      ]),
    ),
    finalBeforeLiquidation: Object.fromEntries(
      Object.entries(result.finalBeforeLiquidation).map(([venueId, value]) => [
        venueId,
        {
          usdtUsd: value.usdtUsd.toFixed(),
          baseQty: value.baseQty.toFixed(),
          lastMidPrice: value.lastMidPrice.toFixed(),
          baseValueUsd: value.baseValueUsd.toFixed(),
        },
      ]),
    ),
    liquidation: {
      at: result.liquidation.at,
      venues: Object.fromEntries(
        Object.entries(result.liquidation.venues).map(([venueId, value]) => [
          venueId,
          {
            preBaseQty: value.preBaseQty.toFixed(),
            soldBaseQty: value.soldBaseQty.toFixed(),
            grossProceedsUsd: value.grossProceedsUsd.toFixed(),
            feeUsd: value.feeUsd.toFixed(),
            residualBaseQty: value.residualBaseQty.toFixed(),
            cashAfterUsd: value.cashAfterUsd.toFixed(),
            complete: value.complete,
            unknown: value.unknown,
          },
        ]),
      ),
      totalBaseBefore: result.liquidation.totalBaseBefore.toFixed(),
      totalGrossProceedsUsd: result.liquidation.totalGrossProceedsUsd.toFixed(),
      totalFeesUsd: result.liquidation.totalFeesUsd.toFixed(),
      residualBaseQty: result.liquidation.residualBaseQty.toFixed(),
      finalCashUsd: result.liquidation.finalCashUsd.toFixed(),
      complete: result.liquidation.complete,
      strategyPnlUsd: decimalString(result.liquidation.strategyPnlUsd),
    },
    buyHold: {
      venues: Object.fromEntries(
        Object.entries(result.buyHold.venues).map(([venueId, value]) => [
          venueId,
          {
            finalMidPrice: value.finalMidPrice.toFixed(),
            finalBidPrice: value.finalBidPrice.toFixed(),
            initialBaseQty: value.initialBaseQty.toFixed(),
            markValueUsd: value.markValueUsd.toFixed(),
            liquidationValueUsd: value.liquidationValueUsd.toFixed(),
            residualBaseQty: value.residualBaseQty.toFixed(),
            complete: value.complete,
            unknown: value.unknown,
          },
        ]),
      ),
      markToMarketPnlUsd: decimalString(result.buyHold.markToMarketPnlUsd),
      liquidationPnlUsd: decimalString(result.buyHold.liquidationPnlUsd),
      residualBaseQty: result.buyHold.residualBaseQty.toFixed(),
      complete: result.buyHold.complete,
    },
    cashConservation: {
      initialNavUsd: result.cashConservation.initialNavUsd.toFixed(),
      initialBaseCostUsd: result.cashConservation.initialBaseCostUsd.toFixed(),
      initialCashAfterBuildUsd: result.cashConservation.initialCashAfterBuildUsd.toFixed(),
      tradeCashFlowUsd: result.cashConservation.tradeCashFlowUsd.toFixed(),
      liquidationGrossProceedsUsd: result.cashConservation.liquidationGrossProceedsUsd.toFixed(),
      liquidationFeesUsd: result.cashConservation.liquidationFeesUsd.toFixed(),
      finalCashUsd: result.cashConservation.finalCashUsd.toFixed(),
      preLiquidationCashIdentityResidualUsd:
        result.cashConservation.preLiquidationCashIdentityResidualUsd.toFixed(),
      finalCashIdentityResidualUsd: result.cashConservation.finalCashIdentityResidualUsd.toFixed(),
      pnlIdentityResidualUsd: result.cashConservation.pnlIdentityResidualUsd.toFixed(),
      totalBaseBeforeTrades: result.cashConservation.totalBaseBeforeTrades.toFixed(),
      totalBaseAfterTrades: result.cashConservation.totalBaseAfterTrades.toFixed(),
      totalBaseBeforeLiquidation: result.cashConservation.totalBaseBeforeLiquidation.toFixed(),
      balanced: result.cashConservation.balanced,
    },
    eventAudit: result.eventAudit,
    trades: result.trades.map((trade) => ({
      at: trade.at,
      triggerId: trade.triggerId,
      triggerFetchedAt: trade.triggerFetchedAt,
      triggerVenueId: trade.triggerVenueId,
      buyVenueId: trade.buyVenueId,
      sellVenueId: trade.sellVenueId,
      signalGrossBps: trade.signalGrossBps.toFixed(),
      executableNetBps: trade.executableNetBps.toFixed(),
      actualNetBps: trade.actualNetBps.toFixed(),
      baseAmount: trade.baseAmount.toFixed(),
      buyQuoteUsd: trade.buyQuoteUsd.toFixed(),
      buyFeeUsd: trade.buyFeeUsd.toFixed(),
      sellQuoteUsd: trade.sellQuoteUsd.toFixed(),
      sellFeeUsd: trade.sellFeeUsd.toFixed(),
      cashFlowUsd: trade.cashFlowUsd.toFixed(),
      cumulativeCashFlowUsd: trade.cumulativeCashFlowUsd.toFixed(),
      buyBookId: trade.buyBookId,
      sellBookId: trade.sellBookId,
      buyBookFetchedAt: trade.buyBookFetchedAt,
      sellBookFetchedAt: trade.sellBookFetchedAt,
      buyBookAgeMs: trade.buyBookAgeMs,
      sellBookAgeMs: trade.sellBookAgeMs,
      bookGapMs: trade.bookGapMs,
      partial: trade.partial,
      partialReasons: trade.partialReasons,
      buyLevelsConsumed: trade.buyLevelsConsumed,
      sellLevelsConsumed: trade.sellLevelsConsumed,
      postTradeBuyBase: trade.postTradeBuyBase.toFixed(),
      postTradeSellBase: trade.postTradeSellBase.toFixed(),
    })),
  };
}

function serializeSelectionCandidate(candidate: DgaiSelectionCandidate): Record<string, unknown> {
  return {
    id: candidate.id,
    clipUsd: candidate.clipUsd.toFixed(),
    minNetBps: candidate.minNetBps.toFixed(),
    inventoryPolicy: candidate.inventoryPolicy,
    durationMs: candidate.durationMs,
    tradeCount: candidate.tradeCount,
    directionCount: candidate.directionCount,
    completeLiquidation: candidate.completeLiquidation,
    strategyPnlUsd: decimalString(candidate.strategyPnlUsd),
    buyHoldLiquidationPnlUsd: decimalString(candidate.buyHoldLiquidationPnlUsd),
    cashBalanced: candidate.cashBalanced,
    unknown: candidate.unknown,
  };
}

function csvCell(value: string | number | null | undefined): string {
  return value === null || value === undefined ? '' : String(value);
}

function buildTradeCsv(results: readonly { id: string; result: DgaiRunResult }[]): string {
  const header = [
    'candidate',
    'event',
    'at',
    'trigger_id',
    'trigger_venue',
    'buy_venue',
    'sell_venue',
    'base_amount',
    'buy_quote_usd',
    'buy_fee_usd',
    'sell_quote_usd',
    'sell_fee_usd',
    'cash_flow_usd',
    'cumulative_cash_flow_usd',
    'executable_net_bps',
    'actual_net_bps',
    'partial',
    'partial_reasons',
    'post_trade_buy_base',
    'post_trade_sell_base',
  ];
  const rows: string[] = [header.join(',')];
  for (const { id, result } of results) {
    result.trades.forEach((trade, index) => {
      rows.push(
        [
          id,
          `trade_${index + 1}`,
          trade.at,
          trade.triggerId,
          trade.triggerVenueId,
          trade.buyVenueId,
          trade.sellVenueId,
          trade.baseAmount.toFixed(),
          trade.buyQuoteUsd.toFixed(),
          trade.buyFeeUsd.toFixed(),
          trade.sellQuoteUsd.toFixed(),
          trade.sellFeeUsd.toFixed(),
          trade.cashFlowUsd.toFixed(),
          trade.cumulativeCashFlowUsd.toFixed(),
          trade.executableNetBps.toFixed(),
          trade.actualNetBps.toFixed(),
          trade.partial ? 'true' : 'false',
          trade.partialReasons.join('|'),
          trade.postTradeBuyBase.toFixed(),
          trade.postTradeSellBase.toFixed(),
        ]
          .map(csvCell)
          .join(','),
      );
    });
    rows.push(
      [
        id,
        'terminal_liquidation',
        result.liquidation.at,
        '',
        '',
        '',
        '',
        result.liquidation.totalBaseBefore.toFixed(),
        '',
        '',
        result.liquidation.totalGrossProceedsUsd.toFixed(),
        result.liquidation.totalFeesUsd.toFixed(),
        '',
        '',
        '',
        '',
        result.liquidation.complete ? 'complete' : 'UNKNOWN',
        result.unknown.join('|'),
        '',
        result.liquidation.residualBaseQty.toFixed(),
      ]
        .map(csvCell)
        .join(','),
    );
  }
  return `${rows.join('\n')}\n`;
}

function main(): void {
  const dbPath = resolve(arg('--db', 'data/ticks/strict-i/ws-ticks.sqlite'));
  const outDir = resolve(arg('--out-dir', 'data/backtests/strict-i/dgai-training'));
  const minTrainingTrades = Number(arg('--min-training-trades', '50'));
  if (!Number.isInteger(minTrainingTrades) || minTrainingTrades < 1) {
    throw new Error('--min-training-trades must be a positive integer');
  }

  const window = loadDgaiTrainingWindow(dbPath, DGAI_TRAINING_WINDOW_MS);
  const runs: { id: string; result: DgaiRunResult }[] = [];
  for (const clip of ['3', '5']) {
    for (const minNet of ['0', '1']) {
      for (const inventoryPolicy of ['none', 'liquidatable_residual_guard'] as const) {
        const clipUsd = new Decimal(clip);
        const minNetBps = new Decimal(minNet);
        const id = candidateId(clipUsd, minNetBps, inventoryPolicy);
        const result = simulateDgaiInventoryRun(window, { clipUsd, minNetBps, inventoryPolicy });
        runs.push({ id, result });
      }
    }
  }

  const selectionCandidates: DgaiSelectionCandidate[] = runs.map(({ id, result }) => ({
    id,
    clipUsd: result.options.clipUsd,
    minNetBps: result.options.minNetBps,
    inventoryPolicy: result.options.inventoryPolicy,
    durationMs: result.window.lastAt - result.window.firstAt,
    tradeCount: result.metrics.tradeCount,
    directionCount: result.metrics.directionCount,
    completeLiquidation: result.metrics.completeLiquidation,
    strategyPnlUsd: result.metrics.strategyPnlUsd,
    buyHoldLiquidationPnlUsd: result.metrics.buyHoldLiquidationPnlUsd,
    cashBalanced: result.cashConservation.balanced,
    unknown: result.unknown,
  }));
  const selection = selectDgaiTrainingParameters(selectionCandidates, {
    minTrainingTrades,
    minDirections: 2,
    minDurationMs: 30 * 60 * 1_000,
  });
  const generatedAt = new Date().toISOString();

  mkdirSync(outDir, { recursive: true });
  const windowPayload = {
    generatedAt,
    db: dbPath,
    trainingOnly: true,
    cutoffRule: 'capture_start + 35 minutes',
    captureStartAt: window.captureStartAt,
    captureStartIso: new Date(window.captureStartAt).toISOString(),
    cutoffAt: window.cutoffAt,
    cutoffIso: new Date(window.cutoffAt).toISOString(),
    firstAt: window.firstAt,
    firstIso: new Date(window.firstAt).toISOString(),
    lastAt: window.lastAt,
    lastIso: new Date(window.lastAt).toISOString(),
    rowsRead: window.rowsRead,
    venueBookCounts: window.venueBookCounts,
    postCutoffRowsRead: 0,
    forwardTestRun: false,
  };
  const resultsPayload = {
    generatedAt,
    researchOnly: true,
    simulationOnly: true,
    executionModel: 'taker_walk_asof_received_books_plus_fixed_latency',
    dataPolicy: {
      trainingOnly: true,
      window: 'capture_start_to_capture_start_plus_35m',
      forwardTestRun: false,
      forwardTestDataRead: false,
    },
    constraints: Object.fromEntries(
      Object.entries(DGAI_CONSTRAINTS).map(([venueId, value]) => [
        venueId,
        {
          amountStep: value.amountStep.toFixed(),
          minAmount: value.minAmount === null ? null : value.minAmount.toFixed(),
          minNotional: value.minNotional === null ? null : value.minNotional.toFixed(),
        },
      ]),
    ),
    feesBps: Object.fromEntries(
      Object.entries(DGAI_FEES_BPS).map(([venueId, value]) => [venueId, value.toFixed()]),
    ),
    latencyMs: DGAI_LATENCY_MS,
    maxBookAgeMs: DGAI_MAX_BOOK_AGE_MS,
    initialBalances: {
      perVenueUsdtUsd: '5',
      perVenueBaseUsd: '5',
      perVenueInitialNavUsd: '10',
      portfolioInitialNavUsd: '20',
    },
    window: windowPayload,
    candidates: runs.map(({ id, result }) => serializeRun(id, result)),
  };
  const selectionPayload = {
    generatedAt,
    trainingOnly: true,
    selectionUsesTestData: false,
    forwardTestRun: false,
    criteria: {
      minTrainingTrades,
      minDirections: 2,
      minDurationMs: 30 * 60 * 1_000,
    },
    status: selection.status,
    selectedParameters:
      selection.selected === null ? null : serializeSelectionCandidate(selection.selected),
    bestObserved:
      selection.bestObserved === null ? null : serializeSelectionCandidate(selection.bestObserved),
    eligibleIds: selection.eligibleIds,
    reasons: selection.reasons,
    candidates: selectionCandidates.map(serializeSelectionCandidate),
  };
  const eol = String.fromCharCode(10);
  writeFileSync(join(outDir, 'training-window.json'), JSON.stringify(windowPayload, null, 2) + eol);
  writeFileSync(
    join(outDir, 'training-results.json'),
    JSON.stringify(resultsPayload, null, 2) + eol,
  );
  writeFileSync(join(outDir, 'selection.json'), JSON.stringify(selectionPayload, null, 2) + eol);
  writeFileSync(join(outDir, 'training-trades.csv'), buildTradeCsv(runs));
  console.log(
    JSON.stringify(
      {
        outDir,
        window: {
          captureStartIso: windowPayload.captureStartIso,
          cutoffIso: windowPayload.cutoffIso,
          rowsRead: window.rowsRead,
          venueBookCounts: window.venueBookCounts,
        },
        selection: {
          status: selection.status,
          selectedParameters: selectionPayload.selectedParameters,
          bestObserved: selectionPayload.bestObserved,
          reasons: selection.reasons,
        },
        candidates: resultsPayload.candidates.map((candidate) => ({
          id: candidate.id,
          tradeCount: candidate.tradeCount,
          directionCount: candidate.directionCount,
          completeLiquidation: candidate.completeLiquidation,
          strategyPnlUsd: candidate.strategyPnlUsd,
          cashBalanced: candidate.cashConservation,
        })),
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
