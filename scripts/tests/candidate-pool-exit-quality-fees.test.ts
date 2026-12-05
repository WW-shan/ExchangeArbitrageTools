import { describe, expect, it } from 'vitest';
import { Decimal } from '@arb/core';
import {
  runReservePolicy,
  type ExitBook,
  type ExitObservation,
  type ExitQualityConfig,
} from '../lib/candidate-pool-exit-quality.js';

const D = (value: string | number): Decimal => new Decimal(value);

function book(
  venueId: string,
  bids: Array<[string, string]>,
  asks: Array<[string, string]>,
): ExitBook {
  return {
    venueId,
    receivedAt: 0,
    bids: bids.map(([price, amount]) => ({ price: D(price), amount: D(amount) })),
    asks: asks.map(([price, amount]) => ({ price: D(price), amount: D(amount) })),
  };
}

function observation(input: {
  observedAt: number;
  buyBids?: Array<[string, string]>;
  buyAsks?: Array<[string, string]>;
  sellBids?: Array<[string, string]>;
  sellAsks?: Array<[string, string]>;
  buyFeeBps?: string;
  sellFeeBps?: string;
}): ExitObservation {
  return {
    rowId: input.observedAt,
    dbPath: 'test.sqlite',
    runId: 'run-1',
    cycle: 1,
    candidateKey: 'ABC|low|high',
    identityKey: 'bsc:0x1111111111111111111111111111111111111111',
    base: 'ABC',
    buyVenueId: 'low',
    sellVenueId: 'high',
    observedAt: input.observedAt,
    buyFeeBps: D(input.buyFeeBps ?? '10'),
    sellFeeBps: D(input.sellFeeBps ?? '10'),
    buyBook: book('low', input.buyBids ?? [['1.02', '1000']], input.buyAsks ?? [['1.03', '1000']]),
    sellBook: book(
      'high',
      input.sellBids ?? [['0.99', '1000']],
      input.sellAsks ?? [['1.00', '1000']],
    ),
    identity: { chain: 'bsc', address: '0x1111111111111111111111111111111111111111' },
    transferVerdict: 'blocked',
    transferReasons: [],
    mode: 'inventory_only',
    stale: false,
  };
}

const config: ExitQualityConfig = {
  minNetBps: D(1000), // no plan passes: isolates the seed
  targetNotionalUsd: D(20),
  episodeGapMs: 60_000,
  horizonsMs: [30_000, 60_000, 300_000],
  reserveFractions: [0.2, 0.3, 0.4],
  participationRates: [0.1, 0.25, 0.5],
  capitalPerIdentityUsd: D(100),
  initialInventoryPct: D('0.5'),
};

describe('reserve policy seed inventory is fee-inclusive (R3)', () => {
  it('reports an optimistic +$0.049458 before the fee-inclusive seed fix', () => {
    const observations = [
      observation({ observedAt: 0 }),
      observation({ observedAt: 20_000 }),
      observation({ observedAt: 40_000 }),
    ];
    const result = runReservePolicy({
      observations,
      candidateKey: 'ABC|low|high',
      reserveFraction: 0.4,
      participationRate: 0.25,
      config,
    });
    expect(result.status).toBe('OK');
    expect(result.forwardTrades).toBe(0);
    expect(result.reverseTrades).toBe(0);

    const feeFactor = D(1).minus(D('0.001'));
    const feeFreeNet = D(50)
      .plus(
        D('1.02')
          .mul(D(25).div(D('1.03')))
          .mul(feeFactor),
      )
      .plus(
        D('0.99')
          .mul(D(25).div(D('1.00')))
          .mul(feeFactor),
      )
      .minus(D(100));
    const feeInclusiveNet = D(50)
      .plus(
        D('1.02')
          .mul(D(25).div(D('1.03')).mul(feeFactor))
          .mul(feeFactor),
      )
      .plus(
        D('0.99')
          .mul(D(25).div(D('1.00')).mul(feeFactor))
          .mul(feeFactor),
      )
      .minus(D(100));
    const bias = feeFreeNet.minus(feeInclusiveNet);

    // Before the fix, the seed was fee-free and netPnl was optimistic by +$0.049458.
    // After the fix, netPnl must equal the fee-inclusive value (no trades here).
    expect(bias.toFixed(12)).toBe('0.049457774272');
    expect(result.netPnlUsd!.toFixed(18)).toBe(feeInclusiveNet.toFixed(18));
  });

  it('keeps initialBuyVenueUsdt at the allocated USDT (fee reduces qty, not allocation)', () => {
    const observations = [observation({ observedAt: 0 })];
    const result = runReservePolicy({
      observations,
      candidateKey: 'ABC|low|high',
      reserveFraction: 0.4,
      participationRate: 0.25,
      config,
    });
    expect(result.initialBuyVenueUsdt.toFixed()).toBe('25');
    expect(result.initialSellVenueBaseUsd.toFixed()).toBe('25');
  });
});

describe('policy accounting reconciliation is enforced in the analysis pipeline (R2)', () => {
  it('demotes an OK result whose accounting does not reconcile to UNKNOWN with accounting_mismatch', async () => {
    const mod = await import('../lib/candidate-pool-exit-quality.js');
    const { enforceReservePolicyReconciliation, reconcileReservePolicyResult } = mod;
    expect(typeof enforceReservePolicyReconciliation).toBe('function');

    const observations = [
      observation({ observedAt: 0 }),
      observation({ observedAt: 20_000 }),
      observation({ observedAt: 40_000 }),
    ];
    const result = runReservePolicy({
      observations,
      candidateKey: 'ABC|low|high',
      reserveFraction: 0.4,
      participationRate: 0.25,
      config,
    });
    expect(result.status).toBe('OK');
    // Sanity: the healthy result reconciles.
    expect(reconcileReservePolicyResult(result).valid).toBe(true);

    // Construct a genuinely inconsistent result: keep the fields reconcile checks but
    // break the equity identity.
    const broken: typeof result = {
      ...result,
      finalEquityUsd: result.finalEquityUsd!.plus('1'), // equity != cash + baseMark
      netPnlUsd: result.netPnlUsd!.plus('2'), // pnl != realized + unrealized
    };
    const report = enforceReservePolicyReconciliation([broken, result]);
    expect(report).toHaveLength(2);
    expect(report[0]!.status).toBe('UNKNOWN');
    expect(report[0]!.unknownReason).toBe('accounting_mismatch');
    expect(report[0]!.netPnlUsd).toBeNull();
    // Healthy result passes through unchanged.
    expect(report[1]!.status).toBe('OK');
    expect(report[1]!.unknownReason).toBeNull();
  });
});
