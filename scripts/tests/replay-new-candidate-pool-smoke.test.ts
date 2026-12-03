import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';

const SCRIPT = resolve('scripts/replay-new-candidate-pool.ts');
const TSX = resolve('node_modules/tsx/dist/cli.mjs');

function createSources(root: string): { args: string[] } {
  const books = join(root, 'books.sqlite');
  const trades = join(root, 'trades.sqlite');
  const metadata = join(root, 'metadata.json');
  const out = join(root, 'out');
  const db = new DatabaseSync(books);
  db.exec(`
    CREATE TABLE tick_books (
      id INTEGER PRIMARY KEY, venue_id TEXT, exchange_symbol TEXT, base TEXT,
      quote TEXT, unified_symbol TEXT, received_at INTEGER, exchange_timestamp INTEGER,
      source TEXT, bids_json TEXT, asks_json TEXT, error TEXT
    );
  `);
  const insert = db.prepare(
    'INSERT INTO tick_books VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)',
  );
  for (const [venueIndex, venueId] of ['gateio', 'bitget'].entries()) {
    for (const [bookIndex, at] of [1_000, 2_000, 3_000, 4_000].entries()) {
      insert.run(
        venueIndex * 100 + bookIndex + 1,
        venueId,
        'AAAUSDT',
        'AAA',
        'USDT',
        'AAA/USDT',
        at,
        at,
        'websocket',
        JSON.stringify([['99', '1000000']]),
        JSON.stringify([['100', '1000000']]),
      );
    }
  }
  db.close();
  const tradeDb = new DatabaseSync(trades);
  tradeDb.exec(`
    CREATE TABLE public_trades (
      id INTEGER PRIMARY KEY, venue_id TEXT, exchange_symbol TEXT, base TEXT, quote TEXT,
      unified_symbol TEXT, exchange_timestamp INTEGER, local_received_at INTEGER,
      price TEXT, amount TEXT, aggressor_side TEXT
    );
    CREATE TABLE public_trade_stream_events (
      id INTEGER PRIMARY KEY, venue_id TEXT, exchange_symbol TEXT, unified_symbol TEXT,
      event TEXT, observed_at INTEGER
    );
  `);
  for (const [index, venueId] of ['gateio', 'bitget'].entries()) {
    tradeDb
      .prepare('INSERT INTO public_trade_stream_events VALUES (?, ?, ?, ?, ?, ?)')
      .run(index + 1, venueId, 'AAAUSDT', 'AAA/USDT', 'watch_started', 1_000);
  }
  tradeDb.close();
  writeFileSync(
    metadata,
    JSON.stringify({
      markets: ['gateio', 'bitget'].map((venueId) => ({
        venueId,
        exchangeSymbol: 'AAAUSDT',
        unifiedSymbol: 'AAA/USDT',
        base: 'AAA',
        quote: 'USDT',
        priceStep: '0.0001',
        amountStep: '0.001',
        minAmount: '0.001',
        minNotional: '0',
        contractEvidence: {
          chain: 'bsc',
          contract: '0x0000000000000000000000000000000000000001',
          network: 'BSC',
          currencyCode: 'AAA',
          source: 'synthetic fixture identity',
        },
      })),
    }),
  );
  return {
    args: [
      '--db',
      books,
      '--trades-db',
      trades,
      '--market-metadata',
      metadata,
      '--out',
      out,
      '--symbols',
      'AAA',
      '--snapshot-start',
      '1000',
      '--snapshot-end',
      '4000',
      '--mode',
      'diagnostic',
      '--parallel',
      '1',
      '--fees',
      'gateio=2.97,bitget=2',
    ],
  };
}

function runMaster(args: readonly string[]): {
  status: number | null;
  stdout: string;
  stderr: string;
} {
  const result = spawnSync(process.execPath, [TSX, SCRIPT, ...args], {
    cwd: resolve('.'),
    encoding: 'utf8',
    timeout: 20_000,
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

describe('candidate pool snapshot and worker identity smoke', () => {
  it('keeps a normal worker UNKNOWN result and binds output to immutable source snapshots', () => {
    const root = mkdtempSync(join(tmpdir(), 'candidate-pool-smoke-'));
    try {
      const { args } = createSources(root);
      const first = runMaster(args);
      expect(first.status, first.stderr).toBe(0);
      const report = JSON.parse(
        readFileSync(join(root, 'out', 'replay-new-candidate-pool.json'), 'utf8'),
      );
      const coin = report.coins.AAA;
      expect(coin.status).toBe('UNKNOWN');
      expect(coin.reasons).toEqual(['TRAIN_EVIDENCE_UNKNOWN', 'NO_ELIGIBLE_TRAIN_RUN']);
      expect(coin.reasons.join('|')).not.toContain('WORKER_ERROR');
      expect(coin.workerRunId).toHaveLength(64);
      expect(report.source.booksSha256).toHaveLength(64);
      expect(report.source.tradesSha256).toHaveLength(64);
      expect(report.source.snapshotPolicy).toBe(
        'single_sqlite_vacuum_into_before_any_market_query',
      );
      expect(report.source.db).toContain(report.source.booksSha256);
      expect(report.source.tradesDb).toContain(report.source.tradesSha256);

      const second = runMaster(args);
      expect(second.status, second.stderr).toBe(0);
      const rerun = JSON.parse(
        readFileSync(join(root, 'out', 'replay-new-candidate-pool.json'), 'utf8'),
      );
      expect(rerun.source.booksSha256).toBe(report.source.booksSha256);
      expect(rerun.source.tradesSha256).toBe(report.source.tradesSha256);
      expect(rerun.source.db).toBe(report.source.db);
      expect(rerun.coins.AAA.workerRunId).not.toBe(coin.workerRunId);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);
});
