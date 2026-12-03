import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Decimal } from '@arb/core';
import {
  VENUES,
  ZERO,
  TEN_THOUSAND,
  clusterDirectionEvents,
  countDirectionTransitions,
  cycleLegs,
  decimalNumber,
  decimalString,
  executeCyclePlan,
  fillPairAtBooks,
  latestBookAtOrBefore,
  midPrice,
  parseBookLevels,
  planCycle,
  type Book,
  type DirectionEvent,
  type PairFill,
  type VenueId,
  type VenueState,
} from './ds-group-g-lib.js';

const DB_PATH = resolve('data/backtests/two-way/account-fee-assumption-15min.sqlite');
const OUT_JSON = resolve('.audit-tmp/ds-group-g.json');
const OUT_DIR = resolve('data/backtests/ds-group-g');
const TRANSFER_METADATA_PATH = resolve(OUT_DIR, 'transfer-metadata.json');
const LATENCY_MS = 250;
const MAX_BOOK_AGE_MS = 5_000;
const MAX_PAIR_SKEW_MS = 1_500;
const TRAIN_FRACTION = 0.7;
const EPISODE_GAP_MS = 10_000;
const INITIAL_CASH_USD = new Decimal(5);
const INITIAL_BASE_USD = new Decimal(5);
const DEPTH_LEVELS = 20;
const CLIPS = [new Decimal(1), new Decimal(5)] as const;
const MIN_NETS = [new Decimal(0), new Decimal(2)] as const;
const STRICT_MIN_CLIP_USD = new Decimal(3);
const MIN_TRADES = 50;
const MIN_SPLIT_DURATION_MS = 30 * 60 * 1_000;
const MIN_TRADE_NOTIONAL_USD = new Decimal('0.01');
const STRICT_PASS = false;

interface CandidateRow {
  sessionId: string;
  identityKey: string;
  base: string;
  venueIds: VenueId[];
}

interface FeeInfo {
  bps: Decimal;
  status: 'ACCOUNT_FEE_ASSUMPTION' | 'PUBLIC_FALLBACK_ASSUMPTION';
  source: string;
}

type FeeMap = Partial<Record<VenueId, FeeInfo>>;

interface PublicTradeSummary {
  dedupKey: 'venue_id|trade_key';
  totalRows: number;
  uniqueTrades: number;
  byVenue: Record<
    string,
    {
      rows: number;
      unique: number;
      buyAggressor: number;
      sellAggressor: number;
      unknownAggressor: number;
    }
  >;
}

interface AssetData {
  sessionId: string;
  identityKey: string;
  base: string;
  venueIds: VenueId[];
  books: Map<VenueId, Book[]>;
  fees: FeeMap;
  rowsRead: number;
  invalidRows: number;
  firstAt: number;
  lastAt: number;
  coverage: Record<
    string,
    { books: number; firstAt: number | null; lastAt: number | null; maxGapMs: number | null }
  >;
  publicTrades: PublicTradeSummary;
}

interface TradeRecord {
  at: number;
  decisionAt: number;
  triggerVenue: VenueId | 'cycle';
  direction: string;
  kind: 'pair' | 'cycle';
  baseQuantity: Decimal;
  buyQuote: Decimal;
  buyFee: Decimal;
  sellQuote: Decimal;
  sellFee: Decimal;
  cashFlow: Decimal;
  cumulativeCashFlow: Decimal;
  equityMarkPnl: Decimal | null;
  partial: string[];
  buyBookAt: number | null;
  sellBookAt: number | null;
  bookSkewMs: number | null;
  cycleClosed?: boolean;
  cyclePartialReason?: string | null;
  cycleLegs?: string[];
  postBalances: Record<string, { cashUsd: string; baseQty: string }>;
}

interface RunResult {
  name: 'train' | 'test' | 'continuous';
  venues: VenueId[];
  startAt: number;
  endAt: number;
  durationMs: number;
  triggerCount: number;
  referenceSignalCount: number;
  executionProbeCount: number;
  maxReferenceNetBps: Decimal | null;
  maxActualNetBps: Decimal | null;
  trades: TradeRecord[];
  closedCycles: number;
  incompleteCycles: number;
  directionCounts: Record<string, number>;
  directionTransitions: number;
  bidirectionalTradeClusters: number;
  rawSignalClusters: {
    samples: number;
    byDirection: Record<string, number>;
    bidirectionalClusters: number;
  };
  rejections: Record<string, number>;
  unknown: string[];
  initialFeesUsd: Decimal;
  terminalFeesUsd: Decimal;
  cashFlowPnlUsd: Decimal;
  finalCashUsd: Decimal | null;
  residualBaseQty: Decimal | null;
  strategyPnlUsd: Decimal | null;
  buyHoldPnlUsd: Decimal | null;
  strategyVsBuyHoldUsd: Decimal | null;
  minBalances: Record<string, { minCashUsd: string; minBaseQty: string }>;
  status: string;
  failureReasons: string[];
}

interface PairCombo {
  base: string;
  venuePair: string;
  clipUsd: Decimal;
  minNetBps: Decimal;
  train: RunResult;
  test: RunResult;
  selectedOnTrain: boolean;
  status: string;
}

interface CycleCombo {
  base: string;
  cycle: string;
  minNetBps: Decimal;
  train: RunResult;
  test: RunResult;
  selectedOnTrain: boolean;
  status: string;
}

interface TransferRouteAudit {
  base: string;
  cycle: string;
  segments: Array<Record<string, unknown>>;
  knownWithdrawalFeeUsdLowerBound: string | null;
  knownWithdrawalFeeBpsAt5Usd: string | null;
  bestPairSignalNetBps: string | null;
  bestPairSignalUsdAt5Usd: string | null;
  transferArrivalMs: number | null;
  transferTimeStatus: string;
  verdict: string;
  strictPass: boolean;
  reasons: string[];
}

interface TrumpSignal {
  at: number;
  atIso: string;
  direction: string;
  signalNetBps: string;
  signalGrossBps: string;
  signalBaseAmount: string;
  executionNetBps: string | null;
  executionStatus: string;
  executionBuyBookAt: number | null;
  executionSellBookAt: number | null;
}

interface TrumpEpisode {
  direction: string;
  startAt: number;
  endAt: number;
  startAtIso: string;
  endAtIso: string;
  samples: number;
  peakSignalNetBps: string;
  peakExecutionNetBps: string | null;
  executionPositiveSamples: number;
}

interface TrumpAudit {
  base: string;
  venues: string[];
  positiveSignalCount: number;
  executionPositiveCount: number;
  directionSummary: Record<string, unknown>;
  episodes: TrumpEpisode[];
  forwardAfterReverseMinGapMs: number | null;
  reverseAfterForwardMinGapMs: number | null;
  bidirectionalWithin10s: boolean;
  bidirectionalWithin120s: boolean;
  executableOppositeWithin120s: boolean;
  selectedPairInventoryClosure: Record<string, unknown> | null;
  verdict: string;
  signals: TrumpSignal[];
}

interface TransferNetworkMeta {
  network: string;
  withdrawEnabled: boolean;
  depositEnabled: boolean;
  withdrawFee: string | null;
  minWithdrawAmount: string | null;
}

interface TransferMetadata {
  generatedAt: string;
  venues: Record<
    string,
    {
      ok: boolean;
      selected?: Record<string, { code: string; networks: TransferNetworkMeta[] }>;
    }
  >;
}

function loadTransferMetadata(path: string): TransferMetadata | null {
  if (!existsSync(path)) return null;
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as TransferMetadata;
  return parsed?.venues ? parsed : null;
}

function normalizeNetwork(network: string): string {
  const value = network.trim().toUpperCase();
  if (['BSC', 'BEP20', 'BNB SMART CHAIN'].includes(value)) return 'BSC';
  if (['ERC20', 'ETH', 'ETHEREUM'].includes(value)) return 'ERC20';
  if (['OP', 'OPTIMISM'].includes(value)) return 'OPTIMISM';
  if (['AVAXC', 'AVAXCCHAIN'].includes(value)) return 'AVAXC';
  return value;
}

function findTransferRoute(
  metadata: TransferMetadata,
  fromVenueId: VenueId,
  toVenueId: VenueId,
  code: string,
): {
  network: string;
  withdrawFee: string | null;
  minWithdrawAmount: string | null;
  sourceNetwork: TransferNetworkMeta;
  targetNetwork: TransferNetworkMeta;
} | null {
  const source = metadata.venues[fromVenueId]?.selected?.[code.toUpperCase()];
  const target = metadata.venues[toVenueId]?.selected?.[code.toUpperCase()];
  if (!source || !target) return null;
  const routes: Array<{
    network: string;
    sourceNetwork: TransferNetworkMeta;
    targetNetwork: TransferNetworkMeta;
  }> = [];
  for (const sourceNetwork of source.networks) {
    if (!sourceNetwork.withdrawEnabled) continue;
    for (const targetNetwork of target.networks) {
      if (!targetNetwork.depositEnabled) continue;
      if (normalizeNetwork(sourceNetwork.network) !== normalizeNetwork(targetNetwork.network))
        continue;
      routes.push({ network: sourceNetwork.network, sourceNetwork, targetNetwork });
    }
  }
  routes.sort((left, right) => {
    const leftKnown =
      left.sourceNetwork.withdrawFee !== null && left.sourceNetwork.minWithdrawAmount !== null
        ? 1
        : 0;
    const rightKnown =
      right.sourceNetwork.withdrawFee !== null && right.sourceNetwork.minWithdrawAmount !== null
        ? 1
        : 0;
    return rightKnown - leftKnown || left.network.localeCompare(right.network);
  });
  const selected = routes[0];
  if (!selected) return null;
  return {
    network: selected.network,
    withdrawFee: selected.sourceNetwork.withdrawFee,
    minWithdrawAmount: selected.sourceNetwork.minWithdrawAmount,
    sourceNetwork: selected.sourceNetwork,
    targetNetwork: selected.targetNetwork,
  };
}

function buildTransferRouteAudit(
  asset: AssetData,
  cycle: readonly [VenueId, VenueId, VenueId],
  metadata: TransferMetadata,
  bestPairSignalNetBps: Decimal | null,
): TransferRouteAudit {
  const lastBooks = cycle
    .map((venueId) => latestBookAtOrBefore(asset.books.get(venueId) ?? [], asset.lastAt))
    .filter((book): book is Book => Boolean(book));
  const lastMark = lastBooks.length > 0 ? midPrice(lastBooks[0]!) : null;
  const baseAmount = lastMark && lastMark.gt(0) ? INITIAL_BASE_USD.div(lastMark) : null;
  const segmentsSpec: Array<{ from: VenueId; to: VenueId; code: string; amount: Decimal | null }> =
    [
      { from: cycle[0], to: cycle[1], code: asset.base, amount: baseAmount },
      { from: cycle[1], to: cycle[2], code: 'USDT', amount: INITIAL_CASH_USD },
      { from: cycle[2], to: cycle[0], code: asset.base, amount: baseAmount },
    ];
  const segments: Array<Record<string, unknown>> = [];
  let knownFeeUsd = ZERO;
  let allFeesKnown = true;
  let routeUnavailable = false;
  let minWithdrawalRejected = false;
  for (const segment of segmentsSpec) {
    const route = findTransferRoute(metadata, segment.from, segment.to, segment.code);
    if (!route) {
      routeUnavailable = true;
      allFeesKnown = false;
      segments.push({
        from: segment.from,
        to: segment.to,
        code: segment.code,
        status: 'ROUTE_UNAVAILABLE',
      });
      continue;
    }
    const fee = route.withdrawFee === null ? null : new Decimal(route.withdrawFee);
    const minimum = route.minWithdrawAmount === null ? null : new Decimal(route.minWithdrawAmount);
    const feeUsd =
      fee === null ? null : segment.code === 'USDT' ? fee : lastMark ? fee.mul(lastMark) : null;
    if (feeUsd !== null) knownFeeUsd = knownFeeUsd.plus(feeUsd);
    else allFeesKnown = false;
    const belowMinimum = minimum !== null && segment.amount !== null && segment.amount.lt(minimum);
    if (belowMinimum) minWithdrawalRejected = true;
    segments.push({
      from: segment.from,
      to: segment.to,
      code: segment.code,
      network: route.network,
      amount: decimalString(segment.amount, 18),
      withdrawFee: route.withdrawFee,
      minWithdrawAmount: route.minWithdrawAmount,
      feeUsdAtLastMark: decimalString(feeUsd),
      belowMinimum,
      feeStatus: fee === null ? 'UNKNOWN' : 'PUBLIC_LIVE_METADATA',
    });
  }
  const knownFeeBps = knownFeeUsd.div(INITIAL_BASE_USD).mul(TEN_THOUSAND);
  const bestSignalBps = bestPairSignalNetBps?.isFinite() ? bestPairSignalNetBps : null;
  const reasons: string[] = [];
  let verdict = 'UNKNOWN_TRANSFER_TIME';
  if (routeUnavailable) {
    verdict = 'ROUTE_UNAVAILABLE';
    reasons.push('NO_COMMON_KNOWN_NETWORK_FOR_AT_LEAST_ONE_SEGMENT');
  } else if (minWithdrawalRejected) {
    verdict = 'MIN_WITHDRAWAL_REJECTED';
    reasons.push('FIVE_USD_CLIP_BELOW_PUBLIC_MIN_WITHDRAWAL');
  } else if (bestSignalBps === null || bestSignalBps.lte(0)) {
    verdict = 'NO_EXECUTABLE_TWO_LEG_SIGNAL';
    reasons.push('NO_POSITIVE_250MS_EXECUTABLE_PAIR_SIGNAL');
  } else if (knownFeeBps.gte(bestSignalBps)) {
    verdict = 'FEE_REJECTED_KNOWN_LOWER_BOUND';
    reasons.push('KNOWN_WITHDRAWAL_FEES_ALONE_EXCEED_BEST_OBSERVED_EDGE');
    if (!allFeesKnown)
      reasons.push('GATE_OR_OTHER_FEE_STILL_UNKNOWN_BUT_LOWER_BOUND_ALREADY_REJECTS');
  } else if (!allFeesKnown) {
    verdict = 'UNKNOWN_WITHDRAWAL_FEE';
    reasons.push('AT_LEAST_ONE_WITHDRAWAL_FEE_UNKNOWN');
  } else {
    verdict = 'UNKNOWN_TRANSFER_TIME';
    reasons.push('NO_PUBLIC_ARRIVAL_ETA_OR_HISTORICAL_TRANSFER_LATENCY');
  }
  reasons.push('MULTI_LEG_TRANSFER_NOT_ASSUMED_ATOMIC', 'TRANSFER_TIME_NOT_PROVEN');
  return {
    base: asset.base,
    cycle: `${cycle[0]}->${cycle[1]}->${cycle[2]}->${cycle[0]}`,
    segments,
    knownWithdrawalFeeUsdLowerBound: decimalString(knownFeeUsd),
    knownWithdrawalFeeBpsAt5Usd: decimalString(knownFeeBps, 6),
    bestPairSignalNetBps: decimalString(bestSignalBps, 8),
    bestPairSignalUsdAt5Usd: decimalString(
      bestSignalBps ? bestSignalBps.div(TEN_THOUSAND).mul(INITIAL_BASE_USD) : null,
    ),
    transferArrivalMs: null,
    transferTimeStatus: 'UNKNOWN_NO_PUBLIC_ETA_OR_HISTORICAL_LATENCY',
    verdict,
    strictPass: false,
    reasons,
  };
}

function serializePairCombo(combo: PairCombo): Record<string, unknown> {
  return {
    base: combo.base,
    venuePair: combo.venuePair,
    clipUsd: decimalString(combo.clipUsd, 2),
    minNetBps: decimalString(combo.minNetBps, 2),
    selectedOnTrain: combo.selectedOnTrain,
    status: combo.status,
    train: serializeRun(combo.train),
    test: serializeRun(combo.test),
  };
}

function serializeCycleCombo(combo: CycleCombo): Record<string, unknown> {
  return {
    base: combo.base,
    cycle: combo.cycle,
    minNetBps: decimalString(combo.minNetBps, 2),
    selectedOnTrain: combo.selectedOnTrain,
    status: combo.status,
    train: serializeRun(combo.train),
    test: serializeRun(combo.test),
  };
}

function pairCombinations(venues: readonly VenueId[]): Array<[VenueId, VenueId]> {
  const combinations: Array<[VenueId, VenueId]> = [];
  for (let left = 0; left < venues.length; left += 1) {
    for (let right = left + 1; right < venues.length; right += 1) {
      combinations.push([venues[left]!, venues[right]!]);
    }
  }
  return combinations;
}

function pairComboRow(combo: PairCombo): Record<string, unknown> {
  const train = runCsvRow(combo.train);
  const test = runCsvRow(combo.test);
  return {
    base: combo.base,
    venue_pair: combo.venuePair,
    clip_usd: decimalString(combo.clipUsd, 2),
    min_net_bps: decimalString(combo.minNetBps, 2),
    selected_on_train: combo.selectedOnTrain,
    status: combo.status,
    train_status: train.status,
    train_pnl_usd: train.strategy_pnl_usd,
    train_buy_hold_usd: train.buy_hold_pnl_usd,
    train_samples: train.sample_count,
    train_failure_reasons: train.failure_reasons,
    test_status: test.status,
    test_pnl_usd: test.strategy_pnl_usd,
    test_buy_hold_usd: test.buy_hold_pnl_usd,
    test_samples: test.sample_count,
    test_failure_reasons: test.failure_reasons,
  };
}

function cycleComboRow(combo: CycleCombo): Record<string, unknown> {
  const train = runCsvRow(combo.train);
  const test = runCsvRow(combo.test);
  return {
    base: combo.base,
    cycle: combo.cycle,
    min_net_bps: decimalString(combo.minNetBps, 2),
    selected_on_train: combo.selectedOnTrain,
    status: combo.status,
    train_status: train.status,
    train_pnl_usd: train.strategy_pnl_usd,
    train_buy_hold_usd: train.buy_hold_pnl_usd,
    train_closed_cycles: train.closed_cycles,
    train_samples: train.sample_count,
    train_failure_reasons: train.failure_reasons,
    test_status: test.status,
    test_pnl_usd: test.strategy_pnl_usd,
    test_buy_hold_usd: test.buy_hold_pnl_usd,
    test_closed_cycles: test.closed_cycles,
    test_samples: test.sample_count,
    test_failure_reasons: test.failure_reasons,
  };
}

function selectedTradeRows(
  base: string,
  mode: 'pair' | 'cycle',
  run: RunResult,
): Array<Record<string, unknown>> {
  return run.trades.map((trade) => {
    const serialized = serializeTrade(trade);
    return {
      base,
      mode,
      at: serialized.at,
      at_iso: serialized.atIso,
      decision_at: serialized.decisionAt,
      trigger_venue: serialized.triggerVenue,
      direction: serialized.direction,
      base_quantity: serialized.baseQuantity,
      buy_quote_usd: serialized.buyQuoteUsd,
      buy_fee_usd: serialized.buyFeeUsd,
      sell_quote_usd: serialized.sellQuoteUsd,
      sell_fee_usd: serialized.sellFeeUsd,
      cash_flow_usd: serialized.cashFlowUsd,
      cumulative_cash_flow_usd: serialized.cumulativeCashFlowUsd,
      equity_mark_pnl_usd: serialized.equityMarkPnlUsd,
      partial: trade.partial.join('|'),
      buy_book_at: serialized.buyBookAt,
      sell_book_at: serialized.sellBookAt,
      book_skew_ms: serialized.bookSkewMs,
      cycle_closed: serialized.cycleClosed,
      cycle_partial_reason: serialized.cyclePartialReason,
      post_balances_json: JSON.stringify(serialized.postBalances),
    };
  });
}

function main(): void {
  const dbPath = resolve(arg('--db', DB_PATH));
  const outJson = resolve(arg('--out', OUT_JSON));
  const outDir = resolve(arg('--out-dir', OUT_DIR));
  const basesFilter = new Set(
    arg('--bases', '')
      .split(',')
      .map((value) => value.trim().toUpperCase())
      .filter(Boolean),
  );
  if (!existsSync(dbPath)) throw new Error(`missing database: ${dbPath}`);
  mkdirSync(outDir, { recursive: true });
  const sourceStat = statSync(dbPath);
  const wallClock = new Date().toISOString();
  const db = new DatabaseSync(dbPath, { readOnly: true });
  db.exec('PRAGMA query_only = ON');
  const dataVersionStart =
    (db.prepare('PRAGMA data_version').get() as Record<string, unknown>)?.data_version ?? null;
  db.exec('BEGIN');
  try {
    const cutoffRow = db
      .prepare(
        `SELECT MAX(received_at) AS cutoff
         FROM two_way_books
         WHERE venue_id IN ('gateio','bitget','kucoin')`,
      )
      .get() as Record<string, unknown>;
    const cutoff = Number(cutoffRow.cutoff);
    if (!Number.isFinite(cutoff) || cutoff <= 0) throw new Error('missing book cutoff');
    const candidates = loadCandidates(db).filter(
      (candidate) =>
        candidate.venueIds.length >= 2 &&
        (basesFilter.size === 0 || basesFilter.has(candidate.base)),
    );
    if (candidates.length === 0) throw new Error('no matching candidates');
    const transferMetadata = loadTransferMetadata(TRANSFER_METADATA_PATH);
    const assets: Array<Record<string, unknown>> = [];
    const pairCombos: PairCombo[] = [];
    const cycleCombos: CycleCombo[] = [];
    const tradeRows: Array<Record<string, unknown>> = [];
    const transferRoutes: TransferRouteAudit[] = [];
    let trumpAudit: TrumpAudit | null = null;

    for (const candidate of candidates) {
      process.stderr.write(
        `[ds-group-g] ${candidate.base} venues=${candidate.venueIds.join(',')}\n`,
      );
      const result = analyzeAsset(db, candidate, cutoff, transferMetadata);
      assets.push(result.summary);
      pairCombos.push(...result.pairCombos);
      cycleCombos.push(...result.cycleCombos);
      transferRoutes.push(...result.transferRoutes);
      if (result.selectedPairContinuous) {
        tradeRows.push(...selectedTradeRows(candidate.base, 'pair', result.selectedPairContinuous));
      }
      if (result.selectedCycleContinuous) {
        tradeRows.push(
          ...selectedTradeRows(candidate.base, 'cycle', result.selectedCycleContinuous),
        );
      }
      if (result.trumpAudit) trumpAudit = result.trumpAudit;
    }
    const dataVersionEnd =
      (db.prepare('PRAGMA data_version').get() as Record<string, unknown>)?.data_version ?? null;
    db.exec('COMMIT');
    db.close();

    const pairRows = pairCombos.map(pairComboRow);
    const cycleRows = cycleCombos.map(cycleComboRow);
    const assetRows = assets.map((asset) => {
      const pair = asset.pair as Record<string, unknown>;
      const pairSelection = pair.selection as Record<string, unknown> | null;
      const pairDiagnostic = pair.diagnosticBestTest as Record<string, unknown> | null;
      const pairContinuous = pair.continuous as Record<string, unknown> | null;
      const cycles = asset.crossThreeInventoryCycle as Record<string, unknown>;
      const cycleSelection = cycles.selection as Record<string, unknown> | null;
      const cycleContinuous = cycles.continuous as Record<string, unknown> | null;
      return {
        base: asset.base,
        venues: (asset.venueIds as string[]).join('|'),
        rows_read: asset.rowsRead,
        invalid_rows: asset.invalidRows,
        first_at: asset.firstAt,
        last_at: asset.lastAt,
        pair_status: pair.status,
        pair_selected_venues: pairSelection?.venuePair ?? null,
        pair_selected_clip_usd: pairSelection?.clipUsd ?? null,
        pair_selected_min_net_bps: pairSelection?.minNetBps ?? null,
        pair_train_pnl_usd: pairSelection?.trainPnlUsd ?? null,
        pair_test_pnl_usd: pairSelection?.testPnlUsd ?? null,
        pair_diagnostic_best_test_pnl_usd: pairDiagnostic?.testPnlUsd ?? null,
        pair_diagnostic_best_test_buy_hold_usd: pairDiagnostic?.testBuyHoldPnlUsd ?? null,
        pair_diagnostic_best_test_samples: pairDiagnostic?.testSamples ?? null,
        pair_diagnostic_note: pairDiagnostic?.note ?? null,
        pair_continuous_pnl_usd: pairContinuous?.strategy_pnl_usd ?? null,
        pair_continuous_buy_hold_usd: pairContinuous?.buy_hold_pnl_usd ?? null,
        pair_continuous_samples: pairContinuous?.sample_count ?? null,
        pair_continuous_status: pairContinuous?.status ?? null,
        cycle_status: cycles.status,
        cycle_selected: cycleSelection?.cycle ?? null,
        cycle_train_pnl_usd: cycleSelection?.trainPnlUsd ?? null,
        cycle_test_pnl_usd: cycleSelection?.testPnlUsd ?? null,
        cycle_continuous_pnl_usd: cycleContinuous?.strategy_pnl_usd ?? null,
        cycle_continuous_buy_hold_usd: cycleContinuous?.buy_hold_pnl_usd ?? null,
        cycle_continuous_closed: cycleContinuous?.closed_cycles ?? null,
        cycle_continuous_status: cycleContinuous?.status ?? null,
      };
    });
    const publicTradeRows = assets.flatMap((asset) => {
      const publicTrades = asset.publicTrades as Record<string, unknown>;
      const byVenue = publicTrades.byVenue as Record<string, Record<string, unknown>>;
      return Object.entries(byVenue).map(([venueId, summary]) => ({
        base: asset.base,
        venue_id: venueId,
        rows: summary.rows,
        unique_trades: summary.unique,
        buy_aggressor: summary.buyAggressor,
        sell_aggressor: summary.sellAggressor,
        unknown_aggressor: summary.unknownAggressor,
      }));
    });
    const trumpSignalRows: Array<Record<string, unknown>> = (trumpAudit?.signals ?? []).map(
      (signal) => ({
        at: signal.at,
        at_iso: signal.atIso,
        direction: signal.direction,
        signal_net_bps: signal.signalNetBps,
        signal_gross_bps: signal.signalGrossBps,
        signal_base_amount: signal.signalBaseAmount,
        execution_net_bps: signal.executionNetBps,
        execution_status: signal.executionStatus,
        execution_buy_book_at: signal.executionBuyBookAt,
        execution_sell_book_at: signal.executionSellBookAt,
      }),
    );
    const trumpEpisodeRows: Array<Record<string, unknown>> = (trumpAudit?.episodes ?? []).map(
      (episode) => ({
        direction: episode.direction,
        start_at: episode.startAt,
        start_at_iso: episode.startAtIso,
        end_at: episode.endAt,
        end_at_iso: episode.endAtIso,
        samples: episode.samples,
        peak_signal_net_bps: episode.peakSignalNetBps,
        peak_execution_net_bps: episode.peakExecutionNetBps,
        execution_positive_samples: episode.executionPositiveSamples,
      }),
    );
    const transferRows = transferRoutes.flatMap((route) =>
      route.segments.map((segment, index) => ({
        base: route.base,
        cycle: route.cycle,
        segment_index: index + 1,
        from: segment.from,
        to: segment.to,
        code: segment.code,
        network: segment.network ?? null,
        amount: segment.amount ?? null,
        withdraw_fee: segment.withdrawFee ?? null,
        min_withdraw: segment.minWithdrawAmount ?? null,
        fee_usd_at_last_mark: segment.feeUsdAtLastMark ?? null,
        below_minimum: segment.belowMinimum ?? null,
        fee_status: segment.feeStatus ?? null,
        route_verdict: route.verdict,
        known_fee_usd_lower_bound: route.knownWithdrawalFeeUsdLowerBound,
        known_fee_bps_at_5_usd: route.knownWithdrawalFeeBpsAt5Usd,
        best_pair_signal_net_bps: route.bestPairSignalNetBps,
        transfer_arrival_ms: route.transferArrivalMs,
        transfer_time_status: route.transferTimeStatus,
        reasons: route.reasons.join('|'),
      })),
    );
    writeCsv(
      resolve(outDir, 'pair-combos.csv'),
      [
        'base',
        'venue_pair',
        'clip_usd',
        'min_net_bps',
        'selected_on_train',
        'status',
        'train_status',
        'train_pnl_usd',
        'train_buy_hold_usd',
        'train_samples',
        'train_failure_reasons',
        'test_status',
        'test_pnl_usd',
        'test_buy_hold_usd',
        'test_samples',
        'test_failure_reasons',
      ],
      pairRows,
    );
    writeCsv(
      resolve(outDir, 'cross3-combos.csv'),
      [
        'base',
        'cycle',
        'min_net_bps',
        'selected_on_train',
        'status',
        'train_status',
        'train_pnl_usd',
        'train_buy_hold_usd',
        'train_closed_cycles',
        'train_samples',
        'train_failure_reasons',
        'test_status',
        'test_pnl_usd',
        'test_buy_hold_usd',
        'test_closed_cycles',
        'test_samples',
        'test_failure_reasons',
      ],
      cycleRows,
    );
    writeCsv(
      resolve(outDir, 'selected-trades.csv'),
      [
        'base',
        'mode',
        'at',
        'at_iso',
        'decision_at',
        'trigger_venue',
        'direction',
        'base_quantity',
        'buy_quote_usd',
        'buy_fee_usd',
        'sell_quote_usd',
        'sell_fee_usd',
        'cash_flow_usd',
        'cumulative_cash_flow_usd',
        'equity_mark_pnl_usd',
        'partial',
        'buy_book_at',
        'sell_book_at',
        'book_skew_ms',
        'cycle_closed',
        'cycle_partial_reason',
        'post_balances_json',
      ],
      tradeRows,
    );
    writeCsv(resolve(outDir, 'asset-summary.csv'), Object.keys(assetRows[0] ?? {}), assetRows);
    writeCsv(
      resolve(outDir, 'public-trades.csv'),
      [
        'base',
        'venue_id',
        'rows',
        'unique_trades',
        'buy_aggressor',
        'sell_aggressor',
        'unknown_aggressor',
      ],
      publicTradeRows,
    );
    writeCsv(
      resolve(outDir, 'trump-signals.csv'),
      [
        'at',
        'at_iso',
        'direction',
        'signal_net_bps',
        'signal_gross_bps',
        'signal_base_amount',
        'execution_net_bps',
        'execution_status',
        'execution_buy_book_at',
        'execution_sell_book_at',
      ],
      trumpSignalRows,
    );
    writeCsv(
      resolve(outDir, 'trump-episodes.csv'),
      [
        'direction',
        'start_at',
        'start_at_iso',
        'end_at',
        'end_at_iso',
        'samples',
        'peak_signal_net_bps',
        'peak_execution_net_bps',
        'execution_positive_samples',
      ],
      trumpEpisodeRows,
    );
    writeCsv(
      resolve(outDir, 'transfer-routes.csv'),
      [
        'base',
        'cycle',
        'segment_index',
        'from',
        'to',
        'code',
        'network',
        'amount',
        'withdraw_fee',
        'min_withdraw',
        'fee_usd_at_last_mark',
        'below_minimum',
        'fee_status',
        'route_verdict',
        'known_fee_usd_lower_bound',
        'known_fee_bps_at_5_usd',
        'best_pair_signal_net_bps',
        'transfer_arrival_ms',
        'transfer_time_status',
        'reasons',
      ],
      transferRows,
    );

    const payload = {
      generatedAt: new Date().toISOString(),
      researchOnly: true,
      simulationOnly: true,
      strictPass: STRICT_PASS,
      strictStatus: 'NOT_STRICT_PASS',
      source: {
        path: dbPath,
        bytes: sourceStat.size,
        walBytes: existsSync(`${dbPath}-wal`) ? statSync(`${dbPath}-wal`).size : 0,
        wallClock,
        dataVersionStart,
        dataVersionEnd,
        cutoff,
        cutoffIso: new Date(cutoff).toISOString(),
      },
      methodology: {
        executionModel: 'decision_books_at_signal_then_execution_books_at_plus_250ms_taker_walk',
        latencyMs: LATENCY_MS,
        maxBookAgeMs: MAX_BOOK_AGE_MS,
        maxPairSkewMs: MAX_PAIR_SKEW_MS,
        depthLevels: DEPTH_LEVELS,
        evalTriggers: 'union_of_each_venue_book_received_at_timestamps',
        duplicateExecutionPolicy: 'one_execution_per_unique_composite_book_fingerprint',
        publicTradePolicy:
          'public trades are deduplicated by venue_id|trade_key and are never counted twice; they are activity evidence only, not taker fills',
        feePolicy:
          'Gate 2.97bps and Bitget 2bps are historical account-fee assumptions; KuCoin 30bps is a public fallback assumption; unknown fees are rejected, never treated as zero',
        initialBalances:
          '5 USDT cash + 5 USDT-equivalent base per venue, independently reset for train and test',
        clipGridUsd: CLIPS.map((value) => value.toFixed(2)),
        strictMinimumClipUsd: STRICT_MIN_CLIP_USD.toFixed(2),
        trainFraction: TRAIN_FRACTION,
        selectionPolicy:
          'parameters are selected only on train strategyPnlUsd; test is frozen and never used for selection or tie-break',
        terminalPolicy:
          'all residual base is sold at final as-of bid depth with taker fee; same-initial-inventory buy-hold is liquidated identically',
        noNegativeBalances: true,
        crossThreeInventoryCycle:
          'A->B, B->C, C->A common-base cycle with pre-positioned cash/base on all three venues; sequential IOC sells then buys; abort remaining legs after first partial; no atomic cross-venue assumption',
        transferPath:
          'three-transfer cycle audited with public live fee/min metadata; arrival time is UNKNOWN, missing fees are UNKNOWN, and unfilled legs are not simulated because no route passed the known-fee lower bound',
        insufficientThresholds: {
          minTradesPerSplit: MIN_TRADES,
          minSplitDurationMs: MIN_SPLIT_DURATION_MS,
        },
      },
      dataCoverage: assets,
      pairEnumeration: {
        combos: pairCombos.map(serializePairCombo),
        selectedContinuousTrades: tradeRows.filter((row) => row.mode === 'pair'),
      },
      crossThree: {
        inventoryCycleCombos: cycleCombos.map(serializeCycleCombo),
        selectedContinuousTrades: tradeRows.filter((row) => row.mode === 'cycle'),
        transferRoutes,
      },
      trumpAudit,
      summary: {
        assetCount: assets.length,
        pairComboCount: pairCombos.length,
        crossThreeComboCount: cycleCombos.length,
        pairSelectedCount: pairCombos.filter((combo) => combo.selectedOnTrain).length,
        cycleSelectedCount: cycleCombos.filter((combo) => combo.selectedOnTrain).length,
        positivePairContinuousCount: assets.filter((asset) => {
          const pair = asset.pair as Record<string, unknown>;
          const continuous = pair.continuous as Record<string, unknown> | null;
          return Number(continuous?.strategy_pnl_usd ?? 0) > 0;
        }).length,
        positiveCycleContinuousCount: assets.filter((asset) => {
          const cycles = asset.crossThreeInventoryCycle as Record<string, unknown>;
          const continuous = cycles.continuous as Record<string, unknown> | null;
          return (
            Number(continuous?.strategy_pnl_usd ?? 0) > 0 &&
            Number(continuous?.closed_cycles ?? 0) > 0
          );
        }).length,
        strictPass: STRICT_PASS,
        strictBlockers: [
          'PUBLIC_L2_ONLY_NO_PRIVATE_FILLS',
          'ACCOUNT_FEE_ASSUMPTIONS_NOT_REFRESHED_PRIVATE_EVIDENCE',
          'ALL_SPLITS_ARE_15_MIN_NOT_30_MIN',
          'TRANSFER_ARRIVAL_TIME_UNKNOWN',
          'NO_STRICT_POSITIVE_CURVE',
        ],
      },
      warnings: [
        'NOT_STRICT_PASS',
        'RESEARCH_ONLY',
        'NO_LIVE_ORDER_OR_WITHDRAWAL_WAS_SUBMITTED',
        'PUBLIC_L2_DOES_NOT_PROVE_PRIVATE_FILLS',
        'UNKNOWN_FEES_ARE_NOT_ZERO',
      ],
    };
    const outPath = resolve(outJson);
    mkdirSync(resolve(outPath, '..'), { recursive: true });
    writeFileSync(outPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    process.stdout.write(
      `${JSON.stringify(
        {
          out: outPath,
          outDir,
          assetCount: assets.length,
          pairComboCount: pairCombos.length,
          crossThreeComboCount: cycleCombos.length,
          selectedPairCount: pairCombos.filter((combo) => combo.selectedOnTrain).length,
          selectedCycleCount: cycleCombos.filter((combo) => combo.selectedOnTrain).length,
          trumpVerdict: trumpAudit?.verdict ?? null,
          transferVerdicts: transferRoutes.map((route) => ({
            base: route.base,
            cycle: route.cycle,
            verdict: route.verdict,
          })),
          assets: assetRows,
        },
        null,
        2,
      )}\n`,
    );
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* no active transaction */
    }
    throw error;
  } finally {
    try {
      db.close();
    } catch {
      /* already closed */
    }
  }
}

main();

interface PairAnalysis {
  combos: PairCombo[];
  selected: PairCombo | null;
  continuous: RunResult | null;
  bestReferenceNetBps: Decimal | null;
  bestActualNetBps: Decimal | null;
  diagnosticBestTest: Record<string, unknown> | null;
  selection: Record<string, unknown> | null;
  status: string;
  failureReasons: string[];
}

function analyzePairs(asset: AssetData): PairAnalysis {
  const combos: PairCombo[] = [];
  let bestReferenceNetBps: Decimal | null = null;
  let bestActualNetBps: Decimal | null = null;
  for (const venues of pairCombinations(asset.venueIds)) {
    const window = commonWindow(asset, venues);
    if (!window) continue;
    const splitAt = window.startAt + Math.floor((window.endAt - window.startAt) * TRAIN_FRACTION);
    for (const clipUsd of CLIPS) {
      for (const minNetBps of MIN_NETS) {
        const train = runPairReplay({
          asset,
          venues,
          name: 'train',
          startAt: window.startAt,
          endAt: splitAt,
          clipUsd,
          minNetBps,
        });
        const test = runPairReplay({
          asset,
          venues,
          name: 'test',
          startAt: splitAt,
          endAt: window.endAt,
          clipUsd,
          minNetBps,
        });
        for (const run of [train, test]) {
          if (run.maxReferenceNetBps !== null) {
            bestReferenceNetBps =
              bestReferenceNetBps === null
                ? run.maxReferenceNetBps
                : Decimal.max(bestReferenceNetBps, run.maxReferenceNetBps);
          }
          if (run.maxActualNetBps !== null) {
            bestActualNetBps =
              bestActualNetBps === null
                ? run.maxActualNetBps
                : Decimal.max(bestActualNetBps, run.maxActualNetBps);
          }
        }
        combos.push({
          base: asset.base,
          venuePair: `${venues[0]}|${venues[1]}`,
          clipUsd,
          minNetBps,
          train,
          test,
          selectedOnTrain: false,
          status: comboStatus(train, test, 'pair'),
        });
      }
    }
  }
  const selected = selectPairCombo(combos);
  const diagnosticCandidates = combos.filter(
    (combo) =>
      combo.test.trades.length > 0 &&
      combo.test.strategyPnlUsd !== null &&
      combo.test.strategyPnlUsd.isFinite(),
  );
  diagnosticCandidates.sort(
    (left, right) =>
      right.test.strategyPnlUsd!.comparedTo(left.test.strategyPnlUsd!) ||
      right.test.trades.length - left.test.trades.length,
  );
  const diagnosticBest = diagnosticCandidates[0] ?? null;
  let continuous: RunResult | null = null;
  let selection: Record<string, unknown> | null = null;
  if (selected) {
    selected.selectedOnTrain = true;
    const venues = selected.venuePair.split('|') as [VenueId, VenueId];
    const window = commonWindow(asset, venues);
    if (window) {
      continuous = runPairReplay({
        asset,
        venues,
        name: 'continuous',
        startAt: window.startAt,
        endAt: window.endAt,
        clipUsd: selected.clipUsd,
        minNetBps: selected.minNetBps,
      });
      for (const run of [continuous]) {
        if (run.maxReferenceNetBps !== null)
          bestReferenceNetBps =
            bestReferenceNetBps === null
              ? run.maxReferenceNetBps
              : Decimal.max(bestReferenceNetBps, run.maxReferenceNetBps);
        if (run.maxActualNetBps !== null)
          bestActualNetBps =
            bestActualNetBps === null
              ? run.maxActualNetBps
              : Decimal.max(bestActualNetBps, run.maxActualNetBps);
      }
    }
    selection = {
      venuePair: selected.venuePair,
      clipUsd: selected.clipUsd.toFixed(2),
      minNetBps: selected.minNetBps.toFixed(2),
      basis: 'train_strategyPnlUsd_with_trades_clip_gte_3',
      selectedFromTrainOnly: true,
      testUsedForSelection: false,
      trainPnlUsd: decimalString(selected.train.strategyPnlUsd),
      trainSampleCount: selected.train.trades.length,
      testPnlUsd: decimalString(selected.test.strategyPnlUsd),
      testSampleCount: selected.test.trades.length,
    };
  }
  const failureReasons = selected
    ? [
        ...new Set([
          ...selected.train.failureReasons,
          ...selected.test.failureReasons,
          ...(continuous?.failureReasons ?? []),
          ...(continuous && continuous.status !== 'POSITIVE_NOT_STRICT'
            ? ['NO_QUALIFYING_POSITIVE_CONTINUOUS_CURVE']
            : []),
        ]),
      ]
    : ['NO_ELIGIBLE_TRAIN_COMBO'];
  return {
    combos,
    selected,
    continuous,
    bestReferenceNetBps,
    bestActualNetBps,
    diagnosticBestTest: diagnosticBest
      ? {
          venuePair: diagnosticBest.venuePair,
          clipUsd: diagnosticBest.clipUsd.toFixed(2),
          minNetBps: diagnosticBest.minNetBps.toFixed(2),
          testPnlUsd: decimalString(diagnosticBest.test.strategyPnlUsd),
          testBuyHoldPnlUsd: decimalString(diagnosticBest.test.buyHoldPnlUsd),
          testSamples: diagnosticBest.test.trades.length,
          status: diagnosticBest.test.status,
          note: 'DIAGNOSTIC_ONLY_NOT_SELECTED_TEST_DATA_NEVER_USED_FOR_SELECTION',
        }
      : null,
    selection,
    status: continuous?.status ?? 'NO_ELIGIBLE_TRAIN_COMBO',
    failureReasons,
  };
}

interface CycleAnalysis {
  combos: CycleCombo[];
  selected: CycleCombo | null;
  continuous: RunResult | null;
  selection: Record<string, unknown> | null;
  status: string;
  failureReasons: string[];
}

function analyzeCycles(asset: AssetData): CycleAnalysis {
  if (asset.venueIds.length !== 3) {
    return {
      combos: [],
      selected: null,
      continuous: null,
      selection: null,
      status: 'NOT_THREE_VENUES',
      failureReasons: ['ASSET_NOT_LISTED_ON_ALL_THREE_VENUES'],
    };
  }
  const window = commonWindow(asset, asset.venueIds);
  if (!window) {
    return {
      combos: [],
      selected: null,
      continuous: null,
      selection: null,
      status: 'NO_COMMON_WINDOW',
      failureReasons: ['NO_THREE_VENUE_COMMON_WINDOW'],
    };
  }
  const cycles: Array<[VenueId, VenueId, VenueId]> = [
    [asset.venueIds[0]!, asset.venueIds[1]!, asset.venueIds[2]!],
    [asset.venueIds[0]!, asset.venueIds[2]!, asset.venueIds[1]!],
  ];
  const splitAt = window.startAt + Math.floor((window.endAt - window.startAt) * TRAIN_FRACTION);
  const combos: CycleCombo[] = [];
  for (const cycle of cycles) {
    for (const minNetBps of MIN_NETS) {
      const train = runCycleReplay({
        asset,
        venues: cycle,
        name: 'train',
        startAt: window.startAt,
        endAt: splitAt,
        minNetBps,
      });
      const test = runCycleReplay({
        asset,
        venues: cycle,
        name: 'test',
        startAt: splitAt,
        endAt: window.endAt,
        minNetBps,
      });
      combos.push({
        base: asset.base,
        cycle: `${cycle[0]}->${cycle[1]}->${cycle[2]}->${cycle[0]}`,
        minNetBps,
        train,
        test,
        selectedOnTrain: false,
        status: comboStatus(train, test, 'cycle'),
      });
    }
  }
  const selected = selectCycleCombo(combos);
  let continuous: RunResult | null = null;
  let selection: Record<string, unknown> | null = null;
  if (selected) {
    selected.selectedOnTrain = true;
    const cycle = selected.cycle.split('->').slice(0, 3) as [VenueId, VenueId, VenueId];
    continuous = runCycleReplay({
      asset,
      venues: cycle,
      name: 'continuous',
      startAt: window.startAt,
      endAt: window.endAt,
      minNetBps: selected.minNetBps,
    });
    selection = {
      cycle: selected.cycle,
      minNetBps: selected.minNetBps.toFixed(2),
      basis: 'train_strategyPnlUsd_with_closed_cycles',
      selectedFromTrainOnly: true,
      testUsedForSelection: false,
      trainPnlUsd: decimalString(selected.train.strategyPnlUsd),
      trainClosedCycles: selected.train.closedCycles,
      testPnlUsd: decimalString(selected.test.strategyPnlUsd),
      testClosedCycles: selected.test.closedCycles,
    };
  }
  const failureReasons = selected
    ? [
        ...new Set([
          ...selected.train.failureReasons,
          ...selected.test.failureReasons,
          ...(continuous?.failureReasons ?? []),
          ...(continuous?.closedCycles === 0 ? ['NO_CLOSED_THREE_VENUE_CYCLE'] : []),
        ]),
      ]
    : ['NO_ELIGIBLE_CLOSED_CYCLE_ON_TRAIN'];
  return {
    combos,
    selected,
    continuous,
    selection,
    status: continuous?.status ?? 'NO_ELIGIBLE_CLOSED_CYCLE_ON_TRAIN',
    failureReasons,
  };
}

interface AssetAnalysis {
  summary: Record<string, unknown>;
  pairCombos: PairCombo[];
  cycleCombos: CycleCombo[];
  selectedPairContinuous: RunResult | null;
  selectedCycleContinuous: RunResult | null;
  trumpAudit: TrumpAudit | null;
  transferRoutes: TransferRouteAudit[];
}

function analyzeAsset(
  db: DatabaseSync,
  candidate: CandidateRow,
  cutoff: number,
  transferMetadata: TransferMetadata | null,
): AssetAnalysis {
  const asset = loadAsset(db, candidate, cutoff);
  const pair = analyzePairs(asset);
  const cycles = analyzeCycles(asset);
  const transferRoutes: TransferRouteAudit[] = [];
  if (transferMetadata && asset.venueIds.length === 3) {
    const windows = commonWindow(asset, asset.venueIds);
    if (windows) {
      const cycleOrientations: Array<[VenueId, VenueId, VenueId]> = [
        [asset.venueIds[0]!, asset.venueIds[1]!, asset.venueIds[2]!],
        [asset.venueIds[0]!, asset.venueIds[2]!, asset.venueIds[1]!],
      ];
      for (const cycle of cycleOrientations) {
        transferRoutes.push(
          buildTransferRouteAudit(asset, cycle, transferMetadata, pair.bestReferenceNetBps),
        );
      }
    }
  }
  const trumpAudit = asset.base === 'TRUMP' ? buildTrumpAudit(db, asset, pair.continuous) : null;
  const summary = {
    base: asset.base,
    identityKey: asset.identityKey,
    venueIds: asset.venueIds,
    rowsRead: asset.rowsRead,
    invalidRows: asset.invalidRows,
    firstAt: asset.firstAt,
    firstAtIso: new Date(asset.firstAt).toISOString(),
    lastAt: asset.lastAt,
    lastAtIso: new Date(asset.lastAt).toISOString(),
    durationMs: asset.lastAt - asset.firstAt,
    coverage: asset.coverage,
    fees: Object.fromEntries(
      Object.entries(asset.fees).map(([venueId, fee]) => [
        venueId,
        fee ? { takerBps: fee.bps.toFixed(), status: fee.status, source: fee.source } : null,
      ]),
    ),
    publicTrades: asset.publicTrades,
    pair: {
      status: pair.status,
      selection: pair.selection,
      diagnosticBestTest: pair.diagnosticBestTest,
      failureReasons: pair.failureReasons,
      bestReferenceNetBps: decimalString(pair.bestReferenceNetBps, 8),
      bestActualNetBps: decimalString(pair.bestActualNetBps, 8),
      continuous: pair.continuous ? serializeRun(pair.continuous, true) : null,
    },
    crossThreeInventoryCycle: {
      status: cycles.status,
      selection: cycles.selection,
      failureReasons: cycles.failureReasons,
      continuous: cycles.continuous ? serializeRun(cycles.continuous, true) : null,
    },
    trumpAudit,
    transferRoutes,
  };
  return {
    summary,
    pairCombos: pair.combos,
    cycleCombos: cycles.combos,
    selectedPairContinuous: pair.continuous,
    selectedCycleContinuous: cycles.continuous,
    trumpAudit,
    transferRoutes,
  };
}

function buildTrumpAudit(
  db: DatabaseSync,
  asset: AssetData,
  selectedPairRun: RunResult | null,
): TrumpAudit {
  const venues = ['gateio', 'bitget'] as const;
  const rows = db
    .prepare(
      `SELECT observed_at, directions_json
       FROM two_way_observations
       WHERE session_id=? AND identity_key=? AND status='VALID'
       ORDER BY observed_at, id`,
    )
    .all(asset.sessionId, asset.identityKey) as Array<Record<string, unknown>>;
  const signals: TrumpSignal[] = [];
  for (const row of rows) {
    const at = Number(row.observed_at);
    const directions = JSON.parse(String(row.directions_json)) as Array<Record<string, unknown>>;
    for (const direction of directions) {
      const buyVenueId = String(direction.buyVenueId);
      const sellVenueId = String(direction.sellVenueId);
      if (!venues.includes(buyVenueId as (typeof venues)[number])) continue;
      if (!venues.includes(sellVenueId as (typeof venues)[number])) continue;
      const signalNet = new Decimal(String(direction.netBps ?? 'NaN'));
      if (!signalNet.isFinite() || signalNet.lte(0)) continue;
      const execAt = at + LATENCY_MS;
      const buyBook = latestBookAtOrBefore(asset.books.get(buyVenueId as VenueId) ?? [], execAt);
      const sellBook = latestBookAtOrBefore(asset.books.get(sellVenueId as VenueId) ?? [], execAt);
      let executionNetBps: Decimal | null = null;
      let executionStatus = 'MISSING_EXECUTION_BOOK';
      if (buyBook && sellBook) {
        if (
          execAt - buyBook.receivedAt > MAX_BOOK_AGE_MS ||
          execAt - sellBook.receivedAt > MAX_BOOK_AGE_MS
        ) {
          executionStatus = 'STALE_EXECUTION_BOOK';
        } else if (Math.abs(buyBook.receivedAt - sellBook.receivedAt) > MAX_PAIR_SKEW_MS) {
          executionStatus = 'EXECUTION_SKEW';
        } else {
          const fill = fillPairAtBooks({
            buyBook,
            sellBook,
            clipUsd: INITIAL_CASH_USD,
            buyCash: INITIAL_CASH_USD,
            sellBase: INITIAL_BASE_USD,
            buyFeeBps: asset.fees[buyVenueId as VenueId]?.bps ?? new Decimal('Infinity'),
            sellFeeBps: asset.fees[sellVenueId as VenueId]?.bps ?? new Decimal('Infinity'),
          });
          if ('reason' in fill) {
            executionStatus = `EXECUTION_FAIL_${fill.reason}`;
          } else {
            executionNetBps = fill.netBps;
            executionStatus = fill.netBps.gt(0) ? 'EXECUTION_POSITIVE' : 'EXECUTION_NON_POSITIVE';
          }
        }
      }
      signals.push({
        at,
        atIso: new Date(at).toISOString(),
        direction: `${buyVenueId}->${sellVenueId}`,
        signalNetBps: signalNet.toFixed(8),
        signalGrossBps: new Decimal(String(direction.grossBps ?? 'NaN')).toFixed(8),
        signalBaseAmount: new Decimal(String(direction.baseAmount ?? 'NaN')).toFixed(18),
        executionNetBps: executionNetBps?.toFixed(8) ?? null,
        executionStatus,
        executionBuyBookAt: buyBook?.receivedAt ?? null,
        executionSellBookAt: sellBook?.receivedAt ?? null,
      });
    }
  }

  const directionSummary: Record<string, unknown> = {};
  for (const direction of ['gateio->bitget', 'bitget->gateio']) {
    const matching = signals.filter((signal) => signal.direction === direction);
    directionSummary[direction] = {
      positiveSignalCount: matching.length,
      executionPositiveCount: matching.filter((signal) => Number(signal.executionNetBps) > 0)
        .length,
      peakSignalNetBps: matching.length
        ? matching
            .reduce(
              (peak, signal) => Decimal.max(peak, new Decimal(signal.signalNetBps)),
              new Decimal('-Infinity'),
            )
            .toFixed(8)
        : null,
      peakExecutionNetBps: matching.some((signal) => signal.executionNetBps !== null)
        ? matching
            .filter((signal) => signal.executionNetBps !== null)
            .reduce(
              (peak, signal) => Decimal.max(peak, new Decimal(signal.executionNetBps!)),
              new Decimal('-Infinity'),
            )
            .toFixed(8)
        : null,
    };
  }

  const episodes: TrumpEpisode[] = [];
  for (const direction of ['gateio->bitget', 'bitget->gateio']) {
    const matching = signals
      .filter((signal) => signal.direction === direction)
      .sort((left, right) => left.at - right.at);
    let current: TrumpSignal[] = [];
    const flush = (): void => {
      if (current.length === 0) return;
      const peakSignal = current.reduce(
        (peak, signal) => Decimal.max(peak, new Decimal(signal.signalNetBps)),
        new Decimal('-Infinity'),
      );
      const executionValues = current
        .filter((signal) => signal.executionNetBps !== null)
        .map((signal) => new Decimal(signal.executionNetBps!));
      episodes.push({
        direction,
        startAt: current[0]!.at,
        endAt: current[current.length - 1]!.at,
        startAtIso: current[0]!.atIso,
        endAtIso: current[current.length - 1]!.atIso,
        samples: current.length,
        peakSignalNetBps: peakSignal.toFixed(8),
        peakExecutionNetBps: executionValues.length
          ? executionValues.reduce((peak, value) => Decimal.max(peak, value)).toFixed(8)
          : null,
        executionPositiveSamples: current.filter((signal) => Number(signal.executionNetBps) > 0)
          .length,
      });
      current = [];
    };
    for (const signal of matching) {
      if (current.length > 0 && signal.at - current[current.length - 1]!.at > EPISODE_GAP_MS) {
        flush();
      }
      current.push(signal);
    }
    flush();
  }
  episodes.sort(
    (left, right) => left.startAt - right.startAt || left.direction.localeCompare(right.direction),
  );

  const forwards = episodes.filter((episode) => episode.direction === 'gateio->bitget');
  const reverses = episodes.filter((episode) => episode.direction === 'bitget->gateio');
  const gapsBetween = (left: TrumpEpisode, right: TrumpEpisode): number => {
    if (left.endAt < right.startAt) return right.startAt - left.endAt;
    if (right.endAt < left.startAt) return left.startAt - right.endAt;
    return 0;
  };
  const forwardAfterReverse = forwards.flatMap((forward) =>
    reverses
      .filter((reverse) => reverse.endAt <= forward.startAt)
      .map((reverse) => ({ forward, reverse, gap: forward.startAt - reverse.endAt })),
  );
  forwardAfterReverse.sort((left, right) => left.gap - right.gap);
  const reverseAfterForward = reverses.flatMap((reverse) =>
    forwards
      .filter((forward) => forward.endAt <= reverse.startAt)
      .map((forward) => ({ forward, reverse, gap: reverse.startAt - forward.endAt })),
  );
  reverseAfterForward.sort((left, right) => left.gap - right.gap);
  const bidirectionalWithin10s = forwards.some((forward) =>
    reverses.some((reverse) => gapsBetween(forward, reverse) <= 10_000),
  );
  const bidirectionalWithin120s = forwards.some((forward) =>
    reverses.some((reverse) => gapsBetween(forward, reverse) <= 120_000),
  );
  const executableOppositeWithin120s = forwards.some((forward) =>
    reverses.some(
      (reverse) =>
        gapsBetween(forward, reverse) <= 120_000 &&
        forward.executionPositiveSamples > 0 &&
        reverse.executionPositiveSamples > 0,
    ),
  );
  const inventoryClosure = selectedPairRun
    ? {
        tradeCount: selectedPairRun.trades.length,
        directionCounts: selectedPairRun.directionCounts,
        directionTransitions: selectedPairRun.directionTransitions,
        bidirectionalTradeClusters: selectedPairRun.bidirectionalTradeClusters,
        minBalances: selectedPairRun.minBalances,
        strategyPnlUsd: decimalString(selectedPairRun.strategyPnlUsd),
        buyHoldPnlUsd: decimalString(selectedPairRun.buyHoldPnlUsd),
        residualBaseQty: decimalString(selectedPairRun.residualBaseQty, 18),
        lastTradeDirection: selectedPairRun.trades.at(-1)?.direction ?? null,
        lastTradeAt: selectedPairRun.trades.at(-1)?.at ?? null,
      }
    : null;

  const verdict =
    signals.length < 2
      ? 'INSUFFICIENT_BIDIRECTIONAL_SIGNALS'
      : !bidirectionalWithin120s
        ? 'NO_TIME_ADJACENT_BIDIRECTIONAL_SIGNAL'
        : !executableOppositeWithin120s
          ? 'SIGNAL_DISAPPEARS_AFTER_250MS'
          : 'BIDIRECTIONAL_RESEARCH_CANDIDATE_NOT_STRICT';
  return {
    base: asset.base,
    venues: [...venues],
    positiveSignalCount: signals.length,
    executionPositiveCount: signals.filter((signal) => Number(signal.executionNetBps) > 0).length,
    directionSummary,
    episodes,
    forwardAfterReverseMinGapMs: forwardAfterReverse[0]?.gap ?? null,
    reverseAfterForwardMinGapMs: reverseAfterForward[0]?.gap ?? null,
    bidirectionalWithin10s,
    bidirectionalWithin120s,
    executableOppositeWithin120s,
    selectedPairInventoryClosure: inventoryClosure,
    verdict,
    signals,
  };
}

function increment(counter: Record<string, number>, key: string): void {
  counter[key] = (counter[key] ?? 0) + 1;
}

function arg(name: string, fallback: string): string {
  const index = process.argv.indexOf(name);
  const value = index >= 0 ? process.argv[index + 1] : undefined;
  return value && !value.startsWith('--') ? value : fallback;
}

function loadCandidates(db: DatabaseSync): CandidateRow[] {
  const rows = db
    .prepare(
      `SELECT session_id, identity_key, base, venues_json
       FROM two_way_candidates
       ORDER BY base, explicit_base DESC, session_id`,
    )
    .all() as Array<Record<string, unknown>>;
  const byBase = new Map<string, CandidateRow>();
  for (const row of rows) {
    const base = String(row.base).toUpperCase();
    const parsed = JSON.parse(String(row.venues_json)) as Array<{ venueId?: unknown }>;
    const venueIds = [...new Set(parsed.map((entry) => String(entry.venueId).toLowerCase()))]
      .filter((venueId): venueId is VenueId => VENUES.includes(venueId as VenueId))
      .sort((left, right) => VENUES.indexOf(left) - VENUES.indexOf(right));
    const previous = byBase.get(base);
    if (previous && previous.venueIds.length >= venueIds.length) continue;
    byBase.set(base, {
      sessionId: String(row.session_id),
      identityKey: String(row.identity_key),
      base,
      venueIds,
    });
  }
  return [...byBase.values()].sort((left, right) => left.base.localeCompare(right.base));
}

function loadFeeMap(
  db: DatabaseSync,
  sessionId: string,
  identityKey: string,
  venueIds: readonly VenueId[],
): FeeMap {
  const fees: FeeMap = {};
  for (const venueId of venueIds) {
    const rows = db
      .prepare(
        `SELECT taker_fee_bps, fee_source, COUNT(*) AS rows
         FROM two_way_books
         WHERE session_id=? AND identity_key=? AND venue_id=?
         GROUP BY taker_fee_bps, fee_source`,
      )
      .all(sessionId, identityKey, venueId) as Array<Record<string, unknown>>;
    if (rows.length !== 1) continue;
    const rawFee = rows[0]!.taker_fee_bps;
    const source = String(rows[0]!.fee_source ?? 'unknown');
    if (rawFee === null || rawFee === undefined || source === 'unknown') continue;
    const bps = new Decimal(String(rawFee));
    if (!bps.isFinite() || bps.lt(0)) continue;
    fees[venueId] = {
      bps,
      status: venueId === 'kucoin' ? 'PUBLIC_FALLBACK_ASSUMPTION' : 'ACCOUNT_FEE_ASSUMPTION',
      source,
    };
  }
  return fees;
}

function publicTradeSummary(
  db: DatabaseSync,
  base: string,
  startAt: number,
  endAt: number,
): PublicTradeSummary {
  const rows = db
    .prepare(
      `SELECT venue_id, COUNT(*) AS rows, COUNT(DISTINCT trade_key) AS unique_trades,
              SUM(CASE WHEN aggressor_side='buy' THEN 1 ELSE 0 END) AS buy_aggressor,
              SUM(CASE WHEN aggressor_side='sell' THEN 1 ELSE 0 END) AS sell_aggressor,
              SUM(CASE WHEN aggressor_side IS NULL OR aggressor_side NOT IN ('buy','sell') THEN 1 ELSE 0 END) AS unknown_aggressor
       FROM public_trades
       WHERE base=? AND local_received_at BETWEEN ? AND ?
       GROUP BY venue_id
       ORDER BY venue_id`,
    )
    .all(base, startAt, endAt) as Array<Record<string, unknown>>;
  const byVenue: PublicTradeSummary['byVenue'] = {};
  let totalRows = 0;
  let uniqueTrades = 0;
  for (const row of rows) {
    const venueId = String(row.venue_id);
    const current = {
      rows: Number(row.rows ?? 0),
      unique: Number(row.unique_trades ?? 0),
      buyAggressor: Number(row.buy_aggressor ?? 0),
      sellAggressor: Number(row.sell_aggressor ?? 0),
      unknownAggressor: Number(row.unknown_aggressor ?? 0),
    };
    byVenue[venueId] = current;
    totalRows += current.rows;
    uniqueTrades += current.unique;
  }
  return {
    dedupKey: 'venue_id|trade_key',
    totalRows,
    uniqueTrades,
    byVenue,
  };
}

function loadAsset(db: DatabaseSync, candidate: CandidateRow, cutoff: number): AssetData {
  const books = new Map<VenueId, Book[]>();
  for (const venueId of candidate.venueIds) books.set(venueId, []);
  let rowsRead = 0;
  let invalidRows = 0;
  const statement = db.prepare(
    `SELECT id, venue_id, received_at, bids_json, asks_json, fingerprint
     FROM two_way_books
     WHERE session_id=? AND identity_key=? AND received_at<=?
     ORDER BY venue_id, received_at, id`,
  );
  for (const row of statement.iterate(
    candidate.sessionId,
    candidate.identityKey,
    cutoff,
  ) as IterableIterator<Record<string, unknown>>) {
    const venueId = String(row.venue_id).toLowerCase() as VenueId;
    const target = books.get(venueId);
    if (!target) continue;
    try {
      const bids = parseBookLevels(String(row.bids_json), 'bids', DEPTH_LEVELS);
      const asks = parseBookLevels(String(row.asks_json), 'asks', DEPTH_LEVELS);
      if (bids.length === 0 || asks.length === 0) throw new Error('empty book');
      target.push({
        id: Number(row.id),
        venueId,
        receivedAt: Number(row.received_at),
        bids,
        asks,
        fingerprint: String(row.fingerprint),
      });
      rowsRead += 1;
    } catch {
      invalidRows += 1;
    }
  }
  const coverage: AssetData['coverage'] = {};
  const allFirst: number[] = [];
  const allLast: number[] = [];
  for (const venueId of candidate.venueIds) {
    const list = books.get(venueId)!;
    list.sort((left, right) => left.receivedAt - right.receivedAt || left.id - right.id);
    let maxGapMs: number | null = null;
    for (let index = 1; index < list.length; index += 1) {
      const gap = list[index]!.receivedAt - list[index - 1]!.receivedAt;
      maxGapMs = maxGapMs === null ? gap : Math.max(maxGapMs, gap);
    }
    coverage[venueId] = {
      books: list.length,
      firstAt: list[0]?.receivedAt ?? null,
      lastAt: list[list.length - 1]?.receivedAt ?? null,
      maxGapMs,
    };
    if (list.length > 0) {
      allFirst.push(list[0]!.receivedAt);
      allLast.push(list[list.length - 1]!.receivedAt);
    }
  }
  const firstAt = allFirst.length > 0 ? Math.min(...allFirst) : 0;
  const lastAt = allLast.length > 0 ? Math.max(...allLast) : 0;
  return {
    sessionId: candidate.sessionId,
    identityKey: candidate.identityKey,
    base: candidate.base,
    venueIds: candidate.venueIds,
    books,
    fees: loadFeeMap(db, candidate.sessionId, candidate.identityKey, candidate.venueIds),
    rowsRead,
    invalidRows,
    firstAt,
    lastAt,
    coverage,
    publicTrades: publicTradeSummary(db, candidate.base, firstAt, lastAt),
  };
}

function commonWindow(
  asset: AssetData,
  venues: readonly VenueId[],
): { startAt: number; endAt: number } | null {
  const lists = venues.map((venueId) => asset.books.get(venueId) ?? []);
  if (lists.some((list) => list.length === 0)) return null;
  const startAt = Math.max(...lists.map((list) => list[0]!.receivedAt));
  const endAt = Math.min(...lists.map((list) => list[list.length - 1]!.receivedAt));
  return endAt > startAt ? { startAt, endAt } : null;
}

function buildInitialStates(
  asset: AssetData,
  venues: readonly VenueId[],
  startAt: number,
): { states: Record<VenueId, VenueState>; unknown: string[]; initialFees: Decimal } {
  const states = {} as Record<VenueId, VenueState>;
  const unknown: string[] = [];
  let initialFees = ZERO;
  for (const venueId of venues) {
    const fee = asset.fees[venueId];
    if (!fee) {
      unknown.push(`fee_unknown:${venueId}`);
      continue;
    }
    const book = latestBookAtOrBefore(asset.books.get(venueId) ?? [], startAt);
    if (!book) {
      unknown.push(`missing_initial_book:${venueId}`);
      continue;
    }
    if (startAt - book.receivedAt > MAX_BOOK_AGE_MS) {
      unknown.push(`stale_initial_book:${venueId}:${startAt - book.receivedAt}ms`);
      continue;
    }
    const mark = midPrice(book);
    if (!mark) {
      unknown.push(`missing_initial_mid:${venueId}`);
      continue;
    }
    const buildBudget = INITIAL_BASE_USD.mul(TEN_THOUSAND).div(TEN_THOUSAND.plus(fee.bps));
    const build = walkBuyBaseWithinQuoteForBuild(book.asks, buildBudget);
    if (!build.filled) {
      unknown.push(`insufficient_initial_depth:${venueId}`);
      continue;
    }
    const buildFee = build.quote.mul(fee.bps).div(TEN_THOUSAND);
    const cash = INITIAL_CASH_USD.plus(INITIAL_BASE_USD).minus(build.quote).minus(buildFee);
    if (cash.lt(0)) {
      unknown.push(`negative_initial_balance:${venueId}`);
      continue;
    }
    initialFees = initialFees.plus(buildFee);
    states[venueId] = {
      cash,
      base: build.base,
      initialBase: build.base,
      mark,
      minCash: cash,
      minBase: build.base,
    };
  }
  return { states, unknown, initialFees };
}

function walkBuyBaseWithinQuoteForBuild(
  asks: Book['asks'],
  quoteBudget: Decimal,
): { base: Decimal; quote: Decimal; filled: boolean } {
  let remaining = quoteBudget;
  let base = ZERO;
  let quote = ZERO;
  for (const level of asks) {
    if (remaining.lte(0)) break;
    const levelQuote = level.price.mul(level.amount);
    const spend = Decimal.min(remaining, levelQuote);
    base = base.plus(spend.div(level.price));
    quote = quote.plus(spend);
    remaining = remaining.minus(spend);
  }
  return { base, quote, filled: remaining.lte(0) };
}

function terminalize(
  asset: AssetData,
  states: Partial<Record<VenueId, VenueState>>,
  venues: readonly VenueId[],
  endAt: number,
): {
  strategyPnlUsd: Decimal | null;
  buyHoldPnlUsd: Decimal | null;
  strategyVsBuyHoldUsd: Decimal | null;
  finalCashUsd: Decimal | null;
  residualBaseQty: Decimal | null;
  terminalFeesUsd: Decimal;
  minBalances: Record<string, { minCashUsd: string; minBaseQty: string }>;
  unknown: string[];
} {
  let complete = true;
  let finalCash = ZERO;
  let buyHoldValue = ZERO;
  let terminalFees = ZERO;
  let residualBase = ZERO;
  const unknown: string[] = [];
  const minBalances: Record<string, { minCashUsd: string; minBaseQty: string }> = {};
  const initialNav = INITIAL_CASH_USD.plus(INITIAL_BASE_USD).mul(venues.length);

  for (const venueId of venues) {
    const state = states[venueId];
    if (!state) {
      unknown.push(`missing_state:${venueId}`);
      complete = false;
      continue;
    }
    const fee = asset.fees[venueId];
    if (!fee) {
      unknown.push(`fee_unknown:${venueId}`);
      complete = false;
      continue;
    }
    const finalBook = latestBookAtOrBefore(asset.books.get(venueId) ?? [], endAt);
    if (!finalBook) {
      unknown.push(`missing_final_book:${venueId}`);
      complete = false;
      residualBase = residualBase.plus(state.base);
      continue;
    }
    if (endAt - finalBook.receivedAt > MAX_BOOK_AGE_MS) {
      unknown.push(`stale_final_book:${venueId}:${endAt - finalBook.receivedAt}ms`);
      complete = false;
      residualBase = residualBase.plus(state.base);
      continue;
    }
    const mark = midPrice(finalBook);
    if (!mark) {
      unknown.push(`missing_final_mid:${venueId}`);
      complete = false;
      residualBase = residualBase.plus(state.base);
      continue;
    }
    state.mark = mark;
    if (state.base.gt(0)) {
      const sale = walkSellBidsForTerminal(finalBook.bids, state.base);
      if (!sale.filled) {
        unknown.push(`insufficient_terminal_depth:${venueId}`);
        complete = false;
      }
      const feeUsd = sale.quote.mul(fee.bps).div(TEN_THOUSAND);
      state.cash = state.cash.plus(sale.quote).minus(feeUsd);
      state.base = state.base.minus(sale.base);
      terminalFees = terminalFees.plus(feeUsd);
    }
    finalCash = finalCash.plus(state.cash);
    residualBase = residualBase.plus(state.base);
    if (state.initialBase.gt(0)) {
      const sale = walkSellBidsForTerminal(finalBook.bids, state.initialBase);
      if (!sale.filled) {
        unknown.push(`insufficient_buyhold_depth:${venueId}`);
        complete = false;
      }
      const feeUsd = sale.quote.mul(fee.bps).div(TEN_THOUSAND);
      buyHoldValue = buyHoldValue.plus(INITIAL_CASH_USD).plus(sale.quote).minus(feeUsd);
    } else {
      buyHoldValue = buyHoldValue.plus(INITIAL_CASH_USD);
    }
    minBalances[venueId] = {
      minCashUsd: decimalString(state.minCash) ?? '0',
      minBaseQty: decimalString(state.minBase) ?? '0',
    };
  }
  return {
    strategyPnlUsd: complete ? finalCash.minus(initialNav) : null,
    buyHoldPnlUsd: complete ? buyHoldValue.minus(initialNav) : null,
    strategyVsBuyHoldUsd:
      complete && finalCash.minus(initialNav).isFinite()
        ? finalCash.minus(initialNav).minus(buyHoldValue.minus(initialNav))
        : null,
    finalCashUsd: complete ? finalCash : null,
    residualBaseQty: complete ? residualBase : null,
    terminalFeesUsd: terminalFees,
    minBalances,
    unknown,
  };
}

function walkSellBidsForTerminal(
  bids: readonly Book['bids'][number][],
  requestedBase: Decimal,
): { base: Decimal; quote: Decimal; filled: boolean } {
  let remaining = requestedBase;
  let base = ZERO;
  let quote = ZERO;
  for (const level of bids) {
    if (remaining.lte(0)) break;
    const take = Decimal.min(remaining, level.amount);
    base = base.plus(take);
    quote = quote.plus(take.mul(level.price));
    remaining = remaining.minus(take);
  }
  return { base, quote, filled: remaining.lte(0) };
}

function classifyRun(run: RunResult, mode: 'pair' | 'cycle'): void {
  const reasons: string[] = [];
  if (run.unknown.length > 0) reasons.push('UNKNOWN_PRESENT');
  if (run.trades.length === 0) reasons.push('NO_TRADES');
  if (
    mode === 'pair' &&
    run.trades.length > 0 &&
    Object.values(run.directionCounts).filter((count) => count > 0).length < 2
  ) {
    reasons.push('ONE_WAY_ONLY');
  }
  if (mode === 'cycle' && run.trades.length > 0 && run.closedCycles === 0) {
    reasons.push('NO_CLOSED_THREE_VENUE_CYCLE');
  }
  if (run.trades.length < MIN_TRADES) reasons.push('INSUFFICIENT_TRADES');
  if (run.durationMs < MIN_SPLIT_DURATION_MS) reasons.push('INSUFFICIENT_DURATION');
  if (run.strategyPnlUsd === null) reasons.push('PNL_UNKNOWN');
  else if (run.strategyPnlUsd.lte(0)) reasons.push('NON_POSITIVE_PNL');
  if (
    run.strategyPnlUsd !== null &&
    run.buyHoldPnlUsd !== null &&
    run.strategyPnlUsd.lte(run.buyHoldPnlUsd)
  ) {
    reasons.push('DOES_NOT_BEAT_BUY_HOLD');
  }
  if (mode === 'pair' && run.bidirectionalTradeClusters === 0) {
    reasons.push('NO_ACTUAL_BIDIRECTIONAL_EPISODE');
  }
  reasons.push('PUBLIC_L2_ONLY', 'FEE_ASSUMPTION_NOT_PRIVATE_EVIDENCE', 'STRICT_SAMPLE_15_MIN');

  let status: string;
  if (run.unknown.length > 0 || run.strategyPnlUsd === null) status = 'UNKNOWN';
  else if (run.trades.length === 0) status = 'NO_TRADES';
  else if (mode === 'cycle' && run.closedCycles === 0) status = 'INCOMPLETE_CYCLES';
  else if (
    mode === 'pair' &&
    Object.values(run.directionCounts).filter((count) => count > 0).length < 2
  ) {
    status = 'ONE_WAY_ONLY';
  } else if (run.trades.length < MIN_TRADES || run.durationMs < MIN_SPLIT_DURATION_MS) {
    status = 'INSUFFICIENT';
  } else if (run.strategyPnlUsd.lte(0)) {
    status = 'NEGATIVE';
  } else if (run.buyHoldPnlUsd !== null && run.strategyPnlUsd.lte(run.buyHoldPnlUsd)) {
    status = 'POSITIVE_BELOW_BUY_HOLD';
  } else {
    status = 'POSITIVE_NOT_STRICT';
  }
  run.failureReasons = [...new Set(reasons)];
  run.status = status;
}

function markEquity(
  states: Partial<Record<VenueId, VenueState>>,
  initialNav: Decimal,
): Decimal | null {
  let value = ZERO;
  for (const state of Object.values(states)) {
    if (!state || !state.mark.isFinite() || state.mark.lte(0)) return null;
    value = value.plus(state.cash).plus(state.base.mul(state.mark));
  }
  return value.minus(initialNav);
}

function runPairReplay(input: {
  asset: AssetData;
  venues: readonly [VenueId, VenueId];
  name: RunResult['name'];
  startAt: number;
  endAt: number;
  clipUsd: Decimal;
  minNetBps: Decimal;
  labelCutoffAt?: number;
}): RunResult {
  const durationMs = input.endAt - input.startAt;
  const rejections: Record<string, number> = {};
  const trades: TradeRecord[] = [];
  const unknown: string[] = [];
  const initial = buildInitialStates(input.asset, input.venues, input.startAt);
  unknown.push(...initial.unknown);
  const states = initial.states;
  const initialNav = INITIAL_CASH_USD.plus(INITIAL_BASE_USD).mul(2);
  const directionCounts: Record<string, number> = {
    [`${input.venues[0]}->${input.venues[1]}`]: 0,
    [`${input.venues[1]}->${input.venues[0]}`]: 0,
  };
  const signalEvents: DirectionEvent[] = [];
  const usedExecutionStates = new Set<string>();
  let triggerCount = 0;
  let referenceSignalCount = 0;
  let executionProbeCount = 0;
  let cumulativeCashFlow = ZERO;
  let maxReferenceNetBps: Decimal | null = null;
  let maxActualNetBps: Decimal | null = null;

  if (input.venues.every((venueId) => states[venueId])) {
    const triggers = [
      ...(input.asset.books.get(input.venues[0]) ?? []),
      ...(input.asset.books.get(input.venues[1]) ?? []),
    ].sort((left, right) => left.receivedAt - right.receivedAt || left.id - right.id);
    for (const trigger of triggers) {
      const decisionAt = trigger.receivedAt;
      const execAt = decisionAt + LATENCY_MS;
      if (execAt < input.startAt || execAt > input.endAt) continue;
      triggerCount += 1;
      const decisionBooks = new Map<VenueId, Book>();
      let referenceValid = true;
      for (const venueId of input.venues) {
        const book = latestBookAtOrBefore(input.asset.books.get(venueId) ?? [], decisionAt);
        if (!book) {
          increment(rejections, 'reference_missing');
          referenceValid = false;
          break;
        }
        if (decisionAt - book.receivedAt > MAX_BOOK_AGE_MS) {
          increment(rejections, 'reference_stale');
          referenceValid = false;
          break;
        }
        decisionBooks.set(venueId, book);
      }
      if (!referenceValid) continue;
      const decisionSkew = Math.abs(
        decisionBooks.get(input.venues[0])!.receivedAt -
          decisionBooks.get(input.venues[1])!.receivedAt,
      );
      if (decisionSkew > MAX_PAIR_SKEW_MS) {
        increment(rejections, 'reference_pair_skew');
        continue;
      }

      const candidates: Array<{ buyVenueId: VenueId; sellVenueId: VenueId; fill: PairFill }> = [];
      for (const [buyVenueId, sellVenueId] of [
        [input.venues[0], input.venues[1]],
        [input.venues[1], input.venues[0]],
      ] as Array<[VenueId, VenueId]>) {
        const buyState = states[buyVenueId]!;
        const sellState = states[sellVenueId]!;
        const buyFee = input.asset.fees[buyVenueId];
        const sellFee = input.asset.fees[sellVenueId];
        if (!buyFee || !sellFee) {
          increment(rejections, 'fee_unknown');
          continue;
        }
        const reference = fillPairAtBooks({
          buyBook: decisionBooks.get(buyVenueId)!,
          sellBook: decisionBooks.get(sellVenueId)!,
          clipUsd: input.clipUsd,
          buyCash: buyState.cash,
          sellBase: sellState.base,
          buyFeeBps: buyFee.bps,
          sellFeeBps: sellFee.bps,
        });
        if ('reason' in reference) {
          increment(rejections, `reference_${reference.reason}`);
          continue;
        }
        if (reference.buyQuote.lt(MIN_TRADE_NOTIONAL_USD)) {
          increment(rejections, 'reference_below_min_notional');
          continue;
        }
        maxReferenceNetBps =
          maxReferenceNetBps === null
            ? reference.netBps
            : Decimal.max(maxReferenceNetBps, reference.netBps);
        if (reference.netBps.lte(input.minNetBps)) {
          increment(rejections, 'below_min_net');
          continue;
        }
        candidates.push({ buyVenueId, sellVenueId, fill: reference });
      }
      if (candidates.length === 0) continue;
      referenceSignalCount += 1;
      candidates.sort((left, right) => right.fill.netBps.comparedTo(left.fill.netBps));

      for (const candidate of candidates) {
        const executionBooks = new Map<VenueId, Book>();
        let executionValid = true;
        for (const venueId of input.venues) {
          const book = latestBookAtOrBefore(input.asset.books.get(venueId) ?? [], execAt);
          if (!book) {
            increment(rejections, 'execution_missing');
            executionValid = false;
            break;
          }
          if (execAt - book.receivedAt > MAX_BOOK_AGE_MS) {
            increment(rejections, 'execution_stale');
            executionValid = false;
            break;
          }
          executionBooks.set(venueId, book);
        }
        if (!executionValid) continue;
        const buyBook = executionBooks.get(candidate.buyVenueId)!;
        const sellBook = executionBooks.get(candidate.sellVenueId)!;
        const executionSkew = Math.abs(buyBook.receivedAt - sellBook.receivedAt);
        if (executionSkew > MAX_PAIR_SKEW_MS) {
          increment(rejections, 'execution_pair_skew');
          continue;
        }
        const executionKey = `${candidate.buyVenueId}:${buyBook.fingerprint}|${candidate.sellVenueId}:${sellBook.fingerprint}`;
        if (usedExecutionStates.has(executionKey)) {
          increment(rejections, 'duplicate_execution_state');
          continue;
        }
        executionProbeCount += 1;
        const buyState = states[candidate.buyVenueId]!;
        const sellState = states[candidate.sellVenueId]!;
        const buyFee = input.asset.fees[candidate.buyVenueId]!;
        const sellFee = input.asset.fees[candidate.sellVenueId]!;
        const actual = fillPairAtBooks({
          buyBook,
          sellBook,
          clipUsd: input.clipUsd,
          buyCash: buyState.cash,
          sellBase: sellState.base,
          buyFeeBps: buyFee.bps,
          sellFeeBps: sellFee.bps,
        });
        if ('reason' in actual) {
          increment(rejections, `execution_${actual.reason}`);
          continue;
        }
        if (actual.buyQuote.lt(MIN_TRADE_NOTIONAL_USD)) {
          increment(rejections, 'execution_below_min_notional');
          continue;
        }
        if (actual.netBps.lte(input.minNetBps)) {
          increment(rejections, 'execution_below_min_net');
          continue;
        }
        maxActualNetBps =
          maxActualNetBps === null ? actual.netBps : Decimal.max(maxActualNetBps, actual.netBps);
        const nextBuyCash = buyState.cash.minus(actual.buyQuote).minus(actual.buyFee);
        const nextBuyBase = buyState.base.plus(actual.buyBase);
        const nextSellCash = sellState.cash.plus(actual.sellQuote).minus(actual.sellFee);
        const nextSellBase = sellState.base.minus(actual.buyBase);
        if (nextBuyCash.lt(0) || nextBuyBase.lt(0) || nextSellCash.lt(0) || nextSellBase.lt(0)) {
          increment(rejections, 'negative_balance_invariant');
          continue;
        }
        buyState.cash = nextBuyCash;
        buyState.base = nextBuyBase;
        sellState.cash = nextSellCash;
        sellState.base = nextSellBase;
        buyState.mark = midPrice(buyBook) ?? buyState.mark;
        sellState.mark = midPrice(sellBook) ?? sellState.mark;
        buyState.minCash = Decimal.min(buyState.minCash, buyState.cash);
        buyState.minBase = Decimal.min(buyState.minBase, buyState.base);
        sellState.minCash = Decimal.min(sellState.minCash, sellState.cash);
        sellState.minBase = Decimal.min(sellState.minBase, sellState.base);
        cumulativeCashFlow = cumulativeCashFlow.plus(actual.cashFlow);
        const direction = `${candidate.buyVenueId}->${candidate.sellVenueId}`;
        directionCounts[direction] = (directionCounts[direction] ?? 0) + 1;
        const tradeAt = execAt;
        signalEvents.push({ at: tradeAt, direction });
        trades.push({
          at: tradeAt,
          decisionAt,
          triggerVenue: trigger.venueId,
          direction,
          kind: 'pair',
          baseQuantity: actual.buyBase,
          buyQuote: actual.buyQuote,
          buyFee: actual.buyFee,
          sellQuote: actual.sellQuote,
          sellFee: actual.sellFee,
          cashFlow: actual.cashFlow,
          cumulativeCashFlow,
          equityMarkPnl: markEquity(states, initialNav),
          partial: actual.partialReasons,
          buyBookAt: buyBook.receivedAt,
          sellBookAt: sellBook.receivedAt,
          bookSkewMs: executionSkew,
          postBalances: Object.fromEntries(
            input.venues.map((venueId) => [
              venueId,
              {
                cashUsd: decimalString(states[venueId]!.cash) ?? '0',
                baseQty: decimalString(states[venueId]!.base, 18) ?? '0',
              },
            ]),
          ),
        });
        usedExecutionStates.add(executionKey);
        break;
      }
    }
  }

  const finalized = terminalize(input.asset, states, input.venues, input.endAt);
  unknown.push(...finalized.unknown);
  const directionSequence = trades.map((trade) => trade.direction);
  const run: RunResult = {
    name: input.name,
    venues: [...input.venues],
    startAt: input.startAt,
    endAt: input.endAt,
    durationMs,
    triggerCount,
    referenceSignalCount,
    executionProbeCount,
    maxReferenceNetBps,
    maxActualNetBps,
    trades,
    closedCycles: 0,
    incompleteCycles: 0,
    directionCounts,
    directionTransitions: countDirectionTransitions(directionSequence),
    bidirectionalTradeClusters: clusterDirectionEvents(
      trades.map((trade) => ({ at: trade.at, direction: trade.direction })),
      EPISODE_GAP_MS,
    ).bidirectionalClusters,
    rawSignalClusters: clusterDirectionEvents(signalEvents, EPISODE_GAP_MS),
    rejections,
    unknown,
    initialFeesUsd: initial.initialFees,
    terminalFeesUsd: finalized.terminalFeesUsd,
    cashFlowPnlUsd: cumulativeCashFlow,
    finalCashUsd: finalized.finalCashUsd,
    residualBaseQty: finalized.residualBaseQty,
    strategyPnlUsd: finalized.strategyPnlUsd,
    buyHoldPnlUsd: finalized.buyHoldPnlUsd,
    strategyVsBuyHoldUsd: finalized.strategyVsBuyHoldUsd,
    minBalances: finalized.minBalances,
    status: '',
    failureReasons: [],
  };
  classifyRun(run, 'pair');
  return run;
}

function maxSkew(books: readonly Book[]): number {
  let minimum = Infinity;
  let maximum = -Infinity;
  for (const book of books) {
    minimum = Math.min(minimum, book.receivedAt);
    maximum = Math.max(maximum, book.receivedAt);
  }
  return maximum - minimum;
}

function sumDecimals(values: readonly Decimal[]): Decimal {
  return values.reduce((sum, value) => sum.plus(value), ZERO);
}

function runCycleReplay(input: {
  asset: AssetData;
  venues: readonly [VenueId, VenueId, VenueId];
  name: RunResult['name'];
  startAt: number;
  endAt: number;
  minNetBps: Decimal;
  labelCutoffAt?: number;
}): RunResult {
  const durationMs = input.endAt - input.startAt;
  const rejections: Record<string, number> = {};
  const trades: TradeRecord[] = [];
  const unknown: string[] = [];
  const initial = buildInitialStates(input.asset, input.venues, input.startAt);
  unknown.push(...initial.unknown);
  const states = initial.states;
  const initialNav = INITIAL_CASH_USD.plus(INITIAL_BASE_USD).mul(3);
  const cycleDirection = `${input.venues[0]}->${input.venues[1]}->${input.venues[2]}->${input.venues[0]}`;
  const directionCounts: Record<string, number> = { [cycleDirection]: 0 };
  const signalEvents: DirectionEvent[] = [];
  const usedExecutionStates = new Set<string>();
  let triggerCount = 0;
  let referenceSignalCount = 0;
  let executionProbeCount = 0;
  let cumulativeCashFlow = ZERO;
  let closedCycles = 0;
  let incompleteCycles = 0;
  let maxReferenceNetBps: Decimal | null = null;
  let maxActualNetBps: Decimal | null = null;
  const fees = input.asset.fees;

  if (input.venues.every((venueId) => states[venueId] && fees[venueId])) {
    const feeBps = Object.fromEntries(
      input.venues.map((venueId) => [venueId, fees[venueId]!.bps]),
    ) as Record<VenueId, Decimal>;
    const triggers = input.venues
      .flatMap((venueId) => input.asset.books.get(venueId) ?? [])
      .sort((left, right) => left.receivedAt - right.receivedAt || left.id - right.id);
    for (const trigger of triggers) {
      const decisionAt = trigger.receivedAt;
      const execAt = decisionAt + LATENCY_MS;
      if (execAt < input.startAt || execAt > input.endAt) continue;
      triggerCount += 1;
      const decisionBooks: Partial<Record<VenueId, Book>> = {};
      let valid = true;
      for (const venueId of input.venues) {
        const book = latestBookAtOrBefore(input.asset.books.get(venueId) ?? [], decisionAt);
        if (!book) {
          increment(rejections, 'reference_missing');
          valid = false;
          break;
        }
        if (decisionAt - book.receivedAt > MAX_BOOK_AGE_MS) {
          increment(rejections, 'reference_stale');
          valid = false;
          break;
        }
        decisionBooks[venueId] = book;
      }
      if (!valid) continue;
      const decisionBookList = input.venues.map((venueId) => decisionBooks[venueId]!);
      if (maxSkew(decisionBookList) > MAX_PAIR_SKEW_MS) {
        increment(rejections, 'reference_three_venue_skew');
        continue;
      }
      const referencePlanResult = planCycle({
        venues: input.venues,
        books: decisionBooks as Record<VenueId, Book>,
        states,
        feesBps: feeBps,
        maxBuyQuote: INITIAL_CASH_USD,
      });
      if (!referencePlanResult.plan) {
        increment(rejections, `reference_plan_${referencePlanResult.reason}`);
        continue;
      }
      const referencePlan = referencePlanResult.plan;
      maxReferenceNetBps =
        maxReferenceNetBps === null
          ? referencePlan.netBps
          : Decimal.max(maxReferenceNetBps, referencePlan.netBps);
      if (referencePlan.buyQuoteTotal.lt(MIN_TRADE_NOTIONAL_USD.mul(3))) {
        increment(rejections, 'reference_below_min_notional');
        continue;
      }
      if (referencePlan.netBps.lte(input.minNetBps)) {
        increment(rejections, 'below_min_net');
        continue;
      }
      referenceSignalCount += 1;
      signalEvents.push({ at: decisionAt, direction: cycleDirection });

      const executionBooks: Partial<Record<VenueId, Book>> = {};
      valid = true;
      for (const venueId of input.venues) {
        const book = latestBookAtOrBefore(input.asset.books.get(venueId) ?? [], execAt);
        if (!book) {
          increment(rejections, 'execution_missing');
          valid = false;
          break;
        }
        if (execAt - book.receivedAt > MAX_BOOK_AGE_MS) {
          increment(rejections, 'execution_stale');
          valid = false;
          break;
        }
        executionBooks[venueId] = book;
      }
      if (!valid) continue;
      const executionBookList = input.venues.map((venueId) => executionBooks[venueId]!);
      if (maxSkew(executionBookList) > MAX_PAIR_SKEW_MS) {
        increment(rejections, 'execution_three_venue_skew');
        continue;
      }
      const executionKey = input.venues
        .map((venueId) => `${venueId}:${executionBooks[venueId]!.fingerprint}`)
        .join('|');
      if (usedExecutionStates.has(executionKey)) {
        increment(rejections, 'duplicate_execution_state');
        continue;
      }
      executionProbeCount += 1;
      const actualPlanResult = planCycle({
        venues: input.venues,
        books: executionBooks as Record<VenueId, Book>,
        states,
        feesBps: feeBps,
        maxBuyQuote: INITIAL_CASH_USD,
      });
      if (!actualPlanResult.plan) {
        increment(rejections, `execution_plan_${actualPlanResult.reason}`);
        continue;
      }
      const actualPlan = actualPlanResult.plan;
      if (
        actualPlan.netBps.lte(input.minNetBps) ||
        actualPlan.buyQuoteTotal.lt(MIN_TRADE_NOTIONAL_USD.mul(3))
      ) {
        increment(rejections, 'execution_below_min_net');
        continue;
      }
      maxActualNetBps =
        maxActualNetBps === null
          ? actualPlan.netBps
          : Decimal.max(maxActualNetBps, actualPlan.netBps);
      const execution = executeCyclePlan({
        plan: actualPlan,
        books: executionBooks as Record<VenueId, Book>,
        states,
        feesBps: feeBps,
      });
      const buyQuote = sumDecimals(execution.buyFills.map((fill) => fill.quote));
      const sellQuote = sumDecimals(execution.sellFills.map((fill) => fill.quote));
      const buyFee = sumDecimals(execution.buyFills.map((fill) => fill.fee));
      const sellFee = sumDecimals(execution.sellFills.map((fill) => fill.fee));
      const cashFlow = sellQuote.minus(sellFee).minus(buyQuote).minus(buyFee);
      if (execution.closed) closedCycles += 1;
      else incompleteCycles += 1;
      cumulativeCashFlow = cumulativeCashFlow.plus(cashFlow);
      directionCounts[cycleDirection] = (directionCounts[cycleDirection] ?? 0) + 1;
      const marks = input.venues.map((venueId) => midPrice(executionBooks[venueId]!));
      input.venues.forEach((venueId, index) => {
        const mark = marks[index];
        if (mark) states[venueId]!.mark = mark;
        states[venueId]!.minCash = Decimal.min(states[venueId]!.minCash, states[venueId]!.cash);
        states[venueId]!.minBase = Decimal.min(states[venueId]!.minBase, states[venueId]!.base);
      });
      trades.push({
        at: execAt,
        decisionAt,
        triggerVenue: 'cycle',
        direction: cycleDirection,
        kind: 'cycle',
        baseQuantity: actualPlan.baseQuantity,
        buyQuote,
        buyFee,
        sellQuote,
        sellFee,
        cashFlow,
        cumulativeCashFlow,
        equityMarkPnl: markEquity(states, initialNav),
        partial: execution.closed ? [] : [execution.partialReason ?? 'cycle_incomplete'],
        buyBookAt: Math.min(...executionBookList.map((book) => book.receivedAt)),
        sellBookAt: Math.max(...executionBookList.map((book) => book.receivedAt)),
        bookSkewMs: maxSkew(executionBookList),
        cycleClosed: execution.closed,
        cyclePartialReason: execution.partialReason,
        cycleLegs: cycleLegs(input.venues).map((leg) => `${leg.buyVenueId}->${leg.sellVenueId}`),
        postBalances: Object.fromEntries(
          input.venues.map((venueId) => [
            venueId,
            {
              cashUsd: decimalString(states[venueId]!.cash) ?? '0',
              baseQty: decimalString(states[venueId]!.base, 18) ?? '0',
            },
          ]),
        ),
      });
      usedExecutionStates.add(executionKey);
    }
  }

  const finalized = terminalize(input.asset, states, input.venues, input.endAt);
  unknown.push(...finalized.unknown);
  const run: RunResult = {
    name: input.name,
    venues: [...input.venues],
    startAt: input.startAt,
    endAt: input.endAt,
    durationMs,
    triggerCount,
    referenceSignalCount,
    executionProbeCount,
    maxReferenceNetBps,
    maxActualNetBps,
    trades,
    closedCycles,
    incompleteCycles,
    directionCounts,
    directionTransitions: 0,
    bidirectionalTradeClusters: 0,
    rawSignalClusters: clusterDirectionEvents(signalEvents, EPISODE_GAP_MS),
    rejections,
    unknown,
    initialFeesUsd: initial.initialFees,
    terminalFeesUsd: finalized.terminalFeesUsd,
    cashFlowPnlUsd: cumulativeCashFlow,
    finalCashUsd: finalized.finalCashUsd,
    residualBaseQty: finalized.residualBaseQty,
    strategyPnlUsd: finalized.strategyPnlUsd,
    buyHoldPnlUsd: finalized.buyHoldPnlUsd,
    strategyVsBuyHoldUsd: finalized.strategyVsBuyHoldUsd,
    minBalances: finalized.minBalances,
    status: '',
    failureReasons: [],
  };
  classifyRun(run, 'cycle');
  return run;
}

function selectPairCombo(combos: readonly PairCombo[]): PairCombo | null {
  const eligible = combos.filter(
    (combo) =>
      combo.clipUsd.gte(STRICT_MIN_CLIP_USD) &&
      combo.train.strategyPnlUsd !== null &&
      combo.train.strategyPnlUsd.isFinite() &&
      combo.train.trades.length > 0,
  );
  eligible.sort(
    (left, right) =>
      right.train.strategyPnlUsd!.comparedTo(left.train.strategyPnlUsd!) ||
      right.train.trades.length - left.train.trades.length ||
      left.clipUsd.comparedTo(right.clipUsd) ||
      left.minNetBps.comparedTo(right.minNetBps),
  );
  return eligible[0] ?? null;
}

function selectCycleCombo(combos: readonly CycleCombo[]): CycleCombo | null {
  const eligible = combos.filter(
    (combo) =>
      combo.train.strategyPnlUsd !== null &&
      combo.train.strategyPnlUsd.isFinite() &&
      combo.train.closedCycles > 0,
  );
  eligible.sort(
    (left, right) =>
      right.train.strategyPnlUsd!.comparedTo(left.train.strategyPnlUsd!) ||
      right.train.closedCycles - left.train.closedCycles ||
      left.minNetBps.comparedTo(right.minNetBps),
  );
  return eligible[0] ?? null;
}

function comboStatus(train: RunResult, test: RunResult, mode: 'pair' | 'cycle'): string {
  if (train.status === 'UNKNOWN' || test.status === 'UNKNOWN') return 'UNKNOWN';
  if (train.trades.length === 0 && test.trades.length === 0) return 'NO_TRADES';
  if (mode === 'cycle') {
    if (train.closedCycles === 0 && test.closedCycles === 0) return 'NO_CLOSED_CYCLE';
    if (
      train.strategyPnlUsd !== null &&
      test.strategyPnlUsd !== null &&
      train.strategyPnlUsd.gt(0) &&
      test.strategyPnlUsd.gt(0)
    ) {
      return 'POSITIVE_BOTH_NOT_STRICT';
    }
    return 'NEGATIVE_OR_MIXED';
  }
  if (train.status === 'ONE_WAY_ONLY' || test.status === 'ONE_WAY_ONLY') return 'ONE_WAY_ONLY';
  if (train.status === 'INSUFFICIENT' || test.status === 'INSUFFICIENT') return 'INSUFFICIENT';
  if (
    train.strategyPnlUsd !== null &&
    test.strategyPnlUsd !== null &&
    train.strategyPnlUsd.gt(0) &&
    test.strategyPnlUsd.gt(0)
  ) {
    return 'POSITIVE_BOTH_NOT_STRICT';
  }
  return 'NEGATIVE_OR_MIXED';
}

function runCsvRow(run: RunResult): Record<string, string | number | null> {
  return {
    status: run.status,
    strategy_pnl_usd: decimalNumber(run.strategyPnlUsd),
    buy_hold_pnl_usd: decimalNumber(run.buyHoldPnlUsd),
    vs_buy_hold_usd: decimalNumber(run.strategyVsBuyHoldUsd),
    sample_count: run.trades.length,
    closed_cycles: run.closedCycles,
    incomplete_cycles: run.incompleteCycles,
    duration_ms: run.durationMs,
    trigger_count: run.triggerCount,
    reference_signal_count: run.referenceSignalCount,
    execution_probe_count: run.executionProbeCount,
    max_reference_net_bps: decimalNumber(run.maxReferenceNetBps, 8),
    max_actual_net_bps: decimalNumber(run.maxActualNetBps, 8),
    bidirectional_trade_clusters: run.bidirectionalTradeClusters,
    unknown_count: run.unknown.length,
    unknown: run.unknown.join('|'),
    failure_reasons: run.failureReasons.join('|'),
  };
}

function serializeTrade(trade: TradeRecord): Record<string, unknown> {
  return {
    at: trade.at,
    atIso: new Date(trade.at).toISOString(),
    decisionAt: trade.decisionAt,
    triggerVenue: trade.triggerVenue,
    kind: trade.kind,
    direction: trade.direction,
    baseQuantity: decimalString(trade.baseQuantity, 18),
    buyQuoteUsd: decimalString(trade.buyQuote),
    buyFeeUsd: decimalString(trade.buyFee),
    sellQuoteUsd: decimalString(trade.sellQuote),
    sellFeeUsd: decimalString(trade.sellFee),
    cashFlowUsd: decimalString(trade.cashFlow),
    cumulativeCashFlowUsd: decimalString(trade.cumulativeCashFlow),
    equityMarkPnlUsd: decimalString(trade.equityMarkPnl),
    partial: trade.partial,
    buyBookAt: trade.buyBookAt,
    sellBookAt: trade.sellBookAt,
    bookSkewMs: trade.bookSkewMs,
    cycleClosed: trade.cycleClosed ?? null,
    cyclePartialReason: trade.cyclePartialReason ?? null,
    cycleLegs: trade.cycleLegs ?? null,
    postBalances: trade.postBalances,
  };
}

function serializeRun(run: RunResult, includeTrades = false): Record<string, unknown> {
  return {
    ...runCsvRow(run),
    startAt: run.startAt,
    startAtIso: new Date(run.startAt).toISOString(),
    endAt: run.endAt,
    endAtIso: new Date(run.endAt).toISOString(),
    venues: run.venues,
    directionCounts: run.directionCounts,
    directionTransitions: run.directionTransitions,
    rawSignalClusters: run.rawSignalClusters,
    rejections: run.rejections,
    initialFeesUsd: decimalString(run.initialFeesUsd),
    terminalFeesUsd: decimalString(run.terminalFeesUsd),
    cashFlowPnlUsd: decimalString(run.cashFlowPnlUsd),
    finalCashUsd: decimalString(run.finalCashUsd),
    residualBaseQty: decimalString(run.residualBaseQty, 18),
    minBalances: run.minBalances,
    ...(includeTrades ? { trades: run.trades.map(serializeTrade) } : {}),
  };
}

function csvValue(value: unknown): string {
  if (value === null || value === undefined) return '';
  const text = String(value);
  const quote = String.fromCharCode(34);
  const needsQuote =
    text.includes(quote) || text.includes(',') || text.includes('\n') || text.includes('\r');
  return needsQuote ? `${quote}${text.split(quote).join(quote + quote)}${quote}` : text;
}

function writeCsv(
  path: string,
  header: readonly string[],
  rows: ReadonlyArray<Record<string, unknown>>,
): void {
  const lines = [header.join(',')];
  for (const row of rows) lines.push(header.map((key) => csvValue(row[key])).join(','));
  writeFileSync(path, `${lines.join('\n')}\n`, 'utf8');
}
