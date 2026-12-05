import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { PUBLIC_TRADE_CAPTURE_SCHEMA } from '../lib/public-trade-capture.js';
import { WS_TICK_BOOKS_SCHEMA } from '../lib/ws-tick-capture.js';

const SCRIPT = resolve('scripts/backtest-maker-lifecycle.ts');
const TSX = resolve('node_modules/tsx/dist/cli.mjs');

function createFixture(root: string): string[] {
  const booksPath = join(root, 'books.sqlite');
  const tradesPath = join(root, 'trades.sqlite');
  const metadataPath = join(root, 'metadata.json');
  const outputPath = join(root, 'maker-lifecycle.json');

  const books = new DatabaseSync(booksPath);
  books.exec(WS_TICK_BOOKS_SCHEMA);
  const insertBook = books.prepare(`
    INSERT INTO tick_books(
      tick_id, venue_id, exchange_symbol, unified_symbol, base, quote,
      fetched_at, received_at, exchange_timestamp, bids_json, asks_json, source, created_at
    ) VALUES (?, ?, ?, ?, 'AAA', 'USDT', ?, ?, ?, ?, ?, 'websocket', ?)
  `);
  for (const venueId of ['gateio', 'bitget']) {
    for (const [bookIndex, at] of [1_000, 2_000, 3_000, 4_000].entries()) {
      insertBook.run(
        `${venueId}-${bookIndex}`,
        venueId,
        'AAAUSDT',
        'AAA/USDT',
        at,
        at,
        at,
        JSON.stringify([['99', '1000000']]),
        JSON.stringify([['100', '1000000']]),
        at,
      );
    }
  }
  books.close();

  const trades = new DatabaseSync(tradesPath);
  trades.exec(PUBLIC_TRADE_CAPTURE_SCHEMA);
  trades.close();

  writeFileSync(
    metadataPath,
    JSON.stringify({
      markets: ['gateio', 'bitget'].map((venueId) => ({
        venueId,
        exchangeSymbol: 'AAAUSDT',
        unifiedSymbol: 'AAA/USDT',
        base: 'AAA',
        quote: 'USDT',
        priceStep: '0.01',
        amountStep: '0.001',
        minAmount: '0.001',
        minNotional: '0',
        feeTakerBps: '10',
        makerFeeBps: '10',
      })),
    }),
  );

  return [
    '--symbol',
    'AAA/USDT',
    '--market-metadata',
    metadataPath,
    '--ticks-db',
    booksPath,
    '--trades-db',
    tradesPath,
    '--out',
    outputPath,
    '--train-fraction',
    '0.5',
    '--min-window-minutes',
    '0.001',
    '--signal-grid',
    '0',
  ];
}

describe('maker lifecycle fee defaults', () => {
  it('uses the rebate-adjusted gateio and bitget fees when --fees is omitted', () => {
    const root = mkdtempSync(join(tmpdir(), 'maker-lifecycle-fees-'));
    try {
      const result = spawnSync(process.execPath, [TSX, SCRIPT, ...createFixture(root)], {
        cwd: resolve('.'),
        encoding: 'utf8',
        timeout: 20_000,
      });
      expect(result.status, result.stderr).toBe(0);
      const report = JSON.parse(readFileSync(join(root, 'maker-lifecycle.json'), 'utf8')) as {
        settings: {
          fees: {
            maker: { makerBps: string; takerBps: string };
            hedge: { makerBps: string; takerBps: string };
          };
        };
      };

      expect(report.settings.fees.maker).toEqual({ makerBps: '2.97', takerBps: '2.97' });
      expect(report.settings.fees.hedge).toEqual({ makerBps: '2', takerBps: '2' });
      expect(report.settings.fees.maker).not.toEqual({ makerBps: '20', takerBps: '20' });
      expect(report.settings.fees.hedge).not.toEqual({ makerBps: '10', takerBps: '10' });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
