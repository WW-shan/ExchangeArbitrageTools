import { describe, expect, it } from 'vitest';
import {
  buildFundingBasisRow,
  buildFundingBasisRows,
  carryAtHorizon,
  computeExecutableEntryBasisBps,
  computeMidBasisBps,
  estimateFundingCarry,
  fundingAprPercent,
  fundingDirection,
  parseFundingIntervalHours,
  parseHorizons,
  rankCarry,
  resolveVenueSelection,
  type FundingBasisConfig,
  type FundingQuote,
  type SpotQuote,
} from '../discover-perp-spot-live.js';

const CONFIG: FundingBasisConfig = {
  spotTakerFeeBps: 2,
  perpTakerFeeBps: 2,
  slippageBpsPerLeg: 1,
  horizonsHours: [1, 8, 24],
};

function fundingQuote(overrides: Partial<FundingQuote> = {}): FundingQuote {
  return {
    venue: 'gateio',
    symbol: 'ABC/USDT:USDT',
    base: 'ABC',
    bid: 100.5,
    ask: 100.7,
    mid: 100.6,
    last: 100.6,
    quoteVolume24h: 1_000_000,
    tickerTimestamp: null,
    observedAt: 1_700_000_000_000,
    takerBpsPublic: 2,
    fundingRate: 0.001,
    intervalHours: 8,
    intervalSource: 'ccxt',
    nextFundingAt: '2026-12-01T16:00:00.000Z',
    ...overrides,
  };
}

function spotQuote(overrides: Partial<SpotQuote> = {}): SpotQuote {
  return {
    symbol: 'ABC/USDT',
    base: 'ABC',
    quote: 'USDT',
    bid: 99.9,
    ask: 100.1,
    mid: 100,
    last: 100,
    quoteVolume24h: 500_000,
    tickerTimestamp: null,
    observedAt: 1_700_000_000_000,
    takerBpsPublic: 2,
    ...overrides,
  };
}

describe('funding intervals and direction', () => {
  it('uses CCXT interval when present', () => {
    expect(parseFundingIntervalHours('1h', undefined, undefined, undefined)).toEqual({
      hours: 1,
      source: 'ccxt',
    });
  });

  it('uses raw exchange interval fields when bulk CCXT normalization omits it', () => {
    expect(
      parseFundingIntervalHours(undefined, { fundingRateInterval: '4' }, undefined, undefined),
    ).toEqual({ hours: 4, source: 'raw-info' });
    expect(
      parseFundingIntervalHours(undefined, { funding_interval: '3600' }, undefined, undefined),
    ).toEqual({ hours: 1, source: 'raw-info' });
  });

  it('falls back to timestamps and then an explicitly unverified 8h default', () => {
    expect(
      parseFundingIntervalHours(undefined, undefined, 1_700_000_000_000, 1_700_014_400_000),
    ).toEqual({ hours: 4, source: 'timestamps' });
    expect(parseFundingIntervalHours(undefined, undefined, undefined, undefined)).toEqual({
      hours: 8,
      source: 'unverified-default-8h',
    });
  });

  it('derives direction from funding sign and annualizes the absolute rate', () => {
    expect(fundingDirection(0.001)).toBe('spot_long_perp_short');
    expect(fundingDirection(-0.001)).toBe('spot_short_perp_long');
    expect(fundingDirection(0)).toBeUndefined();
    expect(fundingAprPercent(0.001, 8)).toBeCloseTo(109.5, 10);
    expect(fundingAprPercent(-0.001, 1)).toBeCloseTo(876, 10);
  });
});

describe('basis and carry estimates', () => {
  it('calculates executable basis for both directions', () => {
    expect(
      computeExecutableEntryBasisBps('spot_long_perp_short', 99.9, 100.1, 100.5, 100.7),
    ).toBeCloseTo(39.96003996, 6);
    expect(
      computeExecutableEntryBasisBps('spot_short_perp_long', 100.5, 100.7, 99.9, 100.1),
    ).toBeCloseTo(39.96003996, 6);
    expect(computeMidBasisBps(100, 100.6)).toBeCloseTo(60, 10);
  });

  it('calculates funding, fee, crossing and net carry at 1h/8h/24h', () => {
    const carry = estimateFundingCarry({
      direction: 'spot_long_perp_short',
      fundingRate: 0.001,
      intervalHours: 8,
      spotBid: 99.9,
      spotAsk: 100.1,
      perpBid: 100.5,
      perpAsk: 100.7,
      spotTakerFeeBps: 2,
      perpTakerFeeBps: 2,
      slippageBpsPerLeg: 1,
      horizonsHours: [1, 8, 24],
    });
    expect(carry).toBeDefined();
    expect(carry?.fundingAprPercent).toBeCloseTo(109.5, 10);
    expect(carry?.entryBasisBps).toBeCloseTo(39.96004, 5);
    expect(carry?.roundTripFeeBps).toBe(8);
    expect(carry?.roundTripSlippageBps).toBe(4);
    expect(carry?.basisCoversRoundTripCost).toBe(true);
    expect(carry?.horizons[0]!.scheduledSettlements).toBe(0);
    expect(carry?.horizons[1]!.scheduledSettlements).toBe(1);
    expect(carry?.horizons[2]!.scheduledSettlements).toBe(3);
    expect(carry?.horizons[0]!.netCarryBps).toBeCloseTo(
      1.25 + 39.96004 - (20 + 19.88072) / 2 - 8 - 4,
      5,
    );
    expect(carry?.horizons[1]!.netCarryBps).toBeCloseTo(
      10 + 39.96004 - (20 + 19.88072) / 2 - 8 - 4,
      5,
    );
    expect(carry?.horizons[2]!.netCarryBps).toBeCloseTo(
      30 + 39.96004 - (20 + 19.88072) / 2 - 8 - 4,
      5,
    );
  });

  it('supports reverse funding carry without changing the cash-flow sign convention', () => {
    const carry = estimateFundingCarry({
      direction: 'spot_short_perp_long',
      fundingRate: -0.001,
      intervalHours: 8,
      spotBid: 100.5,
      spotAsk: 100.7,
      perpBid: 99.9,
      perpAsk: 100.1,
      spotTakerFeeBps: 2,
      perpTakerFeeBps: 2,
      slippageBpsPerLeg: 1,
      horizonsHours: [8],
    });
    expect(carry?.entryBasisBps).toBeCloseTo(39.96004, 5);
    expect(carry?.horizons[0]!.netCarryBps).toBeCloseTo(18.01968, 5);
  });

  it('rejects invalid or crossed prices', () => {
    expect(
      estimateFundingCarry({
        direction: 'spot_long_perp_short',
        fundingRate: 0.001,
        intervalHours: 8,
        spotBid: 101,
        spotAsk: 100,
        perpBid: 100.5,
        perpAsk: 100.7,
        spotTakerFeeBps: 2,
        perpTakerFeeBps: 2,
        slippageBpsPerLeg: 1,
        horizonsHours: [8],
      }),
    ).toBeUndefined();
  });
});

describe('row construction and selection', () => {
  it('builds a row with same-venue spot carry and public fee sources', () => {
    const row = buildFundingBasisRow({
      query: fundingQuote({ takerBpsPublic: 4 }),
      spot: spotQuote({ takerBpsPublic: 3 }),
      config: CONFIG,
    });
    expect(row).toBeDefined();
    expect(row?.direction).toBe('spot_long_perp_short');
    expect(row?.spotTakerFeeBps).toBe(3);
    expect(row?.perpTakerFeeBps).toBe(4);
    expect(row?.spotFeeSource).toBe('public-market');
    expect(row?.perpFeeSource).toBe('public-market');
    expect(row?.carry).not.toBeNull();
    expect(carryAtHorizon(row!, 8)).not.toBeNull();
  });

  it('keeps funding-only rows as raw research without inventing spot carry', () => {
    const row = buildFundingBasisRow({
      query: fundingQuote({ takerBpsPublic: null }),
      spot: undefined,
      config: CONFIG,
    });
    expect(row?.carry).toBeNull();
    expect(row?.spotSymbol).toBeNull();
    expect(row?.midBasisBps).toBeNull();
    expect(row?.spotTakerFeeBps).toBe(CONFIG.spotTakerFeeBps);
    expect(row?.spotFeeSource).toBe('cli-default');
    expect(row?.perpFeeSource).toBe('cli-default');
    expect(rankCarry(row!, 8)).toBe(Number.NEGATIVE_INFINITY);
  });

  it('selects the highest-volume same-base spot quote and keeps unmatched perps', () => {
    const rows = buildFundingBasisRows(
      [
        fundingQuote({ symbol: 'ABC/USDT:USDT', base: 'ABC' }),
        fundingQuote({ symbol: 'XYZ/USDT:USDT', base: 'XYZ', fundingRate: 0.002 }),
      ],
      [
        spotQuote({ symbol: 'ABC/USDT', base: 'ABC', quoteVolume24h: 100, bid: 99.8, ask: 100 }),
        spotQuote({ symbol: 'ABC/USDT', base: 'ABC', quoteVolume24h: 900, bid: 99.9, ask: 100.1 }),
      ],
      CONFIG,
    );
    expect(rows).toHaveLength(2);
    const abc = rows.find((row) => row.base === 'ABC')!;
    const xyz = rows.find((row) => row.base === 'XYZ')!;
    expect(abc.spotBid).toBe(99.9);
    expect(xyz.spotSymbol).toBeNull();
  });
});

describe('CLI parsing helpers', () => {
  it('parses horizons and venue aliases without duplicates', () => {
    expect(parseHorizons('24, 1,8,1,bad,0')).toEqual([1, 8, 24]);
    expect(resolveVenueSelection('gate,gateio,bitget').map((venue) => venue.venue)).toEqual([
      'gateio',
      'bitget',
    ]);
    expect(() => resolveVenueSelection('unknown')).toThrow('unsupported venue');
  });
});
