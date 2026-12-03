import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildActiveCandidateReport,
  buildActiveReplaySelectionFile,
  parseDiscoverySelectionJsonl,
} from '../lib/active-candidate-selection.js';

const cleanupPaths: string[] = [];

afterEach(() => {
  for (const path of cleanupPaths.splice(0)) rmSync(path, { recursive: true, force: true });
});

const GATE_WALLET = '0x1111111111111111111111111111111111111111';
const BITGET_WALLET = '0x2222222222222222222222222222222222222222';

function tempDir(): string {
  const path = mkdtempSync(join(tmpdir(), 'active-candidate-selection-'));
  cleanupPaths.push(path);
  return path;
}

function createDatabase(path: string): DatabaseSync {
  const database = new DatabaseSync(path);
  database.exec(`
    CREATE TABLE public_trades (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      venue_id TEXT NOT NULL,
      exchange_symbol TEXT NOT NULL,
      aggressor_side TEXT,
      local_received_at INTEGER NOT NULL
    );
    CREATE TABLE realtime_candidate_events (
      identity_key TEXT NOT NULL,
      base TEXT NOT NULL,
      buy_venue_id TEXT NOT NULL,
      buy_symbol TEXT NOT NULL,
      sell_venue_id TEXT NOT NULL,
      sell_symbol TEXT NOT NULL,
      detected_at INTEGER NOT NULL,
      buy_book_age_ms INTEGER NOT NULL,
      sell_book_age_ms INTEGER NOT NULL,
      pair_skew_ms INTEGER NOT NULL,
      executable_notional_usd TEXT NOT NULL,
      net_bps TEXT NOT NULL,
      identity_match_json TEXT NOT NULL,
      data_source TEXT NOT NULL,
      payload_json TEXT NOT NULL
    );
    CREATE TABLE realtime_spread_episodes (
      identity_key TEXT NOT NULL,
      base TEXT NOT NULL,
      state TEXT NOT NULL,
      transient INTEGER NOT NULL,
      duration_ms INTEGER NOT NULL,
      started_at INTEGER NOT NULL DEFAULT 0,
      last_observed_at INTEGER NOT NULL,
      trade_evidence TEXT NOT NULL,
      reverse_executable_seen INTEGER NOT NULL,
      max_net_bps TEXT NOT NULL
    );
  `);
  return database;
}

function market(
  venueId: string,
  base: string,
  options: { symbol?: string; identityKeys?: string[]; volume?: string } = {},
) {
  const symbol = options.symbol ?? `${base}/USDT`;
  return {
    venueId,
    symbol,
    base: symbol.startsWith('HOLDSTATION') ? 'HOLDSTATION' : base,
    identityKeys: options.identityKeys ?? [`ethereum:${GATE_WALLET}`],
    volumeUsd: options.volume ?? '100000',
  };
}

function selectedRecord(input: {
  observedAt: number;
  groups: Array<{ base: string; identityKey: string; venues?: string[] }>;
  markets: Array<Record<string, unknown>>;
}): string {
  return JSON.stringify({
    recordType: 'status',
    sessionId: 'discovery-session',
    venueId: '*',
    status: 'subscriptions_selected',
    observedAt: input.observedAt,
    details: {
      selectedMarkets: input.markets,
      groups: input.groups.map((group) => ({
        base: group.base,
        identityKey: group.identityKey,
        venues: group.venues ?? ['gateio', 'bitget'],
      })),
    },
  });
}

function writeJsonl(path: string, lines: string[]): void {
  writeFileSync(path, `${lines.join('\n')}\n`, 'utf8');
}

function insertTrades(
  database: DatabaseSync,
  venueId: string,
  symbol: string,
  side: 'buy' | 'sell' | null,
  count: number,
  at: number,
): void {
  const statement = database.prepare(
    `INSERT INTO public_trades(venue_id, exchange_symbol, aggressor_side, local_received_at)
     VALUES (?, ?, ?, ?)`,
  );
  for (let index = 0; index < count; index += 1) {
    statement.run(venueId, symbol, side, at + index);
  }
}

function insertEvent(
  database: DatabaseSync,
  input: {
    identityKey: string;
    base: string;
    buyVenueId: string;
    sellVenueId: string;
    at: number;
    netBps?: string;
    tradeEvidence?: 'BOTH_SIDES' | 'ONE_SIDE' | 'NONE' | 'UNKNOWN';
    buyBookAgeMs?: number;
    sellBookAgeMs?: number;
    pairSkewMs?: number;
    executableNotionalUsd?: string;
    dataSource?: string;
  },
): void {
  database
    .prepare(
      `INSERT INTO realtime_candidate_events(
         identity_key, base, buy_venue_id, buy_symbol, sell_venue_id, sell_symbol,
         detected_at, buy_book_age_ms, sell_book_age_ms, pair_skew_ms,
         executable_notional_usd, net_bps, identity_match_json, data_source, payload_json
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.identityKey,
      input.base,
      input.buyVenueId,
      `${input.base}/USDT`,
      input.sellVenueId,
      `${input.base}/USDT`,
      input.at,
      input.buyBookAgeMs ?? 100,
      input.sellBookAgeMs ?? 100,
      input.pairSkewMs ?? 100,
      input.executableNotionalUsd ?? '5',
      input.netBps ?? '10',
      JSON.stringify({ kind: 'same-asset', chain: 'ethereum', address: GATE_WALLET }),
      input.dataSource ?? 'websocket_l2',
      JSON.stringify({
        tradeEvidence: input.tradeEvidence ?? 'BOTH_SIDES',
        buyBids: [['1', '1']],
        buyAsks: [['1.01', '1']],
        sellBids: [['1.02', '1']],
        sellAsks: [['1.03', '1']],
      }),
    );
}

function insertEpisode(
  database: DatabaseSync,
  input: {
    identityKey: string;
    base: string;
    at: number;
    transient: boolean;
    state?: 'OPEN' | 'CLOSED' | 'UNKNOWN_DUE_TO_GAP';
    tradeEvidence?: 'BOTH_SIDES' | 'ONE_SIDE' | 'NONE' | 'UNKNOWN';
    reverse?: boolean;
  },
): void {
  database
    .prepare(
      `INSERT INTO realtime_spread_episodes(
         identity_key, base, state, transient, duration_ms, last_observed_at,
         trade_evidence, reverse_executable_seen, max_net_bps
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.identityKey,
      input.base,
      input.state ?? 'CLOSED',
      input.transient ? 1 : 0,
      input.transient ? 5_000 : 60_000,
      input.at,
      input.tradeEvidence ?? 'BOTH_SIDES',
      input.reverse ? 1 : 0,
      '10',
    );
}

function evidenceFixture(options: {
  base: string;
  identityKey: string;
  at: number;
  gateTrades?: number;
  bitgetTrades?: number;
  gateSellOnly?: boolean;
  unknownAggressor?: boolean;
  eventCount?: number;
  transient?: boolean;
  netBps?: string;
}): {
  jsonl: string;
  trades: Array<{ venueId: string; symbol: string; side: 'buy' | 'sell' | null; count: number }>;
  events: number;
} {
  const gateTrades = options.gateTrades ?? 8;
  const bitgetTrades = options.bitgetTrades ?? 8;
  return {
    jsonl: selectedRecord({
      observedAt: options.at,
      groups: [{ base: options.base, identityKey: options.identityKey }],
      markets: [
        market('gateio', options.base, {
          symbol: options.base === 'HOLD' ? 'HOLDSTATION/USDT' : `${options.base}/USDT`,
          identityKeys: [options.identityKey],
        }),
        market('bitget', options.base, {
          symbol: `${options.base}/USDT`,
          identityKeys: [options.identityKey],
        }),
      ],
    }),
    trades: [
      {
        venueId: 'gateio',
        symbol: options.base === 'HOLD' ? 'HOLDSTATION/USDT' : `${options.base}/USDT`,
        side: options.gateSellOnly ? 'sell' : null,
        count: gateTrades,
      },
      { venueId: 'bitget', symbol: `${options.base}/USDT`, side: 'buy', count: bitgetTrades },
    ],
    events: options.eventCount ?? 2,
  };
}

function buildFixture(input: {
  base: string;
  identityKey: string;
  at: number;
  gateTrades?: number;
  bitgetTrades?: number;
  gateSellOnly?: boolean;
  unknownAggressor?: boolean;
  eventCount?: number;
  transient?: boolean;
  netBps?: string;
  reverse?: boolean;
  episodeTradeEvidence?: 'BOTH_SIDES' | 'ONE_SIDE' | 'NONE' | 'UNKNOWN';
}): { database: DatabaseSync; jsonl: string } {
  const directory = tempDir();
  const dbPath = join(directory, 'discovery.sqlite');
  const jsonlPath = join(directory, 'discovery.jsonl');
  const database = createDatabase(dbPath);
  const fixture = evidenceFixture(input);
  writeJsonl(jsonlPath, [fixture.jsonl]);
  for (const trade of fixture.trades) {
    if (trade.side === null) {
      insertTrades(
        database,
        trade.venueId,
        trade.symbol,
        'buy',
        Math.ceil(trade.count / 2),
        input.at,
      );
      insertTrades(
        database,
        trade.venueId,
        trade.symbol,
        'sell',
        Math.floor(trade.count / 2),
        input.at,
      );
    } else {
      insertTrades(database, trade.venueId, trade.symbol, trade.side, trade.count, input.at);
    }
  }
  if (input.unknownAggressor) {
    insertTrades(database, 'gateio', `${input.base}/USDT`, null, 1, input.at);
  }
  for (let index = 0; index < fixture.events; index += 1) {
    insertEvent(database, {
      identityKey: input.identityKey,
      base: input.base,
      buyVenueId: index % 2 === 0 ? 'gateio' : 'bitget',
      sellVenueId: index % 2 === 0 ? 'bitget' : 'gateio',
      at: input.at + index,
      netBps: input.netBps ?? '10',
    });
  }
  insertEpisode(database, {
    identityKey: input.identityKey,
    base: input.base,
    at: input.at + 1,
    transient: input.transient ?? true,
    reverse: input.reverse ?? false,
    ...(input.episodeTradeEvidence === undefined
      ? {}
      : { tradeEvidence: input.episodeTradeEvidence }),
  });
  return { database, jsonl: jsonlPath };
}

describe('active candidate selection', () => {
  it('does not create a candidate from a group without a usable contract identity', () => {
    const directory = tempDir();
    const jsonlPath = join(directory, 'invalid.jsonl');
    writeJsonl(jsonlPath, [
      selectedRecord({
        observedAt: 500,
        groups: [{ base: 'FAKE', identityKey: 'ethereum:invalid-TWST-8701074-380' }],
        markets: [
          market('gateio', 'FAKE', { identityKeys: ['ethereum:invalid-TWST-8701074-380'] }),
          market('bitget', 'FAKE', { identityKeys: ['ethereum:invalid-TWST-8701074-380'] }),
        ],
      }),
      '{not valid json',
    ]);
    const parsed = parseDiscoverySelectionJsonl(jsonlPath);
    expect(parsed.groups.size).toBe(0);
    expect(parsed.malformedLines).toBe(1);
  });

  it('selects two distinct contracts with real activity and excludes missing/one-venue evidence', () => {
    const directory = tempDir();
    const dbPath = join(directory, 'multi.sqlite');
    const jsonlPath = join(directory, 'multi.jsonl');
    const database = createDatabase(dbPath);
    const at = 1_000_000;
    const wlfi = evidenceFixture({
      base: 'WLFI',
      identityKey: `ethereum:${GATE_WALLET}`,
      at,
      gateTrades: 12,
      bitgetTrades: 9,
    });
    const open = evidenceFixture({
      base: 'OPEN',
      identityKey: `bsc:${BITGET_WALLET}`,
      at: at + 1,
      gateTrades: 8,
      bitgetTrades: 7,
    });
    const hold = evidenceFixture({
      base: 'HOLD',
      identityKey: `bsc:0x3333333333333333333333333333333333333333`,
      at: at + 2,
      gateTrades: 0,
      bitgetTrades: 8,
    });
    const idol = evidenceFixture({
      base: 'IDOL',
      identityKey: `bsc:0x4444444444444444444444444444444444444444`,
      at: at + 3,
      gateTrades: 10,
      bitgetTrades: 10,
      eventCount: 0,
    });
    writeJsonl(jsonlPath, [wlfi.jsonl, open.jsonl, hold.jsonl, idol.jsonl]);
    for (const fixture of [wlfi, open, hold, idol]) {
      for (const trade of fixture.trades) {
        if (trade.count === 0) continue;
        if (trade.side === null) {
          insertTrades(
            database,
            trade.venueId,
            trade.symbol,
            'buy',
            Math.ceil(trade.count / 2),
            at,
          );
          insertTrades(
            database,
            trade.venueId,
            trade.symbol,
            'sell',
            Math.floor(trade.count / 2),
            at,
          );
        } else {
          insertTrades(database, trade.venueId, trade.symbol, trade.side, trade.count, at);
        }
      }
    }
    for (let index = 0; index < wlfi.events; index += 1) {
      insertEvent(database, {
        identityKey: `ethereum:${GATE_WALLET}`,
        base: 'WLFI',
        buyVenueId: 'gateio',
        sellVenueId: 'bitget',
        at: at + index,
      });
    }
    for (let index = 0; index < open.events; index += 1) {
      insertEvent(database, {
        identityKey: `bsc:${BITGET_WALLET}`,
        base: 'OPEN',
        buyVenueId: 'gateio',
        sellVenueId: 'bitget',
        at: at + 10 + index,
        netBps: '800',
      });
    }
    for (const [identityKey, base] of [
      [`ethereum:${GATE_WALLET}`, 'WLFI'],
      [`bsc:${BITGET_WALLET}`, 'OPEN'],
    ] as const) {
      insertEpisode(database, { identityKey, base, at: at + 5, transient: true });
    }
    for (const [identityKey, base] of [
      [`bsc:0x3333333333333333333333333333333333333333`, 'HOLD'],
      [`bsc:0x4444444444444444444444444444444444444444`, 'IDOL'],
    ] as const) {
      insertEpisode(database, { identityKey, base, at: at + 20, transient: true });
    }
    const report = buildActiveCandidateReport({
      database,
      discoveryDbPath: dbPath,
      discoveryJsonlPath: jsonlPath,
      jsonl: parseDiscoverySelectionJsonl(jsonlPath),
      options: { now: at + 30, lookbackMs: 300_000 },
    });
    expect(report.groupCount).toBe(4);
    expect(report.eligibleGroupCount).toBe(2);
    expect(report.groups.find((group) => group.base === 'HOLD')?.failures).toContain(
      'no_real_trades:gateio',
    );
    expect(report.groups.find((group) => group.base === 'IDOL')?.failures).toContain(
      'valid_dual_book_events_below_min',
    );
    const selection = buildActiveReplaySelectionFile({ report, limit: 2 });
    expect(selection.groups.map((group) => group.base)).toEqual(['WLFI', 'OPEN']);
    expect(selection.groups.every((group) => group.venues.length === 2)).toBe(true);
    database.close();
  });

  it('does not use spread magnitude as a ranking input', () => {
    const directory = tempDir();
    const dbPath = join(directory, 'spread.sqlite');
    const jsonlPath = join(directory, 'spread.jsonl');
    const database = createDatabase(dbPath);
    const at = 2_000_000;
    const small = evidenceFixture({
      base: 'AAA',
      identityKey: `ethereum:${GATE_WALLET}`,
      at,
      netBps: '8',
    });
    const huge = evidenceFixture({
      base: 'ZZZ',
      identityKey: `ethereum:${BITGET_WALLET}`,
      at,
      netBps: '9000',
    });
    writeJsonl(jsonlPath, [small.jsonl, huge.jsonl]);
    for (const fixture of [small, huge]) {
      for (const trade of fixture.trades) {
        insertTrades(database, trade.venueId, trade.symbol, 'buy', Math.ceil(trade.count / 2), at);
        insertTrades(
          database,
          trade.venueId,
          trade.symbol,
          'sell',
          Math.floor(trade.count / 2),
          at,
        );
      }
    }
    for (const [base, identityKey, netBps] of [
      ['AAA', `ethereum:${GATE_WALLET}`, '8'],
      ['ZZZ', `ethereum:${BITGET_WALLET}`, '9000'],
    ] as const) {
      insertEvent(database, { identityKey, base, buyVenueId: 'gateio', sellVenueId: 'bitget', at });
      insertEvent(database, {
        identityKey,
        base,
        buyVenueId: 'bitget',
        sellVenueId: 'gateio',
        at: at + 1,
        netBps,
      });
      insertEpisode(database, { identityKey, base, at: at + 2, transient: true });
      // The event helper uses the supplied net for both directions in this fixture.
      if (netBps === '8') {
        database
          .prepare('UPDATE realtime_candidate_events SET net_bps = ? WHERE identity_key = ?')
          .run('8', identityKey);
      }
    }
    const report = buildActiveCandidateReport({
      database,
      discoveryDbPath: dbPath,
      discoveryJsonlPath: jsonlPath,
      jsonl: parseDiscoverySelectionJsonl(jsonlPath),
      options: { now: at + 10, lookbackMs: 300_000 },
    });
    const aaa = report.groups.find((group) => group.base === 'AAA');
    const zzz = report.groups.find((group) => group.base === 'ZZZ');
    expect(aaa?.score).toBe(zzz?.score);
    expect(aaa?.l2.maxNetBps).toBe('8');
    expect(zzz?.l2.maxNetBps).toBe('9000');
    database.close();
  });

  it('rejects unknown aggressor coverage and persistent-only evidence', () => {
    const directory = tempDir();
    const dbPath = join(directory, 'bad.sqlite');
    const jsonlPath = join(directory, 'bad.jsonl');
    const database = createDatabase(dbPath);
    const at = 3_000_000;
    const fixture = evidenceFixture({
      base: 'BAD',
      identityKey: `ethereum:${GATE_WALLET}`,
      at,
      unknownAggressor: true,
      transient: false,
    });
    writeJsonl(jsonlPath, [fixture.jsonl]);
    for (const trade of fixture.trades) {
      insertTrades(database, trade.venueId, trade.symbol, 'buy', 4, at);
      insertTrades(database, trade.venueId, trade.symbol, 'sell', 4, at);
    }
    insertTrades(database, 'gateio', 'BAD/USDT', null, 1, at);
    for (let index = 0; index < 2; index += 1) {
      insertEvent(database, {
        identityKey: `ethereum:${GATE_WALLET}`,
        base: 'BAD',
        buyVenueId: 'gateio',
        sellVenueId: 'bitget',
        at,
      });
    }
    insertEpisode(database, {
      identityKey: `ethereum:${GATE_WALLET}`,
      base: 'BAD',
      at: at + 1,
      transient: false,
    });
    const report = buildActiveCandidateReport({
      database,
      discoveryDbPath: dbPath,
      discoveryJsonlPath: jsonlPath,
      jsonl: parseDiscoverySelectionJsonl(jsonlPath),
      options: { now: at + 2, lookbackMs: 300_000 },
    });
    expect(report.groups[0]?.failures).toEqual(
      expect.arrayContaining([
        'unknown_aggressor_ratio_above_max:gateio',
        'transient_episode_below_min',
      ]),
    );
    database.close();
  });

  it('keeps contract identities separate when symbols collide across chains', () => {
    const directory = tempDir();
    const dbPath = join(directory, 'identity.sqlite');
    const jsonlPath = join(directory, 'identity.jsonl');
    const database = createDatabase(dbPath);
    const at = 4_000_000;
    const eth = evidenceFixture({
      base: 'UP',
      identityKey: `ethereum:${GATE_WALLET}`,
      at,
    });
    const bsc = evidenceFixture({
      base: 'UP',
      identityKey: `bsc:${BITGET_WALLET}`,
      at,
    });
    writeJsonl(jsonlPath, [eth.jsonl, bsc.jsonl]);
    const report = buildActiveCandidateReport({
      database,
      discoveryDbPath: dbPath,
      discoveryJsonlPath: jsonlPath,
      jsonl: parseDiscoverySelectionJsonl(jsonlPath),
      options: { now: at + 10, lookbackMs: 300_000, minTradesPerVenue: 1 },
    });
    expect(report.groupCount).toBe(2);
    expect(new Set(report.groups.map((group) => group.identityKey)).size).toBe(2);
    database.close();
  });

  it('keeps reverse-zero candidates eligible when the reverse episode filter is disabled', () => {
    const at = 5_000_000;
    const { database, jsonl } = buildFixture({
      base: 'UP',
      identityKey: `ethereum:${GATE_WALLET}`,
      at,
    });
    const report = buildActiveCandidateReport({
      database,
      discoveryDbPath: jsonl,
      discoveryJsonlPath: jsonl,
      jsonl: parseDiscoverySelectionJsonl(jsonl),
      options: { now: at + 10, lookbackMs: 300_000 },
    });
    const group = report.groups[0];
    expect(report.options.minReverseExecutableEpisodes).toBe(0);
    expect(group?.episodes.reverseExecutableEpisodeCount).toBe(0);
    expect(group?.eligible).toBe(true);
    database.close();
  });

  it('requires reverse executable episodes rather than both-sides trade evidence when enabled', () => {
    const at = 6_000_000;
    const noReverse = buildFixture({
      base: 'NES',
      identityKey: `ethereum:${GATE_WALLET}`,
      at,
      reverse: false,
      episodeTradeEvidence: 'BOTH_SIDES',
    });
    const report = buildActiveCandidateReport({
      database: noReverse.database,
      discoveryDbPath: noReverse.jsonl,
      discoveryJsonlPath: noReverse.jsonl,
      jsonl: parseDiscoverySelectionJsonl(noReverse.jsonl),
      options: { now: at + 10, lookbackMs: 300_000, minReverseExecutableEpisodes: 1 },
    });
    const group = report.groups[0];
    expect(report.groupCount).toBe(1);
    expect(group?.episodes.bothSidesEpisodeCount).toBe(1);
    expect(group?.episodes.reverseExecutableEpisodeCount).toBe(0);
    expect(group?.eligible).toBe(false);
    expect(group?.failures).toContain('no_reverse_executable_episode');
    expect(buildActiveReplaySelectionFile({ report, limit: 2 }).groups).toEqual([]);
    noReverse.database.close();

    const reverse = buildFixture({
      base: 'WLFI',
      identityKey: `ethereum:${GATE_WALLET}`,
      at: at + 100,
      reverse: true,
      episodeTradeEvidence: 'ONE_SIDE',
    });
    const permissive = buildActiveCandidateReport({
      database: reverse.database,
      discoveryDbPath: reverse.jsonl,
      discoveryJsonlPath: reverse.jsonl,
      jsonl: parseDiscoverySelectionJsonl(reverse.jsonl),
      options: { now: at + 110, lookbackMs: 300_000, minReverseExecutableEpisodes: 1 },
    });
    const strict = buildActiveCandidateReport({
      database: reverse.database,
      discoveryDbPath: reverse.jsonl,
      discoveryJsonlPath: reverse.jsonl,
      jsonl: parseDiscoverySelectionJsonl(reverse.jsonl),
      options: { now: at + 110, lookbackMs: 300_000, minReverseExecutableEpisodes: 2 },
    });
    expect(permissive.groups[0]?.episodes.bothSidesEpisodeCount).toBe(0);
    expect(permissive.groups[0]?.episodes.reverseExecutableEpisodeCount).toBe(1);
    expect(permissive.groups[0]?.eligible).toBe(true);
    expect(strict.groupCount).toBe(1);
    expect(strict.eligibleGroupCount).toBe(0);
    expect(strict.groups[0]?.failures).toContain('no_reverse_executable_episode');
    reverse.database.close();
  });
});
