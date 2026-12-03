/**
 * Ground-truth check: does the recorded book actually predict the price one
 * second later? If a snapshot says "sell here at X", we can verify against the
 * next real snapshot whether X was ever fillable.
 *
 * This is the test that kills a backtest: replaying stale or frozen snapshots
 * produces infinite profit that never existed.
 */
import { DatabaseSync } from 'node:sqlite';

interface BookRow {
  venue_id: string;
  fetched_at: number;
  bids_json: string;
  asks_json: string;
}

interface PriceRow {
  at: number;
  bid: number;
  ask: number;
}

interface HorizonStats {
  ask: number;
  bid: number;
  n: number;
}

const db = new DatabaseSync('data/rotation.sqlite', { readOnly: true });
const rows = db
  .prepare(
    `SELECT venue_id, fetched_at, bids_json, asks_json FROM orderbooks
     WHERE exchange_symbol='WARD/USDT' AND valid=1 ORDER BY fetched_at`,
  )
  .all() as unknown as BookRow[];

const byVenue = new Map<string, PriceRow[]>();
for (const row of rows) {
  const bids = JSON.parse(row.bids_json) as Array<[string, string]>;
  const asks = JSON.parse(row.asks_json) as Array<[string, string]>;
  if (!bids[0] || !asks[0]) continue;
  const arr = byVenue.get(row.venue_id) ?? [];
  arr.push({
    at: Number(row.fetched_at),
    bid: Number(bids[0][0]),
    ask: Number(asks[0][0]),
  });
  byVenue.set(row.venue_id, arr);
}

console.log('Does a quoted price survive to the next snapshot?\n');
for (const [venue, list] of byVenue) {
  const horizons = [1000, 3000, 10000, 30000];
  const stats = new Map<number, HorizonStats>(
    horizons.map((horizon) => [horizon, { ask: 0, bid: 0, n: 0 }]),
  );
  for (let i = 0; i < list.length; i += 1) {
    const current = list[i]!;
    for (const horizon of horizons) {
      const target = current.at + horizon;
      const next = list.find((row, index) => index > i && row.at >= target);
      if (!next) continue;
      const entry = stats.get(horizon);
      if (!entry) continue;
      entry.n += 1;
      // Would a buy limit at the quoted ask have filled? i.e. did price trade there.
      if (next.ask <= current.ask) entry.ask += 1;
      if (next.bid >= current.bid) entry.bid += 1;
    }
  }
  console.log(venue);
  for (const horizon of horizons) {
    const entry = stats.get(horizon);
    if (!entry || entry.n === 0) continue;
    console.log(
      `  +${String(horizon / 1000).padStart(2)}s: ask still reachable ${(
        (entry.ask / entry.n) *
        100
      ).toFixed(
        0,
      )}%  bid still reachable ${((entry.bid / entry.n) * 100).toFixed(0)}%  (n=${entry.n})`,
    );
  }
}
