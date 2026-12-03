import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Decimal } from '@arb/core';
import {
  classifyOrderConstraint,
  computeCoverageWindow,
  deriveFunnelVerdict,
  evaluateDepthProbe,
  buildInitialStates,
  rankCoinResults,
  snapshotSqliteDatabase,
  walkRawBuyAsks,
  walkRawSellBids,
  type CoinFunnelResult,
  type StageCounts,
} from '../ds-l-signal-funnel.js';
import type { TakerOrderConstraint } from '../lib/taker-replay-audit.js';

const D = (value: string): Decimal => new Decimal(value);

function stages(overrides: Partial<StageCounts> = {}): StageCounts {
  return {
    grossSignalEvents: 1,
    netPositiveEvents: 1,
    constraintOrderableEvents: 1,
    orderableEvents: 1,
    dedupFillEvents: 50,
    completeFillEvents: 50,
    liquidationComplete: true,
    ...overrides,
  };
}

function result(input: {
  dataset: string;
  base: string;
  status: CoinFunnelResult['status'];
  stages: StageCounts;
}): CoinFunnelResult {
  return {
    dataset: input.dataset,
    base: input.base,
    symbol: input.base + '/USDT',
    status: input.status,
    reasons: [],
    unknown: [],
    window: { startAt: 0, endAt: 1, durationMs: 1, startIso: null, endIso: null },
    coverage: [],
    metadata: { ok: true, issues: [], constraints: {} },
    stages: input.stages,
    directions: [],
    initial: { ok: true, venueState: {}, initialNavUsd: 20 },
    inventory: {
      actualDirectionCount: 2,
      twoWay: true,
      recyclable: true,
      minimumBalances: {},
      finalBaseQty: {},
      directionSequence: [],
    },
    liquidation: {
      complete: true,
      residualBaseQty: '0',
      grossProceedsUsd: 0,
      feeUsd: 0,
      strategyPnlUsd: 0,
      cashConservation: {
        expectedFinalCashUsd: '20',
        actualFinalCashUsd: '20',
        differenceUsd: '0',
        balanced: true,
      },
      venues: {},
    },
    sample: {
      durationMs: 3600000,
      durationReady: true,
      completeFills: 50,
      fillReady: true,
      sampleReady: true,
      firstHalf: { durationMs: 1800000, completeFills: 25 },
      secondHalf: { durationMs: 1800000, completeFills: 25 },
      splitPreviewReady: false,
    },
    rejections: {},
    topFailureReasons: [],
  };
}

describe('ds-l signal funnel windows', () => {
  it('uses the common both-venue overlap', () => {
    expect(
      computeCoverageWindow(
        [
          { venueId: 'gateio', firstAt: 1000, lastAt: 9000 },
          { venueId: 'bitget', firstAt: 2000, lastAt: 8000 },
        ],
        ['gateio', 'bitget'],
      ),
    ).toEqual({ startAt: 2000, endAt: 8000, durationMs: 6000 });
  });

  it('rejects missing or non-overlapping venues', () => {
    expect(
      computeCoverageWindow([{ venueId: 'gateio', firstAt: 1, lastAt: 2 }], ['gateio', 'bitget']),
    ).toBeNull();
    expect(
      computeCoverageWindow(
        [
          { venueId: 'gateio', firstAt: 1000, lastAt: 2000 },
          { venueId: 'bitget', firstAt: 3000, lastAt: 4000 },
        ],
        ['gateio', 'bitget'],
      ),
    ).toBeNull();
  });

  it('rejects a requested fixed window unless both venue coverages contain it', () => {
    const coverage = [
      { venueId: 'gateio', firstAt: 1_000, lastAt: 9_000 },
      { venueId: 'bitget', firstAt: 2_000, lastAt: 8_000 },
    ];
    expect(
      computeCoverageWindow(coverage, ['gateio', 'bitget'], { startAt: 2_000, endAt: 8_000 }),
    ).toEqual({
      startAt: 2_000,
      endAt: 8_000,
      durationMs: 6_000,
    });
    expect(
      computeCoverageWindow(coverage, ['gateio', 'bitget'], { startAt: 1_500, endAt: 8_000 }),
    ).toBeNull();
    expect(
      computeCoverageWindow(coverage, ['gateio', 'bitget'], { startAt: 2_000, endAt: 8_001 }),
    ).toBeNull();
  });
});

describe('ds-l singleton database snapshots', () => {
  it('freezes one consistent view while the source database keeps writing', () => {
    const root = mkdtempSync(join(tmpdir(), 'ds-l-snapshot-'));
    try {
      const sourcePath = join(root, 'source.sqlite');
      const writer = new DatabaseSync(sourcePath);
      writer.exec('PRAGMA journal_mode = WAL;');
      writer.exec('CREATE TABLE tick_books (id INTEGER PRIMARY KEY, venue_id TEXT);');
      writer.exec("INSERT INTO tick_books (venue_id) VALUES ('gateio');");
      const snapshot = snapshotSqliteDatabase(sourcePath, join(root, 'snapshots'), 'strict-l');
      writer.exec("INSERT INTO tick_books (venue_id) VALUES ('bitget');");

      const snapshotDb = new DatabaseSync(snapshot.snapshotPath, { readOnly: true });
      try {
        expect(snapshotDb.prepare('SELECT COUNT(*) AS n FROM tick_books').get()).toEqual({ n: 1 });
      } finally {
        snapshotDb.close();
      }
      expect(writer.prepare('SELECT COUNT(*) AS n FROM tick_books').get()).toEqual({ n: 2 });
      expect(snapshot.sha256).toHaveLength(64);
      expect(snapshot.snapshotKind).toBe('sqlite_vacuum_into');
      writer.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('ds-l signal funnel executable depth', () => {
  it('walks actual levels and charges both taker fees', () => {
    const probe = evaluateDepthProbe({
      buyBook: { bids: [['99', '10']], asks: [['100', '1']] },
      sellBook: { bids: [['102', '1']], asks: [['103', '10']] },
      requestedQuoteUsd: D('5'),
      buyFeeBps: D('2.97'),
      sellFeeBps: D('2'),
      minNetBps: D('0'),
    });
    expect(probe.ok).toBe(true);
    expect(probe.reason).toBeNull();
    expect(probe.baseAmount.toFixed()).toBe('0.04998515');
    expect(probe.buyQuoteUsd.toFixed()).toBe('5');
    expect(probe.sellQuoteUsd.toFixed()).toBe(D('0.04998515').mul(D('102')).toFixed());
    expect(probe.netBps!.toFixed(8)).toBe('194.93120588');
    expect(probe.netBps!.gt(D('190'))).toBe(true);
  });

  it('rejects a spread that does not clear the fee floor', () => {
    const probe = evaluateDepthProbe({
      buyBook: { bids: [['99', '10']], asks: [['100', '1']] },
      sellBook: { bids: [['100.01', '1']], asks: [['101', '10']] },
      requestedQuoteUsd: D('5'),
      buyFeeBps: D('2.97'),
      sellFeeBps: D('2'),
      minNetBps: D('0'),
    });
    expect(probe.ok).toBe(false);
    expect(probe.reason).toBe('below_net_threshold');
  });

  it('walks only up to available depth and reports partial fill', () => {
    const buy = walkRawBuyAsks([['100', '0.01']], D('5'));
    expect(buy.filled).toBe(false);
    expect(buy.baseAmount.toFixed()).toBe('0.01');
    const sell = walkRawSellBids([['101', '0.005']], D('0.01'));
    expect(sell.filled).toBe(false);
    expect(sell.baseAmount.toFixed()).toBe('0.005');
  });
});

describe('ds-l received-asset seed accounting', () => {
  it('builds net base inventory and does not charge the buy fee from cash', () => {
    const built = buildInitialStates({
      symbol: 'AAA/USDT',
      venues: ['gateio'],
      latest: new Map([
        [
          'gateio',
          {
            id: 1,
            venueId: 'gateio',
            exchangeSymbol: 'AAAUSDT',
            fetchedAt: 1_000,
            bids: [['99', '100']],
            asks: [['100', '100']],
            topBid: D('99'),
            topAsk: D('100'),
          },
        ],
      ]),
      startAt: 1_000,
      maxBookAgeMs: 1_000,
      fees: { gateio: D('100') },
      constraints: new Map([
        ['gateio', { amountStep: D('0.001'), minAmount: D('0.001'), minNotional: D('0') }],
      ]),
      initialUsdt: D('5'),
      initialBaseUsd: D('5'),
      unknown: [],
    });

    expect(built.initialNavUsd.toFixed()).toBe('10');
    expect(built.cashAfterInitialBuild.toFixed()).toBe('5');
    expect(built.states.get('gateio')?.base.toFixed()).toBe('0.0495');
    expect(built.venueState.gateio?.buildGrossBaseQty).toBe('0.05');
    expect(built.venueState.gateio?.buildBuyFeeBaseQty).toBe('0.0005');
    expect(built.venueState.gateio?.usdtUsd).toBe(5);
  });
});

describe('ds-l signal funnel order constraints', () => {
  const constraint: TakerOrderConstraint = {
    amountStep: D('0.01'),
    minAmount: D('0.01'),
    minNotional: D('1'),
  };

  it('rejects quantities below the amount step', () => {
    const classification = classifyOrderConstraint({
      targetBase: D('0.005'),
      constraint,
      referencePrice: D('100'),
    });
    expect(classification.ok).toBe(false);
    expect(classification.reason).toBe('below_amount_step');
  });

  it('rejects quantities below minimum amount', () => {
    const classification = classifyOrderConstraint({
      targetBase: D('0.005'),
      constraint: { ...constraint, amountStep: D('0.001') },
      referencePrice: D('100'),
    });
    expect(classification.ok).toBe(false);
    expect(classification.reason).toBe('below_min_amount');
  });

  it('rejects quantities below minimum notional', () => {
    const classification = classifyOrderConstraint({
      targetBase: D('0.05'),
      constraint: { ...constraint, minNotional: D('10') },
      referencePrice: D('100'),
    });
    expect(classification.ok).toBe(false);
    expect(classification.reason).toBe('below_min_notional');
  });

  it('floors a valid quantity to the common step', () => {
    const classification = classifyOrderConstraint({
      targetBase: D('0.059'),
      constraint,
      referencePrice: D('100'),
    });
    expect(classification.ok).toBe(true);
    expect(classification.quantity!.toFixed()).toBe('0.05');
  });
});

describe('ds-l signal funnel verdicts and ranking', () => {
  it('passes only with complete structural evidence and sample readiness', () => {
    expect(
      deriveFunnelVerdict({
        stages: stages(),
        actualDirectionCount: 2,
        sampleReady: true,
        unknown: [],
      }).status,
    ).toBe('STRUCTURAL_PASS');
    expect(
      deriveFunnelVerdict({
        stages: stages(),
        actualDirectionCount: 2,
        sampleReady: false,
        unknown: [],
      }).status,
    ).toBe('INSUFFICIENT_SAMPLE');
  });

  it('never lets UNKNOWN pass even when counts look complete', () => {
    expect(
      deriveFunnelVerdict({
        stages: stages(),
        actualDirectionCount: 2,
        sampleReady: true,
        unknown: ['missing_final_book:gateio'],
      }).status,
    ).toBe('UNKNOWN');
  });

  it('marks one-way complete fills as a failure', () => {
    const verdict = deriveFunnelVerdict({
      stages: stages(),
      actualDirectionCount: 1,
      sampleReady: true,
      unknown: [],
    });
    expect(verdict.status).toBe('FAIL');
    expect(verdict.reasons).toContain('ONE_WAY_ONLY');
  });

  it('ranks a further reached funnel above a zero-fill failure', () => {
    const ranked = rankCoinResults([
      result({
        dataset: 'strict-k',
        base: 'ZERO',
        status: 'FAIL',
        stages: stages({ dedupFillEvents: 0, completeFillEvents: 0, liquidationComplete: false }),
      }),
      result({
        dataset: 'strict-k',
        base: 'FIVE',
        status: 'UNKNOWN',
        stages: stages({ dedupFillEvents: 5, completeFillEvents: 5, liquidationComplete: false }),
      }),
    ]);
    expect(ranked[0]!.base).toBe('FIVE');
  });
});
