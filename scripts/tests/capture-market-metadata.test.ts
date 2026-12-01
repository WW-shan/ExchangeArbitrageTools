import { describe, expect, it } from 'vitest';
import {
  buildMarketMetadataCapture,
  parseExchangeSymbolAliases,
  parseVenueFeeBps,
  type CcxtCurrencyLike,
  type CcxtMarketLike,
} from '../lib/market-metadata-capture.js';

const CONTRACT = '0xff583dc5ddc7c0bb3625fff39a587a2000e78888';
const OTHER_CONTRACT = '0x1111111111111111111111111111111111111111';

function currency(code: string, contract: string): CcxtCurrencyLike {
  return {
    code,
    networks: {
      BEP20: {
        id: 'BEP20',
        network: 'BEP20',
        info: { chain: 'BSC', addr: contract },
      },
    },
  };
}

function market(
  symbol: string,
  base: string,
  overrides: Partial<CcxtMarketLike> = {},
): CcxtMarketLike {
  return {
    id: symbol.replace('/', '-'),
    symbol,
    base,
    quote: 'USDT',
    active: true,
    precision: { price: '0.0001', amount: '0.01' },
    limits: { amount: { min: '0.01' }, cost: { min: '3' } },
    maker: 0.002,
    taker: 0.002,
    ...overrides,
  };
}

function baseInput() {
  return {
    generatedAt: '2026-12-01T15:30:00.000Z',
    proxyUrl: 'socks5://127.0.0.1:10808',
    venues: {
      gateio: {
        precisionMode: 4,
        markets: [market('HOLDSTATION/USDT', 'HOLDSTATION'), market('HOLD/USDT', 'HOLD')],
        currencies: [currency('HOLDSTATION', CONTRACT), currency('HOLD', OTHER_CONTRACT)],
      },
      bitget: {
        precisionMode: 4,
        markets: [market('HOLD/USDT', 'HOLD', { maker: 0.001, taker: 0.001 })],
        currencies: [currency('HOLD', CONTRACT)],
      },
    },
    requestedSymbols: ['HOLD/USDT'],
    aliases: parseExchangeSymbolAliases(
      ['gateio:HOLDSTATION/USDT=HOLD/USDT'],
      ['gateio', 'bitget'],
    ),
    feeOverrides: {
      makerBps: { gateio: '2.97', bitget: '2' },
      takerBps: { gateio: '2.97', bitget: '2' },
    },
  };
}

describe('HOLD market metadata capture', () => {
  it('keeps Gate HOLDSTATION as the explicit HOLD alias and excludes the other Gate HOLD', () => {
    const result = buildMarketMetadataCapture(baseInput());
    expect(result.validation).toEqual({ canBacktest: true, failures: [] });
    expect(
      result.markets.map((row) => `${row.venueId}:${row.exchangeSymbol}:${row.unifiedSymbol}`),
    ).toEqual(['bitget:HOLD/USDT:HOLD/USDT', 'gateio:HOLDSTATION/USDT:HOLD/USDT']);
    expect(result.aliases[0]).toMatchObject({
      venueId: 'gateio',
      exchangeSymbol: 'HOLDSTATION/USDT',
      unifiedSymbol: 'HOLD/USDT',
      chain: 'bsc',
      contract: CONTRACT,
    });
    expect(result.assetIdentities[0]).toMatchObject({ status: 'VERIFIED', contract: CONTRACT });
    expect(result.excludedMarkets).toEqual([
      {
        venueId: 'gateio',
        exchangeSymbol: 'HOLD/USDT',
        unifiedSymbol: 'HOLD/USDT',
        reason: 'explicit_alias_controls_unified_symbol',
      },
    ]);
  });

  it('separates public exchange fees from account overrides and effective fees', () => {
    const result = buildMarketMetadataCapture(baseInput());
    expect(result.feeOverrides).toEqual({
      source: 'cli',
      makerBps: { bitget: '2', gateio: '2.97' },
      takerBps: { bitget: '2', gateio: '2.97' },
    });
    const gate = result.markets.find((row) => row.venueId === 'gateio')!;
    expect(gate.publicFees).toEqual({ makerBps: '20', takerBps: '20' });
    expect(gate.accountFees).toEqual({ makerBps: '2.97', takerBps: '2.97' });
    expect(gate.effectiveFees).toEqual({ makerBps: '2.97', takerBps: '2.97' });
    expect(gate.makerFeeBps).toBe('20');
    expect(gate.feeTakerBps).toBe('20');
    const bitget = result.markets.find((row) => row.venueId === 'bitget')!;
    expect(bitget.publicFees).toEqual({ makerBps: '10', takerBps: '10' });
    expect(bitget.accountFees).toEqual({ makerBps: '2', takerBps: '2' });
    expect(bitget.effectiveFees).toEqual({ makerBps: '2', takerBps: '2' });
  });

  it.each([
    ['missing_priceStep', { precision: { price: undefined, amount: '0.01' } }],
    ['missing_amountStep', { precision: { price: '0.0001', amount: undefined } }],
    ['missing_minAmount', { limits: { amount: {}, cost: { min: '3' } } }],
    ['missing_minNotional', { limits: { amount: { min: '0.01' }, cost: {} } }],
    ['missing_makerFeeBps', { maker: undefined }],
    ['missing_feeTakerBps', { taker: undefined }],
  ])('fails closed on %s', (failure, overrides) => {
    const input = baseInput();
    input.venues.gateio.markets[0] = market('HOLDSTATION/USDT', 'HOLDSTATION', overrides);
    const result = buildMarketMetadataCapture(input);
    expect(result.validation.canBacktest).toBe(false);
    expect(result.validation.failures).toContain(
      `market_metadata:gateio:HOLDSTATION/USDT:${failure}`,
    );
  });
});

describe('venue fee parsing', () => {
  it('parses and normalizes bps overrides', () => {
    expect(parseVenueFeeBps(['GATEIO=2.97,bitget=2'], ['gateio', 'bitget'], 'maker fee')).toEqual({
      bitget: '2',
      gateio: '2.97',
    });
  });

  it('rejects unknown venue, negative bps and duplicates', () => {
    expect(() => parseVenueFeeBps(['kucoin=2'], ['gateio', 'bitget'], 'maker fee')).toThrow(
      'unknown maker fee venue',
    );
    expect(() => parseVenueFeeBps(['gateio=-1'], ['gateio', 'bitget'], 'maker fee')).toThrow(
      'non-negative-bps',
    );
    expect(() =>
      parseVenueFeeBps(['gateio=2.97', 'gateio=3'], ['gateio', 'bitget'], 'maker fee'),
    ).toThrow('duplicate maker fee entry');
  });
});
