import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { Decimal, TEN_THOUSAND, ceilToStep, floorToStep, type MarketMetadata } from '@arb/core';
import type { BookLevel } from './tick-backtest.js';

const ZERO = new Decimal(0);
const ONE = new Decimal(1);

export const QUEUE_MODELS = [
  'touch_fill',
  'risk_averse',
  'power_prob',
  'log_prob',
  'event_taker',
] as const;
export type QueueModel = (typeof QUEUE_MODELS)[number];

export type MakerSide = 'buy' | 'sell';
export const HEDGE_STATUSES = [
  'hedged',
  'partially_hedged',
  'unhedged',
  'unknown',
  'not_applicable',
] as const;
export type HedgeStatus = (typeof HEDGE_STATUSES)[number];
export type OrderStatus = 'filled' | 'partial' | 'expired' | 'unknown';
export type AssessmentStatus = 'INSUFFICIENT_DATA' | 'UNKNOWN' | 'NO_EDGE' | 'CANDIDATE_POSITIVE';
export type MarkoutHorizon = '1s' | '10s' | '60s';
export const MARKOUT_HORIZONS: readonly MarkoutHorizon[] = ['1s', '10s', '60s'];
export const HEDGE_LATENCY_SCENARIOS_MS = [0, 100, 250, 500, 1_000] as const;
export const DEFAULT_HEDGE_LATENCY_MS = 0;
export const MARKOUT_HORIZON_MS: Readonly<Record<MarkoutHorizon, number>> = {
  '1s': 1_000,
  '10s': 10_000,
  '60s': 60_000,
};

export const MAKER_QUEUE_THRESHOLDS = {
  minOrdersPerSplit: 500,
  minFilledOrdersPerSplit: 100,
  minTwoLegFilledOrdersPerSplit: 50,
  minSplitDurationMs: 30 * 60 * 1_000,
  minDistinctMarkets: 2,
} as const;

export interface MakerQueueBook {
  id: number;
  venueId: string;
  exchangeSymbol: string;
  symbol: string;
  availableAt: number;
  exchangeTimestamp: number | null;
  source: string | null;
  bids: BookLevel[];
  asks: BookLevel[];
}

export interface MakerQueueTrade {
  id: number;
  venueId: string;
  exchangeSymbol: string;
  symbol: string;
  availableAt: number;
  exchangeTimestamp: number | null;
  price: Decimal;
  quantity: Decimal;
  aggressorSide: 'buy' | 'sell';
}

export interface MarketConstraints {
  priceStep: Decimal;
  amountStep: Decimal;
  minAmount: Decimal | null;
  minNotional: Decimal | null;
}

export interface VenueFees {
  makerBps: Decimal;
  takerBps: Decimal;
}

export interface PreseedInventoryEntry {
  baseQuantity: Decimal;
  costBasisUsd: Decimal;
  usdtBalanceUsd: Decimal;
}

export type PreseedInventoryByMarket = ReadonlyMap<string, PreseedInventoryEntry>;

export interface InventoryConstraintAudit {
  seedMarkets: string[];
  seedNavUsd: Decimal;
  seedCashUsd: Decimal;
  seedCostBasisUsd: Decimal;
  fillsSeen: number;
  fillsKept: number;
  makerFillsReduced: number;
  hedgeFillsReduced: number;
  makerBuyCashBlocked: number;
  makerSellInventoryBlocked: number;
  hedgeBuyCashBlocked: number;
  hedgeSellInventoryBlocked: number;
  zeroQuantityFills: number;
  unknownFillsDropped: number;
  unknownOrdersWithDroppedFills: number;
  minimumCashByMarket: Record<string, Decimal>;
  minimumBaseByMarket: Record<string, Decimal>;
  endingCashByMarket: Record<string, Decimal>;
  endingBaseByMarket: Record<string, Decimal>;
}

export interface InventoryConstrainedLedgerResult {
  ledger: MakerOrderLedger[];
  audit: InventoryConstraintAudit;
}

export interface MakerQueueReplayMetadata {
  dataMode: 'OBSERVED_EVENT_SUBSET' | 'CONTINUOUS_WS' | 'UNKNOWN';
  continuousRecording: boolean;
  sourceDb: string | null;
  eventCount: number | null;
}

export interface MakerQueueLoadStats {
  ticks: {
    rowsRead: number;
    websocketRows: number;
    restRows: number;
    missingSourceRows: number;
    errorRows: number;
    invalidRows: number;
    firstAt: number | null;
    lastAt: number | null;
  };
  trades: {
    rowsRead: number;
    usableRows: number;
    missingAggressorRows: number;
    missingTimestampRows: number;
    missingWsProvenanceRows: number;
    firstAt: number | null;
    lastAt: number | null;
  };
  wsMarkets: string[];
  tradeWsMarkets: string[];
  excludedMarkets: string[];
  replay: MakerQueueReplayMetadata | null;
}

function tableExists(database: DatabaseSync, table: string): boolean {
  return (
    database
      .prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(table) !== undefined
  );
}

export interface MakerQueueData {
  books: MakerQueueBook[];
  trades: MakerQueueTrade[];
  stats: MakerQueueLoadStats;
}

export interface MakerQueueLoadOptions {
  ticksDbPath: string;
  tradesDbPath: string;
  venues: readonly string[];
  symbols: readonly string[] | 'all';
  maxBookDepth?: number;
}

function readReplayExportMetadata(database: DatabaseSync): MakerQueueReplayMetadata | null {
  const table = database
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'replay_export_metadata'",
    )
    .get() as { name?: string } | undefined;
  if (table === undefined) return null;
  const rows = database
    .prepare('SELECT key, value_json FROM replay_export_metadata')
    .all() as Array<{ key: string; value_json: string }>;
  const values = new Map<string, unknown>();
  for (const row of rows) {
    try {
      values.set(String(row.key), JSON.parse(String(row.value_json)) as unknown);
    } catch {
      values.set(String(row.key), null);
    }
  }
  const rawDataMode = values.get('dataMode');
  const dataMode =
    rawDataMode === 'OBSERVED_EVENT_SUBSET'
      ? 'OBSERVED_EVENT_SUBSET'
      : rawDataMode === 'CONTINUOUS_WS'
        ? 'CONTINUOUS_WS'
        : 'UNKNOWN';
  const rawSourceDb = values.get('sourceDb');
  const rawEventCount = Number(values.get('eventCount'));
  return {
    dataMode,
    continuousRecording: values.get('continuousRecording') === true,
    sourceDb: typeof rawSourceDb === 'string' ? rawSourceDb : null,
    eventCount: Number.isInteger(rawEventCount) && rawEventCount >= 0 ? rawEventCount : null,
  };
}

interface RawTickRow {
  id: number;
  venue_id: string;
  exchange_symbol: string;
  unified_symbol: string;
  received_at: number | null;
  exchange_timestamp: number | null;
  source: string | null;
  bids_json: string | null;
  asks_json: string | null;
  error: string | null;
}

interface RawTradeRow {
  id: number;
  venue_id: string;
  exchange_symbol: string;
  unified_symbol: string;
  exchange_timestamp: number | null;
  local_received_at: number;
  price: string;
  amount: string;
  aggressor_side: string | null;
}

function normalizeVenues(venues: readonly string[]): string[] {
  const normalized = [...new Set(venues.map((venue) => venue.trim().toLowerCase()))].filter(
    Boolean,
  );
  if (normalized.length === 0) throw new Error('at least one venue is required');
  return normalized.sort();
}

function normalizeSymbols(symbols: readonly string[] | 'all'): readonly string[] | 'all' {
  if (symbols === 'all') return 'all';
  const normalized = [...new Set(symbols.map((symbol) => symbol.trim().toUpperCase()))].filter(
    Boolean,
  );
  if (normalized.length === 0) throw new Error('at least one symbol is required');
  return normalized.sort();
}

function positiveInteger(value: unknown, label: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) throw new Error(`${label} must be positive`);
  return parsed;
}

function parseStoredLevels(
  raw: string | null,
  side: 'bids' | 'asks',
  rowId: number,
  maxLevels: number,
): BookLevel[] {
  if (raw === null) throw new Error(`tick_books row ${rowId} has null ${side}_json`);
  const parsed = JSON.parse(raw) as unknown;
  if (!Array.isArray(parsed)) throw new Error(`tick_books row ${rowId} has invalid ${side}_json`);
  const levels: BookLevel[] = [];
  for (const entry of parsed) {
    if (!Array.isArray(entry) || entry.length < 2) {
      throw new Error(`tick_books row ${rowId} has an invalid ${side} level`);
    }
    const price = new Decimal(String(entry[0]));
    const amount = new Decimal(String(entry[1]));
    if (!price.isFinite() || price.lte(0) || !amount.isFinite() || amount.lte(0)) {
      throw new Error(`tick_books row ${rowId} has a non-positive ${side} level`);
    }
    levels.push({ price, amount });
  }
  levels.sort((left, right) =>
    side === 'bids' ? right.price.comparedTo(left.price) : left.price.comparedTo(right.price),
  );
  return levels.slice(0, maxLevels);
}

export function makerMarketKey(venueId: string, symbol: string): string {
  return `${venueId.trim().toLowerCase()}|${symbol.trim().toUpperCase()}`;
}
/**
 * Reads only persisted WebSocket books. REST or source-less rows are counted
 * and excluded, never promoted into continuous WebSocket data.
 */
export function loadMakerQueueData(options: MakerQueueLoadOptions): MakerQueueData {
  if (!existsSync(options.ticksDbPath))
    throw new Error(`database not found: ${options.ticksDbPath}`);
  if (!existsSync(options.tradesDbPath))
    throw new Error(`database not found: ${options.tradesDbPath}`);
  const venues = normalizeVenues(options.venues);
  const symbols = normalizeSymbols(options.symbols);
  const maxBookDepth = options.maxBookDepth ?? 20;
  if (!Number.isInteger(maxBookDepth) || maxBookDepth <= 0) {
    throw new Error('maxBookDepth must be a positive integer');
  }
  const tickDb = new DatabaseSync(options.ticksDbPath, { readOnly: true });
  const tradeDb = new DatabaseSync(options.tradesDbPath, { readOnly: true });
  try {
    if (!tableExists(tickDb, 'tick_books')) {
      throw new Error(`database has no tick_books table: ${options.ticksDbPath}`);
    }
    const publicTradesAvailable =
      tableExists(tradeDb, 'public_trades') && tableExists(tradeDb, 'public_trade_stream_events');
    const venuePlaceholders = venues.map(() => '?').join(', ');
    const symbolFilter =
      symbols === 'all'
        ? ''
        : ` AND UPPER(unified_symbol) IN (${symbols.map(() => '?').join(', ')})`;
    const symbolParams = symbols === 'all' ? [] : [...symbols];

    const tickStatement = tickDb.prepare(
      `SELECT id, venue_id, exchange_symbol, unified_symbol, received_at,
              exchange_timestamp, source, bids_json, asks_json, error
       FROM tick_books
       WHERE venue_id IN (${venuePlaceholders})${symbolFilter}
       ORDER BY received_at ASC, id ASC`,
    );
    const tickIterator = tickStatement.iterate(...venues, ...symbolParams) as IterableIterator<
      Record<string, unknown>
    >;

    const watchSymbolFilter =
      symbols === 'all'
        ? ''
        : ` AND UPPER(unified_symbol) IN (${symbols.map(() => '?').join(',')})`;
    const watchRows = publicTradesAvailable
      ? (tradeDb
          .prepare(
            `SELECT DISTINCT venue_id, exchange_symbol, unified_symbol
             FROM public_trade_stream_events
             WHERE event = 'watch_started'
               AND venue_id IN (${venuePlaceholders})
               AND exchange_symbol IS NOT NULL${watchSymbolFilter}`,
          )
          .all(...venues, ...(symbols === 'all' ? [] : [...symbols])) as unknown as Array<{
          venue_id: string;
          exchange_symbol: string;
          unified_symbol: string;
        }>)
      : [];
    const tradeWsMarkets = new Set(
      watchRows.map((row) => makerMarketKey(String(row.venue_id), String(row.exchange_symbol))),
    );

    const tradeRows = publicTradesAvailable
      ? (tradeDb
          .prepare(
            `SELECT id, venue_id, exchange_symbol, unified_symbol, exchange_timestamp,
                    local_received_at, price, amount, aggressor_side
             FROM public_trades
             WHERE venue_id IN (${venuePlaceholders})${symbolFilter}
             ORDER BY local_received_at ASC, id ASC`,
          )
          .all(...venues, ...symbolParams) as unknown as RawTradeRow[])
      : [];

    const books: MakerQueueBook[] = [];
    const trades: MakerQueueTrade[] = [];
    const wsMarkets = new Set<string>();
    const excludedMarkets = new Set<string>();
    const stats: MakerQueueLoadStats = {
      ticks: {
        rowsRead: 0,
        websocketRows: 0,
        restRows: 0,
        missingSourceRows: 0,
        errorRows: 0,
        invalidRows: 0,
        firstAt: null,
        lastAt: null,
      },
      trades: {
        rowsRead: tradeRows.length,
        usableRows: 0,
        missingAggressorRows: 0,
        missingTimestampRows: 0,
        missingWsProvenanceRows: 0,
        firstAt: null,
        lastAt: null,
      },
      wsMarkets: [],
      tradeWsMarkets: [...tradeWsMarkets].sort(),
      excludedMarkets: [],
      replay: readReplayExportMetadata(tickDb),
    };

    for (const rawRow of tickIterator) {
      stats.ticks.rowsRead += 1;
      const row = rawRow as unknown as RawTickRow;
      const venueId = String(row.venue_id).trim().toLowerCase();
      const symbol = String(row.unified_symbol).trim().toUpperCase();
      const key = makerMarketKey(venueId, symbol);
      if (row.error !== null && String(row.error).trim() !== '') {
        stats.ticks.errorRows += 1;
        excludedMarkets.add(key);
        continue;
      }
      const source = row.source === null ? null : String(row.source).trim().toLowerCase();
      if (source === null || source === '') {
        stats.ticks.missingSourceRows += 1;
        excludedMarkets.add(key);
        continue;
      }
      if (source !== 'websocket') {
        stats.ticks.restRows += 1;
        excludedMarkets.add(key);
        continue;
      }
      const availableAt = positiveInteger(row.received_at, `tick_books row ${row.id} received_at`);
      if (row.bids_json === null || row.asks_json === null) {
        stats.ticks.invalidRows += 1;
        excludedMarkets.add(key);
        continue;
      }
      let bids: BookLevel[];
      let asks: BookLevel[];
      try {
        bids = parseStoredLevels(row.bids_json, 'bids', row.id, maxBookDepth);
        asks = parseStoredLevels(row.asks_json, 'asks', row.id, maxBookDepth);
      } catch {
        stats.ticks.invalidRows += 1;
        excludedMarkets.add(key);
        continue;
      }
      if (bids.length === 0 || asks.length === 0) {
        stats.ticks.invalidRows += 1;
        excludedMarkets.add(key);
        continue;
      }
      const exchangeTimestamp =
        row.exchange_timestamp !== null && Number.isFinite(Number(row.exchange_timestamp))
          ? Math.trunc(Number(row.exchange_timestamp))
          : null;
      books.push({
        id: Number(row.id),
        venueId,
        exchangeSymbol: String(row.exchange_symbol),
        symbol,
        availableAt,
        exchangeTimestamp,
        source,
        bids,
        asks,
      });
      stats.ticks.websocketRows += 1;
      wsMarkets.add(key);
      stats.ticks.firstAt =
        stats.ticks.firstAt === null ? availableAt : Math.min(stats.ticks.firstAt, availableAt);
      stats.ticks.lastAt =
        stats.ticks.lastAt === null ? availableAt : Math.max(stats.ticks.lastAt, availableAt);
    }
    for (const row of tradeRows) {
      const venueId = String(row.venue_id).trim().toLowerCase();
      const symbol = String(row.unified_symbol).trim().toUpperCase();
      const key = makerMarketKey(venueId, symbol);
      const aggressor = String(row.aggressor_side ?? '')
        .trim()
        .toLowerCase();
      if (aggressor !== 'buy' && aggressor !== 'sell') {
        stats.trades.missingAggressorRows += 1;
        excludedMarkets.add(key);
        continue;
      }
      if (!tradeWsMarkets.has(makerMarketKey(venueId, String(row.exchange_symbol)))) {
        stats.trades.missingWsProvenanceRows += 1;
        excludedMarkets.add(key);
        continue;
      }
      const availableAt = positiveInteger(
        row.local_received_at,
        `public_trades row ${row.id} local_received_at`,
      );
      const exchangeTimestamp =
        row.exchange_timestamp !== null && Number.isFinite(Number(row.exchange_timestamp))
          ? Math.trunc(Number(row.exchange_timestamp))
          : null;
      if (exchangeTimestamp === null) stats.trades.missingTimestampRows += 1;
      const price = new Decimal(String(row.price));
      const quantity = new Decimal(String(row.amount));
      if (!price.isFinite() || price.lte(0) || !quantity.isFinite() || quantity.lte(0)) {
        excludedMarkets.add(key);
        continue;
      }
      trades.push({
        id: Number(row.id),
        venueId,
        exchangeSymbol: String(row.exchange_symbol),
        symbol,
        availableAt,
        exchangeTimestamp,
        price,
        quantity,
        aggressorSide: aggressor,
      });
      stats.trades.usableRows += 1;
      stats.trades.firstAt =
        stats.trades.firstAt === null ? availableAt : Math.min(stats.trades.firstAt, availableAt);
      stats.trades.lastAt =
        stats.trades.lastAt === null ? availableAt : Math.max(stats.trades.lastAt, availableAt);
    }

    stats.wsMarkets = [...wsMarkets].sort();
    stats.excludedMarkets = [...excludedMarkets].filter((key) => !wsMarkets.has(key)).sort();
    books.sort((left, right) => left.availableAt - right.availableAt || left.id - right.id);
    trades.sort((left, right) => left.availableAt - right.availableAt || left.id - right.id);
    return { books, trades, stats };
  } finally {
    tickDb.close();
    tradeDb.close();
  }
}

export function parseMarketMetadataBundle(
  raw: unknown,
  venues: readonly string[],
  symbols: readonly string[] | 'all',
): Map<string, MarketMetadata> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error('market metadata must be an object');
  }
  const container = raw as Record<string, unknown>;
  const marketsValue = container.markets;
  if (!Array.isArray(marketsValue)) throw new Error('market metadata must contain markets[]');
  const venueSet = new Set(normalizeVenues(venues));
  const symbolSet =
    symbols === 'all' ? null : new Set(symbols.map((symbol) => symbol.trim().toUpperCase()));
  const result = new Map<string, MarketMetadata>();
  for (const value of marketsValue) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) continue;
    const row = value as Record<string, unknown>;
    const venueId = String(row.venueId ?? '')
      .trim()
      .toLowerCase();
    const symbol = String(row.unifiedSymbol ?? '')
      .trim()
      .toUpperCase();
    if (!venueSet.has(venueId) || (symbolSet !== null && !symbolSet.has(symbol))) continue;
    const decimalField = (entry: unknown): Decimal | undefined => {
      if (entry === undefined || entry === null || entry === '') return undefined;
      const parsed = new Decimal(String(entry));
      return parsed.isFinite() ? parsed : undefined;
    };
    const normalized = {
      ...row,
      venueId,
      unifiedSymbol: symbol,
      priceStep: decimalField(row.priceStep),
      amountStep: decimalField(row.amountStep),
      baseMultiplier: decimalField(row.baseMultiplier),
      minAmount: decimalField(row.minAmount),
      minNotional: decimalField(row.minNotional),
      feeTakerBps: decimalField(row.feeTakerBps),
      makerFeeBps: decimalField(row.makerFeeBps),
    } as unknown as MarketMetadata;
    result.set(makerMarketKey(venueId, symbol), normalized);
  }
  return result;
}

export function marketConstraintsFromMetadata(market: MarketMetadata): MarketConstraints {
  if (market.priceStep === undefined || market.priceStep.lte(0)) {
    throw new Error(`${market.venueId} ${market.unifiedSymbol} is missing priceStep`);
  }
  if (market.amountStep === undefined || market.amountStep.lte(0)) {
    throw new Error(`${market.venueId} ${market.unifiedSymbol} is missing amountStep`);
  }
  return {
    priceStep: new Decimal(market.priceStep),
    amountStep: new Decimal(market.amountStep),
    minAmount:
      market.minAmount !== undefined && market.minAmount.gte(0)
        ? new Decimal(market.minAmount)
        : null,
    minNotional:
      market.minNotional !== undefined && market.minNotional.gte(0)
        ? new Decimal(market.minNotional)
        : null,
  };
}

export function venueFeesFromMetadata(
  market: MarketMetadata,
  overrides?: Partial<VenueFees>,
): VenueFees {
  const makerBps = overrides?.makerBps ?? market.makerFeeBps ?? market.feeTakerBps;
  const takerBps = overrides?.takerBps ?? market.feeTakerBps;
  if (makerBps === undefined || !makerBps.isFinite() || makerBps.lt(0)) {
    throw new Error(`${market.venueId} ${market.unifiedSymbol} is missing maker fee`);
  }
  if (takerBps === undefined || !takerBps.isFinite() || takerBps.lt(0)) {
    throw new Error(`${market.venueId} ${market.unifiedSymbol} is missing taker fee`);
  }
  return { makerBps: new Decimal(makerBps), takerBps: new Decimal(takerBps) };
}
export type QueueMarketEvent =
  | { kind: 'book'; at: number; book: MakerQueueBook }
  | { kind: 'trade'; at: number; trade: MakerQueueTrade };

export interface QueueSimulationParameters {
  powerScale: Decimal;
  powerExponent: Decimal;
  logScale: Decimal;
  cancelFraction: Decimal;
  maxCancelProbability: Decimal;
}

export const DEFAULT_QUEUE_PARAMETERS: QueueSimulationParameters = {
  powerScale: new Decimal('0.08'),
  powerExponent: new Decimal('1.5'),
  logScale: new Decimal('0.04'),
  cancelFraction: new Decimal('0.75'),
  maxCancelProbability: new Decimal('0.35'),
};

export interface QueueOrderPlan {
  orderId: string;
  venueId: string;
  symbol: string;
  side: MakerSide;
  price: Decimal;
  quantity: Decimal;
  placedAt: number;
  expiresAt: number;
  queueAheadAtPlacement: Decimal;
  visibleAtPlacement: Decimal;
}

export interface QueueFillEvent {
  at: number;
  exchangeTimestamp: number | null;
  tradeId: number;
  quantity: Decimal;
  price: Decimal;
}

export interface QueueSimulationResult {
  status: OrderStatus;
  fills: QueueFillEvent[];
  filledQuantity: Decimal;
  remainingQuantity: Decimal;
  queueAheadFinal: Decimal;
  reason: string | null;
  dataGapBeforeFillMs: number | null;
}

function compareMarketEvents(left: QueueMarketEvent, right: QueueMarketEvent): number {
  if (left.at !== right.at) return left.at - right.at;
  // At the same receipt timestamp, process the aggressor print before the
  // book snapshot it may have generated.
  if (left.kind === 'trade' && right.kind === 'book') return -1;
  if (left.kind === 'book' && right.kind === 'trade') return 1;
  if (left.kind === 'book' && right.kind === 'book') return left.book.id - right.book.id;
  if (left.kind === 'trade' && right.kind === 'trade') return left.trade.id - right.trade.id;
  return 0;
}

export function buildQueueEventStream(
  books: readonly MakerQueueBook[],
  trades: readonly MakerQueueTrade[],
): QueueMarketEvent[] {
  const events: QueueMarketEvent[] = [
    ...books.map((book): QueueMarketEvent => ({ kind: 'book', at: book.availableAt, book })),
    ...trades.map((trade): QueueMarketEvent => ({ kind: 'trade', at: trade.availableAt, trade })),
  ];
  events.sort(compareMarketEvents);
  return events;
}

function clampProbability(value: Decimal): Decimal {
  if (value.lt(0)) return ZERO;
  if (value.gt(ONE)) return ONE;
  return value;
}

export function cancellationProbability(input: {
  model: 'power_prob' | 'log_prob';
  queueAhead: Decimal;
  visible: Decimal;
  elapsedMs: number;
  parameters: QueueSimulationParameters;
}): Decimal {
  if (input.queueAhead.lte(0) || input.visible.lte(0) || input.elapsedMs <= 0) return ZERO;
  const elapsedSeconds = new Decimal(input.elapsedMs).div(1_000);
  const ratio = input.queueAhead.div(input.visible);
  const raw =
    input.model === 'power_prob'
      ? input.parameters.powerScale
          .mul(ratio.pow(input.parameters.powerExponent))
          .mul(elapsedSeconds)
      : input.parameters.logScale.mul(ratio.ln().plus(1)).mul(ratio).mul(elapsedSeconds);
  return clampProbability(raw).mul(input.parameters.maxCancelProbability.div(ONE));
}

/**
 * Simulates one passive queue position against an already sorted event stream.
 *
 * Touch-fill deliberately ignores queue depth and fills all remaining quantity
 * on the first opposing aggressor print at/through the price. Event-taker uses
 * the same aggressor filter but assumes zero queue ahead and caps fills by the
 * observed trade volume. The three queue models consume queue_ahead first.
 */
export function simulateQueueOrder(
  order: QueueOrderPlan,
  events: readonly QueueMarketEvent[],
  model: QueueModel,
  options?: {
    parameters?: QueueSimulationParameters;
    random?: () => number;
    maxEventGapMs?: number;
  },
): QueueSimulationResult {
  if (order.quantity.lte(0)) throw new Error('order quantity must be positive');
  if (order.queueAheadAtPlacement.lt(0)) throw new Error('queueAhead must be non-negative');
  const parameters = options?.parameters ?? DEFAULT_QUEUE_PARAMETERS;
  const random = options?.random ?? Math.random;
  const maxEventGapMs = options?.maxEventGapMs ?? 10_000;
  let remaining = new Decimal(order.quantity);
  let queueAhead = new Decimal(order.queueAheadAtPlacement);
  let lastVisible = new Decimal(order.visibleAtPlacement);
  let lastBookAt = order.placedAt;
  let previousEventAt = order.placedAt;
  let dataGapBeforeFillMs: number | null = null;
  const fills: QueueFillEvent[] = [];

  const fill = (trade: MakerQueueTrade, rawQuantity: Decimal): void => {
    if (remaining.lte(0)) return;
    const quantity = Decimal.min(remaining, rawQuantity);
    if (quantity.lte(0)) return;
    fills.push({
      at: trade.availableAt,
      exchangeTimestamp: trade.exchangeTimestamp,
      tradeId: trade.id,
      quantity,
      price: new Decimal(order.price),
    });
    remaining = remaining.minus(quantity);
  };

  let eventIndex = 0;
  let low = 0;
  let high = events.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if ((events[middle]?.at ?? 0) < order.placedAt) low = middle + 1;
    else high = middle;
  }
  eventIndex = low;
  for (; eventIndex < events.length; eventIndex += 1) {
    const event = events[eventIndex]!;
    if (event.at > order.expiresAt) break;
    if (remaining.lte(0)) break;
    const gapMs = event.at - previousEventAt;
    if (gapMs > maxEventGapMs && fills.length === 0 && dataGapBeforeFillMs === null) {
      dataGapBeforeFillMs = gapMs;
    }
    previousEventAt = event.at;

    if (event.kind === 'book') {
      const level =
        event.book.bids.find((entry) => entry.price.eq(order.price)) ??
        event.book.asks.find((entry) => entry.price.eq(order.price));
      const currentVisible = level?.amount ?? ZERO;
      if (model === 'risk_averse') {
        lastVisible = currentVisible;
        lastBookAt = event.at;
        continue;
      }
      if (model === 'power_prob' || model === 'log_prob') {
        const shrink = Decimal.max(ZERO, lastVisible.minus(currentVisible));
        if (shrink.gt(0) && queueAhead.gt(0) && lastVisible.gt(0)) {
          const probability = cancellationProbability({
            model,
            queueAhead,
            visible: Decimal.max(lastVisible, new Decimal('1e-30')),
            elapsedMs: event.at - lastBookAt,
            parameters,
          });
          if (random() < probability.toNumber()) {
            const queueRatio = Decimal.min(ONE, queueAhead.div(lastVisible));
            const cancellable = Decimal.min(queueAhead, shrink.mul(queueRatio));
            queueAhead = Decimal.max(
              ZERO,
              queueAhead.minus(cancellable.mul(parameters.cancelFraction)),
            );
          }
        }
        lastVisible = currentVisible;
        lastBookAt = event.at;
      }
      continue;
    }

    const trade = event.trade;
    if (order.side === 'buy' && trade.aggressorSide !== 'sell') continue;
    if (order.side === 'sell' && trade.aggressorSide !== 'buy') continue;
    const priceQualifies =
      order.side === 'buy' ? trade.price.lte(order.price) : trade.price.gte(order.price);
    if (!priceQualifies) continue;

    if (model === 'touch_fill') {
      fill(trade, remaining);
      break;
    }
    if (model === 'event_taker') {
      fill(trade, trade.quantity);
      continue;
    }

    const consumed = Decimal.min(queueAhead, trade.quantity);
    queueAhead = queueAhead.minus(consumed);
    lastVisible = Decimal.max(ZERO, lastVisible.minus(trade.quantity));
    const excess = trade.quantity.minus(consumed);
    if (excess.gt(0)) fill(trade, excess);
  }

  let status: OrderStatus;
  let reason: string | null = null;
  if (remaining.lte(0)) {
    status = 'filled';
  } else if (fills.length > 0) {
    status = 'partial';
  } else if (dataGapBeforeFillMs !== null) {
    status = 'unknown';
    reason = 'data_gap_before_fill';
  } else {
    status = 'expired';
    reason = 'order_ttl_elapsed';
  }
  if (dataGapBeforeFillMs !== null && !remaining.lte(0)) {
    status = 'unknown';
    reason = 'data_gap_before_fill';
  }
  return {
    status,
    fills,
    filledQuantity: order.quantity.minus(remaining),
    remainingQuantity: remaining,
    queueAheadFinal: queueAhead,
    reason,
    dataGapBeforeFillMs,
  };
}
export interface MarkoutResult {
  status: 'OK' | 'UNKNOWN';
  at: number;
  bookAt: number | null;
  mid: Decimal | null;
  bps: Decimal | null;
  usd: Decimal | null;
  reason: string | null;
}

export interface HedgeBookGapDiagnostic {
  lastBookAt: number | null;
  lastBookAgeMs: number | null;
  nextBookAt: number | null;
  nextBookDeltaMs: number | null;
}

export interface HedgeResult {
  status: HedgeStatus;
  venueId: string;
  latencyMs: number;
  executionAt: number;
  bookAt: number | null;
  bookGap: HedgeBookGapDiagnostic | null;
  targetQuantity: Decimal;
  hedgedQuantity: Decimal;
  residualQuantity: Decimal;
  averagePrice: Decimal | null;
  topPrice: Decimal | null;
  slippageBps: Decimal | null;
  notionalUsd: Decimal;
  feeUsd: Decimal;
  extraSlippageUsd: Decimal;
  reason: string | null;
}

export type HedgeStatusCounts = Record<HedgeStatus, number>;

export function countHedgeStatuses(hedges: readonly HedgeResult[]): HedgeStatusCounts {
  const counts = Object.fromEntries(
    HEDGE_STATUSES.map((status) => [status, 0]),
  ) as HedgeStatusCounts;
  for (const hedge of hedges) counts[hedge.status] += 1;
  return counts;
}

export interface EvaluatedMakerFill {
  fill: QueueFillEvent;
  makerFeeUsd: Decimal;
  makerCashUsd: Decimal;
  hedge: HedgeResult;
  realizedPnlUsd: Decimal | null;
  markouts: Record<MarkoutHorizon, MarkoutResult>;
  buyHoldPnlUsd: Decimal | null;
  inventoryMarkoutUsd: Decimal | null;
}

function bestBid(book: MakerQueueBook): BookLevel | undefined {
  return book.bids[0];
}

function bestAsk(book: MakerQueueBook): BookLevel | undefined {
  return book.asks[0];
}

export function bookMid(book: MakerQueueBook): Decimal | null {
  const bid = bestBid(book);
  const ask = bestAsk(book);
  if (bid === undefined || ask === undefined) return null;
  return bid.price.plus(ask.price).div(2);
}

/**
 * Returns the latest book known at or before `at`. A caller-supplied maximum
 * age prevents stale snapshots from being presented as synchronized.
 */
export function latestBookAtOrBefore(
  books: readonly MakerQueueBook[],
  at: number,
  maxAgeMs: number,
): MakerQueueBook | null {
  let low = 0;
  let high = books.length - 1;
  let found = -1;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const book = books[middle];
    if (book === undefined) break;
    if (book.availableAt <= at) {
      found = middle;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  if (found < 0) return null;
  const book = books[found] ?? null;
  if (book === null || at - book.availableAt > maxAgeMs) return null;
  return book;
}

function emptyHedge(input: {
  venueId: string;
  fillQuantity: Decimal;
  targetQuantity: Decimal;
  status: HedgeStatus;
  reason: string;
  latencyMs: number;
  executionAt: number;
  bookGap?: HedgeBookGapDiagnostic | null;
}): HedgeResult {
  return {
    status: input.status,
    venueId: input.venueId,
    latencyMs: input.latencyMs,
    executionAt: input.executionAt,
    bookAt: null,
    bookGap: input.bookGap ?? null,
    targetQuantity: input.targetQuantity,
    hedgedQuantity: ZERO,
    residualQuantity: input.fillQuantity,
    averagePrice: null,
    topPrice: null,
    slippageBps: null,
    notionalUsd: ZERO,
    feeUsd: ZERO,
    extraSlippageUsd: ZERO,
    reason: input.reason,
  };
}

function normalizeLatencyMs(latencyMs: number): number {
  if (!Number.isInteger(latencyMs) || latencyMs < 0) {
    throw new Error('latencyMs must be a non-negative integer');
  }
  return latencyMs;
}

function hedgeBookGapDiagnostic(
  books: readonly MakerQueueBook[],
  executionAt: number,
): HedgeBookGapDiagnostic {
  let low = 0;
  let high = books.length - 1;
  let found = -1;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const book = books[middle];
    if (book === undefined) break;
    if (book.availableAt <= executionAt) {
      found = middle;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  const lastBook = found < 0 ? null : (books[found] ?? null);
  let nextBook: MakerQueueBook | null = null;
  for (let index = Math.max(found + 1, 0); index < books.length; index += 1) {
    const candidate = books[index];
    if (candidate !== undefined && candidate.availableAt > executionAt) {
      nextBook = candidate;
      break;
    }
  }
  return {
    lastBookAt: lastBook?.availableAt ?? null,
    lastBookAgeMs: lastBook === null ? null : executionAt - lastBook.availableAt,
    nextBookAt: nextBook?.availableAt ?? null,
    nextBookDeltaMs: nextBook === null ? null : nextBook.availableAt - executionAt,
  };
}

export function executeHedge(input: {
  makerSide: MakerSide;
  fillQuantity: Decimal;
  fillAt: number;
  referenceVenueId: string;
  referenceBooks: readonly MakerQueueBook[];
  constraints: MarketConstraints;
  fees: VenueFees;
  maxBookAgeMs: number;
  extraSlippageBps: Decimal;
  latencyMs?: number;
  windowEndAt?: number;
  maxQuantity?: Decimal;
}): HedgeResult {
  const latencyMs = normalizeLatencyMs(input.latencyMs ?? DEFAULT_HEDGE_LATENCY_MS);
  const executionAt = input.fillAt + latencyMs;
  if (input.windowEndAt !== undefined && !Number.isInteger(input.windowEndAt)) {
    throw new Error('windowEndAt must be an integer timestamp');
  }
  const maximumQuantity = Decimal.min(input.fillQuantity, input.maxQuantity ?? input.fillQuantity);
  if (maximumQuantity.lte(0)) {
    return emptyHedge({
      venueId: input.referenceVenueId,
      fillQuantity: input.fillQuantity,
      targetQuantity: ZERO,
      status: 'unhedged',
      reason: 'blocked_missing_seed_inventory',
      latencyMs,
      executionAt,
    });
  }
  const target = floorToStep(maximumQuantity, input.constraints.amountStep);
  if (target.lte(0)) {
    return emptyHedge({
      venueId: input.referenceVenueId,
      fillQuantity: input.fillQuantity,
      targetQuantity: target,
      status: 'unknown',
      reason: 'below_hedge_amount_step',
      latencyMs,
      executionAt,
    });
  }
  if (input.constraints.minAmount !== null && target.lt(input.constraints.minAmount)) {
    return emptyHedge({
      venueId: input.referenceVenueId,
      fillQuantity: input.fillQuantity,
      targetQuantity: target,
      status: 'unknown',
      reason: 'below_hedge_min_amount',
      latencyMs,
      executionAt,
    });
  }
  if (input.windowEndAt !== undefined && executionAt > input.windowEndAt) {
    return emptyHedge({
      venueId: input.referenceVenueId,
      fillQuantity: input.fillQuantity,
      targetQuantity: target,
      status: 'unknown',
      reason: 'hedge_execution_after_window_end',
      latencyMs,
      executionAt,
      bookGap: hedgeBookGapDiagnostic(input.referenceBooks, executionAt),
    });
  }
  const book = latestBookAtOrBefore(input.referenceBooks, executionAt, input.maxBookAgeMs);
  if (book === null) {
    return emptyHedge({
      venueId: input.referenceVenueId,
      fillQuantity: input.fillQuantity,
      targetQuantity: target,
      status: 'unknown',
      reason: 'missing_synchronized_reference_l2',
      latencyMs,
      executionAt,
      bookGap: hedgeBookGapDiagnostic(input.referenceBooks, executionAt),
    });
  }
  const levels = input.makerSide === 'buy' ? book.bids : book.asks;
  const top = levels[0];
  if (top === undefined) {
    return emptyHedge({
      venueId: input.referenceVenueId,
      fillQuantity: input.fillQuantity,
      targetQuantity: target,
      status: 'unknown',
      reason: 'empty_reference_l2',
      latencyMs,
      executionAt,
    });
  }
  let remaining = target;
  let rawNotional = ZERO;
  let hedged = ZERO;
  for (const level of levels) {
    if (remaining.lte(0)) break;
    const take = Decimal.min(remaining, level.amount);
    if (take.lte(0)) continue;
    hedged = hedged.plus(take);
    rawNotional = rawNotional.plus(take.mul(level.price));
    remaining = remaining.minus(take);
  }
  if (hedged.lte(0)) {
    return {
      ...emptyHedge({
        venueId: input.referenceVenueId,
        fillQuantity: input.fillQuantity,
        targetQuantity: target,
        status: 'unhedged',
        reason: 'insufficient_reference_depth',
        latencyMs,
        executionAt,
      }),
      bookAt: book.availableAt,
      topPrice: top.price,
    };
  }
  if (input.constraints.minNotional !== null && rawNotional.lt(input.constraints.minNotional)) {
    return {
      ...emptyHedge({
        venueId: input.referenceVenueId,
        fillQuantity: input.fillQuantity,
        targetQuantity: target,
        status: 'unhedged',
        reason: 'below_hedge_min_notional',
        latencyMs,
        executionAt,
      }),
      bookAt: book.availableAt,
      topPrice: top.price,
    };
  }
  const averagePrice = rawNotional.div(hedged);
  const takerRate = input.fees.takerBps.div(TEN_THOUSAND);
  const extraRate = input.extraSlippageBps.div(TEN_THOUSAND);
  const feeUsd = rawNotional.mul(takerRate);
  const extraSlippageUsd = rawNotional.mul(extraRate);
  const slippageBps =
    input.makerSide === 'buy'
      ? averagePrice.minus(top.price).div(top.price).mul(TEN_THOUSAND)
      : top.price.minus(averagePrice).div(top.price).mul(TEN_THOUSAND);
  const fullyHedged = remaining.lte(0) && target.eq(input.fillQuantity);
  const status: HedgeStatus = fullyHedged
    ? 'hedged'
    : hedged.gt(0)
      ? 'partially_hedged'
      : 'unhedged';
  return {
    status,
    venueId: input.referenceVenueId,
    latencyMs,
    executionAt,
    bookAt: book.availableAt,
    bookGap: null,
    targetQuantity: target,
    hedgedQuantity: hedged,
    residualQuantity: input.fillQuantity.minus(hedged),
    averagePrice,
    topPrice: top.price,
    slippageBps,
    notionalUsd: rawNotional,
    feeUsd,
    extraSlippageUsd,
    reason: status === 'hedged' ? null : 'partial_hedge_or_amount_step_residual',
  };
}

function makerCashAndFee(input: {
  side: MakerSide;
  quantity: Decimal;
  price: Decimal;
  makerBps: Decimal;
}): { cashUsd: Decimal; feeUsd: Decimal } {
  const gross = input.quantity.mul(input.price);
  const feeUsd = gross.mul(input.makerBps.div(TEN_THOUSAND));
  return {
    cashUsd: input.side === 'buy' ? gross.plus(feeUsd) : gross.minus(feeUsd),
    feeUsd,
  };
}

export function hedgeCashUsd(input: {
  makerSide: MakerSide;
  hedge: HedgeResult;
  fees: VenueFees;
}): Decimal {
  if (input.hedge.hedgedQuantity.lte(0)) return ZERO;
  const takerRate = input.fees.takerBps.div(TEN_THOUSAND);
  const gross = input.hedge.notionalUsd;
  const net = gross.mul(ONE.minus(takerRate)).minus(input.hedge.extraSlippageUsd);
  return input.makerSide === 'buy'
    ? net
    : gross.mul(ONE.plus(takerRate)).plus(input.hedge.extraSlippageUsd);
}

export function evaluateMarkout(input: {
  orders: readonly MakerQueueBook[];
  afterAt: number;
  horizon: MarkoutHorizon;
  side: MakerSide;
  fillQuantity: Decimal;
  fillPrice: Decimal;
  maxBookAgeMs: number;
}): MarkoutResult {
  const at = input.afterAt + MARKOUT_HORIZON_MS[input.horizon];
  const book = latestBookAtOrBefore(input.orders, at, input.maxBookAgeMs);
  if (book === null) {
    return {
      status: 'UNKNOWN',
      at,
      bookAt: null,
      mid: null,
      bps: null,
      usd: null,
      reason: 'missing_mark_book',
    };
  }
  const mid = bookMid(book);
  if (mid === null) {
    return {
      status: 'UNKNOWN',
      at,
      bookAt: book.availableAt,
      mid: null,
      bps: null,
      usd: null,
      reason: 'missing_mid',
    };
  }
  const priceDiff = input.side === 'buy' ? mid.minus(input.fillPrice) : input.fillPrice.minus(mid);
  return {
    status: 'OK',
    at,
    bookAt: book.availableAt,
    mid,
    bps: priceDiff.div(input.fillPrice).mul(TEN_THOUSAND),
    usd: priceDiff.mul(input.fillQuantity),
    reason: null,
  };
}
export function evaluateMakerFill(input: {
  fill: QueueFillEvent;
  order: QueueOrderPlan;
  makerBooks: readonly MakerQueueBook[];
  referenceBooks: readonly MakerQueueBook[];
  referenceVenueId: string;
  hedge: boolean;
  makerFees: VenueFees;
  hedgeFees: VenueFees | null;
  referenceConstraints: MarketConstraints | null;
  maxBookAgeMs: number;
  extraSlippageBps: Decimal;
  latencyMs?: number;
  windowEndAt?: number;
}): EvaluatedMakerFill {
  const latencyMs = normalizeLatencyMs(input.latencyMs ?? DEFAULT_HEDGE_LATENCY_MS);
  const maker = makerCashAndFee({
    side: input.order.side,
    quantity: input.fill.quantity,
    price: input.fill.price,
    makerBps: input.makerFees.makerBps,
  });
  const hedge =
    input.hedge && input.hedgeFees !== null && input.referenceConstraints !== null
      ? executeHedge({
          makerSide: input.order.side,
          fillQuantity: input.fill.quantity,
          fillAt: input.fill.at,
          referenceVenueId: input.referenceVenueId,
          referenceBooks: input.referenceBooks,
          constraints: input.referenceConstraints,
          fees: input.hedgeFees,
          maxBookAgeMs: input.maxBookAgeMs,
          extraSlippageBps: input.extraSlippageBps,
          latencyMs,
          ...(input.windowEndAt === undefined ? {} : { windowEndAt: input.windowEndAt }),
        })
      : emptyHedge({
          venueId: input.referenceVenueId,
          fillQuantity: ZERO,
          targetQuantity: ZERO,
          status: 'not_applicable',
          reason: 'calibration_only',
          latencyMs,
          executionAt: input.fill.at + latencyMs,
        });
  let realizedPnlUsd: Decimal | null = null;
  if (hedge.status === 'hedged' || hedge.status === 'partially_hedged') {
    const hedgeCash = hedgeCashUsd({
      makerSide: input.order.side,
      hedge,
      fees: input.hedgeFees ?? { makerBps: ZERO, takerBps: ZERO },
    });
    const hedgeRatio = hedge.hedgedQuantity.div(input.fill.quantity);
    const makerCashAllocated = maker.cashUsd.mul(hedgeRatio);
    realizedPnlUsd =
      input.order.side === 'buy'
        ? hedgeCash.minus(makerCashAllocated)
        : makerCashAllocated.minus(hedgeCash);
  } else if (hedge.status === 'not_applicable') {
    realizedPnlUsd = null;
  }
  const markouts = Object.fromEntries(
    MARKOUT_HORIZONS.map((horizon) => [
      horizon,
      evaluateMarkout({
        orders: input.makerBooks,
        afterAt: input.fill.at,
        horizon,
        side: input.order.side,
        fillQuantity: input.fill.quantity,
        fillPrice: input.fill.price,
        maxBookAgeMs: input.maxBookAgeMs,
      }),
    ]),
  ) as Record<MarkoutHorizon, MarkoutResult>;
  const makerFillBook = latestBookAtOrBefore(input.makerBooks, input.fill.at, input.maxBookAgeMs);
  const makerFillMid = makerFillBook === null ? null : bookMid(makerFillBook);
  const makerEndBook = latestBookAtOrBefore(
    input.makerBooks,
    input.fill.at + 60_000,
    input.maxBookAgeMs,
  );
  const makerEndMid = makerEndBook === null ? null : bookMid(makerEndBook);
  const buyHoldPnlUsd =
    makerFillMid === null || makerEndMid === null
      ? null
      : makerEndMid.minus(makerFillMid).mul(input.fill.quantity);
  let inventoryMarkoutUsd: Decimal | null = null;
  if (hedge.residualQuantity.gt(0)) {
    const markBook = latestBookAtOrBefore(
      input.referenceBooks,
      input.fill.at + 60_000,
      input.maxBookAgeMs,
    );
    const markMid = markBook === null ? null : bookMid(markBook);
    if (markMid !== null) {
      const priceDiff =
        input.order.side === 'buy'
          ? markMid.minus(input.fill.price)
          : input.fill.price.minus(markMid);
      inventoryMarkoutUsd = priceDiff.mul(hedge.residualQuantity);
    }
  } else if (hedge.status === 'not_applicable') {
    inventoryMarkoutUsd = ZERO;
  } else if (hedge.residualQuantity.isZero()) {
    inventoryMarkoutUsd = ZERO;
  }
  return {
    fill: input.fill,
    makerFeeUsd: maker.feeUsd,
    makerCashUsd: maker.cashUsd,
    hedge,
    realizedPnlUsd,
    markouts,
    buyHoldPnlUsd,
    inventoryMarkoutUsd,
  };
}
export interface MakerOrderSizing {
  price: Decimal;
  quantity: Decimal;
  notionalUsd: Decimal;
}

export function sizeMakerOrder(input: {
  side: MakerSide;
  book: MakerQueueBook;
  notionalUsd: Decimal;
  constraints: MarketConstraints;
}): MakerOrderSizing | null {
  if (!input.notionalUsd.isFinite() || input.notionalUsd.lte(0)) {
    throw new Error('notionalUsd must be positive');
  }
  const best = input.side === 'buy' ? bestBid(input.book) : bestAsk(input.book);
  if (best === undefined) return null;
  const price =
    input.side === 'buy'
      ? floorToStep(best.price, input.constraints.priceStep)
      : ceilToStep(best.price, input.constraints.priceStep);
  const quantity = floorToStep(input.notionalUsd.div(price), input.constraints.amountStep);
  if (quantity.lte(0)) return null;
  if (input.constraints.minAmount !== null && quantity.lt(input.constraints.minAmount)) return null;
  const notional = quantity.mul(price);
  if (input.constraints.minNotional !== null && notional.lt(input.constraints.minNotional))
    return null;
  return { price, quantity, notionalUsd: notional };
}

export interface TimeWindow {
  name: 'train' | 'test';
  start: number;
  end: number;
}

export function splitTimeWindows(
  books: readonly MakerQueueBook[],
  trainFraction: number,
): { cutoffAt: number; train: TimeWindow; test: TimeWindow } {
  if (!Number.isFinite(trainFraction) || trainFraction <= 0 || trainFraction >= 1) {
    throw new Error('trainFraction must be between 0 and 1');
  }
  if (books.length === 0) throw new Error('no WebSocket books available for time split');
  const sorted = [...books].sort((left, right) => left.availableAt - right.availableAt);
  const start = sorted[0]!.availableAt;
  const end = sorted[sorted.length - 1]!.availableAt;
  const cutoffAt = start + Math.floor((end - start) * trainFraction);
  return {
    cutoffAt,
    train: { name: 'train', start, end: cutoffAt },
    test: { name: 'test', start: cutoffAt + 1, end },
  };
}

/** Selects books that may be queried by causal as-of evaluation for a split. */
export function evaluationBookContext(
  books: readonly MakerQueueBook[],
  window: TimeWindow,
  maxBookAgeMs: number,
  lookaheadMs = MARKOUT_HORIZON_MS['60s'],
): MakerQueueBook[] {
  if (!Number.isInteger(maxBookAgeMs) || maxBookAgeMs < 0) {
    throw new Error('maxBookAgeMs must be a non-negative integer');
  }
  if (!Number.isInteger(lookaheadMs) || lookaheadMs < 0) {
    throw new Error('lookaheadMs must be a non-negative integer');
  }
  return books.filter(
    (book) =>
      book.availableAt >= window.start - maxBookAgeMs &&
      book.availableAt <= window.end + lookaheadMs,
  );
}
export function orderIdFor(parts: {
  scope: 'calibration' | 'two_leg';
  split: 'train' | 'test';
  venueId: string;
  symbol: string;
  side: MakerSide;
  placedAt: number;
}): string {
  return [
    parts.scope,
    parts.split,
    parts.venueId,
    parts.symbol.replace('/', '-'),
    parts.side,
    parts.placedAt,
  ].join(':');
}
export interface MakerOrderLedger {
  orderId: string;
  scope: 'calibration' | 'two_leg';
  split: 'train' | 'test';
  model: QueueModel;
  venueId: string;
  referenceVenueId: string | null;
  symbol: string;
  side: MakerSide;
  price: Decimal;
  requestedQuantity: Decimal;
  queueAheadAtPlacement: Decimal;
  placedAt: number;
  expiresAt: number;
  hedgeLatencyMs: number;
  status: OrderStatus;
  reason: string | null;
  filledQuantity: Decimal;
  fillRatio: Decimal;
  timeToFirstFillMs: number | null;
  timeToFullFillMs: number | null;
  makerFeeUsd: Decimal;
  hedgeStatus: HedgeStatus;
  hedgeQuantity: Decimal;
  hedgeTargetQuantity: Decimal;
  residualQuantity: Decimal;
  hedgeNotionalUsd: Decimal;
  hedgeFeeUsd: Decimal;
  hedgeSlippageBps: Decimal | null;
  realizedPnlUsd: Decimal | null;
  inventoryMarkoutUsd: Decimal | null;
  netPnlUsd: Decimal | null;
  markout1sBps: Decimal | null;
  markout1sUsd: Decimal | null;
  markout10sBps: Decimal | null;
  markout10sUsd: Decimal | null;
  markout60sBps: Decimal | null;
  markout60sUsd: Decimal | null;
  buyHoldPnlUsd: Decimal | null;
  netVsBuyHoldUsd: Decimal | null;
  pnlUnknownReason: string | null;
  fills: EvaluatedMakerFill[];
}

function sumDecimals(values: readonly Decimal[]): Decimal {
  return values.reduce((sum, value) => sum.plus(value), ZERO);
}

function allKnown(values: readonly (Decimal | null)[]): values is readonly Decimal[] {
  return values.every((value): value is Decimal => value !== null);
}

function weightedMarkout(
  fills: readonly EvaluatedMakerFill[],
  horizon: MarkoutHorizon,
): { bps: Decimal | null; usd: Decimal | null } {
  if (fills.length === 0) return { bps: null, usd: null };
  const entries = fills.map((fill) => ({
    quantity: fill.fill.quantity,
    mark: fill.markouts[horizon],
  }));
  if (!entries.every((entry) => entry.mark.bps !== null && entry.mark.usd !== null)) {
    return { bps: null, usd: null };
  }
  const totalQuantity = sumDecimals(entries.map((entry) => entry.quantity));
  if (totalQuantity.lte(0)) return { bps: null, usd: null };
  return {
    bps: sumDecimals(entries.map((entry) => entry.quantity.mul(entry.mark.bps!))).div(
      totalQuantity,
    ),
    usd: sumDecimals(entries.map((entry) => entry.mark.usd!)),
  };
}

export function evaluateQueueOrder(input: {
  plan: QueueOrderPlan;
  scope: 'calibration' | 'two_leg';
  split: 'train' | 'test';
  model: QueueModel;
  simulation: QueueSimulationResult;
  makerBooks: readonly MakerQueueBook[];
  referenceBooks: readonly MakerQueueBook[];
  referenceVenueId: string | null;
  referenceConstraints: MarketConstraints | null;
  makerFees: VenueFees;
  hedgeFees: VenueFees | null;
  referenceMaxAgeMs: number;
  extraSlippageBps: Decimal;
  latencyMs?: number;
  windowEndAt?: number;
}): MakerOrderLedger {
  const hedgeLatencyMs = normalizeLatencyMs(input.latencyMs ?? DEFAULT_HEDGE_LATENCY_MS);
  const fillEvaluations = input.simulation.fills.map((fill) =>
    evaluateMakerFill({
      fill,
      order: input.plan,
      makerBooks: input.makerBooks,
      referenceBooks: input.referenceBooks,
      referenceVenueId: input.referenceVenueId ?? input.plan.venueId,
      hedge: input.scope === 'two_leg',
      makerFees: input.makerFees,
      hedgeFees: input.hedgeFees,
      referenceConstraints: input.referenceConstraints,
      maxBookAgeMs: input.referenceMaxAgeMs,
      extraSlippageBps: input.extraSlippageBps,
      latencyMs: hedgeLatencyMs,
      ...(input.windowEndAt === undefined ? {} : { windowEndAt: input.windowEndAt }),
    }),
  );
  const makerFeeUsd = sumDecimals(fillEvaluations.map((fill) => fill.makerFeeUsd));
  const hedgeQuantity = sumDecimals(fillEvaluations.map((fill) => fill.hedge.hedgedQuantity));
  const hedgeTargetQuantity = sumDecimals(fillEvaluations.map((fill) => fill.hedge.targetQuantity));
  const residualQuantity = sumDecimals(fillEvaluations.map((fill) => fill.hedge.residualQuantity));
  const hedgeNotionalUsd = sumDecimals(fillEvaluations.map((fill) => fill.hedge.notionalUsd));
  const hedgeFeeUsd = sumDecimals(fillEvaluations.map((fill) => fill.hedge.feeUsd));
  const realizedValues = fillEvaluations.map((fill) => {
    if (fill.hedge.status === 'unhedged' || fill.hedge.status === 'partially_hedged') {
      return fill.realizedPnlUsd ?? ZERO;
    }
    return fill.realizedPnlUsd;
  });
  const realizedPnlUsd =
    input.scope === 'calibration'
      ? null
      : allKnown(realizedValues)
        ? sumDecimals(realizedValues)
        : null;
  const inventoryValues = fillEvaluations.map((fill) => fill.inventoryMarkoutUsd);
  const inventoryMarkoutUsd =
    fillEvaluations.length === 0
      ? null
      : allKnown(inventoryValues)
        ? sumDecimals(inventoryValues)
        : null;
  const netPnlUsd =
    realizedPnlUsd === null || inventoryMarkoutUsd === null
      ? null
      : realizedPnlUsd.plus(inventoryMarkoutUsd);
  const buyHoldValues = fillEvaluations.map((fill) => fill.buyHoldPnlUsd);
  const buyHoldPnlUsd =
    fillEvaluations.length > 0 && allKnown(buyHoldValues) ? sumDecimals(buyHoldValues) : null;
  const netVsBuyHoldUsd =
    netPnlUsd === null || buyHoldPnlUsd === null ? null : netPnlUsd.minus(buyHoldPnlUsd);
  const pnlUnknownReason =
    fillEvaluations.length === 0 || netPnlUsd !== null
      ? null
      : fillEvaluations.some((fill) => fill.hedge.status === 'unknown')
        ? `hedge_unknown:${fillEvaluations.find((fill) => fill.hedge.status === 'unknown')?.hedge.reason ?? 'unspecified'}`
        : fillEvaluations.some(
              (fill) => fill.hedge.residualQuantity.gt(0) && fill.inventoryMarkoutUsd === null,
            )
          ? 'inventory_markout_unknown:missing_synchronized_reference_mark'
          : realizedPnlUsd === null
            ? 'realized_pnl_unknown'
            : 'net_pnl_unknown';
  const markout1s = weightedMarkout(fillEvaluations, '1s');
  const markout10s = weightedMarkout(fillEvaluations, '10s');
  const markout60s = weightedMarkout(fillEvaluations, '60s');
  const hedgeStatuses = fillEvaluations.map((fill) => fill.hedge.status);
  const hedgeStatus: HedgeStatus =
    input.scope === 'calibration'
      ? 'not_applicable'
      : hedgeStatuses.length === 0
        ? 'not_applicable'
        : hedgeStatuses.every((status) => status === 'hedged')
          ? 'hedged'
          : hedgeStatuses.some((status) => status === 'unknown')
            ? 'unknown'
            : hedgeStatuses.some((status) => status === 'partially_hedged')
              ? 'partially_hedged'
              : 'unhedged';
  const hedgeSlippages = fillEvaluations
    .map((fill) => fill.hedge.slippageBps)
    .filter((value): value is Decimal => value !== null);
  const firstFill = fillEvaluations[0]?.fill;
  const lastFill = fillEvaluations[fillEvaluations.length - 1]?.fill;
  return {
    orderId: input.plan.orderId,
    scope: input.scope,
    split: input.split,
    model: input.model,
    venueId: input.plan.venueId,
    referenceVenueId: input.referenceVenueId,
    symbol: input.plan.symbol,
    side: input.plan.side,
    price: input.plan.price,
    requestedQuantity: input.plan.quantity,
    queueAheadAtPlacement: input.plan.queueAheadAtPlacement,
    placedAt: input.plan.placedAt,
    expiresAt: input.plan.expiresAt,
    hedgeLatencyMs,
    status: input.simulation.status,
    reason: input.simulation.reason,
    filledQuantity: input.simulation.filledQuantity,
    fillRatio: input.simulation.filledQuantity.div(input.plan.quantity),
    timeToFirstFillMs: firstFill === undefined ? null : firstFill.at - input.plan.placedAt,
    timeToFullFillMs:
      input.simulation.status === 'filled' && lastFill !== undefined
        ? lastFill.at - input.plan.placedAt
        : null,
    makerFeeUsd,
    hedgeStatus,
    hedgeQuantity,
    hedgeTargetQuantity,
    residualQuantity,
    hedgeNotionalUsd,
    hedgeFeeUsd,
    hedgeSlippageBps:
      hedgeSlippages.length === 0 ? null : sumDecimals(hedgeSlippages).div(hedgeSlippages.length),
    realizedPnlUsd,
    inventoryMarkoutUsd,
    netPnlUsd,
    markout1sBps: markout1s.bps,
    markout1sUsd: markout1s.usd,
    markout10sBps: markout10s.bps,
    markout10sUsd: markout10s.usd,
    markout60sBps: markout60s.bps,
    markout60sUsd: markout60s.usd,
    buyHoldPnlUsd,
    netVsBuyHoldUsd,
    pnlUnknownReason,
    fills: fillEvaluations,
  };
}
/**
 * Applies a portfolio-level inventory ledger to counterfactual maker fills.
 * Every fill must be funded by preseeded base or quote balances. The function
 * never borrows, never creates base, and caps a fill at the actual balance
 * available at its execution time.
 */
export function constrainLedgerToPreseedInventory(input: {
  ledger: readonly MakerOrderLedger[];
  initialInventory: PreseedInventoryByMarket;
}): InventoryConstrainedLedgerResult {
  const cashByMarket = new Map<string, Decimal>();
  const baseByMarket = new Map<string, Decimal>();
  const minimumCashByMarket = new Map<string, Decimal>();
  const minimumBaseByMarket = new Map<string, Decimal>();
  let seedCashUsd = ZERO;
  let seedCostBasisUsd = ZERO;

  const ensureMarket = (key: string): void => {
    if (!cashByMarket.has(key)) cashByMarket.set(key, ZERO);
    if (!baseByMarket.has(key)) baseByMarket.set(key, ZERO);
    if (!minimumCashByMarket.has(key)) minimumCashByMarket.set(key, ZERO);
    if (!minimumBaseByMarket.has(key)) minimumBaseByMarket.set(key, ZERO);
  };
  for (const [key, entry] of input.initialInventory) {
    if (!entry.baseQuantity.isFinite() || entry.baseQuantity.lt(0)) {
      throw new Error(`${key}: preseed baseQuantity must be finite and non-negative`);
    }
    if (!entry.costBasisUsd.isFinite() || entry.costBasisUsd.lt(0)) {
      throw new Error(`${key}: preseed costBasisUsd must be finite and non-negative`);
    }
    if (!entry.usdtBalanceUsd.isFinite() || entry.usdtBalanceUsd.lt(0)) {
      throw new Error(`${key}: preseed usdtBalanceUsd must be finite and non-negative`);
    }
    ensureMarket(key);
    cashByMarket.set(key, entry.usdtBalanceUsd);
    baseByMarket.set(key, entry.baseQuantity);
    minimumCashByMarket.set(key, entry.usdtBalanceUsd);
    minimumBaseByMarket.set(key, entry.baseQuantity);
    seedCashUsd = seedCashUsd.plus(entry.usdtBalanceUsd);
    seedCostBasisUsd = seedCostBasisUsd.plus(entry.costBasisUsd);
  }

  const applyCash = (key: string, delta: Decimal): void => {
    ensureMarket(key);
    const next = (cashByMarket.get(key) ?? ZERO).plus(delta);
    if (next.lt(0)) throw new Error(`${key}: inventory invariant violated: negative cash`);
    cashByMarket.set(key, next);
    const minimum = minimumCashByMarket.get(key) ?? ZERO;
    if (next.lt(minimum)) minimumCashByMarket.set(key, next);
  };
  const applyBase = (key: string, delta: Decimal): void => {
    ensureMarket(key);
    const next = (baseByMarket.get(key) ?? ZERO).plus(delta);
    if (next.lt(0)) throw new Error(`${key}: inventory invariant violated: negative base`);
    baseByMarket.set(key, next);
    const minimum = minimumBaseByMarket.get(key) ?? ZERO;
    if (next.lt(minimum)) minimumBaseByMarket.set(key, next);
  };

  interface FillRef {
    orderIndex: number;
    fillIndex: number;
    at: number;
    placedAt: number;
  }
  const fillRefs: FillRef[] = [];
  input.ledger.forEach((order, orderIndex) => {
    order.fills.forEach((fill, fillIndex) => {
      fillRefs.push({ orderIndex, fillIndex, at: fill.fill.at, placedAt: order.placedAt });
    });
  });
  fillRefs.sort(
    (left, right) =>
      left.at - right.at ||
      left.placedAt - right.placedAt ||
      input.ledger[left.orderIndex]!.orderId.localeCompare(
        input.ledger[right.orderIndex]!.orderId,
      ) ||
      left.fillIndex - right.fillIndex,
  );

  const adjustedByOrder = new Map<number, EvaluatedMakerFill[]>(
    input.ledger.map((_, index) => [index, []]),
  );
  const constrainedOrders = new Set<number>();
  const droppedUnknownReasonByOrder = new Map<number, string>();
  let fillsKept = 0;
  let makerFillsReduced = 0;
  let hedgeFillsReduced = 0;
  let makerBuyCashBlocked = 0;
  let makerSellInventoryBlocked = 0;
  let hedgeBuyCashBlocked = 0;
  let hedgeSellInventoryBlocked = 0;
  let zeroQuantityFills = 0;
  let unknownFillsDropped = 0;

  for (const ref of fillRefs) {
    const order = input.ledger[ref.orderIndex]!;
    const original = order.fills[ref.fillIndex]!;
    const makerKey = `${order.venueId}|${order.symbol}`;
    const referenceVenueId = order.referenceVenueId ?? order.venueId;
    const referenceKey = `${referenceVenueId}|${order.symbol}`;
    ensureMarket(makerKey);
    ensureMarket(referenceKey);

    const originalMakerQuantity = original.fill.quantity;
    const makerGross = originalMakerQuantity.mul(original.fill.price);
    const makerFeeRate = makerGross.gt(0) ? original.makerFeeUsd.div(makerGross) : ZERO;
    let makerQuantity = originalMakerQuantity;
    if (order.side === 'buy') {
      const unitCost = original.fill.price.mul(ONE.plus(makerFeeRate));
      const affordable = unitCost.gt(0) ? (cashByMarket.get(makerKey) ?? ZERO).div(unitCost) : ZERO;
      makerQuantity = Decimal.min(makerQuantity, affordable);
    } else {
      makerQuantity = Decimal.min(makerQuantity, baseByMarket.get(makerKey) ?? ZERO);
    }
    if (makerQuantity.lt(originalMakerQuantity)) makerFillsReduced += 1;
    if (makerQuantity.lt(originalMakerQuantity)) constrainedOrders.add(ref.orderIndex);
    if (makerQuantity.lte(0)) {
      zeroQuantityFills += 1;
      if (original.hedge.status === 'unknown') {
        unknownFillsDropped += 1;
        droppedUnknownReasonByOrder.set(
          ref.orderIndex,
          `hedge_unknown:${original.hedge.reason ?? 'unspecified'}`,
        );
      }
      if (order.side === 'buy') makerBuyCashBlocked += 1;
      else makerSellInventoryBlocked += 1;
      continue;
    }

    const makerRatio = makerQuantity.div(originalMakerQuantity);
    const makerFeeUsd = original.makerFeeUsd.mul(makerRatio);
    const makerCashUsd = original.makerCashUsd.mul(makerRatio);
    applyBase(makerKey, order.side === 'buy' ? makerQuantity : makerQuantity.neg());
    applyCash(
      makerKey,
      order.side === 'buy'
        ? makerQuantity.mul(original.fill.price).plus(makerFeeUsd).neg()
        : makerQuantity.mul(original.fill.price).minus(makerFeeUsd),
    );

    const originalHedgeQuantity = original.hedge.hedgedQuantity;
    let hedgeQuantity = Decimal.min(originalHedgeQuantity, makerQuantity);
    if (originalHedgeQuantity.gt(0)) {
      if (order.side === 'buy') {
        const available = baseByMarket.get(referenceKey) ?? ZERO;
        const before = hedgeQuantity;
        hedgeQuantity = Decimal.min(hedgeQuantity, available);
        if (hedgeQuantity.lt(before)) hedgeSellInventoryBlocked += 1;
      } else {
        const unitCost = original.hedge.notionalUsd
          .plus(original.hedge.feeUsd)
          .plus(original.hedge.extraSlippageUsd)
          .div(originalHedgeQuantity);
        const affordable = unitCost.gt(0)
          ? (cashByMarket.get(referenceKey) ?? ZERO).div(unitCost)
          : ZERO;
        const before = hedgeQuantity;
        hedgeQuantity = Decimal.min(hedgeQuantity, affordable);
        if (hedgeQuantity.lt(before)) hedgeBuyCashBlocked += 1;
      }
    }
    if (hedgeQuantity.lt(originalHedgeQuantity)) hedgeFillsReduced += 1;
    if (hedgeQuantity.lt(originalHedgeQuantity)) constrainedOrders.add(ref.orderIndex);

    const hedgeScale = originalHedgeQuantity.gt(0)
      ? hedgeQuantity.div(originalHedgeQuantity)
      : ZERO;
    const hedgeTargetQuantity = Decimal.min(original.hedge.targetQuantity, makerQuantity);
    let hedgeStatus: HedgeStatus;
    if (original.hedge.status === 'not_applicable') hedgeStatus = 'not_applicable';
    else if (original.hedge.status === 'unknown') hedgeStatus = 'unknown';
    else if (hedgeQuantity.lte(0)) hedgeStatus = 'unhedged';
    else if (hedgeQuantity.gte(hedgeTargetQuantity)) hedgeStatus = 'hedged';
    else hedgeStatus = 'partially_hedged';

    const hedgeNotionalUsd = original.hedge.notionalUsd.mul(hedgeScale);
    const hedgeFeeUsd = original.hedge.feeUsd.mul(hedgeScale);
    const hedgeExtraSlippageUsd = original.hedge.extraSlippageUsd.mul(hedgeScale);
    const hedgeNetCash = hedgeNotionalUsd.minus(hedgeFeeUsd).minus(hedgeExtraSlippageUsd);
    if (hedgeQuantity.gt(0)) {
      if (order.side === 'buy') {
        applyBase(referenceKey, hedgeQuantity.neg());
        applyCash(referenceKey, hedgeNetCash);
      } else {
        applyCash(referenceKey, hedgeNetCash.neg());
        applyBase(referenceKey, hedgeQuantity);
      }
    }

    let realizedPnlUsd: Decimal | null;
    if (hedgeStatus === 'unknown' || hedgeStatus === 'not_applicable') {
      realizedPnlUsd = null;
    } else if (hedgeQuantity.lte(0)) {
      realizedPnlUsd = ZERO;
    } else {
      const makerCashAllocated = makerCashUsd.mul(hedgeQuantity.div(makerQuantity));
      realizedPnlUsd =
        order.side === 'buy'
          ? hedgeNetCash.minus(makerCashAllocated)
          : makerCashAllocated.minus(hedgeNetCash);
    }

    const residualQuantity = makerQuantity.minus(hedgeQuantity);
    let inventoryMarkoutUsd: Decimal | null = null;
    if (original.inventoryMarkoutUsd !== null) {
      const originalResidual = original.hedge.residualQuantity;
      inventoryMarkoutUsd = originalResidual.gt(0)
        ? original.inventoryMarkoutUsd.div(originalResidual).mul(residualQuantity)
        : ZERO;
    }
    const markouts = Object.fromEntries(
      MARKOUT_HORIZONS.map((horizon) => {
        const mark = original.markouts[horizon];
        return [horizon, { ...mark, usd: mark.usd === null ? null : mark.usd.mul(makerRatio) }];
      }),
    ) as Record<MarkoutHorizon, MarkoutResult>;
    const adjusted: EvaluatedMakerFill = {
      fill: { ...original.fill, quantity: makerQuantity },
      makerFeeUsd,
      makerCashUsd,
      hedge: {
        ...original.hedge,
        status: hedgeStatus,
        targetQuantity: hedgeTargetQuantity,
        hedgedQuantity: hedgeQuantity,
        residualQuantity,
        notionalUsd: hedgeNotionalUsd,
        feeUsd: hedgeFeeUsd,
        extraSlippageUsd: hedgeExtraSlippageUsd,
        reason:
          hedgeQuantity.lt(originalHedgeQuantity) || makerQuantity.lt(originalMakerQuantity)
            ? 'inventory_constrained'
            : original.hedge.reason,
      },
      realizedPnlUsd,
      markouts,
      buyHoldPnlUsd:
        original.buyHoldPnlUsd === null ? null : original.buyHoldPnlUsd.mul(makerRatio),
      inventoryMarkoutUsd,
    };
    adjustedByOrder.get(ref.orderIndex)!.push(adjusted);
    fillsKept += 1;
  }

  const reboundedLedger = input.ledger.map((order, index) => {
    const fillEvaluations = adjustedByOrder.get(index) ?? [];
    const filledQuantity = sumDecimals(fillEvaluations.map((fill) => fill.fill.quantity));
    const makerFeeUsd = sumDecimals(fillEvaluations.map((fill) => fill.makerFeeUsd));
    const hedgeQuantity = sumDecimals(fillEvaluations.map((fill) => fill.hedge.hedgedQuantity));
    const hedgeTargetQuantity = sumDecimals(
      fillEvaluations.map((fill) => fill.hedge.targetQuantity),
    );
    const residualQuantity = sumDecimals(
      fillEvaluations.map((fill) => fill.hedge.residualQuantity),
    );
    const hedgeNotionalUsd = sumDecimals(fillEvaluations.map((fill) => fill.hedge.notionalUsd));
    const hedgeFeeUsd = sumDecimals(fillEvaluations.map((fill) => fill.hedge.feeUsd));
    const realizedValues = fillEvaluations.map((fill) => {
      if (fill.hedge.status === 'unhedged' || fill.hedge.status === 'partially_hedged') {
        return fill.realizedPnlUsd ?? ZERO;
      }
      return fill.realizedPnlUsd;
    });
    const realizedPnlUsd = allKnown(realizedValues) ? sumDecimals(realizedValues) : null;
    const inventoryValues = fillEvaluations.map((fill) => fill.inventoryMarkoutUsd);
    const inventoryMarkoutUsd =
      fillEvaluations.length === 0
        ? null
        : allKnown(inventoryValues)
          ? sumDecimals(inventoryValues)
          : null;
    const netPnlUsd =
      realizedPnlUsd === null || inventoryMarkoutUsd === null
        ? null
        : realizedPnlUsd.plus(inventoryMarkoutUsd);
    const buyHoldValues = fillEvaluations.map((fill) => fill.buyHoldPnlUsd);
    const buyHoldPnlUsd =
      fillEvaluations.length > 0 && allKnown(buyHoldValues) ? sumDecimals(buyHoldValues) : null;
    const netVsBuyHoldUsd =
      netPnlUsd === null || buyHoldPnlUsd === null ? null : netPnlUsd.minus(buyHoldPnlUsd);
    const droppedUnknownReason = droppedUnknownReasonByOrder.get(index);
    const pnlUnknownReason =
      droppedUnknownReason !== undefined && fillEvaluations.length === 0
        ? droppedUnknownReason
        : fillEvaluations.length === 0 || netPnlUsd !== null
          ? null
          : fillEvaluations.some((fill) => fill.hedge.status === 'unknown')
            ? `hedge_unknown:${fillEvaluations.find((fill) => fill.hedge.status === 'unknown')?.hedge.reason ?? 'unspecified'}`
            : fillEvaluations.some(
                  (fill) => fill.hedge.residualQuantity.gt(0) && fill.inventoryMarkoutUsd === null,
                )
              ? 'inventory_markout_unknown:missing_synchronized_reference_mark'
              : realizedPnlUsd === null
                ? 'realized_pnl_unknown'
                : 'net_pnl_unknown';
    const markout1s = weightedMarkout(fillEvaluations, '1s');
    const markout10s = weightedMarkout(fillEvaluations, '10s');
    const markout60s = weightedMarkout(fillEvaluations, '60s');
    const hedgeStatuses = fillEvaluations.map((fill) => fill.hedge.status);
    const hedgeStatus: HedgeStatus =
      hedgeStatuses.length === 0
        ? 'not_applicable'
        : hedgeStatuses.every((status) => status === 'hedged')
          ? 'hedged'
          : hedgeStatuses.some((status) => status === 'unknown')
            ? 'unknown'
            : hedgeStatuses.some((status) => status === 'partially_hedged')
              ? 'partially_hedged'
              : 'unhedged';
    const firstFill = fillEvaluations[0]?.fill;
    const lastFill = fillEvaluations[fillEvaluations.length - 1]?.fill;
    const reduced = filledQuantity.lt(order.filledQuantity);
    const orderConstrained = constrainedOrders.has(index);
    const status: OrderStatus =
      fillEvaluations.length === 0
        ? order.status === 'unknown' || droppedUnknownReason !== undefined
          ? 'unknown'
          : 'expired'
        : reduced
          ? 'partial'
          : order.status;
    const slippages = fillEvaluations
      .map((fill) => fill.hedge.slippageBps)
      .filter((value): value is Decimal => value !== null);
    return {
      ...order,
      status,
      reason: reduced || orderConstrained ? 'inventory_constrained' : order.reason,
      filledQuantity,
      fillRatio: order.requestedQuantity.gt(0) ? filledQuantity.div(order.requestedQuantity) : ZERO,
      timeToFirstFillMs: firstFill === undefined ? null : firstFill.at - order.placedAt,
      timeToFullFillMs:
        status === 'filled' && lastFill !== undefined ? lastFill.at - order.placedAt : null,
      makerFeeUsd,
      hedgeStatus,
      hedgeQuantity,
      hedgeTargetQuantity,
      residualQuantity,
      hedgeNotionalUsd,
      hedgeFeeUsd,
      hedgeSlippageBps:
        slippages.length === 0 ? null : sumDecimals(slippages).div(slippages.length),
      realizedPnlUsd,
      inventoryMarkoutUsd,
      netPnlUsd,
      markout1sBps: markout1s.bps,
      markout1sUsd: markout1s.usd,
      markout10sBps: markout10s.bps,
      markout10sUsd: markout10s.usd,
      markout60sBps: markout60s.bps,
      markout60sUsd: markout60s.usd,
      buyHoldPnlUsd,
      netVsBuyHoldUsd,
      pnlUnknownReason,
      fills: fillEvaluations,
    };
  });

  return {
    ledger: reboundedLedger,
    audit: {
      seedMarkets: [...input.initialInventory.keys()].sort(),
      seedNavUsd: seedCashUsd.plus(seedCostBasisUsd),
      seedCashUsd,
      seedCostBasisUsd,
      fillsSeen: fillRefs.length,
      fillsKept,
      makerFillsReduced,
      hedgeFillsReduced,
      makerBuyCashBlocked,
      makerSellInventoryBlocked,
      hedgeBuyCashBlocked,
      hedgeSellInventoryBlocked,
      zeroQuantityFills,
      unknownFillsDropped,
      unknownOrdersWithDroppedFills: droppedUnknownReasonByOrder.size,
      minimumCashByMarket: Object.fromEntries(minimumCashByMarket),
      minimumBaseByMarket: Object.fromEntries(minimumBaseByMarket),
      endingCashByMarket: Object.fromEntries(cashByMarket),
      endingBaseByMarket: Object.fromEntries(baseByMarket),
    },
  };
}
export interface InventoryMarkToMarketPosition {
  venueId: string;
  symbol: string;
  baseQuantity: Decimal;
  minimumBaseQuantity: Decimal;
  averageEntryPriceUsd: Decimal | null;
  costBasisUsd: Decimal;
  markPriceUsd: Decimal | null;
  inventoryValueUsd: Decimal | null;
  unrealizedPnlUsd: Decimal | null;
  status: 'OK' | 'UNKNOWN';
  reason: string | null;
}

export interface InventoryMarkToMarketResult {
  status: 'OK' | 'UNKNOWN';
  reason: string | null;
  initialCapitalUsd: Decimal;
  cashBalanceUsd: Decimal | null;
  cashDeltaUsd: Decimal;
  realizedPnlUsd: Decimal | null;
  unrealizedPnlUsd: Decimal | null;
  buyHoldPnlUsd: Decimal | null;
  terminalNetPnlUsd: Decimal | null;
  finalEquityUsd: Decimal | null;
  inventoryCostBasisUsd: Decimal | null;
  inventoryValueUsd: Decimal | null;
  inventoryBaseQuantity: Decimal | null;
  reconciles: boolean;
  requiresBorrow: boolean;
  perOrderBuyHoldKnownSubtotalUsd: Decimal | null;
  perOrderBuyHoldUnknownOrders: number;
  positions: InventoryMarkToMarketPosition[];
}

interface MutableInventoryPosition {
  venueId: string;
  symbol: string;
  quantity: Decimal;
  minimumQuantity: Decimal;
  costBasisUsd: Decimal;
}

function applyInventoryDelta(
  position: MutableInventoryPosition,
  delta: Decimal,
  price: Decimal,
): void {
  if (delta.isZero()) return;
  const oldQuantity = position.quantity;
  const newQuantity = oldQuantity.plus(delta);
  if (oldQuantity.isZero() || oldQuantity.mul(delta).gt(0)) {
    position.costBasisUsd = position.costBasisUsd.plus(delta.mul(price));
  } else {
    const closingQuantity = Decimal.min(oldQuantity.abs(), delta.abs());
    const sign = oldQuantity.isPositive() ? new Decimal(1) : new Decimal(-1);
    const averageCost = position.costBasisUsd.div(oldQuantity);
    position.costBasisUsd = position.costBasisUsd.minus(averageCost.mul(closingQuantity).mul(sign));
    const remainingDelta = delta.plus(sign.mul(closingQuantity));
    if (remainingDelta.isZero()) {
      position.costBasisUsd = ZERO;
    } else {
      position.costBasisUsd = position.costBasisUsd.plus(remainingDelta.mul(price));
    }
  }
  position.quantity = newQuantity;
  if (newQuantity.lt(position.minimumQuantity)) position.minimumQuantity = newQuantity;
}

function sumDecimalsOrNull(values: readonly (Decimal | null)[]): Decimal | null {
  const known = values.filter((value): value is Decimal => value !== null);
  return known.length === 0 ? null : known.reduce((sum, value) => sum.plus(value), ZERO);
}

/**
 * Research-only split-level mark-to-market. Inventory starts flat, changes by
 * the signed maker-minus-hedge quantity of every fill, and is liquidated at the
 * split end using the latest book known at that instant. Per-order 60s
 * markouts remain diagnostic and do not gate this benchmark.
 */
export function buildInventoryMarkToMarket(input: {
  ledger: readonly MakerOrderLedger[];
  endAt: number;
  booksByMarket: ReadonlyMap<string, readonly MakerQueueBook[]>;
  maxBookAgeMs: number;
  initialCapitalUsd: Decimal;
  initialInventory?: PreseedInventoryByMarket;
}): InventoryMarkToMarketResult {
  if (!input.initialCapitalUsd.isFinite() || input.initialCapitalUsd.lte(0)) {
    throw new Error('initialCapitalUsd must be positive');
  }
  if (!Number.isInteger(input.maxBookAgeMs) || input.maxBookAgeMs < 0) {
    throw new Error('maxBookAgeMs must be a non-negative integer');
  }
  const positions = new Map<string, MutableInventoryPosition>();
  const initialPositions = new Map<string, PreseedInventoryEntry>();
  let initialCashUsd = input.initialCapitalUsd;
  let initialCostBasisUsd = ZERO;
  if (input.initialInventory !== undefined) {
    initialCashUsd = ZERO;
    for (const [key, entry] of input.initialInventory) {
      if (!entry.baseQuantity.isFinite() || entry.baseQuantity.lt(0)) {
        throw new Error(`${key}: preseed baseQuantity must be finite and non-negative`);
      }
      if (!entry.costBasisUsd.isFinite() || entry.costBasisUsd.lt(0)) {
        throw new Error(`${key}: preseed costBasisUsd must be finite and non-negative`);
      }
      if (!entry.usdtBalanceUsd.isFinite() || entry.usdtBalanceUsd.lt(0)) {
        throw new Error(`${key}: preseed usdtBalanceUsd must be finite and non-negative`);
      }
      if (positions.has(key)) throw new Error(`${key}: duplicate preseed inventory market`);
      const separator = key.indexOf('|');
      if (separator <= 0 || separator === key.length - 1) {
        throw new Error(`${key}: preseed inventory key must be venue|symbol`);
      }
      const venueId = key.slice(0, separator);
      const symbol = key.slice(separator + 1);
      initialPositions.set(key, entry);
      initialCashUsd = initialCashUsd.plus(entry.usdtBalanceUsd);
      initialCostBasisUsd = initialCostBasisUsd.plus(entry.costBasisUsd);
      positions.set(key, {
        venueId,
        symbol,
        quantity: new Decimal(entry.baseQuantity),
        minimumQuantity: new Decimal(entry.baseQuantity),
        costBasisUsd: new Decimal(entry.costBasisUsd),
      });
    }
    const seededNavUsd = initialCashUsd.plus(initialCostBasisUsd);
    if (!seededNavUsd.eq(input.initialCapitalUsd)) {
      throw new Error(
        `preseed nav ${seededNavUsd.toFixed()} does not equal initialCapitalUsd ${input.initialCapitalUsd.toFixed()}`,
      );
    }
  }
  let cashDeltaUsd = ZERO;
  for (const order of input.ledger) {
    const key = `${order.venueId}|${order.symbol}`;
    const position = positions.get(key) ?? {
      venueId: order.venueId,
      symbol: order.symbol,
      quantity: ZERO,
      minimumQuantity: ZERO,
      costBasisUsd: ZERO,
    };
    positions.set(key, position);
    for (const fill of order.fills) {
      const quantity = fill.fill.quantity;
      const price = fill.fill.price;
      const hedgeQuantity = fill.hedge.hedgedQuantity;
      const hedgePrice = fill.hedge.averagePrice ?? ZERO;
      const hedgeCost = fill.hedge.feeUsd.plus(fill.hedge.extraSlippageUsd);
      const netBaseDelta =
        order.side === 'buy' ? quantity.minus(hedgeQuantity) : hedgeQuantity.minus(quantity);
      cashDeltaUsd =
        order.side === 'buy'
          ? cashDeltaUsd
              .minus(quantity.mul(price))
              .minus(fill.makerFeeUsd)
              .plus(hedgeQuantity.mul(hedgePrice))
              .minus(hedgeCost)
          : cashDeltaUsd
              .plus(quantity.mul(price))
              .minus(fill.makerFeeUsd)
              .minus(hedgeQuantity.mul(hedgePrice))
              .minus(hedgeCost);
      applyInventoryDelta(position, netBaseDelta, price);
    }
  }

  const markedPositions: InventoryMarkToMarketPosition[] = [];
  let totalInventoryValueUsd = ZERO;
  let totalCostBasisUsd = ZERO;
  let requiresBorrow = false;
  let unknownReason: string | null = null;
  for (const position of positions.values()) {
    const books = input.booksByMarket.get(`${position.venueId}|${position.symbol}`) ?? [];
    const endBook = latestBookAtOrBefore(books, input.endAt, input.maxBookAgeMs);
    let markPriceUsd: Decimal | null = null;
    let inventoryValueUsd: Decimal | null = null;
    let unrealizedPnlUsd: Decimal | null = null;
    let status: 'OK' | 'UNKNOWN' = 'OK';
    let reason: string | null = null;
    if (position.quantity.isZero()) {
      unrealizedPnlUsd = ZERO;
    } else {
      const level =
        endBook === null
          ? undefined
          : position.quantity.isPositive()
            ? bestBid(endBook)
            : bestAsk(endBook);
      if (endBook === null || level === undefined) {
        status = 'UNKNOWN';
        reason = 'missing_end_asof_book_for_inventory';
        unknownReason = reason;
      } else {
        markPriceUsd = level.price;
        inventoryValueUsd = position.quantity.mul(markPriceUsd);
        unrealizedPnlUsd = inventoryValueUsd.minus(position.costBasisUsd);
        totalInventoryValueUsd = totalInventoryValueUsd.plus(inventoryValueUsd);
      }
    }
    if (inventoryValueUsd === null) {
      inventoryValueUsd = ZERO;
    }
    if (unrealizedPnlUsd === null) unrealizedPnlUsd = null;
    totalCostBasisUsd = totalCostBasisUsd.plus(position.costBasisUsd);
    if (position.minimumQuantity.lt(0)) {
      requiresBorrow = true;
      status = 'UNKNOWN';
      reason = 'negative_inventory_requires_borrow';
      unknownReason = reason;
      unrealizedPnlUsd = null;
      inventoryValueUsd = null;
    }
    markedPositions.push({
      venueId: position.venueId,
      symbol: position.symbol,
      baseQuantity: position.quantity,
      minimumBaseQuantity: position.minimumQuantity,
      averageEntryPriceUsd: position.quantity.isZero()
        ? null
        : position.costBasisUsd.div(position.quantity),
      costBasisUsd: position.costBasisUsd,
      markPriceUsd,
      inventoryValueUsd,
      unrealizedPnlUsd,
      status,
      reason,
    });
  }
  const perOrderFilled = input.ledger.filter((order) => order.filledQuantity.gt(0));
  const perOrderBuyHoldKnownSubtotalUsd = sumDecimalsOrNull(
    perOrderFilled.map((order) => order.buyHoldPnlUsd),
  );
  const perOrderBuyHoldUnknownOrders = perOrderFilled.filter(
    (order) => order.buyHoldPnlUsd === null,
  ).length;
  const cashBalanceUsd = initialCashUsd.plus(cashDeltaUsd);
  if (cashBalanceUsd.lt(0)) {
    requiresBorrow = true;
    unknownReason = 'negative_cash_requires_borrow';
  }
  const status: 'OK' | 'UNKNOWN' = unknownReason === null ? 'OK' : 'UNKNOWN';
  if (status === 'UNKNOWN') {
    return {
      status,
      reason: unknownReason,
      initialCapitalUsd: input.initialCapitalUsd,
      cashBalanceUsd: null,
      cashDeltaUsd,
      realizedPnlUsd: null,
      unrealizedPnlUsd: null,
      buyHoldPnlUsd: null,
      terminalNetPnlUsd: null,
      finalEquityUsd: null,
      inventoryCostBasisUsd: null,
      inventoryValueUsd: null,
      inventoryBaseQuantity: null,
      reconciles: false,
      requiresBorrow,
      perOrderBuyHoldKnownSubtotalUsd,
      perOrderBuyHoldUnknownOrders,
      positions: markedPositions,
    };
  }
  const realizedPnlUsd = cashDeltaUsd.plus(totalCostBasisUsd).minus(initialCostBasisUsd);
  const unrealizedPnlUsd = totalInventoryValueUsd.minus(totalCostBasisUsd);
  let buyHoldPnlUsd: Decimal | null = unrealizedPnlUsd;
  if (input.initialInventory !== undefined) {
    let seededBuyHoldUsd = ZERO;
    let seededBuyHoldKnown = true;
    for (const [key, entry] of initialPositions) {
      if (entry.baseQuantity.isZero()) continue;
      const books = input.booksByMarket.get(key) ?? [];
      const endBook = latestBookAtOrBefore(books, input.endAt, input.maxBookAgeMs);
      const level = endBook === null ? undefined : bestBid(endBook);
      if (level === undefined) {
        seededBuyHoldKnown = false;
        break;
      }
      seededBuyHoldUsd = seededBuyHoldUsd.plus(
        entry.baseQuantity.mul(level.price).minus(entry.costBasisUsd),
      );
    }
    buyHoldPnlUsd = seededBuyHoldKnown ? seededBuyHoldUsd : null;
  }
  const terminalNetPnlUsd = realizedPnlUsd.plus(unrealizedPnlUsd);
  const finalEquityUsd = input.initialCapitalUsd.plus(terminalNetPnlUsd);
  return {
    status,
    reason: null,
    initialCapitalUsd: input.initialCapitalUsd,
    cashBalanceUsd,
    cashDeltaUsd,
    realizedPnlUsd,
    unrealizedPnlUsd,
    buyHoldPnlUsd,
    terminalNetPnlUsd,
    finalEquityUsd,
    inventoryCostBasisUsd: totalCostBasisUsd,
    inventoryValueUsd: totalInventoryValueUsd,
    inventoryBaseQuantity: [...positions.values()].reduce(
      (sum, position) => sum.plus(position.quantity),
      ZERO,
    ),
    reconciles: finalEquityUsd.eq(cashBalanceUsd.plus(totalInventoryValueUsd)),
    requiresBorrow,
    perOrderBuyHoldKnownSubtotalUsd,
    perOrderBuyHoldUnknownOrders,
    positions: markedPositions,
  };
}
export interface LedgerSummary {
  orders: number;
  filledOrders: number;
  fullFills: number;
  partialFills: number;
  expiredOrders: number;
  unknownOrders: number;
  fillRate: number;
  totalFilledQuantity: Decimal;
  meanTimeToFirstFillMs: number | null;
  meanTimeToFullFillMs: number | null;
  markout1sBps: Decimal | null;
  markout10sBps: Decimal | null;
  markout60sBps: Decimal | null;
  makerFeeUsd: Decimal;
  hedgeFeeUsd: Decimal;
  hedgeStatusCounts: HedgeStatusCounts;
  realizedPnlUsd: Decimal | null;
  inventoryMarkoutUsd: Decimal | null;
  netPnlUsd: Decimal | null;
  buyHoldPnlUsd: Decimal | null;
  netVsBuyHoldUsd: Decimal | null;
  knownRealizedPnlSubtotalUsd: Decimal | null;
  knownInventoryMarkoutSubtotalUsd: Decimal | null;
  knownNetPnlSubtotalUsd: Decimal | null;
  knownNetVsBuyHoldSubtotalUsd: Decimal | null;
  unknownPnlOrders: number;
  unknownPnlReasons: Record<string, number>;
  distinctMarkets: number;
}

function nullableSum(values: readonly (Decimal | null)[]): Decimal | null {
  const known = values.filter((value): value is Decimal => value !== null);
  return known.length === 0 ? null : sumDecimals(known);
}

export function summarizeLedger(ledger: readonly MakerOrderLedger[]): LedgerSummary {
  const filled = ledger.filter((order) => order.filledQuantity.gt(0));
  const hedgeStatusCounts = countHedgeStatuses(
    ledger.flatMap((order) => order.fills.map((fill) => fill.hedge)),
  );
  const timeToFirst = filled
    .map((order) => order.timeToFirstFillMs)
    .filter((value): value is number => value !== null);
  const timeToFull = filled
    .map((order) => order.timeToFullFillMs)
    .filter((value): value is number => value !== null);
  const allMarkout1s = ledger.map((order) => order.markout1sBps);
  const allMarkout10s = ledger.map((order) => order.markout10sBps);
  const allMarkout60s = ledger.map((order) => order.markout60sBps);
  const knownMarkout = (values: readonly (Decimal | null)[]): Decimal | null => {
    const entries = values.filter((value): value is Decimal => value !== null);
    return entries.length === 0 ? null : sumDecimals(entries).div(entries.length);
  };
  const filledKnownNet = filled.every((order) => order.netPnlUsd !== null);
  const filledKnownRealized = filled.every((order) => order.realizedPnlUsd !== null);
  const filledKnownInventory = filled.every((order) => order.inventoryMarkoutUsd !== null);
  const filledKnownBuyHold = filled.every((order) => order.buyHoldPnlUsd !== null);
  const filledKnownVsHold = filled.every((order) => order.netVsBuyHoldUsd !== null);
  const unknownPnlReasons: Record<string, number> = {};
  for (const order of filled) {
    if (order.netPnlUsd !== null) continue;
    const reason = order.pnlUnknownReason ?? 'unspecified_unknown_pnl';
    unknownPnlReasons[reason] = (unknownPnlReasons[reason] ?? 0) + 1;
  }
  return {
    orders: ledger.length,
    filledOrders: filled.length,
    fullFills: ledger.filter((order) => order.status === 'filled').length,
    partialFills: ledger.filter((order) => order.status === 'partial').length,
    expiredOrders: ledger.filter((order) => order.status === 'expired').length,
    unknownOrders: ledger.filter((order) => order.status === 'unknown').length,
    fillRate: ledger.length === 0 ? 0 : filled.length / ledger.length,
    totalFilledQuantity: sumDecimals(filled.map((order) => order.filledQuantity)),
    meanTimeToFirstFillMs:
      timeToFirst.length === 0
        ? null
        : timeToFirst.reduce((sum, value) => sum + value, 0) / timeToFirst.length,
    meanTimeToFullFillMs:
      timeToFull.length === 0
        ? null
        : timeToFull.reduce((sum, value) => sum + value, 0) / timeToFull.length,
    markout1sBps: knownMarkout(allMarkout1s),
    markout10sBps: knownMarkout(allMarkout10s),
    markout60sBps: knownMarkout(allMarkout60s),
    makerFeeUsd: sumDecimals(ledger.map((order) => order.makerFeeUsd)),
    hedgeFeeUsd: sumDecimals(ledger.map((order) => order.hedgeFeeUsd)),
    hedgeStatusCounts,
    realizedPnlUsd: filledKnownRealized
      ? nullableSum(ledger.map((order) => order.realizedPnlUsd))
      : null,
    inventoryMarkoutUsd: filledKnownInventory
      ? nullableSum(ledger.map((order) => order.inventoryMarkoutUsd))
      : null,
    netPnlUsd: filledKnownNet ? nullableSum(ledger.map((order) => order.netPnlUsd)) : null,
    buyHoldPnlUsd: filledKnownBuyHold
      ? nullableSum(ledger.map((order) => order.buyHoldPnlUsd))
      : null,
    netVsBuyHoldUsd: filledKnownVsHold
      ? nullableSum(ledger.map((order) => order.netVsBuyHoldUsd))
      : null,
    knownRealizedPnlSubtotalUsd: nullableSum(
      filled
        .map((order) => order.realizedPnlUsd)
        .filter((value): value is Decimal => value !== null),
    ),
    knownInventoryMarkoutSubtotalUsd: nullableSum(
      filled
        .map((order) => order.inventoryMarkoutUsd)
        .filter((value): value is Decimal => value !== null),
    ),
    knownNetPnlSubtotalUsd: nullableSum(
      filled.map((order) => order.netPnlUsd).filter((value): value is Decimal => value !== null),
    ),
    knownNetVsBuyHoldSubtotalUsd: nullableSum(
      filled
        .map((order) => order.netVsBuyHoldUsd)
        .filter((value): value is Decimal => value !== null),
    ),
    unknownPnlOrders: filled.filter((order) => order.netPnlUsd === null).length,
    unknownPnlReasons,
    distinctMarkets: new Set(ledger.map((order) => order.symbol)).size,
  };
}

export interface CurvePoint {
  at: number;
  hedgeLatencyMs: number;
  cumulativeNetPnlUsd: Decimal;
  cumulativeKnownOrders: number;
  cumulativeUnknownOrders: number;
}

export function buildLedgerCurve(ledger: readonly MakerOrderLedger[]): CurvePoint[] {
  const points: CurvePoint[] = [];
  let cumulative = ZERO;
  let known = 0;
  let unknown = 0;
  for (const order of [...ledger].sort((left, right) => left.placedAt - right.placedAt)) {
    if (order.filledQuantity.lte(0)) continue;
    if (order.netPnlUsd === null) {
      unknown += 1;
    } else {
      cumulative = cumulative.plus(order.netPnlUsd);
      known += 1;
    }
    points.push({
      at: order.placedAt,
      hedgeLatencyMs: order.hedgeLatencyMs,
      cumulativeNetPnlUsd: cumulative,
      cumulativeKnownOrders: known,
      cumulativeUnknownOrders: unknown,
    });
  }
  return points;
}

export interface AssessmentDecision {
  status: AssessmentStatus;
  reasons: string[];
  strictReady: false;
}

export function assessLedger(input: {
  scope: 'calibration' | 'two_leg';
  summary: LedgerSummary;
  durationMs: number;
  wsProvenanceComplete: boolean;
}): AssessmentDecision {
  const reasons: string[] = [];
  if (!input.wsProvenanceComplete) reasons.push('websocket_provenance_incomplete');
  if (input.summary.orders === 0) reasons.push('no_orders');
  if (input.summary.filledOrders === 0) reasons.push('no_ws_aggressor_fills');
  if (input.durationMs < MAKER_QUEUE_THRESHOLDS.minSplitDurationMs) {
    reasons.push('split_duration_below_threshold');
  }
  if (input.summary.orders < MAKER_QUEUE_THRESHOLDS.minOrdersPerSplit) {
    reasons.push('order_sample_below_threshold');
  }
  const minFills =
    input.scope === 'two_leg'
      ? MAKER_QUEUE_THRESHOLDS.minTwoLegFilledOrdersPerSplit
      : MAKER_QUEUE_THRESHOLDS.minFilledOrdersPerSplit;
  if (input.summary.filledOrders < minFills) reasons.push('fill_sample_below_threshold');
  if (input.summary.distinctMarkets < MAKER_QUEUE_THRESHOLDS.minDistinctMarkets) {
    reasons.push('market_sample_below_threshold');
  }
  if (!input.wsProvenanceComplete && input.summary.filledOrders === 0) {
    return { status: 'UNKNOWN', reasons: [...new Set(reasons)], strictReady: false };
  }
  if (reasons.length > 0) {
    return { status: 'INSUFFICIENT_DATA', reasons: [...new Set(reasons)], strictReady: false };
  }
  if (input.scope === 'two_leg' && input.summary.netPnlUsd === null) {
    return {
      status: 'UNKNOWN',
      reasons: ['net_pnl_has_unknown_inventory_mark'],
      strictReady: false,
    };
  }
  return { status: 'NO_EDGE', reasons: ['thresholds_met_but_no_holdout_edge'], strictReady: false };
}
export function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state += 0x6d2b79f5;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
}

export interface ModelSplitResult {
  summary: LedgerSummary;
  decision: AssessmentDecision;
  ledger: MakerOrderLedger[];
  curve: CurvePoint[];
  inventoryBenchmark: InventoryMarkToMarketResult;
}

export interface ModelRunResult {
  train: ModelSplitResult;
  test: ModelSplitResult;
  overallStatus: AssessmentStatus;
  overallReasons: string[];
}

export interface MakerQueueRunOptions {
  data: MakerQueueData;
  makerVenueId: string;
  referenceVenueId: string;
  symbols: readonly string[];
  makerConstraints: ReadonlyMap<string, MarketConstraints>;
  referenceConstraints: ReadonlyMap<string, MarketConstraints>;
  makerFees: ReadonlyMap<string, VenueFees>;
  referenceFees: ReadonlyMap<string, VenueFees>;
  trainFraction: number;
  orderIntervalMs: number;
  orderTtlMs: number;
  notionalUsd: Decimal;
  minSignalBps: Decimal;
  maxReferenceAgeMs: number;
  maxCrossVenueGapMs: number;
  maxEventGapMs: number;
  extraSlippageBps: Decimal;
  queueParameters: QueueSimulationParameters;
  seed: number;
  hedgeLatencyMs?: number;
  initialCapitalUsd?: Decimal;
  windows?: { cutoffAt: number; train: TimeWindow; test: TimeWindow };
}

export interface MakerQueueRunResult {
  windows: { cutoffAt: number; train: TimeWindow; test: TimeWindow };
  hedgeLatencyMs: number;
  counts: {
    makerBooks: number;
    makerTrades: number;
    referenceBooks: number;
    calibrationOrders: Record<'train' | 'test', number>;
    twoLegOrders: Record<'train' | 'test', number>;
    twoLegSignalRejected: number;
    twoLegMissingReference: number;
    twoLegMissingMarketDefinition: number;
  };
  calibration: Record<QueueModel, ModelRunResult>;
  twoLeg: Record<QueueModel, ModelRunResult>;
}

interface GeneratedOrder {
  plan: QueueOrderPlan;
  signalBps: Decimal | null;
}

function groupBooks(books: readonly MakerQueueBook[]): Map<string, MakerQueueBook[]> {
  const result = new Map<string, MakerQueueBook[]>();
  for (const book of books) {
    const items = result.get(book.symbol) ?? [];
    items.push(book);
    result.set(book.symbol, items);
  }
  for (const items of result.values()) {
    items.sort((left, right) => left.availableAt - right.availableAt || left.id - right.id);
  }
  return result;
}

function groupTrades(trades: readonly MakerQueueTrade[]): Map<string, MakerQueueTrade[]> {
  const result = new Map<string, MakerQueueTrade[]>();
  for (const trade of trades) {
    const items = result.get(trade.symbol) ?? [];
    items.push(trade);
    result.set(trade.symbol, items);
  }
  for (const items of result.values()) {
    items.sort((left, right) => left.availableAt - right.availableAt || left.id - right.id);
  }
  return result;
}

function signalForMakerOrder(input: {
  side: MakerSide;
  makerPrice: Decimal;
  referenceBook: MakerQueueBook;
  makerFees: VenueFees;
  referenceFees: VenueFees;
}): Decimal | null {
  const reference =
    input.side === 'buy' ? input.referenceBook.bids[0] : input.referenceBook.asks[0];
  if (reference === undefined) return null;
  const grossBps =
    input.side === 'buy'
      ? reference.price.minus(input.makerPrice).div(input.makerPrice).mul(TEN_THOUSAND)
      : input.makerPrice.minus(reference.price).div(input.makerPrice).mul(TEN_THOUSAND);
  return grossBps.minus(input.makerFees.makerBps).minus(input.referenceFees.takerBps);
}

function generateOrders(input: {
  scope: 'calibration' | 'two_leg';
  split: 'train' | 'test';
  window: TimeWindow;
  makerVenueId: string;
  referenceVenueId: string;
  books: readonly MakerQueueBook[];
  referenceBooks: readonly MakerQueueBook[];
  makerFees: ReadonlyMap<string, VenueFees>;
  referenceFees: ReadonlyMap<string, VenueFees>;
  constraints: ReadonlyMap<string, MarketConstraints>;
  referenceConstraints: ReadonlyMap<string, MarketConstraints>;
  notionalUsd: Decimal;
  intervalMs: number;
  ttlMs: number;
  minSignalBps: Decimal;
  maxReferenceAgeMs: number;
  maxCrossVenueGapMs: number;
}): {
  orders: GeneratedOrder[];
  signalRejected: number;
  missingReference: number;
  missingMarketDefinition: number;
} {
  const orders: GeneratedOrder[] = [];
  let signalRejected = 0;
  let missingReference = 0;
  let missingMarketDefinition = 0;
  const booksBySymbol = groupBooks(input.books);
  const referenceBySymbol = groupBooks(input.referenceBooks);
  for (const [symbol, symbolBooks] of [...booksBySymbol.entries()].sort(([left], [right]) =>
    left.localeCompare(right),
  )) {
    const constraints = input.constraints.get(makerMarketKey(input.makerVenueId, symbol));
    const makerFees = input.makerFees.get(makerMarketKey(input.makerVenueId, symbol));
    const referenceConstraints = input.referenceConstraints.get(
      makerMarketKey(input.referenceVenueId, symbol),
    );
    const referenceFees = input.referenceFees.get(makerMarketKey(input.referenceVenueId, symbol));
    if (
      constraints === undefined ||
      makerFees === undefined ||
      (input.scope === 'two_leg' &&
        (referenceConstraints === undefined || referenceFees === undefined))
    ) {
      missingMarketDefinition += 1;
      continue;
    }
    let nextSampleAt = input.window.start;
    for (const book of symbolBooks) {
      if (book.availableAt < nextSampleAt) continue;
      if (book.availableAt + input.ttlMs > input.window.end) break;
      let placedAny = false;
      for (const side of ['buy', 'sell'] as const) {
        const sizing = sizeMakerOrder({ side, book, notionalUsd: input.notionalUsd, constraints });
        if (sizing === null) continue;
        let signalBps: Decimal | null = null;
        if (input.scope === 'two_leg') {
          const referenceBooks = referenceBySymbol.get(symbol) ?? [];
          const referenceBook = latestBookAtOrBefore(
            referenceBooks,
            book.availableAt,
            input.maxReferenceAgeMs,
          );
          if (
            referenceBook === null ||
            Math.abs(book.availableAt - referenceBook.availableAt) > input.maxCrossVenueGapMs
          ) {
            missingReference += 1;
            continue;
          }
          signalBps = signalForMakerOrder({
            side,
            makerPrice: sizing.price,
            referenceBook,
            makerFees,
            referenceFees: referenceFees!,
          });
          if (signalBps === null || signalBps.lt(input.minSignalBps)) {
            signalRejected += 1;
            continue;
          }
        }
        const top = side === 'buy' ? book.bids[0] : book.asks[0];
        if (top === undefined) continue;
        orders.push({
          plan: {
            orderId: orderIdFor({
              scope: input.scope,
              split: input.split,
              venueId: book.venueId,
              symbol,
              side,
              placedAt: book.availableAt,
            }),
            venueId: book.venueId,
            symbol,
            side,
            price: sizing.price,
            quantity: sizing.quantity,
            placedAt: book.availableAt,
            expiresAt: book.availableAt + input.ttlMs,
            queueAheadAtPlacement: new Decimal(top.amount),
            visibleAtPlacement: new Decimal(top.amount),
          },
          signalBps,
        });
        placedAny = true;
      }
      if (placedAny) nextSampleAt = book.availableAt + input.intervalMs;
    }
  }
  return { orders, signalRejected, missingReference, missingMarketDefinition };
}
function combineOverallStatus(
  train: AssessmentDecision,
  test: AssessmentDecision,
): AssessmentDecision {
  const statuses = [train.status, test.status];
  const status: AssessmentStatus = statuses.includes('UNKNOWN')
    ? 'UNKNOWN'
    : statuses.includes('INSUFFICIENT_DATA')
      ? 'INSUFFICIENT_DATA'
      : statuses.every((value) => value === 'CANDIDATE_POSITIVE')
        ? 'CANDIDATE_POSITIVE'
        : 'NO_EDGE';
  return {
    status,
    reasons: [...new Set([...train.reasons, ...test.reasons])],
    strictReady: false,
  };
}

function runScopeModel(input: {
  scope: 'calibration' | 'two_leg';
  split: 'train' | 'test';
  model: QueueModel;
  window: TimeWindow;
  orders: readonly GeneratedOrder[];
  makerVenueId: string;
  makerBooks: readonly MakerQueueBook[];
  makerTrades: readonly MakerQueueTrade[];
  referenceBooks: readonly MakerQueueBook[];
  evaluationMakerBooks: readonly MakerQueueBook[];
  evaluationReferenceBooks: readonly MakerQueueBook[];
  referenceVenueId: string;
  makerConstraints: ReadonlyMap<string, MarketConstraints>;
  referenceConstraints: ReadonlyMap<string, MarketConstraints>;
  makerFees: ReadonlyMap<string, VenueFees>;
  referenceFees: ReadonlyMap<string, VenueFees>;
  maxReferenceAgeMs: number;
  maxEventGapMs: number;
  extraSlippageBps: Decimal;
  queueParameters: QueueSimulationParameters;
  seed: number;
  wsProvenanceComplete: boolean;
  hedgeLatencyMs: number;
  initialCapitalUsd: Decimal;
}): ModelSplitResult {
  const booksBySymbol = groupBooks(input.makerBooks);
  const tradesBySymbol = groupTrades(input.makerTrades);
  const evaluationBooksByMarket = new Map<string, MakerQueueBook[]>();
  for (const book of input.evaluationMakerBooks) {
    const key = `${book.venueId}|${book.symbol}`;
    const books = evaluationBooksByMarket.get(key) ?? [];
    books.push(book);
    evaluationBooksByMarket.set(key, books);
  }
  const eventCache = new Map<string, QueueMarketEvent[]>();
  const random = mulberry32(input.seed);
  const ledger: MakerOrderLedger[] = [];
  for (const generated of input.orders) {
    const symbol = generated.plan.symbol;
    const makerFees = input.makerFees.get(makerMarketKey(input.makerVenueId, symbol));
    if (makerFees === undefined) continue;
    let events = eventCache.get(symbol);
    if (events === undefined) {
      events = buildQueueEventStream(
        booksBySymbol.get(symbol) ?? [],
        tradesBySymbol.get(symbol) ?? [],
      );
      eventCache.set(symbol, events);
    }
    const simulation = simulateQueueOrder(generated.plan, events, input.model, {
      parameters: input.queueParameters,
      random,
      maxEventGapMs: input.maxEventGapMs,
    });
    const referenceFees =
      input.scope === 'two_leg'
        ? (input.referenceFees.get(makerMarketKey(input.referenceVenueId, symbol)) ?? null)
        : null;
    const referenceConstraints =
      input.scope === 'two_leg'
        ? (input.referenceConstraints.get(makerMarketKey(input.referenceVenueId, symbol)) ?? null)
        : null;
    ledger.push(
      evaluateQueueOrder({
        plan: generated.plan,
        scope: input.scope,
        split: input.split,
        model: input.model,
        simulation,
        makerBooks: input.evaluationMakerBooks.filter((book) => book.symbol === symbol),
        referenceBooks: input.evaluationReferenceBooks.filter((book) => book.symbol === symbol),
        referenceVenueId: input.scope === 'two_leg' ? input.referenceVenueId : null,
        referenceConstraints,
        makerFees,
        hedgeFees: referenceFees,
        referenceMaxAgeMs: input.maxReferenceAgeMs,
        extraSlippageBps: input.extraSlippageBps,
        latencyMs: input.hedgeLatencyMs,
        windowEndAt: input.window.end,
      }),
    );
  }
  const baseSummary = summarizeLedger(ledger);
  const inventoryBenchmark = buildInventoryMarkToMarket({
    ledger,
    endAt: input.window.end,
    booksByMarket: evaluationBooksByMarket,
    maxBookAgeMs: input.maxReferenceAgeMs,
    initialCapitalUsd: input.initialCapitalUsd,
  });
  const buyHoldPnlUsd = inventoryBenchmark.buyHoldPnlUsd;
  const summary: LedgerSummary = {
    ...baseSummary,
    buyHoldPnlUsd,
    netVsBuyHoldUsd:
      baseSummary.netPnlUsd === null || buyHoldPnlUsd === null
        ? null
        : baseSummary.netPnlUsd.minus(buyHoldPnlUsd),
  };
  return {
    summary,
    decision: assessLedger({
      scope: input.scope,
      summary,
      durationMs: input.window.end - input.window.start,
      wsProvenanceComplete: input.wsProvenanceComplete,
    }),
    ledger,
    curve: buildLedgerCurve(ledger),
    inventoryBenchmark,
  };
}

export function runMakerQueueBacktest(options: MakerQueueRunOptions): MakerQueueRunResult {
  const makerVenueId = options.makerVenueId.trim().toLowerCase();
  const referenceVenueId = options.referenceVenueId.trim().toLowerCase();
  const hedgeLatencyMs = normalizeLatencyMs(options.hedgeLatencyMs ?? DEFAULT_HEDGE_LATENCY_MS);
  const makerBooks = options.data.books.filter((book) => book.venueId === makerVenueId);
  const makerTrades = options.data.trades.filter((trade) => trade.venueId === makerVenueId);
  const referenceBooks = options.data.books.filter((book) => book.venueId === referenceVenueId);
  if (makerBooks.length === 0)
    throw new Error(`no WebSocket books for maker venue ${makerVenueId}`);
  const windows = options.windows ?? splitTimeWindows(makerBooks, options.trainFraction);
  const splits = ['train', 'test'] as const;
  const evaluationLookaheadMs = 60_000 + options.maxReferenceAgeMs;
  const bySplit = new Map<
    'train' | 'test',
    {
      books: MakerQueueBook[];
      trades: MakerQueueTrade[];
      reference: MakerQueueBook[];
      evaluationMakerBooks: MakerQueueBook[];
      evaluationReferenceBooks: MakerQueueBook[];
    }
  >();
  for (const split of splits) {
    const window = windows[split];
    bySplit.set(split, {
      books: makerBooks.filter(
        (book) => book.availableAt >= window.start && book.availableAt <= window.end,
      ),
      trades: makerTrades.filter(
        (trade) => trade.availableAt >= window.start && trade.availableAt <= window.end,
      ),
      reference: referenceBooks.filter(
        (book) => book.availableAt >= window.start && book.availableAt <= window.end,
      ),
      evaluationMakerBooks: evaluationBookContext(
        makerBooks,
        window,
        options.maxReferenceAgeMs,
        evaluationLookaheadMs,
      ),
      evaluationReferenceBooks: evaluationBookContext(
        referenceBooks,
        window,
        options.maxReferenceAgeMs,
        evaluationLookaheadMs,
      ),
    });
  }

  let twoLegSignalRejected = 0;
  let twoLegMissingReference = 0;
  let twoLegMissingMarketDefinition = 0;
  const calibrationOrders = { train: [] as GeneratedOrder[], test: [] as GeneratedOrder[] };
  const twoLegOrders = { train: [] as GeneratedOrder[], test: [] as GeneratedOrder[] };
  for (const split of splits) {
    const splitData = bySplit.get(split)!;
    const calibration = generateOrders({
      scope: 'calibration',
      split,
      window: windows[split],
      makerVenueId,
      referenceVenueId,
      books: splitData.books,
      referenceBooks: splitData.reference,
      makerFees: options.makerFees,
      referenceFees: options.referenceFees,
      constraints: options.makerConstraints,
      referenceConstraints: options.referenceConstraints,
      notionalUsd: options.notionalUsd,
      intervalMs: options.orderIntervalMs,
      ttlMs: options.orderTtlMs,
      minSignalBps: options.minSignalBps,
      maxReferenceAgeMs: options.maxReferenceAgeMs,
      maxCrossVenueGapMs: options.maxCrossVenueGapMs,
    });
    calibrationOrders[split] = calibration.orders;
    const twoLeg = generateOrders({
      scope: 'two_leg',
      split,
      window: windows[split],
      makerVenueId,
      referenceVenueId,
      books: splitData.books,
      referenceBooks: splitData.reference,
      makerFees: options.makerFees,
      referenceFees: options.referenceFees,
      constraints: options.makerConstraints,
      referenceConstraints: options.referenceConstraints,
      notionalUsd: options.notionalUsd,
      intervalMs: options.orderIntervalMs,
      ttlMs: options.orderTtlMs,
      minSignalBps: options.minSignalBps,
      maxReferenceAgeMs: options.maxReferenceAgeMs,
      maxCrossVenueGapMs: options.maxCrossVenueGapMs,
    });
    twoLegOrders[split] = twoLeg.orders;
    twoLegSignalRejected += twoLeg.signalRejected;
    twoLegMissingReference += twoLeg.missingReference;
    twoLegMissingMarketDefinition += twoLeg.missingMarketDefinition;
  }

  const tradeWsMarkets = new Set(options.data.stats.tradeWsMarkets);
  const makeResults = (
    scope: 'calibration' | 'two_leg',
    orders: Record<'train' | 'test', GeneratedOrder[]>,
  ): Record<QueueModel, ModelRunResult> => {
    return Object.fromEntries(
      QUEUE_MODELS.map((model) => {
        const splitResults = Object.fromEntries(
          splits.map((split) => {
            const splitData = bySplit.get(split)!;
            const splitOrders = orders[split];
            const wsProvenanceComplete = splitOrders.every((order) =>
              tradeWsMarkets.has(makerMarketKey(makerVenueId, order.plan.symbol)),
            );
            return [
              split,
              runScopeModel({
                scope,
                split,
                model,
                window: windows[split],
                orders: splitOrders,
                makerVenueId,
                makerBooks: splitData.books,
                makerTrades: splitData.trades,
                referenceBooks: splitData.reference,
                evaluationMakerBooks: splitData.evaluationMakerBooks,
                evaluationReferenceBooks: splitData.evaluationReferenceBooks,
                referenceVenueId,
                makerConstraints: options.makerConstraints,
                referenceConstraints: options.referenceConstraints,
                makerFees: options.makerFees,
                referenceFees: options.referenceFees,
                maxReferenceAgeMs: options.maxReferenceAgeMs,
                maxEventGapMs: options.maxEventGapMs,
                extraSlippageBps: options.extraSlippageBps,
                queueParameters: options.queueParameters,
                seed:
                  options.seed +
                  (scope === 'two_leg' ? 10_000 : 0) +
                  QUEUE_MODELS.indexOf(model) * 100,
                wsProvenanceComplete,
                hedgeLatencyMs,
                initialCapitalUsd: options.initialCapitalUsd ?? options.notionalUsd,
              }),
            ];
          }),
        ) as Record<'train' | 'test', ModelSplitResult>;
        const overall = combineOverallStatus(
          splitResults.train.decision,
          splitResults.test.decision,
        );
        return [
          model,
          {
            train: splitResults.train,
            test: splitResults.test,
            overallStatus: overall.status,
            overallReasons: overall.reasons,
          },
        ];
      }),
    ) as Record<QueueModel, ModelRunResult>;
  };

  return {
    windows,
    hedgeLatencyMs,
    counts: {
      makerBooks: makerBooks.length,
      makerTrades: makerTrades.length,
      referenceBooks: referenceBooks.length,
      calibrationOrders: {
        train: calibrationOrders.train.length,
        test: calibrationOrders.test.length,
      },
      twoLegOrders: {
        train: twoLegOrders.train.length,
        test: twoLegOrders.test.length,
      },
      twoLegSignalRejected,
      twoLegMissingReference,
      twoLegMissingMarketDefinition,
    },
    calibration: makeResults('calibration', calibrationOrders),
    twoLeg: makeResults('two_leg', twoLegOrders),
  };
}
