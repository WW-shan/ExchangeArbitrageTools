import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { validateResearchRunEvidence } from '../lib/research-evidence.js';

const SCRIPT = resolve('scripts/replay-taker-inventory.ts');
const TSX = resolve('node_modules/tsx/dist/cli.mjs');

interface FixtureMarket {
  venueId: string;
  exchangeSymbol: string;
  unifiedSymbol: string;
  base: string;
  exchangeBase?: string;
  baseMultiplier?: string;
  quote: string;
  priceStep: string;
  amountStep: string;
  minAmount: string;
  minNotional: string;
  contractEvidence?: unknown;
}

interface FixtureBook {
  id: number;
  venueId: string;
  exchangeSymbol: string;
  unifiedSymbol: string;
  receivedAt: number;
  bidLevels?: Array<[string, string]>;
  askLevels?: Array<[string, string]>;
  bid: string;
  ask: string;
  bidAmount: string;
  askAmount: string;
}

interface FixtureEvidenceResult {
  manifest: Record<string, any>;
  report: Record<string, any>;
  registry: Array<Record<string, any>>;
  validation: { ok: boolean; reasons: string[] };
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function runFixture(input: {
  markets: FixtureMarket[];
  books: FixtureBook[];
  snapshotEndAt: number;
  cutoffAt: number;
  maxBookAgeMs?: number;
  fees?: Readonly<Record<string, string>>;
  initialUsdt?: string;
  initialBaseUsd?: string;
  tradeNotionalUsd?: string;
  feeCurrencyPolicy?: 'received_asset' | 'unknown';
  omitWindow?: boolean;
  transferMetadata?: unknown;
  evidence?: { runId: string };
}): {
  payload: Record<string, any>;
  raw: string;
  csv: string;
  evidence?: FixtureEvidenceResult;
} {
  const fixtureParent = input.evidence ? resolve('.audit-tmp') : tmpdir();
  if (input.evidence) mkdirSync(fixtureParent, { recursive: true });
  const directory = mkdtempSync(join(fixtureParent, 'replay-taker-regression-'));
  const dbPath = join(directory, 'ticks.sqlite');
  const metadataPath = join(directory, 'metadata.json');
  const outPath = join(directory, 'out.json');
  try {
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE tick_books (
        id INTEGER PRIMARY KEY,
        venue_id TEXT NOT NULL,
        exchange_symbol TEXT NOT NULL,
        unified_symbol TEXT NOT NULL,
        received_at INTEGER NOT NULL,
        exchange_timestamp INTEGER,
        source TEXT,
        bids_json TEXT NOT NULL,
        asks_json TEXT NOT NULL,
        error TEXT
      )
    `);
    const insert = db.prepare(`
      INSERT INTO tick_books(
        id, venue_id, exchange_symbol, unified_symbol, received_at,
        exchange_timestamp, source, bids_json, asks_json, error
      ) VALUES (?, ?, ?, ?, ?, ?, 'websocket', ?, ?, NULL)
    `);
    for (const book of input.books) {
      insert.run(
        book.id,
        book.venueId,
        book.exchangeSymbol,
        book.unifiedSymbol,
        book.receivedAt,
        book.receivedAt,
        JSON.stringify(book.bidLevels ?? [[book.bid, book.bidAmount]]),
        JSON.stringify(book.askLevels ?? [[book.ask, book.askAmount]]),
      );
    }
    db.close();
    writeFileSync(metadataPath, `${JSON.stringify({ markets: input.markets })}\n`, 'utf8');
    const transferMetadataPath = join(directory, 'transfer-metadata.json');
    if (input.transferMetadata !== undefined) {
      writeFileSync(transferMetadataPath, `${JSON.stringify(input.transferMetadata)}\n`, 'utf8');
    }

    const venues = [...new Set(input.markets.map((market) => market.venueId))];
    const symbol = input.markets[0]!.unifiedSymbol;
    const evidenceOut = input.evidence ? join(directory, 'research', input.evidence.runId) : null;
    const registryPath = input.evidence ? join(directory, 'research', 'registry.jsonl') : null;
    const identityPath = input.evidence ? join(directory, 'identity-evidence.json') : null;
    const feeEvidencePath = input.evidence ? join(directory, 'fee-evidence.json') : null;
    if (input.evidence && identityPath && feeEvidencePath) {
      const identityRows = input.markets.map((market) => {
        const contract = market.contractEvidence as
          { chain?: string; contract?: string; source?: string } | undefined;
        return {
          venueId: market.venueId,
          exchangeSymbol: market.exchangeSymbol,
          chain: contract?.chain,
          contract: contract?.contract,
          source: contract?.source ?? 'synthetic fixture identity',
          observedAt: 1_000,
        };
      });
      writeFileSync(
        identityPath,
        `${JSON.stringify(
          {
            schemaVersion: 1,
            base: input.markets[0]!.base,
            quote: input.markets[0]!.quote,
            chain: identityRows[0]!.chain,
            contract: identityRows[0]!.contract,
            venues: identityRows,
          },
          null,
          2,
        )}\n`,
        'utf8',
      );
      const feeBody = {
        schemaVersion: 1,
        product: 'ordinary_spot',
        venues: Object.fromEntries(
          venues.map((venueId) => [
            venueId,
            {
              takerBps: input.fees?.[venueId] ?? '0',
              orders: 10,
              buyOrders: 6,
              sellOrders: 4,
              buyFeeCurrency: 'base',
              sellFeeCurrency: 'quote',
              exclusions: ['coupon', 'platform_token', 'point_card', 'account_rebate'],
            },
          ]),
        ),
      };
      writeFileSync(
        feeEvidencePath,
        `${JSON.stringify({ ...feeBody, evidenceSha256: sha256(JSON.stringify(feeBody)) }, null, 2)}\n`,
        'utf8',
      );
    }
    const args = [
      TSX,
      SCRIPT,
      '--db',
      dbPath,
      '--trades-db',
      dbPath,
      '--venues',
      venues.join(','),
      '--symbol',
      symbol,
      '--latency-ms',
      '250',
      '--max-book-age-ms',
      String(input.maxBookAgeMs ?? 1_000),
      ...(input.omitWindow === true
        ? []
        : [
            '--snapshot-start',
            '1000',
            '--snapshot-end',
            String(input.snapshotEndAt),
            '--cutoff-at',
            String(input.cutoffAt),
          ]),
      '--initial-usdt',
      input.initialUsdt ?? '5',
      '--initial-base-usd',
      input.initialBaseUsd ?? '5',
      '--trade-notional-usd',
      input.tradeNotionalUsd ?? '5',
      '--min-executable-net-bps',
      '0',
      '--fees',
      venues.map((venueId) => `${venueId}=${input.fees?.[venueId] ?? '0'}`).join(','),
      '--fee-currency-policy',
      input.feeCurrencyPolicy ?? 'received_asset',
      '--depth',
      '20',
      '--market-metadata',
      metadataPath,
      ...(input.transferMetadata === undefined
        ? []
        : ['--transfer-metadata', transferMetadataPath]),
      '--out',
      outPath,
      ...(input.evidence && evidenceOut && registryPath && identityPath && feeEvidencePath
        ? [
            '--evidence-root',
            resolve('.'),
            '--evidence-out',
            evidenceOut,
            '--registry',
            registryPath,
            '--run-id',
            input.evidence.runId,
            '--identity-evidence',
            identityPath,
            '--fee-evidence',
            feeEvidencePath,
          ]
        : []),
    ];
    const result = spawnSync(process.execPath, args, {
      cwd: resolve('.'),
      encoding: 'utf8',
      windowsHide: true,
      timeout: 20_000,
    });
    expect(result.status, `${result.stderr}\n${result.stdout}`).toBe(0);
    const raw = readFileSync(outPath, 'utf8');
    const csv = readFileSync(outPath.replace(/\.json$/i, '.csv'), 'utf8');
    const evidence =
      input.evidence && evidenceOut && registryPath
        ? (() => {
            const manifestPath = join(evidenceOut, 'manifest.json');
            const reportPath = join(evidenceOut, 'report.json');
            const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, any>;
            const report = JSON.parse(readFileSync(reportPath, 'utf8')) as Record<string, any>;
            const registry = readFileSync(registryPath, 'utf8')
              .trim()
              .split(/\r?\n/)
              .filter(Boolean)
              .map((line) => JSON.parse(line) as Record<string, any>);
            return {
              manifest,
              report,
              registry,
              validation: validateResearchRunEvidence({
                rootDir: resolve('.'),
                manifestPath,
                registryPath,
              }),
            };
          })()
        : undefined;
    return {
      payload: JSON.parse(raw) as Record<string, any>,
      raw,
      csv,
      ...(evidence ? { evidence } : {}),
    };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function flatMarket(venueId: string, symbol: string): FixtureMarket {
  return {
    venueId,
    exchangeSymbol: symbol.replace('/', ''),
    unifiedSymbol: symbol,
    base: symbol.split('/')[0]!,
    quote: 'USDT',
    priceStep: '0.00000000001',
    amountStep: '1',
    minAmount: '1',
    minNotional: '0.000001',
    contractEvidence: {
      chain: 'bsc',
      contract: '0x0000000000000000000000000000000000000001',
      network: 'BSC',
      currencyCode: symbol.split('/')[0],
      source: 'synthetic fixture identity',
    },
  };
}

function fineMarket(venueId: string, symbol: string): FixtureMarket {
  return {
    venueId,
    exchangeSymbol: symbol.replace('/', ''),
    unifiedSymbol: symbol,
    base: symbol.split('/')[0]!,
    quote: 'USDT',
    priceStep: '0.00000000001',
    amountStep: '0.001',
    minAmount: '0.001',
    minNotional: '0.000001',
    contractEvidence: {
      chain: 'bsc',
      contract: '0x0000000000000000000000000000000000000001',
      network: 'BSC',
      currencyCode: symbol.split('/')[0],
      source: 'synthetic fixture identity',
    },
  };
}

function flatBook(input: {
  id: number;
  venueId: string;
  exchangeSymbol: string;
  symbol: string;
  at: number;
  bid: string;
  ask: string;
  bidAmount?: string;
  askAmount?: string;
  bidLevels?: Array<[string, string]>;
  askLevels?: Array<[string, string]>;
}): FixtureBook {
  return {
    id: input.id,
    venueId: input.venueId,
    exchangeSymbol: input.exchangeSymbol,
    unifiedSymbol: input.symbol,
    receivedAt: input.at,
    bid: input.bid,
    ask: input.ask,
    bidAmount: input.bidAmount ?? '1000000',
    askAmount: input.askAmount ?? '1000000',
    ...(input.bidLevels !== undefined ? { bidLevels: input.bidLevels } : {}),
    ...(input.askLevels !== undefined ? { askLevels: input.askLevels } : {}),
  };
}

describe('replay-taker default windows', () => {
  it('derives omitted window bounds from the actual book range', () => {
    const symbol = 'AAA/USDT';
    const gateio = fineMarket('gateio', symbol);
    const bitget = fineMarket('bitget', symbol);
    const books = [1_000, 1_500, 2_900].flatMap((at, index) => [
      flatBook({
        id: index * 2 + 1,
        venueId: 'gateio',
        exchangeSymbol: gateio.exchangeSymbol,
        symbol,
        at,
        bid: '0.99',
        ask: '1',
      }),
      flatBook({
        id: index * 2 + 2,
        venueId: 'bitget',
        exchangeSymbol: bitget.exchangeSymbol,
        symbol,
        at,
        bid: '0.99',
        ask: '1',
      }),
    ]);
    const { payload } = runFixture({
      markets: [gateio, bitget],
      books,
      snapshotEndAt: 3_000,
      cutoffAt: 2_000,
      fees: { gateio: '2.97', bitget: '2' },
      omitWindow: true,
    });

    expect(payload.data.snapshotStartAt).toBe(1_000);
    expect(payload.data.snapshotEndAt).toBe(2_900);
    expect(payload.data.cutoffAt).toBe(2_330);
  });
});

describe('replay-taker regression boundaries', () => {
  it('normalizes 1000-style alias books with raw metadata before computing the edge', () => {
    const symbol = 'PEPE/USDT';
    const gateio = flatMarket('gateio', symbol);
    const bitget: FixtureMarket = {
      venueId: 'bitget',
      exchangeSymbol: '1000PEPEUSDT',
      unifiedSymbol: symbol,
      base: 'PEPE',
      exchangeBase: '1000PEPE',
      baseMultiplier: '1000',
      quote: 'USDT',
      priceStep: '0.00000001',
      amountStep: '0.001',
      minAmount: '0.001',
      minNotional: '0.000001',
    };
    const { payload, raw } = runFixture({
      markets: [gateio, bitget],
      books: [
        flatBook({
          id: 1,
          venueId: 'gateio',
          exchangeSymbol: gateio.exchangeSymbol,
          symbol,
          at: 1_000,
          bid: '0.0000098',
          ask: '0.0000099',
        }),
        flatBook({
          id: 2,
          venueId: 'bitget',
          exchangeSymbol: bitget.exchangeSymbol,
          symbol,
          at: 1_000,
          bid: '0.0101',
          ask: '0.01',
          bidAmount: '1000',
          askAmount: '1000',
        }),
        flatBook({
          id: 3,
          venueId: 'gateio',
          exchangeSymbol: gateio.exchangeSymbol,
          symbol,
          at: 1_500,
          bid: '0.0000099',
          ask: '0.00001',
        }),
        flatBook({
          id: 4,
          venueId: 'bitget',
          exchangeSymbol: bitget.exchangeSymbol,
          symbol,
          at: 1_500,
          bid: '0.0101',
          ask: '0.01',
          bidAmount: '1000',
          askAmount: '1000',
        }),
        flatBook({
          id: 5,
          venueId: 'gateio',
          exchangeSymbol: gateio.exchangeSymbol,
          symbol,
          at: 2_900,
          bid: '0.0000099',
          ask: '0.00001',
        }),
        flatBook({
          id: 6,
          venueId: 'bitget',
          exchangeSymbol: bitget.exchangeSymbol,
          symbol,
          at: 2_900,
          bid: '0.0101',
          ask: '0.01',
          bidAmount: '1000',
          askAmount: '1000',
        }),
      ],
      snapshotEndAt: 3_000,
      cutoffAt: 2_000,
    });

    const trades = payload.splits.train.trades as Array<Record<string, unknown>>;
    expect(trades).toHaveLength(1);
    expect(Number(trades[0]!.actualNetBps)).toBeGreaterThan(0);
    expect(Number(trades[0]!.actualNetBps)).toBeLessThan(1_000);
    expect(raw.includes('NaN')).toBe(false);
  });

  it('writes null equity and UNKNOWN when a held venue mark is missing at execution', () => {
    const symbol = 'AAA/USDT';
    const gateio = flatMarket('gateio', symbol);
    const bitget = flatMarket('bitget', symbol);
    const okx = flatMarket('okx', symbol);
    const { payload, raw } = runFixture({
      markets: [gateio, bitget, okx],
      books: [
        flatBook({
          id: 1,
          venueId: 'gateio',
          exchangeSymbol: gateio.exchangeSymbol,
          symbol,
          at: 1_000,
          bid: '0.99',
          ask: '1',
        }),
        flatBook({
          id: 2,
          venueId: 'bitget',
          exchangeSymbol: bitget.exchangeSymbol,
          symbol,
          at: 1_000,
          bid: '0.99',
          ask: '1',
        }),
        flatBook({
          id: 3,
          venueId: 'okx',
          exchangeSymbol: okx.exchangeSymbol,
          symbol,
          at: 1_000,
          bid: '0.99',
          ask: '1',
        }),
        flatBook({
          id: 4,
          venueId: 'gateio',
          exchangeSymbol: gateio.exchangeSymbol,
          symbol,
          at: 2_500,
          bid: '0.999',
          ask: '1.0001',
        }),
        flatBook({
          id: 5,
          venueId: 'bitget',
          exchangeSymbol: bitget.exchangeSymbol,
          symbol,
          at: 2_500,
          bid: '1.20',
          ask: '1.30',
        }),
      ],
      snapshotEndAt: 3_000,
      cutoffAt: 2_900,
    });

    const trades = payload.splits.train.trades as Array<Record<string, unknown>>;
    expect(trades).toHaveLength(1);
    expect(trades[0]!.equityPnlUsd).toBeNull();
    expect((payload.splits.train.unknown as string[]).join('|')).toContain('unknown_equity_pnl');
    expect(raw.includes('NaN')).toBe(false);
  });

  it('returns terminal UNKNOWN instead of rejecting a snapshot whose tail has no fresh books', () => {
    const symbol = 'AAA/USDT';
    const gateio = flatMarket('gateio', symbol);
    const bitget = flatMarket('bitget', symbol);
    const { payload, raw } = runFixture({
      markets: [gateio, bitget],
      books: [
        flatBook({
          id: 1,
          venueId: 'gateio',
          exchangeSymbol: gateio.exchangeSymbol,
          symbol,
          at: 1_000,
          bid: '0.99',
          ask: '1',
        }),
        flatBook({
          id: 2,
          venueId: 'bitget',
          exchangeSymbol: bitget.exchangeSymbol,
          symbol,
          at: 1_000,
          bid: '0.99',
          ask: '1',
        }),
        flatBook({
          id: 3,
          venueId: 'gateio',
          exchangeSymbol: gateio.exchangeSymbol,
          symbol,
          at: 1_500,
          bid: '0.995',
          ask: '1.005',
        }),
        flatBook({
          id: 4,
          venueId: 'bitget',
          exchangeSymbol: bitget.exchangeSymbol,
          symbol,
          at: 1_500,
          bid: '0.995',
          ask: '1.005',
        }),
      ],
      snapshotEndAt: 10_000,
      cutoffAt: 5_000,
      maxBookAgeMs: 1_000,
    });

    expect(payload.data.snapshotEndAt).toBe(10_000);
    expect(payload.data.lastAt).toBe(1_500);
    expect(payload.splits.train.replayerDefects.join('|')).toContain('missing_final_mark:gateio');
    expect(payload.splits.train.replayerDefects.join('|')).toContain('missing_final_book:gateio');
    expect(payload.strict.checks.unknownFree).toBe(false);
    expect(payload.strict.checks.replayerDefectFree).toBe(false);
    expect(payload.splits.train.liquidation.complete).toBe(false);
    expect(payload.splits.train.liquidation.strategyPnlUsd).toBeNull();
    expect(payload.splits.train.liquidation.terminalMarkStatus).toBe('MISSING_OR_STALE');
    expect(payload.splits.train.finalBeforeLiquidation.gateio).toMatchObject({
      lastMidPrice: null,
      baseValueUsd: null,
      markKnown: false,
    });
    expect(raw.includes('NaN')).toBe(false);
  });

  it('keeps a fixed snapshot start and returns UNKNOWN when the train half has no ticks', () => {
    const symbol = 'AAA/USDT';
    const gateio = flatMarket('gateio', symbol);
    const bitget = flatMarket('bitget', symbol);
    const { payload, raw } = runFixture({
      markets: [gateio, bitget],
      books: [
        flatBook({
          id: 1,
          venueId: 'gateio',
          exchangeSymbol: gateio.exchangeSymbol,
          symbol,
          at: 6_000,
          bid: '0.99',
          ask: '1',
        }),
        flatBook({
          id: 2,
          venueId: 'bitget',
          exchangeSymbol: bitget.exchangeSymbol,
          symbol,
          at: 6_000,
          bid: '0.99',
          ask: '1',
        }),
      ],
      snapshotEndAt: 8_000,
      cutoffAt: 5_000,
      maxBookAgeMs: 1_000,
    });

    expect(payload.splits.train.startAt).toBe(1_000);
    expect(payload.splits.train.endAt).toBe(5_000);
    expect(payload.splits.train.triggerCount).toBe(0);
    expect(payload.splits.train.replayerDefects.join('|')).toContain('missing_initial_book:gateio');
    expect(payload.strict.checks.unknownFree).toBe(false);
    expect(payload.strict.checks.replayerDefectFree).toBe(false);
    expect(payload.splits.train.liquidation.complete).toBe(false);
    expect(raw.includes('NaN')).toBe(false);
  });

  it('keeps the registered train start while using the first fresh tick for initial inventory', () => {
    const symbol = 'AAA/USDT';
    const gateio = flatMarket('gateio', symbol);
    const bitget = flatMarket('bitget', symbol);
    const { payload } = runFixture({
      markets: [gateio, bitget],
      books: [
        flatBook({
          id: 1,
          venueId: 'gateio',
          exchangeSymbol: gateio.exchangeSymbol,
          symbol,
          at: 1_200,
          bid: '0.99',
          ask: '1',
        }),
        flatBook({
          id: 2,
          venueId: 'bitget',
          exchangeSymbol: bitget.exchangeSymbol,
          symbol,
          at: 1_200,
          bid: '0.99',
          ask: '1',
        }),
        flatBook({
          id: 3,
          venueId: 'gateio',
          exchangeSymbol: gateio.exchangeSymbol,
          symbol,
          at: 1_500,
          bid: '0.995',
          ask: '1.005',
        }),
        flatBook({
          id: 4,
          venueId: 'bitget',
          exchangeSymbol: bitget.exchangeSymbol,
          symbol,
          at: 1_500,
          bid: '0.995',
          ask: '1.005',
        }),
      ],
      snapshotEndAt: 3_000,
      cutoffAt: 2_000,
      maxBookAgeMs: 1_000,
    });

    expect(payload.splits.train.startAt).toBe(1_000);
    expect(payload.splits.train.endAt).toBe(2_000);
    expect(payload.splits.train.initial.gateio.buildBookReceivedAt).toBe(1_200);
    expect(payload.splits.train.unknown.join('|')).not.toContain('missing_initial_book');
  });

  it('verifies ordinary-spot fees for non-zero rates and deducts the seed buy fee from base only', () => {
    const symbol = 'AAA/USDT';
    const gateio = fineMarket('gateio', symbol);
    const bitget = fineMarket('bitget', symbol);
    const { payload, raw, csv } = runFixture({
      markets: [gateio, bitget],
      books: [
        flatBook({
          id: 1,
          venueId: 'gateio',
          exchangeSymbol: gateio.exchangeSymbol,
          symbol,
          at: 1_000,
          bid: '0.99',
          ask: '1',
        }),
        flatBook({
          id: 2,
          venueId: 'bitget',
          exchangeSymbol: bitget.exchangeSymbol,
          symbol,
          at: 1_000,
          bid: '0.99',
          ask: '1',
        }),
        flatBook({
          id: 3,
          venueId: 'gateio',
          exchangeSymbol: gateio.exchangeSymbol,
          symbol,
          at: 2_900,
          bid: '0.99',
          ask: '1',
        }),
        flatBook({
          id: 4,
          venueId: 'bitget',
          exchangeSymbol: bitget.exchangeSymbol,
          symbol,
          at: 2_900,
          bid: '0.99',
          ask: '1',
        }),
      ],
      snapshotEndAt: 3_000,
      cutoffAt: 2_000,
      fees: { gateio: '100', bitget: '100' },
    });

    expect(payload.feeModel).toMatchObject({
      feeCurrencyPolicy: 'received_asset',
      accounting: 'base_buy_fee_plus_quote_sell_fee',
      buyFeeCurrency: 'base',
      sellFeeCurrency: 'quote',
      verified: true,
      strictEligible: false,
      rateEvidenceVerified: false,
    });
    expect(payload.strict.checks.feeCurrencyVerified).toBe(false);
    expect(payload.strict.checks.assetIdentityVerified).toBe(true);
    expect(payload.splits.train.initial.gateio).toMatchObject({
      buildGrossBaseQty: '5',
      buildBuyFeeBaseQty: '0.05',
      buildNetBaseQty: '4.95',
      buildQuoteSpentUsd: 5,
      buildFeeValueUsd: 0.05,
      baseCostBasisUsd: 5,
      baseCostUsd: 5,
      usdtUsd: 5,
      baseQty: '4.95',
    });
    expect(payload.splits.train.fees.byVenue.gateio).toMatchObject({
      seedBuyFeeUsd: 0.05,
      seedBuyFeeBaseQty: '0.05',
      buyFeeUsd: 0.05,
      liquidationFeeUsd: 0.049005,
    });
    expect(payload.splits.train.liquidation.totalGrossProceedsUsd).toBe(9.801);
    expect(payload.splits.train.liquidation.totalFeesUsd).toBe(0.09801);
    expect(payload.splits.train.cashConservation.balanced).toBe(true);
    expect(raw.includes('NaN')).toBe(false);
    const csvLines = csv.trim().split(/\r?\n/);
    const csvColumnCount = csvLines[0]!.split(',').length;
    expect(csvLines.every((line) => line.split(',').length === csvColumnCount)).toBe(true);
  });

  it('builds a sellable Gate seed with amountStep=1 after deducting a base buy fee', () => {
    const symbol = 'AAA/USDT';
    const gateio = flatMarket('gateio', symbol);
    const bitget = fineMarket('bitget', symbol);
    const books = [
      flatBook({
        id: 1,
        venueId: 'gateio',
        exchangeSymbol: gateio.exchangeSymbol,
        symbol,
        at: 1_000,
        bid: '0.049',
        ask: '0.0505',
      }),
      flatBook({
        id: 2,
        venueId: 'bitget',
        exchangeSymbol: bitget.exchangeSymbol,
        symbol,
        at: 1_000,
        bid: '0.0495',
        ask: '0.05',
      }),
      flatBook({
        id: 3,
        venueId: 'gateio',
        exchangeSymbol: gateio.exchangeSymbol,
        symbol,
        at: 1_900,
        bid: '0.049',
        ask: '0.0505',
      }),
      flatBook({
        id: 4,
        venueId: 'bitget',
        exchangeSymbol: bitget.exchangeSymbol,
        symbol,
        at: 1_900,
        bid: '0.0495',
        ask: '0.05',
      }),
      flatBook({
        id: 5,
        venueId: 'gateio',
        exchangeSymbol: gateio.exchangeSymbol,
        symbol,
        at: 2_900,
        bid: '0.049',
        ask: '0.0505',
      }),
      flatBook({
        id: 6,
        venueId: 'bitget',
        exchangeSymbol: bitget.exchangeSymbol,
        symbol,
        at: 2_900,
        bid: '0.0495',
        ask: '0.05',
      }),
    ];
    const { payload, raw, csv } = runFixture({
      markets: [gateio, bitget],
      books,
      snapshotEndAt: 3_000,
      cutoffAt: 2_000,
      fees: { gateio: '100', bitget: '100' },
    });

    expect(payload.splits.train.initial.gateio).toMatchObject({
      startingCashUsd: 10.05,
      availableSeedCashUsd: 10,
      buildActualSeedSpendUsd: 5.05,
      buildGrossBaseQty: '100',
      buildBuyFeeBaseQty: '1',
      buildNetBaseQty: '99',
      buildSellableBaseQty: '99',
      buildUnsellableBaseQty: '0',
      buildQuoteSpentUsd: 5.05,
      buildBudgetDifferenceUsd: 0.05,
      buildBudgetOverrunUsd: 0.05,
      buildInitialSellNetQuoteUsd: 4.80249,
      seedPartial: false,
      baseQty: '99',
      usdtUsd: 5,
    });
    expect(payload.splits.train.initial.bitget).toMatchObject({
      startingCashUsd: 10,
      buildActualSeedSpendUsd: 5,
      buildGrossBaseQty: '100',
      buildNetBaseQty: '99',
      buildSellableBaseQty: '99',
      buildQuoteSpentUsd: 5,
      baseQty: '99',
      usdtUsd: 5,
    });
    expect(payload.splits.train.unknown.join('|')).not.toContain('initial_inventory');
    expect(payload.splits.train.unknown.join('|')).not.toContain('insufficient_initial');
    expect(payload.splits.train.liquidation.complete).toBe(true);
    expect(payload.splits.train.liquidation.strategyPnlUsd).not.toBeNull();
    expect(payload.splits.train.initialNavUsd).toBe(20.05);
    expect(payload.splits.train.cashConservation).toMatchObject({
      startingCashUsd: '20.05',
      actualSeedSpendUsd: '10.05',
      cashAfterInitialBuildUsd: '10',
      initialNavUsd: '20.05',
    });
    expect(payload.splits.train.buyHold.venues.gateio).toMatchObject({
      initialCashUsd: 5,
      initialBaseQty: '99',
      actualSeedSpendUsd: 5.05,
      seedBudgetUsd: 5,
    });
    expect(payload.initialBalances).toMatchObject({
      seedBudgetIsActualInvestment: false,
      actualInitialNavBySplit: {
        train: 20.05,
        continuous: 20.05,
      },
      actualSeedSpendBySplit: {
        train: 10.05,
        continuous: 10.05,
      },
    });
    expect(payload.combined.continuousInitialNavUsd).toBe(20.05);
    const csvLines = csv.trim().split(/\r?\n/);
    const header = csvLines[0]!.split(',');
    const terminalColumns = csvLines
      .find(
        (line) => line.split(',')[0] === 'train' && line.split(',')[1] === 'terminal_liquidation',
      )!
      .split(',');
    expect(Number(terminalColumns[header.indexOf('initial_nav_usd')])).toBe(20.05);
    expect(Number(terminalColumns[header.indexOf('buyhold_liquidation_pnl_usd')])).toBe(
      payload.splits.train.buyHold.liquidationPnlUsd,
    );
    expect(raw.includes('NaN')).toBe(false);
  });

  it('uses actual seed spend for NAV when initial depth only partially fills the budget', () => {
    const symbol = 'AAA/USDT';
    const gateio = flatMarket('gateio', symbol);
    const bitget = fineMarket('bitget', symbol);
    const { payload, raw } = runFixture({
      markets: [gateio, bitget],
      books: [
        flatBook({
          id: 1,
          venueId: 'gateio',
          exchangeSymbol: gateio.exchangeSymbol,
          symbol,
          at: 1_000,
          bid: '0.049',
          ask: '0.0505',
          askAmount: '80',
        }),
        flatBook({
          id: 2,
          venueId: 'bitget',
          exchangeSymbol: bitget.exchangeSymbol,
          symbol,
          at: 1_000,
          bid: '0.0495',
          ask: '0.05',
        }),
        flatBook({
          id: 3,
          venueId: 'gateio',
          exchangeSymbol: gateio.exchangeSymbol,
          symbol,
          at: 1_900,
          bid: '0.049',
          ask: '0.0505',
          askAmount: '80',
        }),
        flatBook({
          id: 4,
          venueId: 'bitget',
          exchangeSymbol: bitget.exchangeSymbol,
          symbol,
          at: 1_900,
          bid: '0.0495',
          ask: '0.05',
        }),
        flatBook({
          id: 5,
          venueId: 'gateio',
          exchangeSymbol: gateio.exchangeSymbol,
          symbol,
          at: 2_900,
          bid: '0.049',
          ask: '0.0505',
        }),
        flatBook({
          id: 6,
          venueId: 'bitget',
          exchangeSymbol: bitget.exchangeSymbol,
          symbol,
          at: 2_900,
          bid: '0.0495',
          ask: '0.05',
        }),
      ],
      snapshotEndAt: 3_000,
      cutoffAt: 2_000,
      fees: { gateio: '100', bitget: '100' },
    });

    expect(payload.splits.train.initial.gateio).toMatchObject({
      startingCashUsd: 9.04,
      buildActualSeedSpendUsd: 4.04,
      buildTargetBudgetUsd: 5,
      buildBudgetDifferenceUsd: -0.96,
      buildGrossBaseQty: '80',
      buildNetBaseQty: '79.2',
      buildSellableBaseQty: '79',
      buildUnsellableBaseQty: '0.2',
      seedPartial: true,
      usdtUsd: 5,
      baseQty: '79.2',
    });
    expect(payload.splits.train.initial.gateio.seedPartialReasons).toContain('budget_underfill');
    expect(payload.splits.train.initial.gateio.seedPartialReasons).toContain('buy_depth');
    expect(payload.splits.train.initialNavUsd).toBe(19.04);
    expect(payload.splits.train.cashConservation).toMatchObject({
      startingCashUsd: '19.04',
      actualSeedSpendUsd: '9.04',
      cashAfterInitialBuildUsd: '10',
      initialNavUsd: '19.04',
      balanced: true,
    });
    expect(payload.splits.train.buyHold.venues.gateio).toMatchObject({
      initialCashUsd: 5,
      initialBaseQty: '79.2',
      actualSeedSpendUsd: 4.04,
      seedBudgetUsd: 5,
    });
    expect(payload.splits.train.unknown).not.toContain('residual_liquidation_rounding:gateio');
    expect(payload.splits.train.replayerDefects).toContain('residual_liquidation_rounding:gateio');
    expect(payload.strict.checks.replayerDefectFree).toBe(false);
    expect(payload.strict.checks.unknownFree).toBe(false);
    expect(payload.strict.reasons).toContain('replayer_defect_present');
    expect(payload.splits.train.liquidation.residualBaseQty).toBe('0.2');
    expect(payload.splits.train.liquidation.complete).toBe(false);
    expect(payload.initialBalances.actualInitialNavBySplit.train).toBe(19.04);
    expect(payload.initialBalances.actualSeedSpendBySplit.train).toBe(9.04);
    expect(payload.combined.continuousInitialNavUsd).toBe(19.04);
    expect(raw.includes('NaN')).toBe(false);
  });

  it('keeps nonzero-fee accounting diagnostic without portable rate evidence', () => {
    const symbol = 'AAA/USDT';
    const gateio = fineMarket('gateio', symbol);
    const bitget = fineMarket('bitget', symbol);
    const books = [1_000, 1_500, 2_900].flatMap((at, index) => [
      flatBook({
        id: index * 2 + 1,
        venueId: 'gateio',
        exchangeSymbol: gateio.exchangeSymbol,
        symbol,
        at,
        bid: '0.99',
        ask: '1',
      }),
      flatBook({
        id: index * 2 + 2,
        venueId: 'bitget',
        exchangeSymbol: bitget.exchangeSymbol,
        symbol,
        at,
        bid: '0.99',
        ask: '1',
      }),
    ]);
    const { payload } = runFixture({
      markets: [gateio, bitget],
      books,
      snapshotEndAt: 3_000,
      cutoffAt: 2_000,
      fees: { gateio: '2.97', bitget: '2' },
    });

    expect(payload.feeModel.verified).toBe(true);
    expect(payload.feeModel.strictEligible).toBe(false);
    expect(payload.strict.checks.feeCurrencyVerified).toBe(false);
    expect(payload.strict.checks.assetIdentityVerified).toBe(true);
  });

  it('uses different buy fees and the sell venue post-fee inventory to cap the sold quantity', () => {
    const symbol = 'AAA/USDT';
    const gateio = fineMarket('gateio', symbol);
    const bitget = fineMarket('bitget', symbol);
    const { payload } = runFixture({
      markets: [gateio, bitget],
      books: [
        flatBook({
          id: 1,
          venueId: 'gateio',
          exchangeSymbol: gateio.exchangeSymbol,
          symbol,
          at: 1_000,
          bid: '0.99',
          ask: '1',
        }),
        flatBook({
          id: 2,
          venueId: 'bitget',
          exchangeSymbol: bitget.exchangeSymbol,
          symbol,
          at: 1_000,
          bid: '0.99',
          ask: '1',
        }),
        flatBook({
          id: 3,
          venueId: 'gateio',
          exchangeSymbol: gateio.exchangeSymbol,
          symbol,
          at: 1_500,
          bid: '0.99',
          ask: '0.999',
        }),
        flatBook({
          id: 4,
          venueId: 'bitget',
          exchangeSymbol: bitget.exchangeSymbol,
          symbol,
          at: 1_500,
          bid: '1.10',
          ask: '1.20',
        }),
        flatBook({
          id: 5,
          venueId: 'gateio',
          exchangeSymbol: gateio.exchangeSymbol,
          symbol,
          at: 2_900,
          bid: '0.99',
          ask: '1',
        }),
        flatBook({
          id: 6,
          venueId: 'bitget',
          exchangeSymbol: bitget.exchangeSymbol,
          symbol,
          at: 2_900,
          bid: '0.99',
          ask: '1',
        }),
      ],
      snapshotEndAt: 3_000,
      cutoffAt: 2_000,
      fees: { gateio: '100', bitget: '0' },
      initialUsdt: '5',
      initialBaseUsd: '1',
      tradeNotionalUsd: '2',
    });

    expect(payload.splits.train.initial.gateio.baseQty).toBe('0.99');
    expect(payload.splits.train.initial.bitget.baseQty).toBe('1');
    const trades = payload.splits.train.trades as Array<Record<string, any>>;
    expect(trades).toHaveLength(1);
    const trade = trades[0]!;
    expect(Number(trade.soldBaseAmount)).toBe(1);
    expect(Number(trade.grossBuyBaseAmount)).toBe(1.011);
    expect(Number(trade.buyFeeBaseAmount)).toBe(0.01011);
    expect(Number(trade.netBuyBaseAmount)).toBe(1.00089);
    expect(Number(trade.buyQuoteUsd)).toBe(1.009989);
    expect(Number(trade.buyFeeUsd)).toBe(0.01009989);
    expect(Number(trade.sellQuoteUsd)).toBe(1.1);
    expect(Number(trade.sellFeeUsd)).toBe(0);
    expect(Number(trade.cashFlowUsd)).toBe(0.090011);
    expect(trade.partial).toBe(true);
    expect(trade.partialReasons).toContain('sell_inventory');
    expect(Number(trade.actualNetBps)).toBeCloseTo((0.090011 / 1.009989) * 10_000, 6);
    expect(payload.splits.train.fees.byVenue.gateio.tradeBuyFeeUsd).toBe(0.01009989);
    expect(payload.splits.train.fees.byVenue.bitget.sellFeeUsd).toBe(0);
    expect(payload.feeModel.verified).toBe(true);
    expect(payload.feeModel.strictEligible).toBe(false);
    expect(payload.strict.checks.feeCurrencyVerified).toBe(false);
  });

  it('writes a bound research manifest and registry entry for the replayed CLI snapshot', () => {
    const symbol = 'AAA/USDT';
    const gateio = fineMarket('gateio', symbol);
    const bitget = fineMarket('bitget', symbol);
    const books = [1_000, 1_500, 2_900].flatMap((at, index) => [
      flatBook({
        id: index * 2 + 1,
        venueId: 'gateio',
        exchangeSymbol: gateio.exchangeSymbol,
        symbol,
        at,
        bid: '0.99',
        ask: '1',
      }),
      flatBook({
        id: index * 2 + 2,
        venueId: 'bitget',
        exchangeSymbol: bitget.exchangeSymbol,
        symbol,
        at,
        bid: '0.99',
        ask: '1',
      }),
    ]);

    const { payload, evidence } = runFixture({
      markets: [gateio, bitget],
      books,
      snapshotEndAt: 3_000,
      cutoffAt: 2_000,
      fees: { gateio: '2.97', bitget: '2' },
      evidence: { runId: 'replay-cli-evidence-1' },
    });

    expect(payload.strict.strictReady).toBe(false);
    expect(payload.strict.checks.continuousSampleReady).toBe(false);
    expect(payload.strict.reasons).toContain('trade_count_below_min_per_split');
    expect(evidence).toBeDefined();
    if (!evidence) return;
    expect(evidence.validation).toEqual({ ok: true, reasons: [] });
    expect(evidence.manifest.runId).toBe('replay-cli-evidence-1');
    expect(evidence.manifest.verdict).toBe('UNKNOWN_TECHNICAL');
    expect(evidence.manifest.window).toMatchObject({
      snapshotStartAt: 1_000,
      snapshotEndAt: 3_000,
      train: { startAt: 1_000, endAt: 2_000 },
      test: { startAt: 2_000, endAt: 3_000 },
    });
    expect(evidence.manifest.snapshot.files.books.sha256).toHaveLength(64);
    expect(evidence.manifest.engine.executedBuild.artifacts.length).toBeGreaterThan(0);
    expect(
      evidence.manifest.engine.executedBuild.artifacts.some((artifact: Record<string, any>) =>
        artifact.path.endsWith('node_modules/tsx/dist/cli.mjs'),
      ),
    ).toBe(true);
    expect(evidence.manifest.binding.snapshotSha256).toBe(evidence.manifest.snapshot.sha256);
    expect(evidence.report.researchRunBinding).toEqual(evidence.manifest.binding);
    expect(payload.researchRunBinding).toEqual(evidence.manifest.binding);
    expect(evidence.registry).toHaveLength(1);
    expect(evidence.registry[0]).toMatchObject({
      runId: 'replay-cli-evidence-1',
      verdict: 'UNKNOWN_TECHNICAL',
    });
  });
});

describe('replay-taker transferability evidence', () => {
  function transferMetadataDocument(
    input: {
      gateWithdraw?: boolean;
      bitgetWithdraw?: boolean;
      gateDeposit?: boolean;
      bitgetDeposit?: boolean;
      bitgetOk?: boolean;
      code?: string;
    } = {},
  ): Record<string, unknown> {
    const network = (overrides: Record<string, unknown>) => ({
      network: 'BEP20',
      nativeName: 'BNB Smart Chain (BEP20)',
      withdrawEnabled: true,
      depositEnabled: true,
      withdrawFee: '0.5',
      minWithdrawAmount: '4',
      minDepositAmount: '1',
      estimatedArrivalMs: 60_000,
      ...overrides,
    });
    const code = input.code ?? 'AAA';
    return {
      generatedAt: '2026-12-04T00:00:00.000Z',
      source: 'public_ccxt_fetchCurrencies',
      privateApiUsed: false,
      venues: {
        gateio: {
          ok: true,
          selected: {
            [code]: {
              code,
              networks: [
                network({
                  withdrawEnabled: input.gateWithdraw ?? true,
                  depositEnabled: input.gateDeposit ?? true,
                }),
              ],
            },
          },
        },
        bitget: {
          ok: input.bitgetOk ?? true,
          selected: {
            [code]: {
              code,
              networks: [
                network({
                  withdrawEnabled: input.bitgetWithdraw ?? true,
                  depositEnabled: input.bitgetDeposit ?? true,
                }),
              ],
            },
          },
        },
      },
    };
  }

  function run(input: { transferMetadata?: unknown }) {
    const symbol = 'AAA/USDT';
    const gateio = fineMarket('gateio', symbol);
    const bitget = fineMarket('bitget', symbol);
    const books = [1_000, 1_500, 2_900].flatMap((at, index) => [
      flatBook({
        id: index * 2 + 1,
        venueId: 'gateio',
        exchangeSymbol: gateio.exchangeSymbol,
        symbol,
        at,
        bid: '0.99',
        ask: '1',
      }),
      flatBook({
        id: index * 2 + 2,
        venueId: 'bitget',
        exchangeSymbol: bitget.exchangeSymbol,
        symbol,
        at,
        bid: '0.99',
        ask: '1',
      }),
    ]);
    return runFixture({
      markets: [gateio, bitget],
      books,
      snapshotEndAt: 3_000,
      cutoffAt: 2_000,
      fees: { gateio: '2.97', bitget: '2' },
      ...input,
    });
  }

  it('fails closed when no transfer metadata is supplied', () => {
    const { payload } = run({});
    expect(payload.transferability).toMatchObject({ source: 'none', result: null });
    expect(payload.strict.checks.transferabilityVerified).toBe(false);
    expect(payload.strict.reasons).toContain('transferability_not_round_trip');
    expect(payload.strict.strictReady).toBe(false);
  });

  it('records transferable evidence and clears the transferability reason', () => {
    const { payload } = run({ transferMetadata: transferMetadataDocument() });
    expect(payload.transferability.source).toBe('file');
    expect(payload.transferability.result.verdict).toBe('transferable');
    expect(payload.transferability.result.routes).toHaveLength(2);
    expect(payload.strict.checks.transferabilityVerified).toBe(true);
    expect(payload.strict.reasons).not.toContain('transferability_not_round_trip');
  });

  it('rejects a one-way route', () => {
    const { payload } = run({
      transferMetadata: transferMetadataDocument({ bitgetWithdraw: false }),
    });
    expect(payload.transferability.result.verdict).toBe('one-way');
    expect(payload.strict.checks.transferabilityVerified).toBe(false);
    expect(payload.strict.reasons).toContain('transferability_not_round_trip');
  });

  it('fails closed when a venue transfer block is unavailable', () => {
    const { payload } = run({ transferMetadata: transferMetadataDocument({ bitgetOk: false }) });
    expect(payload.transferability.result.verdict).toBe('unknown');
    expect(payload.transferability.result.verdict).not.toBe('transferable');
    expect(payload.strict.checks.transferabilityVerified).toBe(false);
    expect(payload.strict.reasons).toContain('transferability_not_round_trip');
  });

  it('fails closed when the asset is missing from the transfer metadata', () => {
    const { payload } = run({ transferMetadata: transferMetadataDocument({ code: 'OTHER' }) });
    expect(payload.transferability.result.verdict).toBe('unknown');
    expect(payload.strict.checks.transferabilityVerified).toBe(false);
  });
});
