import { describe, expect, it } from 'vitest';
import ccxt from 'ccxt';
import { Decimal } from 'decimal.js';
import {
  createCexAdapter,
  createCcxtAdapter,
  createPublicRuntime,
  type BalanceSnapshot,
  type OrderState,
  type TradeState,
} from '../src/index.js';

const credentials = { apiKey: 'key', secret: 'secret' };

function prototypeOf(exchange: unknown): Record<string, unknown> {
  return (exchange as { prototype: Record<string, unknown> }).prototype;
}

describe('CCXT post-only capability', () => {
  it('defaults to Gate and Bitget and requires explicit opt-in elsewhere', () => {
    const runtime = createPublicRuntime(10);

    const gate = createCexAdapter('gateio', runtime);
    expect(gate.capabilities.postOnly).toBe(true);
    expect(gate.capabilities.ioc).toBe(false);
    expect(gate.capabilities.fok).toBe(false);

    const bitget = createCexAdapter('bitget', runtime);
    expect(bitget.capabilities.postOnly).toBe(true);

    const binance = createCexAdapter('binance', runtime);
    expect(binance.capabilities.postOnly).toBe(false);

    const explicit = createCexAdapter('binance', runtime, { supportsPostOnly: true });
    expect(explicit.capabilities.postOnly).toBe(true);

    const disabled = createCexAdapter('gateio', runtime, { supportsPostOnly: false });
    expect(disabled.capabilities.postOnly).toBe(false);

    expect(createCexAdapter('hotcoin', runtime).capabilities.postOnly).toBe(false);
    expect(createCcxtAdapter('gateio', runtime).capabilities.postOnly).toBe(true);
    expect(createCcxtAdapter('bitget', runtime).capabilities.postOnly).toBe(true);
  });
});

describe('CCXT post-only orders', () => {
  it('passes the unified postOnly flag to CCXT createOrder', async () => {
    const prototype = prototypeOf(ccxt.gate);
    const originalCreateOrder = prototype.createOrder;
    let captured:
      | {
          params?: Record<string, unknown> | undefined;
          amount?: number | undefined;
          price?: number | undefined;
        }
      | undefined;

    prototype.createOrder = async (
      symbol: string,
      type: string,
      side: string,
      amount: number,
      price?: number,
      params?: Record<string, unknown>,
    ) => {
      captured = { params, amount, price };
      return {
        id: 'post-only-1',
        clientOrderId: params?.clientOrderId,
        symbol,
        side,
        type,
        price,
        amount,
        filled: 0,
        remaining: amount,
        status: 'open',
        info: {},
      };
    };

    try {
      const adapter = createCexAdapter('gateio', createPublicRuntime(10), {
        credentials,
        readOnly: false,
      });
      const order = await adapter.createOrder!(
        {
          symbol: 'BTC/USDT',
          side: 'buy',
          type: 'limit',
          amount: new Decimal('0.1'),
          price: new Decimal('50000'),
          timeInForce: 'GTC',
          postOnly: true,
          clientOrderId: 'post-only-client-1',
        },
        credentials,
      );

      expect(captured?.params).toMatchObject({
        clientOrderId: 'post-only-client-1',
        timeInForce: 'GTC',
        postOnly: true,
      });
      expect(captured?.amount).toBe('0.1');
      expect(captured?.price).toBe('50000');
      expect(order).toMatchObject({ venueOrderId: 'post-only-1', status: 'open' });
    } finally {
      prototype.createOrder = originalCreateOrder;
    }
  });

  it('does not downgrade a post-only rejection into a plain limit order', async () => {
    const prototype = prototypeOf(ccxt.gate);
    const originalCreateOrder = prototype.createOrder;
    let calls = 0;
    const seenParams: Array<Record<string, unknown> | undefined> = [];

    prototype.createOrder = async (
      _symbol: string,
      _type: string,
      _side: string,
      _amount: number,
      _price?: number,
      params?: Record<string, unknown>,
    ) => {
      calls += 1;
      seenParams.push(params);
      throw new ccxt.OrderImmediatelyFillable('post-only order would take liquidity');
    };

    try {
      const adapter = createCexAdapter('gateio', createPublicRuntime(10), {
        credentials,
        readOnly: false,
      });
      await expect(
        adapter.createOrder!(
          {
            symbol: 'BTC/USDT',
            side: 'buy',
            type: 'limit',
            amount: new Decimal('0.1'),
            price: new Decimal('50000'),
            postOnly: true,
            clientOrderId: 'post-only-client-2',
          },
          credentials,
        ),
      ).rejects.toThrow(/post-only/i);
      expect(calls).toBe(1);
      expect(seenParams[0]?.postOnly).toBe(true);
    } finally {
      prototype.createOrder = originalCreateOrder;
    }
  });

  it('rejects post-only when the venue is not configured for it', async () => {
    const adapter = createCexAdapter('binance', createPublicRuntime(10), {
      credentials,
      readOnly: false,
    });
    await expect(
      adapter.createOrder!(
        {
          symbol: 'BTC/USDT',
          side: 'buy',
          type: 'limit',
          amount: new Decimal('0.1'),
          price: new Decimal('50000'),
          postOnly: true,
          clientOrderId: 'post-only-client-3',
        },
        credentials,
      ),
    ).rejects.toThrow(/not enabled/);
  });
});

describe('CCXT public websocket recovery', () => {
  it('rebuilds the Pro client after a rate-limited order-book subscription', async () => {
    const proRegistry = (ccxt as unknown as { pro: Record<string, unknown> }).pro;
    const originalGatePro = proRegistry.gate;
    const instances: Array<{ closed: boolean }> = [];

    class RecoveringGatePro {
      readonly #index: number;
      closed = false;

      constructor() {
        this.#index = instances.length;
        instances.push(this);
      }

      async watchOrderBook(symbol: string): Promise<Record<string, unknown>> {
        if (this.#index === 0) {
          throw Object.assign(new Error('bitget watchOrderBook 429 Too Many Requests'), {
            response: { status: 429 },
          });
        }
        return {
          symbol,
          timestamp: Date.now(),
          nonce: 1,
          bids: [[100, 1]],
          asks: [[101, 1]],
        };
      }

      async close(): Promise<void> {
        this.closed = true;
      }
    }

    proRegistry.gate = RecoveringGatePro;
    try {
      const adapter = createCexAdapter('gateio', createPublicRuntime(10));
      const controller = new AbortController();

      await expect(
        adapter.watchOrderBook!('BTC/USDT', 5, () => undefined, controller.signal),
      ).rejects.toThrow(/429/);

      let books = 0;
      await adapter.watchOrderBook!(
        'BTC/USDT',
        5,
        () => {
          books += 1;
          controller.abort();
        },
        controller.signal,
      );

      expect(instances).toHaveLength(2);
      expect(instances[0]?.closed).toBe(true);
      expect(books).toBe(1);
    } finally {
      proRegistry.gate = originalGatePro;
    }
  });
});

describe('CCXT private websocket streams', () => {
  it('delivers normalized order, trade, and balance snapshots', async () => {
    const prototype = prototypeOf(ccxt.pro.gate);
    const originalWatchOrders = prototype.watchOrders;
    const originalWatchMyTrades = prototype.watchMyTrades;
    const originalWatchBalance = prototype.watchBalance;

    let orderWatchArgs: unknown[] = [];
    let tradeWatchArgs: unknown[] = [];
    let balanceWatchArgs: unknown[] = [];

    prototype.watchOrders = async (
      symbol?: string,
      since?: number,
      limit?: number,
      params?: Record<string, unknown>,
    ) => {
      orderWatchArgs = [symbol, since, limit, params];
      return [
        {
          id: 'order-1',
          clientOrderId: 'client-1',
          symbol: symbol ?? 'BTC/USDT',
          side: 'buy',
          type: 'limit',
          price: 100,
          amount: 1,
          filled: 0,
          remaining: 1,
          status: 'open',
          info: {},
        },
      ];
    };
    prototype.watchMyTrades = async (
      symbol?: string,
      since?: number,
      limit?: number,
      params?: Record<string, unknown>,
    ) => {
      tradeWatchArgs = [symbol, since, limit, params];
      return [
        {
          id: 'trade-1',
          order: 'order-1',
          symbol: symbol ?? 'BTC/USDT',
          side: 'buy',
          type: 'limit',
          price: 100,
          amount: 1,
          cost: 100,
          fee: { cost: 0.1, currency: 'USDT' },
          takerOrMaker: 'maker',
          timestamp: 1_700_000_000_000,
          info: {},
        },
      ];
    };
    prototype.watchBalance = async (params?: Record<string, unknown>) => {
      balanceWatchArgs = [params];
      return {
        USDT: { free: 10, used: 2, total: 12 },
        info: {},
      };
    };

    try {
      const adapter = createCexAdapter('gateio', createPublicRuntime(10), {
        credentials,
        readOnly: false,
      });

      const orderController = new AbortController();
      let orders: OrderState[] = [];
      await adapter.watchOrders!(
        'BTC/USDT',
        { params: { channel: 'orders' } },
        (batch) => {
          orders = batch;
          orderController.abort();
        },
        orderController.signal,
      );
      expect(orderWatchArgs).toEqual(['BTC/USDT', undefined, undefined, { channel: 'orders' }]);
      expect(orders[0]).toMatchObject({
        venueOrderId: 'order-1',
        clientOrderId: 'client-1',
        symbol: 'BTC/USDT',
        status: 'open',
      });
      expect(orders[0]?.amount.toFixed()).toBe('1');

      const tradeController = new AbortController();
      let trades: TradeState[] = [];
      await adapter.watchMyTrades!(
        'BTC/USDT',
        { params: { channel: 'trades' } },
        (batch) => {
          trades = batch;
          tradeController.abort();
        },
        tradeController.signal,
      );
      expect(tradeWatchArgs).toEqual(['BTC/USDT', undefined, undefined, { channel: 'trades' }]);
      expect(trades[0]).toMatchObject({
        venueTradeId: 'trade-1',
        orderId: 'order-1',
        venueOrderId: 'order-1',
        symbol: 'BTC/USDT',
        feeCurrency: 'USDT',
        takerOrMaker: 'maker',
      });
      expect(trades[0]?.price.toFixed()).toBe('100');
      expect(trades[0]?.fee?.toFixed()).toBe('0.1');

      const balanceController = new AbortController();
      let balances: BalanceSnapshot[] = [];
      await adapter.watchBalance!(
        undefined,
        { params: { type: 'spot' } },
        (batch) => {
          balances = batch;
          balanceController.abort();
        },
        balanceController.signal,
      );
      expect(balanceWatchArgs).toEqual([{ type: 'spot' }]);
      const usdt = balances.find((balance) => balance.currency === 'USDT');
      expect(usdt?.free.toFixed()).toBe('10');
      expect(usdt?.used.toFixed()).toBe('2');
      expect(usdt?.total.toFixed()).toBe('12');
    } finally {
      prototype.watchOrders = originalWatchOrders;
      prototype.watchMyTrades = originalWatchMyTrades;
      prototype.watchBalance = originalWatchBalance;
    }
  });

  it('propagates private stream errors to the caller', async () => {
    const prototype = prototypeOf(ccxt.pro.gate);
    const originalWatchOrders = prototype.watchOrders;

    prototype.watchOrders = async () => {
      throw new Error('private socket closed');
    };

    try {
      const adapter = createCexAdapter('gateio', createPublicRuntime(10), {
        credentials,
        readOnly: false,
      });
      await expect(adapter.watchOrders!('BTC/USDT', {}, () => {})).rejects.toThrow(
        'private socket closed',
      );
    } finally {
      prototype.watchOrders = originalWatchOrders;
    }
  });
});
