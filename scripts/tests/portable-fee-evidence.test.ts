import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Decimal } from '@arb/core';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildPortableFeeEvidence,
  parseFeeEvidenceObservationsJsonl,
  readFeeEvidenceObservationsFromSqlite,
  type ObservedOrdinarySpotFeeFill,
} from '../lib/portable-fee-evidence.js';
import { verifyOrdinarySpotReceivedAssetFeeModel } from '../lib/spot-fee-model.js';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'portable-fee-evidence-'));
  roots.push(root);
  return root;
}

function fill(overrides: Partial<ObservedOrdinarySpotFeeFill> = {}): ObservedOrdinarySpotFeeFill {
  return {
    venueId: 'gateio',
    symbol: 'ABC/USDT',
    side: 'buy',
    type: 'limit',
    status: 'closed',
    filledAmount: '10',
    feeAmount: '0.02',
    feeCurrency: 'ABC',
    ...overrides,
  };
}

function validFills(): ObservedOrdinarySpotFeeFill[] {
  return [
    fill(),
    fill({ side: 'buy', feeCurrency: 'ABC', filledAmount: '5', feeAmount: '0.01' }),
    fill({ side: 'sell', feeCurrency: 'USDT', filledAmount: '8', feeAmount: '0.016' }),
    fill({ venueId: 'bitget', side: 'buy', feeCurrency: 'ABC', feeAmount: '0.01' }),
    fill({ venueId: 'bitget', side: 'sell', feeCurrency: 'USDT', feeAmount: '0.016' }),
  ];
}

function build(fills: readonly ObservedOrdinarySpotFeeFill[] = validFills()) {
  return buildPortableFeeEvidence({
    observations: fills,
    venues: ['gateio', 'bitget'],
    takerFeesBps: { gateio: '20', bitget: '10' },
    generatedAt: '2026-12-04T00:00:00.000Z',
    source: 'test_order_history',
    sourceSha256: 'a'.repeat(64),
  });
}

function reportWithOrderCount(orders: number | undefined): Record<string, unknown> {
  const result = build();
  if (!result.ok) throw new Error('test fixture fee evidence must be valid');
  const venues = Object.fromEntries(
    Object.entries(result.report.venues).map(([venueId, venue]) => {
      const rewritten: Record<string, unknown> = { ...venue };
      if (orders === undefined) delete rewritten.orders;
      else rewritten.orders = orders;
      return [venueId, rewritten];
    }),
  );
  const body = Object.fromEntries(
    Object.entries(result.report).filter(([key]) => key !== 'evidenceSha256'),
  );
  body.venues = venues;
  return {
    ...body,
    evidenceSha256: createHash('sha256').update(JSON.stringify(body)).digest('hex'),
  };
}

describe('portable ordinary-spot fee evidence extraction', () => {
  it('builds a hash-bound report that satisfies the existing strict fee gate', () => {
    const result = build();
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.report.venues.gateio).toMatchObject({
      takerBps: '20',
      orders: 3,
      buyOrders: 2,
      sellOrders: 1,
      buyFeeCurrency: 'base',
      sellFeeCurrency: 'quote',
      excludedAliasOrders: 0,
    });
    expect(result.report.venues.bitget).toMatchObject({
      takerBps: '10',
      orders: 2,
      buyOrders: 1,
      sellOrders: 1,
    });

    const body = Object.fromEntries(
      Object.entries(result.report).filter(([key]) => key !== 'evidenceSha256'),
    );
    expect(result.report.evidenceSha256).toBe(
      createHash('sha256').update(JSON.stringify(body)).digest('hex'),
    );

    const root = tempRoot();
    const reportPath = join(root, 'report.json');
    writeFileSync(reportPath, result.reportBytes);
    const verified = verifyOrdinarySpotReceivedAssetFeeModel({
      venues: ['gateio', 'bitget'],
      feesBps: { gateio: new Decimal('20'), bitget: new Decimal('10') },
      evidencePath: reportPath,
    });
    expect(verified.strictEligible).toBe(true);
    expect(verified.reasons).toEqual([]);
  });

  it.each([
    { label: 'zero', orders: 0 },
    { label: 'missing', orders: undefined as number | undefined },
  ])('rejects strict fee rates when report orders are $label', ({ orders }) => {
    const root = tempRoot();
    const reportPath = join(root, 'report.json');
    writeFileSync(reportPath, JSON.stringify(reportWithOrderCount(orders)));

    const verified = verifyOrdinarySpotReceivedAssetFeeModel({
      venues: ['gateio', 'bitget'],
      feesBps: { gateio: new Decimal('20'), bitget: new Decimal('10') },
      evidencePath: reportPath,
    });

    expect(verified.rateEvidenceVerified).toBe(false);
    expect(verified.strictEligible).toBe(false);
    expect(verified.reasons).toEqual(
      expect.arrayContaining([
        'portable_fee_orders_invalid:gateio',
        'portable_fee_orders_invalid:bitget',
      ]),
    );
  });

  it('excludes explicitly aliased fee assets without inventing a substring match', () => {
    const result = buildPortableFeeEvidence({
      observations: [
        ...validFills(),
        fill({ venueId: 'bitget', side: 'sell', feeCurrency: 'USDT_ERC20' }),
        fill({ venueId: 'bitget', side: 'sell', feeCurrency: 'USDT_NEW' }),
      ],
      venues: ['gateio', 'bitget'],
      takerFeesBps: { gateio: '20', bitget: '10' },
      generatedAt: '2026-12-04T00:00:00.000Z',
      source: 'test_order_history',
      sourceSha256: 'b'.repeat(64),
      feeAssetAliases: { USDT_ERC20: 'USDT' },
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.report.venues.bitget).toMatchObject({
      orders: 3,
      buyOrders: 1,
      sellOrders: 2,
      excludedAliasOrders: 1,
    });
  });

  it('ignores zero-filled order rows without treating them as failed fee evidence', () => {
    const result = build([
      ...validFills(),
      fill({ status: 'pending', filledAmount: '0', feeAmount: '0', feeCurrency: null }),
    ]);
    expect(result.ok).toBe(true);
  });

  it('fails closed when a platform-token deduction is observed', () => {
    const result = build([...validFills(), fill({ feeCurrency: 'GT' })]);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reasons).toContain('platform_token_deduction_observed:gateio:GT');
  });

  it('fails closed on a missing fee currency or a non-positive fee', () => {
    const missing = build([...validFills(), fill({ feeCurrency: null })]);
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.reasons).toContain('fee_currency_missing:gateio');

    const zero = build([...validFills(), fill({ feeAmount: '0' })]);
    expect(zero.ok).toBe(false);
    if (!zero.ok) expect(zero.reasons).toContain('non_positive_fee_observed:gateio');
  });

  it('fails closed when a buy fee is not charged in base or a sell fee is not charged in quote', () => {
    const wrongBuy = build([...validFills(), fill({ side: 'buy', feeCurrency: 'USDT' })]);
    expect(wrongBuy.ok).toBe(false);
    if (!wrongBuy.ok) {
      expect(wrongBuy.reasons).toContain('buy_fee_currency_not_base:gateio');
    }

    const wrongSell = build([...validFills(), fill({ side: 'sell', feeCurrency: 'ABC' })]);
    expect(wrongSell.ok).toBe(false);
    if (!wrongSell.ok) {
      expect(wrongSell.reasons).toContain('sell_fee_currency_not_quote:gateio');
    }
  });

  it('does not accept zero fee rates or missing buy/sell observations as strict evidence', () => {
    const zeroRate = buildPortableFeeEvidence({
      observations: validFills(),
      venues: ['gateio', 'bitget'],
      takerFeesBps: { gateio: '0', bitget: '10' },
      generatedAt: '2026-12-04T00:00:00.000Z',
      source: 'test_order_history',
      sourceSha256: 'c'.repeat(64),
    });
    expect(zeroRate.ok).toBe(false);
    if (!zeroRate.ok) expect(zeroRate.reasons).toContain('taker_fee_zero:gateio');

    const oneSided = build([
      fill(),
      fill({ venueId: 'bitget', side: 'sell', feeCurrency: 'USDT' }),
    ]);
    expect(oneSided.ok).toBe(false);
    if (!oneSided.ok) {
      expect(oneSided.reasons).toEqual(
        expect.arrayContaining([
          'no_buy_fee_observations:bitget',
          'no_sell_fee_observations:gateio',
        ]),
      );
    }
  });
});

describe('portable fee evidence source readers', () => {
  it('reads aggregate-safe observations from the application order table', () => {
    const root = tempRoot();
    const dbPath = join(root, 'orders.sqlite');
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
    const insert = database.prepare(`
      INSERT INTO orders(
        venue_id, symbol, side, type, status, filled_amount, fee, fee_currency
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    insert.run('gateio', 'ABC/USDT', 'buy', 'limit', 'closed', '10', '0.02', 'ABC');
    insert.run('gateio', 'ABC/USDT', 'sell', 'limit', 'closed', '9', '0.018', 'USDT');
    insert.run('bitget', 'ABC/USDT', 'buy', 'limit', 'closed', '10', '0.02', 'ABC');
    insert.run('bitget', 'ABC/USDT', 'sell', 'limit', 'closed', '9', '0.018', 'USDT');
    database.close();

    const source = readFeeEvidenceObservationsFromSqlite(dbPath);
    expect(source.sourceSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(source.observations).toHaveLength(4);
    expect(
      source.observations.map((row) => `${row.venueId}:${row.side}:${row.feeCurrency}`),
    ).toEqual(['gateio:buy:ABC', 'gateio:sell:USDT', 'bitget:buy:ABC', 'bitget:sell:USDT']);
  });

  it('parses normalized and CCXT-style JSONL fee observations', () => {
    const observations = parseFeeEvidenceObservationsJsonl(
      [
        JSON.stringify({
          venueId: 'gateio',
          symbol: 'ABC/USDT',
          side: 'buy',
          amount: '10',
          fee: { currency: 'ABC', cost: '0.02' },
        }),
        JSON.stringify({
          venue_id: 'bitget',
          symbol: 'ABC/USDT',
          side: 'sell',
          filled_amount: '9',
          fee_amount: '0.018',
          fee_currency: 'USDT',
        }),
      ].join('\n'),
    );

    expect(observations).toEqual([
      {
        venueId: 'gateio',
        symbol: 'ABC/USDT',
        side: 'buy',
        filledAmount: '10',
        feeAmount: '0.02',
        feeCurrency: 'ABC',
      },
      {
        venueId: 'bitget',
        symbol: 'ABC/USDT',
        side: 'sell',
        filledAmount: '9',
        feeAmount: '0.018',
        feeCurrency: 'USDT',
      },
    ]);
  });

  it('rejects a database with an uncheckpointed WAL instead of binding incomplete provenance', () => {
    const root = tempRoot();
    const dbPath = join(root, 'active-orders.sqlite');
    const database = new DatabaseSync(dbPath);
    database.exec('PRAGMA journal_mode = WAL');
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
    database
      .prepare(
        `INSERT INTO orders(
          venue_id, symbol, side, type, status, filled_amount, fee, fee_currency
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run('gateio', 'ABC/USDT', 'buy', 'limit', 'closed', '10', '0.02', 'ABC');
    expect(() => readFeeEvidenceObservationsFromSqlite(dbPath)).toThrow(/WAL is non-empty/);
    database.close();
  });

  it('does not include source rows or account identifiers in the generated report', () => {
    const result = build();
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const text = readFileSync(
      (() => {
        const root = tempRoot();
        const path = join(root, 'report.json');
        writeFileSync(path, result.reportBytes);
        return path;
      })(),
      'utf8',
    );
    expect(text).not.toContain('clientOrderId');
    expect(text).not.toContain('venueOrderId');
    expect(text).not.toContain('"symbol"');
  });
});
