import { mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

interface TableInventory {
  table: string;
  rows: number;
  symbolColumn: string | null;
  venues: string[];
  symbols: number;
  quotes: string[];
  nonUsdtSymbols: string[];
  firstObservedAt: number | null;
  lastObservedAt: number | null;
}

interface DatabaseInventory {
  path: string;
  bytes: number;
  tables: TableInventory[];
}

interface MultiSymbolCoverage {
  database: string;
  table: string;
  venue: string;
  symbols: string[];
  quotes: string[];
  overlapStart: number;
  overlapEnd: number;
  sampledBuckets: number;
  synchronizedBuckets: number;
  maxCrossSymbolAgeMs: number;
}

interface InventoryReport {
  generatedAt: string;
  roots: string[];
  databaseCount: number;
  databases: DatabaseInventory[];
  multiSymbolCoverage: MultiSymbolCoverage[];
  nonUsdtSymbolCount: number;
  nonUsdtExamples: Array<{ database: string; table: string; symbol: string }>;
  conclusion: {
    hasNonUsdtQuoteData: boolean;
    hasSameVenueMultiSymbolSnapshots: boolean;
    triangleEligibleFromLocalData: boolean;
    reason: string;
  };
}

const ROOTS = ['data/ticks', 'data/backtests'];
const SYMBOL_COLUMNS = ['unified_symbol', 'exchange_symbol', 'symbol', 'pair'] as const;
const BOOK_TABLES = new Set(['tick_books', 'two_way_books', 'order_books', 'books']);

function walkSqlite(root: string): string[] {
  const found: string[] = [];
  const visit = (directory: string): void => {
    let entries: ReturnType<typeof readdirSync>;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(directory, entry.name);
      if (entry.isDirectory()) {
        visit(full);
      } else if (entry.isFile() && /\.(sqlite|db)$/i.test(entry.name)) {
        found.push(full);
      }
    }
  };
  visit(root);
  return found;
}

function safeCount(database: DatabaseSync, table: string): number {
  try {
    const row = database.prepare(`SELECT COUNT(*) AS count FROM [${table}]`).get() as
      { count: number } | undefined;
    return Number(row?.count ?? 0);
  } catch {
    return 0;
  }
}

function columnsOf(database: DatabaseSync, table: string): string[] {
  try {
    return (database.prepare(`PRAGMA table_info([${table}])`).all() as Array<{ name: string }>).map(
      (row) => row.name,
    );
  } catch {
    return [];
  }
}

function quoteOf(symbol: string): string | null {
  const parts = symbol.toUpperCase().split(/[/_-]/);
  return parts.length >= 2 ? parts[parts.length - 1]! : null;
}

function tableInventory(database: DatabaseSync, table: string): TableInventory | null {
  const columns = columnsOf(database, table);
  const symbolColumn = SYMBOL_COLUMNS.find((candidate) => columns.includes(candidate)) ?? null;
  if (!symbolColumn) return null;
  const rows = safeCount(database, table);
  if (rows === 0) return null;
  const venueColumn = columns.includes('venue_id') ? 'venue_id' : null;
  const timeColumn = columns.includes('fetched_at')
    ? 'fetched_at'
    : columns.includes('received_at')
      ? 'received_at'
      : null;
  const venues = venueColumn
    ? (
        database
          .prepare(
            `SELECT DISTINCT ${venueColumn} AS value FROM [${table}] WHERE ${venueColumn} IS NOT NULL`,
          )
          .all() as Array<{ value: string }>
      ).map((row) => String(row.value))
    : [];
  const symbols = (
    database
      .prepare(
        `SELECT DISTINCT ${symbolColumn} AS value FROM [${table}] WHERE ${symbolColumn} IS NOT NULL`,
      )
      .all() as Array<{ value: string }>
  ).map((row) => String(row.value));
  const quotes = [
    ...new Set(
      symbols.map((symbol) => quoteOf(symbol)).filter((quote): quote is string => quote !== null),
    ),
  ].sort();
  const nonUsdtSymbols = symbols.filter((symbol) => !symbol.toUpperCase().endsWith('/USDT'));
  let firstObservedAt: number | null = null;
  let lastObservedAt: number | null = null;
  if (timeColumn) {
    const range = database
      .prepare(
        `SELECT MIN(${timeColumn}) AS first, MAX(${timeColumn}) AS last FROM [${table}] WHERE ${timeColumn} IS NOT NULL`,
      )
      .get() as { first: number | null; last: number | null } | undefined;
    firstObservedAt =
      range?.first === null || range?.first === undefined ? null : Number(range.first);
    lastObservedAt = range?.last === null || range?.last === undefined ? null : Number(range.last);
  }
  return {
    table,
    rows,
    symbolColumn,
    venues,
    symbols: symbols.length,
    quotes,
    nonUsdtSymbols,
    firstObservedAt,
    lastObservedAt,
  };
}

function measureCoverage(
  databasePath: string,
  database: DatabaseSync,
  table: string,
  venue: string,
  symbols: string[],
): MultiSymbolCoverage | null {
  const columns = columnsOf(database, table);
  if (!columns.includes('venue_id') || !columns.includes('fetched_at')) return null;
  const symbolColumn = SYMBOL_COLUMNS.find((candidate) => columns.includes(candidate));
  if (!symbolColumn) return null;
  const placeholders = symbols.map(() => '?').join(', ');
  const rows = database
    .prepare(
      `SELECT ${symbolColumn} AS symbol, fetched_at AS at FROM [${table}]
       WHERE venue_id = ? AND ${symbolColumn} IN (${placeholders}) AND fetched_at IS NOT NULL
       ORDER BY fetched_at ASC`,
    )
    .all(venue, ...symbols) as Array<{ symbol: string; at: number }>;
  const timestamps = new Map<string, number[]>();
  for (const row of rows) {
    const values = timestamps.get(row.symbol) ?? [];
    values.push(Number(row.at));
    timestamps.set(row.symbol, values);
  }
  const ranges = symbols.map((symbol) => {
    const values = timestamps.get(symbol) ?? [];
    return {
      symbol,
      first: values.length === 0 ? null : values[0]!,
      last: values.length === 0 ? null : values[values.length - 1]!,
      values,
    };
  });
  if (ranges.some((range) => range.first === null || range.last === null)) return null;
  const overlapStart = Math.max(...ranges.map((range) => range.first!));
  const overlapEnd = Math.min(...ranges.map((range) => range.last!));
  if (overlapEnd <= overlapStart) return null;
  const stepMs = 5_000;
  let sampledBuckets = 0;
  let synchronizedBuckets = 0;
  let maxCrossSymbolAgeMs = 0;
  for (let target = overlapStart; target <= overlapEnd; target += stepMs) {
    const latest = ranges.map((range) => {
      const values = range.values;
      let low = 0;
      let high = values.length;
      while (low < high) {
        const middle = Math.floor((low + high) / 2);
        if (values[middle]! <= target) low = middle + 1;
        else high = middle;
      }
      return low === 0 ? null : target - values[low - 1]!;
    });
    sampledBuckets += 1;
    if (latest.every((age) => age !== null && age <= 10_000)) {
      synchronizedBuckets += 1;
      maxCrossSymbolAgeMs = Math.max(maxCrossSymbolAgeMs, ...latest.map((age) => age ?? 0));
    }
  }
  return {
    database: databasePath,
    table,
    venue,
    symbols,
    quotes: [
      ...new Set(
        symbols.map((symbol) => quoteOf(symbol)).filter((quote): quote is string => quote !== null),
      ),
    ].sort(),
    overlapStart,
    overlapEnd,
    sampledBuckets,
    synchronizedBuckets,
    maxCrossSymbolAgeMs,
  };
}

function main(): void {
  const outputPath = resolve('data/backtests/strict-b/inventory.json');
  const databases: DatabaseInventory[] = [];
  const coverage: MultiSymbolCoverage[] = [];
  const nonUsdtExamples: InventoryReport['nonUsdtExamples'] = [];
  const uniquePaths = [
    ...new Set(ROOTS.flatMap((root) => walkSqlite(root)).map((path) => resolve(path))),
  ];

  for (const path of uniquePaths) {
    let database: DatabaseSync;
    try {
      database = new DatabaseSync(path, { readOnly: true });
    } catch {
      continue;
    }
    try {
      const tableRows = database
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`)
        .all() as Array<{ name: string }>;
      const tables: TableInventory[] = [];
      for (const { name } of tableRows) {
        const inventory = tableInventory(database, name);
        if (!inventory) continue;
        tables.push(inventory);
        for (const symbol of inventory.nonUsdtSymbols) {
          nonUsdtExamples.push({ database: relative(resolve('.'), path), table: name, symbol });
        }
        if (!BOOK_TABLES.has(name) || inventory.venues.length === 0) continue;
        for (const venue of inventory.venues) {
          const venueSymbols = (
            database
              .prepare(
                `SELECT DISTINCT ${inventory.symbolColumn} AS value FROM [${name}] WHERE venue_id = ? AND ${inventory.symbolColumn} IS NOT NULL`,
              )
              .all(venue) as Array<{ value: string }>
          ).map((row) => String(row.value));
          if (venueSymbols.length < 2) continue;
          const measured = measureCoverage(
            relative(resolve('.'), path),
            database,
            name,
            venue,
            venueSymbols,
          );
          if (measured && measured.synchronizedBuckets > 0) coverage.push(measured);
        }
      }
      databases.push({ path: relative(resolve('.'), path), bytes: statSync(path).size, tables });
    } finally {
      database.close();
    }
  }

  const report: InventoryReport = {
    generatedAt: new Date().toISOString(),
    roots: ROOTS,
    databaseCount: databases.length,
    databases,
    multiSymbolCoverage: coverage.sort(
      (left, right) => right.synchronizedBuckets - left.synchronizedBuckets,
    ),
    nonUsdtSymbolCount: nonUsdtExamples.length,
    nonUsdtExamples: nonUsdtExamples.slice(0, 50),
    conclusion: {
      hasNonUsdtQuoteData: nonUsdtExamples.length > 0,
      hasSameVenueMultiSymbolSnapshots: coverage.some(
        (item) => item.synchronizedBuckets > 0 && item.symbols.length >= 2,
      ),
      triangleEligibleFromLocalData:
        nonUsdtExamples.length > 0 &&
        coverage.some((item) => item.synchronizedBuckets > 0 && item.quotes.includes('BTC')),
      reason:
        nonUsdtExamples.length > 0
          ? 'Local books include non-USDT quotes; triangle eligibility depends on synchronized coverage.'
          : 'All local book symbols are USDT pairs. No cross pair exists to form a same-venue triangle without fabricating a synthetic rate.',
    },
  };
  mkdirSync(dirname(outputPath), { recursive: true });
  writeFileSync(outputPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  console.log(
    JSON.stringify(
      {
        output: outputPath,
        databaseCount: report.databaseCount,
        nonUsdtSymbolCount: report.nonUsdtSymbolCount,
        multiSymbolCoverage: report.multiSymbolCoverage.length,
        topCoverage: report.multiSymbolCoverage.slice(0, 10),
        conclusion: report.conclusion,
      },
      null,
      2,
    ),
  );
}

main();
