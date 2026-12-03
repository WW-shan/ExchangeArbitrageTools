import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { Decimal } from '@arb/core';
import { describe, expect, it } from 'vitest';
import {
  buildTradeActivityPrefix,
  chooseFixedWindow,
  discoverSourceInventory,
  discoverSourcePairs,
  evaluateExecutablePair,
  isDatabaseActive,
  normalizeDbStem,
  testWindowContains,
  tradeActivityAtOrBefore,
  trainingWindowContains,
  type MarketCoverageRow,
} from '../ds-k-historical-scan.js';

function d(value: string): Decimal {
  return new Decimal(value);
}

function coverageRow(input: {
  venueId: string;
  firstAt: number;
  lastAt: number;
  websocketRows?: number;
}): MarketCoverageRow {
  return {
    venueId: input.venueId,
    symbol: 'TST/USDT',
    tickRows: input.websocketRows ?? 10,
    websocketRows: input.websocketRows ?? 10,
    errorRows: 0,
    missingSourceRows: 0,
    tradeRows: 2,
    usableTradeRows: 2,
    watchProvenance: true,
    firstAt: input.firstAt,
    lastAt: input.lastAt,
    tradeFirstAt: input.firstAt,
    tradeLastAt: input.lastAt,
  };
}

describe('ds-k historical source discovery', () => {
  it('normalizes standard tick and trade database names', () => {
    expect(normalizeDbStem('ws-ticks.sqlite')).toBe('');
    expect(normalizeDbStem('public-trades.sqlite')).toBe('');
    expect(normalizeDbStem('ws-long.sqlite')).toBe('long');
    expect(normalizeDbStem('trades-long.sqlite')).toBe('long');
    expect(normalizeDbStem('candidate-pool-ws-ticks.sqlite')).toBe('candidate-pool');
    expect(normalizeDbStem('candidate-public-trades.sqlite')).toBe('candidate');
    expect(normalizeDbStem('acn-ws-ticks.sqlite')).toBe('acn');
  });

  it('pairs combined and adjacent databases while excluding strict-k', () => {
    const root = mkdtempSync(join(tmpdir(), 'ds-k-scan-'));
    try {
      const combinedDir = join(root, 'combined');
      const separateDir = join(root, 'separate');
      const excludedDir = join(root, 'strict-k');
      mkdirSync(combinedDir);
      mkdirSync(separateDir);
      mkdirSync(excludedDir);
      const combined = new DatabaseSync(join(combinedDir, 'session.sqlite'));
      combined.exec(`
        CREATE TABLE tick_books (id INTEGER);
        CREATE TABLE public_trades (id INTEGER);
        CREATE TABLE public_trade_stream_events (id INTEGER);
      `);
      combined.close();
      const ticks = new DatabaseSync(join(separateDir, 'ws-ticks.sqlite'));
      ticks.exec('CREATE TABLE tick_books (id INTEGER);');
      ticks.close();
      const trades = new DatabaseSync(join(separateDir, 'public-trades.sqlite'));
      trades.exec(`
        CREATE TABLE public_trades (id INTEGER);
        CREATE TABLE public_trade_stream_events (id INTEGER);
      `);
      trades.close();
      const excluded = new DatabaseSync(join(excludedDir, 'session.sqlite'));
      excluded.exec(`
        CREATE TABLE tick_books (id INTEGER);
        CREATE TABLE public_trades (id INTEGER);
      `);
      excluded.close();

      const pairs = discoverSourcePairs(root);
      expect(pairs).toHaveLength(2);
      expect(pairs.some((pair) => pair.combined && pair.label.includes('combined'))).toBe(true);
      expect(
        pairs.some(
          (pair) =>
            !pair.combined &&
            pair.ticksDbPath.endsWith('ws-ticks.sqlite') &&
            pair.tradesDbPath.endsWith('public-trades.sqlite'),
        ),
      ).toBe(true);
      expect(pairs.some((pair) => pair.ticksDbPath.includes('strict-k'))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('does not sample a database with a live WAL sidecar', () => {
    const root = mkdtempSync(join(tmpdir(), 'ds-k-active-scan-'));
    try {
      const activeDir = join(root, 'strict-l-capture');
      mkdirSync(activeDir);
      const activePath = join(activeDir, 'ws-ticks.sqlite');
      const active = new DatabaseSync(activePath);
      active.exec('CREATE TABLE tick_books (id INTEGER); CREATE TABLE public_trades (id INTEGER);');
      active.close();
      writeFileSync(`${activePath}-wal`, 'pending-wal');
      writeFileSync(`${activePath}-shm`, 'shared-memory');

      expect(isDatabaseActive(activePath)).toBe(true);
      const discovery = discoverSourceInventory(root);
      expect(discovery.pairs).toHaveLength(0);
      expect(discovery.skippedActive).toHaveLength(1);
      expect(discovery.skippedActive[0]!.path).toBe(activePath);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('fixed auditable windows', () => {
  it('uses both-venue overlap and the ex-ante maximum window', () => {
    const window = chooseFixedWindow(
      [
        coverageRow({ venueId: 'gateio', firstAt: 1_000, lastAt: 100_000 }),
        coverageRow({ venueId: 'bitget', firstAt: 2_000, lastAt: 80_000 }),
      ],
      60_000,
    );
    expect(window).toEqual({
      startAt: 2_000,
      endAt: 62_000,
      durationMs: 60_000,
      venueFirstAt: { gateio: 1_000, bitget: 2_000 },
      venueLastAt: { gateio: 100_000, bitget: 80_000 },
    });
  });

  it('rejects a one-venue or empty overlap', () => {
    expect(
      chooseFixedWindow(
        [coverageRow({ venueId: 'gateio', firstAt: 1_000, lastAt: 2_000 })],
        60_000,
      ),
    ).toBeNull();
    expect(
      chooseFixedWindow(
        [
          coverageRow({ venueId: 'gateio', firstAt: 1_000, lastAt: 2_000 }),
          coverageRow({ venueId: 'bitget', firstAt: 3_000, lastAt: 4_000 }),
        ],
        60_000,
      ),
    ).toBeNull();
  });

  it('uses [start, cutoff) for train and [cutoff, end] for test', () => {
    expect(trainingWindowContains(1_000, 1_000, 2_000)).toBe(true);
    expect(trainingWindowContains(2_000, 1_000, 2_000)).toBe(false);
    expect(testWindowContains(2_000, 2_000, 3_000)).toBe(true);
    expect(testWindowContains(3_000, 2_000, 3_000)).toBe(true);
    expect(testWindowContains(3_001, 2_000, 3_000)).toBe(false);
  });
});

describe('executable pair screening', () => {
  const constraint = {
    amountStep: d('0.01'),
    minAmount: d('0.01'),
    minNotional: d('1'),
  };

  it('does not report a gross edge when legal amount rounding destroys it', () => {
    const result = evaluateExecutablePair({
      buyBook: { asks: [{ price: d('100'), amount: d('1') }] },
      sellBook: { bids: [{ price: d('102'), amount: d('1') }] },
      requestedQuoteUsd: d('5'),
      buyFeeBps: d('2.97'),
      sellFeeBps: d('2'),
      constraint,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.evaluation.baseAmount.toFixed()).toBe('0.04');
    expect(result.evaluation.buyQuoteUsd.toFixed()).toBe('5');
    expect(result.evaluation.sellQuoteUsd.toFixed()).toBe('4.08');
    expect(result.evaluation.netBps.toNumber()).toBeCloseTo(-1841.632, 6);
    expect(result.evaluation.buyLevelsConsumed).toBe(1);
    expect(result.evaluation.sellLevelsConsumed).toBe(1);
  });

  it('charges buy fees from base and sell fees from quote on a fine-grained legal fill', () => {
    const result = evaluateExecutablePair({
      buyBook: { asks: [{ price: d('100'), amount: d('1') }] },
      sellBook: { bids: [{ price: d('102'), amount: d('1') }] },
      requestedQuoteUsd: d('5'),
      buyFeeBps: d('2.97'),
      sellFeeBps: d('2'),
      constraint: { ...constraint, amountStep: d('0.000001'), minAmount: d('0.000001') },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.evaluation.baseAmount.toFixed()).toBe('0.049985');
    expect(result.evaluation.sellQuoteUsd.toFixed()).toBe('5.09847');
    expect(result.evaluation.buyFeeUsd.toFixed()).toBe('0.001485');
    expect(result.evaluation.sellFeeUsd.toFixed()).toBe('0.001019694');
    expect(result.evaluation.cashFlowUsd.toFixed()).toBe('0.097450306');
  });

  it('rejects a quantity below the common minimum notional', () => {
    const result = evaluateExecutablePair({
      buyBook: { asks: [{ price: d('100'), amount: d('1') }] },
      sellBook: { bids: [{ price: d('102'), amount: d('1') }] },
      requestedQuoteUsd: d('2.5'),
      buyFeeBps: d('2.97'),
      sellFeeBps: d('2'),
      constraint: { ...constraint, minNotional: d('3') },
    });
    expect(result).toEqual({ ok: false, reason: 'below_order_constraints' });
  });

  it('rejects a pair whose buy clip does not have full displayed depth', () => {
    const result = evaluateExecutablePair({
      buyBook: { asks: [{ price: d('100'), amount: d('0.01') }] },
      sellBook: { bids: [{ price: d('102'), amount: d('1') }] },
      requestedQuoteUsd: d('5'),
      buyFeeBps: d('2.97'),
      sellFeeBps: d('2'),
      constraint,
    });
    expect(result).toEqual({ ok: false, reason: 'insufficient_buy_depth' });
  });
});

describe('public trade coverage prefix', () => {
  it('counts only trades already received on each execution side', () => {
    const prefix = buildTradeActivityPrefix([
      { availableAt: 300, aggressorSide: 'buy', quantity: d('0.5') },
      { availableAt: 100, aggressorSide: 'buy', quantity: d('1.5') },
      { availableAt: 200, aggressorSide: 'sell', quantity: d('2') },
    ]);
    expect(tradeActivityAtOrBefore(prefix, 99)).toEqual({
      buyAggressorCount: 0,
      sellAggressorCount: 0,
      buyAggressorBaseQty: d('0'),
      sellAggressorBaseQty: d('0'),
    });
    const at150 = tradeActivityAtOrBefore(prefix, 150);
    expect(at150.buyAggressorCount).toBe(1);
    expect(at150.sellAggressorCount).toBe(0);
    expect(at150.buyAggressorBaseQty.toFixed()).toBe('1.5');
    expect(at150.sellAggressorBaseQty.toFixed()).toBe('0');
    const at250 = tradeActivityAtOrBefore(prefix, 250);
    expect(at250.buyAggressorCount).toBe(1);
    expect(at250.sellAggressorCount).toBe(1);
    expect(at250.sellAggressorBaseQty.toFixed()).toBe('2');
    const at300 = tradeActivityAtOrBefore(prefix, 300);
    expect(at300.buyAggressorCount).toBe(2);
    expect(at300.buyAggressorBaseQty.toFixed()).toBe('2');
  });
});
