import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import { Decimal, type MarketMetadata, type OrderBookSnapshot } from '@arb/core';
import {
  buildWsCaptureTargets,
  runWsCapture,
  WsTickStore,
  type WsCaptureAdapter,
  type WsTickMarket,
} from '../lib/ws-tick-capture.js';

function market(venueId: string, base = 'WARD'): WsTickMarket {
  return {
    venueId,
    exchangeSymbol: `${base}/USDT`,
    unifiedSymbol: `${base}/USDT`,
    base,
    quote: 'USDT',
  };
}

function snapshot(input: {
  venueId: string;
  fetchedAt: number;
  receivedAt?: number;
  ask?: string;
  exchangeTimestamp?: number;
  sequence?: number;
}): OrderBookSnapshot {
  return {
    venueId: input.venueId,
    exchangeSymbol: 'WARD/USDT',
    fetchedAt: input.fetchedAt,
    receivedAt: input.receivedAt ?? input.fetchedAt,
    ...(input.exchangeTimestamp !== undefined
      ? { exchangeTimestamp: input.exchangeTimestamp }
      : {}),
    ...(input.sequence !== undefined ? { sequence: input.sequence } : {}),
    asks: [{ price: new Decimal(input.ask ?? '1.20'), amount: new Decimal('100') }],
    bids: [{ price: new Decimal('1.10'), amount: new Decimal('100') }],
    source: 'websocket',
  };
}

function openStore(
  clock: () => number,
  coalesceMs = 250,
): {
  database: DatabaseSync;
  store: WsTickStore;
} {
  const database = new DatabaseSync(':memory:');
  const store = new WsTickStore({ database, coalesceMs, clock });
  return { database, store };
}

async function withCaptureWatchdog<T>(
  run: Promise<T>,
  controller: AbortController,
  timeoutMs = 1000,
): Promise<T> {
  try {
    return await Promise.race([
      run,
      new Promise<T>((_resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error('capture did not stop after opening its circuit')),
          timeoutMs,
        );
        timer.unref?.();
      }),
    ]);
  } finally {
    controller.abort();
    await run.catch(() => undefined);
  }
}

describe('WsTickStore', () => {
  it('coalesces each venue/symbol to one row per 250ms bucket and uses the latest book', () => {
    let now = 1000;
    const { database, store } = openStore(() => now);
    try {
      const gate = market('gateio');
      const bitget = market('bitget');
      store.recordBook(gate, snapshot({ venueId: 'gateio', fetchedAt: 1000, ask: '1.10' }));
      store.recordBook(gate, snapshot({ venueId: 'gateio', fetchedAt: 1010, ask: '1.20' }));
      store.recordBook(bitget, snapshot({ venueId: 'bitget', fetchedAt: 1020, ask: '1.30' }));

      expect(store.flushDue(1249)).toBe(0);
      now = 1250;
      expect(store.flushDue(1250)).toBe(2);

      const rows = database
        .prepare(
          `SELECT tick_id, venue_id, fetched_at, received_at, asks_json, source, created_at
           FROM tick_books ORDER BY venue_id`,
        )
        .all() as Array<Record<string, unknown>>;
      expect(rows).toHaveLength(2);
      expect(rows[0]!.tick_id).toBe(rows[1]!.tick_id);
      expect(rows[0]!.venue_id).toBe('bitget');
      expect(rows[1]!.venue_id).toBe('gateio');
      expect(rows[1]!.fetched_at).toBe(1010);
      expect(rows[1]!.received_at).toBe(1010);
      expect(rows[1]!.source).toBe('websocket');
      expect(rows[1]!.created_at).toBe(1250);
      expect(JSON.parse(String(rows[1]!.asks_json))[0][0]).toBe('1.2');

      store.recordBook(gate, snapshot({ venueId: 'gateio', fetchedAt: 1251, ask: '1.25' }));
      now = 1500;
      expect(store.flushDue(1500)).toBe(1);
      expect(
        (database.prepare('SELECT COUNT(*) AS count FROM tick_books').get() as { count: number })
          .count,
      ).toBe(3);
    } finally {
      store.close();
      database.close();
    }
  });

  it('creates the exact tick_books schema and never substitutes flush time for fetched_at', () => {
    let now = 5000;
    const { database, store } = openStore(() => now);
    try {
      const columns = (
        database.prepare('PRAGMA table_info(tick_books)').all() as Array<{
          name: string;
        }>
      ).map((column) => column.name);
      expect(columns).toEqual([
        'id',
        'tick_id',
        'venue_id',
        'exchange_symbol',
        'unified_symbol',
        'base',
        'quote',
        'fetched_at',
        'received_at',
        'exchange_timestamp',
        'sequence',
        'bids_json',
        'asks_json',
        'source',
        'latency_ms',
        'error',
        'created_at',
      ]);
      const indexes = database.prepare('PRAGMA index_list(tick_books)').all() as Array<{
        name: string;
      }>;
      expect(indexes.map((index) => index.name)).toEqual(
        expect.arrayContaining([
          'tick_books_unified_fetched_idx',
          'tick_books_venue_unified_fetched_idx',
        ]),
      );

      store.recordBook(
        market('gateio'),
        snapshot({
          venueId: 'gateio',
          fetchedAt: 1000,
          receivedAt: 1001,
          exchangeTimestamp: 990,
          sequence: 7,
        }),
      );
      now = 5000;
      expect(store.flushAll()).toBe(1);
      const row = database
        .prepare(
          `SELECT fetched_at, received_at, exchange_timestamp, sequence, source, latency_ms, created_at
           FROM tick_books WHERE error IS NULL`,
        )
        .get() as Record<string, unknown>;
      expect(row.fetched_at).toBe(1000);
      expect(row.received_at).toBe(1001);
      expect(row.exchange_timestamp).toBe(990);
      expect(row.sequence).toBe(7);
      expect(row.source).toBe('websocket');
      expect(row.latency_ms).toBe(11);
      expect(row.created_at).toBe(5000);
    } finally {
      store.close();
      database.close();
    }
  });

  it('records socket failures as error rows without fabricating a book', () => {
    let now = 2000;
    const { database, store } = openStore(() => now);
    try {
      store.recordError(market('bitget'), new Error('socket reset'));
      const row = database
        .prepare(
          `SELECT tick_id, venue_id, fetched_at, received_at, bids_json, asks_json, source,
                  exchange_timestamp, sequence, latency_ms, error
           FROM tick_books`,
        )
        .get() as Record<string, unknown>;
      expect(String(row.tick_id)).not.toBe('');
      expect(row.venue_id).toBe('bitget');
      expect(row.fetched_at).toBe(2000);
      expect(row.received_at).toBe(2000);
      expect(row.bids_json).toBeNull();
      expect(row.asks_json).toBeNull();
      expect(row.source).toBeNull();
      expect(row.exchange_timestamp).toBeNull();
      expect(row.sequence).toBeNull();
      expect(row.latency_ms).toBeNull();
      expect(String(row.error)).toContain('socket reset');
      const validCount = database
        .prepare(
          `SELECT COUNT(*) AS count FROM tick_books
           WHERE error IS NULL AND bids_json IS NOT NULL AND asks_json IS NOT NULL`,
        )
        .get() as { count: number };
      expect(validCount.count).toBe(0);
    } finally {
      store.close();
      database.close();
    }
  });
});

describe('WS capture orchestration', () => {
  it('selects canonical exchange symbols and reports missing bases', () => {
    const adapter: WsCaptureAdapter = {
      venueId: 'gateio',
      loadMarkets: async () => [],
    };
    const markets: MarketMetadata[] = [
      {
        venueId: 'gateio',
        exchangeSymbol: '1000PEPE/USDT',
        unifiedSymbol: 'PEPE/USDT',
        base: 'PEPE',
        quote: 'USDT',
        active: true,
        pricePrecision: 8,
        amountPrecision: 0,
      },
      {
        venueId: 'gateio',
        exchangeSymbol: 'WARD/USDT',
        unifiedSymbol: 'WARD/USDT',
        base: 'WARD',
        quote: 'USDT',
        active: false,
        pricePrecision: 8,
        amountPrecision: 2,
      },
    ];
    const resolved = buildWsCaptureTargets({
      venueId: 'gateio',
      markets,
      bases: ['PEPE', 'WARD'],
      quote: 'USDT',
      adapter,
    });
    expect(resolved.targets).toHaveLength(1);
    expect(resolved.targets[0]!.market.exchangeSymbol).toBe('1000PEPE/USDT');
    expect(resolved.missing.map((item) => item.unifiedSymbol)).toEqual(['WARD/USDT']);
  });

  it('uses only watchOrderBook, records a disconnect, and still captures a real book', async () => {
    let now = 3000;
    const { database, store } = openStore(() => now, 10);
    let watchCalls = 0;
    const fetchOrderBook = vi.fn(async () => {
      throw new Error('REST polling must not be used');
    });
    const adapter = {
      venueId: 'gateio',
      loadMarkets: async () => [],
      fetchOrderBook,
      watchOrderBook: async (
        _symbol: string,
        _depth: number,
        onBook: (book: OrderBookSnapshot) => void,
        signal?: AbortSignal,
      ) => {
        watchCalls += 1;
        if (watchCalls === 1) throw new Error('socket reset');
        onBook(snapshot({ venueId: 'gateio', fetchedAt: now }));
        await new Promise<void>((resolve) => {
          if (signal?.aborted) {
            resolve();
          } else {
            signal?.addEventListener('abort', () => resolve(), { once: true });
          }
        });
      },
    } satisfies WsCaptureAdapter & {
      fetchOrderBook: (symbol: string, depth: number) => Promise<never>;
    };
    const abortController = new AbortController();
    const runPromise = runWsCapture({
      targets: [{ market: market('gateio'), adapter }],
      store,
      depth: 5,
      durationMs: 0,
      signal: abortController.signal,
      clock: () => now,
      reconnectMinMs: 10,
      reconnectMaxMs: 10,
    });
    try {
      await vi.waitFor(() => expect(watchCalls).toBeGreaterThanOrEqual(2), { timeout: 2000 });
      abortController.abort();
      const summary = await runPromise;
      expect(summary.errorsWritten).toBe(1);
      expect(summary.booksWritten).toBeGreaterThanOrEqual(1);
      expect(fetchOrderBook).not.toHaveBeenCalled();
      const valid = database
        .prepare(
          `SELECT COUNT(*) AS count FROM tick_books
           WHERE error IS NULL AND bids_json IS NOT NULL AND asks_json IS NOT NULL`,
        )
        .get() as { count: number };
      const errors = database
        .prepare('SELECT COUNT(*) AS count FROM tick_books WHERE error IS NOT NULL')
        .get() as { count: number };
      expect(valid.count).toBeGreaterThanOrEqual(1);
      expect(errors.count).toBe(1);
    } finally {
      abortController.abort();
      await runPromise;
      store.close();
      database.close();
    }
  });

  it('opens the circuit on a permanent watch error instead of retrying forever', async () => {
    const { database, store } = openStore(() => 3000, 10);
    const adapter: WsCaptureAdapter = {
      venueId: 'gateio',
      loadMarkets: async () => [],
      watchOrderBook: async () => {
        throw new Error('AuthenticationError: invalid API key');
      },
    };
    try {
      const controller = new AbortController();
      const summary = await withCaptureWatchdog(
        runWsCapture({
          targets: [{ market: market('gateio'), adapter }],
          store,
          depth: 5,
          durationMs: 0,
          signal: controller.signal,
          reconnectMinMs: 10,
          reconnectMaxMs: 10,
          maxReconnectAttempts: 5,
        }),
        controller,
      );
      expect(summary.attempts).toBe(1);
      expect(summary.terminalFailures).toMatchObject([
        { venueId: 'gateio', reason: 'permanent_error', attempts: 1 },
      ]);
      const row = database
        .prepare('SELECT error FROM tick_books ORDER BY id DESC LIMIT 1')
        .get() as { error: string };
      expect(row.error).toContain('permanent_error');
    } finally {
      store.close();
      database.close();
    }
  });

  it('stops retrying after the consecutive retry ceiling and reports the terminal failure', async () => {
    const { database, store } = openStore(() => 3000, 10);
    let watchCalls = 0;
    const adapter: WsCaptureAdapter = {
      venueId: 'bitget',
      loadMarkets: async () => [],
      watchOrderBook: async () => {
        watchCalls += 1;
        throw new Error('socket reset');
      },
    };
    try {
      const controller = new AbortController();
      const summary = await withCaptureWatchdog(
        runWsCapture({
          targets: [{ market: market('bitget'), adapter }],
          store,
          depth: 5,
          durationMs: 0,
          signal: controller.signal,
          reconnectMinMs: 10,
          reconnectMaxMs: 10,
          maxReconnectAttempts: 3,
        }),
        controller,
      );
      expect(watchCalls).toBe(3);
      expect(summary.attempts).toBe(3);
      expect(summary.terminalFailures).toMatchObject([
        { venueId: 'bitget', reason: 'retry_exhausted', attempts: 3 },
      ]);
      const row = database
        .prepare('SELECT error FROM tick_books ORDER BY id DESC LIMIT 1')
        .get() as { error: string };
      expect(row.error).toContain('retry_exhausted');
    } finally {
      store.close();
      database.close();
    }
  });

  it('resets the consecutive failure count after a successful book update', async () => {
    const { database, store } = openStore(() => 3000, 10);
    let watchCalls = 0;
    const adapter: WsCaptureAdapter = {
      venueId: 'gateio',
      loadMarkets: async () => [],
      watchOrderBook: async (
        _symbol: string,
        _depth: number,
        onBook: (book: OrderBookSnapshot) => void,
        signal?: AbortSignal,
      ) => {
        watchCalls += 1;
        if (watchCalls === 1) throw new Error('socket reset');
        if (watchCalls === 2) {
          onBook(snapshot({ venueId: 'gateio', fetchedAt: 2999 }));
          throw new Error('socket reset after a book');
        }
        onBook(snapshot({ venueId: 'gateio', fetchedAt: 3000 }));
        await new Promise<void>((resolve) => {
          if (signal?.aborted) resolve();
          else signal?.addEventListener('abort', () => resolve(), { once: true });
        });
      },
    };
    const controller = new AbortController();
    try {
      const runPromise = runWsCapture({
        targets: [{ market: market('gateio'), adapter }],
        store,
        depth: 5,
        durationMs: 0,
        signal: controller.signal,
        reconnectMinMs: 10,
        reconnectMaxMs: 10,
        maxReconnectAttempts: 2,
      });
      await vi.waitFor(() => expect(watchCalls).toBeGreaterThanOrEqual(3), { timeout: 2000 });
      controller.abort();
      const summary = await runPromise;
      expect(summary.terminalFailures).toEqual([]);
      expect(summary.booksWritten).toBe(2);
    } finally {
      store.close();
      database.close();
    }
  });
});
