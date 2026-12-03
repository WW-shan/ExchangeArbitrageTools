/**
 * Honest backtest: join books on a strict time gap instead of bucketing.
 *
 * The earlier 30 s bucketing mixed snapshots taken tens of seconds apart, and on
 * a fast-moving pair that manufactures spread that never existed. This one only
 * pairs books whose *actual* timestamps are within --max-gap-ms.
 */
import { DatabaseSync } from 'node:sqlite';

type Level = [number, number];

interface BookRow {
  venue_id: string;
  fetched_at: number;
  bids_json: string;
  asks_json: string;
}

interface VenueBook {
  at: number;
  bids: Level[];
  asks: Level[];
}

interface ResultRow {
  symbol: string;
  dir: string;
  quote: number;
  notional: number;
  pnl: number;
  gap: number;
  at: number;
}

interface DirectionSummary {
  n: number;
  pnl: number;
  win: number;
}

interface SymbolSummary {
  n: number;
  pnl: number;
}

const args = process.argv.slice(2);
function arg(name: string, fallback: string): string {
  const at = args.indexOf(name);
  return at >= 0 && args[at + 1] ? args[at + 1]! : fallback;
}
const maxGapMs = Number(arg('--max-gap-ms', '1000'));
const minNetBps = Number(arg('--min-net-bps', '10'));
const db = new DatabaseSync(arg('--db', 'data/rotation.sqlite'), { readOnly: true });

const symbols = db
  .prepare('SELECT DISTINCT exchange_symbol FROM orderbooks WHERE valid=1')
  .all() as unknown as Array<{ exchange_symbol: string }>;
const FEES: Record<string, number> = { gateio: 2.97, bitget: 10 };

function walkBuy(asks: Level[], quote: number): { base: number; spent: number } {
  let spend = quote;
  let base = 0;
  for (const [price, amount] of asks) {
    if (spend <= 0) break;
    const take = Math.min(spend, price * amount);
    base += take / price;
    spend -= take;
  }
  return { base, spent: quote - spend };
}

function walkSell(bids: Level[], base: number): { quote: number; sold: number } {
  let remaining = base;
  let quote = 0;
  for (const [price, amount] of bids) {
    if (remaining <= 0) break;
    const take = Math.min(remaining, amount);
    quote += take * price;
    remaining -= take;
  }
  return { quote, sold: base - remaining };
}

let totalSamples = 0;
const all: ResultRow[] = [];
for (const { exchange_symbol: symbol } of symbols) {
  const rows = db
    .prepare(
      `SELECT venue_id, fetched_at, bids_json, asks_json FROM orderbooks
       WHERE exchange_symbol = ? AND valid = 1 ORDER BY fetched_at`,
    )
    .all(symbol) as unknown as BookRow[];
  const byVenue = new Map<string, VenueBook[]>();
  for (const row of rows) {
    const arr = byVenue.get(row.venue_id) ?? [];
    const bids = JSON.parse(row.bids_json) as Array<[string, string]>;
    const asks = JSON.parse(row.asks_json) as Array<[string, string]>;
    arr.push({
      at: Number(row.fetched_at),
      bids: bids.map(([price, amount]) => [Number(price), Number(amount)]),
      asks: asks.map(([price, amount]) => [Number(price), Number(amount)]),
    });
    byVenue.set(row.venue_id, arr);
  }
  const venues = [...byVenue.keys()];
  if (venues.length < 2) continue;
  for (let i = 0; i < venues.length; i += 1) {
    for (let j = i + 1; j < venues.length; j += 1) {
      const a = venues[i]!;
      const b = venues[j]!;
      const rowsA = byVenue.get(a)!;
      const rowsB = byVenue.get(b)!;
      let p = 0;
      let q = 0;
      while (p < rowsA.length && q < rowsB.length) {
        const rowA = rowsA[p]!;
        const rowB = rowsB[q]!;
        const gap = Math.abs(rowA.at - rowB.at);
        if (gap > maxGapMs) {
          if (rowA.at < rowB.at) p += 1;
          else q += 1;
          continue;
        }
        const directions: Array<[string, string, VenueBook, VenueBook]> = [
          [a, b, rowA, rowB],
          [b, a, rowB, rowA],
        ];
        for (const [buyV, sellV, buyRow, sellRow] of directions) {
          const bestAsk = buyRow.asks[0]?.[0];
          const bestBid = sellRow.bids[0]?.[0];
          if (bestAsk === undefined || bestBid === undefined) continue;
          const gross = ((bestBid - bestAsk) / bestAsk) * 10_000;
          const net = gross - (FEES[buyV] ?? 10) - (FEES[sellV] ?? 10);
          totalSamples += 1;
          if (net < minNetBps) continue;
          for (const quote of [3, 5, 10]) {
            const bought = walkBuy(buyRow.asks, quote);
            const sold = walkSell(sellRow.bids, bought.base);
            const pnl = sold.quote - bought.spent;
            all.push({
              symbol,
              dir: `${buyV}->${sellV}`,
              quote,
              notional: bought.spent,
              pnl,
              gap,
              at: buyRow.at,
            });
          }
        }
        p += 1;
        q += 1;
      }
    }
  }
}

console.log(`strict joins (gap<=${maxGapMs}ms): ${totalSamples} cross-venue pairs evaluated`);
if (!all.length) {
  console.log('no spread cleared fees');
  process.exit(0);
}
console.log(`qualifying book walks: ${all.length}\n`);
for (const quote of [3, 5, 10]) {
  const rows = all.filter((row) => row.quote === quote);
  if (!rows.length) continue;
  const remaining = rows.filter((row) => row.pnl > 0);
  const total = rows.reduce((sum, row) => sum + row.pnl, 0);
  console.log(
    `size ${quote}U: n=${rows.length} win=${remaining.length} (${(
      (remaining.length / rows.length) *
      100
    ).toFixed(0)}%) total=${total.toFixed(3)}U avg=${(total / rows.length).toFixed(4)}U`,
  );
}
const byDir = new Map<string, DirectionSummary>();
for (const row of all.filter((candidate) => candidate.quote === 5)) {
  const summary = byDir.get(row.dir) ?? { n: 0, pnl: 0, win: 0 };
  summary.n += 1;
  summary.pnl += row.pnl;
  if (row.pnl > 0) summary.win += 1;
  byDir.set(row.dir, summary);
}
console.log('\nat 5U:');
for (const [dir, summary] of [...byDir].sort((a, b) => b[1].pnl - a[1].pnl)) {
  console.log(
    `  ${dir.padEnd(20)} n=${String(summary.n).padStart(3)} win=${String(summary.win).padStart(3)} pnl=${summary.pnl.toFixed(3)}U`,
  );
}
const bySymbol = new Map<string, SymbolSummary>();
for (const row of all.filter((candidate) => candidate.quote === 5)) {
  const summary = bySymbol.get(row.symbol) ?? { n: 0, pnl: 0 };
  summary.n += 1;
  summary.pnl += row.pnl;
  bySymbol.set(row.symbol, summary);
}
console.log('\nby symbol at 5U:');
for (const [symbol, summary] of [...bySymbol].sort((a, b) => b[1].pnl - a[1].pnl).slice(0, 8)) {
  console.log(
    `  ${symbol.padEnd(14)} n=${String(summary.n).padStart(3)} pnl=${summary.pnl.toFixed(3)}U`,
  );
}
