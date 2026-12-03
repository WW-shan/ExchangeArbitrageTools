/**
 * Find pairs whose spread persists long enough to trade.
 *
 * The 2026-11-19 WARD analysis showed the median profitable episode lasts 2.6 s
 * while our round trip is also 2.6 s (p50) and 5.4 s (p90). The metric that
 * matters is therefore not "how big is the spread" but "how long does it stay
 * profitable".
 *
 * This walks every recorded cross-venue pair with strict timestamp joins and
 * reports, per symbol and direction:
 *   - how many separate profitable windows exist
 *   - their median / p90 duration
 *   - how many of them outlast a configurable latency
 *
 *   npx tsx scripts/rank-persistent-spreads.ts --max-gap-ms 2000 --min-net-bps 20
 */
import { DatabaseSync } from 'node:sqlite';

interface BookRow {
  venue_id: string;
  fetched_at: unknown;
  bids_json: string;
  asks_json: string;
}

interface PriceRow {
  at: number;
  bid: number;
  ask: number;
}

interface WindowRow {
  start: number;
  end: number;
  samples: number;
  best: number;
}

interface ResultRow {
  symbol: string;
  direction: string;
  windows: number;
  medianMs: number;
  p90Ms: number;
  maxMs: number;
  viable: number;
  bestBps: number;
  totalViableMs: number;
}

const args = process.argv.slice(2);
function arg(name: string, fallback: string): string {
  const at = args.indexOf(name);
  return at >= 0 && args[at + 1] ? args[at + 1]! : fallback;
}
const maxGapMs = Number(arg('--max-gap-ms', '2000'));
const minNetBps = Number(arg('--min-net-bps', '20'));
const latencyMs = Number(arg('--latency-ms', '2600'));
const endGapMs = Number(arg('--end-gap-ms', '15000'));

// Effective fees after the confirmed rebates.
const FEES: Record<string, number> = { gateio: 2.97, bitget: 2.0, weex: 10 };

const db = new DatabaseSync(arg('--db', 'data/rotation.sqlite'), { readOnly: true });
const symbols = (
  db
    .prepare('SELECT DISTINCT exchange_symbol FROM orderbooks WHERE valid=1')
    .all() as unknown as Array<{ exchange_symbol: string }>
).map((row) => row.exchange_symbol);

const results: ResultRow[] = [];
for (const symbol of symbols) {
  const rows = db
    .prepare(
      `SELECT venue_id, fetched_at, bids_json, asks_json FROM orderbooks
       WHERE exchange_symbol = ? AND valid = 1 ORDER BY fetched_at`,
    )
    .all(symbol) as unknown as BookRow[];
  const byVenue = new Map<string, PriceRow[]>();
  for (const row of rows) {
    const bids = JSON.parse(row.bids_json) as Array<[string, string]>;
    const asks = JSON.parse(row.asks_json) as Array<[string, string]>;
    const arr = byVenue.get(row.venue_id) ?? [];
    arr.push({
      at: Number(row.fetched_at),
      bid: Number(bids[0]?.[0]),
      ask: Number(asks[0]?.[0]),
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
      const windows = new Map<string, WindowRow[]>();
      windows.set(`${a}->${b}`, []);
      windows.set(`${b}->${a}`, []);
      const open = new Map<string, WindowRow>();
      while (p < rowsA.length && q < rowsB.length) {
        const rowA = rowsA[p]!;
        const rowB = rowsB[q]!;
        const gap = Math.abs(rowA.at - rowB.at);
        if (gap > maxGapMs) {
          if (rowA.at < rowB.at) p += 1;
          else q += 1;
          continue;
        }
        const at = Math.max(rowA.at, rowB.at);
        const directions: Array<[string, string, PriceRow, PriceRow]> = [
          [a, b, rowA, rowB],
          [b, a, rowB, rowA],
        ];
        for (const [buyV, sellV, buyRow, sellRow] of directions) {
          if (!(buyRow.ask > 0) || !(sellRow.bid > 0)) continue;
          const gross = ((sellRow.bid - buyRow.ask) / buyRow.ask) * 10_000;
          const net = gross - (FEES[buyV] ?? 10) - (FEES[sellV] ?? 10);
          const key = `${buyV}->${sellV}`;
          if (net >= minNetBps) {
            const current = open.get(key);
            if (current && at - current.end <= endGapMs) {
              current.end = at;
              current.samples += 1;
              current.best = Math.max(current.best, net);
            } else {
              if (current) windows.get(key)!.push(current);
              open.set(key, { start: at, end: at, samples: 1, best: net });
            }
          }
        }
        p += 1;
        q += 1;
      }
      for (const [key, current] of open) {
        windows.get(key)!.push(current);
      }
      for (const [direction, list] of windows) {
        if (list.length === 0) continue;
        const durations = list.map((window) => window.end - window.start).sort((x, y) => x - y);
        const viable = list.filter((window) => window.end - window.start >= latencyMs);
        results.push({
          symbol,
          direction,
          windows: list.length,
          medianMs: durations[Math.floor(durations.length / 2)] ?? 0,
          p90Ms: durations[Math.floor(durations.length * 0.9)] ?? 0,
          maxMs: durations[durations.length - 1] ?? 0,
          viable: viable.length,
          bestBps: Math.max(...list.map((window) => window.best)),
          totalViableMs: viable.reduce((sum, window) => sum + (window.end - window.start), 0),
        });
      }
    }
  }
}

results.sort((x, y) => y.totalViableMs - x.totalViableMs || y.viable - x.viable);
console.log(
  `latency threshold: ${latencyMs} ms, min net: ${minNetBps} bps, joins within ${maxGapMs} ms\n`,
);
console.log(
  'symbol          direction            wins  medS  p90S  maxS  viable  viableSec  bestBps',
);
for (const result of results.slice(0, 20)) {
  console.log(
    `${result.symbol.padEnd(15)} ${result.direction.padEnd(20)} ${String(result.windows).padStart(4)} ` +
      `${(result.medianMs / 1000).toFixed(1).padStart(5)} ${(result.p90Ms / 1000).toFixed(1).padStart(5)} ` +
      `${(result.maxMs / 1000).toFixed(1).padStart(5)} ${String(result.viable).padStart(7)} ` +
      `${(result.totalViableMs / 1000).toFixed(0).padStart(10)} ${result.bestBps.toFixed(0).padStart(8)}`,
  );
}
const total = results.filter((result) => result.viable > 0);
console.log(
  `\n${total.length} symbol/direction pairs have at least one window longer than our latency`,
);
