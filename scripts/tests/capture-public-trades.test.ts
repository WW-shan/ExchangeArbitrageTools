import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import {
  buildPublicTradeTargets,
  normalizePublicTrade,
  PublicTradeStore,
  runPublicTradeCapture,
  type PublicTradeCaptureAdapter,
  type PublicTradeLike,
  type PublicTradeMarket,
  type PublicTradeMarketMetadata,
} from '../lib/public-trade-capture.js';

function market(venueId: string, base = 'WARD'): PublicTradeMarket {
  return {
    venueId,
    exchangeSymbol: `${base}/USDT`,
    unifiedSymbol: `${base}/USDT`,
    base,
    quote: 'USDT',
  };
}

function sampleTrade(overrides: Partial<PublicTradeLike> = {}): PublicTradeLike {
  return {
    id: '1511643561876766720',
    timestamp: 1796129830807,
    datetime: '2026-12-01T12:57:10.807Z',
    side: 'sell',
    price: 61277.07,
    amount: 0.000022,
    cost: 1.34809554,
    takerOrMaker: 'taker',
    type: 'limit',
    info: {
      tradeId: '1511643561876766720',
      ts: '1796129830807',
      price: '61277.07',
      size: '0.000022',
      side: 'sell',
    },
    ...overrides,
  };
}

function openStore(database: DatabaseSync, sessionId = 'test-session', clock = () => 9000) {
  return new PublicTradeStore({ database, sessionId, clock });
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

describe('PublicTradeStore', () => {
  it('persists real public trade fields and raw exchange metadata', () => {
    const database = new DatabaseSync(':memory:');
    const store = openStore(database);
    try {
      const receivedAt = 1796129830930;
      const result = store.recordTrades(market('bitget'), [sampleTrade()], receivedAt);
      expect(result).toEqual({
        inserted: 1,
        duplicates: 0,
        rejected: 0,
        missingExchangeTimestamp: 0,
      });
      const row = database
        .prepare(
          `SELECT venue_id, exchange_symbol, unified_symbol, venue_trade_id,
                  exchange_timestamp, exchange_datetime, local_received_at, latency_ms,
                  price, amount, aggressor_side, taker_or_maker, trade_type, raw_json, created_at
           FROM public_trades`,
        )
        .get() as Record<string, unknown>;
      expect(row.venue_id).toBe('bitget');
      expect(row.exchange_symbol).toBe('WARD/USDT');
      expect(row.venue_trade_id).toBe('1511643561876766720');
      expect(row.exchange_timestamp).toBe(1796129830807);
      expect(row.exchange_datetime).toBe('2026-12-01T12:57:10.807Z');
      expect(row.local_received_at).toBe(receivedAt);
      expect(row.latency_ms).toBe(123);
      expect(row.price).toBe('61277.07');
      expect(row.amount).toBe('0.000022');
      expect(row.aggressor_side).toBe('sell');
      expect(row.taker_or_maker).toBe('taker');
      expect(row.trade_type).toBe('limit');
      expect(JSON.parse(String(row.raw_json))).toMatchObject({
        tradeId: '1511643561876766720',
        price: '61277.07',
        size: '0.000022',
      });
      expect(row.created_at).toBe(9000);
    } finally {
      database.close();
    }
  });

  it('deduplicates the same venue trade id within a batch and after reopening the database', () => {
    const directory = mkdtempSync(join(tmpdir(), 'public-trade-capture-'));
    const dbPath = join(directory, 'trades.sqlite');
    try {
      const firstDatabase = new DatabaseSync(dbPath);
      const firstStore = openStore(firstDatabase, 'first-session');
      const first = firstStore.recordTrades(
        market('gateio'),
        [sampleTrade({ id: '235912686' })],
        1796129831000,
      );
      const duplicate = firstStore.recordTrades(
        market('gateio'),
        [sampleTrade({ id: '235912686' })],
        1796129831100,
      );
      expect(first.inserted).toBe(1);
      expect(duplicate).toEqual({
        inserted: 0,
        duplicates: 1,
        rejected: 0,
        missingExchangeTimestamp: 0,
      });
      firstDatabase.close();

      const secondDatabase = new DatabaseSync(dbPath);
      const secondStore = openStore(secondDatabase, 'second-session');
      try {
        const afterRestart = secondStore.recordTrades(
          market('gateio'),
          [sampleTrade({ id: '235912686' })],
          1796129831200,
        );
        expect(afterRestart.inserted).toBe(0);
        expect(afterRestart.duplicates).toBe(1);
        const count = secondDatabase
          .prepare('SELECT COUNT(*) AS count FROM public_trades')
          .get() as { count: number };
        expect(count.count).toBe(1);
      } finally {
        secondDatabase.close();
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('rejects invalid trades without fabricating rows and records the rejection', () => {
    const database = new DatabaseSync(':memory:');
    const store = openStore(database);
    try {
      const result = store.recordTrades(
        market('gateio'),
        [
          sampleTrade({ id: '' }),
          sampleTrade({ id: 'bad-price', price: '0' }),
          sampleTrade({ id: 'bad-amount', amount: '-1' }),
        ],
        1796129832000,
      );
      expect(result).toEqual({
        inserted: 0,
        duplicates: 0,
        rejected: 3,
        missingExchangeTimestamp: 0,
      });
      const count = database.prepare('SELECT COUNT(*) AS count FROM public_trades').get() as {
        count: number;
      };
      expect(count.count).toBe(0);
      const event = database
        .prepare(
          `SELECT event, message, details_json
           FROM public_trade_stream_events WHERE event = 'trade_rejected'`,
        )
        .get() as Record<string, unknown>;
      expect(event.message).toContain('3 public trade');
      expect(JSON.parse(String(event.details_json))).toMatchObject({
        count: 3,
        reasons: expect.arrayContaining(['missing_trade_id', 'invalid_price', 'invalid_amount']),
      });
    } finally {
      database.close();
    }
  });

  it('keeps a trade without exchange timestamp but reports the gap', () => {
    const database = new DatabaseSync(':memory:');
    const store = openStore(database);
    try {
      const result = store.recordTrades(
        market('gateio'),
        [sampleTrade({ id: 'no-ts', timestamp: undefined, datetime: undefined })],
        1796129833000,
      );
      expect(result.inserted).toBe(1);
      expect(result.missingExchangeTimestamp).toBe(1);
      const row = database
        .prepare('SELECT exchange_timestamp, latency_ms FROM public_trades')
        .get() as Record<string, unknown>;
      expect(row.exchange_timestamp).toBeNull();
      expect(row.latency_ms).toBeNull();
    } finally {
      database.close();
    }
  });
});

describe('normalizePublicTrade', () => {
  it('derives aggressor side from CCXT public trade side and preserves exact decimals', () => {
    const result = normalizePublicTrade(sampleTrade(), market('gateio'), 1796129830807);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.trade.aggressorSide).toBe('sell');
    expect(result.trade.price).toBe('61277.07');
    expect(result.trade.amount).toBe('0.000022');
    expect(result.trade.tradeKey).toBe('gateio|WARD/USDT|1511643561876766720');
  });
});

describe('buildPublicTradeTargets', () => {
  it('selects canonical spot symbols and reports missing bases', () => {
    const adapter: PublicTradeCaptureAdapter = {
      venueId: 'gateio',
      loadMarkets: async () => [],
    };
    const markets: PublicTradeMarketMetadata[] = [
      {
        venueId: 'gateio',
        exchangeSymbol: '1000PEPE/USDT',
        unifiedSymbol: 'PEPE/USDT',
        base: 'PEPE',
        quote: 'USDT',
        active: true,
      },
      {
        venueId: 'gateio',
        exchangeSymbol: 'WARD/USDT',
        unifiedSymbol: 'WARD/USDT',
        base: 'WARD',
        quote: 'USDT',
        active: false,
      },
    ];
    const resolved = buildPublicTradeTargets({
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
});

describe('runPublicTradeCapture', () => {
  it('uses only watchTrades, deduplicates reconnect replays, and writes real trades', async () => {
    const database = new DatabaseSync(':memory:');
    const store = openStore(database, 'run-session');
    const now = 1796129830807;
    const fetchTrades = vi.fn(async () => {
      throw new Error('REST trade polling must not be used');
    });
    const adapter = {
      venueId: 'gateio',
      loadMarkets: async () => [],
      fetchTrades,
      watchTrades: async (
        _symbol: string,
        onTrades: (trades: readonly PublicTradeLike[], receivedAt: number) => void,
        signal?: AbortSignal,
      ) => {
        onTrades(
          [
            sampleTrade({ id: 'trade-a', timestamp: now }),
            sampleTrade({ id: 'trade-a', timestamp: now }),
            sampleTrade({ id: 'trade-b', timestamp: now, side: 'buy' }),
          ],
          now + 50,
        );
        await new Promise<void>((resolve) => {
          if (signal?.aborted) {
            resolve();
            return;
          }
          signal?.addEventListener('abort', () => resolve(), { once: true });
        });
      },
    } satisfies PublicTradeCaptureAdapter & {
      fetchTrades: () => Promise<never>;
    };
    const controller = new AbortController();
    const runPromise = runPublicTradeCapture({
      targets: [{ market: market('gateio'), adapter }],
      store,
      durationMs: 0,
      signal: controller.signal,
      clock: () => now,
      reconnectMinMs: 10,
      reconnectMaxMs: 10,
    });
    try {
      await vi.waitFor(() => expect(store.stats().tradesWritten).toBe(2), { timeout: 2000 });
      controller.abort();
      const summary = await runPromise;
      expect(summary.tradesWritten).toBe(2);
      expect(summary.duplicates).toBe(1);
      expect(summary.rejected).toBe(0);
      expect(fetchTrades).not.toHaveBeenCalled();
      const rows = database
        .prepare(
          `SELECT venue_trade_id, aggressor_side, local_received_at, latency_ms
           FROM public_trades ORDER BY venue_trade_id`,
        )
        .all() as Array<Record<string, unknown>>;
      expect(rows.map((row) => row.venue_trade_id)).toEqual(['trade-a', 'trade-b']);
      expect(rows[0]!.local_received_at).toBe(now + 50);
      expect(rows[0]!.latency_ms).toBe(50);
      expect(rows[1]!.aggressor_side).toBe('buy');
      const firstBatch = database
        .prepare(
          `SELECT COUNT(*) AS count FROM public_trade_stream_events
           WHERE event = 'first_batch' AND session_id = 'run-session'`,
        )
        .get() as { count: number };
      expect(firstBatch.count).toBe(1);
    } finally {
      controller.abort();
      await runPromise;
      database.close();
    }
  });

  it('records ws_unsupported and never fabricates trades when watchTrades is absent', async () => {
    const database = new DatabaseSync(':memory:');
    const store = openStore(database, 'unsupported-session');
    const adapter: PublicTradeCaptureAdapter = {
      venueId: 'gateio',
      loadMarkets: async () => [],
    };
    const summary = await runPublicTradeCapture({
      targets: [{ market: market('gateio'), adapter }],
      store,
      durationMs: 20,
      clock: () => 1796129830807,
    });
    try {
      expect(summary.tradesWritten).toBe(0);
      expect(summary.eventsWritten).toBe(1);
      const tradeCount = database.prepare('SELECT COUNT(*) AS count FROM public_trades').get() as {
        count: number;
      };
      expect(tradeCount.count).toBe(0);
      const event = database
        .prepare(`SELECT event, message FROM public_trade_stream_events`)
        .get() as Record<string, unknown>;
      expect(event.event).toBe('ws_unsupported');
      expect(event.message).toContain('watchTrades');
    } finally {
      database.close();
    }
  });

  it('opens the circuit on a permanent trade-stream error instead of retrying forever', async () => {
    const database = new DatabaseSync(':memory:');
    const store = openStore(database, 'permanent-session');
    let watchCalls = 0;
    const adapter: PublicTradeCaptureAdapter = {
      venueId: 'gateio',
      loadMarkets: async () => [],
      watchTrades: async () => {
        watchCalls += 1;
        throw new Error('PermissionDenied: read access revoked');
      },
    };
    try {
      const controller = new AbortController();
      const summary = await withCaptureWatchdog(
        runPublicTradeCapture({
          targets: [{ market: market('gateio'), adapter }],
          store,
          durationMs: 0,
          signal: controller.signal,
          reconnectMinMs: 10,
          reconnectMaxMs: 10,
          maxReconnectAttempts: 5,
        }),
        controller,
      );
      expect(watchCalls).toBe(1);
      expect(summary.attempts).toBe(1);
      expect(summary.terminalFailures).toMatchObject([
        { venueId: 'gateio', reason: 'permanent_error', attempts: 1 },
      ]);
      const event = database
        .prepare(
          `SELECT event, details_json FROM public_trade_stream_events
           WHERE event = 'stream_circuit_open'`,
        )
        .get() as Record<string, unknown>;
      expect(event.event).toBe('stream_circuit_open');
      expect(JSON.parse(String(event.details_json))).toMatchObject({
        reason: 'permanent_error',
      });
    } finally {
      database.close();
    }
  });

  it('stops a trade stream after the consecutive retry ceiling', async () => {
    const database = new DatabaseSync(':memory:');
    const store = openStore(database, 'retry-session');
    let watchCalls = 0;
    const adapter: PublicTradeCaptureAdapter = {
      venueId: 'bitget',
      loadMarkets: async () => [],
      watchTrades: async () => {
        watchCalls += 1;
        throw new Error('socket reset');
      },
    };
    try {
      const controller = new AbortController();
      const summary = await withCaptureWatchdog(
        runPublicTradeCapture({
          targets: [{ market: market('bitget'), adapter }],
          store,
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
    } finally {
      database.close();
    }
  });

  it('resets the consecutive failure count after a successful trade batch', async () => {
    const database = new DatabaseSync(':memory:');
    const store = openStore(database, 'reset-session');
    let watchCalls = 0;
    const adapter: PublicTradeCaptureAdapter = {
      venueId: 'gateio',
      loadMarkets: async () => [],
      watchTrades: async (
        _symbol: string,
        onTrades: (trades: readonly PublicTradeLike[], receivedAt: number) => void,
        signal?: AbortSignal,
      ) => {
        watchCalls += 1;
        if (watchCalls === 1) throw new Error('socket reset');
        if (watchCalls === 2) {
          onTrades([sampleTrade({ id: 'before-reset-error' })], 1796129830807);
          throw new Error('socket reset after a trade batch');
        }
        onTrades([sampleTrade({ id: 'after-reset' })], 1796129830807);
        await new Promise<void>((resolve) => {
          if (signal?.aborted) resolve();
          else signal?.addEventListener('abort', () => resolve(), { once: true });
        });
      },
    };
    const controller = new AbortController();
    try {
      const runPromise = runPublicTradeCapture({
        targets: [{ market: market('gateio'), adapter }],
        store,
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
      expect(summary.tradesWritten).toBe(2);
    } finally {
      database.close();
    }
  });
});
