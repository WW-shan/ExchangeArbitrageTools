import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Decimal, type MarketMetadata } from '@arb/core';
import {
  DEFAULT_QUEUE_PARAMETERS,
  QUEUE_MODELS,
  buildLedgerCurve,
  makerMarketKey,
  marketConstraintsFromMetadata,
  parseMarketMetadataBundle,
  runMakerQueueBacktest,
  type MakerQueueData,
  type QueueModel,
  type TimeWindow,
  type VenueFees,
} from './lib/maker-queue.js';
import {
  buildSplitPreseed,
  finalizeSplit,
  loadTwoWayMarketData,
  queueDiagnostics,
  type CandidateEligibility,
  type EligibleMarket,
  type FinalizedSplit,
  type SplitPreseed,
  type TwoWaySourceSpec,
  type VenueCoverage,
} from './ds-group-o-lib.js';

const ZERO = new Decimal(0);
const TRAIN_FRACTION = 0.7;
const ORDER_INTERVAL_MS = 30_000;
const ORDER_TTL_MS = 30_000;
const HEDGE_LATENCY_MS = 250;
const MAX_REFERENCE_AGE_MS = 2_000;
const MAX_CROSS_VENUE_GAP_MS = 1_000;
const MAX_EVENT_GAP_MS = 10_000;
const BOOK_DEPTH = 10;
const SEED = 1;
const NAV_USD_PER_VENUE = '10';
const VALUATION_TAIL_MS = 90_000;
const ACCOUNT_FEE_ASSUMPTION_BPS: Record<string, { maker: string; taker: string }> = {
  gateio: { maker: '2.97', taker: '2.97' },
  bitget: { maker: '2', taker: '2' },
};
const PARAM_GRID = [
  { notionalUsd: '3', minSignalBps: '0' },
  { notionalUsd: '3', minSignalBps: '1' },
  { notionalUsd: '3', minSignalBps: '2' },
  { notionalUsd: '3', minSignalBps: '5' },
  { notionalUsd: '5', minSignalBps: '0' },
  { notionalUsd: '5', minSignalBps: '1' },
  { notionalUsd: '5', minSignalBps: '2' },
  { notionalUsd: '5', minSignalBps: '5' },
  { notionalUsd: '10', minSignalBps: '0' },
  { notionalUsd: '10', minSignalBps: '1' },
  { notionalUsd: '10', minSignalBps: '2' },
  { notionalUsd: '10', minSignalBps: '5' },
] as const;

interface ComboResult {
  notionalUsd: string;
  minSignalBps: string;
  windows: { cutoffAt: number; train: TimeWindow; test: TimeWindow };
  train: FinalizedSplit;
  test: FinalizedSplit;
  raw: ReturnType<typeof runMakerQueueBacktest>;
}

interface MarketRun {
  meta: EligibleMarket;
  data: MakerQueueData;
  health: ReturnType<typeof loadTwoWayMarketData>['health'];
  windows: { cutoffAt: number; train: TimeWindow; test: TimeWindow };
  preseed: Record<'train' | 'test', SplitPreseed>;
  combos: ComboResult[];
  selected: ComboResult;
  selectedModels: Record<QueueModel, { train: FinalizedSplit; test: FinalizedSplit }>;
  strictPass: boolean;
  strictReasons: string[];
}

function optionValue(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index < 0) return undefined;
  const value = args[index + 1];
  if (value === undefined || value.startsWith('--')) throw new Error(`${name} requires a value`);
  return value;
}

function stringArg(args: readonly string[], name: string, fallback: string): string {
  return optionValue(args, name) ?? fallback;
}

function integerArg(args: readonly string[], name: string, fallback: number): number {
  const raw = optionValue(args, name);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) throw new Error(`${name} must be a positive integer`);
  return value;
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

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, '')) as unknown;
}

function parseVenueFees(venueId: string): VenueFees {
  const assumed = ACCOUNT_FEE_ASSUMPTION_BPS[venueId];
  if (assumed === undefined) throw new Error(`no account fee assumption for ${venueId}`);
  return { makerBps: new Decimal(assumed.maker), takerBps: new Decimal(assumed.taker) };
}

function candidateBases(source: TwoWaySourceSpec): string[] {
  if (source.bases !== 'all')
    return [...source.bases].map((base) => base.trim().toUpperCase()).filter(Boolean);
  const database = new DatabaseSync(source.path, { readOnly: true, timeout: 10_000 });
  try {
    const rows = database
      .prepare('SELECT base FROM two_way_candidates ORDER BY base')
      .all() as Array<{ base: string }>;
    return rows.map((row) => String(row.base).trim().toUpperCase()).filter(Boolean);
  } finally {
    database.close();
  }
}

function discoverCandidates(input: {
  source: TwoWaySourceSpec;
  metadata: ReadonlyMap<string, MarketMetadata>;
}): CandidateEligibility[] {
  const database = new DatabaseSync(input.source.path, { readOnly: true, timeout: 10_000 });
  try {
    database.exec('PRAGMA query_only = ON');
    database.exec('BEGIN');
    const bases = candidateBases(input.source);
    const rows: Array<{ base: string; quote: string; venues_json: string }> = [];
    for (const base of bases) {
      const row = database
        .prepare('SELECT base, quote, venues_json FROM two_way_candidates WHERE base = ? LIMIT 1')
        .get(base) as { base: string; quote: string; venues_json: string } | undefined;
      if (row !== undefined) rows.push(row);
    }
    const bookStatement = database.prepare(
      'SELECT COUNT(*) AS n FROM two_way_books WHERE venue_id = ? AND exchange_symbol = ? AND received_at <= ?',
    );
    const tradeStatement = database.prepare(
      `SELECT COUNT(*) AS n,
              SUM(CASE WHEN aggressor_side = 'buy' THEN 1 ELSE 0 END) AS buys,
              SUM(CASE WHEN aggressor_side = 'sell' THEN 1 ELSE 0 END) AS sells
       FROM public_trades WHERE venue_id = ? AND exchange_symbol = ? AND local_received_at <= ?`,
    );
    const watchStatement = database.prepare(
      `SELECT COUNT(*) AS n FROM public_trade_stream_events
       WHERE event = 'watch_started' AND venue_id = ? AND exchange_symbol = ? AND observed_at <= ?`,
    );
    const result: CandidateEligibility[] = [];
    for (const row of rows) {
      const symbol = `${String(row.base).toUpperCase()}/${String(row.quote).toUpperCase()}`;
      const rawVenues = JSON.parse(row.venues_json) as Array<{ venueId?: unknown }>;
      const candidateVenues = [
        ...new Set(
          rawVenues.map((entry) => String(entry.venueId ?? '').toLowerCase()).filter(Boolean),
        ),
      ];
      const coverage: VenueCoverage[] = candidateVenues.map((venueId) => {
        const books = Number(
          (bookStatement.get(venueId, symbol, input.source.cutoffAt) as { n: number }).n,
        );
        const tradeRow = tradeStatement.get(venueId, symbol, input.source.cutoffAt) as {
          n: number;
          buys: number | null;
          sells: number | null;
        };
        return {
          venueId,
          bookRows: books,
          tradeRows: Number(tradeRow.n),
          buyTrades: Number(tradeRow.buys ?? 0),
          sellTrades: Number(tradeRow.sells ?? 0),
          watched:
            Number(
              (watchStatement.get(venueId, symbol, input.source.cutoffAt) as { n: number }).n,
            ) > 0,
        };
      });
      const allowed = coverage.filter(
        (entry) =>
          input.source.allowedVenues.includes(entry.venueId) &&
          entry.bookRows > 0 &&
          entry.tradeRows > 0 &&
          input.metadata.has(makerMarketKey(entry.venueId, symbol)),
      );
      let makerVenue: VenueCoverage | null = null;
      let hedgeVenue: VenueCoverage | null = null;
      if (allowed.length >= 2) {
        const sorted = [...allowed].sort(
          (left, right) => left.tradeRows - right.tradeRows || left.bookRows - right.bookRows,
        );
        makerVenue = sorted[0]!;
        hedgeVenue = sorted[1]!;
      }
      const hasMetadataGap = coverage.some(
        (entry) =>
          entry.bookRows > 0 &&
          input.source.allowedVenues.includes(entry.venueId) &&
          !input.metadata.has(makerMarketKey(entry.venueId, symbol)),
      );
      result.push({
        sourceId: input.source.id,
        base: String(row.base).toUpperCase(),
        quote: String(row.quote).toUpperCase(),
        candidateVenues,
        venueCoverage: coverage,
        selectedMakerVenue: makerVenue?.venueId ?? null,
        selectedHedgeVenue: hedgeVenue?.venueId ?? null,
        eligible: makerVenue !== null && hedgeVenue !== null,
        reason:
          makerVenue !== null && hedgeVenue !== null
            ? null
            : hasMetadataGap
              ? 'missing_market_metadata_for_candidate_venue'
              : 'no_two_allowed_venues_with_books_and_public_trades',
      });
    }
    database.exec('COMMIT');
    return result.sort(
      (left, right) =>
        left.sourceId.localeCompare(right.sourceId) || left.base.localeCompare(right.base),
    );
  } finally {
    database.close();
  }
}

function marketFromCandidate(
  source: TwoWaySourceSpec,
  candidate: CandidateEligibility,
  metadata: ReadonlyMap<string, MarketMetadata>,
): EligibleMarket {
  if (candidate.selectedMakerVenue === null || candidate.selectedHedgeVenue === null) {
    throw new Error(`${candidate.base}: candidate is not eligible`);
  }
  const symbol = `${candidate.base}/${candidate.quote}`;
  const makerMetadata = metadata.get(makerMarketKey(candidate.selectedMakerVenue, symbol));
  const hedgeMetadata = metadata.get(makerMarketKey(candidate.selectedHedgeVenue, symbol));
  if (makerMetadata === undefined || hedgeMetadata === undefined) {
    throw new Error(`${candidate.base}: metadata disappeared after eligibility check`);
  }
  return {
    id: `${source.id}:${candidate.base}`,
    sourceId: source.id,
    sourcePath: resolve(source.path),
    cutoffAt: source.cutoffAt,
    base: candidate.base,
    symbol,
    makerVenueId: candidate.selectedMakerVenue,
    hedgeVenueId: candidate.selectedHedgeVenue,
    makerFees: parseVenueFees(candidate.selectedMakerVenue),
    hedgeFees: parseVenueFees(candidate.selectedHedgeVenue),
    makerConstraints: marketConstraintsFromMetadata(makerMetadata),
    hedgeConstraints: marketConstraintsFromMetadata(hedgeMetadata),
    coverage: candidate.venueCoverage,
  };
}

function runCombo(input: {
  meta: EligibleMarket;
  data: MakerQueueData;
  windows: { cutoffAt: number; train: TimeWindow; test: TimeWindow };
  preseed: Record<'train' | 'test', SplitPreseed>;
  notionalUsd: string;
  minSignalBps: string;
}): ComboResult {
  const makerKey = makerMarketKey(input.meta.makerVenueId, input.meta.symbol);
  const hedgeKey = makerMarketKey(input.meta.hedgeVenueId, input.meta.symbol);
  const run = runMakerQueueBacktest({
    data: input.data,
    makerVenueId: input.meta.makerVenueId,
    referenceVenueId: input.meta.hedgeVenueId,
    symbols: [input.meta.symbol],
    makerConstraints: new Map([[makerKey, input.meta.makerConstraints]]),
    referenceConstraints: new Map([[hedgeKey, input.meta.hedgeConstraints]]),
    makerFees: new Map([[makerKey, input.meta.makerFees]]),
    referenceFees: new Map([[hedgeKey, input.meta.hedgeFees]]),
    trainFraction: TRAIN_FRACTION,
    orderIntervalMs: ORDER_INTERVAL_MS,
    orderTtlMs: ORDER_TTL_MS,
    notionalUsd: new Decimal(input.notionalUsd),
    minSignalBps: new Decimal(input.minSignalBps),
    maxReferenceAgeMs: MAX_REFERENCE_AGE_MS,
    maxCrossVenueGapMs: MAX_CROSS_VENUE_GAP_MS,
    maxEventGapMs: MAX_EVENT_GAP_MS,
    extraSlippageBps: ZERO,
    queueParameters: DEFAULT_QUEUE_PARAMETERS,
    seed: SEED,
    hedgeLatencyMs: HEDGE_LATENCY_MS,
    initialCapitalUsd: input.preseed.train.initialNavUsd,
    windows: input.windows,
  });
  const risk = run.twoLeg.risk_averse;
  if (risk === undefined) throw new Error('risk_averse result missing');
  return {
    notionalUsd: input.notionalUsd,
    minSignalBps: input.minSignalBps,
    windows: run.windows,
    train: finalizeSplit({
      ledger: risk.train.ledger,
      data: input.data,
      window: run.windows.train,
      preseed: input.preseed.train,
      maxBookAgeMs: MAX_REFERENCE_AGE_MS,
    }),
    test: finalizeSplit({
      ledger: risk.test.ledger,
      data: input.data,
      window: run.windows.test,
      preseed: input.preseed.test,
      maxBookAgeMs: MAX_REFERENCE_AGE_MS,
    }),
    raw: run,
  };
}

function isPositive(value: Decimal | null): boolean {
  return value !== null && value.gt(0);
}

function comboEligible(combo: ComboResult): boolean {
  return (
    isPositive(combo.train.summary.netPnlUsd) &&
    isPositive(combo.train.summary.netVsBuyHoldUsd) &&
    combo.train.summary.unknownOrders === 0 &&
    combo.train.summary.unknownPnlOrders === 0 &&
    combo.train.inventoryBenchmark.status === 'OK'
  );
}

function pickSelected(combos: readonly ComboResult[]): ComboResult {
  if (combos.length === 0) throw new Error('cannot select from empty combos');
  return [...combos].sort((left, right) => {
    const leftEligible = comboEligible(left) ? 1 : 0;
    const rightEligible = comboEligible(right) ? 1 : 0;
    if (leftEligible !== rightEligible) return rightEligible - leftEligible;
    const leftAlpha = left.train.summary.netVsBuyHoldUsd?.toNumber() ?? Number.NEGATIVE_INFINITY;
    const rightAlpha = right.train.summary.netVsBuyHoldUsd?.toNumber() ?? Number.NEGATIVE_INFINITY;
    if (leftAlpha !== rightAlpha) return rightAlpha - leftAlpha;
    const leftNet = left.train.summary.netPnlUsd?.toNumber() ?? Number.NEGATIVE_INFINITY;
    const rightNet = right.train.summary.netPnlUsd?.toNumber() ?? Number.NEGATIVE_INFINITY;
    if (leftNet !== rightNet) return rightNet - leftNet;
    const leftNotional = Number(left.notionalUsd);
    const rightNotional = Number(right.notionalUsd);
    if (leftNotional !== rightNotional) return leftNotional - rightNotional;
    return Number(left.minSignalBps) - Number(right.minSignalBps);
  })[0]!;
}

function minimumNonNegative(values: Record<string, Decimal>): boolean {
  return Object.values(values).every((value) => value.gte(0));
}

function strictReasons(market: Omit<MarketRun, 'strictPass' | 'strictReasons'>): string[] {
  const reasons: string[] = [];
  const train = market.selected.train;
  const test = market.selected.test;
  if (!comboEligible(market.selected)) reasons.push('TRAIN_NOT_POSITIVE_ALPHA');
  if (train.summary.unknownOrders !== 0 || train.summary.unknownPnlOrders !== 0)
    reasons.push('TRAIN_UNKNOWN');
  if (test.summary.unknownOrders !== 0 || test.summary.unknownPnlOrders !== 0)
    reasons.push('TEST_UNKNOWN');
  if (train.inventoryBenchmark.status !== 'OK') reasons.push('TRAIN_INVENTORY_UNKNOWN');
  if (test.inventoryBenchmark.status !== 'OK') reasons.push('TEST_INVENTORY_UNKNOWN');
  if (
    !minimumNonNegative(train.inventoryAudit.minimumCashByMarket) ||
    !minimumNonNegative(train.inventoryAudit.minimumBaseByMarket)
  ) {
    reasons.push('TRAIN_NEGATIVE_BALANCE');
  }
  if (
    !minimumNonNegative(test.inventoryAudit.minimumCashByMarket) ||
    !minimumNonNegative(test.inventoryAudit.minimumBaseByMarket)
  ) {
    reasons.push('TEST_NEGATIVE_BALANCE');
  }
  if (train.summary.filledOrders < 50) reasons.push('TRAIN_FILL_SAMPLE_BELOW_50');
  if (test.summary.filledOrders < 50) reasons.push('TEST_FILL_SAMPLE_BELOW_50');
  if (market.windows.train.end - market.windows.train.start < 30 * 60_000) {
    reasons.push('TRAIN_DURATION_BELOW_30M');
  }
  if (market.windows.test.end - market.windows.test.start < 30 * 60_000) {
    reasons.push('TEST_DURATION_BELOW_30M');
  }
  if (!isPositive(test.summary.netPnlUsd)) reasons.push('TEST_ABSOLUTE_NET_NOT_POSITIVE');
  if (!isPositive(test.summary.netVsBuyHoldUsd)) reasons.push('TEST_DOES_NOT_BEAT_BUY_HOLD');
  if (test.summary.filledOrders === 0) reasons.push('TEST_NO_FILLS');
  return [...new Set(reasons)];
}

function runMarket(input: {
  meta: EligibleMarket;
  data: MakerQueueData;
  health: ReturnType<typeof loadTwoWayMarketData>['health'];
}): MarketRun {
  const makerBooks = input.data.books.filter((book) => book.venueId === input.meta.makerVenueId);
  const hedgeBooks = input.data.books.filter((book) => book.venueId === input.meta.hedgeVenueId);
  if (makerBooks.length === 0 || hedgeBooks.length === 0) throw new Error(`${input.meta.base}: missing venue books`);
  const start = Math.max(makerBooks[0]!.availableAt, hedgeBooks[0]!.availableAt);
  const captureEnd = Math.min(
    makerBooks[makerBooks.length - 1]!.availableAt,
    hedgeBooks[hedgeBooks.length - 1]!.availableAt,
  );
  const end = captureEnd - VALUATION_TAIL_MS;
  if (end <= start) throw new Error(`${input.meta.base}: common book window is empty`);
  const cutoffAt = start + Math.floor((end - start) * TRAIN_FRACTION);
  const windows = {
    cutoffAt,
    train: { name: 'train' as const, start, end: cutoffAt },
    test: { name: 'test' as const, start: cutoffAt + 1, end },
  };
  const preseed = {
    train: buildSplitPreseed({
      data: input.data,
      meta: input.meta,
      window: windows.train,
      navUsdPerVenue: NAV_USD_PER_VENUE,
      maxBookAgeMs: 5_000,
    }),
    test: buildSplitPreseed({
      data: input.data,
      meta: input.meta,
      window: windows.test,
      navUsdPerVenue: NAV_USD_PER_VENUE,
      maxBookAgeMs: 5_000,
    }),
  };
  const combos = PARAM_GRID.map((grid) =>
    runCombo({ meta: input.meta, data: input.data, windows, preseed, ...grid }),
  );
  const selected = pickSelected(combos);
  const selectedModels = Object.fromEntries(
    QUEUE_MODELS.map((model) => {
      const rawModel = selected.raw.twoLeg[model];
      if (rawModel === undefined) throw new Error(`missing model ${model}`);
      return [
        model,
        {
          train: finalizeSplit({
            ledger: rawModel.train.ledger,
            data: input.data,
            window: selected.windows.train,
            preseed: preseed.train,
            maxBookAgeMs: MAX_REFERENCE_AGE_MS,
          }),
          test: finalizeSplit({
            ledger: rawModel.test.ledger,
            data: input.data,
            window: selected.windows.test,
            preseed: preseed.test,
            maxBookAgeMs: MAX_REFERENCE_AGE_MS,
          }),
        },
      ];
    }),
  ) as MarketRun['selectedModels'];
  const base = {
    meta: input.meta,
    data: input.data,
    health: input.health,
    windows,
    preseed,
    combos,
    selected,
    selectedModels,
  };
  const reasons = strictReasons(base);
  return { ...base, strictPass: reasons.length === 0, strictReasons: reasons };
}

function csvEscape(value: unknown): string {
  const text = value === null || value === undefined ? '' : String(value);
  const newline = String.fromCharCode(10);
  const carriageReturn = String.fromCharCode(13);
  const needsQuoting =
    text.includes(',') ||
    text.includes('"') ||
    text.includes(newline) ||
    text.includes(carriageReturn);
  return needsQuoting ? `"${text.replaceAll('"', '""')}"` : text;
}

function writeCsv(path: string, rows: readonly Record<string, unknown>[]): void {
  if (rows.length === 0) {
    writeFileSync(path, '', 'utf8');
    return;
  }
  const headers = Object.keys(rows[0]!);
  const lines = [headers.join(',')];
  for (const row of rows) lines.push(headers.map((header) => csvEscape(row[header])).join(','));
  writeFileSync(path, `${lines.join(String.fromCharCode(10))}${String.fromCharCode(10)}`, 'utf8');
}

function marketSummary(market: MarketRun): Record<string, unknown> {
  return {
    sourceId: market.meta.sourceId,
    base: market.meta.base,
    symbol: market.meta.symbol,
    makerVenueId: market.meta.makerVenueId,
    hedgeVenueId: market.meta.hedgeVenueId,
    fees: {
      makerVenue: {
        assumptionBps: market.meta.makerFees.makerBps.toFixed(),
        source: 'ACCOUNT_CLI_ASSUMPTION_NOT_REVERIFIED',
      },
      hedgeVenue: {
        assumptionBps: market.meta.hedgeFees.takerBps.toFixed(),
        source: 'ACCOUNT_CLI_ASSUMPTION_NOT_REVERIFIED',
      },
    },
    windows: market.windows,
    dataHealth: market.health,
    preseed: jsonSafe(market.preseed),
    selected: {
      method: 'risk_averse train-only ranking; test frozen after selection',
      notionalUsd: market.selected.notionalUsd,
      minSignalBps: market.selected.minSignalBps,
      trainEligible: comboEligible(market.selected),
      riskAverse: {
        train: jsonSafe(market.selected.train),
        test: jsonSafe(market.selected.test),
      },
    },
    sensitivity: Object.fromEntries(
      QUEUE_MODELS.map((model) => [
        model,
        {
          train: jsonSafe(market.selectedModels[model].train),
          test: jsonSafe(market.selectedModels[model].test),
        },
      ]),
    ),
    strictPass: market.strictPass,
    strictReasons: market.strictReasons,
  };
}

function selectedTradeRows(market: MarketRun): Array<Record<string, unknown>> {
  const rows: Array<Record<string, unknown>> = [];
  const tradeById = new Map(market.data.trades.map((trade) => [trade.id, trade]));
  for (const split of ['train', 'test'] as const) {
    const ledger = market.selectedModels.risk_averse[split].ledger;
    for (const order of ledger) {
      for (const evaluated of order.fills) {
        const trade = tradeById.get(evaluated.fill.tradeId);
        const penetrationBps =
          trade === undefined
            ? null
            : order.side === 'buy'
              ? order.price.minus(trade.price).div(order.price).mul(10_000).toFixed()
              : trade.price.minus(order.price).div(order.price).mul(10_000).toFixed();
        rows.push({
          sourceId: market.meta.sourceId,
          base: market.meta.base,
          split,
          orderId: order.orderId,
          side: order.side,
          status: order.status,
          placedAt: order.placedAt,
          fillAt: evaluated.fill.at,
          queueAheadAtPlacement: order.queueAheadAtPlacement.toFixed(),
          fillQuantity: evaluated.fill.quantity.toFixed(),
          fillPrice: evaluated.fill.price.toFixed(),
          publicTradeId: evaluated.fill.tradeId,
          publicTradePrice: trade?.price.toFixed() ?? null,
          aggressorSide: trade?.aggressorSide ?? null,
          tradePriceImprovementBps: penetrationBps,
          hedgeStatus: evaluated.hedge.status,
          hedgeQuantity: evaluated.hedge.hedgedQuantity.toFixed(),
          hedgeResidual: evaluated.hedge.residualQuantity.toFixed(),
          hedgeAveragePrice: evaluated.hedge.averagePrice?.toFixed() ?? null,
          makerFeeUsd: evaluated.makerFeeUsd.toFixed(),
          hedgeFeeUsd: evaluated.hedge.feeUsd.toFixed(),
          realizedPnlUsd: evaluated.realizedPnlUsd?.toFixed() ?? null,
          netPnlUsd: order.netPnlUsd?.toFixed() ?? null,
          partialFill: order.status === 'partial',
        });
      }
    }
  }
  return rows;
}

function main(): void {
  const args = process.argv.slice(2);
  const sources: TwoWaySourceSpec[] = [
    {
      id: 'trump-15m',
      path: resolve(
        stringArg(args, '--trump-db', 'data/backtests/two-way/account-fee-assumption-15min.sqlite'),
      ),
      cutoffAt: integerArg(args, '--cutoff-trump', 1_796_171_363_971),
      bases: ['TRUMP'],
      allowedVenues: ['gateio', 'bitget'],
    },
    {
      id: 'new-candidates-2h',
      path: resolve(
        stringArg(args, '--new-db', 'data/backtests/two-way/new-candidates-2h-20261202.sqlite'),
      ),
      cutoffAt: integerArg(args, '--cutoff-new', 1_796_174_450_000),
      bases: 'all',
      allowedVenues: ['gateio', 'bitget'],
    },
  ];
  const metadataPath = resolve(
    stringArg(args, '--metadata', 'data/backtests/dislocation-markets.json'),
  );
  const outPath = resolve(stringArg(args, '--out', '.audit-tmp/ds-group-o.json'));
  const outDir = resolve(stringArg(args, '--out-dir', 'data/backtests/ds-group-o'));
  if (!existsSync(metadataPath)) throw new Error(`metadata not found: ${metadataPath}`);
  const metadataRaw = readJson(metadataPath);
  const metadata = parseMarketMetadataBundle(metadataRaw, ['gateio', 'bitget'], 'all');
  const candidateRows: CandidateEligibility[] = [];
  const markets: MarketRun[] = [];
  for (const source of sources) {
    if (!existsSync(source.path)) throw new Error(`source db not found: ${source.path}`);
    const candidates = discoverCandidates({ source, metadata });
    candidateRows.push(...candidates);
    for (const candidate of candidates.filter((row) => row.eligible)) {
      const meta = marketFromCandidate(source, candidate, metadata);
      const loaded = loadTwoWayMarketData({
        source,
        symbol: meta.symbol,
        venues: [meta.makerVenueId, meta.hedgeVenueId],
        maxBookDepth: BOOK_DEPTH,
      });
      markets.push(runMarket({ meta, data: loaded.data, health: loaded.health }));
    }
  }
  if (markets.length === 0) {
    throw new Error('no eligible Gate/Bitget markets with books, public trades, and metadata');
  }

  mkdirSync(outDir, { recursive: true });
  mkdirSync(dirname(outPath), { recursive: true });
  const gridRows: Array<Record<string, unknown>> = [];
  const tradeRows: Array<Record<string, unknown>> = [];
  const curveRows: Array<Record<string, unknown>> = [];
  const healthRows: Array<Record<string, unknown>> = [];
  for (const market of markets) {
    for (const combo of market.combos) {
      gridRows.push({
        sourceId: market.meta.sourceId,
        base: market.meta.base,
        makerVenue: market.meta.makerVenueId,
        hedgeVenue: market.meta.hedgeVenueId,
        model: 'risk_averse',
        notionalUsd: combo.notionalUsd,
        minSignalBps: combo.minSignalBps,
        trainOrders: combo.train.summary.orders,
        trainFilled: combo.train.summary.filledOrders,
        trainPartial: combo.train.summary.partialFills,
        trainUnknown: combo.train.summary.unknownOrders,
        trainNetPnlUsd: combo.train.summary.netPnlUsd?.toFixed() ?? null,
        trainBuyHoldUsd: combo.train.summary.buyHoldPnlUsd?.toFixed() ?? null,
        trainNetVsHoldUsd: combo.train.summary.netVsBuyHoldUsd?.toFixed() ?? null,
        testOrders: combo.test.summary.orders,
        testFilled: combo.test.summary.filledOrders,
        testPartial: combo.test.summary.partialFills,
        testUnknown: combo.test.summary.unknownOrders,
        testNetPnlUsd: combo.test.summary.netPnlUsd?.toFixed() ?? null,
        testBuyHoldUsd: combo.test.summary.buyHoldPnlUsd?.toFixed() ?? null,
        testNetVsHoldUsd: combo.test.summary.netVsBuyHoldUsd?.toFixed() ?? null,
        selected: combo === market.selected,
      });
    }
    tradeRows.push(...selectedTradeRows(market));
    for (const split of ['train', 'test'] as const) {
      for (const point of buildLedgerCurve(market.selectedModels.risk_averse[split].ledger)) {
        curveRows.push({
          sourceId: market.meta.sourceId,
          base: market.meta.base,
          split,
          at: point.at,
          atIso: new Date(point.at).toISOString(),
          cumulativeNetPnlUsd: point.cumulativeNetPnlUsd.toFixed(),
          cumulativeKnownOrders: point.cumulativeKnownOrders,
          cumulativeUnknownOrders: point.cumulativeUnknownOrders,
        });
      }
    }
    healthRows.push({
      sourceId: market.meta.sourceId,
      base: market.meta.base,
      makerVenue: market.meta.makerVenueId,
      hedgeVenue: market.meta.hedgeVenueId,
      cutoffAtIso: market.health.cutoffAtIso,
      books: market.health.books,
      trades: market.health.trades,
      integrityCheck: market.health.integrityCheck,
      warnings: market.health.warnings.join('|'),
      trainStart: new Date(market.windows.train.start).toISOString(),
      trainEnd: new Date(market.windows.train.end).toISOString(),
      testStart: new Date(market.windows.test.start).toISOString(),
      testEnd: new Date(market.windows.test.end).toISOString(),
      strictPass: market.strictPass,
      strictReasons: market.strictReasons.join('|'),
    });
  }
  writeCsv(
    resolve(outDir, 'candidate-eligibility.csv'),
    candidateRows.map((row) => ({
      sourceId: row.sourceId,
      base: row.base,
      quote: row.quote,
      candidateVenues: row.candidateVenues.join('|'),
      venueCoverage: row.venueCoverage
        .map(
          (entry) =>
            `${entry.venueId}:books=${entry.bookRows},trades=${entry.tradeRows},buy=${entry.buyTrades},sell=${entry.sellTrades},watched=${entry.watched}`,
        )
        .join('|'),
      makerVenue: row.selectedMakerVenue,
      hedgeVenue: row.selectedHedgeVenue,
      eligible: row.eligible,
      reason: row.reason,
    })),
  );
  writeCsv(resolve(outDir, 'grid-risk-averse.csv'), gridRows);
  writeCsv(resolve(outDir, 'selected-test-trades.csv'), tradeRows);
  writeCsv(resolve(outDir, 'selected-curves.csv'), curveRows);
  writeCsv(resolve(outDir, 'market-health.csv'), healthRows);

  const strictPassMarkets = markets
    .filter((market) => market.strictPass)
    .map((market) => market.meta.base);
  const payload = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    researchOnly: true,
    privateApiUsed: false,
    liveOrdersSent: false,
    status: strictPassMarkets.length > 0 ? 'STRICT_PASS' : 'NO_STRICT_PASS',
    strictPositiveReturn: strictPassMarkets.length > 0,
    conclusion:
      'Conservative maker-on-illiquid-leg / 250ms taker-hedge replay driven only by captured public aggressor trades. No quote-fill assumption is promoted to a real fill.',
    modelAssumption:
      'risk_averse consumes displayed queue ahead before any fill; touch_fill/event_taker are optimistic sensitivity only and never used for strict pass.',
    sourceStatus: {
      newCandidates2h: 'INTERRUPTED_ENDED_AT_NULL_PRESERVED_DATA',
      trump: 'COMPLETED_ORIGINAL_DB',
      note: 'No further waiting for the writer; both datasets are evaluated at fixed cutoffs.',
    },
    feeAssumption: {
      gateio: ACCOUNT_FEE_ASSUMPTION_BPS.gateio,
      bitget: ACCOUNT_FEE_ASSUMPTION_BPS.bitget,
      source: 'ACCOUNT_CLI_ASSUMPTION_NOT_REVERIFIED_20261202',
      warning:
        'These are historical account-fee assumptions, not freshly proven private fee schedules.',
    },
    strategy: {
      trainFraction: TRAIN_FRACTION,
      orderIntervalMs: ORDER_INTERVAL_MS,
      orderTtlMs: ORDER_TTL_MS,
      hedgeLatencyMs: HEDGE_LATENCY_MS,
      maxReferenceAgeMs: MAX_REFERENCE_AGE_MS,
      maxCrossVenueGapMs: MAX_CROSS_VENUE_GAP_MS,
      maxEventGapMs: MAX_EVENT_GAP_MS,
      bookDepth: BOOK_DEPTH,
      queueModelForStrictPass: 'risk_averse',
      parameterGrid: PARAM_GRID,
      preseed: {
        navUsdPerVenue: NAV_USD_PER_VENUE,
        baseFraction: '0.5',
        maxBookAgeMs: 5_000,
      },
      initialCapitalUsdPerMarket: '20',
      selection:
        'Training-only ranking by risk_averse net-vs-buy-hold; selected parameter set frozen before test.',
    },
    strictCriteria: {
      trainPositiveAbsoluteAndVsBuyHold: true,
      testPositiveAbsoluteAndVsBuyHold: true,
      minFilledOrdersPerSplit: 50,
      minSplitDurationMs: 30 * 60_000,
      unknownOrdersAllowed: 0,
      negativeBalanceAllowed: false,
      inventoryBenchmarkMustBeOk: true,
      queueModel: 'risk_averse',
    },
    dataHealth: markets.map((market) => market.health),
    candidateEligibility: candidateRows,
    markets: markets.map(marketSummary),
    strictPassMarkets,
  };
  const safe = jsonSafe(payload);
  writeFileSync(outPath, `${JSON.stringify(safe, null, 2)}\n`, 'utf8');
  writeFileSync(resolve(outDir, 'summary.json'), `${JSON.stringify(safe, null, 2)}\n`, 'utf8');
  const compact = {
    event: 'ds_group_o_finished',
    out: outPath,
    outDir,
    status: payload.status,
    strictPassMarkets,
    markets: markets.map((market) => ({
      sourceId: market.meta.sourceId,
      base: market.meta.base,
      makerVenue: market.meta.makerVenueId,
      hedgeVenue: market.meta.hedgeVenueId,
      selected: `${market.selected.notionalUsd}U/${market.selected.minSignalBps}bps`,
      trainFilled: market.selected.train.summary.filledOrders,
      testFilled: market.selected.test.summary.filledOrders,
      trainNet: market.selected.train.summary.netPnlUsd?.toFixed() ?? null,
      testNet: market.selected.test.summary.netPnlUsd?.toFixed() ?? null,
      testVsHold: market.selected.test.summary.netVsBuyHoldUsd?.toFixed() ?? null,
      strictPass: market.strictPass,
      strictReasons: market.strictReasons,
    })),
  };
  process.stdout.write(`${JSON.stringify(compact, null, 2)}\n`);
}

try {
  main();
} catch (error: unknown) {
  console.error(
    JSON.stringify({
      event: 'ds_group_o_failed',
      error: error instanceof Error ? error.message : String(error),
    }),
  );
  process.exitCode = 1;
}
