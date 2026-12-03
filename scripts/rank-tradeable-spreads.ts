/**
 * Rank pairs by how long a *tradeable* spread persists.
 *
 * The naive ranking puts WEEX/BREV at the top because WEEX serves snapshots
 * that are minutes old; a "window" built from stale data is not a window.
 * This version only counts pairs where:
 *   1. the asset can round-trip between the venues (withdraw + deposit both
 *      ways on a shared chain), and
 *   2. neither venue's feed lags the other by more than --max-feed-lag-ms.
 *
 *   npx tsx scripts/rank-tradeable-spreads.ts
 */
import { DatabaseSync } from 'node:sqlite';

interface CurrencyRow {
  venue_id: string;
  currency: string;
  network: string;
  withdraw_enabled: unknown;
  deposit_enabled: unknown;
}

interface NetworkRow {
  network: string;
  withdrawEnabled: boolean;
  depositEnabled: boolean;
}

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
const maxFeedLagMs = Number(arg('--max-feed-lag-ms', '5000'));

const FEES: Record<string, number> = { gateio: 2.97, bitget: 2.0, weex: 10 };
const db = new DatabaseSync(arg('--db', 'data/rotation.sqlite'), { readOnly: true });

// --- transferability from the recorded currency metadata -------------------
const currencyRows = db
  .prepare(
    `SELECT venue_id, currency, network, withdraw_enabled, deposit_enabled
     FROM exchange_currencies`,
  )
  .all() as unknown as CurrencyRow[];
const CHAIN_ALIASES: Record<string, string> = {
  BASE: 'base',
  BASEEVM: 'base',
  ERC20: 'ethereum',
  ETH: 'ethereum',
  BSC: 'bsc',
  BEP20: 'bsc',
};
const normChain = (chain: string): string =>
  CHAIN_ALIASES[chain.toUpperCase()] ?? chain.toLowerCase();
const byVenueCurrency = new Map<string, Map<string, NetworkRow[]>>();
for (const row of currencyRows) {
  const venueMap = byVenueCurrency.get(row.venue_id) ?? new Map<string, NetworkRow[]>();
  const code = row.currency.toUpperCase();
  const networks = venueMap.get(code) ?? [];
  networks.push({
    network: row.network,
    withdrawEnabled: Boolean(row.withdraw_enabled),
    depositEnabled: Boolean(row.deposit_enabled),
  });
  venueMap.set(code, networks);
  byVenueCurrency.set(row.venue_id, venueMap);
}

function transferable(symbol: string, a: string, b: string): boolean {
  const base = symbol.split('/')[0] ?? symbol;
  const left = byVenueCurrency.get(a)?.get(base);
  const right = byVenueCurrency.get(b)?.get(base);
  if (!left || !right) return false;
  for (const leftRow of left) {
    for (const rightRow of right) {
      if (normChain(leftRow.network) !== normChain(rightRow.network)) continue;
      if (
        leftRow.withdrawEnabled &&
        rightRow.depositEnabled &&
        rightRow.withdrawEnabled &&
        leftRow.depositEnabled
      ) {
        return true;
      }
    }
  }
  return false;
}

// --- feed lag per venue, from ticker timestamps -----------------------------
// exchange_currencies has no timestamps, so measure lag from orderbook
// fetched_at density: a venue whose books arrive in bursts minutes apart is
// not a live source. We approximate with the observed median inter-arrival.
const lagByVenue = new Map<string, number>();
for (const venue of ['gateio', 'bitget', 'weex']) {
  const rows = db
    .prepare('SELECT fetched_at FROM orderbooks WHERE venue_id = ? ORDER BY fetched_at')
    .all(venue) as unknown as Array<{ fetched_at: unknown }>;
  if (rows.length < 2) continue;
  const gaps: number[] = [];
  for (let i = 1; i < rows.length; i += 1) {
    gaps.push(Number(rows[i]!.fetched_at) - Number(rows[i - 1]!.fetched_at));
  }
  gaps.sort((x, y) => x - y);
  lagByVenue.set(venue, gaps[Math.floor(gaps.length * 0.5)] ?? 0);
}
console.log('median book inter-arrival per venue (ms):', Object.fromEntries(lagByVenue));

const symbols = (
  db
    .prepare('SELECT DISTINCT exchange_symbol FROM orderbooks WHERE valid=1')
    .all() as unknown as Array<{ exchange_symbol: string }>
).map((row) => row.exchange_symbol);
const results: ResultRow[] = [];

for (const symbol of symbols) {
  const rows = db
    .prepare(
      'SELECT venue_id, fetched_at, bids_json, asks_json FROM orderbooks WHERE exchange_symbol = ? AND valid = 1 ORDER BY fetched_at',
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
  for (let i = 0; i < venues.length; i += 1) {
    for (let j = i + 1; j < venues.length; j += 1) {
      const a = venues[i]!;
      const b = venues[j]!;
      if (!transferable(symbol, a, b)) continue;
      const lagA = lagByVenue.get(a) ?? 0;
      const lagB = lagByVenue.get(b) ?? 0;
      if (Math.max(lagA, lagB) > maxFeedLagMs) continue;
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
          const net =
            ((sellRow.bid - buyRow.ask) / buyRow.ask) * 10_000 -
            (FEES[buyV] ?? 10) -
            (FEES[sellV] ?? 10);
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
        if (!list.length) continue;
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
  `\nlatency ${latencyMs}ms, minNet ${minNetBps}bps, transferable + feed lag <= ${maxFeedLagMs}ms\n`,
);
console.log(
  'symbol          direction            wins  medS  p90S  maxS  viable  viableSec  bestBps',
);
for (const result of results.slice(0, 15)) {
  console.log(
    `${result.symbol.padEnd(15)} ${result.direction.padEnd(20)} ${String(result.windows).padStart(4)} ` +
      `${(result.medianMs / 1000).toFixed(1).padStart(5)} ${(result.p90Ms / 1000).toFixed(1).padStart(5)} ` +
      `${(result.maxMs / 1000).toFixed(1).padStart(5)} ${String(result.viable).padStart(7)} ` +
      `${(result.totalViableMs / 1000).toFixed(0).padStart(10)} ${result.bestBps.toFixed(0).padStart(8)}`,
  );
}
console.log(
  `\n${results.filter((result) => result.viable > 0).length} tradeable pairs have a window longer than our latency`,
);
