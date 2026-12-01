import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Decimal } from '@arb/core';
import { createCexAdapter, createPublicRuntime } from '@arb/venues-cex';
import {
  buildHoldBaseline,
  compareStrategyToHold,
  computeDirectionReadiness,
  decimalJson,
  dedupeCandidateEvents,
  determineCandidatePoolVerdict,
  loadCandidatePoolDatabase,
  measureBidExitCapacity,
  prepareInitialAccount,
  runCandidatePoolBacktest,
  type CandidateMarket,
  type CandidatePoolBacktestConfig,
  type CandidateEvent,
  type CandidatePoolBacktestResult,
  type ComparisonResult,
  type HoldBaselineResult,
  type InitialAccountResult,
} from './lib/candidate-pool-backtest.js';
import { walkBuyAsks, walkSellBids } from './lib/tick-backtest.js';

const D = (value: string): Decimal => new Decimal(value);

function option(args: readonly string[], name: string, fallback?: string): string | undefined {
  const index = args.indexOf(name);
  if (index < 0) return fallback;
  const value = args[index + 1];
  if (value === undefined || value.startsWith('--')) throw new Error(`${name} requires a value`);
  return value;
}
function multiOption(args: readonly string[], name: string): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] !== name) continue;
    const value = args[index + 1];
    if (!value || value.startsWith('--')) throw new Error(`${name} requires a value`);
    values.push(value);
  }
  return values;
}
function integerOption(args: readonly string[], name: string, fallback: number): number {
  const raw = option(args, name, String(fallback))!;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0)
    throw new Error(`${name} must be a non-negative integer`);
  return value;
}
function decimalOption(args: readonly string[], name: string, fallback: string): Decimal {
  const value = new Decimal(option(args, name, fallback)!);
  if (!value.isFinite()) throw new Error(`${name} must be finite`);
  return value;
}
function csvCell(value: string | number | null): string {
  const text = value === null ? '' : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}
function writeRecordsCsv(path: string, rows: readonly Record<string, unknown>[]): void {
  const headers = rows.length > 0 ? Object.keys(rows[0]!) : [];
  const lines = [headers.join(',')];
  for (const row of rows) {
    lines.push(
      headers
        .map((header) => {
          const value = row[header];
          return csvCell(
            typeof value === 'string' || typeof value === 'number'
              ? value
              : value === null || value === undefined
                ? null
                : String(value),
          );
        })
        .join(','),
    );
  }
  writeFileSync(path, `${lines.join('\n')}\n`, 'utf8');
}
function redactProxy(value: string): string {
  try {
    const url = new URL(value);
    if (url.password) url.password = '***';
    return url.toString();
  } catch {
    return value;
  }
}
function directionKey(identityKey: string, buyVenueId: string, sellVenueId: string): string {
  return `${identityKey}|${buyVenueId}->${sellVenueId}`;
}
function jsonReplacer(_key: string, value: unknown): unknown {
  return value instanceof Decimal ? value.toFixed() : value;
}

async function loadPublicMarkets(input: {
  venueIds: readonly string[];
  proxyUrl: string;
}): Promise<{ markets: CandidateMarket[]; capturedAt: string; errors: string[] }> {
  if (!input.proxyUrl.startsWith('socks5://'))
    throw new Error('public metadata reads require a socks5:// proxy');
  const markets: CandidateMarket[] = [];
  const errors: string[] = [];
  for (const venueId of input.venueIds) {
    const adapter = createCexAdapter(venueId, createPublicRuntime(4), {
      readOnly: true,
      proxyUrl: input.proxyUrl,
    });
    try {
      for (const market of await adapter.loadMarkets()) {
        if (!market.active) continue;
        const priceStep = market.priceStep;
        const amountStep = market.amountStep;
        const minAmount = market.minAmount;
        const minNotional = market.minNotional;
        if (!priceStep || !amountStep || minAmount === undefined || minNotional === undefined)
          continue;
        markets.push({
          venueId,
          unifiedSymbol: market.unifiedSymbol,
          exchangeSymbol: market.exchangeSymbol,
          active: market.active,
          priceStep,
          amountStep,
          minAmount,
          minNotional,
          ...(market.feeTakerBps ? { feeTakerBps: market.feeTakerBps } : {}),
        });
      }
    } catch (error) {
      errors.push(`${venueId}:${error instanceof Error ? error.message : String(error)}`);
    } finally {
      await adapter.close?.();
    }
  }
  return { markets, capturedAt: new Date().toISOString(), errors };
}

function splitAt(
  events: ReturnType<typeof dedupeCandidateEvents>['events'],
  fraction: number,
): { cutoff: number; train: typeof events; test: typeof events } {
  if (events.length === 0) return { cutoff: 0, train: [], test: [] };
  const start = events[0]!.observedAt;
  const end = events[events.length - 1]!.observedAt;
  const cutoff = start + Math.floor((end - start) * fraction);
  return {
    cutoff,
    train: events.filter((event) => event.observedAt <= cutoff),
    test: events.filter((event) => event.observedAt > cutoff),
  };
}

function metrics(
  result: CandidatePoolBacktestResult,
  hold: HoldBaselineResult,
  comparison: ComparisonResult,
): Record<string, unknown> {
  const last = comparison.points[comparison.points.length - 1];
  return {
    events: result.eventsEvaluated,
    directionSamples: result.directionSamples,
    independentEpisodes: result.independentEpisodes.episodeCount,
    batches: result.batches.length,
    filledBatches: result.batches.filter((batch) => batch.status === 'filled').length,
    oneLegRisks: result.oneLegRiskCount,
    netPnlUsd: decimalJson(result.netPnlUsd),
    holdPnlUsd: decimalJson(hold.netPnlUsd),
    deltaVsHoldUsd: decimalJson(last?.deltaUsd ?? null),
    maxDrawdownUsd: decimalJson(result.maxDrawdownUsd),
    realizedPnlUsd: decimalJson(result.realizedPnlUsd),
    unrealizedPnlUsd: decimalJson(result.unrealizedPnlUsd),
    finalEquityUsd: decimalJson(result.finalEquityUsd),
    rejectionReasons: result.rejectionReasons,
  };
}
function median(values: readonly Decimal[]): Decimal | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((left, right) => left.comparedTo(right));
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[middle]!
    : sorted[middle - 1]!.plus(sorted[middle]!).div(2);
}

function buildAttributionRows(input: {
  split: 'train' | 'test';
  result: CandidatePoolBacktestResult;
  hold: HoldBaselineResult;
  initial: InitialAccountResult;
  events: readonly CandidateEvent[];
}): Array<Record<string, unknown>> {
  const metadata = new Map<string, CandidateEvent>();
  for (const event of input.events) {
    if (!metadata.has(event.identityKey)) metadata.set(event.identityKey, event);
  }
  const holdFinal = input.hold.points[input.hold.points.length - 1];
  const rows: Array<Record<string, unknown>> = [];
  for (const [identityKey, event] of [...metadata.entries()].sort(([left], [right]) =>
    left.localeCompare(right),
  )) {
    const initialCostUsd = event.venues.reduce(
      (sum, venueId) =>
        sum.plus(input.initial.state.venues[venueId]?.positions[event.base]?.costBasisUsd ?? 0),
      D('0'),
    );
    const finalInventoryMarkUsd = event.venues.reduce(
      (sum, venueId) =>
        sum.plus(input.result.finalMark.venues[venueId]?.positions[event.base]?.markUsd ?? 0),
      D('0'),
    );
    const finalCostBasisUsd = event.venues.reduce(
      (sum, venueId) =>
        sum.plus(input.result.finalMark.venues[venueId]?.positions[event.base]?.costBasisUsd ?? 0),
      D('0'),
    );
    const unpricedBase = event.venues.reduce(
      (sum, venueId) =>
        sum.plus(input.result.finalMark.venues[venueId]?.positions[event.base]?.unpricedBase ?? 0),
      D('0'),
    );
    const depthShortfallBase = event.venues.reduce(
      (sum, venueId) =>
        sum.plus(input.result.finalMark.venues[venueId]?.positions[event.base]?.shortfallBase ?? 0),
      D('0'),
    );
    const holdMarkUsd = event.venues.reduce(
      (sum, venueId) => sum.plus(holdFinal?.venues[venueId]?.positions[event.base]?.markUsd ?? 0),
      D('0'),
    );
    const batches = input.result.batches.filter(
      (batch) => batch.identityKey === identityKey && batch.base === event.base,
    );
    const realizedBatchPnlUsd = batches.reduce(
      (sum, batch) => sum.plus(batch.realizedPnlUsd),
      D('0'),
    );
    const buySpendUsd = batches.reduce((sum, batch) => sum.plus(batch.quoteSpent), D('0'));
    const sellProceedsUsd = batches.reduce((sum, batch) => sum.plus(batch.sellNetQuote), D('0'));
    const finalCashUsd = sellProceedsUsd.minus(buySpendUsd);
    const finalEquityContributionUsd = finalCashUsd.plus(finalInventoryMarkUsd);
    const episodes = input.result.independentEpisodes.episodes.filter(
      (episode) => episode.identityKey === identityKey,
    ).length;
    rows.push({
      split: input.split,
      identityKey,
      candidateKey: event.candidateKey,
      base: event.base,
      venues: event.venues.join('|'),
      transferVerdict: event.records[0]?.transfer?.verdict ?? null,
      mode: event.records[0]?.mode ?? null,
      initialCostUsd: initialCostUsd.toFixed(),
      finalCashUsd: finalCashUsd.toFixed(),
      finalInventoryMarkUsd: finalInventoryMarkUsd.toFixed(),
      executableExitValueUsd: finalInventoryMarkUsd.toFixed(),
      finalCostBasisUsd: finalCostBasisUsd.toFixed(),
      unpricedBase: unpricedBase.toFixed(),
      unpricedValueUsd: '0',
      depthShortfallBase: depthShortfallBase.toFixed(),
      depthShortfallValueUsd: '0',
      batchCount: batches.length,
      realizedBatchPnlUsd: realizedBatchPnlUsd.toFixed(),
      holdFinalInventoryMarkUsd: holdMarkUsd.toFixed(),
      finalEquityContributionUsd: finalEquityContributionUsd.toFixed(),
      finalEquityDeltaVsHoldUsd: finalEquityContributionUsd.minus(holdMarkUsd).toFixed(),
      independentEpisodes: episodes,
    });
  }
  return rows;
}

function executableNetBps(event: CandidateEvent, plannedNotionalUsd: Decimal): Decimal | null {
  const buyBook = event.books[event.buyVenueId];
  const sellBook = event.books[event.sellVenueId];
  if (!buyBook || !sellBook || buyBook.asks.length === 0 || sellBook.bids.length === 0) return null;
  const buy = walkBuyAsks(buyBook.asks, plannedNotionalUsd);
  if (!buy.filled) return null;
  const record = event.records[0]!;
  const buyFeeRate = record.buyFeeBps.div(10_000);
  const sellFeeRate = record.sellFeeBps.div(10_000);
  const netBase = buy.baseAmount.mul(D('1').minus(buyFeeRate));
  const sell = walkSellBids(sellBook.bids, netBase);
  if (!sell.filled) return null;
  const netProceeds = sell.quoteReceived.mul(D('1').minus(sellFeeRate));
  return netProceeds.minus(buy.quoteSpent).div(buy.quoteSpent).mul(10_000);
}

function buildQualityRows(input: {
  events: readonly CandidateEvent[];
  initial: InitialAccountResult;
}): Array<Record<string, unknown>> {
  const plannedNotionalUsd = input.initial.seedBudgetPerIdentityUsd.div(2);
  const grouped = new Map<string, CandidateEvent[]>();
  for (const event of input.events) {
    const key = `${event.identityKey}|${event.base}`;
    const list = grouped.get(key) ?? [];
    list.push(event);
    grouped.set(key, list);
  }
  const rows: Array<Record<string, unknown>> = [];
  for (const [, unsorted] of [...grouped.entries()].sort(([left], [right]) =>
    left.localeCompare(right),
  )) {
    const events = [...unsorted].sort((left, right) => left.observedAt - right.observedAt);
    const first = events[0]!;
    const forwardSpreads: Decimal[] = [];
    const reverseSpreads: Decimal[] = [];
    const executableSpreads: Decimal[] = [];
    const buyExitNotionals: Decimal[] = [];
    const sellExitNotionals: Decimal[] = [];
    const minTwoWayCapacities: Decimal[] = [];
    let forwardPositiveObservations = 0;
    let reversePositiveObservations = 0;
    let executablePositive = 0;
    let forwardEpisodeCount = 0;
    let reverseEpisodeCount = 0;
    let spreadReversionCount = 0;
    let forwardActive = false;
    let reverseActive = false;
    let lastActiveRegime: 'forward' | 'reverse' | null = null;
    for (const event of events) {
      const buyBook = event.books[event.buyVenueId];
      const sellBook = event.books[event.sellVenueId];
      if (!buyBook || !sellBook || buyBook.asks.length === 0 || sellBook.bids.length === 0)
        continue;
      const buyAsk = buyBook.asks[0]!.price;
      const buyBid = buyBook.bids[0]?.price;
      const sellAsk = sellBook.asks[0]?.price;
      const sellBid = sellBook.bids[0]!.price;
      const forward = sellBid.minus(buyAsk).div(buyAsk).mul(10_000);
      forwardSpreads.push(forward);
      const reverse = buyBid && sellAsk ? buyBid.minus(sellAsk).div(sellAsk).mul(10_000) : null;
      if (reverse !== null) reverseSpreads.push(reverse);
      const executable = executableNetBps(event, plannedNotionalUsd);
      if (executable !== null) executableSpreads.push(executable);
      const buyExit = measureBidExitCapacity(buyBook, plannedNotionalUsd);
      const sellExit = measureBidExitCapacity(sellBook, plannedNotionalUsd);
      buyExitNotionals.push(buyExit.notionalUsd);
      sellExitNotionals.push(sellExit.notionalUsd);
      minTwoWayCapacities.push(Decimal.min(buyExit.coverageRatio, sellExit.coverageRatio));

      const forwardPositive = forward.gt(0);
      const reversePositive = reverse !== null && reverse.gt(0);
      if (forwardPositive) forwardPositiveObservations += 1;
      if (reversePositive) reversePositiveObservations += 1;
      if (executable !== null && executable.gt(0)) executablePositive += 1;
      if (forwardPositive && !forwardActive) forwardEpisodeCount += 1;
      if (reversePositive && !reverseActive) reverseEpisodeCount += 1;
      forwardActive = forwardPositive;
      reverseActive = reversePositive;
      const activeRegime = forwardPositive ? 'forward' : reversePositive ? 'reverse' : null;
      if (activeRegime !== null && lastActiveRegime !== null && activeRegime !== lastActiveRegime) {
        spreadReversionCount += 1;
      }
      if (activeRegime !== null) lastActiveRegime = activeRegime;
    }
    const observationCount = events.length;
    const medianForward = median(forwardSpreads);
    const medianReverse = median(reverseSpreads);
    const medianExecutable = median(executableSpreads);
    rows.push({
      identityKey: first.identityKey,
      candidateKey: first.candidateKey,
      base: first.base,
      buyVenueId: first.buyVenueId,
      sellVenueId: first.sellVenueId,
      transferVerdict: first.records[0]?.transfer?.verdict ?? null,
      plannedNotionalUsd: plannedNotionalUsd.toFixed(),
      trainObservations: observationCount,
      medianExitableBidNotionalBuyVenueUsd: median(buyExitNotionals)?.toFixed() ?? null,
      medianExitableBidNotionalSellVenueUsd: median(sellExitNotionals)?.toFixed() ?? null,
      medianMinTwoWayExitCapacityRatio: median(minTwoWayCapacities)?.toFixed() ?? null,
      minTwoWayExitCapacityRatio:
        minTwoWayCapacities.length > 0 ? Decimal.min(...minTwoWayCapacities).toFixed() : null,
      medianForwardNominalSpreadBps: medianForward?.toFixed() ?? null,
      medianReverseNominalSpreadBps: medianReverse?.toFixed() ?? null,
      medianExecutableNetEdgeBps: medianExecutable?.toFixed() ?? null,
      medianNominalMinusExecutableBps:
        medianForward !== null && medianExecutable !== null
          ? medianForward.minus(medianExecutable).toFixed()
          : null,
      forwardPositiveObservations,
      reversePositiveObservations,
      forwardPositiveRate:
        observationCount > 0 ? forwardPositiveObservations / observationCount : 0,
      reversePositiveRate:
        observationCount > 0 ? reversePositiveObservations / observationCount : 0,
      executablePositiveObservations: executablePositive,
      executablePositiveRate: observationCount > 0 ? executablePositive / observationCount : 0,
      positiveEpisodeCount: forwardEpisodeCount,
      negativeEpisodeCount: reverseEpisodeCount,
      spreadReversionCount,
    });
  }
  return rows;
}
async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes('--help')) {
    console.log(
      'Usage: tsx scripts/backtest-candidate-pool.ts --db <sqlite> [--db <sqlite>] --live-public-metadata --proxy socks5://127.0.0.1:10808 [--out data/backtests]',
    );
    return;
  }
  const dbPaths = multiOption(args, '--db');
  if (dbPaths.length === 0) dbPaths.push('data/ticks/candidate-pool-final-20261201.sqlite');
  const outDir = resolve(option(args, '--out', 'data/backtests')!);
  const proxyUrl = option(args, '--proxy', 'socks5://127.0.0.1:10808')!;
  const liveMetadata = args.includes('--live-public-metadata');
  if (!liveMetadata)
    throw new Error(
      '--live-public-metadata is required; public metadata is read only through the socks proxy',
    );
  const trainFraction = Number(option(args, '--train-fraction', '0.7'));
  if (!(trainFraction > 0 && trainFraction < 1))
    throw new Error('--train-fraction must be between 0 and 1');
  const config: CandidatePoolBacktestConfig = {
    executionLatencyMs: integerOption(args, '--execution-latency-ms', 1_000),
    maxBookAgeMs: integerOption(args, '--max-book-age-ms', 5_000),
    maxGapMs: integerOption(args, '--max-gap-ms', 2_000),
    maxExchangeTimestampGapMs: integerOption(args, '--max-exchange-gap-ms', 5_000),
    markMaxAgeMs: integerOption(args, '--mark-max-age-ms', 60_000),
    minNetBps: decimalOption(args, '--min-net-bps', '5'),
    maxBatchFraction: decimalOption(args, '--max-batch-fraction', '0.02'),
    ...(option(args, '--max-notional-usd')
      ? { maxNotionalUsd: decimalOption(args, '--max-notional-usd', '20') }
      : {}),
    eventWindowMs: integerOption(args, '--event-window-ms', 1_000),
    episodeGapMs: integerOption(args, '--episode-gap-ms', 60_000),
    minIndependentEpisodes: integerOption(args, '--min-independent-episodes', 30),
  };
  const maxObservationsRaw = option(args, '--max-observations');
  const maxObservations =
    maxObservationsRaw === undefined ? undefined : integerOption(args, '--max-observations', 0);
  const initialCapitalUsd = decimalOption(args, '--initial-capital-usd', '1000');
  const initialInventoryPct = decimalOption(args, '--initial-inventory-pct', '0.30');
  const loaded = dbPaths.map(loadCandidatePoolDatabase);
  const allRecords = loaded
    .flatMap((item) => item.records)
    .sort((left, right) => left.observedAt - right.observedAt || left.rowId - right.rowId);
  const records = maxObservations === undefined ? allRecords : allRecords.slice(0, maxObservations);
  const deduped = dedupeCandidateEvents(records, config.eventWindowMs);
  if (deduped.events.length === 0) throw new Error('no valid candidate-pool observations loaded');
  const venueIds = [...new Set(deduped.events.flatMap((event) => event.venues))].sort();
  const metadata = await loadPublicMarkets({ venueIds, proxyUrl });
  const marketSet = new Set(
    metadata.markets.map((market) => `${market.venueId}|${market.unifiedSymbol.toUpperCase()}`),
  );
  const missingMarkets: Array<{ venueId: string; symbol: string }> = [];
  for (const event of deduped.events) {
    for (const venueId of event.venues) {
      const symbol = venueId === event.buyVenueId ? event.buySymbol : event.sellSymbol;
      if (!marketSet.has(`${venueId}|${symbol.toUpperCase()}`))
        missingMarkets.push({ venueId, symbol });
    }
  }
  const metadataComplete = metadata.errors.length === 0 && missingMarkets.length === 0;
  const initial = prepareInitialAccount({
    events: deduped.events,
    markets: metadata.markets,
    initialCapitalUsd,
    initialInventoryPct,
    maxBookAgeMs: config.maxBookAgeMs,
    maxGapMs: config.maxGapMs,
    maxExchangeTimestampGapMs: config.maxExchangeTimestampGapMs,
  });
  const split = splitAt(deduped.events, trainFraction);
  const initialAt = initial.initialAt;
  const trainStart = Math.max(initialAt, split.train[0]?.observedAt ?? initialAt);
  const testStart = split.test[0]?.observedAt ?? split.cutoff;
  const endAt = deduped.events[deduped.events.length - 1]!.observedAt;
  const run = (
    events: typeof deduped.events,
    startAt: number,
    endAtValue: number,
    allowedDirections?: readonly string[],
    failLeg?: 'buy' | 'sell',
  ): CandidatePoolBacktestResult =>
    runCandidatePoolBacktest({
      name: 'candidate-pool',
      events,
      history: deduped.events,
      initialState: initial.state,
      initialCapitalUsd,
      markets: metadata.markets,
      config: { ...config, ...(failLeg ? { failLeg } : {}) },
      startAt,
      endAt: endAtValue,
      ...(allowedDirections ? { allowedDirections } : {}),
    });
  const trainResult = run(
    split.train.filter((event) => event.observedAt >= initialAt),
    trainStart,
    split.cutoff,
  );
  const qualityRows = buildQualityRows({
    events: split.train.filter((event) => event.observedAt >= initialAt),
    initial,
  });
  const qualityByIdentity = new Map(qualityRows.map((row) => [String(row.identityKey), row]));
  const selected = [
    ...new Set(
      trainResult.batches
        .filter((batch) => {
          const quality = qualityByIdentity.get(batch.identityKey);
          return (
            batch.status === 'filled' &&
            batch.realizedPnlUsd.gt(0) &&
            quality !== undefined &&
            new Decimal(String(quality.minTwoWayExitCapacityRatio ?? '-1')).gte(1) &&
            Number(quality.positiveEpisodeCount ?? 0) >= 1 &&
            Number(quality.negativeEpisodeCount ?? 0) >= 1 &&
            Number(quality.spreadReversionCount ?? 0) >= 2
          );
        })
        .map((batch) => directionKey(batch.identityKey, batch.buyVenueId, batch.sellVenueId)),
    ),
  ];
  const testResult = run(split.test, testStart, endAt, selected);
  const trainHold = buildHoldBaseline({
    name: 'hold-train',
    initialState: initial.state,
    history: deduped.events,
    at: trainResult.equityCurve.map((point) => point.at),
    initialCapitalUsd,
    markMaxAgeMs: config.markMaxAgeMs,
  });
  const testHold = buildHoldBaseline({
    name: 'hold-test',
    initialState: initial.state,
    history: deduped.events,
    at: testResult.equityCurve.map((point) => point.at),
    initialCapitalUsd,
    markMaxAgeMs: config.markMaxAgeMs,
  });
  const trainCompare = compareStrategyToHold(trainResult.equityCurve, trainHold.points);
  const testCompare = compareStrategyToHold(testResult.equityCurve, testHold.points);
  const sellStress = run(split.test, testStart, endAt, selected, 'sell');
  const buyStress = run(split.test, testStart, endAt, selected, 'buy');
  const sellStressCompare = compareStrategyToHold(sellStress.equityCurve, testHold.points);
  const buyStressCompare = compareStrategyToHold(buyStress.equityCurve, testHold.points);
  const testLast = testCompare.points[testCompare.points.length - 1];
  const verdict = determineCandidatePoolVerdict({
    trainIndependentEpisodes: trainResult.independentEpisodes.episodeCount,
    testIndependentEpisodes: testResult.independentEpisodes.episodeCount,
    minIndependentEpisodes: config.minIndependentEpisodes,
    trainFilledBatches: trainResult.batches.filter((batch) => batch.status === 'filled').length,
    testFilledBatches: testResult.batches.filter((batch) => batch.status === 'filled').length,
    trainNetPnlUsd: trainResult.netPnlUsd,
    testNetPnlUsd: testResult.netPnlUsd,
    testDeltaVsHoldUsd: testLast?.deltaUsd ?? D('0'),
    metadataComplete,
    strictExecutionEvidence: false,
    oneLegStressPassed: sellStress.netPnlUsd.gte(0) && buyStress.netPnlUsd.gte(0),
    upperBoundEpisodeCount:
      trainResult.independentEpisodes.episodeCount + testResult.independentEpisodes.episodeCount,
  });
  const attributionTrain = buildAttributionRows({
    split: 'train',
    result: trainResult,
    hold: trainHold,
    initial,
    events: split.train.filter((event) => event.observedAt >= initialAt),
  });
  const attributionTest = buildAttributionRows({
    split: 'test',
    result: testResult,
    hold: testHold,
    initial,
    events: split.test,
  });
  const readiness = computeDirectionReadiness({
    state: initial.state,
    base: deduped.events[0]!.base,
    venues: deduped.events[0]!.venues,
    markets: metadata.markets,
  });
  mkdirSync(outDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const jsonPath = join(outDir, `candidate-pool-backtest-${stamp}.json`);
  const equityCsvPath = join(outDir, `candidate-pool-equity-${stamp}.csv`);
  const batchCsvPath = join(outDir, `candidate-pool-batches-${stamp}.csv`);
  const failureCsvPath = join(outDir, `candidate-pool-failures-${stamp}.csv`);
  const attributionCsvPath = join(outDir, `candidate-pool-attribution-${stamp}.csv`);
  const qualityCsvPath = join(outDir, `candidate-pool-quality-${stamp}.csv`);
  const payload = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    verdict: verdict.verdict,
    verdictReasons: verdict.reasons,
    strictPositiveSupported: false,
    evidenceClass: 'OBSERVED_UPPER_BOUND',
    data: {
      databases: loaded.map((item) => item.evidence),
      rows: records.length,
      databaseRowsAvailable: loaded.reduce((sum, item) => sum + item.evidence.rowsRead, 0),
      maxObservations: maxObservations ?? null,
      validRows: records.length,
      identityCount: new Set(records.map((record) => record.identityKey)).size,
      eventCount: deduped.events.length,
      duplicateRows: deduped.duplicateRows,
      duplicateGroups: deduped.duplicateGroups,
      firstObservedAt: deduped.events[0]?.observedAt ?? null,
      lastObservedAt: endAt,
    },
    config: {
      ...config,
      initialCapitalUsd,
      initialInventoryPct,
      trainFraction,
      proxyUrl: redactProxy(proxyUrl),
    },
    metadata: {
      source: 'live_public_load_markets',
      capturedAt: metadata.capturedAt,
      proxyUrl: redactProxy(proxyUrl),
      complete: metadataComplete,
      missingMarkets,
      errors: metadata.errors,
    },
    initialAccount: {
      initialAt,
      identityCount: initial.identityCount,
      seedBudgetPerIdentityUsd: initial.seedBudgetPerIdentityUsd,
      seedTrades: initial.seedTrades,
      seedFailures: initial.seedFailures,
      venueCashUsd: initial.venueCashUsd,
      directionalReadiness: readiness,
    },
    split: {
      cutoffAt: split.cutoff,
      trainEvents: split.train.length,
      testEvents: split.test.length,
      trainSelectedDirections: selected,
      frozenRule: 'train-positive-realized-directions-only',
    },
    train: metrics(trainResult, trainHold, trainCompare),
    test: metrics(testResult, testHold, testCompare),
    stress: {
      sellLegFailure: metrics(sellStress, testHold, sellStressCompare),
      buyLegFailure: metrics(buyStress, testHold, buyStressCompare),
    },
    attribution: { train: attributionTrain, test: attributionTest },
    trainQuality: qualityRows,
    equityCurve: [
      ...trainResult.equityCurve.map((point) => ({ split: 'train', ...point })),
      ...testResult.equityCurve.map((point) => ({ split: 'test', ...point })),
    ],
    batches: [
      ...trainResult.batches.map((batch) => ({ split: 'train', ...batch })),
      ...testResult.batches.map((batch) => ({ split: 'test', ...batch })),
    ],
    rejections: [
      ...trainResult.rejections.map((item) => ({ split: 'train', ...item })),
      ...testResult.rejections.map((item) => ({ split: 'test', ...item })),
    ],
    transferEvidence: [
      ...new Map(
        records.map((record) => [
          record.candidateKey,
          {
            candidateKey: record.candidateKey,
            base: record.base,
            mode: record.mode,
            transfer: record.transfer,
          },
        ]),
      ).values(),
    ],
    identityEvidence: [
      ...new Map(
        records.map((record) => [
          record.identityKey,
          {
            identityKey: record.identityKey,
            base: record.base,
            identity: record.identity,
            evidenceSource: 'candidate_pool_row',
          },
        ]),
      ).values(),
    ],
    strictBlockers: [
      'public_l2_snapshot_upper_bound_only',
      'fok_two_leg_fill_not_observable',
      'no_private_order_or_fill_evidence',
      'identity_from_candidate_row_not_independently_verified',
    ],
    limitations: [
      'top10_l2_only',
      'single_observation_per_20s_cycle_per_candidate',
      'transfers_never_assumed',
      'unpriced_or_depth_short_base_marked_to_zero',
    ],
  };
  writeFileSync(jsonPath, `${JSON.stringify(payload, jsonReplacer, 2)}\n`, 'utf8');
  const equityRows = [
    'split,kind,at,cash_usd,inventory_mark_usd,equity_usd,realized_pnl_usd,unrealized_pnl_usd,drawdown_usd,hold_equity_usd,hold_pnl_usd,delta_vs_hold_usd,unpriced_positions,depth_shortfall_positions',
  ];
  for (const [splitName, result, hold, comparison] of [
    ['train', trainResult, trainHold, trainCompare],
    ['test', testResult, testHold, testCompare],
  ] as const) {
    for (const point of result.equityCurve) {
      const holdPoint = hold.points.find((item) => item.at === point.at);
      const comparisonPoint = comparison.points.find((item) => item.at === point.at);
      equityRows.push(
        [
          splitName,
          point.kind,
          point.at,
          point.cashUsd.toFixed(),
          point.inventoryMarkUsd.toFixed(),
          point.equityUsd.toFixed(),
          point.realizedPnlUsd.toFixed(),
          point.unrealizedPnlUsd.toFixed(),
          point.drawdownUsd.toFixed(),
          holdPoint?.equityUsd.toFixed() ?? '',
          holdPoint?.totalPnlUsd.toFixed() ?? '',
          comparisonPoint?.deltaUsd.toFixed() ?? '',
          point.unpricedPositions.join(';'),
          point.depthShortfallPositions.join(';'),
        ]
          .map(csvCell)
          .join(','),
      );
    }
  }
  writeFileSync(equityCsvPath, `${equityRows.join('\n')}\n`, 'utf8');
  const batchRows = [
    'split,batch_id,status,candidate_key,identity_key,base,direction,signal_at,executed_at,buy_venue,sell_venue,buy_book_at,sell_book_at,buy_age_ms,sell_age_ms,gap_ms,quote_spent,buy_gross_base,buy_fee_base,buy_net_base,sold_base,residual_base,sell_gross_quote,sell_fee_quote,sell_net_quote,realized_pnl_usd,net_bps,residual_exposure_usd,one_leg_risk',
  ];
  for (const [splitName, result] of [
    ['train', trainResult],
    ['test', testResult],
  ] as const)
    for (const batch of result.batches)
      batchRows.push(
        [
          splitName,
          batch.batchId,
          batch.status,
          batch.candidateKey,
          batch.identityKey,
          batch.base,
          `${batch.buyVenueId}->${batch.sellVenueId}`,
          batch.signalAt,
          batch.executedAt,
          batch.buyBookVenueId,
          batch.sellBookVenueId,
          batch.buyBookAt,
          batch.sellBookAt,
          batch.buyBookAgeMs,
          batch.sellBookAgeMs,
          batch.gapMs,
          batch.quoteSpent.toFixed(),
          batch.buyGrossBase.toFixed(),
          batch.buyFeeBase.toFixed(),
          batch.buyNetBase.toFixed(),
          batch.soldBase.toFixed(),
          batch.residualBase.toFixed(),
          batch.sellGrossQuote.toFixed(),
          batch.sellFeeQuote.toFixed(),
          batch.sellNetQuote.toFixed(),
          batch.realizedPnlUsd.toFixed(),
          batch.netBps.toFixed(),
          batch.residualExposureUsd.toFixed(),
          String(batch.oneLegRisk),
        ]
          .map(csvCell)
          .join(','),
      );
  writeFileSync(batchCsvPath, `${batchRows.join('\n')}\n`, 'utf8');
  const failureRows = ['split,reason,count'];
  for (const [splitName, result] of [
    ['train', trainResult],
    ['test', testResult],
  ] as const)
    for (const [reason, count] of Object.entries(result.rejectionReasons).sort())
      failureRows.push([splitName, reason, count].map(csvCell).join(','));
  writeFileSync(failureCsvPath, `${failureRows.join('\n')}\n`, 'utf8');
  writeRecordsCsv(attributionCsvPath, [...attributionTrain, ...attributionTest]);
  writeRecordsCsv(qualityCsvPath, qualityRows);
  console.log(
    JSON.stringify({
      json: jsonPath,
      equityCsv: equityCsvPath,
      batchCsv: batchCsvPath,
      failureCsv: failureCsvPath,
      attributionCsv: attributionCsvPath,
      qualityCsv: qualityCsvPath,
      verdict: verdict.verdict,
      verdictReasons: verdict.reasons,
      rows: payload.data.rows,
      eventCount: payload.data.eventCount,
      identities: payload.data.identityCount,
      train: payload.train,
      test: payload.test,
    }),
  );
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
