import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PublicTradeStore, type PublicTradeLike } from '../lib/public-trade-capture.js';
import {
  RealtimeTradeStreamManager,
  type ProTradeExchangeLike,
  type TradeStreamGroup,
} from '../lib/realtime-trade-stream.js';

const databases: DatabaseSync[] = [];
const managers: RealtimeTradeStreamManager[] = [];

afterEach(async () => {
  for (const manager of managers.splice(0)) await manager.close();
  for (const database of databases.splice(0)) database.close();
});

function group(venueId: string, symbols: readonly string[]): TradeStreamGroup {
  return {
    key: `identity-${symbols.join('-')}`,
    identityKey: 'bsc:0x1111111111111111111111111111111111111111',
    markets: symbols.map((exchangeSymbol) => ({
      venueId,
      exchangeSymbol,
      unifiedSymbol: exchangeSymbol,
      base: exchangeSymbol.split('/')[0]!,
      quote: 'USDT',
    })),
  };
}

function sampleTrade(id: string, timestamp = Date.now()): PublicTradeLike {
  return {
    id,
    timestamp,
    datetime: new Date(timestamp).toISOString(),
    side: 'buy',
    price: '1.25',
    amount: '2',
    takerOrMaker: 'taker',
    type: 'limit',
    info: { id, source: 'fixture' },
  };
}

function createHarness(
  exchangeFactory: ConstructorParameters<typeof RealtimeTradeStreamManager>[0]['exchangeFactory'],
) {
  const database = new DatabaseSync(':memory:');
  databases.push(database);
  const store = new PublicTradeStore({ database, sessionId: 'trade-session' });
  const manager = new RealtimeTradeStreamManager({
    database,
    store,
    ...(exchangeFactory === undefined ? {} : { exchangeFactory }),
    firstBatchTimeoutMs: 100,
    reconnectMinMs: 10,
    reconnectMaxMs: 20,
  });
  managers.push(manager);
  return { database, store, manager };
}

function queuedExchange() {
  const batches = new Map<string, PublicTradeLike[][]>();
  const waiters = new Map<string, (trades: PublicTradeLike[]) => void>();
  const unWatchTrades = vi.fn(async (symbol: string) => {
    waiters.get(symbol)?.([]);
    waiters.delete(symbol);
  });
  const exchange: ProTradeExchangeLike = {
    watchTrades: vi.fn(async (symbol: string) => {
      const queue = batches.get(symbol) ?? [];
      const next = queue.shift();
      if (next) return next;
      return await new Promise<PublicTradeLike[]>((resolve) => waiters.set(symbol, resolve));
    }),
    unWatchTrades,
    close: vi.fn(async () => undefined),
  };
  return { exchange, batches, waiters, unWatchTrades };
}

describe('realtime public trade stream', () => {
  it('syncs complete groups, persists WS trades, and unsubscribes rotated-out markets', async () => {
    const { exchange, batches, unWatchTrades } = queuedExchange();
    batches.set('AAA/USDT', [[sampleTrade('a-1')]]);
    batches.set('BBB/USDT', [[sampleTrade('b-1')]]);
    const { database, store, manager } = createHarness(async () => exchange);

    await manager.sync([group('gateio', ['AAA/USDT', 'BBB/USDT'])]);
    await vi.waitFor(() => expect(store.stats().tradesWritten).toBe(2), { timeout: 2_000 });
    const rows = database
      .prepare(
        `SELECT venue_id, exchange_symbol, unified_symbol, venue_trade_id,
                local_received_at, aggressor_side, price, amount
         FROM public_trades ORDER BY venue_trade_id`,
      )
      .all() as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      venue_id: 'gateio',
      exchange_symbol: 'AAA/USDT',
      venue_trade_id: 'a-1',
      aggressor_side: 'buy',
      price: '1.25',
      amount: '2',
    });
    expect(Number(rows[0]!.local_received_at)).toBeGreaterThan(0);

    const subscriptionsBefore = manager.report().subscriptionsStarted;
    const unchanged = await manager.sync([group('gateio', ['AAA/USDT', 'BBB/USDT'])]);
    expect(unchanged).toMatchObject({ startedMarkets: 0, stoppedMarkets: 0 });
    expect(unWatchTrades).not.toHaveBeenCalled();
    expect(manager.report().subscriptionsStarted).toBe(subscriptionsBefore);

    await manager.sync([group('gateio', ['AAA/USDT'])]);
    expect(unWatchTrades).toHaveBeenCalledWith('BBB/USDT');
    expect(manager.report().subscriptionsStarted).toBe(subscriptionsBefore);
    expect(manager.report().subscriptions.map((row) => row.exchangeSymbol)).toEqual(['AAA/USDT']);
  });

  it('reports unsupported streams as UNKNOWN rather than zero trades', async () => {
    const { database, store, manager } = createHarness(async () => undefined);
    await manager.sync([group('kucoin', ['AAA/USDT'])]);
    await vi.waitFor(
      () => {
        const row = database
          .prepare(`SELECT event FROM public_trade_stream_events WHERE event = 'ws_unsupported'`)
          .get();
        expect(row).toBeTruthy();
      },
      { timeout: 2_000 },
    );
    const report = manager.report();
    expect(report.unsupportedSubscriptions).toBe(1);
    expect(report.subscriptions[0]?.state).toBe('UNSUPPORTED');
    expect(report.unknownStreamGroups).toBe(1);
    expect(store.stats().tradesWritten).toBe(0);
  });

  it('records first-batch timeout as UNKNOWN and not as a quiet MISSING state', async () => {
    const { exchange } = queuedExchange();
    const { database, store, manager } = createHarness(async () => exchange);
    await manager.sync([group('bitget', ['AAA/USDT'])]);
    await vi.waitFor(
      () => {
        const row = database
          .prepare(
            `SELECT details_json FROM public_trade_stream_events WHERE event = 'first_batch_timeout_unverified'`,
          )
          .get() as { details_json: string } | undefined;
        expect(row).toBeTruthy();
        expect(JSON.parse(row!.details_json)).toMatchObject({ tradeEvidence: 'UNKNOWN' });
      },
      { timeout: 2_000 },
    );
    expect(manager.report().subscriptions[0]?.state).toBe('UNKNOWN');
    expect(store.stats().tradesWritten).toBe(0);
  });

  it('labels a connected but quiet stream ACTIVE_QUIET rather than UNKNOWN', async () => {
    const { exchange } = queuedExchange();
    exchange.clients = { ws: { isOpen: () => true, isConnected: true } };
    const { database, manager } = createHarness(async () => exchange);
    await manager.sync([group('gateio', ['AAA/USDT'])]);
    await vi.waitFor(
      () => {
        const row = database
          .prepare(
            `SELECT details_json FROM public_trade_stream_events
             WHERE event = 'first_batch_timeout_quiet'`,
          )
          .get() as { details_json: string } | undefined;
        expect(row).toBeTruthy();
        expect(JSON.parse(row!.details_json)).toMatchObject({
          streamState: 'ACTIVE_QUIET',
          tradeEvidence: 'MISSING_TRADE_EVIDENCE',
        });
      },
      { timeout: 2_000 },
    );
    expect(manager.report().subscriptions[0]?.state).toBe('ACTIVE_QUIET');
  });

  it('deduplicates reconnect replay by venue, symbol, and trade id', async () => {
    const { exchange, batches } = queuedExchange();
    batches.set('AAA/USDT', [[sampleTrade('same-id')], [sampleTrade('same-id')]]);
    const { database, store, manager } = createHarness(async () => exchange);
    await manager.sync([group('gateio', ['AAA/USDT'])]);
    await vi.waitFor(() => expect(store.stats().duplicates).toBe(1), { timeout: 2_000 });
    const count = database.prepare('SELECT COUNT(*) AS count FROM public_trades').get() as {
      count: number;
    };
    expect(count.count).toBe(1);
  });
});
