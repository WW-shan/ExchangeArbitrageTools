import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import {
  Decimal,
  canonicalMarketForEvaluation,
  normalizeBookForMarket,
  type MarketMetadata,
} from '@arb/core';
import {
  loadMakerQueueData,
  makerMarketKey,
  parseMarketMetadataBundle,
} from './lib/maker-queue.js';
import {
  commonTakerOrderConstraint,
  fitTakerQuantity,
  requireTakerOrderConstraint,
  type TakerOrderConstraint,
} from './lib/taker-replay-audit.js';
import {
  claimTakerExecutionOpportunity,
  takerExecutionOpportunityKey,
  takerNetPassesThreshold,
  walkBuyBaseWithinTakerBudget,
  type TakerExecutionTradeActivity,
} from './lib/taker-fill-budget.js';
import {
  selectExecutionBooksAt,
  walkBuyAsks,
  walkSellBids,
  type BookLevel,
  type TickBook,
} from './lib/tick-backtest.js';
import {
  ceilToStep,
  ordinarySpotBuyAccounting,
  ordinarySpotCashFlowUsd,
  ordinarySpotNetBps,
  ordinarySpotSellAccounting,
} from './lib/spot-fee-model.js';
import {
  STRICT_MIN_SPLIT_MS,
  STRICT_MIN_TRADES_PER_SPLIT,
  computeCutoffAt,
  evaluateVerdict,
  summarizeSplit,
  type Json as ReplayJson,
  type RunMode,
} from './replay-new-candidate-pool.js';

type JsonRecord = Record<string, unknown>;

export interface SourcePair {
  id: string;
  label: string;
  ticksDbPath: string;
  tradesDbPath: string;
  combined: boolean;
}

export interface SkippedDatabase {
  path: string;
  reason: 'recent_wal_or_shared_memory_write';
  sidecarModifiedAt: string;
}

export interface SourceDiscovery {
  pairs: SourcePair[];
  skippedActive: SkippedDatabase[];
  excludedDirectories: string[];
  activeWriteWindowMs: number;
}

interface DatabaseTables {
  path: string;
  sizeBytes: number;
  modifiedAt: string;
  hasTicks: boolean;
  hasTrades: boolean;
  hasTradeEvents: boolean;
}

export interface MarketCoverageRow {
  venueId: string;
  symbol: string;
  tickRows: number;
  websocketRows: number;
  errorRows: number;
  missingSourceRows: number;
  tradeRows: number;
  usableTradeRows: number;
  watchProvenance: boolean;
  firstAt: number | null;
  lastAt: number | null;
  tradeFirstAt: number | null;
  tradeLastAt: number | null;
}

export interface SourceCoverage {
  source: SourcePair;
  databases: DatabaseTables[];
  markets: MarketCoverageRow[];
  error: string | null;
}

export interface FixedWindow {
  startAt: number;
  endAt: number;
  durationMs: number;
  venueFirstAt: Record<string, number>;
  venueLastAt: Record<string, number>;
}

export interface TradeActivityPrefix {
  times: number[];
  buyCount: number[];
  sellCount: number[];
  buyQuantity: Decimal[];
  sellQuantity: Decimal[];
}

export interface PairEvaluation {
  baseAmount: Decimal;
  buyQuoteUsd: Decimal;
  buyFeeUsd: Decimal;
  sellQuoteUsd: Decimal;
  sellFeeUsd: Decimal;
  cashFlowUsd: Decimal;
  netBps: Decimal;
  buyLevelsConsumed: number;
  sellLevelsConsumed: number;
}

export type PairEvaluationResult =
  | { ok: true; evaluation: PairEvaluation }
  | {
      ok: false;
      reason:
        | 'empty_buy_book'
        | 'empty_sell_book'
        | 'insufficient_buy_depth'
        | 'insufficient_sell_depth'
        | 'below_order_constraints'
        | 'matched_zero';
    };

interface DirectionScanSummary {
  direction: string;
  buyVenueId: string;
  sellVenueId: string;
  triggerEvaluations: number;
  executionBookMissing: number;
  executionBookStale: number;
  executionGapExceeded: number;
  depthLimited: number;
  belowNet: number;
  duplicateSuppressed: number;
  acceptedTrades: number;
  acceptedBaseAmount: string;
  acceptedBuyQuoteUsd: number;
  acceptedCashFlowUsd: number;
  acceptedNetMeanBps: number | null;
  acceptedLevelsMean: number | null;
}

export interface PriorReplayCoverage {
  attempts: number;
  maxTrainFills: number;
  maxTestFills: number;
  maxTrainDurationMs: number;
  paths: string[];
}

export interface ScreeningResult {
  sourceId: string;
  sourceLabel: string;
  ticksDb: string;
  tradesDb: string;
  symbol: string;
  base: string;
  venues: string[];
  fixedWindow: FixedWindow;
  window: {
    firstAt: number;
    lastAt: number;
    initialAt: number;
    cutoffAt: number;
    scanDurationMs: number;
  };
  coverage: MarketCoverageRow[];
  priorReplay: PriorReplayCoverage | null;
  priorCoverageClass: 'UNCOVERED' | 'INSUFFICIENT' | 'SUFFICIENT';
  acceptedTrades: number;
  bidirectionalCeiling: number;
  directions: DirectionScanSummary[];
  publicTrades: {
    venueId: string;
    rows: number;
    buyAggressorRows: number;
    sellAggressorRows: number;
    firstAt: number | null;
    lastAt: number | null;
  }[];
  constraints: Record<
    string,
    { amountStep: string; minAmount: string | null; minNotional: string | null }
  >;
  screeningStatus: 'SCREEN_PASS' | 'DIAGNOSTIC';
  screeningReasons: string[];
  error: string | null;
}

interface ScanOptions {
  rootDir: string;
  outDir: string;
  metadataPath: string;
  venues: string[];
  fees: Record<string, Decimal>;
  latencyMs: number;
  maxBookAgeMs: number;
  trainFraction: number;
  maxWindowMs: number;
  minScanWindowMs: number;
  tradeNotionalUsd: Decimal;
  minExecutableNetBps: Decimal;
  depth: number;
  maxCandidates: number;
  prepareCandidates: boolean;
}

interface MainOptions extends ScanOptions {
  summarizeReplayDir: string | null;
  selectionOnly: boolean;
}

const DEFAULT_ROOT = 'data/ticks';
const DEFAULT_OUT = 'data/backtests/ds-k-historical';
const DEFAULT_METADATA = 'data/backtests/strict-h/market-metadata.json';
const DEFAULT_FEES = 'gateio=2.97,bitget=2';
const EXCLUDED_DIRECTORY = 'strict-k';
const REPLAY_EXCLUDED_DIRECTORIES = new Set(['strict-k', 'strict-l-capture']);
const DEFAULT_ACTIVE_WRITE_WINDOW_MS = 2 * 60 * 1_000;

export function isDatabaseActive(
  path: string,
  now = Date.now(),
  activeWriteWindowMs = DEFAULT_ACTIVE_WRITE_WINDOW_MS,
): boolean {
  for (const suffix of ['-wal', '-shm', '-journal']) {
    const sidecar = `${path}${suffix}`;
    if (!existsSync(sidecar)) continue;
    const modifiedAt = statSync(sidecar).mtimeMs;
    if (modifiedAt >= now - activeWriteWindowMs) return true;
  }
  return false;
}

export function trainingWindowContains(at: number, startAt: number, cutoffAt: number): boolean {
  return at >= startAt && at < cutoffAt;
}

export function testWindowContains(at: number, cutoffAt: number, endAt: number): boolean {
  return at >= cutoffAt && at <= endAt;
}

function databaseFingerprint(path: string): string {
  const stat = statSync(path);
  const sidecars = ['-wal', '-shm', '-journal'].map((suffix) => {
    const sidecar = `${path}${suffix}`;
    if (!existsSync(sidecar)) return `${suffix}=missing`;
    const sidecarStat = statSync(sidecar);
    return `${suffix}=${sidecarStat.size}:${sidecarStat.mtimeMs}`;
  });
  return `${stat.size}:${stat.mtimeMs}|${sidecars.join('|')}`;
}

function withStableDatabases<T>(paths: readonly string[], callback: () => T): T {
  const before = paths.map(databaseFingerprint);
  const result = callback();
  const after = paths.map(databaseFingerprint);
  for (let index = 0; index < paths.length; index += 1) {
    if (before[index] === after[index]) continue;
    throw new Error(`database changed while being read: ${paths[index]}`);
  }
  return result;
}

function arg(name: string, fallback: string): string {
  const index = process.argv.indexOf(name);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1]! : fallback;
}

function hasArg(name: string): boolean {
  return process.argv.includes(name);
}

function listArg(name: string, fallback: string): string[] {
  return arg(name, fallback)
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
}

function integerArg(name: string, fallback: number, minimum = 0): number {
  const parsed = Number(arg(name, String(fallback)));
  if (!Number.isInteger(parsed) || parsed < minimum)
    throw new Error(`${name} must be an integer >= ${minimum}`);
  return parsed;
}

function decimalArg(name: string, fallback: string): Decimal {
  const value = new Decimal(arg(name, fallback));
  if (!value.isFinite()) throw new Error(`${name} must be finite`);
  return value;
}

function parseFees(raw: string): Record<string, Decimal> {
  const fees: Record<string, Decimal> = {};
  for (const entry of raw.split(',')) {
    const text = entry.trim();
    if (!text) continue;
    const equals = text.indexOf('=');
    if (equals <= 0 || equals === text.length - 1) throw new Error(`invalid --fees entry ${text}`);
    const venueId = text.slice(0, equals).trim().toLowerCase();
    const fee = new Decimal(text.slice(equals + 1).trim());
    if (!fee.isFinite() || fee.lt(0)) throw new Error(`invalid fee for ${venueId}`);
    fees[venueId] = fee;
  }
  return fees;
}

function numberValue(value: unknown, fallback = 0): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function numberOrNull(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function numberJson(value: Decimal, digits = 12): number {
  const parsed = Number(value.toFixed(digits));
  return Object.is(parsed, -0) ? 0 : parsed;
}

function decimalJson(value: Decimal): string {
  if (!value.isFinite()) throw new Error('cannot serialize non-finite Decimal');
  return value.toFixed();
}

function meanDecimal(values: readonly Decimal[]): Decimal | null {
  if (values.length === 0) return null;
  return values.reduce((sum, value) => sum.plus(value), new Decimal(0)).div(values.length);
}

function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.length > 2000 ? `${message.slice(0, 2000)}...` : message;
}

function sqlString(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function sqlPath(value: string): string {
  return resolve(value).replaceAll('\\', '/').replaceAll("'", "''");
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function withDatabase<T>(path: string, callback: (database: DatabaseSync) => T): T {
  const database = new DatabaseSync(path, { readOnly: true });
  try {
    database.exec('PRAGMA busy_timeout = 30000');
    return callback(database);
  } finally {
    database.close();
  }
}

function tableNames(database: DatabaseSync): Set<string> {
  return new Set(
    (
      database
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all() as unknown as JsonRecord[]
    ).map((row) => String(row.name)),
  );
}

interface SqliteInventory {
  files: DatabaseTables[];
  skippedActive: SkippedDatabase[];
  excludedDirectories: string[];
}

function listSqliteFiles(root: string): SqliteInventory {
  const files: DatabaseTables[] = [];
  const skippedActive: SkippedDatabase[] = [];
  const walk = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name === EXCLUDED_DIRECTORY) continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        walk(path);
        continue;
      }
      if (!entry.isFile() || !entry.name.endsWith('.sqlite')) continue;
      if (isDatabaseActive(path)) {
        const sidecar = ['-wal', '-shm', '-journal']
          .map((suffix) => `${path}${suffix}`)
          .find((candidate) => existsSync(candidate));
        skippedActive.push({
          path,
          reason: 'recent_wal_or_shared_memory_write',
          sidecarModifiedAt:
            sidecar === undefined
              ? new Date().toISOString()
              : statSync(sidecar).mtime.toISOString(),
        });
        continue;
      }
      const stats = statSync(path);
      if (stats.size <= 0) continue;
      try {
        const tables = withDatabase(path, tableNames);
        files.push({
          path,
          sizeBytes: stats.size,
          modifiedAt: stats.mtime.toISOString(),
          hasTicks: tables.has('tick_books'),
          hasTrades: tables.has('public_trades'),
          hasTradeEvents: tables.has('public_trade_stream_events'),
        });
      } catch {
        // Unreadable or still-initializing databases are ignored by discovery.
      }
    }
  };
  walk(root);
  return {
    files: files.sort((left, right) => left.path.localeCompare(right.path)),
    skippedActive: skippedActive.sort((left, right) => left.path.localeCompare(right.path)),
    excludedDirectories: [EXCLUDED_DIRECTORY],
  };
}

export function normalizeDbStem(name: string): string {
  let stem = basename(name, '.sqlite').toLowerCase();
  stem = stem.replace(/(?:^|[-_])public[-_]?trades?/g, '');
  stem = stem.replace(/(?:^|[-_])ws[-_]?ticks?/g, '');
  stem = stem.replace(/^(?:ws|trades?)[-_]/, '');
  stem = stem.replace(/[-_](?:ws|ticks?|trades?)$/, '');
  return stem.replace(/^[-_]+|[-_]+$/g, '');
}

function stemsCompatible(left: string, right: string): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  return left.startsWith(right) || right.startsWith(left);
}

function sourceLabel(label: string): string {
  return label.replace(/[^a-zA-Z0-9_.-]+/g, '-').replace(/^-+|-+$/g, '') || 'root';
}

export function discoverSourceInventory(root: string): SourceDiscovery {
  const inventory = listSqliteFiles(root);
  const files = inventory.files;
  const pairs: SourcePair[] = [];
  const tickOnly = new Map<string, DatabaseTables[]>();
  const tradeOnly = new Map<string, DatabaseTables[]>();
  for (const file of files) {
    if (file.hasTicks && file.hasTrades) {
      const label = relative(root, file.path)
        .replace(/\.sqlite$/i, '')
        .replaceAll('\\', '/');
      pairs.push({
        id: `combined:${label}`,
        label,
        ticksDbPath: file.path,
        tradesDbPath: file.path,
        combined: true,
      });
      continue;
    }
    if (file.hasTicks) {
      const directory = dirname(file.path);
      tickOnly.set(directory, [...(tickOnly.get(directory) ?? []), file]);
    } else if (file.hasTrades) {
      const directory = dirname(file.path);
      tradeOnly.set(directory, [...(tradeOnly.get(directory) ?? []), file]);
    }
  }
  for (const [directory, ticks] of tickOnly) {
    const trades = tradeOnly.get(directory) ?? [];
    for (const tick of ticks) {
      const tickStem = normalizeDbStem(tick.path);
      for (const trade of trades) {
        const tradeStem = normalizeDbStem(trade.path);
        if (!stemsCompatible(tickStem, tradeStem)) continue;
        const label = `${relative(root, directory).replaceAll('\\', '/') || 'root'}/${sourceLabel(tickStem || basename(tick.path, '.sqlite'))}`;
        pairs.push({
          id: `separate:${relative(root, tick.path)}->${relative(root, trade.path)}`,
          label,
          ticksDbPath: tick.path,
          tradesDbPath: trade.path,
          combined: false,
        });
      }
    }
  }
  const unique = new Map<string, SourcePair>();
  for (const pair of pairs) {
    const key = `${resolve(pair.ticksDbPath)}|${resolve(pair.tradesDbPath)}`;
    if (!unique.has(key)) unique.set(key, pair);
  }
  return {
    pairs: [...unique.values()].sort((left, right) => left.id.localeCompare(right.id)),
    skippedActive: inventory.skippedActive,
    excludedDirectories: inventory.excludedDirectories,
    activeWriteWindowMs: DEFAULT_ACTIVE_WRITE_WINDOW_MS,
  };
}

export function discoverSourcePairs(root: string): SourcePair[] {
  return discoverSourceInventory(root).pairs;
}

interface TickCoverageRow {
  venueId: string;
  symbol: string;
  rows: number;
  websocketRows: number;
  errorRows: number;
  missingSourceRows: number;
  firstAt: number | null;
  lastAt: number | null;
}

interface TradeCoverageRow {
  venueId: string;
  symbol: string;
  exchangeSymbol: string;
  rows: number;
  sideRows: number;
  watchProvenance: boolean;
  firstAt: number | null;
  lastAt: number | null;
}

function readTickCoverage(database: DatabaseSync): TickCoverageRow[] {
  const rows = database
    .prepare(
      `SELECT venue_id, unified_symbol,
              COUNT(*) AS rows,
              SUM(CASE WHEN source = 'websocket' AND (error IS NULL OR error = '') AND received_at IS NOT NULL THEN 1 ELSE 0 END) AS websocket_rows,
              SUM(CASE WHEN error IS NOT NULL AND error <> '' THEN 1 ELSE 0 END) AS error_rows,
              SUM(CASE WHEN source IS NULL OR source = '' THEN 1 ELSE 0 END) AS missing_source_rows,
              MIN(CASE WHEN source = 'websocket' AND (error IS NULL OR error = '') THEN received_at END) AS first_at,
              MAX(CASE WHEN source = 'websocket' AND (error IS NULL OR error = '') THEN received_at END) AS last_at
       FROM tick_books
       GROUP BY venue_id, unified_symbol
       ORDER BY unified_symbol, venue_id`,
    )
    .all() as unknown as JsonRecord[];
  return rows.map((row) => ({
    venueId: String(row.venue_id).trim().toLowerCase(),
    symbol: String(row.unified_symbol).trim().toUpperCase(),
    rows: numberValue(row.rows),
    websocketRows: numberValue(row.websocket_rows),
    errorRows: numberValue(row.error_rows),
    missingSourceRows: numberValue(row.missing_source_rows),
    firstAt: numberOrNull(row.first_at),
    lastAt: numberOrNull(row.last_at),
  }));
}

function readTradeCoverage(tradeDatabase: DatabaseSync): TradeCoverageRow[] {
  const tables = tableNames(tradeDatabase);
  if (!tables.has('public_trades')) return [];
  const watchRows = tables.has('public_trade_stream_events')
    ? (tradeDatabase
        .prepare(
          `SELECT DISTINCT venue_id, exchange_symbol
           FROM public_trade_stream_events
           WHERE event = 'watch_started' AND exchange_symbol IS NOT NULL`,
        )
        .all() as unknown as JsonRecord[])
    : [];
  const watchKeys = new Set(
    watchRows.map(
      (row) =>
        `${String(row.venue_id).trim().toLowerCase()}|${String(row.exchange_symbol).trim().toLowerCase()}`,
    ),
  );
  const rows = tradeDatabase
    .prepare(
      `SELECT venue_id, exchange_symbol, unified_symbol,
              COUNT(*) AS rows,
              SUM(CASE WHEN aggressor_side IN ('buy', 'sell') THEN 1 ELSE 0 END) AS side_rows,
              MIN(CASE WHEN aggressor_side IN ('buy', 'sell') THEN local_received_at END) AS first_at,
              MAX(CASE WHEN aggressor_side IN ('buy', 'sell') THEN local_received_at END) AS last_at
       FROM public_trades
       GROUP BY venue_id, exchange_symbol, unified_symbol
       ORDER BY unified_symbol, venue_id, exchange_symbol`,
    )
    .all() as unknown as JsonRecord[];
  return rows.map((row) => {
    const venueId = String(row.venue_id).trim().toLowerCase();
    const exchangeSymbol = String(row.exchange_symbol).trim();
    return {
      venueId,
      symbol: String(row.unified_symbol).trim().toUpperCase(),
      exchangeSymbol,
      rows: numberValue(row.rows),
      sideRows: numberValue(row.side_rows),
      watchProvenance: watchKeys.has(`${venueId}|${exchangeSymbol.toLowerCase()}`),
      firstAt: numberOrNull(row.first_at),
      lastAt: numberOrNull(row.last_at),
    };
  });
}

export function readSourceCoverage(source: SourcePair): SourceCoverage {
  const databases: DatabaseTables[] = [];
  for (const path of new Set([source.ticksDbPath, source.tradesDbPath])) {
    const stats = statSync(path);
    const tables = withDatabase(path, tableNames);
    databases.push({
      path,
      sizeBytes: stats.size,
      modifiedAt: stats.mtime.toISOString(),
      hasTicks: tables.has('tick_books'),
      hasTrades: tables.has('public_trades'),
      hasTradeEvents: tables.has('public_trade_stream_events'),
    });
  }
  try {
    return withStableDatabases([source.ticksDbPath, source.tradesDbPath], () =>
      withDatabase(source.ticksDbPath, (tickDatabase) =>
        withDatabase(source.tradesDbPath, (tradeDatabase) => {
          const tickRows = readTickCoverage(tickDatabase);
          const tradeRows = readTradeCoverage(tradeDatabase);
          const tradesByMarket = new Map<string, TradeCoverageRow[]>();
          for (const trade of tradeRows) {
            const key = `${trade.venueId}|${trade.symbol}`;
            tradesByMarket.set(key, [...(tradesByMarket.get(key) ?? []), trade]);
          }
          const markets: MarketCoverageRow[] = [];
          for (const tick of tickRows) {
            const trades = tradesByMarket.get(`${tick.venueId}|${tick.symbol}`) ?? [];
            const usable = trades.filter((trade) => trade.watchProvenance);
            const usableFirstAt = usable
              .map((trade) => trade.firstAt)
              .filter((value): value is number => value !== null);
            const usableLastAt = usable
              .map((trade) => trade.lastAt)
              .filter((value): value is number => value !== null);
            markets.push({
              venueId: tick.venueId,
              symbol: tick.symbol,
              tickRows: tick.rows,
              websocketRows: tick.websocketRows,
              errorRows: tick.errorRows,
              missingSourceRows: tick.missingSourceRows,
              tradeRows: trades.reduce((sum, trade) => sum + trade.rows, 0),
              usableTradeRows: usable.reduce((sum, trade) => sum + trade.sideRows, 0),
              watchProvenance: trades.some((trade) => trade.watchProvenance),
              firstAt: tick.firstAt,
              lastAt: tick.lastAt,
              tradeFirstAt: usableFirstAt.length === 0 ? null : Math.min(...usableFirstAt),
              tradeLastAt: usableLastAt.length === 0 ? null : Math.max(...usableLastAt),
            });
          }
          return { source, databases, markets, error: null };
        }),
      ),
    );
  } catch (error) {
    return { source, databases, markets: [], error: errorMessage(error) };
  }
}

export function chooseFixedWindow(
  rows: readonly MarketCoverageRow[],
  maxWindowMs: number,
): FixedWindow | null {
  if (!Number.isInteger(maxWindowMs) || maxWindowMs <= 0) {
    throw new Error('maxWindowMs must be a positive integer');
  }
  const active = rows.filter(
    (row) => row.websocketRows > 0 && row.firstAt !== null && row.lastAt !== null,
  );
  if (active.length < 2) return null;
  const startAt = Math.max(...active.map((row) => row.firstAt!));
  const venueLastAt = Object.fromEntries(active.map((row) => [row.venueId, row.lastAt!]));
  const endAt = Math.min(startAt + maxWindowMs, ...active.map((row) => row.lastAt!));
  if (endAt <= startAt) return null;
  return {
    startAt,
    endAt,
    durationMs: endAt - startAt,
    venueFirstAt: Object.fromEntries(active.map((row) => [row.venueId, row.firstAt!])),
    venueLastAt,
  };
}

function asTickBooks(
  books: readonly {
    id: number;
    venueId: string;
    exchangeSymbol: string;
    symbol: string;
    availableAt: number;
    bids: BookLevel[];
    asks: BookLevel[];
  }[],
): TickBook[] {
  return books.map((book) => ({
    id: book.id,
    venueId: book.venueId,
    exchangeSymbol: book.exchangeSymbol,
    unifiedSymbol: book.symbol,
    fetchedAt: book.availableAt,
    bids: book.bids,
    asks: book.asks,
  }));
}

export function evaluateExecutablePair(input: {
  buyBook: Pick<TickBook, 'asks'>;
  sellBook: Pick<TickBook, 'bids'>;
  requestedQuoteUsd: Decimal;
  buyFeeBps: Decimal;
  sellFeeBps: Decimal;
  constraint: TakerOrderConstraint;
}): PairEvaluationResult {
  if (input.buyBook.asks.length === 0) return { ok: false, reason: 'empty_buy_book' };
  if (input.sellBook.bids.length === 0) return { ok: false, reason: 'empty_sell_book' };
  const buyAtBudget = walkBuyAsks(input.buyBook.asks, input.requestedQuoteUsd);
  if (
    input.constraint.minNotional !== null &&
    input.requestedQuoteUsd.lt(input.constraint.minNotional)
  ) {
    return { ok: false, reason: 'below_order_constraints' };
  }
  if (!buyAtBudget.filled || buyAtBudget.baseAmount.lte(0)) {
    return { ok: false, reason: 'insufficient_buy_depth' };
  }
  const sellAtBudget = walkSellBids(input.sellBook.bids, buyAtBudget.baseAmount);
  if (!sellAtBudget.filled || sellAtBudget.baseAmount.lte(0)) {
    return { ok: false, reason: 'insufficient_sell_depth' };
  }
  const targetGross = ceilToStep(buyAtBudget.baseAmount, input.constraint.amountStep);
  if (input.constraint.minAmount !== null && targetGross.lt(input.constraint.minAmount)) {
    return { ok: false, reason: 'below_order_constraints' };
  }
  const buy = walkBuyBaseWithinTakerBudget(
    input.buyBook.asks,
    targetGross,
    input.requestedQuoteUsd,
  );
  if (!buy.filled || buy.baseAmount.lt(targetGross)) {
    return { ok: false, reason: 'insufficient_buy_depth' };
  }
  const buyAccounting = ordinarySpotBuyAccounting({
    grossBaseQty: buy.baseAmount,
    quoteSpentUsd: buy.quoteSpent,
    feeBps: input.buyFeeBps,
  });
  const quantity = fitTakerQuantity(
    buyAccounting.netBaseQty,
    sellAtBudget.baseAmount,
    input.constraint,
    input.sellBook.bids[0]!.price,
  );
  if (quantity === null || buy.quoteSpent.lt(input.constraint.minNotional ?? new Decimal(0))) {
    return { ok: false, reason: 'below_order_constraints' };
  }
  const sell = walkSellBids(input.sellBook.bids, quantity);
  if (!sell.filled || sell.baseAmount.lt(quantity)) {
    return { ok: false, reason: 'insufficient_sell_depth' };
  }
  const sellAccounting = ordinarySpotSellAccounting({
    grossQuoteUsd: sell.quoteReceived,
    feeBps: input.sellFeeBps,
  });
  return {
    ok: true,
    evaluation: {
      baseAmount: sell.baseAmount,
      buyQuoteUsd: buy.quoteSpent,
      buyFeeUsd: buyAccounting.buyFeeValueUsd,
      sellQuoteUsd: sell.quoteReceived,
      sellFeeUsd: sellAccounting.sellFeeQuoteUsd,
      cashFlowUsd: ordinarySpotCashFlowUsd({
        buyQuoteUsd: buy.quoteSpent,
        sellNetQuoteUsd: sellAccounting.netQuoteUsd,
      }),
      netBps: ordinarySpotNetBps({
        buyQuoteUsd: buy.quoteSpent,
        sellNetQuoteUsd: sellAccounting.netQuoteUsd,
      }),
      buyLevelsConsumed: buy.levelsConsumed,
      sellLevelsConsumed: sell.levelsConsumed,
    },
  };
}

export function buildTradeActivityPrefix(
  trades: readonly { availableAt: number; aggressorSide: 'buy' | 'sell'; quantity: Decimal }[],
): TradeActivityPrefix {
  const sorted = [...trades].sort((left, right) => left.availableAt - right.availableAt);
  const prefix: TradeActivityPrefix = {
    times: [],
    buyCount: [],
    sellCount: [],
    buyQuantity: [],
    sellQuantity: [],
  };
  let buyCount = 0;
  let sellCount = 0;
  let buyQuantity = new Decimal(0);
  let sellQuantity = new Decimal(0);
  for (const trade of sorted) {
    if (!Number.isFinite(trade.availableAt) || trade.availableAt <= 0) {
      throw new Error('trade availableAt must be positive');
    }
    if (trade.aggressorSide === 'buy') {
      buyCount += 1;
      buyQuantity = buyQuantity.plus(trade.quantity);
    } else {
      sellCount += 1;
      sellQuantity = sellQuantity.plus(trade.quantity);
    }
    prefix.times.push(trade.availableAt);
    prefix.buyCount.push(buyCount);
    prefix.sellCount.push(sellCount);
    prefix.buyQuantity.push(buyQuantity);
    prefix.sellQuantity.push(sellQuantity);
  }
  return prefix;
}

export function tradeActivityAtOrBefore(
  prefix: TradeActivityPrefix,
  at: number,
): {
  buyAggressorCount: number;
  sellAggressorCount: number;
  buyAggressorBaseQty: Decimal;
  sellAggressorBaseQty: Decimal;
} {
  let low = 0;
  let high = prefix.times.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (prefix.times[middle]! <= at) low = middle + 1;
    else high = middle;
  }
  if (low === 0) {
    return {
      buyAggressorCount: 0,
      sellAggressorCount: 0,
      buyAggressorBaseQty: new Decimal(0),
      sellAggressorBaseQty: new Decimal(0),
    };
  }
  const index = low - 1;
  return {
    buyAggressorCount: prefix.buyCount[index]!,
    sellAggressorCount: prefix.sellCount[index]!,
    buyAggressorBaseQty: prefix.buyQuantity[index]!,
    sellAggressorBaseQty: prefix.sellQuantity[index]!,
  };
}

function createDirectionSummary(
  buyVenueId: string,
  sellVenueId: string,
  triggerEvaluations: number,
): DirectionScanSummary & {
  acceptedNetBps: Decimal[];
  acceptedBuyQuoteUsdTotal: Decimal;
  acceptedCashFlowUsdTotal: Decimal;
  acceptedBaseAmountTotal: Decimal;
  acceptedLevelsTotal: number;
} {
  return {
    direction: `${buyVenueId}->${sellVenueId}`,
    buyVenueId,
    sellVenueId,
    triggerEvaluations,
    executionBookMissing: 0,
    executionBookStale: 0,
    executionGapExceeded: 0,
    depthLimited: 0,
    belowNet: 0,
    duplicateSuppressed: 0,
    acceptedTrades: 0,
    acceptedBaseAmount: '0',
    acceptedBuyQuoteUsd: 0,
    acceptedCashFlowUsd: 0,
    acceptedNetMeanBps: null,
    acceptedLevelsMean: null,
    acceptedNetBps: [],
    acceptedBuyQuoteUsdTotal: new Decimal(0),
    acceptedCashFlowUsdTotal: new Decimal(0),
    acceptedBaseAmountTotal: new Decimal(0),
    acceptedLevelsTotal: 0,
  };
}

function finalizeDirection(
  summary: ReturnType<typeof createDirectionSummary>,
): DirectionScanSummary {
  const meanNet = meanDecimal(summary.acceptedNetBps);
  return {
    direction: summary.direction,
    buyVenueId: summary.buyVenueId,
    sellVenueId: summary.sellVenueId,
    triggerEvaluations: summary.triggerEvaluations,
    executionBookMissing: summary.executionBookMissing,
    executionBookStale: summary.executionBookStale,
    executionGapExceeded: summary.executionGapExceeded,
    depthLimited: summary.depthLimited,
    belowNet: summary.belowNet,
    duplicateSuppressed: summary.duplicateSuppressed,
    acceptedTrades: summary.acceptedTrades,
    acceptedBaseAmount: decimalJson(summary.acceptedBaseAmountTotal),
    acceptedBuyQuoteUsd: numberJson(summary.acceptedBuyQuoteUsdTotal),
    acceptedCashFlowUsd: numberJson(summary.acceptedCashFlowUsdTotal),
    acceptedNetMeanBps: meanNet === null ? null : numberJson(meanNet),
    acceptedLevelsMean:
      summary.acceptedTrades === 0 ? null : summary.acceptedLevelsTotal / summary.acceptedTrades,
  };
}

function priorCoverageMap(resultsDir: string): Map<string, PriorReplayCoverage> {
  const result = new Map<string, PriorReplayCoverage>();
  if (!existsSync(resultsDir)) return result;
  const walk = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.isDirectory() && REPLAY_EXCLUDED_DIRECTORIES.has(entry.name)) continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        walk(path);
        continue;
      }
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const stats = statSync(path);
      if (stats.size <= 0 || stats.size > 10_000_000) continue;
      try {
        const payload = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, '')) as JsonRecord;
        const symbolRaw = payload.symbol;
        if (typeof symbolRaw !== 'string' || !symbolRaw.includes('/')) continue;
        const symbol = symbolRaw.trim().toUpperCase();
        const splits =
          payload.splits !== null && typeof payload.splits === 'object'
            ? (payload.splits as JsonRecord)
            : payload;
        if (splits.train === null || typeof splits.train !== 'object') continue;
        if (splits.test === null || typeof splits.test !== 'object') continue;
        const trainSummary = summarizeSplit(splits.train as ReplayJson, 'train');
        const testSummary = summarizeSplit(splits.test as ReplayJson, 'test');
        const previous = result.get(symbol);
        result.set(symbol, {
          attempts: (previous?.attempts ?? 0) + 1,
          maxTrainFills: Math.max(
            previous?.maxTrainFills ?? 0,
            numberValue(trainSummary.tradeCount),
          ),
          maxTestFills: Math.max(previous?.maxTestFills ?? 0, numberValue(testSummary.tradeCount)),
          maxTrainDurationMs: Math.max(
            previous?.maxTrainDurationMs ?? 0,
            numberValue(trainSummary.durationMs),
          ),
          paths: [...(previous?.paths ?? []), path].slice(-20),
        });
      } catch {
        // Invalid, partial, or unrelated JSON does not become replay evidence.
      }
    }
  };
  walk(resultsDir);
  return result;
}

function classifyPriorCoverage(
  prior: PriorReplayCoverage | null,
): ScreeningResult['priorCoverageClass'] {
  if (prior === null || prior.attempts === 0) return 'UNCOVERED';
  if (
    prior.maxTrainFills >= STRICT_MIN_TRADES_PER_SPLIT &&
    prior.maxTestFills >= STRICT_MIN_TRADES_PER_SPLIT &&
    prior.maxTrainDurationMs >= STRICT_MIN_SPLIT_MS
  ) {
    return 'SUFFICIENT';
  }
  return 'INSUFFICIENT';
}

function emptyScreeningResult(input: {
  source: SourcePair;
  symbol: string;
  venues: readonly string[];
  window: FixedWindow;
  prior: PriorReplayCoverage | null;
  reasons: string[];
  error: string | null;
}): ScreeningResult {
  return {
    sourceId: input.source.id,
    sourceLabel: input.source.label,
    ticksDb: input.source.ticksDbPath,
    tradesDb: input.source.tradesDbPath,
    symbol: input.symbol,
    base: input.symbol.split('/')[0] ?? input.symbol,
    venues: [...input.venues],
    fixedWindow: input.window,
    window: {
      firstAt: input.window.startAt,
      lastAt: input.window.endAt,
      initialAt: input.window.startAt,
      cutoffAt: input.window.startAt,
      scanDurationMs: 0,
    },
    coverage: [],
    priorReplay: input.prior,
    priorCoverageClass: classifyPriorCoverage(input.prior),
    acceptedTrades: 0,
    bidirectionalCeiling: 0,
    directions: [],
    publicTrades: [],
    constraints: {},
    screeningStatus: 'DIAGNOSTIC',
    screeningReasons: input.reasons,
    error: input.error,
  };
}

function scanMarket(
  source: SourcePair,
  symbol: string,
  window: FixedWindow,
  metadata: Map<string, MarketMetadata>,
  options: ScanOptions,
  prior: PriorReplayCoverage | null,
): ScreeningResult {
  const normalizedMarkets = new Map<string, MarketMetadata>();
  const constraints = new Map<string, TakerOrderConstraint>();
  for (const venueId of options.venues) {
    const market = metadata.get(makerMarketKey(venueId, symbol));
    if (market === undefined) {
      return emptyScreeningResult({
        source,
        symbol,
        venues: options.venues,
        window,
        prior,
        reasons: [`missing_market_metadata:${venueId}`],
        error: null,
      });
    }
    const canonical = canonicalMarketForEvaluation(market);
    try {
      constraints.set(venueId, requireTakerOrderConstraint(canonical));
    } catch (error) {
      return emptyScreeningResult({
        source,
        symbol,
        venues: options.venues,
        window,
        prior,
        reasons: [`invalid_market_constraints:${venueId}:${errorMessage(error)}`],
        error: null,
      });
    }
    normalizedMarkets.set(venueId, canonical);
  }
  const scanWindowDb = resolve(
    '.audit-tmp/ds-k-scan-windows',
    `${createHash('sha256')
      .update(`${source.id}|${symbol}|${window.startAt}|${window.endAt}|${options.depth}`)
      .digest('hex')
      .slice(0, 20)}.sqlite`,
  );
  try {
    prepareCandidateDatabase({
      destination: scanWindowDb,
      source,
      symbol,
      venues: options.venues,
      startAt: window.startAt,
      endAt: window.endAt,
    });
    const data = loadMakerQueueData({
      ticksDbPath: scanWindowDb,
      tradesDbPath: scanWindowDb,
      venues: options.venues,
      symbols: [symbol],
      maxBookDepth: options.depth,
    });
    const booksInWindow: TickBook[] = asTickBooks(data.books)
      .filter((book) => book.fetchedAt >= window.startAt && book.fetchedAt <= window.endAt)
      .map((book) => {
        const market = normalizedMarkets.get(book.venueId)!;
        if (book.exchangeSymbol === market.exchangeSymbol) return book;
        const normalized = normalizeBookForMarket(
          {
            venueId: book.venueId,
            exchangeSymbol: book.exchangeSymbol ?? market.exchangeSymbol,
            fetchedAt: book.fetchedAt,
            receivedAt: book.fetchedAt,
            asks: book.asks,
            bids: book.bids,
            source: 'websocket',
          },
          market,
        );
        return { ...book, bids: normalized.bids, asks: normalized.asks };
      })
      .sort((left, right) => left.fetchedAt - right.fetchedAt || left.id - right.id);
    const tradesInWindow = data.trades
      .filter((trade) => trade.availableAt >= window.startAt && trade.availableAt <= window.endAt)
      .sort((left, right) => left.availableAt - right.availableAt || left.id - right.id);
    if (booksInWindow.length === 0) throw new Error('no books inside fixed window');
    const booksByVenue = new Map<string, TickBook[]>();
    const tradesByVenue = new Map<string, typeof tradesInWindow>();
    for (const venueId of options.venues) {
      booksByVenue.set(
        venueId,
        booksInWindow.filter((book) => book.venueId === venueId),
      );
      tradesByVenue.set(
        venueId,
        tradesInWindow.filter((trade) => trade.venueId === venueId),
      );
    }
    const missingVenue = options.venues.find(
      (venueId) => (booksByVenue.get(venueId)?.length ?? 0) === 0,
    );
    if (missingVenue !== undefined) throw new Error(`missing venue books:${missingVenue}`);
    const firstAt = booksInWindow[0]!.fetchedAt;
    const lastAt = booksInWindow[booksInWindow.length - 1]!.fetchedAt;
    const initialAt = Math.max(
      ...options.venues.map((venueId) => booksByVenue.get(venueId)![0]!.fetchedAt),
    );
    const cutoffAt = computeCutoffAt(firstAt, lastAt, options.trainFraction);
    const triggerBooks = booksInWindow.filter((book) =>
      trainingWindowContains(book.fetchedAt, initialAt, cutoffAt),
    );
    const activityPrefixes = new Map<string, TradeActivityPrefix>();
    for (const venueId of options.venues) {
      activityPrefixes.set(venueId, buildTradeActivityPrefix(tradesByVenue.get(venueId) ?? []));
    }
    const directionSummaries = new Map<string, ReturnType<typeof createDirectionSummary>>();
    for (const buyVenueId of options.venues) {
      for (const sellVenueId of options.venues) {
        if (buyVenueId === sellVenueId) continue;
        directionSummaries.set(
          `${buyVenueId}->${sellVenueId}`,
          createDirectionSummary(buyVenueId, sellVenueId, triggerBooks.length),
        );
      }
    }
    const claimed = new Map<string, TakerExecutionTradeActivity>();
    for (const trigger of triggerBooks) {
      const executionAt = trigger.fetchedAt + options.latencyMs;
      for (const buyVenueId of options.venues) {
        for (const sellVenueId of options.venues) {
          if (buyVenueId === sellVenueId) continue;
          const summary = directionSummaries.get(`${buyVenueId}->${sellVenueId}`)!;
          const selected = selectExecutionBooksAt({
            buyBooks: booksByVenue.get(buyVenueId) ?? [],
            sellBooks: booksByVenue.get(sellVenueId) ?? [],
            executionTime: executionAt,
            maxGapMs: options.maxBookAgeMs,
          });
          if (selected.ok === false) {
            if (selected.reason === 'no_execution_book') summary.executionBookMissing += 1;
            else if (selected.reason === 'stale_execution_book') summary.executionBookStale += 1;
            else summary.executionGapExceeded += 1;
            continue;
          }
          const evaluation = evaluateExecutablePair({
            buyBook: selected.selection.buyBook,
            sellBook: selected.selection.sellBook,
            requestedQuoteUsd: options.tradeNotionalUsd,
            buyFeeBps: options.fees[buyVenueId]!,
            sellFeeBps: options.fees[sellVenueId]!,
            constraint: commonTakerOrderConstraint(
              constraints.get(buyVenueId)!,
              constraints.get(sellVenueId)!,
            ),
          });
          if (!evaluation.ok) {
            summary.depthLimited += 1;
            continue;
          }
          if (!takerNetPassesThreshold(evaluation.evaluation.netBps, options.minExecutableNetBps)) {
            summary.belowNet += 1;
            continue;
          }
          const buyActivity = tradeActivityAtOrBefore(
            activityPrefixes.get(buyVenueId)!,
            executionAt,
          );
          const sellActivity = tradeActivityAtOrBefore(
            activityPrefixes.get(sellVenueId)!,
            executionAt,
          );
          const executionKey = `${buyVenueId}->${sellVenueId}:${takerExecutionOpportunityKey({
            buyBook: selected.selection.buyBook,
            sellBook: selected.selection.sellBook,
          })}`;
          const claimedNew = claimTakerExecutionOpportunity(claimed, executionKey, {
            buyVenueBuyAggressorCount: buyActivity.buyAggressorCount,
            sellVenueSellAggressorCount: sellActivity.sellAggressorCount,
            buyVenueBuyAggressorBaseQty: buyActivity.buyAggressorBaseQty,
            sellVenueSellAggressorBaseQty: sellActivity.sellAggressorBaseQty,
            requiredBuyVenueBuyBaseQty: evaluation.evaluation.baseAmount,
            requiredSellVenueSellBaseQty: evaluation.evaluation.baseAmount,
          });
          if (!claimedNew) {
            summary.duplicateSuppressed += 1;
            continue;
          }
          summary.acceptedTrades += 1;
          summary.acceptedNetBps.push(evaluation.evaluation.netBps);
          summary.acceptedBuyQuoteUsdTotal = summary.acceptedBuyQuoteUsdTotal.plus(
            evaluation.evaluation.buyQuoteUsd,
          );
          summary.acceptedCashFlowUsdTotal = summary.acceptedCashFlowUsdTotal.plus(
            evaluation.evaluation.cashFlowUsd,
          );
          summary.acceptedBaseAmountTotal = summary.acceptedBaseAmountTotal.plus(
            evaluation.evaluation.baseAmount,
          );
          summary.acceptedLevelsTotal +=
            evaluation.evaluation.buyLevelsConsumed + evaluation.evaluation.sellLevelsConsumed;
        }
      }
    }
    const directions = [...directionSummaries.values()].map(finalizeDirection);
    const acceptedTrades = directions.reduce((sum, direction) => sum + direction.acceptedTrades, 0);
    const nonZeroDirections = directions
      .map((direction) => direction.acceptedTrades)
      .filter((count) => count > 0);
    const bidirectionalCeiling =
      nonZeroDirections.length < 2
        ? 0
        : Math.min(acceptedTrades, 2 * Math.min(...nonZeroDirections) + 1);
    const scanDurationMs = cutoffAt - initialAt;
    const screeningReasons: string[] = [];
    if (scanDurationMs < STRICT_MIN_SPLIT_MS) screeningReasons.push('SCAN_DURATION_BELOW_30M');
    if (nonZeroDirections.length < 2) screeningReasons.push('ONE_WAY_ONLY');
    if (bidirectionalCeiling < STRICT_MIN_TRADES_PER_SPLIT) {
      screeningReasons.push('BIDIRECTIONAL_FILL_CEILING_BELOW_50');
    }
    const publicTradeRows = options.venues.map((venueId) => {
      const rows = tradesByVenue.get(venueId) ?? [];
      return {
        venueId,
        rows: rows.length,
        buyAggressorRows: rows.filter((trade) => trade.aggressorSide === 'buy').length,
        sellAggressorRows: rows.filter((trade) => trade.aggressorSide === 'sell').length,
        firstAt: rows[0]?.availableAt ?? null,
        lastAt: rows[rows.length - 1]?.availableAt ?? null,
      };
    });
    return {
      sourceId: source.id,
      sourceLabel: source.label,
      ticksDb: source.ticksDbPath,
      tradesDb: source.tradesDbPath,
      symbol,
      base: symbol.split('/')[0] ?? symbol,
      venues: [...options.venues],
      fixedWindow: window,
      window: { firstAt, lastAt, initialAt, cutoffAt, scanDurationMs },
      coverage: [],
      priorReplay: prior,
      priorCoverageClass: classifyPriorCoverage(prior),
      acceptedTrades,
      bidirectionalCeiling,
      directions,
      publicTrades: publicTradeRows,
      constraints: Object.fromEntries(
        [...constraints].map(([venueId, constraint]) => [
          venueId,
          {
            amountStep: decimalJson(constraint.amountStep),
            minAmount: constraint.minAmount === null ? null : decimalJson(constraint.minAmount),
            minNotional:
              constraint.minNotional === null ? null : decimalJson(constraint.minNotional),
          },
        ]),
      ),
      screeningStatus: screeningReasons.length === 0 ? 'SCREEN_PASS' : 'DIAGNOSTIC',
      screeningReasons,
      error: null,
    };
  } catch (error) {
    return emptyScreeningResult({
      source,
      symbol,
      venues: options.venues,
      window,
      prior,
      reasons: ['SCAN_ERROR'],
      error: errorMessage(error),
    });
  } finally {
    removeSqliteArtifacts(scanWindowDb);
  }
}

function candidateSortValue(result: ScreeningResult): number[] {
  const classRank =
    result.priorCoverageClass === 'UNCOVERED'
      ? 0
      : result.priorCoverageClass === 'INSUFFICIENT'
        ? 1
        : 2;
  const screenRank = result.screeningStatus === 'SCREEN_PASS' ? 0 : 1;
  const directionCounts = result.directions.map((direction) => direction.acceptedTrades);
  const directionFloor = directionCounts.length === 0 ? 0 : Math.min(...directionCounts);
  return [screenRank, classRank, -result.bidirectionalCeiling, -directionFloor];
}

function compareCandidates(left: ScreeningResult, right: ScreeningResult): number {
  const leftValues = candidateSortValue(left);
  const rightValues = candidateSortValue(right);
  for (let index = 0; index < leftValues.length; index += 1) {
    const difference = leftValues[index]! - rightValues[index]!;
    if (difference !== 0) return difference;
  }
  return left.symbol.localeCompare(right.symbol);
}

function selectCandidates(results: readonly ScreeningResult[], maximum: number): ScreeningResult[] {
  const eligible = results.filter(
    (result) =>
      result.error === null &&
      result.priorCoverageClass !== 'SUFFICIENT' &&
      result.window.scanDurationMs >= STRICT_MIN_SPLIT_MS,
  );
  const passing = eligible.filter((result) => result.screeningStatus === 'SCREEN_PASS');
  const pool = (passing.length > 0 ? passing : eligible).sort(compareCandidates);
  const selected: ScreeningResult[] = [];
  const seenBases = new Set<string>();
  for (const result of pool) {
    if (seenBases.has(result.base)) continue;
    seenBases.add(result.base);
    selected.push(result);
    if (selected.length >= maximum) break;
  }
  return selected;
}

function screeningCsv(results: readonly ScreeningResult[]): string {
  const header = [
    'source_id',
    'source_label',
    'symbol',
    'prior_coverage',
    'prior_attempts',
    'prior_max_train_fills',
    'window_start_at',
    'window_end_at',
    'scan_start_at',
    'scan_end_at',
    'scan_duration_ms',
    'accepted_trades',
    'bidirectional_ceiling',
    'direction_counts',
    'screening_status',
    'reasons',
    'error',
  ].join(',');
  const rows = results.map((result) => {
    const directions = result.directions
      .map((direction) => `${direction.direction}=${direction.acceptedTrades}`)
      .join('|');
    return [
      result.sourceId,
      result.sourceLabel,
      result.symbol,
      result.priorCoverageClass,
      result.priorReplay?.attempts ?? 0,
      result.priorReplay?.maxTrainFills ?? 0,
      result.fixedWindow.startAt,
      result.fixedWindow.endAt,
      result.window.initialAt,
      result.window.cutoffAt,
      result.window.scanDurationMs,
      result.acceptedTrades,
      result.bidirectionalCeiling,
      directions,
      result.screeningStatus,
      result.screeningReasons.join('|'),
      result.error ?? '',
    ]
      .map((value) => {
        const text = String(value);
        return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
      })
      .join(',');
  });
  return `${header}\n${rows.join('\n')}\n`;
}

function replayCommand(input: {
  preparedDb: string;
  symbol: string;
  snapshotStartAt: number;
  snapshotEndAt: number;
  cutoffAt: number;
  metadataPath: string;
  outputPath: string;
  options: ScanOptions;
}): string[] {
  return [
    'npx',
    'tsx',
    'scripts/replay-taker-inventory.ts',
    '--db',
    input.preparedDb,
    '--trades-db',
    input.preparedDb,
    '--symbol',
    input.symbol,
    '--snapshot-start',
    String(input.snapshotStartAt),
    '--snapshot-end',
    String(input.snapshotEndAt),
    '--cutoff-at',
    String(input.cutoffAt),
    '--venues',
    input.options.venues.join(','),
    '--latency-ms',
    String(input.options.latencyMs),
    '--max-book-age-ms',
    String(input.options.maxBookAgeMs),
    '--train-fraction',
    String(input.options.trainFraction),
    '--initial-usdt',
    '5',
    '--initial-base-usd',
    '5',
    '--trade-notional-usd',
    input.options.tradeNotionalUsd.toFixed(),
    '--min-executable-net-bps',
    input.options.minExecutableNetBps.toFixed(),
    '--fees',
    Object.entries(input.options.fees)
      .map(([venueId, fee]) => `${venueId}=${fee.toFixed()}`)
      .join(','),
    '--depth',
    String(input.options.depth),
    '--market-metadata',
    input.metadataPath,
    '--out',
    input.outputPath,
  ];
}

function removeSqliteArtifacts(path: string): void {
  for (const suffix of ['', '-wal', '-shm']) {
    const target = `${path}${suffix}`;
    if (existsSync(target)) rmSync(target, { force: true });
  }
}

function prepareCandidateDatabase(input: {
  destination: string;
  source: SourcePair;
  symbol: string;
  venues: readonly string[];
  startAt: number;
  endAt: number;
}): { ticks: number; trades: number; events: number } {
  mkdirSync(dirname(input.destination), { recursive: true });
  removeSqliteArtifacts(input.destination);
  return withStableDatabases([input.source.ticksDbPath, input.source.tradesDbPath], () => {
    const database = new DatabaseSync(input.destination);
    try {
      database.exec('PRAGMA journal_mode = OFF');
      database.exec('PRAGMA synchronous = OFF');
      database.exec('PRAGMA busy_timeout = 30000');
      database.exec(`ATTACH DATABASE '${sqlPath(input.source.ticksDbPath)}' AS ticks`);
      database.exec(`
        CREATE TABLE tick_books AS
        SELECT * FROM ticks.tick_books
        WHERE UPPER(unified_symbol) = ${sqlString(input.symbol)}
          AND venue_id IN (${input.venues.map(sqlString).join(', ')})
          AND source = 'websocket'
          AND (error IS NULL OR error = '')
          AND received_at >= ${input.startAt}
          AND received_at <= ${input.endAt}
        ORDER BY received_at, id;
        CREATE INDEX idx_tick_books_lookup ON tick_books(venue_id, unified_symbol, received_at);
      `);
      database.exec('DETACH DATABASE ticks');
      database.exec(`ATTACH DATABASE '${sqlPath(input.source.tradesDbPath)}' AS trades`);
      database.exec(`
        CREATE TABLE public_trades AS
        SELECT * FROM trades.public_trades
        WHERE UPPER(unified_symbol) = ${sqlString(input.symbol)}
          AND venue_id IN (${input.venues.map(sqlString).join(', ')})
          AND local_received_at >= ${input.startAt}
          AND local_received_at <= ${input.endAt}
        ORDER BY local_received_at, id;
        CREATE INDEX idx_public_trades_lookup ON public_trades(venue_id, exchange_symbol, local_received_at);
        CREATE TABLE public_trade_stream_events AS
        SELECT * FROM trades.public_trade_stream_events
        WHERE venue_id IN (${input.venues.map(sqlString).join(', ')})
          AND (UPPER(unified_symbol) = ${sqlString(input.symbol)} OR unified_symbol IS NULL)
          AND (event = 'watch_started' OR (observed_at >= ${input.startAt} AND observed_at <= ${input.endAt}))
        ORDER BY observed_at, id;
      `);
      database.exec('DETACH DATABASE trades');
      const counts = {
        ticks: numberValue(
          (database.prepare('SELECT COUNT(*) AS n FROM tick_books').get() as JsonRecord).n,
        ),
        trades: numberValue(
          (database.prepare('SELECT COUNT(*) AS n FROM public_trades').get() as JsonRecord).n,
        ),
        events: numberValue(
          (
            database
              .prepare('SELECT COUNT(*) AS n FROM public_trade_stream_events')
              .get() as JsonRecord
          ).n,
        ),
      };
      if (counts.ticks === 0) throw new Error(`prepared candidate DB empty: ${input.symbol}`);
      if (counts.trades === 0)
        throw new Error(`prepared candidate DB has no public trades: ${input.symbol}`);
      return counts;
    } finally {
      database.close();
    }
  });
}

function writeSummaryMarkdown(input: {
  path: string;
  coverage: readonly SourceCoverage[];
  results: readonly ScreeningResult[];
  selected: readonly ScreeningResult[];
  commands: readonly { symbol: string; command: string }[];
  options: ScanOptions;
  discovery: SourceDiscovery;
}): void {
  const coveredSources = input.coverage.filter((source) => source.markets.length > 0).length;
  const totalMarkets = input.coverage.reduce((sum, source) => sum + source.markets.length, 0);
  const screenPasses = input.results.filter((result) => result.screeningStatus === 'SCREEN_PASS');
  const lines: string[] = [
    '# DS-K Historical Scan',
    '',
    `Generated: ${new Date().toISOString()}`,
    '',
    '## Data coverage',
    '',
    `- Source pairs with measurable markets: ${coveredSources}`,
    `- Market/venue coverage rows: ${totalMarkets}`,
    `- Excluded directories: ${input.discovery.excludedDirectories.map((name) => `data/ticks/${name}`).join(', ')}`,
    `- Skipped active databases (WAL/journal modified within ${Math.round(input.discovery.activeWriteWindowMs / 1_000)} s): ${input.discovery.skippedActive.length}`,
    `- Fixed window policy: first ${input.options.maxWindowMs / 60_000} minutes of both-venue coverage, train fraction ${input.options.trainFraction}.`,
    '- Boundary semantics: outer snapshot bounds are inclusive; with train fraction 0.5, train is `[startAt, cutoffAt)` and test is `[cutoffAt, endAt]`.',
    '',
    '## Screening',
    '',
    `- Markets scanned: ${input.results.length}`,
    `- Screen passes: ${screenPasses.length}`,
    `- Parameters: ${input.options.tradeNotionalUsd.toFixed()} USDT clip, ${input.options.latencyMs} ms execution delay, max book age ${input.options.maxBookAgeMs} ms, fees ${Object.entries(
      input.options.fees,
    )
      .map(([venueId, fee]) => `${venueId}=${fee.toFixed()}bps`)
      .join(', ')}, min executable net ${input.options.minExecutableNetBps.toFixed()} bps.`,
    '',
    '| Symbol | Source | Prior | Accepted | Bidir ceiling | Status |',
    '| --- | --- | --- | ---: | ---: | --- |',
    ...input.results
      .slice()
      .sort(compareCandidates)
      .slice(0, 40)
      .map(
        (result) =>
          `| ${result.symbol} | ${result.sourceLabel} | ${result.priorCoverageClass} | ${result.acceptedTrades} | ${result.bidirectionalCeiling} | ${result.screeningStatus}${result.screeningReasons.length > 0 ? ` (${result.screeningReasons.join(', ')})` : ''} |`,
      ),
    '',
    '## Selected for real replay',
    '',
    ...(input.selected.length === 0
      ? ['- None reached the fixed 30-minute training-window selection rule.']
      : input.selected.map(
          (result) =>
            `- ${result.symbol}: ${result.sourceLabel}, ${result.acceptedTrades} accepted probes, bidirectional ceiling ${result.bidirectionalCeiling}, prior ${result.priorCoverageClass}.`,
        )),
    '',
    '## Replay commands',
    '',
    '```powershell',
    ...input.commands.map((entry) => `# ${entry.symbol}\n${entry.command}`),
    '```',
    '',
    '## Qualification rule',
    '',
    'A positive replay result is accepted only when train and test each contain at least 50 complete two-leg fills, are at least 30 minutes long, contain both directions, have complete liquidation, keep balances non-negative, preserve cash conservation, and beat same-inventory buy-hold liquidation in the frozen test window.',
    '',
  ];
  writeFileSync(input.path, `${lines.join('\n')}\n`, 'utf8');
}

function summarizeReplays(outDir: string): void {
  const entries: JsonRecord[] = [];
  for (const entry of readdirSync(outDir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.startsWith('replay-') || !entry.name.endsWith('.json'))
      continue;
    const path = join(outDir, entry.name);
    try {
      const payload = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, '')) as ReplayJson;
      const splits = (payload.splits ?? {}) as ReplayJson;
      const verdict = evaluateVerdict({
        mode: 'FINAL' as RunMode,
        selected: true,
        replayError: null,
        feeCurrencyVerified: payload.feeModel?.strictEligible === true,
        assetIdentityVerified: payload.assetIdentity?.verified === true,
        train: (splits.train ?? null) as ReplayJson | null,
        test: (splits.test ?? null) as ReplayJson | null,
        continuous: (payload.continuous ?? null) as ReplayJson | null,
      });
      entries.push({
        path,
        symbol: payload.symbol ?? null,
        replayStrict: payload.strict ?? null,
        verdict,
        summary: {
          train: summarizeSplit((splits.train ?? null) as ReplayJson | null, 'train'),
          test: summarizeSplit((splits.test ?? null) as ReplayJson | null, 'test'),
          continuous: summarizeSplit(
            (payload.continuous ?? null) as ReplayJson | null,
            'continuous',
          ),
        },
      });
    } catch (error) {
      entries.push({ path, error: errorMessage(error) });
    }
  }
  writeJson(resolve(outDir, 'replay-summary.json'), {
    generatedAt: new Date().toISOString(),
    entries,
  });
  console.log(JSON.stringify({ out: resolve(outDir, 'replay-summary.json'), entries }, null, 2));
}

async function main(options: MainOptions): Promise<void> {
  if (options.summarizeReplayDir !== null) {
    summarizeReplays(options.summarizeReplayDir);
    return;
  }
  mkdirSync(options.outDir, { recursive: true });
  let sources: SourcePair[];
  let coverage: SourceCoverage[];
  let results: ScreeningResult[];
  let discovery: SourceDiscovery;
  if (options.selectionOnly) {
    const coveragePayload = JSON.parse(
      readFileSync(resolve(options.outDir, 'coverage.json'), 'utf8'),
    ) as { sources: SourceCoverage[] };
    const screeningPayload = JSON.parse(
      readFileSync(resolve(options.outDir, 'screening.json'), 'utf8'),
    ) as { results: ScreeningResult[] };
    coverage = coveragePayload.sources;
    results = screeningPayload.results;
    sources = coverage.map((sourceCoverage) => sourceCoverage.source);
    discovery = {
      pairs: sources,
      skippedActive: [],
      excludedDirectories: [EXCLUDED_DIRECTORY],
      activeWriteWindowMs: DEFAULT_ACTIVE_WRITE_WINDOW_MS,
    };
  } else {
    const metadataRaw = JSON.parse(
      readFileSync(options.metadataPath, 'utf8').replace(/^\uFEFF/, ''),
    ) as unknown;
    const metadata = parseMarketMetadataBundle(metadataRaw, options.venues, 'all');
    discovery = discoverSourceInventory(options.rootDir);
    sources = discovery.pairs;
    coverage = sources.map(readSourceCoverage);
    const priorCoverage = priorCoverageMap('data/backtests');
    results = [];
    for (const sourceCoverage of coverage) {
      if (sourceCoverage.error !== null) continue;
      const source = sourceCoverage.source;
      const bySymbol = new Map<string, MarketCoverageRow[]>();
      for (const row of sourceCoverage.markets) {
        bySymbol.set(row.symbol, [...(bySymbol.get(row.symbol) ?? []), row]);
      }
      for (const [symbol, rows] of bySymbol) {
        const venueRows = options.venues.map((venueId) =>
          rows.find((row) => row.venueId === venueId),
        );
        if (
          venueRows.some(
            (row) => row === undefined || row.websocketRows <= 0 || row.usableTradeRows <= 0,
          )
        ) {
          continue;
        }
        const window = chooseFixedWindow(rows, options.maxWindowMs);
        if (window === null || window.durationMs < options.minScanWindowMs) continue;
        console.error(`[scan] ${symbol} ${source.label}`);
        const result = scanMarket(
          source,
          symbol,
          window,
          metadata,
          options,
          priorCoverage.get(symbol) ?? null,
        );
        result.coverage = rows;
        results.push(result);
        console.error(
          `[scan] ${symbol} accepted=${result.acceptedTrades} ceiling=${result.bidirectionalCeiling} ${result.screeningStatus}`,
        );
      }
    }
  }
  results.sort(compareCandidates);
  const sourceByKey = new Map(sources.map((source) => [source.id, source]));
  const selected = selectCandidates(results, options.maxCandidates);
  const preparedDir = resolve(options.outDir, 'prepared');
  const commands: { symbol: string; command: string }[] = [];
  const selections: JsonRecord[] = [];
  for (const candidate of selected) {
    const source = sourceByKey.get(candidate.sourceId);
    if (source === undefined) continue;
    const destination = resolve(
      preparedDir,
      `${candidate.base.toLowerCase()}-${sourceLabel(source.label)}.sqlite`,
    );
    const outputPath = resolve(options.outDir, `replay-${candidate.base.toLowerCase()}.json`);
    let preparation: { ticks: number; trades: number; events: number } | null = null;
    if (options.prepareCandidates) {
      try {
        preparation = prepareCandidateDatabase({
          destination,
          source,
          symbol: candidate.symbol,
          venues: options.venues,
          startAt: candidate.fixedWindow.startAt,
          endAt: candidate.fixedWindow.endAt,
        });
      } catch (error) {
        selections.push({
          symbol: candidate.symbol,
          sourceId: candidate.sourceId,
          preparationError: errorMessage(error),
        });
        continue;
      }
    }
    const args = replayCommand({
      preparedDb: destination,
      symbol: candidate.symbol,
      snapshotStartAt: candidate.fixedWindow.startAt,
      snapshotEndAt: candidate.fixedWindow.endAt,
      cutoffAt: candidate.window.cutoffAt,
      metadataPath: resolve(options.metadataPath),
      outputPath,
      options,
    });
    const command = args.map((value) => (/\s/.test(value) ? `"${value}"` : value)).join(' ');
    commands.push({ symbol: candidate.symbol, command });
    selections.push({
      symbol: candidate.symbol,
      sourceId: candidate.sourceId,
      sourceLabel: candidate.sourceLabel,
      ticksDb: candidate.ticksDb,
      tradesDb: candidate.tradesDb,
      fixedWindow: candidate.fixedWindow,
      scanWindow: candidate.window,
      acceptedTrades: candidate.acceptedTrades,
      bidirectionalCeiling: candidate.bidirectionalCeiling,
      priorCoverageClass: candidate.priorCoverageClass,
      screeningStatus: candidate.screeningStatus,
      screeningReasons: candidate.screeningReasons,
      preparedDb: preparation === null ? null : destination,
      preparedRows: preparation,
      replayOutput: outputPath,
      command,
    });
  }
  writeJson(resolve(options.outDir, 'coverage.json'), {
    generatedAt: new Date().toISOString(),
    root: resolve(options.rootDir),
    excludedDirectory: EXCLUDED_DIRECTORY,
    excludedDirectories: discovery.excludedDirectories,
    activeWriteWindowMs: discovery.activeWriteWindowMs,
    skippedActiveDatabases: discovery.skippedActive,
    sources: coverage,
  });
  writeJson(resolve(options.outDir, 'screening.json'), {
    generatedAt: new Date().toISOString(),
    parameters: {
      venues: options.venues,
      feesBps: Object.fromEntries(
        Object.entries(options.fees).map(([venueId, fee]) => [venueId, numberJson(fee)]),
      ),
      latencyMs: options.latencyMs,
      maxBookAgeMs: options.maxBookAgeMs,
      trainFraction: options.trainFraction,
      maxWindowMs: options.maxWindowMs,
      minScanWindowMs: options.minScanWindowMs,
      tradeNotionalUsd: numberJson(options.tradeNotionalUsd),
      minExecutableNetBps: numberJson(options.minExecutableNetBps),
      depth: options.depth,
      strictMinTradesPerSplit: STRICT_MIN_TRADES_PER_SPLIT,
      strictMinSplitMs: STRICT_MIN_SPLIT_MS,
      candidateWindowPolicy: 'first_two_hours_then_chronological_train_half_only',
    },
    results,
  });
  writeFileSync(resolve(options.outDir, 'screening.csv'), screeningCsv(results), 'utf8');
  writeJson(resolve(options.outDir, 'selected.json'), {
    generatedAt: new Date().toISOString(),
    selected: selections,
    commands,
    note: 'Candidate selection uses only the chronological training segment. Replay outputs are frozen and must not be used to retune parameters.',
  });
  writeJson(resolve(options.outDir, 'manifest.json'), {
    generatedAt: new Date().toISOString(),
    root: resolve(options.rootDir),
    excludedDirectory: EXCLUDED_DIRECTORY,
    parameters: {
      venues: options.venues,
      fees: Object.fromEntries(
        Object.entries(options.fees).map(([venueId, fee]) => [venueId, fee.toFixed()]),
      ),
      latencyMs: options.latencyMs,
      maxBookAgeMs: options.maxBookAgeMs,
      trainFraction: options.trainFraction,
      maxWindowMs: options.maxWindowMs,
      minScanWindowMs: options.minScanWindowMs,
      tradeNotionalUsd: options.tradeNotionalUsd.toFixed(),
      minExecutableNetBps: options.minExecutableNetBps.toFixed(),
      depth: options.depth,
    },
    metadataPath: resolve(options.metadataPath),
    sourcePairs: sources.length,
    scannedMarkets: results.length,
    selectedSymbols: selected.map((result) => result.symbol),
    commands,
  });
  writeSummaryMarkdown({
    path: resolve(options.outDir, 'summary.md'),
    coverage,
    results,
    selected,
    commands,
    options,
    discovery,
  });
  console.log(
    JSON.stringify(
      {
        outDir: resolve(options.outDir),
        sourcePairs: sources.length,
        coverageMarkets: coverage.reduce((sum, source) => sum + source.markets.length, 0),
        scannedMarkets: results.length,
        screenPasses: results
          .filter((result) => result.screeningStatus === 'SCREEN_PASS')
          .map((result) => ({
            symbol: result.symbol,
            source: result.sourceLabel,
            acceptedTrades: result.acceptedTrades,
            bidirectionalCeiling: result.bidirectionalCeiling,
            priorCoverage: result.priorCoverageClass,
          })),
        selected: selections,
      },
      null,
      2,
    ),
  );
}

function parseMainOptions(): MainOptions {
  const venues = listArg('--venues', 'gateio,bitget').map((venue) => venue.toLowerCase());
  const fees = parseFees(arg('--fees', DEFAULT_FEES));
  for (const venueId of venues) {
    if (fees[venueId] === undefined) throw new Error(`missing taker fee for venue ${venueId}`);
  }
  const latencyMs = integerArg('--latency-ms', 250);
  const maxBookAgeMs = integerArg('--max-book-age-ms', 5000);
  const trainFraction = Number(arg('--train-fraction', '0.5'));
  if (!Number.isFinite(trainFraction) || trainFraction <= 0 || trainFraction >= 1) {
    throw new Error('--train-fraction must be between 0 and 1');
  }
  const maxWindowMs = integerArg('--max-window-ms', 2 * 60 * 60 * 1_000, 1);
  const minScanWindowMs = integerArg('--min-scan-window-ms', 10 * 60 * 1_000, 1);
  const tradeNotionalUsd = decimalArg('--trade-notional-usd', '5');
  if (tradeNotionalUsd.lte(0)) throw new Error('--trade-notional-usd must be positive');
  const depth = integerArg('--depth', 20, 1);
  const maxCandidates = integerArg('--max-candidates', 4, 0);
  return {
    rootDir: resolve(arg('--root', DEFAULT_ROOT)),
    outDir: resolve(arg('--out', DEFAULT_OUT)),
    metadataPath: resolve(arg('--market-metadata', DEFAULT_METADATA)),
    venues,
    fees,
    latencyMs,
    maxBookAgeMs,
    trainFraction,
    maxWindowMs,
    minScanWindowMs,
    tradeNotionalUsd,
    minExecutableNetBps: decimalArg('--min-net-bps', '0'),
    depth,
    maxCandidates,
    prepareCandidates: !hasArg('--no-prepare'),
    summarizeReplayDir: hasArg('--summarize-replays') ? resolve(arg('--out', DEFAULT_OUT)) : null,
    selectionOnly: hasArg('--selection-only'),
  };
}

const invokedPath = process.argv[1];
if (invokedPath !== undefined && import.meta.url === pathToFileURL(resolve(invokedPath)).href) {
  void main(parseMainOptions()).catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
