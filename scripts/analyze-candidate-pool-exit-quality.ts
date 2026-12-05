import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Decimal } from '@arb/core';
import {
  loadCandidatePoolDatabase,
  type CandidateDatabaseEvidence,
  type CandidateBookSnapshot,
  type CandidateRecord,
} from './lib/candidate-pool-backtest.js';
import {
  buildCandidateRanking,
  buildEpisodes,
  formatDecimal,
  runReservePolicy,
  selectPolicyFromTrain,
  splitObservations,
  summarizeDirectionStats,
  enforceReservePolicyReconciliation,
  summarizePairStats,
  summarizePolicyResults,
  summarizeReversals,
  type CandidateAnalysis,
  type ExitObservation,
  type ExitQualityConfig,
  type ExitBook,
  type ExitEpisode,
  type ReservePolicyResult,
  type PolicySplitSummary,
} from './lib/candidate-pool-exit-quality.js';

export * from './lib/candidate-pool-exit-quality.js';
export { parseCliArgs, dedupeObservations } from './lib/candidate-pool-exit-quality-cli.js';
import { dedupeObservations, parseCliArgs } from './lib/candidate-pool-exit-quality-cli.js';

function toExitBook(book: CandidateBookSnapshot | undefined): ExitBook | null {
  return book
    ? { venueId: book.venueId, receivedAt: book.receivedAt, bids: book.bids, asks: book.asks }
    : null;
}
export function observationsFromRecords(
  records: readonly CandidateRecord[],
  dbPath: string,
): ExitObservation[] {
  return records.map((record) => ({
    rowId: record.rowId,
    dbPath,
    runId: record.runId,
    cycle: record.cycle,
    candidateKey: record.candidateKey,
    identityKey: record.identityKey,
    base: record.base,
    buyVenueId: record.buyVenueId,
    sellVenueId: record.sellVenueId,
    observedAt: record.observedAt,
    buyFeeBps: record.buyFeeBps,
    sellFeeBps: record.sellFeeBps,
    buyBook: toExitBook(record.books[record.buyVenueId]),
    sellBook: toExitBook(record.books[record.sellVenueId]),
    identity: record.identity,
    transferVerdict: record.transfer?.verdict ?? null,
    transferReasons: record.transfer?.reasons ?? [],
    mode: record.mode,
    stale: record.stale,
  }));
}
function csvCell(value: string | number | boolean | null): string {
  const text = value === null ? '' : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}
function csvRows(header: readonly string[], rows: ReadonlyArray<readonly unknown[]>): string {
  return (
    [
      header.map(csvCell).join(','),
      ...rows.map((row) =>
        row.map((value) => csvCell(value as string | number | boolean | null)).join(','),
      ),
    ].join('\n') + '\n'
  );
}
export interface LoadedExitQualityInput {
  observations: ExitObservation[];
  databases: CandidateDatabaseEvidence[];
  rawRows: number;
  duplicateRows: number;
  duplicateGroups: number;
}
export function loadExitQualityInput(dbPaths: readonly string[]): LoadedExitQualityInput {
  const observations: ExitObservation[] = [];
  const databases: CandidateDatabaseEvidence[] = [];
  for (const dbPath of dbPaths) {
    const load = loadCandidatePoolDatabase(dbPath);
    databases.push(load.evidence);
    observations.push(...observationsFromRecords(load.records, dbPath));
  }
  const deduped = dedupeObservations(observations);
  return {
    observations: deduped.observations,
    databases,
    rawRows: deduped.rawRows,
    duplicateRows: deduped.duplicateRows,
    duplicateGroups: deduped.duplicateGroups,
  };
}

function jsonReplacer(_key: string, value: unknown): unknown {
  return value instanceof Decimal ? value.toFixed() : value;
}
function countUnknownStats(observations: readonly ExitObservation[]): Record<string, number> {
  let missingBook = 0;
  let emptySide = 0;
  let stale = 0;
  let missingIdentity = 0;
  let missingTransfer = 0;
  let missingBuyVenue = 0;
  let missingSellVenue = 0;
  for (const observation of observations) {
    if (!observation.buyBook || !observation.sellBook) missingBook += 1;
    if (
      (observation.buyBook &&
        (observation.buyBook.asks.length === 0 || observation.buyBook.bids.length === 0)) ||
      (observation.sellBook &&
        (observation.sellBook.asks.length === 0 || observation.sellBook.bids.length === 0))
    )
      emptySide += 1;
    if (observation.stale) stale += 1;
    if (!observation.identity) missingIdentity += 1;
    if (!observation.transferVerdict) missingTransfer += 1;
    if (!observation.buyVenueId) missingBuyVenue += 1;
    if (!observation.sellVenueId) missingSellVenue += 1;
  }
  return {
    rows: observations.length,
    missingBook,
    emptySide,
    stale,
    missingIdentity,
    missingTransfer,
    missingBuyVenue,
    missingSellVenue,
  };
}
function buildPolicyCandidateCsvRows(
  split: 'train' | 'test',
  candidates: readonly CandidateAnalysis[],
  reserveFraction: number,
  participationRate: number,
): Array<readonly unknown[]> {
  return candidates.map((candidate) => {
    const result = split === 'train' ? candidate.trainPolicy : candidate.testPolicy;
    return [
      split,
      candidate.pair.candidateKey,
      candidate.pair.identityKey,
      candidate.pair.base,
      `${candidate.pair.buyVenueId}->${candidate.pair.sellVenueId}`,
      reserveFraction,
      participationRate,
      result.status,
      formatDecimal(result.netPnlUsd),
      formatDecimal(result.holdPnlUsd),
      formatDecimal(result.deltaVsHoldUsd),
      formatDecimal(result.signalSpreadPnlUsd),
      formatDecimal(result.ledgerRealizedPnlUsd),
      formatDecimal(result.unrealizedPnlUsd),
      result.forwardTrades,
      result.reverseTrades,
      formatDecimal(result.filledVolumeUsd),
      formatDecimal(result.maxInventoryOffsetUsd),
      formatDecimal(result.maxInventoryOffsetPct),
      formatDecimal(result.unhedgedExposureUsd),
      formatDecimal(result.unhedgedExposurePct),
      formatDecimal(result.cashRequirementUsd),
      formatDecimal(result.baseRequirementUsd),
      formatDecimal(result.minReservePct),
      result.reserveBreaches,
      formatDecimal(result.initialBuyVenueUsdt),
      formatDecimal(result.initialSellVenueBaseUsd),
      formatDecimal(result.finalCashUsd),
      formatDecimal(result.finalBaseMarkUsd),
    ];
  });
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes('--help')) {
    console.log(
      'Usage: tsx scripts/analyze-candidate-pool-exit-quality.ts --db <path> [--db <path>] --out <dir> [--train-fraction 0.7] [--reserve-fractions 0.2,0.3,0.4] [--horizons-ms 30000,60000,300000] [--participation-rates 0.1,0.25,0.5] [--min-net-bps 5] [--target-notional-usd 20] [--capital-per-identity-usd 100] [--initial-inventory-pct 0.5] [--episode-gap-ms 60000]',
    );
    return;
  }
  const options = parseCliArgs(args);
  const loaded = loadExitQualityInput(options.dbPaths);
  if (loaded.observations.length === 0) throw new Error('no candidate-pool observations found');
  const split = splitObservations(loaded.observations, options.trainFraction);
  const config: ExitQualityConfig = {
    minNetBps: options.minNetBps,
    targetNotionalUsd: options.targetNotionalUsd,
    episodeGapMs: options.episodeGapMs,
    horizonsMs: options.horizonsMs,
    reserveFractions: options.reserveFractions,
    participationRates: options.participationRates,
    capitalPerIdentityUsd: options.capitalPerIdentityUsd,
    initialInventoryPct: options.initialInventoryPct,
  };
  const candidateKeys = [
    ...new Set(loaded.observations.map((observation) => observation.candidateKey)),
  ].sort();
  const pairStats = summarizePairStats(loaded.observations, config);
  const testPairStats = summarizePairStats(split.test, config);
  const testPairByCandidate = new Map(testPairStats.map((pair) => [pair.candidateKey, pair]));
  const directionStats = summarizeDirectionStats(loaded.observations, config);
  const allPolicySummaries: PolicySplitSummary[] = [];
  for (const reserveFraction of options.reserveFractions) {
    for (const participationRate of options.participationRates) {
      const trainResults: ReservePolicyResult[] = [];
      const testResults: ReservePolicyResult[] = [];
      for (const candidateKey of candidateKeys) {
        trainResults.push(
          runReservePolicy({
            observations: split.train,
            candidateKey,
            reserveFraction,
            participationRate,
            config,
          }),
        );
        testResults.push(
          runReservePolicy({
            observations: split.test,
            candidateKey,
            reserveFraction,
            participationRate,
            config,
          }),
        );
      }
      allPolicySummaries.push(
        summarizePolicyResults(
          enforceReservePolicyReconciliation(trainResults),
          'train',
          reserveFraction,
          participationRate,
        ),
        summarizePolicyResults(
          enforceReservePolicyReconciliation(testResults),
          'test',
          reserveFraction,
          participationRate,
        ),
      );
    }
  }
  const selectedPolicy = selectPolicyFromTrain(allPolicySummaries);
  const selectedTrainSummary = allPolicySummaries.find(
    (summary) =>
      summary.split === 'train' &&
      summary.reserveFraction === selectedPolicy.reserveFraction &&
      summary.participationRate === selectedPolicy.participationRate,
  )!;
  const selectedTestSummary = allPolicySummaries.find(
    (summary) =>
      summary.split === 'test' &&
      summary.reserveFraction === selectedPolicy.reserveFraction &&
      summary.participationRate === selectedPolicy.participationRate,
  )!;
  const candidates: CandidateAnalysis[] = [];
  const trainEpisodeRows: Array<{ split: string; episode: ExitEpisode }> = [];
  const testEpisodeRows: Array<{ split: string; episode: ExitEpisode }> = [];
  for (const candidateKey of candidateKeys) {
    const pair = testPairByCandidate.get(candidateKey)!;
    const trainEpisodes = buildEpisodes({
      observations: split.train,
      candidateKey,
      direction: 'forward',
      config,
      splitEnd: split.cutoff,
    });
    const testEpisodes = buildEpisodes({
      observations: split.test,
      candidateKey,
      direction: 'forward',
      config,
      splitEnd: Math.max(...split.test.map((observation) => observation.observedAt)),
    });
    const trainReversals = summarizeReversals(trainEpisodes, options.horizonsMs);
    const testReversals = summarizeReversals(testEpisodes, options.horizonsMs);
    const trainPolicy = enforceReservePolicyReconciliation([
      runReservePolicy({
        observations: split.train,
        candidateKey,
        reserveFraction: selectedPolicy.reserveFraction,
        participationRate: selectedPolicy.participationRate,
        config,
      }),
    ])[0]!;
    const testPolicy = enforceReservePolicyReconciliation([
      runReservePolicy({
        observations: split.test,
        candidateKey,
        reserveFraction: selectedPolicy.reserveFraction,
        participationRate: selectedPolicy.participationRate,
        config,
      }),
    ])[0]!;
    candidates.push({
      pair,
      trainEpisodes,
      testEpisodes,
      trainReversals,
      testReversals,
      trainPolicy,
      testPolicy,
    });
    for (const episode of trainEpisodes) trainEpisodeRows.push({ split: 'train', episode });
    for (const episode of testEpisodes) testEpisodeRows.push({ split: 'test', episode });
  }
  const ranking = buildCandidateRanking(candidates);
  const unknownStats = countUnknownStats(loaded.observations);
  const nextRound = {
    policy: selectedPolicy,
    add: ranking.filter((row) => row.action === 'ADD').map((row) => row.candidateKey),
    watch: ranking.filter((row) => row.action === 'WATCH').map((row) => row.candidateKey),
    remove: ranking.filter((row) => row.action === 'REMOVE').map((row) => row.candidateKey),
    note: ranking.some((row) => row.action === 'ADD')
      ? 'Only candidates with positive train net PnL, positive train delta vs hold, profitable two-way samples, or true reversals are ADD candidates.'
      : 'No candidate passed the train-only ADD gate; next round must not add any of these candidates.',
  };
  const evidence = {
    generatedAt: new Date().toISOString(),
    databases: loaded.databases,
    rawRows: loaded.rawRows,
    rows: loaded.observations.length,
    duplicateRows: loaded.duplicateRows,
    duplicateGroups: loaded.duplicateGroups,
    identityCount: new Set(loaded.observations.map((observation) => observation.identityKey)).size,
    candidateCount: candidateKeys.length,
    firstObservedAt: Math.min(...loaded.observations.map((observation) => observation.observedAt)),
    lastObservedAt: Math.max(...loaded.observations.map((observation) => observation.observedAt)),
    split: { cutoff: split.cutoff, trainRows: split.train.length, testRows: split.test.length },
    unknown: unknownStats,
  };
  const payload = {
    schemaVersion: 1,
    generatedAt: evidence.generatedAt,
    config: {
      dbPaths: options.dbPaths,
      outDir: resolve(options.outDir),
      trainFraction: options.trainFraction,
      reserveFractions: options.reserveFractions,
      participationRates: options.participationRates,
      horizonsMs: options.horizonsMs,
      minNetBps: options.minNetBps.toFixed(),
      targetNotionalUsd: options.targetNotionalUsd.toFixed(),
      capitalPerIdentityUsd: options.capitalPerIdentityUsd.toFixed(),
      initialInventoryPct: options.initialInventoryPct.toFixed(),
      episodeGapMs: options.episodeGapMs,
    },
    evidence,
    directionStats,
    pairStats,
    episodes: {
      train: trainEpisodeRows.map((row) => ({ split: row.split, ...row.episode })),
      test: testEpisodeRows.map((row) => ({ split: row.split, ...row.episode })),
    },
    reversalSummary: {
      train: summarizeReversals(
        trainEpisodeRows.map((row) => row.episode),
        options.horizonsMs,
      ),
      test: summarizeReversals(
        testEpisodeRows.map((row) => row.episode),
        options.horizonsMs,
      ),
    },
    policy: {
      grid: allPolicySummaries,
      selected: {
        reserveFraction: selectedPolicy.reserveFraction,
        participationRate: selectedPolicy.participationRate,
        train: selectedTrainSummary,
        test: selectedTestSummary,
      },
      candidates: candidates.map((candidate) => ({
        candidateKey: candidate.pair.candidateKey,
        identityKey: candidate.pair.identityKey,
        base: candidate.pair.base,
        train: candidate.trainPolicy,
        test: candidate.testPolicy,
      })),
    },
    ranking,
    nextRound,
    limitations: [
      'public_top10_l2_only_no_private_fills',
      'single_observation_per_20s_cycle',
      'no_transfer_or_withdrawal_assumption',
      'no_amount_step_or_min_notional_validation_in_this_analysis',
      'initial_inventory_is_paper_acquired_at_first_visible_ask',
      'final_inventory_marked_at_executable_bid_with_unpriced_base_as_unknown',
      'forward_reversal_requires_a_future_snapshot_within_the_same_split',
    ],
  };
  mkdirSync(options.outDir, { recursive: true });
  writeFileSync(
    join(options.outDir, 'exit-quality-analysis.json'),
    `${JSON.stringify(payload, jsonReplacer, 2)}\n`,
    'utf8',
  );
  const directionHeader = [
    'direction_key',
    'identity_key',
    'base',
    'buy_venue',
    'sell_venue',
    'stored_direction',
    'transfer_verdict',
    'samples',
    'valid_samples',
    'stale_samples',
    'missing_book_samples',
    'empty_side_samples',
    'executable_samples',
    'full_capacity_samples',
    'observable_episodes',
    'full_capacity_episodes',
    'median_net_bps',
    'median_exit_depth_base',
    'median_exit_depth_usd',
    'median_participation',
    'median_buy_leg_usdt_need',
    'median_sell_leg_base_need',
    'median_sellable_price',
    'median_buyback_price',
    'median_reverse_sell_price',
    'median_all_bid_depth_usd',
    'median_buyback_cash_need_usd',
    'median_bid_depth_to_buyback_ratio',
    'missing_identity_samples',
    'missing_transfer_samples',
  ];
  writeFileSync(
    join(options.outDir, 'direction-stats.csv'),
    csvRows(
      directionHeader,
      directionStats.map((stats) => [
        stats.directionKey,
        stats.identityKey,
        stats.base,
        stats.buyVenueId,
        stats.sellVenueId,
        stats.storedDirection,
        stats.transferVerdict,
        stats.samples,
        stats.validSamples,
        stats.staleSamples,
        stats.missingBookSamples,
        stats.emptySideSamples,
        stats.executableSamples,
        stats.fullCapacitySamples,
        stats.observableEpisodes,
        stats.fullCapacityEpisodes,
        formatDecimal(stats.medianNetBps),
        formatDecimal(stats.medianExitDepthBase),
        formatDecimal(stats.medianExitDepthUsd),
        formatDecimal(stats.medianParticipation),
        formatDecimal(stats.medianBuyLegUsdtNeed),
        formatDecimal(stats.medianSellLegBaseNeed),
        formatDecimal(stats.medianSellablePrice),
        formatDecimal(stats.medianBuybackPrice),
        formatDecimal(stats.medianReverseSellPrice),
        formatDecimal(stats.medianAllBidDepthUsd),
        formatDecimal(stats.medianBuybackCashNeedUsd),
        formatDecimal(stats.medianBidDepthToBuybackRatio),
        stats.missingIdentitySamples,
        stats.missingTransferSamples,
      ]),
    ),
    'utf8',
  );
  const pairHeader = [
    'candidate_key',
    'identity_key',
    'base',
    'buy_venue',
    'sell_venue',
    'transfer_verdict',
    'samples',
    'unknown_samples',
    'forward_executable_samples',
    'reverse_executable_samples',
    'two_way_depth_samples',
    'two_way_profitable_samples',
    'forward_only_samples',
    'reverse_only_samples',
    'neither_samples',
    'median_forward_net_bps',
    'median_reverse_net_bps',
    'median_forward_participation',
    'median_reverse_participation',
    'median_sell_exit_depth_usd',
    'median_buy_exit_depth_usd',
    'median_all_bid_depth_usd',
    'median_buyback_cash_need_usd',
    'median_bid_depth_to_buyback_ratio',
    'median_two_way_depth_capacity_usd',
    'median_two_way_profitable_capacity_usd',
    'missing_identity_samples',
    'missing_transfer_samples',
  ];
  writeFileSync(
    join(options.outDir, 'pair-stats.csv'),
    csvRows(
      pairHeader,
      pairStats.map((stats) => [
        stats.candidateKey,
        stats.identityKey,
        stats.base,
        stats.buyVenueId,
        stats.sellVenueId,
        stats.transferVerdict,
        stats.samples,
        stats.unknownSamples,
        stats.forwardExecutableSamples,
        stats.reverseExecutableSamples,
        stats.twoWayDepthSamples,
        stats.twoWayProfitableSamples,
        stats.forwardOnlySamples,
        stats.reverseOnlySamples,
        stats.neitherSamples,
        formatDecimal(stats.medianForwardNetBps),
        formatDecimal(stats.medianReverseNetBps),
        formatDecimal(stats.medianForwardParticipation),
        formatDecimal(stats.medianReverseParticipation),
        formatDecimal(stats.medianSellExitDepthUsd),
        formatDecimal(stats.medianBuyExitDepthUsd),
        formatDecimal(stats.medianAllBidDepthUsd),
        formatDecimal(stats.medianBuybackCashNeedUsd),
        formatDecimal(stats.medianBidDepthToBuybackRatio),
        formatDecimal(stats.medianTwoWayDepthCapacityUsd),
        formatDecimal(stats.medianTwoWayProfitableCapacityUsd),
        stats.missingIdentitySamples,
        stats.missingTransferSamples,
      ]),
    ),
    'utf8',
  );
  const episodeHeader = [
    'split',
    'candidate_key',
    'identity_key',
    'base',
    'direction',
    'episode_id',
    'start_at',
    'end_at',
    'signal_observations',
    'peak_net_bps',
    'median_net_bps',
    'entry_observed_at',
    'entry_gap_bps',
    'entry_buy_ask',
    'entry_sell_bid',
    'entry_buyback_ask',
    'entry_reverse_bid',
    'exit_depth_base',
    'exit_depth_usd',
    'all_bid_depth_usd',
    'buyback_cash_need_usd',
    'buyback_depth_coverage',
    'bid_depth_to_buyback_ratio',
    'buy_leg_usdt_need_usd',
    'sell_leg_base_need',
  ];
  for (const horizon of options.horizonsMs)
    episodeHeader.push(
      `horizon_${horizon}_status`,
      `horizon_${horizon}_reason`,
      `horizon_${horizon}_observed_at`,
      `horizon_${horizon}_net_bps`,
      `horizon_${horizon}_reversion_bps`,
      `horizon_${horizon}_reversion_fraction`,
      `horizon_${horizon}_reverse_round_trip_bps`,
      `horizon_${horizon}_mid_gap_bps`,
      `horizon_${horizon}_true_reversal`,
    );
  const episodeRows: Array<readonly unknown[]> = [];
  for (const row of [...trainEpisodeRows, ...testEpisodeRows]) {
    const episode = row.episode;
    const cells: unknown[] = [
      row.split,
      episode.candidateKey,
      episode.identityKey,
      episode.base,
      `${episode.buyVenueId}->${episode.sellVenueId}`,
      episode.episodeId,
      episode.startAt,
      episode.endAt,
      episode.signalObservations,
      formatDecimal(episode.peakNetBps),
      formatDecimal(episode.medianNetBps),
      episode.entryObservedAt,
      formatDecimal(episode.entryGapBps),
      formatDecimal(episode.entryBuyAsk),
      formatDecimal(episode.entrySellBid),
      formatDecimal(episode.entryBuybackAsk),
      formatDecimal(episode.entryReverseBid),
      formatDecimal(episode.exitDepthBase),
      formatDecimal(episode.exitDepthUsd),
      formatDecimal(episode.allBidDepthUsd),
      formatDecimal(episode.buybackCashNeedUsd),
      formatDecimal(episode.buybackDepthCoverage),
      formatDecimal(episode.bidDepthToBuybackRatio),
      formatDecimal(episode.buyLegUsdtNeedUsd),
      formatDecimal(episode.sellLegBaseNeed),
    ];
    for (const horizon of options.horizonsMs) {
      const reversal = episode.reversals[String(horizon)]!;
      cells.push(
        reversal.status,
        reversal.reason,
        reversal.observedAt,
        formatDecimal(reversal.netBps),
        formatDecimal(reversal.reversionBps),
        formatDecimal(reversal.reversionFraction),
        formatDecimal(reversal.reverseRoundTripBps),
        formatDecimal(reversal.midGapBps),
        reversal.trueReversal,
      );
    }
    episodeRows.push(cells);
  }
  writeFileSync(join(options.outDir, 'episodes.csv'), csvRows(episodeHeader, episodeRows), 'utf8');
  const policyGridHeader = [
    'split',
    'reserve_fraction',
    'participation_rate',
    'candidates',
    'unknown_candidates',
    'net_pnl_usd',
    'hold_pnl_usd',
    'delta_vs_hold_usd',
    'signal_spread_pnl_usd',
    'ledger_realized_pnl_usd',
    'forward_trades',
    'reverse_trades',
    'filled_volume_usd',
    'max_inventory_offset_usd',
    'unhedged_exposure_usd',
  ];
  writeFileSync(
    join(options.outDir, 'policy-grid.csv'),
    csvRows(
      policyGridHeader,
      allPolicySummaries.map((summary) => [
        summary.split,
        summary.reserveFraction,
        summary.participationRate,
        summary.candidateCount,
        summary.unknownCandidates,
        formatDecimal(summary.netPnlUsd),
        formatDecimal(summary.holdPnlUsd),
        formatDecimal(summary.deltaVsHoldUsd),
        formatDecimal(summary.signalSpreadPnlUsd),
        formatDecimal(summary.ledgerRealizedPnlUsd),
        summary.forwardTrades,
        summary.reverseTrades,
        formatDecimal(summary.filledVolumeUsd),
        formatDecimal(summary.maxInventoryOffsetUsd),
        formatDecimal(summary.unhedgedExposureUsd),
      ]),
    ),
    'utf8',
  );
  const policyCandidateHeader = [
    'split',
    'candidate_key',
    'identity_key',
    'base',
    'direction',
    'reserve_fraction',
    'participation_rate',
    'status',
    'net_pnl_usd',
    'hold_pnl_usd',
    'delta_vs_hold_usd',
    'signal_spread_pnl_usd',
    'ledger_realized_pnl_usd',
    'unrealized_pnl_usd',
    'forward_trades',
    'reverse_trades',
    'filled_volume_usd',
    'max_inventory_offset_usd',
    'max_inventory_offset_pct',
    'unhedged_exposure_usd',
    'unhedged_exposure_pct',
    'cash_requirement_usd',
    'base_requirement_usd',
    'min_reserve_pct',
    'reserve_breaches',
    'initial_buy_venue_usdt',
    'initial_sell_venue_base_usd',
    'final_cash_usd',
    'final_base_mark_usd',
  ];
  const policyCandidateRows = [
    ...buildPolicyCandidateCsvRows(
      'train',
      candidates,
      selectedPolicy.reserveFraction,
      selectedPolicy.participationRate,
    ),
    ...buildPolicyCandidateCsvRows(
      'test',
      candidates,
      selectedPolicy.reserveFraction,
      selectedPolicy.participationRate,
    ),
  ];
  writeFileSync(
    join(options.outDir, 'candidate-policy.csv'),
    csvRows(policyCandidateHeader, policyCandidateRows),
    'utf8',
  );
  const rankingHeader = [
    'rank',
    'candidate_key',
    'identity_key',
    'base',
    'buy_venue',
    'sell_venue',
    'transfer_verdict',
    'train_forward_episodes',
    'test_forward_episodes',
    'test_two_way_depth_samples',
    'test_two_way_profitable_samples',
    'test_forward_trades',
    'test_reverse_trades',
    'test_observed_reversal_episodes',
    'test_true_reversal_episodes',
    'train_net_pnl_usd',
    'test_net_pnl_usd',
    'test_hold_pnl_usd',
    'test_delta_vs_hold_usd',
    'test_max_inventory_offset_usd',
    'test_unhedged_exposure_usd',
    'verdict',
    'action',
    'rationale',
  ];
  writeFileSync(
    join(options.outDir, 'ranking.csv'),
    csvRows(
      rankingHeader,
      ranking.map((row) => [
        row.rank,
        row.candidateKey,
        row.identityKey,
        row.base,
        row.buyVenueId,
        row.sellVenueId,
        row.transferVerdict,
        row.trainForwardEpisodes,
        row.testForwardEpisodes,
        row.testTwoWayDepthSamples,
        row.testTwoWayProfitableSamples,
        row.testForwardTrades,
        row.testReverseTrades,
        row.testObservedReversalEpisodes,
        row.testTrueReversalEpisodes,
        formatDecimal(row.trainNetPnlUsd),
        formatDecimal(row.testNetPnlUsd),
        formatDecimal(row.testHoldPnlUsd),
        formatDecimal(row.testDeltaVsHoldUsd),
        formatDecimal(row.testMaxInventoryOffsetUsd),
        formatDecimal(row.testUnhedgedExposureUsd),
        row.verdict,
        row.action,
        row.rationale,
      ]),
    ),
    'utf8',
  );
  console.log(
    JSON.stringify(
      {
        outDir: options.outDir,
        rows: loaded.observations.length,
        identities: evidence.identityCount,
        candidates: candidateKeys.length,
        split: evidence.split,
        selectedPolicy,
        train: {
          netPnlUsd: selectedTrainSummary.netPnlUsd.toFixed(),
          holdPnlUsd: selectedTrainSummary.holdPnlUsd.toFixed(),
          deltaVsHoldUsd: selectedTrainSummary.deltaVsHoldUsd.toFixed(),
          signalSpreadPnlUsd: selectedTrainSummary.signalSpreadPnlUsd.toFixed(),
          ledgerRealizedPnlUsd: selectedTrainSummary.ledgerRealizedPnlUsd.toFixed(),
          forwardTrades: selectedTrainSummary.forwardTrades,
          reverseTrades: selectedTrainSummary.reverseTrades,
          unknownCandidates: selectedTrainSummary.unknownCandidates,
        },
        test: {
          netPnlUsd: selectedTestSummary.netPnlUsd.toFixed(),
          holdPnlUsd: selectedTestSummary.holdPnlUsd.toFixed(),
          deltaVsHoldUsd: selectedTestSummary.deltaVsHoldUsd.toFixed(),
          signalSpreadPnlUsd: selectedTestSummary.signalSpreadPnlUsd.toFixed(),
          ledgerRealizedPnlUsd: selectedTestSummary.ledgerRealizedPnlUsd.toFixed(),
          forwardTrades: selectedTestSummary.forwardTrades,
          reverseTrades: selectedTestSummary.reverseTrades,
          unknownCandidates: selectedTestSummary.unknownCandidates,
        },
        nextRound,
        verdictCounts: Object.fromEntries(
          ['TWO_WAY', 'PERMANENT_DISLOCATION', 'UNKNOWN', 'NO_SIGNAL'].map((verdict) => [
            verdict,
            ranking.filter((row) => row.verdict === verdict).length,
          ]),
        ),
      },
      null,
      2,
    ),
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
