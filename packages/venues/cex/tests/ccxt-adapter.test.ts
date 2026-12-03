import { describe, expect, it } from 'vitest';
import ccxt, { type Currencies, type Exchange } from 'ccxt';
import { Decimal } from 'decimal.js';
import {
  classifyCcxtFailure,
  createCcxtAdapter,
  createPublicRuntime,
  extractOrderFee,
  isCcxtShutdownError,
  normalizeCurrencyNetwork,
  normalizeExchangeTimestamp,
  normalizeTransferCurrency,
  transactionIdsMatch,
  parseRetryAfterMs,
  resolveCcxtExchangeId,
  stepFromCcxt,
} from '../src/index.js';

describe('CCXT adapter construction', () => {
  it('maps Gate.io to the correct CCXT exchange class', () => {
    expect(resolveCcxtExchangeId('gateio')).toBe('gate');
    const adapter = createCcxtAdapter('gateio', createPublicRuntime(1));
    expect(adapter.venueId).toBe('gateio');
    expect(adapter.tier).toBe('S');
    expect(adapter.capabilities.createOrder).toBe(false);
  });

  it('rejects unknown CCXT exchange ids', () => {
    expect(() => createCcxtAdapter('not_an_exchange', createPublicRuntime(1))).toThrow(
      /unknown CCXT/,
    );
  });

  it('extracts a Gate fee and its asset from raw order info', () => {
    const fee = extractOrderFee({
      info: {
        fee: '1.11573',
        fee_currency: 'WARD',
      },
    });
    expect(fee).toMatchObject({ currency: 'WARD', source: 'info.fee' });
    expect(fee?.cost.toFixed()).toBe('1.11573');
  });

  it('extracts a Bitget feeDetail without double counting newFees', () => {
    const fee = extractOrderFee({
      info: {
        feeDetail: JSON.stringify({
          newFees: { r: -0.00833986614, t: -0.00833986614 },
          USDT: { feeCoinCode: 'USDT', totalFee: -0.00833986614 },
        }),
      },
    });
    expect(fee).toMatchObject({ currency: 'USDT', source: 'info.feeDetail' });
    expect(fee?.cost.toFixed()).toBe('0.00833986614');
  });

  it('accepts tick sizes as well as decimal precision digit counts', () => {
    expect(stepFromCcxt(0.01)?.toFixed()).toBe('0.01');
    expect(stepFromCcxt(0.0001)?.toFixed()).toBe('0.0001');
    expect(stepFromCcxt(2)?.toFixed()).toBe('0.01');
    expect(stepFromCcxt(1, ccxt.TICK_SIZE)?.toFixed()).toBe('1');
    expect(stepFromCcxt('1', ccxt.TICK_SIZE)?.toFixed()).toBe('1');
    expect(stepFromCcxt(0.0001, ccxt.TICK_SIZE)?.toFixed()).toBe('0.0001');
    expect(stepFromCcxt(undefined)).toBeUndefined();
    expect(stepFromCcxt('2')?.toFixed()).toBe('0.01');
    expect(stepFromCcxt('0.01')?.toFixed()).toBe('0.01');
    expect(stepFromCcxt(31)).toBeUndefined();
    expect(stepFromCcxt('31')).toBeUndefined();
    expect(stepFromCcxt('-0.01')).toBeUndefined();
    expect(stepFromCcxt('0')).toBeUndefined();
  });

  it('normalizes BSC network aliases to one identity', () => {
    expect(normalizeCurrencyNetwork('BSC')).toBe('BSC');
    expect(normalizeCurrencyNetwork('BEP20')).toBe('BSC');
    expect(normalizeCurrencyNetwork('BNB Smart Chain (BEP20)')).toBe('BSC');
    expect(normalizeCurrencyNetwork('BNB Smart Chain')).toBe('BSC');
    expect(normalizeCurrencyNetwork('ERC20')).toBe('ERC20');
  });

  it('matches EVM transaction hashes case-insensitively', () => {
    const lower = '0x' + 'ab'.repeat(32);
    expect(transactionIdsMatch(lower, lower.toUpperCase())).toBe(true);
    expect(transactionIdsMatch(lower, lower.slice(2))).toBe(true);
    expect(transactionIdsMatch('12345', '12345')).toBe(true);
    expect(transactionIdsMatch('12345', '12346')).toBe(false);
    expect(transactionIdsMatch(undefined, lower)).toBe(false);
    expect(normalizeTransferCurrency('USDT(TRC20)')).toBe('USDT');
  });

  it('normalizes exchange timestamps from seconds, microseconds, and nanoseconds', () => {
    const ms = 1_700_000_000_000;
    expect(normalizeExchangeTimestamp(1_700_000_000)).toBe(ms);
    expect(normalizeExchangeTimestamp(ms)).toBe(ms);
    expect(normalizeExchangeTimestamp(1_700_000_000_000_000)).toBe(ms);
    expect(normalizeExchangeTimestamp(1_700_000_000_000_000_000)).toBe(ms);
  });

  it('keeps IOC and FOK disabled until the venue capability is verified', () => {
    const conservative = createCcxtAdapter('gateio', createPublicRuntime(1));
    expect(conservative.capabilities.ioc).toBe(false);
    expect(conservative.capabilities.fok).toBe(false);

    const verified = createCcxtAdapter('gateio', createPublicRuntime(1), {
      supportsIoc: true,
      supportsFok: false,
    });
    expect(verified.capabilities.ioc).toBe(true);
    expect(verified.capabilities.fok).toBe(false);
  });

  it('uses an explicit request timeout for slow public venues such as WEEX', () => {
    const adapter = createCcxtAdapter('weex', createPublicRuntime(1), { timeoutMs: 60_000 });
    expect((adapter as unknown as { requestTimeoutMs?: number }).requestTimeoutMs).toBe(60_000);
    expect(() => createCcxtAdapter('weex', createPublicRuntime(1), { timeoutMs: 999 })).toThrow(
      /timeoutMs/,
    );
  });

  it('extracts contract identity from CCXT network raw info', async () => {
    const gatePrototype = (ccxt.gate as unknown as { prototype: Record<string, unknown> })
      .prototype;
    const bitgetPrototype = (ccxt.bitget as unknown as { prototype: Record<string, unknown> })
      .prototype;
    const weexPrototype = (ccxt.weex as unknown as { prototype: Record<string, unknown> })
      .prototype;
    const originalGate = gatePrototype.fetchCurrencies;
    const originalBitget = bitgetPrototype.fetchCurrencies;
    const originalWeex = weexPrototype.fetchCurrencies;
    gatePrototype.fetchCurrencies = async () => ({
      RAVE: {
        code: 'RAVE',
        networks: {
          ERC20: {
            network: 'ERC20',
            deposit: false,
            withdraw: true,
            info: { addr: '0x17205fab260a7a6383a81452ce6315a39370db97' },
          },
        },
      },
    });
    bitgetPrototype.fetchCurrencies = async () => ({
      RAVE: {
        code: 'RAVE',
        networks: {
          ERC20: {
            network: 'ERC20',
            deposit: false,
            withdraw: true,
            info: { contractAddress: '0x17205fab260a7a6383a81452ce6315a39370db97' },
          },
        },
      },
    });
    weexPrototype.fetchCurrencies = async () => ({
      RAVE: {
        code: 'RAVE',
        networks: {
          ERC20: {
            network: 'ERC20',
            deposit: true,
            withdraw: true,
            info: { contractAddress: '0x17205fab260a7a6383a81452ce6315a39370db97' },
          },
        },
      },
    });
    try {
      for (const venue of ['gateio', 'bitget', 'weex']) {
        const adapter = createCcxtAdapter(venue, createPublicRuntime(1));
        const currencies = await adapter.fetchCurrencies!();
        expect(currencies[0]?.networks[0]?.address).toBe(
          '0x17205fab260a7a6383a81452ce6315a39370db97',
        );
      }
    } finally {
      gatePrototype.fetchCurrencies = originalGate;
      bitgetPrototype.fetchCurrencies = originalBitget;
      weexPrototype.fetchCurrencies = originalWeex;
    }
  });

  it('fetches and normalizes open orders for a symbol', async () => {
    const prototype = (ccxt.gate as unknown as { prototype: Record<string, unknown> }).prototype;
    const original = prototype.fetchOpenOrders;
    prototype.fetchOpenOrders = async (symbol: string) => [
      {
        id: 'order-1',
        clientOrderId: 'batch-1',
        symbol,
        side: 'buy',
        type: 'limit',
        price: 2.5,
        amount: 10,
        filled: 0,
        remaining: 10,
        status: 'open',
      },
    ];
    try {
      const adapter = createCcxtAdapter('gateio', createPublicRuntime(1), {
        credentials: { apiKey: 'key', secret: 'secret' },
        readOnly: false,
      });
      expect(adapter.capabilities.openOrders).toBe(true);
      const orders = await adapter.fetchOpenOrders!(
        { symbol: 'CAKE/USDT' },
        {
          apiKey: 'key',
          secret: 'secret',
        },
      );
      expect(orders).toHaveLength(1);
      expect(orders[0]).toMatchObject({
        venueOrderId: 'order-1',
        clientOrderId: 'batch-1',
        symbol: 'CAKE/USDT',
        side: 'buy',
        status: 'open',
      });
      expect(orders[0]?.amount.toFixed()).toBe('10');
    } finally {
      prototype.fetchOpenOrders = original;
    }
  });

  it('resolves a Bitget create response that only contains an order id', async () => {
    const credentials = { apiKey: 'key', secret: 'secret' };
    const prototype = (ccxt.bitget as unknown as { prototype: Record<string, unknown> }).prototype;
    const originalCreate = prototype.createOrder;
    const originalFetch = prototype.fetchOrder;
    let fetchCalls = 0;
    prototype.createOrder = async (symbol: string, type: string, side: string) => ({
      id: 'bitget-order-1',
      symbol,
      type,
      side,
      info: { orderId: 'bitget-order-1', clientOid: 'client-1' },
    });
    prototype.fetchOrder = async (id: string, symbol: string) => {
      fetchCalls += 1;
      return {
        id,
        clientOrderId: 'client-1',
        symbol,
        side: 'sell',
        type: 'limit',
        price: 0.0053,
        amount: 1211.79,
        filled: 1211.79,
        remaining: 0,
        status: 'closed',
        average: 0.0053295157,
        fee: { cost: 0.00645825386, currency: 'USDT' },
        info: { orderId: id, status: 'filled' },
      };
    };
    try {
      const adapter = createCcxtAdapter('bitget', createPublicRuntime(10), {
        credentials,
        readOnly: false,
        supportsFok: true,
      });
      const order = await adapter.createOrder!(
        {
          symbol: 'WARD/USDT',
          side: 'sell',
          type: 'limit',
          amount: new Decimal('1211.79'),
          price: new Decimal('0.0053'),
          timeInForce: 'FOK',
          clientOrderId: 'client-1',
        },
        credentials,
      );
      expect(fetchCalls).toBe(1);
      expect(order).toMatchObject({
        venueOrderId: 'bitget-order-1',
        clientOrderId: 'client-1',
        status: 'closed',
      });
      expect(order.amount.toFixed()).toBe('1211.79');
      expect(order.filled.toFixed()).toBe('1211.79');
      expect(order.averagePrice?.toFixed()).toBe('0.0053295157');
      expect(order.fee?.toFixed()).toBe('0.00645825386');
      expect(order.feeCurrency).toBe('USDT');
      expect(order.raw).toMatchObject({ info: { orderId: 'bitget-order-1', status: 'filled' } });
    } finally {
      prototype.createOrder = originalCreate;
      prototype.fetchOrder = originalFetch;
    }
  });

  it('keeps the requested amount when Bitget lookup is still incomplete', async () => {
    const credentials = { apiKey: 'key', secret: 'secret' };
    const prototype = (ccxt.bitget as unknown as { prototype: Record<string, unknown> }).prototype;
    const originalCreate = prototype.createOrder;
    const originalFetch = prototype.fetchOrder;
    prototype.createOrder = async (symbol: string, type: string, side: string) => ({
      id: 'bitget-order-2',
      symbol,
      type,
      side,
    });
    prototype.fetchOrder = async (id: string, symbol: string) => ({
      id,
      symbol,
      side: 'sell',
      type: 'limit',
    });
    try {
      const adapter = createCcxtAdapter('bitget', createPublicRuntime(10), {
        credentials,
        readOnly: false,
        supportsFok: true,
      });
      const order = await adapter.createOrder!(
        {
          symbol: 'WARD/USDT',
          side: 'sell',
          type: 'limit',
          amount: new Decimal('10'),
          price: new Decimal('0.5'),
          timeInForce: 'FOK',
          clientOrderId: 'client-2',
        },
        credentials,
      );
      expect(order.status).toBe('unknown');
      expect(order.amount.toFixed()).toBe('10');
      expect(order.remaining.toFixed()).toBe('10');
      expect(order.price?.toFixed()).toBe('0.5');
    } finally {
      prototype.createOrder = originalCreate;
      prototype.fetchOrder = originalFetch;
    }
  });

  it('parses Retry-After from seconds, milliseconds, and HTTP dates', () => {
    expect(parseRetryAfterMs({ response: { headers: { 'retry-after': '7' } } })).toBe(7000);
    expect(parseRetryAfterMs({ retryAfter: 2 })).toBe(2000);
    expect(parseRetryAfterMs({ retryAfter: 1500 })).toBe(1500);
    expect(
      parseRetryAfterMs(
        { response: { headers: { 'Retry-After': 'Wed, 21 Oct 2026 07:28:00 GMT' } } },
        Date.parse('Wed, 21 Oct 2026 07:27:50 GMT'),
      ),
    ).toBe(10_000);
    expect(parseRetryAfterMs(new Error('please retry after 3 seconds'))).toBe(3000);
  });

  it('classifies 403 permission failures as non-retryable', () => {
    const failure = classifyCcxtFailure(
      Object.assign(new Error('Forbidden'), { response: { status: 403 } }),
    );
    expect(failure.permissionDenied).toBe(true);
    expect(failure.rateLimited).toBe(false);
    expect(failure.transient).toBe(false);
  });

  it('reads Gate account identity and whitelists without exposing raw values', async () => {
    const credentials = { apiKey: 'key', secret: 'secret' };
    const prototype = (ccxt.gate as unknown as { prototype: Record<string, unknown> }).prototype;
    const original = prototype.privateAccountGetDetail;
    prototype.privateAccountGetDetail = async () => ({
      user_id: 10406147,
      ip_whitelist: ['203.0.113.7', '198.51.100.9'],
      currency_pairs: ['LIGHT_USDT', 'TBK_USDT'],
      key: { mode: 1 },
    });
    try {
      const adapter = createCcxtAdapter('gateio', createPublicRuntime(1), {
        credentials,
        readOnly: true,
      });
      const status = await adapter.fetchAccountStatus!(
        { requiredPairs: ['LIGHT/USDT', 'TBK/USDT'] },
        credentials,
      );
      expect(status.authenticated).toBe(true);
      expect(status.accountMode).toBe('classic');
      expect(status.accountIdHash).toMatch(/^sha256:/);
      expect(status.ipWhitelist).toMatchObject({
        supported: true,
        present: true,
        count: 2,
        currentIpAccepted: true,
      });
      expect(status.pairWhitelist?.requiredPairsAllowed).toBe(true);
      expect(status.capabilities.trading).toBe('unknown');
      expect(status.capabilities.withdrawal).toBe('unknown');
      expect(JSON.stringify(status)).not.toContain('203.0.113.7');
    } finally {
      prototype.privateAccountGetDetail = original;
    }
  });

  it('does not treat a missing Gate IP whitelist field as an empty list', async () => {
    const credentials = { apiKey: 'key', secret: 'secret' };
    const prototype = (ccxt.gate as unknown as { prototype: Record<string, unknown> }).prototype;
    const original = prototype.privateAccountGetDetail;
    prototype.privateAccountGetDetail = async () => ({
      user_id: 10406147,
      currency_pairs: [],
      key: { mode: 1 },
    });
    try {
      const adapter = createCcxtAdapter('gateio', createPublicRuntime(1), {
        credentials,
        readOnly: true,
      });
      const status = await adapter.fetchAccountStatus!({ requiredPairs: [] }, credentials);
      expect(status.ipWhitelist?.present).toBe(false);
      expect(status.errors).toContain('gate_ip_whitelist_missing');
    } finally {
      prototype.privateAccountGetDetail = original;
    }
  });

  it('classifies rate limits, network errors and server errors as transient', () => {
    expect(classifyCcxtFailure({ response: { status: 429 }, message: 'too many' })).toMatchObject({
      status: 429,
      rateLimited: true,
      transient: true,
    });
    expect(classifyCcxtFailure({ response: { status: 403 } })).toMatchObject({
      rateLimited: false,
      permissionDenied: true,
      transient: false,
    });
    expect(classifyCcxtFailure(new Error('socket hang up'))).toMatchObject({
      rateLimited: false,
      transient: true,
    });
    expect(classifyCcxtFailure({ response: { status: 503 } })).toMatchObject({
      transient: true,
    });
    expect(
      classifyCcxtFailure({ response: { status: 400 }, message: 'bad request' }),
    ).toMatchObject({
      transient: false,
      rateLimited: false,
    });
  });
});

describe('ccxt transfer adapter', () => {
  const keys = { apiKey: 'key', secret: 'secret' };

  it('normalizes deposit addresses, deposits, withdrawals and submissions', async () => {
    const prototype = (ccxt.gate as unknown as { prototype: Record<string, unknown> }).prototype;
    const originalAddress = prototype.fetchDepositAddress;
    const originalDeposits = prototype.fetchDeposits;
    const originalWithdrawals = prototype.fetchWithdrawals;
    const originalWithdraw = prototype.withdraw;
    let withdrawParams: unknown;
    let addressParams: unknown;
    prototype.fetchDepositAddress = async (_code: string, params: unknown) => {
      addressParams = params;
      return {
        address: '0xAbC0000000000000000000000000000000000001',
        network: 'BEP20',
        tag: '',
      };
    };
    prototype.fetchDeposits = async () => [
      {
        id: 'd1',
        currency: 'INC',
        network: 'BSC',
        address: '0xabc',
        amount: '10',
        status: 'ok',
        txid: '0xdeposit',
        timestamp: 1_700_000_000_000,
        fee: { cost: '0.1' },
      },
    ];
    prototype.fetchWithdrawals = async () => [
      {
        id: 'w1',
        currency: 'INC',
        network: 'BSC',
        address: '0xabc',
        amount: '10',
        status: 'pending',
        timestamp: 1_700_000_000_000,
      },
    ];
    prototype.withdraw = async (
      _code: string,
      _amount: number,
      _address: string,
      params: unknown,
    ) => {
      withdrawParams = params;
      return {
        id: 'w2',
        currency: 'INC',
        network: 'BSC',
        address: '0xabc',
        amount: '10',
        status: 'pending',
      };
    };
    try {
      const adapter = createCcxtAdapter('gateio', createPublicRuntime(1), {
        credentials: keys,
        readOnly: false,
      });
      expect(adapter.capabilities.depositAddress).toBe(true);
      expect(adapter.capabilities.depositHistory).toBe(true);
      expect(adapter.capabilities.withdrawalHistory).toBe(true);
      expect(adapter.capabilities.createWithdrawal).toBe(true);

      const address = await adapter.fetchDepositAddress!('INC', 'BSC', keys);
      expect(address.network).toBe('BEP20');
      expect(address.address).toBe('0xAbC0000000000000000000000000000000000001');
      expect(addressParams).toMatchObject({ network: 'BEP20' });

      const deposits = await adapter.fetchDeposits!({ currency: 'INC', network: 'BSC' }, keys);
      expect(deposits[0]).toMatchObject({
        id: 'd1',
        direction: 'deposit',
        status: 'completed',
        txId: '0xdeposit',
      });
      expect(deposits[0]?.fee?.toFixed()).toBe('0.1');

      const withdrawals = await adapter.fetchWithdrawals!({ currency: 'INC', id: 'w1' }, keys);
      expect(withdrawals[0]).toMatchObject({ direction: 'withdrawal', status: 'pending' });

      const submission = await adapter.createWithdrawal!(
        {
          currency: 'INC',
          network: 'BSC',
          amount: new Decimal('10'),
          address: '0xabc',
        },
        keys,
      );
      expect(submission.id).toBe('w2');
      expect(withdrawParams).toMatchObject({ network: 'BEP20' });
    } finally {
      prototype.fetchDepositAddress = originalAddress;
      prototype.fetchDeposits = originalDeposits;
      prototype.fetchWithdrawals = originalWithdrawals;
      prototype.withdraw = originalWithdraw;
    }
  });

  it('does not expose withdrawal on a read-only adapter', async () => {
    const adapter = createCcxtAdapter('gateio', createPublicRuntime(1), {
      credentials: keys,
      readOnly: true,
    });
    expect(adapter.capabilities.depositAddress).toBe(true);
    expect(adapter.capabilities.createWithdrawal).toBe(false);
    await expect(
      adapter.createWithdrawal!(
        {
          currency: 'INC',
          network: 'BSC',
          amount: new Decimal('10'),
          address: '0xabc',
        },
        keys,
      ),
    ).rejects.toThrow(/not enabled/);
  });
});

describe('ccxt shutdown guard', () => {
  it('recognises ccxt closedByUser errors only', () => {
    expect(isCcxtShutdownError(new Error('cex closedByUser'))).toBe(true);
    expect(isCcxtShutdownError({ name: 'ExchangeClosedByUser', message: 'x' })).toBe(true);
    expect(isCcxtShutdownError(new Error('boom'))).toBe(false);
  });
});

describe('ccxt market denomination aliases', () => {
  it('keeps the venue currency and exposes a canonical PEPE market', async () => {
    const prototype = (ccxt.gate as unknown as { prototype: Record<string, unknown> }).prototype;
    const original = prototype.loadMarkets;
    prototype.loadMarkets = async () => ({
      '1000PEPE/USDT': {
        id: '1000PEPE_USDT',
        symbol: '1000PEPE/USDT',
        base: '1000PEPE',
        quote: 'USDT',
        active: true,
        spot: true,
        type: 'spot',
        precision: { amount: 1, price: 0.0000001 },
        limits: { amount: { min: 100 }, cost: { min: 3 } },
        taker: 0.001,
        maker: 0.0005,
      },
    });
    try {
      const adapter = createCcxtAdapter('gateio', createPublicRuntime(1), { readOnly: true });
      const markets = await adapter.loadMarkets();
      expect(markets).toHaveLength(1);
      expect(markets[0]).toMatchObject({
        exchangeSymbol: '1000PEPE/USDT',
        unifiedSymbol: 'PEPE/USDT',
        base: 'PEPE',
        exchangeBase: '1000PEPE',
        quote: 'USDT',
      });
      expect(markets[0]?.baseMultiplier?.toFixed()).toBe('1000');
      expect(markets[0]?.amountStep?.toFixed()).toBe('1');
      expect(markets[0]?.amountPrecision).toBe(0);
      expect(markets[0]?.minAmount?.toFixed()).toBe('100');
    } finally {
      prototype.loadMarkets = original;
    }
  });
});

describe('ccxt currency contract addresses', () => {
  const gatePrototype = (ccxt.gate as unknown as { prototype: Record<string, unknown> }).prototype;
  const bitgetPrototype = (ccxt.bitget as unknown as { prototype: Record<string, unknown> })
    .prototype;

  function currenciesFixture(value: Record<string, unknown>): Currencies {
    return value as unknown as Currencies;
  }

  it('exports Gate nested info.addr and keeps fee and limit metadata', async () => {
    const original = gatePrototype.fetchCurrencies;
    gatePrototype.fetchCurrencies = async () =>
      currenciesFixture({
        EGL1: {
          id: 'EGL1',
          code: 'EGL1',
          networks: {
            BEP20: {
              id: 'BSC',
              network: 'BEP20',
              info: {
                name: 'BSC',
                addr: '0xf4b385849f2e817e92bffbfb9aeb48f950ff4444',
              },
              deposit: true,
              withdraw: true,
              fee: 0.35,
              limits: {
                withdraw: { min: '12' },
                deposit: { min: '1.5' },
              },
            },
          },
        },
      });
    try {
      const adapter = createCcxtAdapter('gateio', createPublicRuntime(1), { readOnly: true });
      const currencies = await adapter.fetchCurrencies!();
      const network = currencies[0]?.networks[0];
      expect(network).toMatchObject({
        network: 'BSC',
        nativeName: 'BEP20',
        withdrawEnabled: true,
        depositEnabled: true,
      });
      expect(network?.address).toBe('0xf4b385849f2e817e92bffbfb9aeb48f950ff4444');
      expect(network?.withdrawFee?.toFixed()).toBe('0.35');
      expect(network?.minWithdrawAmount?.toFixed()).toBe('12');
      expect(network?.minDepositAmount?.toFixed()).toBe('1.5');
    } finally {
      gatePrototype.fetchCurrencies = original;
    }
  });

  it('accepts address and info.address while rejecting invalid values', async () => {
    const original = gatePrototype.fetchCurrencies;
    gatePrototype.fetchCurrencies = async () =>
      currenciesFixture({
        CUDIS: {
          id: 'CUDIS',
          code: 'CUDIS',
          networks: {
            ERC20: {
              id: 'ETH',
              network: 'ERC20',
              info: {
                name: 'ETH',
                address: '0xc1353d3ee02fdbd4f65f92eee543cfd709049cb1',
              },
              deposit: true,
              withdraw: true,
            },
            BEP20: {
              id: 'BSC',
              network: 'BEP20',
              address: ' 0xc1353d3ee02fdbd4f65f92eee543cfd709049cb1 ',
              deposit: true,
              withdraw: true,
            },
            TRC20: {
              id: 'TRX',
              network: 'TRC20',
              address: 'not-a-tron-contract',
              deposit: true,
              withdraw: true,
            },
          },
        },
      });
    try {
      const adapter = createCcxtAdapter('gateio', createPublicRuntime(1), { readOnly: true });
      const currencies = await adapter.fetchCurrencies!();
      expect(currencies[0]?.networks[0]?.address).toBe(
        '0xc1353d3ee02fdbd4f65f92eee543cfd709049cb1',
      );
      expect(currencies[0]?.networks[1]?.address).toBe(
        '0xc1353d3ee02fdbd4f65f92eee543cfd709049cb1',
      );
      expect(currencies[0]?.networks[2]).not.toHaveProperty('address');
    } finally {
      gatePrototype.fetchCurrencies = original;
    }
  });

  it('does not fabricate a contract address when the venue omits one', async () => {
    const original = gatePrototype.fetchCurrencies;
    gatePrototype.fetchCurrencies = async () =>
      currenciesFixture({
        EGL1: {
          id: 'EGL1',
          code: 'EGL1',
          networks: {
            BEP20: {
              id: 'BSC',
              network: 'BEP20',
              info: { name: 'BSC' },
              deposit: true,
              withdraw: true,
            },
          },
        },
      });
    try {
      const adapter = createCcxtAdapter('gateio', createPublicRuntime(1), { readOnly: true });
      const currencies = await adapter.fetchCurrencies!();
      expect(currencies[0]?.networks[0]).not.toHaveProperty('address');
    } finally {
      gatePrototype.fetchCurrencies = original;
    }
  });

  it('never maps memo, tag, or deposit-address fields to a contract address', async () => {
    const original = gatePrototype.fetchCurrencies;
    gatePrototype.fetchCurrencies = async () =>
      currenciesFixture({
        EGL1: {
          id: 'EGL1',
          code: 'EGL1',
          networks: {
            BEP20: {
              id: 'BSC',
              network: 'BEP20',
              info: {
                name: 'BSC',
                memo: `0x${'ab'.repeat(20)}`,
                tag: '123456',
                memoTag: `0x${'cd'.repeat(20)}`,
                depositAddress: `0x${'ef'.repeat(20)}`,
              },
              deposit: true,
              withdraw: true,
            },
          },
        },
      });
    try {
      const adapter = createCcxtAdapter('gateio', createPublicRuntime(1), { readOnly: true });
      const currencies = await adapter.fetchCurrencies!();
      expect(currencies[0]?.networks[0]).not.toHaveProperty('address');
    } finally {
      gatePrototype.fetchCurrencies = original;
    }
  });

  it('exports Bitget info.contractAddress and rejects a wrong-chain address shape', async () => {
    const original = bitgetPrototype.fetchCurrencies;
    bitgetPrototype.fetchCurrencies = async () =>
      currenciesFixture({
        WARD: {
          id: 'WARD',
          code: 'WARD',
          networks: {
            BASE: {
              id: 'BASE',
              network: 'BASE',
              info: {
                chain: 'BASE',
                contractAddress: '0x174a0de0fa1c4771ca980a42553c0041016e5a67',
              },
              deposit: true,
              withdraw: true,
              fee: 74.5,
            },
            SOL: {
              id: 'SOL',
              network: 'SOL',
              info: {
                chain: 'SOL',
                address: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t',
              },
              deposit: true,
              withdraw: true,
            },
          },
        },
      });
    try {
      const adapter = createCcxtAdapter('bitget', createPublicRuntime(1), { readOnly: true });
      const currencies = await adapter.fetchCurrencies!();
      expect(currencies[0]?.networks[0]?.address).toBe(
        '0x174a0de0fa1c4771ca980a42553c0041016e5a67',
      );
      expect(currencies[0]?.networks[1]).not.toHaveProperty('address');
    } finally {
      bitgetPrototype.fetchCurrencies = original;
    }
  });
});

describe('ccxt Bitget market loading fallback', () => {
  it('loads spot markets without currencies when Bitget currency discovery resets', async () => {
    const OriginalBitget = ccxt.bitget as unknown as new (
      config?: Record<string, unknown>,
    ) => Exchange;
    let exchange: Exchange | undefined;
    let initialFetchMarkets: unknown;
    let fetchCurrenciesCalls = 0;
    let spotSymbolCalls = 0;
    let marginCalls = 0;
    let utaCalls = 0;
    let fetchCurrenciesDuringSpotSymbols: unknown;
    let fetchMarketsOptionDuringSpotSymbols: unknown;

    class MockBitget extends OriginalBitget {
      constructor(config?: Record<string, unknown>) {
        super(config);
        exchange = this;
        initialFetchMarkets = this.options['fetchMarkets'];
      }

      override async fetchCurrencies(): Promise<Currencies> {
        fetchCurrenciesCalls += 1;
        throw new Error(
          'bitget GET https://api.bitget.com/api/v2/spot/public/coins fetch failed: ECONNRESET',
        );
      }

      async publicSpotGetV2SpotPublicSymbols(): Promise<unknown> {
        spotSymbolCalls += 1;
        fetchCurrenciesDuringSpotSymbols = this.has['fetchCurrencies'];
        fetchMarketsOptionDuringSpotSymbols = this.options['fetchMarkets'];
        return {
          data: [
            {
              symbol: 'WARDUSDT',
              baseCoin: 'WARD',
              quoteCoin: 'USDT',
              minTradeAmount: '0',
              maxTradeAmount: '10000000000',
              takerFeeRate: '0.002',
              makerFeeRate: '0.002',
              pricePrecision: '6',
              quantityPrecision: '4',
              quotePrecision: '6',
              status: 'online',
              minTradeUSDT: '5',
              buyLimitPriceRatio: '0.05',
              sellLimitPriceRatio: '0.05',
            },
          ],
        };
      }

      async publicMarginGetV2MarginCurrencies(): Promise<unknown> {
        marginCalls += 1;
        throw new Error('margin currency endpoint should be stubbed during fallback');
      }

      async publicUtaGetV3MarketInstruments(): Promise<unknown> {
        utaCalls += 1;
        throw new Error(
          'bitget GET https://api.bitget.com/api/v3/market/instruments?category=SPOT fetch failed: ECONNRESET',
        );
      }
    }

    (ccxt as unknown as Record<string, unknown>).bitget = MockBitget;
    try {
      const adapter = createCcxtAdapter('bitget', createPublicRuntime(10), { readOnly: true });
      const markets = await adapter.loadMarkets();

      expect(fetchCurrenciesCalls).toBe(1);
      expect(spotSymbolCalls).toBe(1);
      expect(marginCalls).toBe(0);
      expect(utaCalls).toBe(0);
      expect(fetchCurrenciesDuringSpotSymbols).toBe(false);
      expect(fetchMarketsOptionDuringSpotSymbols).toEqual({ types: ['spot'] });
      expect(exchange?.has['fetchCurrencies']).toBe(true);
      expect(exchange?.options['cachedCurrencies']).toBeUndefined();
      expect(exchange?.options['fetchMarkets']).toEqual(initialFetchMarkets);
      expect(markets).toHaveLength(1);
      expect(markets[0]).toMatchObject({
        exchangeSymbol: 'WARD/USDT',
        unifiedSymbol: 'WARD/USDT',
        base: 'WARD',
        quote: 'USDT',
        active: true,
      });

      const cachedMarkets = await adapter.loadMarkets();
      expect(cachedMarkets).toHaveLength(1);
      expect(fetchCurrenciesCalls).toBe(1);
      expect(spotSymbolCalls).toBe(1);
    } finally {
      (ccxt as unknown as Record<string, unknown>).bitget = OriginalBitget;
    }
  });

  it('does not bypass currency discovery for a business error', async () => {
    const OriginalBitget = ccxt.bitget as unknown as new (
      config?: Record<string, unknown>,
    ) => Exchange;
    let spotSymbolCalls = 0;

    class MockBitget extends OriginalBitget {
      override async fetchCurrencies(): Promise<Currencies> {
        const error = new Error(
          'bitget GET https://api.bitget.com/api/v2/spot/public/coins 400 Bad Request',
        );
        Object.assign(error, { response: { status: 400 } });
        throw error;
      }

      async publicSpotGetV2SpotPublicSymbols(): Promise<unknown> {
        spotSymbolCalls += 1;
        return { data: [] };
      }
    }

    (ccxt as unknown as Record<string, unknown>).bitget = MockBitget;
    try {
      const adapter = createCcxtAdapter('bitget', createPublicRuntime(10), { readOnly: true });
      await expect(adapter.loadMarkets()).rejects.toThrow(/400 Bad Request/);
      expect(spotSymbolCalls).toBe(0);
    } finally {
      (ccxt as unknown as Record<string, unknown>).bitget = OriginalBitget;
    }
  });

  it('falls back when the margin-currency sidecar fails after currencies load', async () => {
    const OriginalBitget = ccxt.bitget as unknown as new (
      config?: Record<string, unknown>,
    ) => Exchange;
    let exchange: Exchange | undefined;
    let fetchCurrenciesCalls = 0;
    let spotSymbolCalls = 0;
    let marginCalls = 0;
    let utaCalls = 0;

    class MockBitget extends OriginalBitget {
      constructor(config?: Record<string, unknown>) {
        super(config);
        exchange = this;
      }

      override async fetchCurrencies(): Promise<Currencies> {
        fetchCurrenciesCalls += 1;
        return {};
      }

      async publicSpotGetV2SpotPublicSymbols(): Promise<unknown> {
        spotSymbolCalls += 1;
        return {
          data: [
            {
              symbol: 'WARDUSDT',
              baseCoin: 'WARD',
              quoteCoin: 'USDT',
              status: 'online',
              takerFeeRate: '0.002',
              makerFeeRate: '0.002',
              pricePrecision: '6',
              quantityPrecision: '4',
              minTradeUSDT: '5',
            },
          ],
        };
      }

      async publicMarginGetV2MarginCurrencies(): Promise<unknown> {
        marginCalls += 1;
        throw new Error(
          'bitget GET https://api.bitget.com/api/v2/margin/currencies fetch failed: ECONNRESET',
        );
      }

      async publicUtaGetV3MarketInstruments(): Promise<unknown> {
        utaCalls += 1;
        throw new Error(
          'bitget GET https://api.bitget.com/api/v3/market/instruments?category=SPOT fetch failed: ECONNRESET',
        );
      }
    }

    (ccxt as unknown as Record<string, unknown>).bitget = MockBitget;
    try {
      const adapter = createCcxtAdapter('bitget', createPublicRuntime(10), { readOnly: true });
      const markets = await adapter.loadMarkets();
      expect(fetchCurrenciesCalls).toBe(1);
      expect(spotSymbolCalls).toBe(2);
      expect(marginCalls).toBe(1);
      expect(utaCalls).toBe(1);
      expect(markets).toHaveLength(1);
      expect(markets[0]?.base).toBe('WARD');
      expect(exchange?.options['cachedCurrencies']).toBeUndefined();
    } finally {
      (ccxt as unknown as Record<string, unknown>).bitget = OriginalBitget;
    }
  });

  it('does not retry the spot symbol endpoint when that endpoint itself fails', async () => {
    const OriginalBitget = ccxt.bitget as unknown as new (
      config?: Record<string, unknown>,
    ) => Exchange;
    let fetchCurrenciesCalls = 0;
    let spotSymbolCalls = 0;

    class MockBitget extends OriginalBitget {
      override async fetchCurrencies(): Promise<Currencies> {
        fetchCurrenciesCalls += 1;
        return {};
      }

      async publicSpotGetV2SpotPublicSymbols(): Promise<unknown> {
        spotSymbolCalls += 1;
        throw new Error(
          'bitget GET https://api.bitget.com/api/v2/spot/public/symbols fetch failed: ECONNRESET',
        );
      }

      async publicMarginGetV2MarginCurrencies(): Promise<unknown> {
        return { data: [] };
      }
    }

    (ccxt as unknown as Record<string, unknown>).bitget = MockBitget;
    try {
      const adapter = createCcxtAdapter('bitget', createPublicRuntime(10), { readOnly: true });
      await expect(adapter.loadMarkets()).rejects.toThrow(/spot\/public\/symbols/);
      expect(fetchCurrenciesCalls).toBe(1);
      expect(spotSymbolCalls).toBe(1);
    } finally {
      (ccxt as unknown as Record<string, unknown>).bitget = OriginalBitget;
    }
  });

  it('clears a failed market load so a later attempt can retry', async () => {
    const OriginalBitget = ccxt.bitget as unknown as new (
      config?: Record<string, unknown>,
    ) => Exchange;
    let exchange: Exchange | undefined;
    let fetchCurrenciesCalls = 0;
    let spotSymbolCalls = 0;
    let clockMs = 0;
    const clock = {
      now: () => clockMs,
      sleep: async (ms: number) => {
        clockMs += ms;
      },
    };

    class MockBitget extends OriginalBitget {
      constructor(config?: Record<string, unknown>) {
        super(config);
        exchange = this;
      }

      override async fetchCurrencies(): Promise<Currencies> {
        fetchCurrenciesCalls += 1;
        throw new Error(
          'bitget GET https://api.bitget.com/api/v2/spot/public/coins fetch failed: ECONNRESET',
        );
      }

      async publicSpotGetV2SpotPublicSymbols(): Promise<unknown> {
        spotSymbolCalls += 1;
        throw new Error(
          'bitget GET https://api.bitget.com/api/v2/spot/public/symbols fetch failed: ECONNRESET',
        );
      }
    }

    (ccxt as unknown as Record<string, unknown>).bitget = MockBitget;
    try {
      const adapter = createCcxtAdapter('bitget', createPublicRuntime(10, clock), {
        readOnly: true,
      });
      await expect(adapter.loadMarkets()).rejects.toThrow(/spot\/public\/symbols/);
      expect(spotSymbolCalls).toBe(1);
      expect((exchange as unknown as { marketsLoading?: unknown }).marketsLoading).toBeUndefined();

      await expect(adapter.loadMarkets()).rejects.toThrow(/spot\/public\/symbols/);
      expect(fetchCurrenciesCalls).toBe(2);
      expect(spotSymbolCalls).toBe(2);
    } finally {
      (ccxt as unknown as Record<string, unknown>).bitget = OriginalBitget;
    }
  });
});

describe('ccxt account trading fees', () => {
  it('maps taker/maker rates to bps and keeps a zero taker fee', async () => {
    const prototype = (ccxt.gate as unknown as { prototype: Record<string, unknown> }).prototype;
    const original = prototype.fetchTradingFees;
    prototype.fetchTradingFees = async () => ({
      'CAKE/USDT': { taker: 0.001, maker: 0.0002 },
      'ZERO/USDT': { taker: 0, maker: 0 },
    });
    try {
      const adapter = createCcxtAdapter('gateio', createPublicRuntime(1), {
        credentials: { apiKey: 'key', secret: 'secret' },
        readOnly: true,
      });
      const fees = await adapter.fetchTradingFees!();
      expect(fees['CAKE/USDT']?.takerBps?.toFixed()).toBe('10');
      expect(fees['CAKE/USDT']?.makerBps?.toFixed()).toBe('2');
      expect(fees['ZERO/USDT']?.takerBps?.toFixed()).toBe('0');
      expect(fees['ZERO/USDT']?.makerBps?.toFixed()).toBe('0');
    } finally {
      prototype.fetchTradingFees = original;
    }
  });
});

describe('ccxt OHLCV mapping', () => {
  it('maps exchange candles to decimal candles', async () => {
    const prototype = (ccxt.gate as unknown as { prototype: Record<string, unknown> }).prototype;
    const original = prototype.fetchOHLCV;
    prototype.fetchOHLCV = async () => [
      [1_700_000_000_000, 2, 2.1, 1.9, 2.05, 100],
      [1_700_000_900_000, 2.05, 2.2, 2, 2.15, 120],
    ];
    try {
      const adapter = createCcxtAdapter('gateio', createPublicRuntime(1), { readOnly: true });
      const candles = await adapter.fetchOHLCV!('CAKE/USDT', '15m', 1_700_000_000_000, 500);
      expect(candles).toHaveLength(2);
      expect(candles[0]?.open.toFixed()).toBe('2');
      expect(candles[1]?.close.toFixed()).toBe('2.15');
      expect(candles[1]?.volume.toFixed()).toBe('120');
    } finally {
      prototype.fetchOHLCV = original;
    }
  });
});
