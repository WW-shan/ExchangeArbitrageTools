import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { PUBLIC_TRADE_CAPTURE_SCHEMA } from '../lib/public-trade-capture.js';
import { loadMakerQueueData } from '../lib/maker-queue.js';
import { REALTIME_CANDIDATE_SCHEMA } from '../lib/realtime-candidate-discovery.js';
import {
  exportReplayMarket,
  parseReplayEventRow,
  type ReplaySourceEventRow,
} from '../lib/replay-market-export.js';

const ADDRESS = '0x1111111111111111111111111111111111111111';
const IDENTITY_KEY = `ethereum:${ADDRESS}`;
const SESSION_ID = 'session-wlfi';
const DETECTED_AT = 1_700_000_002_000;

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'replay-market-export-'));
  directories.push(directory);
  return directory;
}

function book(bids: Array<[string, string]>, asks: Array<[string, string]>) {
  return { bids, asks };
}

function payload(
  input: {
    eventId?: string | undefined;
    detectedAt?: number | undefined;
    buyVenueId?: string | undefined;
    buySymbol?: string | undefined;
    sellVenueId?: string | undefined;
    sellSymbol?: string | undefined;
    buyReceivedAt?: number | undefined;
    sellReceivedAt?: number | undefined;
    identityAddress?: string | undefined;
    buyBook?: ReturnType<typeof book>;
    sellBook?: ReturnType<typeof book>;
  } = {},
): Record<string, unknown> {
  const detectedAt = input.detectedAt ?? DETECTED_AT;
  const buyVenueId = input.buyVenueId ?? 'gateio';
  const sellVenueId = input.sellVenueId ?? 'bitget';
  const buySymbol = input.buySymbol ?? 'WLFI/USDT';
  const sellSymbol = input.sellSymbol ?? 'WLFI/USDT';
  const buyReceivedAt = input.buyReceivedAt ?? detectedAt - 100;
  const sellReceivedAt = input.sellReceivedAt ?? detectedAt - 150;
  return {
    eventId: input.eventId ?? 'event-1',
    detectedAt,
    base: 'WLFI',
    identityKey: `ethereum:${input.identityAddress ?? ADDRESS}`,
    buyVenueId,
    buySymbol,
    sellVenueId,
    sellSymbol,
    buyReceivedAt,
    sellReceivedAt,
    buyBookAgeMs: 100,
    sellBookAgeMs: 150,
    pairSkewMs: Math.abs(buyReceivedAt - sellReceivedAt),
    requestedNotionalUsd: '5',
    executableNotionalUsd: '5',
    buyVwap: '0.01645',
    sellVwap: '0.01647',
    grossBps: '12',
    feeBps: '4.97',
    netBps: '7.03',
    pnlUsd: '0.0035',
    identityMatch: {
      kind: 'same-asset',
      chain: 'ethereum',
      address: input.identityAddress ?? ADDRESS,
    },
    transferVerdict: 'one-way',
    inventoryMode: 'inventory_only',
    buyBids: (input.buyBook ?? book([['0.0164', '1000']], [['0.01645', '1000']])).bids,
    buyAsks: (input.buyBook ?? book([['0.0164', '1000']], [['0.01645', '1000']])).asks,
    sellBids: (input.sellBook ?? book([['0.01646', '900']], [['0.0165', '900']])).bids,
    sellAsks: (input.sellBook ?? book([['0.01646', '900']], [['0.0165', '900']])).asks,
    dataSource: 'websocket_l2',
    researchOnly: true,
  };
}

function sourceRow(overrides: Partial<ReplaySourceEventRow> = {}): ReplaySourceEventRow {
  const detectedAt = overrides.detected_at ?? DETECTED_AT;
  const buyReceivedAt = overrides.buy_received_at ?? detectedAt - 100;
  const sellReceivedAt = overrides.sell_received_at ?? detectedAt - 150;
  return {
    id: 1,
    event_id: 'event-1',
    event_key: 'WLFI|gateio|bitget',
    session_id: SESSION_ID,
    detected_at: detectedAt,
    base: 'WLFI',
    identity_key: IDENTITY_KEY,
    buy_venue_id: 'gateio',
    buy_symbol: 'WLFI/USDT',
    sell_venue_id: 'bitget',
    sell_symbol: 'WLFI/USDT',
    buy_received_at: buyReceivedAt,
    sell_received_at: sellReceivedAt,
    buy_book_age_ms: 100,
    sell_book_age_ms: 150,
    pair_skew_ms: Math.abs(buyReceivedAt - sellReceivedAt),
    data_source: 'websocket_l2',
    payload_json: JSON.stringify(
      payload({
        detectedAt,
        buyReceivedAt,
        sellReceivedAt,
        eventId: overrides.event_id,
        buySymbol: overrides.buy_symbol,
        sellSymbol: overrides.sell_symbol,
        identityAddress: overrides.identity_key?.split(':')[1],
      }),
    ),
    ...overrides,
  };
}

function insertEvent(database: DatabaseSync, row: ReplaySourceEventRow): void {
  database
    .prepare(
      `INSERT INTO realtime_candidate_events(
        id, event_id, event_key, session_id, detected_at, base, identity_key,
        buy_venue_id, buy_symbol, sell_venue_id, sell_symbol, buy_received_at,
        sell_received_at, buy_book_age_ms, sell_book_age_ms, pair_skew_ms,
        requested_notional_usd, executable_notional_usd, gross_bps, fee_bps, net_bps,
        pnl_usd, identity_match_json, transfer_verdict, inventory_mode, buy_bids_json,
        buy_asks_json, sell_bids_json, sell_asks_json, data_source, payload_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      row.id,
      row.event_id,
      row.event_key,
      row.session_id,
      row.detected_at,
      row.base,
      row.identity_key,
      row.buy_venue_id,
      row.buy_symbol,
      row.sell_venue_id,
      row.sell_symbol,
      row.buy_received_at,
      row.sell_received_at,
      row.buy_book_age_ms,
      row.sell_book_age_ms,
      row.pair_skew_ms,
      '5',
      '5',
      '12',
      '4.97',
      '7.03',
      '0.0035',
      JSON.stringify({ kind: 'same-asset', chain: 'ethereum', address: ADDRESS }),
      'one-way',
      'inventory_only',
      JSON.stringify([['0.0164', '1000']]),
      JSON.stringify([['0.01645', '1000']]),
      JSON.stringify([['0.01646', '900']]),
      JSON.stringify([['0.0165', '900']]),
      row.data_source,
      row.payload_json,
      Date.now(),
    );
}

function createSourceDatabase(rows: ReplaySourceEventRow[]): { directory: string; path: string } {
  const directory = temporaryDirectory();
  const path = join(directory, 'source.sqlite');
  const database = new DatabaseSync(path);
  try {
    database.exec(REALTIME_CANDIDATE_SCHEMA);
    database.exec(PUBLIC_TRADE_CAPTURE_SCHEMA);
    for (const row of rows) insertEvent(database, row);
    database
      .prepare(
        `INSERT INTO public_trade_stream_events(
          id, session_id, venue_id, exchange_symbol, unified_symbol, event, observed_at, message, details_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        1,
        SESSION_ID,
        'gateio',
        'WLFI/USDT',
        'WLFI/USDT',
        'watch_started',
        DETECTED_AT - 5_000,
        'start',
        '{}',
      );
    database
      .prepare(
        `INSERT INTO public_trade_stream_events(
          id, session_id, venue_id, exchange_symbol, unified_symbol, event, observed_at, message, details_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        2,
        SESSION_ID,
        'bitget',
        'WLFI/USDT',
        'WLFI/USDT',
        'watch_started',
        DETECTED_AT - 5_000,
        'start',
        '{}',
      );
    database
      .prepare(
        `INSERT INTO public_trade_stream_events(
          id, session_id, venue_id, exchange_symbol, unified_symbol, event, observed_at, message, details_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        3,
        SESSION_ID,
        'kucoin',
        'WLFI/USDT',
        'WLFI/USDT',
        'watch_started',
        DETECTED_AT - 5_000,
        'start',
        '{}',
      );
    database
      .prepare(
        `INSERT INTO public_trade_stream_events(
          id, session_id, venue_id, exchange_symbol, unified_symbol, event, observed_at, message, details_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        4,
        SESSION_ID,
        'gateio',
        'EUL/USDT',
        'EUL/USDT',
        'watch_started',
        DETECTED_AT - 5_000,
        'start',
        '{}',
      );
    database
      .prepare(
        `INSERT INTO public_trade_stream_events(
          id, session_id, venue_id, exchange_symbol, unified_symbol, event, observed_at, message, details_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        5,
        SESSION_ID,
        'gateio',
        'WLFI/USDT',
        'WLFI/USDT',
        'session_finished',
        DETECTED_AT + 10_000,
        'stop',
        '{}',
      );
    for (const [index, venueId, price] of [
      [1, 'gateio', '0.01645'],
      [2, 'bitget', '0.01646'],
      [3, 'kucoin', '0.01647'],
    ] as const) {
      database
        .prepare(
          `INSERT INTO public_trades(
            id, trade_key, venue_id, exchange_symbol, unified_symbol, base, quote, venue_trade_id,
            exchange_timestamp, exchange_datetime, local_received_at, latency_ms, price, amount,
            cost, aggressor_side, taker_or_maker, trade_type, raw_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          index,
          `trade-${index}`,
          venueId,
          'WLFI/USDT',
          'WLFI/USDT',
          'WLFI',
          'USDT',
          `venue-trade-${index}`,
          DETECTED_AT,
          new Date(DETECTED_AT).toISOString(),
          DETECTED_AT + index,
          1,
          price,
          '10',
          '0.1645',
          'buy',
          'taker',
          'spot',
          JSON.stringify({ id: `venue-trade-${index}` }),
          Date.now(),
        );
    }
    database
      .prepare(
        `INSERT INTO public_trades(
          id, trade_key, venue_id, exchange_symbol, unified_symbol, base, quote, venue_trade_id,
          exchange_timestamp, exchange_datetime, local_received_at, latency_ms, price, amount,
          cost, aggressor_side, taker_or_maker, trade_type, raw_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        4,
        'trade-eul',
        'gateio',
        'EUL/USDT',
        'EUL/USDT',
        'EUL',
        'USDT',
        'venue-trade-eul',
        DETECTED_AT,
        new Date(DETECTED_AT).toISOString(),
        DETECTED_AT + 1,
        1,
        '1.00',
        '10',
        '10',
        'buy',
        'taker',
        'spot',
        '{}',
        Date.now(),
      );
  } finally {
    database.close();
  }
  return { directory, path };
}

describe('replay market export', () => {
  it('exports only real event-time L2 and same-session public trades with provenance', () => {
    const source = createSourceDatabase([sourceRow()]);
    const result = exportReplayMarket({
      sourceDbPath: source.path,
      outDir: join(source.directory, 'out'),
      base: 'WLFI',
      quote: 'USDT',
      venues: ['gateio', 'bitget'],
    });

    expect(result.manifest.dataMode).toBe('OBSERVED_EVENT_SUBSET');
    expect(result.manifest.continuousRecording).toBe(false);
    expect(result.manifest.counts).toMatchObject({
      sourceEventRows: 1,
      acceptedEvents: 1,
      excludedEvents: 0,
      ticksWritten: 2,
      publicTradesRead: 2,
      publicTradesWritten: 2,
      publicTradeStreamEventsWritten: 3,
    });
    expect(result.manifest.identity).toEqual({
      kind: 'same-asset',
      identityKey: IDENTITY_KEY,
      chain: 'ethereum',
      address: ADDRESS,
    });

    const ticks = new DatabaseSync(result.ticksDbPath, { readOnly: true });
    try {
      const rows = ticks
        .prepare(
          `SELECT venue_id, exchange_symbol, unified_symbol, received_at, source, bids_json, asks_json
           FROM tick_books ORDER BY venue_id`,
        )
        .all() as Array<Record<string, unknown>>;
      expect(rows).toHaveLength(2);
      expect(rows.map((row) => row.venue_id)).toEqual(['bitget', 'gateio']);
      expect(rows.every((row) => row.source === 'websocket')).toBe(true);
      expect(rows.every((row) => row.unified_symbol === 'WLFI/USDT')).toBe(true);
      const provenance = ticks
        .prepare(
          'SELECT tick_id, leg, source_event_id, source_table FROM replay_tick_provenance ORDER BY leg',
        )
        .all() as Array<Record<string, unknown>>;
      expect(provenance).toEqual([
        {
          tick_id: 'replay:event-1:buy',
          leg: 'buy',
          source_event_id: 'event-1',
          source_table: 'realtime_candidate_events',
        },
        {
          tick_id: 'replay:event-1:sell',
          leg: 'sell',
          source_event_id: 'event-1',
          source_table: 'realtime_candidate_events',
        },
      ]);
    } finally {
      ticks.close();
    }

    const trades = new DatabaseSync(result.tradesDbPath, { readOnly: true });
    try {
      expect(trades.prepare('SELECT COUNT(*) AS count FROM public_trades').get()).toEqual({
        count: 2,
      });
      expect(
        trades.prepare('SELECT DISTINCT venue_id FROM public_trades ORDER BY venue_id').all(),
      ).toEqual([{ venue_id: 'bitget' }, { venue_id: 'gateio' }]);
    } finally {
      trades.close();
    }

    const manifest = JSON.parse(readFileSync(result.manifestPath, 'utf8')) as Record<
      string,
      unknown
    >;
    expect(manifest.dataMode).toBe('OBSERVED_EVENT_SUBSET');
    expect(manifest.continuousRecording).toBe(false);
    expect((manifest.warnings as string[]).join(' ')).toContain('observed event subset');

    const queueData = loadMakerQueueData({
      ticksDbPath: result.ticksDbPath,
      tradesDbPath: result.tradesDbPath,
      venues: ['gateio', 'bitget'],
      symbols: ['WLFI/USDT'],
      maxBookDepth: 20,
    });
    expect(queueData.stats.replay?.dataMode).toBe('OBSERVED_EVENT_SUBSET');
    expect(queueData.stats.replay?.continuousRecording).toBe(false);
    expect(queueData.stats.tradeWsMarkets).toEqual(['bitget|WLFI/USDT', 'gateio|WLFI/USDT']);
  });

  it('rejects a different identity and an invalid book without inventing ticks', () => {
    const secondAddress = '0x2222222222222222222222222222222222222222';
    const source = createSourceDatabase([
      sourceRow(),
      sourceRow({
        id: 2,
        event_id: 'event-2',
        event_key: 'WLFI|gateio|bitget|bad-identity',
        detected_at: DETECTED_AT + 1_000,
        buy_received_at: DETECTED_AT + 900,
        sell_received_at: DETECTED_AT + 850,
        identity_key: `ethereum:${secondAddress}`,
        payload_json: JSON.stringify(
          payload({
            eventId: 'event-2',
            detectedAt: DETECTED_AT + 1_000,
            buyReceivedAt: DETECTED_AT + 900,
            sellReceivedAt: DETECTED_AT + 850,
            identityAddress: secondAddress,
          }),
        ),
      }),
    ]);
    const result = exportReplayMarket({
      sourceDbPath: source.path,
      outDir: join(source.directory, 'out'),
      base: 'WLFI',
      quote: 'USDT',
      venues: ['gateio', 'bitget'],
    });
    expect(result.manifest.counts.acceptedEvents).toBe(1);
    expect(result.manifest.counts.excludedEvents).toBe(1);
    expect(result.manifest.excluded[0]?.reason).toContain('identity');
  });

  it('does not fabricate zero trades when the source has no matching public trades', () => {
    const source = createSourceDatabase([]);
    const database = new DatabaseSync(source.path);
    try {
      database.exec('DELETE FROM public_trades');
      insertEvent(database, sourceRow());
    } finally {
      database.close();
    }
    const result = exportReplayMarket({
      sourceDbPath: source.path,
      outDir: join(source.directory, 'out'),
      base: 'WLFI',
      quote: 'USDT',
      venues: ['gateio', 'bitget'],
    });
    expect(result.manifest.counts.publicTradesWritten).toBe(0);
  });
});

describe('replay event validation', () => {
  it('rejects mismatched exchange symbols', () => {
    const row = sourceRow({ buy_symbol: 'OTHER/USDT' });
    expect(() =>
      parseReplayEventRow(row, {
        base: 'WLFI',
        quote: 'USDT',
        venues: ['gateio', 'bitget'],
        exchangeSymbols: { gateio: 'WLFI/USDT', bitget: 'WLFI/USDT' },
        maxPairSkewMs: 5_000,
      }),
    ).toThrow(/buy exchange symbol/);
  });
});
