import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Decimal } from '@arb/core';
import { afterEach, describe, expect, it } from 'vitest';
import { verifyOrdinarySpotReceivedAssetFeeModel } from '../lib/spot-fee-model.js';

const SCRIPT = resolve('scripts/extract-fee-evidence.ts');
const TSX = resolve('node_modules/tsx/dist/cli.mjs');
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'extract-fee-evidence-'));
  roots.push(root);
  return root;
}

function run(args: readonly string[]): ReturnType<typeof spawnSync> {
  return spawnSync(process.execPath, [TSX, SCRIPT, ...args], {
    cwd: process.cwd(),
    encoding: 'utf8',
  });
}

describe('extract-fee-evidence CLI', () => {
  it('writes UNKNOWN_TECHNICAL and no report when no filled order history exists', () => {
    const root = tempRoot();
    const dbPath = join(root, 'orders.sqlite');
    const reportPath = join(root, 'report.json');
    const auditPath = join(root, 'audit.json');
    const database = new DatabaseSync(dbPath);
    database.exec(`
      CREATE TABLE orders (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        venue_id TEXT NOT NULL,
        symbol TEXT NOT NULL,
        side TEXT NOT NULL,
        type TEXT NOT NULL,
        status TEXT NOT NULL,
        filled_amount TEXT NOT NULL,
        fee TEXT,
        fee_currency TEXT
      )
    `);
    database.close();

    const result = run([
      '--db',
      dbPath,
      '--venues',
      'gateio,bitget',
      '--taker-fees',
      'gateio=20,bitget=10',
      '--generated-at',
      '2026-12-04T00:00:00.000Z',
      '--out',
      reportPath,
      '--audit-out',
      auditPath,
    ]);
    expect(result.status).toBe(1);
    expect(existsSync(reportPath)).toBe(false);
    const audit = JSON.parse(readFileSync(auditPath, 'utf8')) as {
      status: string;
      sourceSha256: string;
      reasons: string[];
    };
    expect(audit.status).toBe('UNKNOWN_TECHNICAL');
    expect(audit.sourceSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(audit.reasons).toEqual(
      expect.arrayContaining([
        'no_buy_fee_observations:gateio',
        'no_sell_fee_observations:gateio',
        'no_buy_fee_observations:bitget',
        'no_sell_fee_observations:bitget',
      ]),
    );
  });

  it('writes a strict-eligible report from JSONL fills and binds its digest', () => {
    const root = tempRoot();
    const inputPath = join(root, 'fills.jsonl');
    const reportPath = join(root, 'report.json');
    const auditPath = join(root, 'audit.json');
    const rows = [
      {
        venueId: 'gateio',
        symbol: 'ABC/USDT',
        side: 'buy',
        amount: '10',
        fee: { currency: 'ABC', cost: '0.02' },
      },
      {
        venueId: 'gateio',
        symbol: 'ABC/USDT',
        side: 'sell',
        amount: '9',
        fee: { currency: 'USDT', cost: '0.018' },
      },
      {
        venueId: 'bitget',
        symbol: 'ABC/USDT',
        side: 'buy',
        amount: '10',
        fee: { currency: 'ABC', cost: '0.02' },
      },
      {
        venueId: 'bitget',
        symbol: 'ABC/USDT',
        side: 'sell',
        amount: '9',
        fee: { currency: 'USDT', cost: '0.018' },
      },
    ];
    writeFileSync(inputPath, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');

    const result = run([
      '--input',
      inputPath,
      '--venues',
      'gateio,bitget',
      '--taker-fees',
      'gateio=20,bitget=10',
      '--generated-at',
      '2026-12-04T00:00:00.000Z',
      '--out',
      reportPath,
      '--audit-out',
      auditPath,
    ]);
    expect(result.status).toBe(0);
    const audit = JSON.parse(readFileSync(auditPath, 'utf8')) as { status: string };
    expect(audit.status).toBe('STRICT_ELIGIBLE');
    const verified = verifyOrdinarySpotReceivedAssetFeeModel({
      venues: ['gateio', 'bitget'],
      feesBps: { gateio: new Decimal('20'), bitget: new Decimal('10') },
      evidencePath: reportPath,
    });
    expect(verified.strictEligible).toBe(true);
    expect(verified.reasons).toEqual([]);
  });

  it('keeps a venue-scoped fee asset alias within that venue', () => {
    const root = tempRoot();
    const inputPath = join(root, 'fills.jsonl');
    const reportPath = join(root, 'report.json');
    const auditPath = join(root, 'audit.json');
    const rows = [
      {
        venueId: 'gateio',
        symbol: 'ABC/USDT',
        side: 'buy',
        amount: '10',
        fee: { currency: 'ABC', cost: '0.02' },
      },
      {
        venueId: 'gateio',
        symbol: 'ABC/USDT',
        side: 'sell',
        amount: '9',
        fee: { currency: 'USDT', cost: '0.018' },
      },
      {
        venueId: 'gateio',
        symbol: 'ABC/USDT',
        side: 'sell',
        amount: '9',
        fee: { currency: 'USDT_ERC20', cost: '0.018' },
      },
      {
        venueId: 'bitget',
        symbol: 'ABC/USDT',
        side: 'buy',
        amount: '10',
        fee: { currency: 'ABC', cost: '0.02' },
      },
      {
        venueId: 'bitget',
        symbol: 'ABC/USDT',
        side: 'sell',
        amount: '9',
        fee: { currency: 'USDT', cost: '0.018' },
      },
      {
        venueId: 'bitget',
        symbol: 'ABC/USDT',
        side: 'sell',
        amount: '9',
        fee: { currency: 'USDT_ERC20', cost: '0.018' },
      },
    ];
    writeFileSync(inputPath, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');

    const result = run([
      '--input',
      inputPath,
      '--venues',
      'gateio,bitget',
      '--taker-fees',
      'gateio=20,bitget=10',
      '--fee-asset-alias',
      'bitget:USDT_ERC20=USDT',
      '--generated-at',
      '2026-12-04T00:00:00.000Z',
      '--out',
      reportPath,
      '--audit-out',
      auditPath,
    ]);

    expect(result.status).toBe(0);
    const audit = JSON.parse(readFileSync(auditPath, 'utf8')) as {
      venues: Record<
        string,
        { orders: number; buyOrders: number; sellOrders: number; excludedAliasOrders: number }
      >;
    };
    expect(audit.venues.gateio).toMatchObject({
      orders: 2,
      buyOrders: 1,
      sellOrders: 1,
      excludedAliasOrders: 1,
    });
    expect(audit.venues.bitget).toMatchObject({
      orders: 3,
      buyOrders: 1,
      sellOrders: 2,
      excludedAliasOrders: 0,
    });
  });
});
