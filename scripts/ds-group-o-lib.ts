import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Decimal, floorToStep } from '@arb/core';
import {
  buildInventoryMarkToMarket,
  constrainLedgerToPreseedInventory,
  latestBookAtOrBefore,
  makerMarketKey,
  summarizeLedger,
  type MakerOrderLedger,
  type MakerQueueBook,
  type MakerQueueData,
  type MakerQueueLoadStats,
  type MakerQueueTrade,
  type MarketConstraints,
  type PreseedInventoryByMarket,
  type PreseedInventoryEntry,
  type TimeWindow,
  type VenueFees,
} from './lib/maker-queue.js';
import type { BookLevel } from './lib/tick-backtest.js';

const ZERO = new Decimal(0);
const TEN_THOUSAND = new Decimal(10_000);

export interface TwoWaySourceSpec {
  id: string;
  path: string;
  cutoffAt: number;
  bases: readonly string[] | 'all';
  allowedVenues: readonly string[];
}

export interface VenueCoverage {
  venueId: string;
  bookRows: number;
  tradeRows: number;
  buyTrades: number;
  sellTrades: number;
  watched: boolean;
}

export interface CandidateEligibility {
  sourceId: string;
  base: string;
  quote: string;
  candidateVenues: string[];
  venueCoverage: VenueCoverage[];
  selectedMakerVenue: string | null;
  selectedHedgeVenue: string | null;
  eligible: boolean;
  reason: string | null;
}

export interface EligibleMarket {
  id: string;
  sourceId: string;
  sourcePath: string;
  cutoffAt: number;
  base: string;
  symbol: string;
  makerVenueId: string;
  hedgeVenueId: string;
  makerFees: VenueFees;
  hedgeFees: VenueFees;
  makerConstraints: MarketConstraints;
  hedgeConstraints: MarketConstraints;
  coverage: VenueCoverage[];
}

export interface SourceHealth {
  sourceId: string;
  path: string;
  cutoffAt: number;
  cutoffAtIso: string;
  sessionId: string;
  sessionStartedAt: number | null;
  sessionEndedAt: number | null;
  sourceStillWriting: boolean;
  captureState: 'COMPLETED' | 'INTERRUPTED_ENDED_AT_NULL';
  researchOnly: boolean;
  books: number;
  trades: number;
  tradeStreamEvents: number;
  watchedMarkets: number;
  bookCountsByVenue: Record<string, number>;
  tradeCountsByVenue: Record<string, { total: number; buy: number; sell: number }>;
  maxBookGapMsByVenue: Record<string, number | null>;
  maxTradeGapMsByVenue: Record<string, number | null>;
  invalidBookRows: number;
  missingAggressorRows: number;
  missingTradeTimestampRows: number;
  integrityCheck: string;
  warnings: string[];
}

export interface LoadedMarketData {
  data: MakerQueueData;
  health: SourceHealth;
}

export interface PreseedAllocation {
  marketKey: string;
  venueId: string;
  symbol: string;
  bookAt: number | null;
  navUsd: Decimal;
  baseBudgetUsd: Decimal;
  quoteSpentUsd: Decimal;
  feeUsd: Decimal;
  cashUsd: Decimal;
  baseQuantity: Decimal;
  costBasisUsd: Decimal;
  status: 'OK' | 'UNKNOWN';
  reason: string | null;
}

export interface SplitPreseed {
  initialInventory: PreseedInventoryByMarket;
  allocations: PreseedAllocation[];
  initialNavUsd: Decimal;
  missing: string[];
}

export interface FinalizedSplit {
  summary: ReturnType<typeof summarizeLedger>;
  inventoryBenchmark: ReturnType<typeof buildInventoryMarkToMarket>;
  inventoryAudit: ReturnType<typeof constrainLedgerToPreseedInventory>['audit'];
  ledger: MakerOrderLedger[];
}

export interface PercentileSummary {
  count: number;
  min: number | null;
  p50: number | null;
  p90: number | null;
  p99: number | null;
  max: number | null;
  sum: number;
}

export interface QueueDiagnostics {
  orders: number;
  filledOrders: number;
  partialFills: number;
  unknownOrders: number;
  queueAheadBase: PercentileSummary;
  queueAheadUsd: PercentileSummary;
  fills: number;
  fillQuantity: string;
  aggressorSideCounts: Record<'buy' | 'sell', number>;
  tradePriceImprovementBps: PercentileSummary;
}

function safeJsonParse(value: string): unknown {
  return JSON.parse(value) as unknown;
}

function parseDepth(
  raw: string,
  side: 'bids' | 'asks',
  rowId: number,
  maxDepth: number,
): BookLevel[] {
  const parsed = safeJsonParse(raw);
  if (!Array.isArray(parsed)) throw new Error(`book row ${rowId}: ${side} is not an array`);
  const levels: BookLevel[] = [];
  for (const entry of parsed) {
    if (!Array.isArray(entry) || entry.length < 2) {
      throw new Error(`book row ${rowId}: invalid ${side} level`);
    }
    const price = new Decimal(String(entry[0]));
    const amount = new Decimal(String(entry[1]));
    if (!price.isFinite() || price.lte(0) || !amount.isFinite() || amount.lte(0)) {
      throw new Error(`book row ${rowId}: non-positive ${side} level`);
    }
    levels.push({ price, amount });
  }
  levels.sort((left, right) =>
    side === 'bids' ? right.price.comparedTo(left.price) : left.price.comparedTo(right.price),
  );
  return levels.slice(0, maxDepth);
}

function percentileSummary(values: readonly number[]): PercentileSummary {
  if (values.length === 0) {
    return { count: 0, min: null, p50: null, p90: null, p99: null, max: null, sum: 0 };
  }
  const sorted = [...values].sort((left, right) => left - right);
  const at = (fraction: number): number => {
    const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * fraction) - 1));
    return sorted[index]!;
  };
  return {
    count: values.length,
    min: sorted[0]!,
    p50: at(0.5),
    p90: at(0.9),
    p99: at(0.99),
    max: sorted[sorted.length - 1]!,
    sum: values.reduce((sum, value) => sum + value, 0),
  };
}

function decimalPercentile(values: readonly Decimal[]): PercentileSummary {
  return percentileSummary(values.map((value) => value.toNumber()));
}

function maxGap(values: readonly number[]): number | null {
  if (values.length < 2) return null;
  const sorted = [...values].sort((left, right) => left - right);
  let result = 0;
  for (let index = 1; index < sorted.length; index += 1) {
    result = Math.max(result, sorted[index]! - sorted[index - 1]!);
  }
  return result;
}

function readSession(database: DatabaseSync): {
  sessionId: string;
  startedAt: number | null;
  endedAt: number | null;
  researchOnly: boolean;
} {
  const row = database
    .prepare(
      'SELECT session_id, started_at, ended_at, research_only FROM two_way_sessions ORDER BY started_at DESC LIMIT 1',
    )
    .get() as
    | {
        session_id: string;
        started_at: number | null;
        ended_at: number | null;
        research_only: number;
      }
    | undefined;
  if (row === undefined) {
    return { sessionId: 'UNKNOWN', startedAt: null, endedAt: null, researchOnly: true };
  }
  return {
    sessionId: row.session_id,
    startedAt: row.started_at === null ? null : Number(row.started_at),
    endedAt: row.ended_at === null ? null : Number(row.ended_at),
    researchOnly: Number(row.research_only) === 1,
  };
}

function readWatchMarkets(
  database: DatabaseSync,
  venues: readonly string[],
  symbol: string,
): Set<string> {
  if (venues.length === 0) return new Set();
  const placeholders = venues.map(() => '?').join(', ');
  const rows = database
    .prepare(
      `SELECT DISTINCT venue_id, exchange_symbol
       FROM public_trade_stream_events
       WHERE event = 'watch_started' AND exchange_symbol = ? AND venue_id IN (${placeholders})`,
    )
    .all(symbol, ...venues) as Array<{ venue_id: string; exchange_symbol: string }>;
  return new Set(
    rows.map((row) => makerMarketKey(String(row.venue_id), String(row.exchange_symbol))),
  );
}

export function loadTwoWayMarketData(input: {
  source: TwoWaySourceSpec;
  symbol: string;
  venues: readonly string[];
  maxBookDepth?: number;
}): LoadedMarketData {
  if (!existsSync(input.source.path))
    throw new Error(`source database not found: ${input.source.path}`);
  const maxBookDepth = input.maxBookDepth ?? 10;
  const venues = [...new Set(input.venues.map((venue) => venue.trim().toLowerCase()))].sort();
  if (venues.length !== 2) throw new Error('exactly two venues are required');
  const symbol = input.symbol.trim().toUpperCase();
  const database = new DatabaseSync(input.source.path, { readOnly: true, timeout: 10_000 });
  try {
    database.exec('PRAGMA query_only = ON');
    database.exec('PRAGMA busy_timeout = 10000');
    database.exec('BEGIN');
    const integrity = database.prepare('PRAGMA quick_check').get() as
      { quick_check?: string } | undefined;
    const session = readSession(database);
    const placeholders = venues.map(() => '?').join(', ');
    const rawBooks = database
      .prepare(
        `SELECT id, venue_id, exchange_symbol, received_at, exchange_timestamp, source, bids_json, asks_json
         FROM two_way_books
         WHERE venue_id IN (${placeholders}) AND exchange_symbol = ? AND received_at <= ?
         ORDER BY received_at ASC, id ASC`,
      )
      .all(...venues, symbol, input.source.cutoffAt) as Array<{
      id: number;
      venue_id: string;
      exchange_symbol: string;
      received_at: number;
      exchange_timestamp: number | null;
      source: string;
      bids_json: string;
      asks_json: string;
    }>;
    const rawTrades = database
      .prepare(
        `SELECT id, venue_id, exchange_symbol, unified_symbol, exchange_timestamp, local_received_at,
                price, amount, aggressor_side, latency_ms
         FROM public_trades
         WHERE venue_id IN (${placeholders}) AND exchange_symbol = ? AND local_received_at <= ?
         ORDER BY local_received_at ASC, id ASC`,
      )
      .all(...venues, symbol, input.source.cutoffAt) as Array<{
      id: number;
      venue_id: string;
      exchange_symbol: string;
      unified_symbol: string;
      exchange_timestamp: number | null;
      local_received_at: number;
      price: string;
      amount: string;
      aggressor_side: string | null;
      latency_ms: number | null;
    }>;
    const totalBooks = (
      database
        .prepare('SELECT COUNT(*) AS n FROM two_way_books WHERE received_at <= ?')
        .get(input.source.cutoffAt) as {
        n: number;
      }
    ).n;
    const totalTrades = (
      database
        .prepare('SELECT COUNT(*) AS n FROM public_trades WHERE local_received_at <= ?')
        .get(input.source.cutoffAt) as {
        n: number;
      }
    ).n;
    const totalTradeEvents = (
      database
        .prepare('SELECT COUNT(*) AS n FROM public_trade_stream_events WHERE observed_at <= ?')
        .get(input.source.cutoffAt) as {
        n: number;
      }
    ).n;
    const watched = readWatchMarkets(database, venues, symbol);
    database.exec('COMMIT');

    const books: MakerQueueBook[] = [];
    const wsMarkets = new Set<string>();
    const bookTimestamps = new Map<string, number[]>();
    let invalidBookRows = 0;
    let websocketRows = 0;
    let restRows = 0;
    let missingSourceRows = 0;
    for (const row of rawBooks) {
      const venueId = String(row.venue_id).trim().toLowerCase();
      const key = makerMarketKey(venueId, symbol);
      const source = String(row.source ?? '')
        .trim()
        .toLowerCase();
      if (source === '') missingSourceRows += 1;
      if (source !== 'websocket') {
        restRows += 1;
        continue;
      }
      websocketRows += 1;
      try {
        const bids = parseDepth(row.bids_json, 'bids', Number(row.id), maxBookDepth);
        const asks = parseDepth(row.asks_json, 'asks', Number(row.id), maxBookDepth);
        if (bids.length === 0 || asks.length === 0) throw new Error('empty book');
        const availableAt = Number(row.received_at);
        books.push({
          id: Number(row.id),
          venueId,
          exchangeSymbol: String(row.exchange_symbol),
          symbol,
          availableAt,
          exchangeTimestamp:
            row.exchange_timestamp === null ? null : Math.trunc(Number(row.exchange_timestamp)),
          source,
          bids,
          asks,
        });
        wsMarkets.add(key);
        const stamps = bookTimestamps.get(key) ?? [];
        stamps.push(availableAt);
        bookTimestamps.set(key, stamps);
      } catch {
        invalidBookRows += 1;
      }
    }

    const trades: MakerQueueTrade[] = [];
    const tradeTimestamps = new Map<string, number[]>();
    let missingAggressorRows = 0;
    let missingTradeTimestampRows = 0;
    for (const row of rawTrades) {
      const venueId = String(row.venue_id).trim().toLowerCase();
      const key = makerMarketKey(venueId, symbol);
      const aggressorSide = String(row.aggressor_side ?? '')
        .trim()
        .toLowerCase();
      if (aggressorSide !== 'buy' && aggressorSide !== 'sell') {
        missingAggressorRows += 1;
        continue;
      }
      if (row.exchange_timestamp === null) missingTradeTimestampRows += 1;
      const price = new Decimal(String(row.price));
      const quantity = new Decimal(String(row.amount));
      if (!price.isFinite() || price.lte(0) || !quantity.isFinite() || quantity.lte(0)) continue;
      const availableAt = Number(row.local_received_at);
      trades.push({
        id: Number(row.id),
        venueId,
        exchangeSymbol: String(row.exchange_symbol),
        symbol,
        availableAt,
        exchangeTimestamp:
          row.exchange_timestamp === null ? null : Math.trunc(Number(row.exchange_timestamp)),
        price,
        quantity,
        aggressorSide,
      });
      const stamps = tradeTimestamps.get(key) ?? [];
      stamps.push(availableAt);
      tradeTimestamps.set(key, stamps);
    }

    const bookCountsByVenue: Record<string, number> = {};
    const tradeCountsByVenue: Record<string, { total: number; buy: number; sell: number }> = {};
    for (const venue of venues) {
      bookCountsByVenue[venue] = books.filter((book) => book.venueId === venue).length;
      tradeCountsByVenue[venue] = { total: 0, buy: 0, sell: 0 };
    }
    for (const trade of trades) {
      const counts = tradeCountsByVenue[trade.venueId]!;
      counts.total += 1;
      counts[trade.aggressorSide] += 1;
    }
    const maxBookGapMsByVenue = Object.fromEntries(
      venues.map((venue) => [
        venue,
        maxGap(bookTimestamps.get(makerMarketKey(venue, symbol)) ?? []),
      ]),
    );
    const maxTradeGapMsByVenue = Object.fromEntries(
      venues.map((venue) => [
        venue,
        maxGap(tradeTimestamps.get(makerMarketKey(venue, symbol)) ?? []),
      ]),
    );
    const warnings: string[] = [];
    if (session.endedAt === null) warnings.push('source_session_still_writing');
    if (missingAggressorRows > 0) warnings.push('public_trades_missing_aggressor');
    if (missingTradeTimestampRows > 0) warnings.push('public_trades_missing_exchange_timestamp');
    if (invalidBookRows > 0) warnings.push('invalid_book_rows');
    if (watched.size !== venues.length) warnings.push('missing_trade_watch_provenance');
    if (venues.some((venue) => (tradeCountsByVenue[venue]?.total ?? 0) === 0)) {
      warnings.push('venue_without_public_trades');
    }

    const stats: MakerQueueLoadStats = {
      ticks: {
        rowsRead: rawBooks.length,
        websocketRows,
        restRows,
        missingSourceRows,
        errorRows: 0,
        invalidRows: invalidBookRows,
        firstAt: books.length === 0 ? null : books[0]!.availableAt,
        lastAt: books.length === 0 ? null : books[books.length - 1]!.availableAt,
      },
      trades: {
        rowsRead: rawTrades.length,
        usableRows: trades.length,
        missingAggressorRows,
        missingTimestampRows: missingTradeTimestampRows,
        missingWsProvenanceRows: 0,
        firstAt: trades.length === 0 ? null : trades[0]!.availableAt,
        lastAt: trades.length === 0 ? null : trades[trades.length - 1]!.availableAt,
      },
      wsMarkets: [...wsMarkets].sort(),
      tradeWsMarkets: [...watched].sort(),
      excludedMarkets: [],
      replay: {
        dataMode: 'CONTINUOUS_WS',
        continuousRecording: true,
        sourceDb: resolve(input.source.path),
        eventCount: books.length + trades.length,
      },
    };
    books.sort((left, right) => left.availableAt - right.availableAt || left.id - right.id);
    trades.sort((left, right) => left.availableAt - right.availableAt || left.id - right.id);
    const health: SourceHealth = {
      sourceId: input.source.id,
      path: resolve(input.source.path),
      cutoffAt: input.source.cutoffAt,
      cutoffAtIso: new Date(input.source.cutoffAt).toISOString(),
      sessionId: session.sessionId,
      sessionStartedAt: session.startedAt,
      sessionEndedAt: session.endedAt,
      sourceStillWriting: session.endedAt === null,
      captureState: session.endedAt === null ? 'INTERRUPTED_ENDED_AT_NULL' : 'COMPLETED',
      researchOnly: session.researchOnly,
      books: books.length,
      trades: trades.length,
      tradeStreamEvents: totalTradeEvents,
      watchedMarkets: watched.size,
      bookCountsByVenue,
      tradeCountsByVenue,
      maxBookGapMsByVenue,
      maxTradeGapMsByVenue,
      invalidBookRows,
      missingAggressorRows,
      missingTradeTimestampRows,
      integrityCheck: String(integrity?.quick_check ?? 'UNKNOWN'),
      warnings,
    };
    return { data: { books, trades, stats }, health };
  } finally {
    try {
      database.close();
    } catch {
      // no-op
    }
  }
}

export function buildSplitPreseed(input: {
  data: MakerQueueData;
  meta: EligibleMarket;
  window: TimeWindow;
  navUsdPerVenue?: string;
  maxBookAgeMs?: number;
}): SplitPreseed {
  const navUsd = new Decimal(input.navUsdPerVenue ?? '10');
  const baseBudgetUsd = navUsd.mul('0.5');
  const maxBookAgeMs = input.maxBookAgeMs ?? 5_000;
  const venues = [
    {
      venueId: input.meta.makerVenueId,
      fees: input.meta.makerFees,
      constraints: input.meta.makerConstraints,
    },
    {
      venueId: input.meta.hedgeVenueId,
      fees: input.meta.hedgeFees,
      constraints: input.meta.hedgeConstraints,
    },
  ];
  const allocations: PreseedAllocation[] = [];
  const initialInventory = new Map<string, PreseedInventoryEntry>();
  const missing: string[] = [];
  let initialNavUsd = ZERO;
  for (const venue of venues) {
    const key = makerMarketKey(venue.venueId, input.meta.symbol);
    const books = input.data.books.filter((book) => book.venueId === venue.venueId);
    const book = latestBookAtOrBefore(books, input.window.start, maxBookAgeMs);
    let quoteSpentUsd = ZERO;
    let baseQuantity = ZERO;
    let feeUsd = ZERO;
    let cashUsd = navUsd;
    let costBasisUsd = ZERO;
    let status: 'OK' | 'UNKNOWN' = 'OK';
    let reason: string | null = null;
    if (book === null) {
      status = 'UNKNOWN';
      reason = 'missing_seed_book';
      missing.push(`${key}:missing_seed_book`);
    } else {
      let remainingQuoteUsd = baseBudgetUsd;
      for (const level of book.asks) {
        if (remainingQuoteUsd.lte(0)) break;
        const rawQuantity = Decimal.min(level.amount, remainingQuoteUsd.div(level.price));
        const steppedQuantity = floorToStep(rawQuantity, venue.constraints.amountStep);
        const levelQuantity = Decimal.min(rawQuantity, steppedQuantity);
        if (levelQuantity.lte(0)) continue;
        const levelQuote = levelQuantity.mul(level.price);
        baseQuantity = baseQuantity.plus(levelQuantity);
        quoteSpentUsd = quoteSpentUsd.plus(levelQuote);
        remainingQuoteUsd = remainingQuoteUsd.minus(levelQuote);
      }
      if (baseQuantity.lte(0)) {
        status = 'UNKNOWN';
        reason = 'missing_seed_depth';
        missing.push(`${key}:missing_seed_depth`);
      } else if (quoteSpentUsd.lt(baseBudgetUsd.mul('0.99'))) {
        status = 'UNKNOWN';
        reason = 'insufficient_seed_depth';
        missing.push(`${key}:insufficient_seed_depth`);
      }
      feeUsd = quoteSpentUsd.mul(venue.fees.takerBps).div(TEN_THOUSAND);
      cashUsd = navUsd.minus(quoteSpentUsd).minus(feeUsd);
      costBasisUsd = quoteSpentUsd.plus(feeUsd);
    }
    if (cashUsd.lt(0) || costBasisUsd.lt(0)) {
      throw new Error(`${key}: preseed produced negative cash or cost basis`);
    }
    initialInventory.set(key, { baseQuantity, costBasisUsd, usdtBalanceUsd: cashUsd });
    initialNavUsd = initialNavUsd.plus(navUsd);
    allocations.push({
      marketKey: key,
      venueId: venue.venueId,
      symbol: input.meta.symbol,
      bookAt: book?.availableAt ?? null,
      navUsd,
      baseBudgetUsd,
      quoteSpentUsd,
      feeUsd,
      cashUsd,
      baseQuantity,
      costBasisUsd,
      status,
      reason,
    });
  }
  return { initialInventory, allocations, initialNavUsd, missing };
}

export function finalizeSplit(input: {
  ledger: readonly MakerOrderLedger[];
  data: MakerQueueData;
  window: TimeWindow;
  preseed: SplitPreseed;
  maxBookAgeMs?: number;
}): FinalizedSplit {
  const constrained = constrainLedgerToPreseedInventory({
    ledger: input.ledger,
    initialInventory: input.preseed.initialInventory,
  });
  const baseSummary = summarizeLedger(constrained.ledger);
  const booksByMarket = new Map<string, MakerQueueBook[]>();
  for (const book of input.data.books) {
    const key = makerMarketKey(book.venueId, book.symbol);
    const items = booksByMarket.get(key) ?? [];
    items.push(book);
    booksByMarket.set(key, items);
  }
  const inventoryBenchmark = buildInventoryMarkToMarket({
    ledger: constrained.ledger,
    endAt: input.window.end,
    booksByMarket,
    maxBookAgeMs: input.maxBookAgeMs ?? 2_000,
    initialCapitalUsd: input.preseed.initialNavUsd,
    initialInventory: input.preseed.initialInventory,
  });
  const summary = {
    ...baseSummary,
    buyHoldPnlUsd: inventoryBenchmark.buyHoldPnlUsd,
    netVsBuyHoldUsd:
      baseSummary.netPnlUsd === null || inventoryBenchmark.buyHoldPnlUsd === null
        ? null
        : baseSummary.netPnlUsd.minus(inventoryBenchmark.buyHoldPnlUsd),
  };
  return {
    summary,
    inventoryBenchmark,
    inventoryAudit: constrained.audit,
    ledger: constrained.ledger,
  };
}

export function queueDiagnostics(
  ledger: readonly MakerOrderLedger[],
  trades: readonly MakerQueueTrade[],
): QueueDiagnostics {
  const tradeById = new Map(trades.map((trade) => [trade.id, trade]));
  const queueBase: Decimal[] = [];
  const queueUsd: Decimal[] = [];
  const improvements: number[] = [];
  const aggressorSideCounts = { buy: 0, sell: 0 };
  let fillCount = 0;
  let fillQuantity = ZERO;
  for (const order of ledger) {
    queueBase.push(order.queueAheadAtPlacement);
    queueUsd.push(order.queueAheadAtPlacement.mul(order.price));
    for (const evaluated of order.fills) {
      fillCount += 1;
      fillQuantity = fillQuantity.plus(evaluated.fill.quantity);
      const trade = tradeById.get(evaluated.fill.tradeId);
      if (trade !== undefined) {
        aggressorSideCounts[trade.aggressorSide] += 1;
        const improvement =
          order.side === 'buy'
            ? order.price.minus(trade.price).div(order.price).mul(TEN_THOUSAND).toNumber()
            : trade.price.minus(order.price).div(order.price).mul(TEN_THOUSAND).toNumber();
        improvements.push(improvement);
      }
    }
  }
  const summary = summarizeLedger(ledger);
  return {
    orders: summary.orders,
    filledOrders: summary.filledOrders,
    partialFills: summary.partialFills,
    unknownOrders: summary.unknownOrders,
    queueAheadBase: decimalPercentile(queueBase),
    queueAheadUsd: decimalPercentile(queueUsd),
    fills: fillCount,
    fillQuantity: fillQuantity.toFixed(),
    aggressorSideCounts,
    tradePriceImprovementBps: percentileSummary(improvements),
  };
}
