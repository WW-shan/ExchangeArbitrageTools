/**
 * Ground truth check: replay every recorded cross-venue book pair and classify
 * the large spreads into spike / structural / repricing.
 *
 *   npx tsx scripts/analyze-dislocation-history.ts [--min-bps 500] [--window-ms 300000]
 */
import { DatabaseSync } from 'node:sqlite';
import {
  Decimal,
  detectDislocation,
  type DislocationBaseline,
  type DislocationQuote,
  type DislocationSettings,
  type DislocationSignal,
} from '../packages/core/dist/index.js';

interface BookRow {
  venue_id: string;
  exchange_symbol: string;
  fetched_at: number;
  bids_json: string;
  asks_json: string;
}

interface PriceRow {
  venueId: string;
  at: number;
  bid: Decimal;
  ask: Decimal;
}

interface PricePoint {
  price: Decimal;
  at: number;
}

interface SignalRow extends DislocationSignal {
  symbol: string;
  leftVenue: string;
  rightVenue: string;
}

const args = process.argv.slice(2);
function arg(name: string, fallback: string): string {
  const at = args.indexOf(name);
  return at >= 0 && args[at + 1] ? args[at + 1]! : fallback;
}
const minBps = new Decimal(arg('--min-bps', '500'));
const windowMs = Number(arg('--window-ms', '300000'));
const dbPath = arg('--db', 'data/rotation.sqlite');

const db = new DatabaseSync(dbPath, { readOnly: true });
const rows = db
  .prepare(
    `SELECT venue_id, exchange_symbol, fetched_at, bids_json, asks_json
     FROM orderbooks WHERE valid = 1 ORDER BY exchange_symbol, fetched_at`,
  )
  .all() as unknown as BookRow[];

const bySymbol = new Map<string, PriceRow[]>();
for (const row of rows) {
  const bids = JSON.parse(row.bids_json) as Array<[string, string]>;
  const asks = JSON.parse(row.asks_json) as Array<[string, string]>;
  if (!bids.length || !asks.length) continue;
  const list = bySymbol.get(row.exchange_symbol) ?? [];
  list.push({
    venueId: row.venue_id,
    at: Number(row.fetched_at),
    bid: new Decimal(bids[0]![0]),
    ask: new Decimal(asks[0]![0]),
  });
  bySymbol.set(row.exchange_symbol, list);
}

const settings: DislocationSettings = {
  minDislocationBps: minBps,
  minVenueDeviationBps: new Decimal(300),
  maxCounterDeviationBps: new Decimal(150),
  maxQuoteAgeMs: 30_000,
  maxBaselineAgeMs: windowMs,
  minBaselineSamples: 5,
  maxRepeatCount: 20,
};

const results: SignalRow[] = [];
for (const [symbol, list] of bySymbol) {
  const venues = [...new Set(list.map((row) => row.venueId))];
  if (venues.length < 2) continue;
  const perVenue = new Map<string, PriceRow[]>();
  for (const row of list) {
    const arr = perVenue.get(row.venueId) ?? [];
    arr.push(row);
    perVenue.set(row.venueId, arr);
  }
  const history = new Map<string, PricePoint[]>();
  const lastTop = new Map<string, string>();
  const repeat = new Map<string, number>();
  const push = (venueId: string, price: Decimal, at: number): void => {
    const arr = history.get(venueId) ?? [];
    arr.push({ price, at });
    while (arr.length > 200) arr.shift();
    history.set(venueId, arr);
  };
  const trackRepeat = (venueId: string, key: string): number => {
    if (lastTop.get(venueId) === key) {
      repeat.set(venueId, (repeat.get(venueId) ?? 1) + 1);
    } else {
      lastTop.set(venueId, key);
      repeat.set(venueId, 1);
    }
    return repeat.get(venueId)!;
  };
  const medianOf = (venueId: string, now: number): DislocationBaseline | undefined => {
    const arr = (history.get(venueId) ?? []).filter((row) => now - row.at <= windowMs);
    if (arr.length < 5) return undefined;
    const sorted = arr.map((row) => row.price).sort((a, b) => a.comparedTo(b));
    const mid = Math.floor(sorted.length / 2);
    return {
      median: sorted.length % 2 ? sorted[mid]! : sorted[mid - 1]!.plus(sorted[mid]!).div(2),
      samples: arr.length,
      ageMs: now - arr[arr.length - 1]!.at,
    };
  };

  const merged = [...list].sort((a, b) => a.at - b.at);
  for (const row of merged) {
    const other = venues.find((venue) => venue !== row.venueId);
    if (!other) continue;
    const otherRows = perVenue.get(other) ?? [];
    let best: PriceRow | undefined;
    for (const candidate of otherRows) {
      if (Math.abs(candidate.at - row.at) > 10_000) continue;
      if (!best || Math.abs(candidate.at - row.at) < Math.abs(best.at - row.at)) best = candidate;
    }
    if (best) {
      const [left, right] = [row, best].sort((a, b) => (a.venueId < b.venueId ? -1 : 1)) as [
        PriceRow,
        PriceRow,
      ];
      const leftQuote: DislocationQuote = {
        venueId: left.venueId,
        bid: left.bid,
        ask: left.ask,
        timestamp: left.at,
        repeatCount: repeat.get(left.venueId) ?? 1,
      };
      const rightQuote: DislocationQuote = {
        venueId: right.venueId,
        bid: right.bid,
        ask: right.ask,
        timestamp: right.at,
        repeatCount: repeat.get(right.venueId) ?? 1,
      };
      const leftBaseline = medianOf(left.venueId, row.at);
      const rightBaseline = medianOf(right.venueId, row.at);
      const signal = detectDislocation({
        left: leftQuote,
        right: rightQuote,
        ...(leftBaseline ? { leftBaseline } : {}),
        ...(rightBaseline ? { rightBaseline } : {}),
        now: Math.max(left.at, right.at),
        settings,
      });
      if (signal.magnitudeBps.gte(minBps)) {
        results.push({
          symbol,
          ...signal,
          leftVenue: left.venueId,
          rightVenue: right.venueId,
        });
      }
    }
    trackRepeat(row.venueId, `${row.bid}|${row.ask}`);
    push(row.venueId, row.bid.plus(row.ask).div(2), row.at);
  }
}

interface KindState {
  n: number;
  best: Decimal;
  symbols: Map<string, number>;
}

const byKind = new Map<string, KindState>();
for (const result of results) {
  const kind = result.kind ?? 'unknown';
  const state = byKind.get(kind) ?? { n: 0, best: new Decimal(0), symbols: new Map() };
  state.n += 1;
  if (result.magnitudeBps.gt(state.best)) state.best = result.magnitudeBps;
  state.symbols.set(result.symbol, (state.symbols.get(result.symbol) ?? 0) + 1);
  byKind.set(kind, state);
}
console.log(`pairs scanned: ${bySymbol.size}, large-spread samples: ${results.length}`);
for (const [kind, state] of byKind) {
  const top = [...state.symbols.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6);
  console.log(
    `  ${kind}: n=${state.n} best=${state.best.toFixed(0)}bps symbols=${top
      .map(([symbol, n]) => `${symbol}(${n})`)
      .join(' ')}`,
  );
}
const tradeable = results.filter((result) => result.isDislocation);
console.log(`\nTRADEABLE spikes: ${tradeable.length}`);
for (const result of tradeable.slice(0, 12)) {
  console.log(
    `  ${new Date(result.sampledAt).toISOString()} ${result.symbol} buy=${result.venueBuy ?? '-'} sell=${result.venueSell ?? '-'} ` +
      `mag=${result.magnitudeBps.toFixed(0)}bps spikeDev=${result.spikeDeviationBps.toFixed(0)} counterDev=${result.counterDeviationBps.toFixed(0)}`,
  );
}
