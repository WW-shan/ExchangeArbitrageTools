import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Decimal } from '@arb/core';
import {
  analyzeTradeTape,
  computeMinuteGapMetrics,
  snapshotSqliteDatabase,
  type TradePrint,
} from '../ds-k-next-pool.js';

function print(
  timestamp: number,
  price: string,
  side: 'buy' | 'sell' | null,
  amount = '10',
): TradePrint {
  return { timestamp, price: new Decimal(price), amount: new Decimal(amount), side };
}

describe('ds-k-next-pool trade evidence', () => {
  it('counts two-sided aggressor activity and recent public prints', () => {
    const now = 1_060_000;
    const metrics = analyzeTradeTape(
      [
        print(now - 120_000, '1.00', 'buy'),
        print(now - 60_000, '1.01', 'sell'),
        print(now - 30_000, '1.02', 'buy'),
      ],
      now,
    );

    expect(metrics.trades).toBe(3);
    expect(metrics.buyAggressorTrades).toBe(2);
    expect(metrics.sellAggressorTrades).toBe(1);
    expect(metrics.sideBalance).toBeCloseTo(2 / 3, 12);
    expect(metrics.recent5mTrades).toBe(3);
    expect(metrics.lastTradeAgeMs).toBe(30_000);
    expect(metrics.tradesPerMinute).toBeCloseTo(2, 12);
  });

  it('measures minute price gaps only inside the requested live window', () => {
    const gate = [
      print(900_000, '0.90', 'buy'),
      print(1_000_000, '1.00', 'buy'),
      print(1_060_000, '1.00', 'sell'),
    ];
    const bitget = [
      print(900_000, '1.10', 'sell'),
      print(1_000_000, '0.99', 'sell'),
      print(1_060_000, '1.01', 'buy'),
    ];

    const recent = computeMinuteGapMetrics(gate, bitget, 10, 120_000);
    expect(recent.commonMinutes).toBe(2);
    expect(recent.deviationMinutes).toBe(2);
    expect(recent.deviationRate).toBe(1);
    expect(recent.signFlips).toBe(1);

    const all = computeMinuteGapMetrics(gate, bitget, 10);
    expect(all.commonMinutes).toBe(3);
    expect(all.deviationMinutes).toBe(3);
    expect(all).not.toHaveProperty('fills');
  });

  it('freezes activity database reads while the source continues writing', () => {
    const root = mkdtempSync(join(tmpdir(), 'ds-k-next-pool-snapshot-'));
    try {
      const sourcePath = join(root, 'public-trades.sqlite');
      const writer = new DatabaseSync(sourcePath);
      writer.exec('PRAGMA journal_mode = WAL;');
      writer.exec('CREATE TABLE public_trades (id INTEGER PRIMARY KEY, venue_id TEXT);');
      writer.exec("INSERT INTO public_trades (venue_id) VALUES ('gateio');");
      const snapshot = snapshotSqliteDatabase(sourcePath, join(root, 'snapshots'), 'activity');
      writer.exec("INSERT INTO public_trades (venue_id) VALUES ('bitget');");

      const snapshotDb = new DatabaseSync(snapshot.snapshotPath, { readOnly: true });
      try {
        expect(snapshotDb.prepare('SELECT COUNT(*) AS n FROM public_trades').get()).toEqual({
          n: 1,
        });
      } finally {
        snapshotDb.close();
      }
      expect(writer.prepare('SELECT COUNT(*) AS n FROM public_trades').get()).toEqual({ n: 2 });
      expect(snapshot.sha256).toHaveLength(64);
      writer.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
