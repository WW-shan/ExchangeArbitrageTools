import { describe, expect, it } from 'vitest';
import {
  buildMarketMetadataCapture,
  parseAssetIdentityRequests,
  type CcxtCurrencyLike,
  type CcxtMarketLike,
  type VenueMarketCaptureInput,
} from '../lib/market-metadata-capture.js';

const WLFI_ETH = '0xda5e1988097297dcdc1f90d4dfe7909e847cbef6';
const WLFI_BSC = '0x47474747477b199288bf72a1d702f7fe0fb1deea';
const OPEN_CONTRACT = '0xa227cc36938f0c9e09ce0e64dfab226cad739447';

function market(base: string, id: string): CcxtMarketLike {
  return {
    id,
    symbol: `${base}/USDT`,
    base,
    quote: 'USDT',
    active: true,
    precision: { price: '0.00001', amount: '1' },
    limits: { amount: { min: '1' }, cost: { min: '1' } },
    maker: '0.002',
    taker: '0.002',
  };
}

function gateWlfi(): CcxtCurrencyLike {
  return {
    code: 'WLFI',
    networks: {
      ERC20: {
        network: 'ERC20',
        id: 'ETH',
        info: { name: 'ETH', addr: WLFI_ETH },
      },
      BEP20: {
        network: 'BEP20',
        id: 'BSC',
        info: { name: 'BSC', addr: WLFI_BSC },
      },
    },
  };
}

function bitgetWlfi(): CcxtCurrencyLike {
  return {
    code: 'WLFI',
    networks: {
      ERC20: {
        network: 'ERC20',
        id: 'ERC20',
        info: { chain: 'ERC20', contractAddress: WLFI_ETH, rechargeable: 'false' },
      },
    },
  };
}

function gateOpen(): CcxtCurrencyLike {
  return {
    code: 'OPEN',
    networks: {
      ERC20: {
        network: 'ERC20',
        id: 'ETH',
        info: { name: 'ETH', addr: OPEN_CONTRACT },
      },
      BEP20: {
        network: 'BEP20',
        id: 'BSC',
        info: { name: 'BSC', addr: OPEN_CONTRACT, withdraw_disabled: true },
      },
    },
  };
}

function bitgetOpen(): CcxtCurrencyLike {
  return {
    code: 'OPEN',
    networks: {
      ERC20: {
        network: 'ERC20',
        id: 'ERC20',
        info: { chain: 'ERC20', contractAddress: OPEN_CONTRACT, rechargeable: 'true' },
      },
      BEP20: {
        network: 'BEP20',
        id: 'BEP20',
        info: { chain: 'BEP20', contractAddress: OPEN_CONTRACT, rechargeable: 'true' },
      },
    },
  };
}

function venues(): Record<string, VenueMarketCaptureInput> {
  return {
    gateio: {
      markets: [market('WLFI', 'WLFI_USDT'), market('OPEN', 'OPEN_USDT')],
      currencies: [gateWlfi(), gateOpen()],
    },
    bitget: {
      markets: [market('WLFI', 'WLFIUSDT'), market('OPEN', 'OPENUSDT')],
      currencies: [bitgetWlfi(), bitgetOpen()],
    },
  };
}

function feeOverrides() {
  return {
    makerBps: { gateio: '2.97', bitget: '2' },
    takerBps: { gateio: '2.97', bitget: '2' },
  };
}

describe('market metadata identity selection', () => {
  it('uses explicit WLFI ETH identity on both Gate and Bitget without selecting Gate BSC', () => {
    const bundle = buildMarketMetadataCapture({
      generatedAt: '2026-12-02T00:00:00.000Z',
      proxyUrl: 'socks5://127.0.0.1:10808',
      venues: venues(),
      requestedSymbols: ['WLFI/USDT'],
      aliases: [],
      identityRequests: [{ unifiedSymbol: 'WLFI/USDT', chain: 'ethereum', contract: WLFI_ETH }],
      feeOverrides: feeOverrides(),
    });
    expect(bundle.validation.canBacktest).toBe(true);
    expect(bundle.markets).toHaveLength(2);
    expect(
      bundle.markets.map((item) => ({
        venue: item.venueId,
        chain: item.contractEvidence?.chain,
        contract: item.contractEvidence?.contract,
      })),
    ).toEqual([
      { venue: 'bitget', chain: 'ethereum', contract: WLFI_ETH },
      { venue: 'gateio', chain: 'ethereum', contract: WLFI_ETH },
    ]);
    expect(bundle.assetIdentities).toEqual([
      expect.objectContaining({
        unifiedSymbol: 'WLFI/USDT',
        chain: 'ethereum',
        contract: WLFI_ETH,
        status: 'VERIFIED',
      }),
    ]);
    expect(bundle.assetIdentities[0]?.evidence).toHaveLength(2);
    expect(bundle.assetIdentities[0]?.evidence.every((item) => item.contract === WLFI_ETH)).toBe(
      true,
    );
  });

  it('fails closed when requested symbols have no explicit or alias identity', () => {
    const bundle = buildMarketMetadataCapture({
      generatedAt: '2026-12-02T00:00:00.000Z',
      proxyUrl: 'socks5://127.0.0.1:10808',
      venues: venues(),
      requestedSymbols: ['WLFI/USDT'],
      aliases: [],
      feeOverrides: feeOverrides(),
    });
    expect(bundle.assetIdentities).toEqual([]);
    expect(bundle.validation.canBacktest).toBe(false);
    expect(bundle.validation.failures).toContain('asset_identity_request_missing:WLFI/USDT');
  });

  it('rejects an explicit identity that does not exist on every requested venue', () => {
    const bundle = buildMarketMetadataCapture({
      generatedAt: '2026-12-02T00:00:00.000Z',
      proxyUrl: 'socks5://127.0.0.1:10808',
      venues: venues(),
      requestedSymbols: ['WLFI/USDT'],
      aliases: [],
      identityRequests: [{ unifiedSymbol: 'WLFI/USDT', chain: 'bsc', contract: WLFI_BSC }],
      feeOverrides: feeOverrides(),
    });
    expect(bundle.validation.canBacktest).toBe(false);
    expect(bundle.assetIdentities[0]?.status).toBe('UNKNOWN');
    expect(bundle.validation.failures).toEqual(
      expect.arrayContaining(['identity_evidence_mismatch:WLFI/USDT:bitget:UNKNOWN:UNKNOWN']),
    );
  });

  it('accepts explicit OPEN BSC identity with matching evidence on both venues', () => {
    const bundle = buildMarketMetadataCapture({
      generatedAt: '2026-12-02T00:00:00.000Z',
      proxyUrl: 'socks5://127.0.0.1:10808',
      venues: venues(),
      requestedSymbols: ['OPEN/USDT'],
      aliases: [],
      identityRequests: [{ unifiedSymbol: 'OPEN/USDT', chain: 'bsc', contract: OPEN_CONTRACT }],
      feeOverrides: feeOverrides(),
    });
    expect(bundle.validation.canBacktest).toBe(true);
    expect(bundle.assetIdentities[0]).toEqual(
      expect.objectContaining({ chain: 'bsc', contract: OPEN_CONTRACT, status: 'VERIFIED' }),
    );
  });

  it('parses explicit identity requests and rejects duplicate symbols', () => {
    expect(parseAssetIdentityRequests([`WLFI/USDT=ethereum:${WLFI_ETH}`])).toEqual([
      { unifiedSymbol: 'WLFI/USDT', chain: 'ethereum', contract: WLFI_ETH },
    ]);
    expect(() =>
      parseAssetIdentityRequests([`WLFI/USDT=ethereum:${WLFI_ETH},WLFI/USDT=ethereum:${WLFI_ETH}`]),
    ).toThrow(/duplicate identity request/);
  });
});
