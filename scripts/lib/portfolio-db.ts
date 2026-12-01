import { existsSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { DatabaseSync as SqliteDatabaseSync } from 'node:sqlite';
import { parseBookLevels, type TickBook } from './tick-backtest.js';

export const PORTFOLIO_VENUES = ['gateio', 'bitget'] as const;
export type PortfolioDbVenueId = (typeof PORTFOLIO_VENUES)[number];

export interface PortfolioTickLoadOptions {
  symbols: readonly string[] | 'all';
}

export interface PortfolioTickLoadResult {
  books: TickBook[];
  symbols: string[];
  missingSymbols: string[];
  rowsRead: number;
  errorRows: number;
  invalidRows: number;
  venueBookCounts: Record<PortfolioDbVenueId, number>;
  firstAt: number | null;
  lastAt: number | null;
}

interface RawTickRow {
  id: number;
  venue_id: string;
  unified_symbol: string;
  fetched_at: number;
  bids_json: string | null;
  asks_json: string | null;
  error: string | null;
}

function normalizeSymbols(symbols: readonly string[] | 'all'): readonly string[] | 'all' {
  if (symbols === 'all') return 'all';
  const normalized = [...new Set(symbols.map((symbol) => symbol.trim().toUpperCase()))].filter(
    Boolean,
  );
  if (normalized.length === 0) throw new Error('at least one symbol must be selected');
  return normalized;
}

function hasTickBooksTable(database: DatabaseSync): boolean {
  const table = database
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'tick_books'")
    .get() as { name?: string } | undefined;
  return table?.name === 'tick_books';
}

export function readPortfolioTickBooks(
  database: DatabaseSync,
  options: PortfolioTickLoadOptions,
): PortfolioTickLoadResult {
  if (!hasTickBooksTable(database)) throw new Error('tick_books table not found in database');
  const requested = normalizeSymbols(options.symbols);
  const where = ["venue_id IN ('gateio', 'bitget')"];
  const parameters: string[] = [];
  if (requested !== 'all') {
    where.push(`UPPER(unified_symbol) IN (${requested.map(() => '?').join(', ')})`);
    parameters.push(...requested);
  }
  const rows = database
    .prepare(
      `SELECT id, venue_id, unified_symbol, fetched_at, bids_json, asks_json, error
       FROM tick_books
       WHERE ${where.join(' AND ')}
       ORDER BY unified_symbol ASC, fetched_at ASC, id ASC`,
    )
    .all(...parameters) as unknown as RawTickRow[];

  const books: TickBook[] = [];
  const foundSymbols = new Set<string>();
  const venueBookCounts: Record<PortfolioDbVenueId, number> = { gateio: 0, bitget: 0 };
  let errorRows = 0;
  let invalidRows = 0;
  let firstAt: number | null = null;
  let lastAt: number | null = null;

  for (const row of rows) {
    const symbol = String(row.unified_symbol).trim().toUpperCase();
    if (symbol) foundSymbols.add(symbol);
    if (row.error !== null) {
      errorRows += 1;
      continue;
    }
    const fetchedAt = Number(row.fetched_at);
    if (!Number.isFinite(fetchedAt) || fetchedAt <= 0) {
      throw new Error(`tick_books row ${row.id} has an invalid fetched_at`);
    }
    if (row.bids_json === null || row.asks_json === null) {
      invalidRows += 1;
      continue;
    }
    let bids;
    let asks;
    try {
      bids = parseBookLevels(String(row.bids_json), 'bids');
      asks = parseBookLevels(String(row.asks_json), 'asks');
    } catch {
      invalidRows += 1;
      continue;
    }
    const venueId = String(row.venue_id);
    if (venueId !== 'gateio' && venueId !== 'bitget') continue;
    books.push({
      id: Number(row.id),
      venueId,
      unifiedSymbol: symbol,
      fetchedAt,
      bids,
      asks,
    });
    venueBookCounts[venueId] += 1;
    if (firstAt === null || fetchedAt < firstAt) firstAt = fetchedAt;
    if (lastAt === null || fetchedAt > lastAt) lastAt = fetchedAt;
  }

  const missingSymbols =
    requested === 'all' ? [] : requested.filter((symbol) => !foundSymbols.has(symbol));
  return {
    books,
    symbols: [...foundSymbols].sort(),
    missingSymbols,
    rowsRead: rows.length,
    errorRows,
    invalidRows,
    venueBookCounts,
    firstAt,
    lastAt,
  };
}

export function loadPortfolioTickBooks(
  dbPath: string,
  options: PortfolioTickLoadOptions,
): PortfolioTickLoadResult {
  if (!existsSync(dbPath)) throw new Error(`database not found: ${dbPath}`);
  const database = new SqliteDatabaseSync(dbPath, { readOnly: true });
  try {
    return readPortfolioTickBooks(database, options);
  } finally {
    database.close();
  }
}
