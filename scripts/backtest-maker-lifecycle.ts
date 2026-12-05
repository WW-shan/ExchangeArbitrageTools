import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { Decimal } from '@arb/core';
import {
  latestBookAtOrBefore,
  loadMakerQueueData,
  makerMarketKey,
  marketConstraintsFromMetadata,
  parseMarketMetadataBundle,
  venueFeesFromMetadata,
  type MakerQueueBook,
  type PreseedInventoryEntry,
  type VenueFees,
} from './lib/maker-queue.js';
import {
  BookLiquidityLedger,
  LIFECYCLE_STRICT_DEFAULTS,
  assessLifecycleGates,
  seedInventoryAtBook,
  selectTrainCandidate,
  simulateMakerLifecycle,
  type LifecycleGateResult,
  type LifecycleSimulationResult,
  type TrainCandidateMetrics,
} from './lib/maker-lifecycle.js';

function optionValue(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  if (index < 0) return undefined;
  const value = process.argv[index + 1];
  if (value === undefined || value.startsWith('--')) throw new Error(`${name} requires a value`);
  return value;
}

function arg(name: string, fallback: string): string {
  return optionValue(name) ?? fallback;
}

function decimalArg(
  name: string,
  fallback: string,
  options: { allowZero?: boolean; allowNegative?: boolean } = {},
): Decimal {
  const value = new Decimal(arg(name, fallback));
  if (!value.isFinite()) throw new Error(`${name} must be finite`);
  if (!options.allowNegative && value.lt(0)) throw new Error(`${name} must be non-negative`);
  if (options.allowZero === false && value.lte(0)) throw new Error(`${name} must be positive`);
  return value;
}

function integerArg(name: string, fallback: number, options: { allowZero?: boolean } = {}): number {
  const raw = arg(name, String(fallback));
  const value = Number(raw);
  if (!Number.isInteger(value)) throw new Error(`${name} must be an integer`);
  if (options.allowZero === false ? value <= 0 : value < 0) {
    throw new Error(`${name} must be ${options.allowZero === false ? 'positive' : 'non-negative'}`);
  }
  return value;
}

function parseFees(raw: string): Map<string, Decimal> {
  const result = new Map<string, Decimal>();
  for (const entry of raw.split(',')) {
    const text = entry.trim();
    if (text === '') continue;
    const equals = text.indexOf('=');
    if (equals <= 0 || equals === text.length - 1) {
      throw new Error(`invalid fee entry ${text}; expected venue=non-negative-bps`);
    }
    const venue = text.slice(0, equals).trim().toLowerCase();
    const value = new Decimal(text.slice(equals + 1).trim());
    if (venue === '' || !value.isFinite() || value.lt(0)) {
      throw new Error(`invalid fee entry ${text}; expected venue=non-negative-bps`);
    }
    result.set(venue, value);
  }
  return result;
}

function feesFor(venueId: string, overrides: ReadonlyMap<string, Decimal>): VenueFees {
  const fee = overrides.get(venueId);
  if (fee === undefined) throw new Error(`missing fee override for ${venueId}`);
  return { makerBps: fee, takerBps: fee };
}

function parseSignalGrid(raw: string): Decimal[] {
  const values = raw
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const value = new Decimal(entry);
      if (!value.isFinite() || value.lt(0)) throw new Error(`invalid signal grid entry ${entry}`);
      return value;
    });
  if (values.length === 0) throw new Error('--signal-grid must not be empty');
  const unique = new Map<string, Decimal>();
  for (const value of values) unique.set(value.toFixed(), value);
  return [...unique.values()].sort((left, right) => left.cmp(right));
}

function decimalJson(value: Decimal | null): string | null {
  return value === null ? null : value.toFixed();
}

function jsonSafe(value: unknown): unknown {
  if (value instanceof Decimal) return value.toFixed();
  if (Array.isArray(value)) return value.map(jsonSafe);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, entry]) => [
        key,
        jsonSafe(entry),
      ]),
    );
  }
  return value;
}

function percentile(values: readonly number[], fraction: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((left, right) => left - right);
  const index = Math.min(
    sorted.length - 1,
    Math.max(0, Math.floor((sorted.length - 1) * fraction)),
  );
  return sorted[index] ?? null;
}

function describeBookCoverage(
  books: readonly MakerQueueBook[],
  from: number,
  to: number,
): Record<string, unknown> {
  const filtered = books.filter((book) => book.availableAt >= from && book.availableAt <= to);
  const gaps: number[] = [];
  for (let index = 1; index < filtered.length; index += 1) {
    gaps.push(filtered[index]!.availableAt - filtered[index - 1]!.availableAt);
  }
  return {
    books: filtered.length,
    firstAt: filtered[0]?.availableAt ?? null,
    lastAt: filtered[filtered.length - 1]?.availableAt ?? null,
    maxGapMs: gaps.length === 0 ? null : Math.max(...gaps),
    p95GapMs: percentile(gaps, 0.95),
  };
}

function chooseCutoffAtObservedBooks(input: {
  nominalCutoffAt: number;
  start: number;
  end: number;
  makerBooks: readonly MakerQueueBook[];
  hedgeBooks: readonly MakerQueueBook[];
  maxAgeMs: number;
  minWindowMs: number;
}): { cutoffAt: number; adjustedByMs: number; reason: string } {
  const candidates = new Set<number>();
  for (const book of input.makerBooks) candidates.add(book.availableAt);
  for (const book of input.hedgeBooks) candidates.add(book.availableAt);
  let best: { at: number; distance: number } | null = null;
  for (const at of candidates) {
    if (at < input.start + input.minWindowMs || at > input.end - input.minWindowMs) continue;
    const maker = latestBookAtOrBefore(input.makerBooks, at, input.maxAgeMs);
    const hedge = latestBookAtOrBefore(input.hedgeBooks, at, input.maxAgeMs);
    if (maker === null || hedge === null) continue;
    const distance = Math.abs(at - input.nominalCutoffAt);
    if (best === null || distance < best.distance || (distance === best.distance && at < best.at)) {
      best = { at, distance };
    }
  }
  if (best === null) {
    return {
      cutoffAt: input.nominalCutoffAt,
      adjustedByMs: 0,
      reason: 'nominal_cutoff_no_fresh_common_book',
    };
  }
  return {
    cutoffAt: best.at,
    adjustedByMs: best.at - input.nominalCutoffAt,
    reason: 'nearest_observed_common_fresh_book',
  };
}

function chooseLatestCommonFreshTime(input: {
  nominalEnd: number;
  start: number;
  makerBooks: readonly MakerQueueBook[];
  hedgeBooks: readonly MakerQueueBook[];
  maxAgeMs: number;
  minWindowMs: number;
}): { endAt: number; adjustedByMs: number; reason: string } {
  const candidates = new Set<number>();
  for (const book of input.makerBooks) candidates.add(book.availableAt);
  for (const book of input.hedgeBooks) candidates.add(book.availableAt);
  let best: number | null = null;
  for (const at of candidates) {
    if (at <= input.start + input.minWindowMs || at > input.nominalEnd) continue;
    const maker = latestBookAtOrBefore(input.makerBooks, at, input.maxAgeMs);
    const hedge = latestBookAtOrBefore(input.hedgeBooks, at, input.maxAgeMs);
    if (maker === null || hedge === null) continue;
    if (best === null || at > best) best = at;
  }
  if (best === null) {
    return {
      endAt: input.nominalEnd,
      adjustedByMs: 0,
      reason: 'nominal_end_no_fresh_common_book',
    };
  }
  return {
    endAt: best,
    adjustedByMs: best - input.nominalEnd,
    reason: 'latest_observed_common_fresh_book',
  };
}

function main(): void {
  const makerVenueId = arg('--maker-venue', 'gateio').trim().toLowerCase();
  const hedgeVenueId = arg('--hedge-venue', 'bitget').trim().toLowerCase();
  if (makerVenueId === hedgeVenueId) throw new Error('maker and hedge venues must differ');
  const symbol = arg('--symbol', 'EGL1/USDT').trim().toUpperCase();
  const metadataPath = resolve(arg('--market-metadata', 'data/backtests/dislocation-markets.json'));
  const metadata = parseMarketMetadataBundle(
    JSON.parse(readFileSync(metadataPath, 'utf8')) as unknown,
    [makerVenueId, hedgeVenueId],
    [symbol],
  );
  const makerMarket = metadata.get(makerMarketKey(makerVenueId, symbol));
  const hedgeMarket = metadata.get(makerMarketKey(hedgeVenueId, symbol));
  if (makerMarket === undefined || hedgeMarket === undefined) throw new Error('metadata missing');
  const feeOverrides = parseFees(arg('--fees', 'gateio=2.97,bitget=2'));
  const makerFees = venueFeesFromMetadata(makerMarket, feesFor(makerVenueId, feeOverrides));
  const hedgeFees = venueFeesFromMetadata(hedgeMarket, feesFor(hedgeVenueId, feeOverrides));
  const makerConstraints = marketConstraintsFromMetadata(makerMarket);
  const hedgeConstraints = marketConstraintsFromMetadata(hedgeMarket);

  const data = loadMakerQueueData({
    ticksDbPath: resolve(arg('--ticks-db', 'data/ticks/strict-e/ws-ticks.sqlite')),
    tradesDbPath: resolve(arg('--trades-db', 'data/ticks/strict-e/public-trades.sqlite')),
    venues: [makerVenueId, hedgeVenueId],
    symbols: [symbol],
    maxBookDepth: integerArg('--book-depth', 20, { allowZero: false }),
  });
  const makerBooks = data.books.filter((book) => book.venueId === makerVenueId);
  const hedgeBooks = data.books.filter((book) => book.venueId === hedgeVenueId);
  const makerTrades = data.trades.filter((trade) => trade.venueId === makerVenueId);
  if (makerBooks.length === 0 || hedgeBooks.length === 0) throw new Error('book coverage missing');
  const start = Math.max(makerBooks[0]!.availableAt, hedgeBooks[0]!.availableAt);
  const end = Math.min(
    makerBooks[makerBooks.length - 1]!.availableAt,
    hedgeBooks[hedgeBooks.length - 1]!.availableAt,
  );
  if (end <= start) throw new Error('overlapping book coverage is empty');
  const trainFraction = Number(arg('--train-fraction', '0.7'));
  if (!Number.isFinite(trainFraction) || trainFraction <= 0 || trainFraction >= 1) {
    throw new Error('--train-fraction must be greater than 0 and less than 1');
  }
  const nominalCutoffAt = start + Math.floor((end - start) * trainFraction);

  const notional = decimalArg('--notional-usd', '5', { allowZero: false });
  const initialCapitalPerVenue = decimalArg('--initial-capital-usd', '10', { allowZero: false });
  const initialBaseBudget = decimalArg('--initial-base-usd', '5', { allowZero: false });
  const cancelLatencyMs = integerArg('--cancel-latency-ms', 100);
  const hedgeLatencyMs = integerArg('--hedge-latency-ms', 250);
  const maxBookAgeMs = integerArg('--max-book-age-ms', 2000);
  const markBookMaxAgeMs = integerArg('--mark-book-max-age-ms', 60_000);
  const maxReferenceBookAgeMs = integerArg('--max-reference-book-age-ms', 2000);
  const maxCrossVenueGapMs = integerArg('--max-cross-venue-gap-ms', 1000);
  const extraSlippageBps = decimalArg('--extra-slippage-bps', '0');
  const seedBookMaxAgeMs = integerArg('--seed-book-max-age-ms', 5000);
  const minTotalFills = integerArg(
    '--min-total-fills',
    LIFECYCLE_STRICT_DEFAULTS.minTotalEffectiveFills,
    { allowZero: false },
  );
  const minFillsPerSide = integerArg(
    '--min-fills-per-side',
    LIFECYCLE_STRICT_DEFAULTS.minEffectiveFillsPerSide,
    { allowZero: false },
  );
  const maxDrawdownPct = decimalArg(
    '--max-drawdown-pct',
    LIFECYCLE_STRICT_DEFAULTS.maxDrawdownLimitPct.toFixed(),
    { allowZero: false },
  );
  const minWindowMs = decimalArg(
    '--min-window-minutes',
    (LIFECYCLE_STRICT_DEFAULTS.minWindowMs / 60_000).toString(),
    { allowZero: false },
  )
    .mul(60_000)
    .toNumber();
  const fixedSignalRaw = optionValue('--min-signal-bps');
  const signalGrid =
    fixedSignalRaw === undefined
      ? parseSignalGrid(arg('--signal-grid', '0,5,10,20'))
      : [new Decimal(fixedSignalRaw)];
  if (signalGrid.some((value) => !value.isFinite() || value.lt(0))) {
    throw new Error('--min-signal-bps must be finite and non-negative');
  }
  const cutoffSelection = chooseCutoffAtObservedBooks({
    nominalCutoffAt,
    start,
    end,
    makerBooks,
    hedgeBooks,
    maxAgeMs: maxBookAgeMs,
    minWindowMs,
  });
  const cutoffAt = cutoffSelection.cutoffAt;
  const endSelection = chooseLatestCommonFreshTime({
    nominalEnd: end,
    start,
    makerBooks,
    hedgeBooks,
    maxAgeMs: maxBookAgeMs,
    minWindowMs,
  });
  const evaluationEnd = endSelection.endAt;
  const trainWindow = { start, end: cutoffAt };
  const testWindow = { start: cutoffAt + 1, end: evaluationEnd };

  const venueConfig = [
    {
      venueId: makerVenueId,
      books: makerBooks,
      constraints: makerConstraints,
      fees: makerFees,
      role: 'maker' as const,
    },
    {
      venueId: hedgeVenueId,
      books: hedgeBooks,
      constraints: hedgeConstraints,
      fees: hedgeFees,
      role: 'hedge' as const,
    },
  ];

  const runWindow = (
    split: 'train' | 'test',
    windowStart: number,
    windowEnd: number,
    minSignalBps: Decimal,
    trainSelectionValid?: boolean,
  ): {
    split: 'train' | 'test';
    windowStart: number;
    windowEnd: number;
    durationMs: number;
    minSignalBps: Decimal;
    seedComplete: boolean;
    seedAudit: Array<Record<string, unknown>>;
    simulation: LifecycleSimulationResult;
    gate: LifecycleGateResult;
  } => {
    const liquidity = new BookLiquidityLedger();
    const initialInventory = new Map<string, PreseedInventoryEntry>();
    const seedAudit: Array<Record<string, unknown>> = [];
    let seedComplete = true;
    for (const venue of venueConfig) {
      const seedBook = latestBookAtOrBefore(venue.books, windowStart, seedBookMaxAgeMs);
      const seeded = seedInventoryAtBook({
        venueId: venue.venueId,
        symbol,
        book: seedBook,
        capitalUsd: initialCapitalPerVenue,
        baseBudgetUsd: initialBaseBudget,
        feeBps: venue.fees.takerBps,
        amountStep: venue.constraints.amountStep,
        liquidity,
      });
      initialInventory.set(makerMarketKey(venue.venueId, symbol), seeded.entry);
      seedAudit.push({
        role: venue.role,
        venueId: seeded.audit.venueId,
        symbol: seeded.audit.symbol,
        at: seeded.audit.at,
        complete: seeded.audit.complete,
        reason: seeded.audit.reason,
        baseQuantity: seeded.audit.baseQuantity,
        spentUsd: seeded.audit.spentUsd,
        feeUsd: seeded.audit.feeUsd,
        cashUsd: seeded.audit.cashUsd,
        levelsUsed: seeded.audit.levelsUsed.length,
      });
      if (!seeded.audit.complete) seedComplete = false;
    }

    const simulation = simulateMakerLifecycle({
      makerVenueId,
      hedgeVenueId,
      symbol,
      makerBooks,
      makerTrades,
      referenceBooks: hedgeBooks,
      makerConstraints,
      hedgeConstraints,
      makerFees,
      hedgeFees,
      initialInventory,
      windowStart,
      windowEnd,
      parameters: {
        notionalUsd: notional,
        minSignalBps,
        cancelLatencyMs,
        hedgeLatencyMs,
        maxBookAgeMs,
        markBookMaxAgeMs,
        maxReferenceBookAgeMs,
        maxCrossVenueGapMs,
        extraSlippageBps,
      },
      liquidity,
    });
    const gate = assessLifecycleGates({
      seedComplete,
      liquidationComplete: simulation.liquidationComplete,
      buyHoldComplete: simulation.buyHold.complete,
      equityComplete: simulation.equity.complete,
      minimumCashUsdByMarket: simulation.minimumCashUsdByMarket,
      minimumBaseQuantityByMarket: simulation.minimumBaseQuantityByMarket,
      effectiveBuyFills: simulation.stats.buy.effectiveFills,
      effectiveSellFills: simulation.stats.sell.effectiveFills,
      unknownHedge: simulation.unknownHedge,
      netPnlUsd: simulation.netPnlUsd,
      buyHoldPnlUsd: simulation.buyHold.pnlUsd,
      maxDrawdownPct: simulation.equity.drawdown?.maxDrawdownPct ?? null,
      windowDurationMs: windowEnd - windowStart,
      minWindowMs,
      minTotalEffectiveFills: minTotalFills,
      minEffectiveFillsPerSide: minFillsPerSide,
      maxDrawdownLimitPct: maxDrawdownPct,
      ...(trainSelectionValid === undefined ? {} : { trainSelectionValid }),
    });
    return {
      split,
      windowStart,
      windowEnd,
      durationMs: windowEnd - windowStart,
      minSignalBps,
      seedComplete,
      seedAudit,
      simulation,
      gate,
    };
  };

  const trainResults: Array<ReturnType<typeof runWindow>> = [];
  const trainCandidates: TrainCandidateMetrics[] = [];
  for (const signal of signalGrid) {
    const result = runWindow('train', trainWindow.start, trainWindow.end, signal);
    trainResults.push(result);
    const simulation = result.simulation;
    trainCandidates.push({
      minSignalBps: signal,
      strictPass: result.gate.strictPass,
      failureReasons: result.gate.reasons,
      netPnlUsd: simulation.netPnlUsd,
      buyHoldPnlUsd: simulation.buyHold.pnlUsd,
      effectiveFills: result.gate.effectiveFills,
      effectiveBuyFills: simulation.stats.buy.effectiveFills,
      effectiveSellFills: simulation.stats.sell.effectiveFills,
    });
  }
  const selection = selectTrainCandidate(trainCandidates);
  const selectedTrain = trainResults[selection.selectedIndex]!;
  const testResult = runWindow(
    'test',
    testWindow.start,
    testWindow.end,
    selection.selected.minSignalBps,
    selection.trainSelectionValid,
  );
  const strictPass = selection.trainSelectionValid && testResult.gate.strictPass;
  const rejectionReasons: string[] = [];
  if (!selection.trainSelectionValid) {
    rejectionReasons.push(...selectedTrain.gate.reasons.map((reason) => `train:${reason}`));
  }
  if (!testResult.gate.strictPass) {
    rejectionReasons.push(
      ...testResult.gate.reasons
        .filter((reason) => reason !== 'train_selection_invalid')
        .map((reason) => `test:${reason}`),
    );
  }

  const windowJson = (
    result: ReturnType<typeof runWindow>,
    role: 'selected_train' | 'frozen_test',
  ): Record<string, unknown> => {
    const simulation = result.simulation;
    return {
      role,
      split: result.split,
      windowStart: result.windowStart,
      windowEnd: result.windowEnd,
      durationMs: result.durationMs,
      minSignalBps: result.minSignalBps,
      seedComplete: result.seedComplete,
      seedAudit: result.seedAudit,
      lifecycleAudit: simulation.stats,
      orders: simulation.orders.map((order) => ({
        orderId: order.orderId,
        side: order.side,
        price: order.price,
        requestedQuantity: order.requestedQuantity,
        placedAt: order.placedAt,
        cancelAt: order.cancelAt,
        endedAt: order.endedAt,
        status: order.status,
        cancelReason: order.cancelReason,
        queueAheadAtPlacement: order.queueAheadAtPlacement,
        filledQuantity: order.filledQuantity,
        fillCount: order.fills.length,
      })),
      fills: simulation.fills,
      inventory: {
        minimumCashUsdByMarket: simulation.minimumCashUsdByMarket,
        minimumBaseQuantityByMarket: simulation.minimumBaseQuantityByMarket,
        endingCashUsdByMarket: simulation.endingCashUsdByMarket,
        endingBaseQuantityByMarket: simulation.endingBaseQuantityByMarket,
      },
      positions: simulation.positions,
      liquidation: simulation.liquidation,
      liquidationComplete: simulation.liquidationComplete,
      initialNavUsd: simulation.initialNavUsd,
      finalCashUsd: simulation.finalCashUsd,
      netPnlUsd: simulation.netPnlUsd,
      buyHold: simulation.buyHold,
      netVsBuyHoldUsd: simulation.netVsBuyHoldUsd,
      equity: {
        complete: simulation.equity.complete,
        points: simulation.equity.points.length,
        drawdown: simulation.equity.drawdown,
      },
      effectiveTwoLeg: {
        buy: simulation.stats.buy.effectiveFills,
        sell: simulation.stats.sell.effectiveFills,
        total: simulation.stats.buy.effectiveFills + simulation.stats.sell.effectiveFills,
      },
      unknownHedge: simulation.unknownHedge,
      strictPass: result.gate.strictPass,
      failureReasons: result.gate.reasons,
    };
  };

  const outputPath = resolve(
    arg(
      '--out',
      `data/backtests/strict-e/maker-lifecycle-${symbol.replace('/', '-')}-${makerVenueId}-${hedgeVenueId}.json`,
    ),
  );
  const candidateSummaries = trainCandidates.map((candidate, index) => ({
    minSignalBps: candidate.minSignalBps,
    strictPass: candidate.strictPass,
    failureReasons: candidate.failureReasons,
    netPnlUsd: candidate.netPnlUsd,
    buyHoldPnlUsd: candidate.buyHoldPnlUsd,
    netVsBuyHoldUsd:
      candidate.netPnlUsd === null || candidate.buyHoldPnlUsd === null
        ? null
        : candidate.netPnlUsd.minus(candidate.buyHoldPnlUsd),
    effectiveFills: candidate.effectiveFills,
    effectiveBuyFills: candidate.effectiveBuyFills,
    effectiveSellFills: candidate.effectiveSellFills,
    selected: index === selection.selectedIndex,
  }));
  const payload = {
    researchOnly: true,
    simulationOnly: true,
    warning:
      "Counterfactual public-tape queue audit. Public trades are other participants' volume, not our own fills. No private fill evidence, no live trading, and no strict promotion when public fill evidence is sparse.",
    executionModel:
      'conservative same-price public-trade queue; queue ahead fixed at placement; cancel effective before same-timestamp fills; taker hedge at fillAt+latency against actual as-of book with shared snapshot liquidity',
    makerVenueId,
    hedgeVenueId,
    symbol,
    settings: {
      notionalUsd: notional,
      initialCapitalPerVenue,
      initialBaseBudgetPerVenue: initialBaseBudget,
      cancelLatencyMs,
      hedgeLatencyMs,
      maxBookAgeMs,
      markBookMaxAgeMs,
      maxReferenceBookAgeMs,
      maxCrossVenueGapMs,
      extraSlippageBps,
      seedBookMaxAgeMs,
      fees: {
        maker: { makerBps: makerFees.makerBps, takerBps: makerFees.takerBps },
        hedge: { makerBps: hedgeFees.makerBps, takerBps: hedgeFees.takerBps },
      },
      strict: {
        minTotalEffectiveFills: minTotalFills,
        minEffectiveFillsPerSide: minFillsPerSide,
        maxDrawdownPct,
        minWindowMinutes: minWindowMs / 60_000,
      },
    },
    coverage: {
      start,
      end: evaluationEnd,
      nominalEnd: end,
      endSelection,
      cutoffAt,
      nominalCutoffAt,
      cutoffSelection,
      train: {
        windowStart: trainWindow.start,
        windowEnd: trainWindow.end,
        makerBooks: describeBookCoverage(makerBooks, trainWindow.start, trainWindow.end),
        referenceBooks: describeBookCoverage(hedgeBooks, trainWindow.start, trainWindow.end),
      },
      test: {
        windowStart: testWindow.start,
        windowEnd: testWindow.end,
        makerBooks: describeBookCoverage(makerBooks, testWindow.start, testWindow.end),
        referenceBooks: describeBookCoverage(hedgeBooks, testWindow.start, testWindow.end),
      },
      allBooks: data.books.length,
      allTrades: data.trades.length,
      makerTrades: makerTrades.length,
      loadStats: data.stats,
    },
    parameterSelection: {
      mode: fixedSignalRaw === undefined ? 'train_grid' : 'fixed',
      grid: signalGrid,
      selectionRule: selection.rule,
      selectedIndex: selection.selectedIndex,
      selectedMinSignalBps: selection.selected.minSignalBps,
      trainSelectionValid: selection.trainSelectionValid,
      candidates: candidateSummaries,
    },
    evaluationAudit: {
      trainRuns: trainResults.length,
      testRuns: 1,
      testFrozen: true,
      selectedMinSignalBps: selection.selected.minSignalBps,
      trainWindow,
      testWindow,
    },
    strictPass,
    rejectionReasons,
    results: [windowJson(selectedTrain, 'selected_train'), windowJson(testResult, 'frozen_test')],
  };
  mkdirSync(dirname(outputPath), { recursive: true });
  writeFileSync(outputPath, JSON.stringify(jsonSafe(payload), null, 2));
  console.log(
    JSON.stringify({
      outputPath,
      makerVenueId,
      hedgeVenueId,
      symbol,
      mode: fixedSignalRaw === undefined ? 'train_grid' : 'fixed',
      selectedMinSignalBps: selection.selected.minSignalBps.toFixed(),
      trainSelectionValid: selection.trainSelectionValid,
      strictPass,
      rejectionReasons,
      results: [selectedTrain, testResult].map((result) => ({
        role: result === selectedTrain ? 'selected_train' : 'frozen_test',
        split: result.split,
        orders: result.simulation.orders.length,
        fills: result.simulation.fills.length,
        effectiveTwoLegFills: result.gate.effectiveFills,
        netPnlUsd: decimalJson(result.simulation.netPnlUsd),
        buyHoldPnlUsd: decimalJson(result.simulation.buyHold.pnlUsd),
        netVsBuyHoldUsd: decimalJson(result.simulation.netVsBuyHoldUsd),
        maxDrawdownPct: decimalJson(result.simulation.equity.drawdown?.maxDrawdownPct ?? null),
        strictPass: result.gate.strictPass,
      })),
    }),
  );
}

main();
