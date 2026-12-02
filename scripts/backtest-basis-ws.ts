import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { Decimal } from '@arb/core';
import {
  assessBasisStrict,
  bookAtOrAfter,
  bookAtOrBefore,
  matchedBaseStep,
  parseBasisLevels,
  replayBasisStrategy,
  runBuyHold,
  sampleEquityCurve,
  seedBasisSpotInventory,
  validateBasisMarketSpec,
  type BasisBook,
  type BasisBuyHoldResult,
  type BasisEquityPoint,
  type BasisLedger,
  type BasisMarketSpec,
  type BasisReplayResult,
  type BasisStrategyParams,
  type BasisStrictResult,
  type ClosedBasisTrade,
} from './lib/basis-lifecycle.js';

interface RawDatasetSpec {
  venue?: string;
  base?: string;
  spotTakerBps?: number;
  perpTakerBps?: number;
  spotMinCostUsd?: number | null;
  spotMinAmount?: number | null;
  spotAmountStep?: number | null;
  perpMinCostUsd?: number | null;
  perpMinAmount?: number | null;
  perpAmountStep?: number | null;
  perpContractSize?: number;
  perpAmountUnit?: string;
}

interface DatasetDocument {
  spec?: RawDatasetSpec;
}

interface LoadedData {
  snapshotEnd: number;
  rowsRead: number;
  invalidRows: number;
  integrity: string;
  streams: Map<string, BasisBook[]>;
}

interface StreamStats {
  rows: number;
  firstAt: number | null;
  lastAt: number | null;
  maxGapMs: number | null;
}

interface CandidateResult {
  params: BasisStrategyParams;
  run: BasisReplayResult;
}

interface WindowSeed {
  ledger: BasisLedger;
  bookAt: number;
  inventoryQuantity: Decimal;
}

function arg(name: string, fallback: string): string {
  const index = process.argv.indexOf(name);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1]! : fallback;
}

function numberArg(name: string, fallback: number): number {
  const value = Number(arg(name, String(fallback)));
  if (!Number.isFinite(value)) throw new Error(`${name} must be finite`);
  return value;
}

function decimalArg(name: string, fallback: string): Decimal {
  const value = new Decimal(arg(name, fallback));
  if (!value.isFinite()) throw new Error(`${name} must be finite`);
  return value;
}

function decimalListArg(name: string, fallback: string): Decimal[] {
  const values = arg(name, fallback)
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean)
    .map((value) => new Decimal(value));
  if (values.length === 0 || values.some((value) => !value.isFinite())) {
    throw new Error(`${name} must contain finite decimals`);
  }
  return values;
}

function numberListArg(name: string, fallback: string): number[] {
  const values = arg(name, fallback)
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean)
    .map(Number);
  if (values.length === 0 || values.some((value) => !Number.isFinite(value) || value <= 0)) {
    throw new Error(`${name} must contain positive numbers`);
  }
  return values;
}

function requiredDecimal(value: number | null | undefined, label: string): Decimal {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    throw new Error(`metadata_missing_${label}`);
  }
  return new Decimal(String(value));
}

function buildMarketSpec(raw: RawDatasetSpec): BasisMarketSpec {
  if (raw.perpAmountUnit !== 'contract') {
    throw new Error(`unsupported_perp_amount_unit_${String(raw.perpAmountUnit)}`);
  }
  const spec: BasisMarketSpec = {
    spotAmountStep: requiredDecimal(raw.spotAmountStep, 'spotAmountStep'),
    spotMinAmount: requiredDecimal(raw.spotMinAmount, 'spotMinAmount'),
    spotMinCostUsd: requiredDecimal(raw.spotMinCostUsd, 'spotMinCostUsd'),
    perpAmountStep: requiredDecimal(raw.perpAmountStep, 'perpAmountStep'),
    perpMinAmount: requiredDecimal(raw.perpMinAmount, 'perpMinAmount'),
    perpMinCostUsd:
      raw.perpMinCostUsd === null || raw.perpMinCostUsd === undefined
        ? null
        : requiredDecimal(raw.perpMinCostUsd, 'perpMinCostUsd'),
    perpContractSize: requiredDecimal(raw.perpContractSize, 'perpContractSize'),
    spotTakerBps: requiredDecimal(raw.spotTakerBps, 'spotTakerBps'),
    perpTakerBps: requiredDecimal(raw.perpTakerBps, 'perpTakerBps'),
  };
  const errors = validateBasisMarketSpec(spec);
  if (errors.length > 0) throw new Error(`invalid_market_spec_${errors.join('_')}`);
  return spec;
}

function loadData(dbPath: string): LoadedData {
  const database = new DatabaseSync(dbPath, { readOnly: true });
  try {
    database.exec('PRAGMA busy_timeout=5000;');
    const integrityRow = database.prepare('PRAGMA quick_check').get() as
      Record<string, unknown> | undefined;
    const integrity = String(integrityRow?.quick_check ?? 'unknown');
    const maxRow = database.prepare('SELECT MAX(received_at) AS max_at FROM basis_books').get() as
      Record<string, unknown> | undefined;
    const snapshotEnd = Number(maxRow?.max_at);
    if (!Number.isFinite(snapshotEnd)) throw new Error('basis_books is empty');
    const rows = database
      .prepare(
        'SELECT symbol, market_type, received_at, bids_json, asks_json FROM basis_books WHERE received_at <= ? ORDER BY received_at, id',
      )
      .all(snapshotEnd) as Array<Record<string, unknown>>;
    const streams = new Map<string, BasisBook[]>();
    let invalidRows = 0;
    for (const row of rows) {
      try {
        const symbol = String(row.symbol);
        const list = streams.get(symbol) ?? [];
        list.push({
          at: Number(row.received_at),
          bids: parseBasisLevels(String(row.bids_json), 'bids'),
          asks: parseBasisLevels(String(row.asks_json), 'asks'),
        });
        streams.set(symbol, list);
      } catch {
        invalidRows += 1;
      }
    }
    for (const list of streams.values()) list.sort((left, right) => left.at - right.at);
    return { snapshotEnd, rowsRead: rows.length, invalidRows, integrity, streams };
  } finally {
    database.close();
  }
}

function streamStats(books: readonly BasisBook[]): StreamStats {
  let maxGapMs: number | null = null;
  for (let index = 1; index < books.length; index += 1) {
    const gap = books[index]!.at - books[index - 1]!.at;
    if (maxGapMs === null || gap > maxGapMs) maxGapMs = gap;
  }
  return {
    rows: books.length,
    firstAt: books[0]?.at ?? null,
    lastAt: books[books.length - 1]?.at ?? null,
    maxGapMs,
  };
}
function iso(at: number | null | undefined): string | null {
  return at === null || at === undefined || !Number.isFinite(at)
    ? null
    : new Date(at).toISOString();
}

function paramsJson(params: BasisStrategyParams): Record<string, unknown> {
  return {
    entryBps: params.entryBps.toFixed(),
    exitBps: params.exitBps.toFixed(),
    stopLossBps: params.stopLossBps.toFixed(),
    maxHoldMs: params.maxHoldMs,
    targetNotionalUsd: params.targetNotionalUsd.toFixed(),
  };
}

function curveJson(points: readonly BasisEquityPoint[]): Array<Record<string, unknown>> {
  return points.map((point) => ({
    at: point.at,
    atIso: iso(point.at),
    kind: point.kind,
    equityUsd: point.equityUsd.toFixed(),
    drawdownUsd: point.drawdownUsd.toFixed(),
    drawdownBps: point.drawdownBps.toFixed(),
    status: point.status,
    reason: point.reason,
  }));
}

function tradeJson(trade: ClosedBasisTrade): Record<string, unknown> {
  return {
    side: trade.side,
    openedAt: trade.openedAt,
    openedAtIso: iso(trade.openedAt),
    closedAt: trade.closedAt,
    closedAtIso: iso(trade.closedAt),
    holdMs: trade.holdMs,
    exitReason: trade.exitReason,
    baseQty: trade.baseQty.toFixed(),
    contracts: trade.contracts.toFixed(),
    entrySpotPrice: trade.entrySpotPrice.toFixed(),
    entryPerpPrice: trade.entryPerpPrice.toFixed(),
    exitSpotPrice: trade.exitSpotPrice.toFixed(),
    exitPerpPrice: trade.exitPerpPrice.toFixed(),
    entrySpotQuote: trade.entrySpotQuote.toFixed(),
    entryPerpQuote: trade.entryPerpQuote.toFixed(),
    exitSpotQuote: trade.exitSpotQuote.toFixed(),
    exitPerpQuote: trade.exitPerpQuote.toFixed(),
    entryBasisBps: trade.entryBasisBps.toFixed(),
    exitBasisBps: trade.exitBasisBps.toFixed(),
    grossPnlUsd: trade.grossPnlUsd.toFixed(),
    feesUsd: trade.feesUsd.toFixed(),
    netPnlUsd: trade.netPnlUsd.toFixed(),
    returnBps: trade.returnBps.toFixed(),
    legs: trade.legs.map((leg) => ({
      leg: leg.leg,
      baseAmount: leg.baseAmount.toFixed(),
      contracts: leg.contracts?.toFixed() ?? null,
      quoteAmount: leg.quoteAmount.toFixed(),
      feeUsd: leg.feeUsd.toFixed(),
      cashDelta: leg.cashDelta.toFixed(),
      spotBaseDelta: leg.spotBaseDelta.toFixed(),
      perpBaseDelta: leg.perpBaseDelta.toFixed(),
      averagePrice: leg.averagePrice.toFixed(),
      levelsConsumed: leg.levelsConsumed,
    })),
  };
}

function summarizeRun(run: BasisReplayResult, maxCurvePoints: number): Record<string, unknown> {
  const tradeNetPnlUsd = run.trades.reduce(
    (sum, trade) => sum.plus(trade.netPnlUsd),
    new Decimal(0),
  );
  return {
    startAt: run.startAt,
    startAtIso: iso(run.startAt),
    endAt: run.endAt,
    endAtIso: iso(run.endAt),
    durationMs: run.durationMs,
    durationMinutes: run.durationMs / 60_000,
    roundTrips: run.trades.length,
    filledLegs: run.trades.length * 4,
    directionCounts: run.directionCounts,
    entrySignalCount: run.entrySignalCount,
    entryAttempts: run.entryAttempts,
    rejectionReasons: run.rejectionReasons,
    maxObservedEntryBps: run.maxObservedEntryBps?.toFixed() ?? null,
    initialEquityUsd: run.initialEquityUsd?.toFixed() ?? null,
    finalEquityUsd: run.finalEquityUsd?.toFixed() ?? null,
    strategyPnlUsd: run.strategyPnlUsd?.toFixed() ?? null,
    tradeNetPnlUsd: tradeNetPnlUsd.toFixed(),
    grossPnlUsd: run.totalGrossPnlUsd.toFixed(),
    feesUsd: run.totalFeesUsd.toFixed(),
    maxDrawdownUsd: run.maxDrawdownUsd.toFixed(),
    maxDrawdownBps: run.maxDrawdownBps.toFixed(),
    unknownEventCount: run.unknownEventCount,
    unknownEvents: run.unknownEvents,
    terminalLiquidationComplete: run.terminalLiquidationComplete,
    terminalOpenPosition: run.terminalOpenPosition,
    minimumBalances: {
      usdt: run.minimumUsdt.toFixed(),
      spotBase: run.minimumSpotBase.toFixed(),
      perpBase: run.minimumPerpBase.toFixed(),
    },
    equityCurvePointCount: run.equityCurve.length,
    equityCurve: curveJson(sampleEquityCurve(run.equityCurve, maxCurvePoints)),
    trades: run.trades.map(tradeJson),
  };
}

function summarizeBuyHold(
  result: BasisBuyHoldResult,
  maxCurvePoints: number,
): Record<string, unknown> {
  return {
    initialEquityUsd: result.initialEquityUsd?.toFixed() ?? null,
    finalEquityUsd: result.finalEquityUsd?.toFixed() ?? null,
    pnlUsd: result.pnlUsd?.toFixed() ?? null,
    maxDrawdownUsd: result.maxDrawdownUsd.toFixed(),
    maxDrawdownBps: result.maxDrawdownBps.toFixed(),
    unknownEventCount: result.unknownEventCount,
    complete: result.complete,
    equityCurvePointCount: result.equityCurve.length,
    equityCurve: curveJson(sampleEquityCurve(result.equityCurve, maxCurvePoints)),
  };
}

function seedWindow(input: {
  streams: Map<string, BasisBook[]>;
  base: string;
  spec: BasisMarketSpec;
  startAt: number;
  maxAgeMs: number;
  initialCapitalUsd: Decimal;
  initialInventoryUsd: Decimal;
}): { ok: true; seed: WindowSeed } | { ok: false; reason: string } {
  const spotBooks = input.streams.get(`${input.base}/USDT`) ?? [];
  const book =
    bookAtOrBefore(spotBooks, input.startAt, input.maxAgeMs) ??
    bookAtOrAfter(spotBooks, input.startAt, Math.max(30_000, input.maxAgeMs));
  if (!book && input.initialInventoryUsd.gt(0))
    return { ok: false, reason: 'seed_spot_book_missing' };
  const seeded = seedBasisSpotInventory({
    book: book ?? { at: input.startAt, bids: [], asks: [] },
    spec: input.spec,
    cashUsd: input.initialCapitalUsd,
    inventoryUsd: input.initialInventoryUsd,
  });
  if (!seeded.ok) return { ok: false, reason: (seeded as { reason: string }).reason };
  const seededValue = seeded as { ledger: BasisLedger; quantity: Decimal };
  return {
    ok: true,
    seed: {
      ledger: seededValue.ledger,
      bookAt: book?.at ?? input.startAt,
      inventoryQuantity: seededValue.quantity,
    },
  };
}

function seedFailure(seed: ReturnType<typeof seedWindow>): string | null {
  return seed.ok ? null : ((seed as { reason: string }).reason ?? 'seed_failed');
}

function seedValue(seed: ReturnType<typeof seedWindow>): WindowSeed {
  if (!seed.ok) throw new Error(seedFailure(seed) ?? 'seed_failed');
  return (seed as { seed: WindowSeed }).seed;
}
function candidateParams(
  entries: readonly Decimal[],
  exits: readonly Decimal[],
  stops: readonly Decimal[],
  holds: readonly number[],
  targetNotionalUsd: Decimal,
): BasisStrategyParams[] {
  const params: BasisStrategyParams[] = [];
  for (const entryBps of entries) {
    for (const exitBps of exits) {
      for (const stopLossBps of stops) {
        for (const maxHoldMs of holds) {
          params.push({ entryBps, exitBps, stopLossBps, maxHoldMs, targetNotionalUsd });
        }
      }
    }
  }
  return params;
}

function compareCandidates(left: CandidateResult, right: CandidateResult): number {
  const leftTradeNet = realizedTradeNetUsd(left.run);
  const rightTradeNet = realizedTradeNetUsd(right.run);
  const tradeOrder = rightTradeNet.comparedTo(leftTradeNet);
  if (tradeOrder !== 0) return tradeOrder;
  const leftPnl = left.run.strategyPnlUsd;
  const rightPnl = right.run.strategyPnlUsd;
  if (leftPnl !== null && rightPnl !== null) {
    const pnlOrder = rightPnl.comparedTo(leftPnl);
    if (pnlOrder !== 0) return pnlOrder;
  }
  const drawdownOrder = left.run.maxDrawdownUsd.comparedTo(right.run.maxDrawdownUsd);
  if (drawdownOrder !== 0) return drawdownOrder;
  return right.run.trades.length - left.run.trades.length;
}

function realizedTradeNetUsd(run: BasisReplayResult): Decimal {
  return run.trades.reduce((sum, trade) => sum.plus(trade.netPnlUsd), new Decimal(0));
}

function isStrictPositiveTrain(run: BasisReplayResult, minTrainTrades: number): boolean {
  return (
    run.trades.length >= minTrainTrades &&
    run.unknownEventCount === 0 &&
    run.terminalLiquidationComplete &&
    realizedTradeNetUsd(run).gt(0) &&
    run.strategyPnlUsd !== null &&
    run.strategyPnlUsd.gt(0) &&
    run.trades.every((trade) => trade.netPnlUsd.gt(0))
  );
}

function selectTrainingCandidate(
  candidates: readonly CandidateResult[],
  minTrainTrades: number,
): {
  status: 'STRICT_POSITIVE_TRAIN' | 'DIAGNOSTIC_ONLY_NON_POSITIVE_TRAIN' | 'NO_TRAIN_TRADES';
  selected: CandidateResult | null;
  strictCandidateCount: number;
} {
  const strict = candidates
    .filter((candidate) => isStrictPositiveTrain(candidate.run, minTrainTrades))
    .sort(compareCandidates);
  if (strict.length > 0) {
    return {
      status: 'STRICT_POSITIVE_TRAIN',
      selected: strict[0]!,
      strictCandidateCount: strict.length,
    };
  }
  const diagnostic = candidates
    .filter((candidate) => candidate.run.trades.length > 0)
    .sort(compareCandidates);
  if (diagnostic.length > 0) {
    return {
      status: 'DIAGNOSTIC_ONLY_NON_POSITIVE_TRAIN',
      selected: diagnostic[0]!,
      strictCandidateCount: 0,
    };
  }
  return { status: 'NO_TRAIN_TRADES', selected: null, strictCandidateCount: 0 };
}

function runCandidate(input: {
  streams: Map<string, BasisBook[]>;
  base: string;
  spec: BasisMarketSpec;
  ledger: BasisLedger;
  window: { startAt: number; endAt: number };
  params: BasisStrategyParams;
  latencyMs: number;
  maxAgeMs: number;
  maxSkewMs: number;
  intervalMs: number;
}): BasisReplayResult {
  return replayBasisStrategy({
    spotBooks: input.streams.get(`${input.base}/USDT`) ?? [],
    perpBooks: input.streams.get(`${input.base}/USDT:USDT`) ?? [],
    spec: input.spec,
    params: input.params,
    ledger: input.ledger,
    startAt: input.window.startAt,
    endAt: input.window.endAt,
    latencyMs: input.latencyMs,
    maxAgeMs: input.maxAgeMs,
    maxSkewMs: input.maxSkewMs,
    intervalMs: input.intervalMs,
    sideMode: 'both',
    collectEquityCurve: false,
  });
}

function runFullWindow(input: {
  streams: Map<string, BasisBook[]>;
  base: string;
  spec: BasisMarketSpec;
  ledger: BasisLedger;
  window: { startAt: number; endAt: number };
  params: BasisStrategyParams;
  latencyMs: number;
  maxAgeMs: number;
  maxSkewMs: number;
  intervalMs: number;
}): { run: BasisReplayResult; buyHold: BasisBuyHoldResult } {
  const spotBooks = input.streams.get(`${input.base}/USDT`) ?? [];
  const perpBooks = input.streams.get(`${input.base}/USDT:USDT`) ?? [];
  const run = replayBasisStrategy({
    spotBooks,
    perpBooks,
    spec: input.spec,
    params: input.params,
    ledger: input.ledger,
    startAt: input.window.startAt,
    endAt: input.window.endAt,
    latencyMs: input.latencyMs,
    maxAgeMs: input.maxAgeMs,
    maxSkewMs: input.maxSkewMs,
    intervalMs: input.intervalMs,
    sideMode: 'both',
    collectEquityCurve: true,
  });
  const buyHold = runBuyHold({
    spotBooks,
    spec: input.spec,
    ledger: input.ledger,
    startAt: input.window.startAt,
    endAt: input.window.endAt,
    maxAgeMs: input.maxAgeMs,
    intervalMs: input.intervalMs,
  });
  return { run, buyHold };
}
function bookUnitEvidence(
  perpBooks: readonly BasisBook[],
  spec: BasisMarketSpec,
  startAt: number,
  maxAgeMs: number,
): Record<string, unknown> | null {
  const book =
    bookAtOrBefore(perpBooks, startAt, maxAgeMs) ??
    bookAtOrAfter(perpBooks, startAt, Math.max(30_000, maxAgeMs));
  if (!book) return null;
  const bid = book.bids[0];
  const ask = book.asks[0];
  return {
    bookAt: book.at,
    bookAtIso: iso(book.at),
    perpAmountUnit: 'contract',
    contractSize: spec.perpContractSize.toFixed(),
    rawBidContracts: bid?.amount.toFixed() ?? null,
    normalizedBidBase: bid ? bid.amount.mul(spec.perpContractSize).toFixed() : null,
    normalizedBidNotionalUsd: bid
      ? bid.amount.mul(spec.perpContractSize).mul(bid.price).toFixed()
      : null,
    rawAskContracts: ask?.amount.toFixed() ?? null,
    normalizedAskBase: ask ? ask.amount.mul(spec.perpContractSize).toFixed() : null,
    normalizedAskNotionalUsd: ask
      ? ask.amount.mul(spec.perpContractSize).mul(ask.price).toFixed()
      : null,
  };
}

function analyzeBase(input: {
  data: LoadedData;
  base: string;
  dataDir: string;
  latencyMs: number;
  maxAgeMs: number;
  maxSkewMs: number;
  intervalMs: number;
  trainFraction: number;
  minDataMs: number;
  minSplitMs: number;
  minRoundTrips: number;
  minTrainTrades: number;
  initialCapitalUsd: Decimal;
  initialInventoryUsd: Decimal;
  targetNotionalUsd: Decimal;
  entryGrid: readonly Decimal[];
  exitGrid: readonly Decimal[];
  stopGrid: readonly Decimal[];
  holdGrid: readonly number[];
  maxCurvePoints: number;
}): Record<string, unknown> {
  const spotSymbol = `${input.base}/USDT`;
  const perpSymbol = `${input.base}/USDT:USDT`;
  const spotBooks = input.data.streams.get(spotSymbol) ?? [];
  const perpBooks = input.data.streams.get(perpSymbol) ?? [];
  if (spotBooks.length === 0 || perpBooks.length === 0) {
    return {
      base: input.base,
      status: 'BLOCKED',
      reasons: ['missing_spot_or_perp_stream'],
      data: { spotRows: spotBooks.length, perpRows: perpBooks.length },
    };
  }
  let spec: BasisMarketSpec;
  try {
    const documentPath = resolve(input.dataDir, 'raw', 'gateio', `${input.base}.json`);
    const document = JSON.parse(readFileSync(documentPath, 'utf8')) as DatasetDocument;
    if (!document.spec) throw new Error('metadata_missing_spec');
    spec = buildMarketSpec(document.spec);
  } catch (error) {
    return {
      base: input.base,
      status: 'BLOCKED',
      reasons: [error instanceof Error ? error.message : String(error)],
      data: { spotRows: spotBooks.length, perpRows: perpBooks.length },
    };
  }
  const startAt = Math.max(spotBooks[0]!.at, perpBooks[0]!.at);
  const endAt = Math.min(spotBooks[spotBooks.length - 1]!.at, perpBooks[perpBooks.length - 1]!.at);
  const durationMs = endAt - startAt;
  const spotStats = streamStats(spotBooks);
  const perpStats = streamStats(perpBooks);
  const dataSummary = {
    dbRowsRead: input.data.rowsRead,
    invalidRows: input.data.invalidRows,
    integrityCheck: input.data.integrity,
    snapshotEnd: input.data.snapshotEnd,
    snapshotEndIso: iso(input.data.snapshotEnd),
    spot: {
      rows: spotStats.rows,
      firstAt: spotStats.firstAt,
      firstAtIso: iso(spotStats.firstAt),
      lastAt: spotStats.lastAt,
      lastAtIso: iso(spotStats.lastAt),
      maxGapMs: spotStats.maxGapMs,
    },
    perp: {
      rows: perpStats.rows,
      firstAt: perpStats.firstAt,
      firstAtIso: iso(perpStats.firstAt),
      lastAt: perpStats.lastAt,
      lastAtIso: iso(perpStats.lastAt),
      maxGapMs: perpStats.maxGapMs,
    },
    commonStartAt: startAt,
    commonStartAtIso: iso(startAt),
    commonEndAt: endAt,
    commonEndAtIso: iso(endAt),
    durationMs,
    durationMinutes: durationMs / 60_000,
  };
  if (input.data.invalidRows > 0) {
    return {
      base: input.base,
      status: 'BLOCKED',
      reasons: ['invalid_book_rows'],
      data: dataSummary,
    };
  }
  if (input.data.integrity !== 'ok') {
    return {
      base: input.base,
      status: 'BLOCKED',
      reasons: [`sqlite_integrity_${input.data.integrity}`],
      data: dataSummary,
    };
  }
  if (!Number.isFinite(durationMs) || durationMs < input.minDataMs) {
    return {
      base: input.base,
      status: 'BLOCKED',
      reasons: ['data_duration_below_minimum'],
      data: dataSummary,
    };
  }
  const cutoffAt = startAt + Math.floor(durationMs * input.trainFraction);
  const trainWindow = { startAt, endAt: cutoffAt };
  const testWindow = { startAt: cutoffAt, endAt };
  const continuousWindow = { startAt, endAt };
  function seedFor(window: { startAt: number; endAt: number }): ReturnType<typeof seedWindow> {
    return seedWindow({
      streams: input.data.streams,
      base: input.base,
      spec,
      startAt: window.startAt,
      maxAgeMs: input.maxAgeMs,
      initialCapitalUsd: input.initialCapitalUsd,
      initialInventoryUsd: input.initialInventoryUsd,
    });
  }
  const trainSeed = seedFor(trainWindow);
  const testSeed = seedFor(testWindow);
  const continuousSeed = seedFor(continuousWindow);
  const trainSeedFailure = seedFailure(trainSeed);
  const testSeedFailure = seedFailure(testSeed);
  const continuousSeedFailure = seedFailure(continuousSeed);
  if (trainSeedFailure !== null || testSeedFailure !== null || continuousSeedFailure !== null) {
    return {
      base: input.base,
      status: 'BLOCKED',
      reasons: [
        trainSeedFailure === null ? null : `train_${trainSeedFailure}`,
        testSeedFailure === null ? null : `test_${testSeedFailure}`,
        continuousSeedFailure === null ? null : `continuous_${continuousSeedFailure}`,
      ].filter((reason): reason is string => reason !== null),
      data: dataSummary,
    };
  }
  const trainSeedValue = seedValue(trainSeed);
  const testSeedValue = seedValue(testSeed);
  const continuousSeedValue = seedValue(continuousSeed);
  const basePayload = {
    base: input.base,
    status: 'EVALUATED',
    data: dataSummary,
    spec: {
      spotSymbol,
      perpSymbol,
      spotAmountStep: spec.spotAmountStep.toFixed(),
      spotMinAmount: spec.spotMinAmount.toFixed(),
      spotMinCostUsd: spec.spotMinCostUsd.toFixed(),
      perpAmountStep: spec.perpAmountStep.toFixed(),
      perpMinAmount: spec.perpMinAmount.toFixed(),
      perpMinCostUsd: spec.perpMinCostUsd?.toFixed() ?? null,
      perpAmountUnit: 'contract',
      perpContractSize: spec.perpContractSize.toFixed(),
      spotTakerBps: spec.spotTakerBps.toFixed(),
      perpTakerBps: spec.perpTakerBps.toFixed(),
      roundTripTakerFeeBps: spec.spotTakerBps
        .plus(spec.perpTakerBps)
        .mul(2)
        .toFixed(),
      matchedBaseStep: matchedBaseStep(spec).toFixed(),
    },
    bookUnitEvidence: bookUnitEvidence(perpBooks, spec, startAt, input.maxAgeMs),
    split: {
      trainFraction: input.trainFraction,
      train: { startAt, endAt: cutoffAt, startAtIso: iso(startAt), endAtIso: iso(cutoffAt) },
      test: {
        startAt: cutoffAt,
        endAt,
        startAtIso: iso(cutoffAt),
        endAtIso: iso(endAt),
      },
      continuous: { startAt, endAt, startAtIso: iso(startAt), endAtIso: iso(endAt) },
    },
    seeds: {
      train: {
        bookAt: trainSeedValue.bookAt,
        bookAtIso: iso(trainSeedValue.bookAt),
        cashUsd: trainSeedValue.ledger.usdt.toFixed(),
        spotBase: trainSeedValue.ledger.spotBase.toFixed(),
      },
      test: {
        bookAt: testSeedValue.bookAt,
        bookAtIso: iso(testSeedValue.bookAt),
        cashUsd: testSeedValue.ledger.usdt.toFixed(),
        spotBase: testSeedValue.ledger.spotBase.toFixed(),
      },
      continuous: {
        bookAt: continuousSeedValue.bookAt,
        bookAtIso: iso(continuousSeedValue.bookAt),
        cashUsd: continuousSeedValue.ledger.usdt.toFixed(),
        spotBase: continuousSeedValue.ledger.spotBase.toFixed(),
      },
    },
  };
  const params = candidateParams(
    input.entryGrid,
    input.exitGrid,
    input.stopGrid,
    input.holdGrid,
    input.targetNotionalUsd,
  );
  const candidates: CandidateResult[] = [];
  for (const candidate of params) {
    candidates.push({
      params: candidate,
      run: runCandidate({
        streams: input.data.streams,
        base: input.base,
        spec,
        ledger: trainSeedValue.ledger,
        window: trainWindow,
        params: candidate,
        latencyMs: input.latencyMs,
        maxAgeMs: input.maxAgeMs,
        maxSkewMs: input.maxSkewMs,
        intervalMs: input.intervalMs,
      }),
    });
  }
  const selection = selectTrainingCandidate(candidates, input.minTrainTrades);
  const candidateTop = candidates
    .filter((candidate) => candidate.run.trades.length > 0)
    .sort(compareCandidates)
    .slice(0, 10)
    .map((candidate) => ({
      params: paramsJson(candidate.params),
      roundTrips: candidate.run.trades.length,
      directionCounts: candidate.run.directionCounts,
      tradeNetPnlUsd: realizedTradeNetUsd(candidate.run).toFixed(),
      strategyPnlUsd: candidate.run.strategyPnlUsd?.toFixed() ?? null,
      maxDrawdownUsd: candidate.run.maxDrawdownUsd.toFixed(),
      unknownEventCount: candidate.run.unknownEventCount,
      allTradesPositive: candidate.run.trades.every((trade) => trade.netPnlUsd.gt(0)),
    }));
  const fallbackDiagnosticParams: BasisStrategyParams = {
    entryBps: new Decimal(0),
    exitBps: new Decimal(0),
    stopLossBps: new Decimal(160),
    maxHoldMs: 300_000,
    targetNotionalUsd: input.targetNotionalUsd,
  };
  const selectedParams = selection.selected?.params ?? fallbackDiagnosticParams;
  const trainFull = runFullWindow({
    streams: input.data.streams,
    base: input.base,
    spec,
    ledger: trainSeedValue.ledger,
    window: trainWindow,
    params: selectedParams,
    latencyMs: input.latencyMs,
    maxAgeMs: input.maxAgeMs,
    maxSkewMs: input.maxSkewMs,
    intervalMs: input.intervalMs,
  });
  const testFull = runFullWindow({
    streams: input.data.streams,
    base: input.base,
    spec,
    ledger: testSeedValue.ledger,
    window: testWindow,
    params: selectedParams,
    latencyMs: input.latencyMs,
    maxAgeMs: input.maxAgeMs,
    maxSkewMs: input.maxSkewMs,
    intervalMs: input.intervalMs,
  });
  const continuousFull = runFullWindow({
    streams: input.data.streams,
    base: input.base,
    spec,
    ledger: continuousSeedValue.ledger,
    window: continuousWindow,
    params: selectedParams,
    latencyMs: input.latencyMs,
    maxAgeMs: input.maxAgeMs,
    maxSkewMs: input.maxSkewMs,
    intervalMs: input.intervalMs,
  });
  const assessedStrict: BasisStrictResult = assessBasisStrict({
    train: { run: trainFull.run, buyHold: trainFull.buyHold },
    test: { run: testFull.run, buyHold: testFull.buyHold },
    continuous: { run: continuousFull.run, buyHold: continuousFull.buyHold },
    minSplitDurationMs: input.minSplitMs,
    minRoundTrips: input.minRoundTrips,
  });
  const strict: BasisStrictResult =
    selection.selected === null
      ? {
          strictPass: false,
          checks: assessedStrict.checks,
          reasons: ['NO_TRAIN_TRADES', ...assessedStrict.reasons],
        }
      : assessedStrict;
  return {
    ...basePayload,
    status: strict.strictPass ? 'PASS' : 'FAIL',
    selection: {
      status: selection.status,
      selectedFromTrainOnly: true,
      diagnosticOnly: selection.selected === null,
      strictCandidateCount: selection.strictCandidateCount,
      candidatesEvaluated: candidates.length,
      candidateTop,
      params: paramsJson(selectedParams),
      trainDiagnostic:
        selection.selected === null ? null : summarizeRun(selection.selected.run, 500),
    },
    train: summarizeRun(trainFull.run, input.maxCurvePoints),
    test: summarizeRun(testFull.run, input.maxCurvePoints),
    continuous: summarizeRun(continuousFull.run, input.maxCurvePoints),
    buyHold: {
      train: summarizeBuyHold(trainFull.buyHold, input.maxCurvePoints),
      test: summarizeBuyHold(testFull.buyHold, input.maxCurvePoints),
      continuous: summarizeBuyHold(continuousFull.buyHold, input.maxCurvePoints),
    },
    strict: {
      strictPass: strict.strictPass,
      status: strict.strictPass ? 'PASS' : 'FAIL',
      checks: strict.checks,
      reasons: strict.reasons,
    },
  };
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

function main(): void {
  const dbPath = resolve(arg('--db', 'data/ticks/strict-g/basis.sqlite'));
  const dataDir = resolve(arg('--data-dir', 'data/backtests/strict-c-expanded'));
  const bases = arg('--bases', 'AKE,ARIA')
    .split(',')
    .map((value) => value.trim().toUpperCase())
    .filter(Boolean);
  const latencyMs = numberArg('--latency-ms', 250);
  const maxAgeMs = numberArg('--max-age-ms', 5_000);
  const maxSkewMs = numberArg('--max-skew-ms', 1_000);
  const intervalMs = numberArg('--interval-ms', 250);
  const trainFraction = numberArg('--train-fraction', 0.5);
  if (!(trainFraction > 0 && trainFraction < 1)) throw new Error('train-fraction must be in (0,1)');
  const minDataMs = numberArg('--min-data-ms', 3_600_000);
  const minSplitMs = numberArg('--min-split-ms', 1_800_000);
  const minRoundTrips = numberArg('--min-round-trips', 50);
  const minTrainTrades = numberArg('--min-train-trades', 1);
  const initialCapitalUsd = decimalArg('--initial-capital-usd', '100');
  const initialInventoryUsd = decimalArg('--initial-inventory-usd', '50');
  const targetNotionalUsd = decimalArg('--notional-usd', '30');
  const entryGrid = decimalListArg('--entry-bps', '0,10,20,35,55,80');
  const exitGrid = decimalListArg('--exit-bps', '-10,0,10');
  const stopGrid = decimalListArg('--stop-bps', '40,80,160');
  const holdGrid = numberListArg('--max-hold-ms', '300000,900000');
  const maxCurvePoints = numberArg('--max-curve-points', 5_000);
  const outPath = resolve(arg('--out', 'data/backtests/strict-g/basis-lifecycle.json'));

  const data = loadData(dbPath);
  const assets = bases.map((base) =>
    analyzeBase({
      data,
      base,
      dataDir,
      latencyMs,
      maxAgeMs,
      maxSkewMs,
      intervalMs,
      trainFraction,
      minDataMs,
      minSplitMs,
      minRoundTrips,
      minTrainTrades,
      initialCapitalUsd,
      initialInventoryUsd,
      targetNotionalUsd,
      entryGrid,
      exitGrid,
      stopGrid,
      holdGrid,
      maxCurvePoints,
    }),
  );
  const payload = {
    schemaVersion: 2,
    generatedAt: new Date().toISOString(),
    researchOnly: true,
    simulationOnly: true,
    liveOrders: false,
    db: dbPath,
    data: {
      rowsRead: data.rowsRead,
      invalidRows: data.invalidRows,
      integrity: data.integrity,
      snapshotEnd: data.snapshotEnd,
      snapshotEndIso: iso(data.snapshotEnd),
    },
    engine: {
      execution: 'taker walk of received L2 books at decision time + 250ms latency',
      unitModel:
        'Gate perpetual raw order-book amounts are contracts; base quantity = contracts * contractSize. Spot order-book amounts are base coins.',
      ledger:
        'single USDT cash ledger plus spot base inventory and signed perp base position; four legs per round trip; fees charged per leg; inventory non-negative; terminal full-depth liquidation',
      exitPolicy:
        'convergence of executable close basis, stop-loss on full-depth liquidation PnL, max holding time, or forced end-of-data liquidation; never a fixed 500ms reversal',
      selection: `chronological ${(trainFraction * 100).toFixed(1)}% train; parameters selected only on train; test and continuous runs use frozen parameters`,
      feeModel: 'metadata taker bps applied to every spot and perpetual leg',
      fundingModel: 'not included; strict positive result therefore cannot rely on funding income',
    },
    acceptance: {
      minDataMs,
      minSplitMs,
      minRoundTripsPerSplit: minRoundTrips,
      minTrainTrades,
      requirements: [
        'train/test/continuous duration >= minSplitMs',
        'train/test/continuous completed four-leg round trips >= minRoundTripsPerSplit',
        'both carry and reverse directions present in train/test/continuous',
        'zero UNKNOWN execution/valuation events',
        'non-negative USDT, spot inventory and perp position',
        'complete full-depth terminal liquidation',
        'strictly positive strategy PnL',
        'every closed trade strictly positive',
        'strategy PnL > same-inventory buy-hold PnL',
      ],
      note: 'Any failed check makes strictPass=false. UNKNOWN is never treated as zero or success.',
    },
    assets,
  };
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(jsonSafe(payload), null, 2)}\n`, 'utf8');
  const summary = assets.map((asset) => {
    const selection = asset.selection as { status?: string } | undefined;
    const strict = asset.strict as { strictPass?: boolean; reasons?: string[] } | undefined;
    const train = asset.train as { roundTrips?: number; strategyPnlUsd?: string | null } | null;
    const test = asset.test as { roundTrips?: number; strategyPnlUsd?: string | null } | null;
    return {
      base: asset.base,
      status: asset.status,
      selectionStatus: selection?.status ?? null,
      strictPass: strict?.strictPass ?? false,
      reasons: strict?.reasons ?? asset.reasons ?? null,
      trainRoundTrips: train?.roundTrips ?? null,
      trainStrategyPnlUsd: train?.strategyPnlUsd ?? null,
      testRoundTrips: test?.roundTrips ?? null,
      testStrategyPnlUsd: test?.strategyPnlUsd ?? null,
    };
  });
  console.log(
    JSON.stringify({
      outPath,
      snapshotEnd: data.snapshotEnd,
      snapshotEndIso: iso(data.snapshotEnd),
      assets: summary,
    }),
  );
}

main();
