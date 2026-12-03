import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';

type Json = Record<string, any>;

interface MarketConfig {
  base: string;
  symbol: string;
  sourceDb: string;
  venues: ['gateio', 'bitget'];
}

interface RunResult {
  ok: boolean;
  code: number | null;
  stdout: string;
  stderr: string;
}

interface RunRecord {
  name: string;
  base: string;
  clipUsd: string;
  minNetBps: string;
  path: string;
  error: string | null;
  payload: Json | null;
  train: Json | null;
  test: Json | null;
  continuous: Json | null;
  provenance: 'H_FIXED_REUSED' | 'N_RERUN';
  sourcePath: string;
}

const SOURCE_DB = resolve('data/ticks/ws-ticks.sqlite');
const OUT_DIR = resolve('data/backtests/ds-group-n');
const AUDIT_PATH = resolve('.audit-tmp/ds-group-n.json');
const INVENTORY_PATH = resolve('.audit-tmp/ds-group-n-inventory.json');
const EMPTY_TRADES_DB = resolve('.audit-tmp/ds-group-n-empty-trades.sqlite');
const PREPARED_DIR = resolve('.audit-tmp/ds-group-n-prepared');
const H_OUT_DIR = resolve('data/backtests/ds-group-h');
// DS-H is a superseded quote-fee ledger. Its historical outputs are not strict evidence.
const H_OUTPUT_CUTOFF_MS = Date.parse('2026-12-02T01:08:00.000Z');
const H_REUSABLE_MARKETS = new Set(['AEON', 'IR', 'KAT', 'KNC']);
const REPLAY = resolve('scripts/ds-group-h-replay.ts');
const MAIN_REPLAY = resolve('scripts/replay-taker-inventory.ts');
const TSX_CLI = resolve('node_modules/tsx/dist/cli.mjs');

const MARKETS: readonly MarketConfig[] = ['AEON', 'IR', 'KAT', 'KNC', 'LIGHT', 'RLS'].map(
  (base) => ({
    base,
    symbol: `${base}/USDT`,
    sourceDb: SOURCE_DB,
    venues: ['gateio', 'bitget'] as const,
  }),
);

const CLIPS = ['0.5', '1', '2.5', '5'] as const;
const MIN_NET_BPS = ['0', '1', '2'] as const;
const LATENCY_MS = 250;
const MAX_BOOK_AGE_MS = 5_000;
const TRAIN_FRACTION = 0.7;
const INITIAL_USDT = '5';
const INITIAL_BASE_USD = '5';
const FEES = 'gateio=2.97,bitget=2';
const STRICT_MIN_TRADES_PER_SPLIT = 50;
const STRICT_MIN_SPLIT_MS = 30 * 60 * 1_000;

function readJson(path: string): Json {
  return JSON.parse(readFileSync(path, 'utf8')) as Json;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function numberValue(value: unknown, fallback = 0): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function run(command: string, args: string[]): Promise<RunResult> {
  return new Promise((resolvePromise) => {
    const child = spawn(command, args, {
      cwd: resolve('.'),
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.on('error', (error) => {
      resolvePromise({ ok: false, code: null, stdout, stderr: String(error) });
    });
    child.on('close', (code) => {
      resolvePromise({ ok: code === 0, code, stdout, stderr });
    });
  });
}

function prepareMarketDb(market: MarketConfig): string {
  mkdirSync(PREPARED_DIR, { recursive: true });
  const destPath = resolve(PREPARED_DIR, `${market.base.toLowerCase()}.sqlite`);
  if (existsSync(destPath)) rmSync(destPath);
  const sourcePath = SOURCE_DB;
  const db = new DatabaseSync(destPath);
  try {
    db.exec(`ATTACH DATABASE '${sourcePath}' AS source`);
    db.exec(`
      CREATE TABLE tick_books AS
      SELECT * FROM source.tick_books
      WHERE base = '${market.base}' AND quote = 'USDT'
        AND venue_id IN ('gateio', 'bitget');
      CREATE INDEX idx_tick_books_lookup
        ON tick_books(venue_id, unified_symbol, received_at);
      CREATE TABLE public_trades (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        trade_key TEXT NOT NULL,
        venue_id TEXT NOT NULL,
        exchange_symbol TEXT NOT NULL,
        unified_symbol TEXT NOT NULL,
        base TEXT NOT NULL,
        quote TEXT NOT NULL,
        venue_trade_id TEXT NOT NULL,
        exchange_timestamp INTEGER,
        exchange_datetime TEXT,
        local_received_at INTEGER NOT NULL,
        latency_ms INTEGER,
        price TEXT NOT NULL,
        amount TEXT NOT NULL,
        cost TEXT,
        aggressor_side TEXT,
        taker_or_maker TEXT,
        trade_type TEXT,
        raw_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE public_trade_stream_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        venue_id TEXT NOT NULL,
        exchange_symbol TEXT,
        unified_symbol TEXT,
        event TEXT NOT NULL,
        observed_at INTEGER NOT NULL,
        message TEXT,
        details_json TEXT
      );
    `);
    db.exec('DETACH DATABASE source');
    const count = Number(
      (db.prepare('SELECT COUNT(*) AS n FROM tick_books').get() as { n: number }).n,
    );
    if (count <= 0) throw new Error(`prepared market DB is empty: ${market.base}`);
    return destPath;
  } finally {
    db.close();
  }
}

function ensureEmptyTradesDb(): void {
  if (existsSync(EMPTY_TRADES_DB)) return;
  const db = new DatabaseSync(EMPTY_TRADES_DB);
  try {
    db.exec(`
      CREATE TABLE public_trades (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        trade_key TEXT NOT NULL,
        venue_id TEXT NOT NULL,
        exchange_symbol TEXT NOT NULL,
        unified_symbol TEXT NOT NULL,
        base TEXT NOT NULL,
        quote TEXT NOT NULL,
        venue_trade_id TEXT NOT NULL,
        exchange_timestamp INTEGER,
        exchange_datetime TEXT,
        local_received_at INTEGER NOT NULL,
        latency_ms INTEGER,
        price TEXT NOT NULL,
        amount TEXT NOT NULL,
        cost TEXT,
        aggressor_side TEXT,
        taker_or_maker TEXT,
        trade_type TEXT,
        raw_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE public_trade_stream_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        venue_id TEXT NOT NULL,
        exchange_symbol TEXT,
        unified_symbol TEXT,
        event TEXT NOT NULL,
        observed_at INTEGER NOT NULL,
        message TEXT,
        details_json TEXT
      );
    `);
  } finally {
    db.close();
  }
}

function inventoryAudit(): Json {
  const db = new DatabaseSync(SOURCE_DB, { readOnly: true });
  try {
    const rows = db
      .prepare(
        `SELECT base, venue_id, COUNT(*) AS rows,
                MIN(received_at) AS first_at,
                MAX(received_at) AS last_at,
                SUM(CASE WHEN source = 'websocket' THEN 1 ELSE 0 END) AS websocket_rows,
                SUM(CASE WHEN error IS NOT NULL AND error <> '' THEN 1 ELSE 0 END) AS error_rows
         FROM tick_books
         GROUP BY base, venue_id
         ORDER BY base, venue_id`,
      )
      .all() as Json[];
    return {
      sourceDb: SOURCE_DB,
      selectedMarkets: MARKETS.map((market) => market.base),
      excludedByTask: [
        'WLFI',
        'BABYSHARK',
        'WARD',
        'BTW',
        'NPC',
        'LMWR',
        'LAB',
        'TRUMP',
        'PEPE',
        'UNI',
        'LINK',
        'ENA',
        'JCT',
        'KII',
        'IDOL',
        'USELESS',
        'BTC',
        'ETH',
      ],
      coverage: rows,
      publicTrades: 0,
      publicTradeNote:
        'This WS capture has no public_trades table. Taker fills are book-walk simulations; no public print is reused as a fill.',
    };
  } finally {
    db.close();
  }
}

function splitSummary(split: Json | null, name: 'train' | 'test' | 'continuous'): Json {
  if (!split) return { name, available: false };
  const directions = (split.directions ?? {}) as Record<string, Json>;
  const directionRows = Object.entries(directions).map(([direction, value]) => ({
    direction,
    actualTradeCount: numberValue(value.actualTradeCount),
    actualNetMeanBps: finiteNumber(value.actualNetMeanBps),
    actualCashFlowUsd: finiteNumber(value.actualCashFlowUsd),
    grossSignalCount: numberValue(value.grossSignalCount),
    probeNetPositiveCount: numberValue(value.probeNetPositiveCount),
  }));
  const trades = Array.isArray(split.trades) ? split.trades : [];
  const actualNetValues = trades
    .map((trade: Json) => numberValue(trade.actualNetBps, Number.NaN))
    .filter((value) => Number.isFinite(value));
  return {
    name,
    available: true,
    startAt: finiteNumber(split.startAt),
    endAt: finiteNumber(split.endAt),
    durationMs:
      finiteNumber(split.startAt) !== null && finiteNumber(split.endAt) !== null
        ? Number(split.endAt) - Number(split.startAt)
        : null,
    triggers: numberValue(split.triggerCount),
    signals: numberValue(split.signals),
    trades: Array.isArray(split.trades) ? trades.length : null,
    actualNetMeanBps:
      actualNetValues.length > 0
        ? actualNetValues.reduce((sum, value) => sum + value, 0) / actualNetValues.length
        : null,
    actualNetMinBps: actualNetValues.length > 0 ? Math.min(...actualNetValues) : null,
    strategyPnlUsd: finiteNumber(split.liquidation?.strategyPnlUsd),
    buyHoldLiquidationPnlUsd: finiteNumber(split.buyHold?.liquidationPnlUsd),
    strategyVsBuyHoldLiquidationPnlUsd: finiteNumber(split.strategyVsBuyHoldLiquidationPnlUsd),
    liquidationComplete: split.liquidation?.complete === true,
    buyHoldComplete: split.buyHold?.complete === true,
    feesUsd: finiteNumber(split.liquidation?.totalFeesUsd),
    unknown: Array.isArray(split.unknown) ? split.unknown : [],
    minimumBalances: split.minimumBalances ?? null,
    actualDirectionCount: directionRows.filter((row) => row.actualTradeCount > 0).length,
    directions: directionRows,
    rejections: split.rejections ?? {},
    validity: split.validity ?? null,
    strictChecks: split.strict?.checks ?? null,
    strictReasons: split.strict?.reasons ?? null,
  };
}

function nonNegativeBalances(split: Json | null): boolean {
  if (!split) return false;
  const balances = split.minimumBalances;
  if (!balances || typeof balances !== 'object') return false;
  return Object.values(balances).every((value) => {
    if (!value || typeof value !== 'object') return false;
    const row = value as Json;
    return numberValue(row.minUsdtUsd, -1) >= 0 && numberValue(row.minBaseQty, -1) >= 0;
  });
}

function strictReasons(run: RunRecord): string[] {
  const reasons = new Set<string>();
  if (run.error) reasons.add('REPLAY_ERROR');
  if (!run.train || !run.test || !run.continuous) reasons.add('RESULT_MISSING');
  if (!run.train || !run.test) return [...reasons];
  const train = splitSummary(run.train, 'train');
  const test = splitSummary(run.test, 'test');
  const continuous = splitSummary(run.continuous, 'continuous');
  if (train.unknown.length > 0 || test.unknown.length > 0) reasons.add('UNKNOWN_PRESENT');
  if (!train.liquidationComplete || !test.liquidationComplete)
    reasons.add('LIQUIDATION_INCOMPLETE');
  if (!nonNegativeBalances(run.train) || !nonNegativeBalances(run.test)) {
    reasons.add('NEGATIVE_BALANCE');
  }
  if (continuous.unknown.length > 0) reasons.add('CONTINUOUS_UNKNOWN_PRESENT');
  if (!continuous.liquidationComplete || !continuous.buyHoldComplete) {
    reasons.add('CONTINUOUS_LIQUIDATION_INCOMPLETE');
  }
  if (!nonNegativeBalances(run.continuous)) reasons.add('CONTINUOUS_NEGATIVE_BALANCE');
  if (numberValue(train.trades) < STRICT_MIN_TRADES_PER_SPLIT) {
    reasons.add('TRAIN_TRADES_BELOW_50');
  }
  if (numberValue(test.trades) < STRICT_MIN_TRADES_PER_SPLIT) {
    reasons.add('TEST_TRADES_BELOW_50');
  }
  if (numberValue(train.durationMs) < STRICT_MIN_SPLIT_MS) reasons.add('TRAIN_DURATION_BELOW_30M');
  if (numberValue(test.durationMs) < STRICT_MIN_SPLIT_MS) reasons.add('TEST_DURATION_BELOW_30M');
  if (train.actualDirectionCount < 2) reasons.add('TRAIN_ONE_WAY_ONLY');
  if (test.actualDirectionCount < 2) reasons.add('TEST_ONE_WAY_ONLY');
  if (train.strategyPnlUsd === null || train.strategyPnlUsd <= 0) {
    reasons.add('TRAIN_PNL_NOT_POSITIVE');
  }
  if (test.strategyPnlUsd === null || test.strategyPnlUsd <= 0) {
    reasons.add('TEST_PNL_NOT_POSITIVE');
  }
  if (test.strategyVsBuyHoldLiquidationPnlUsd === null) {
    reasons.add('TEST_BUY_HOLD_UNKNOWN');
  } else if (test.strategyVsBuyHoldLiquidationPnlUsd <= 0) {
    reasons.add('TEST_DOES_NOT_BEAT_BUY_HOLD');
  }
  if (continuous.strategyPnlUsd === null || continuous.strategyPnlUsd <= 0) {
    reasons.add('CONTINUOUS_PNL_NOT_POSITIVE');
  }
  if (
    continuous.strategyVsBuyHoldLiquidationPnlUsd === null ||
    continuous.strategyVsBuyHoldLiquidationPnlUsd <= 0
  ) {
    reasons.add('CONTINUOUS_DOES_NOT_BEAT_BUY_HOLD');
  }
  return [...reasons];
}

function selectRun(runs: readonly RunRecord[]): {
  selected: RunRecord | null;
  eligibleCount: number;
  reason: string;
} {
  const eligible = runs.filter(
    (run) =>
      !run.error &&
      run.train &&
      Array.isArray(run.train.unknown) &&
      run.train.unknown.length === 0 &&
      Array.isArray(run.train.trades) &&
      run.train.trades.length >= 1 &&
      finiteNumber(run.train.liquidation?.strategyPnlUsd) !== null &&
      nonNegativeBalances(run.train),
  );
  if (eligible.length === 0) {
    return { selected: null, eligibleCount: 0, reason: 'NO_ELIGIBLE_TRAIN_RUN' };
  }
  eligible.sort((left, right) => {
    const leftPnl = numberValue(left.train?.liquidation?.strategyPnlUsd);
    const rightPnl = numberValue(right.train?.liquidation?.strategyPnlUsd);
    if (rightPnl !== leftPnl) return rightPnl - leftPnl;
    const leftTrades = Array.isArray(left.train?.trades) ? left.train.trades.length : 0;
    const rightTrades = Array.isArray(right.train?.trades) ? right.train.trades.length : 0;
    if (rightTrades !== leftTrades) return rightTrades - leftTrades;
    if (numberValue(left.minNetBps) !== numberValue(right.minNetBps)) {
      return numberValue(left.minNetBps) - numberValue(right.minNetBps);
    }
    return numberValue(left.clipUsd) - numberValue(right.clipUsd);
  });
  return {
    selected: eligible[0]!,
    eligibleCount: eligible.length,
    reason: 'MAX_TRAIN_LIQUIDATION_PNL_ONLY',
  };
}

function compactRun(run: RunRecord): Json {
  return {
    name: run.name,
    clipUsd: run.clipUsd,
    minNetBps: run.minNetBps,
    provenance: run.provenance,
    sourcePath: run.sourcePath,
    error: run.error,
    train: splitSummary(run.train, 'train'),
    test: splitSummary(run.test, 'test'),
    continuous: splitSummary(run.continuous, 'continuous'),
    sampleGate: {
      minTradesPerSplit: STRICT_MIN_TRADES_PER_SPLIT,
      minSplitDurationMs: STRICT_MIN_SPLIT_MS,
      trainTrades: splitSummary(run.train, 'train').trades,
      testTrades: splitSummary(run.test, 'test').trades,
      trainDurationMs: splitSummary(run.train, 'train').durationMs,
      testDurationMs: splitSummary(run.test, 'test').durationMs,
    },
    strictReasons: strictReasons(run),
  };
}

function fileHash(path: string): string | null {
  try {
    return createHash('sha256').update(readFileSync(path)).digest('hex');
  } catch {
    return null;
  }
}

function isFixedActualNetResult(payload: Json): boolean {
  const generatedAt = Date.parse(String(payload.generatedAt ?? ''));
  return (
    Number.isFinite(generatedAt) &&
    generatedAt >= H_OUTPUT_CUTOFF_MS &&
    payload.executionModel === 'taker_walk_asof_received_books_plus_fixed_latency' &&
    payload.splits?.train &&
    payload.splits?.test &&
    payload.continuous &&
    Array.isArray(payload.splits.train.trades) &&
    Array.isArray(payload.splits.test.trades)
  );
}

function copyRunAuxiliaryFiles(sourceJsonPath: string, destinationJsonPath: string): void {
  for (const suffix of ['.json', '.csv', '.continuous.csv']) {
    const source = sourceJsonPath.replace(/\.json$/i, suffix);
    if (!existsSync(source)) continue;
    copyFileSync(source, destinationJsonPath.replace(/\.json$/i, suffix));
  }
}

async function main(): Promise<void> {
  if (!existsSync(SOURCE_DB)) throw new Error(`source DB missing: ${SOURCE_DB}`);
  if (!existsSync(REPLAY)) throw new Error(`replay missing: ${REPLAY}`);
  if (!existsSync(TSX_CLI)) throw new Error(`tsx CLI missing: ${TSX_CLI}`);
  ensureEmptyTradesDb();
  mkdirSync(OUT_DIR, { recursive: true });
  mkdirSync(resolve('.audit-tmp'), { recursive: true });

  const inventory = inventoryAudit();
  writeFileSync(INVENTORY_PATH, `${JSON.stringify(inventory, null, 2)}\n`, 'utf8');
  for (const market of MARKETS) {
    if (!H_REUSABLE_MARKETS.has(market.base)) {
      market.sourceDb = prepareMarketDb(market);
    }
  }

  const jobs = MARKETS.flatMap((market) =>
    CLIPS.flatMap((clipUsd) =>
      MIN_NET_BPS.map((minNetBps) => ({
        market,
        clipUsd,
        minNetBps,
        name: `${market.base.toLowerCase()}-clip${clipUsd}-min${minNetBps}`,
      })),
    ),
  );
  const runs: RunRecord[] = [];
  const runJob = async (job: (typeof jobs)[number]): Promise<void> => {
    const outPath = resolve(OUT_DIR, `${job.name}.json`);
    const hPath = resolve(H_OUT_DIR, `${job.name}.json`);
    if (H_REUSABLE_MARKETS.has(job.market.base) && existsSync(hPath)) {
      const hStat = statSync(hPath);
      if (hStat.mtimeMs >= H_OUTPUT_CUTOFF_MS) {
        const hPayload = readJson(hPath);
        if (isFixedActualNetResult(hPayload)) {
          copyRunAuxiliaryFiles(hPath, outPath);
          runs.push({
            name: job.name,
            base: job.market.base,
            clipUsd: job.clipUsd,
            minNetBps: job.minNetBps,
            path: outPath,
            error: null,
            payload: hPayload,
            train: hPayload.splits?.train ?? null,
            test: hPayload.splits?.test ?? null,
            continuous: hPayload.continuous ?? null,
            provenance: 'H_FIXED_REUSED',
            sourcePath: hPath,
          });
          return;
        }
      }
    }
    if (job.market.sourceDb === SOURCE_DB) {
      job.market.sourceDb = prepareMarketDb(job.market);
    }
    const result = await run(process.execPath, [
      TSX_CLI,
      REPLAY,
      '--db',
      job.market.sourceDb,
      '--trades-db',
      EMPTY_TRADES_DB,
      '--venues',
      job.market.venues.join(','),
      '--symbol',
      job.market.symbol,
      '--latency-ms',
      String(LATENCY_MS),
      '--max-book-age-ms',
      String(MAX_BOOK_AGE_MS),
      '--train-fraction',
      String(TRAIN_FRACTION),
      '--initial-usdt',
      INITIAL_USDT,
      '--initial-base-usd',
      INITIAL_BASE_USD,
      '--trade-notional-usd',
      job.clipUsd,
      '--min-executable-net-bps',
      job.minNetBps,
      '--fees',
      FEES,
      '--depth',
      '20',
      '--out',
      outPath,
    ]);
    if (!result.ok || !existsSync(outPath)) {
      runs.push({
        name: job.name,
        base: job.market.base,
        clipUsd: job.clipUsd,
        minNetBps: job.minNetBps,
        path: outPath,
        error: (result.stderr || result.stdout || `exit ${result.code}`)
          .trim()
          .split(/\r?\n/)
          .slice(0, 8)
          .join(' | '),
        payload: null,
        train: null,
        test: null,
        continuous: null,
        provenance: 'N_RERUN',
        sourcePath: outPath,
      });
      return;
    }
    const payload = readJson(outPath);
    runs.push({
      name: job.name,
      base: job.market.base,
      clipUsd: job.clipUsd,
      minNetBps: job.minNetBps,
      path: outPath,
      error: null,
      payload,
      train: payload.splits?.train ?? null,
      test: payload.splits?.test ?? null,
      continuous: payload.continuous ?? null,
      provenance: 'N_RERUN',
      sourcePath: outPath,
    });
  };
  await Promise.all(
    MARKETS.map(async (market) => {
      const marketJobs = jobs.filter((job) => job.market.base === market.base);
      for (const job of marketJobs) await runJob(job);
    }),
  );

  const coins: Json = {};
  let strictPositiveCount = 0;
  let selectedCount = 0;
  for (const market of MARKETS) {
    const marketRuns = runs
      .filter((run) => run.base === market.base)
      .sort((left, right) => left.name.localeCompare(right.name));
    const { selected, eligibleCount, reason } = selectRun(marketRuns);
    const selectedSummary = selected ? compactRun(selected) : null;
    const reasons = selected ? strictReasons(selected) : ['NO_ELIGIBLE_TRAIN_RUN'];
    const strictPositive = reasons.length === 0;
    if (selected) selectedCount += 1;
    if (strictPositive) strictPositiveCount += 1;
    coins[market.base] = {
      source: market.sourceDb,
      symbol: market.symbol,
      venues: market.venues,
      runCount: marketRuns.length,
      replayErrorCount: marketRuns.filter((run) => run.error !== null).length,
      selection: {
        reason,
        eligibleTrainingRuns: eligibleCount,
        usesTestForSelection: false,
        selected: selectedSummary,
      },
      strictVerdict: {
        status: strictPositive ? 'STRICT_POSITIVE_CANDIDATE' : 'FAIL',
        strictPositive,
        reasons,
      },
      runs: marketRuns.map(compactRun),
    };
  }

  const testPnlRows = [
    'market,selected_run,clip_usd,min_net_bps,train_trades,test_trades,train_duration_ms,test_duration_ms,train_pnl_usd,test_pnl_usd,test_buy_hold_liquidation_pnl_usd,test_vs_buy_hold_usd,continuous_pnl_usd,continuous_buy_hold_pnl_usd,unknown,non_negative,liquidation_complete,strict_status,reasons',
  ];
  for (const market of MARKETS) {
    const coin = coins[market.base] as Json;
    const selected = coin?.selection?.selected as Json | null;
    if (!selected) {
      testPnlRows.push(
        [
          market.base,
          '',
          '',
          '',
          '',
          '',
          '',
          '',
          '',
          '',
          '',
          '',
          '',
          '',
          '',
          '',
          '',
          coin?.strictVerdict?.status ?? 'FAIL',
          (coin?.strictVerdict?.reasons ?? ['NO_ELIGIBLE_TRAIN_RUN']).join('|'),
        ].join(','),
      );
      continue;
    }
    const train = selected.train as Json;
    const test = selected.test as Json;
    const continuous = selected.continuous as Json;
    const unknown = [
      ...(train.unknown ?? []),
      ...(test.unknown ?? []),
      ...(continuous.unknown ?? []),
    ].join('|');
    const nonNegative =
      nonNegativeBalances(selected.train as Json) &&
      nonNegativeBalances(selected.test as Json) &&
      nonNegativeBalances(selected.continuous as Json);
    testPnlRows.push(
      [
        market.base,
        selected.name,
        selected.clipUsd,
        selected.minNetBps,
        train.trades,
        test.trades,
        train.durationMs,
        test.durationMs,
        train.strategyPnlUsd,
        test.strategyPnlUsd,
        test.buyHoldLiquidationPnlUsd,
        test.strategyVsBuyHoldLiquidationPnlUsd,
        continuous.strategyPnlUsd,
        continuous.buyHoldLiquidationPnlUsd,
        unknown,
        nonNegative,
        train.liquidationComplete && test.liquidationComplete && continuous.liquidationComplete,
        coin.strictVerdict.status,
        (coin.strictVerdict.reasons ?? []).join('|'),
      ].join(','),
    );
  }
  writeFileSync(resolve(OUT_DIR, 'test-pnl.csv'), `${testPnlRows.join('\n')}\n`, 'utf8');

  const payload = {
    generatedAt: new Date().toISOString(),
    researchOnly: true,
    simulationOnly: true,
    invalidatedPriorOutputs: true,
    invalidationReason:
      'The pre-fix H attempt contained replay errors and is INVALID as evidence. Only H run files generated/mtime at or after 2026-12-02T01:08:00Z with executionModel taker_walk_asof_received_books_plus_fixed_latency are reused; the formal H summary now has 48 runs and 0 replay errors.',
    objective: 'Find strict out-of-sample positive inventory-aware taker candidates',
    sourceDb: SOURCE_DB,
    outputDir: OUT_DIR,
    inventoryPath: INVENTORY_PATH,
    sourceReuse: {
      hFormalSummary: resolve('.audit-tmp/ds-group-h.json'),
      hMarketsReused: [...H_REUSABLE_MARKETS],
      reusedRuns: runs.filter((run) => run.provenance === 'H_FIXED_REUSED').length,
      nRerunRuns: runs.filter((run) => run.provenance === 'N_RERUN').length,
      hCutoffIso: new Date(H_OUTPUT_CUTOFF_MS).toISOString(),
      actualNetAndMapDedupeRequired: true,
    },
    constraints: {
      venues: ['gateio', 'bitget'],
      latencyMs: LATENCY_MS,
      maxBookAgeMs: MAX_BOOK_AGE_MS,
      trainFraction: TRAIN_FRACTION,
      initialUsdtPerVenue: INITIAL_USDT,
      initialBaseUsdPerVenue: INITIAL_BASE_USD,
      clipsUsd: CLIPS,
      minNetBps: MIN_NET_BPS,
      feesBps: { gateio: 2.97, bitget: 2 },
      feeRegime: 'ACCOUNT_FEE_ASSUMPTION_NOT_FRESH_PRIVATE_PROOF',
      exactTakerWalk: true,
      actualFillNetThresholdEnforced: true,
      executionBookContentFingerprintDedupe: true,
      publicTradeFills: 'NONE_TAKER_BOOK_WALK_ONLY',
      executionBookSideReuse: 'FORBIDDEN',
      nonNegativeCashAndInventory: true,
      unknownPolicy: 'KEEP_UNKNOWN_AND_FAIL',
      terminalLiquidation: 'walk final bids with taker fees',
      buyHoldBenchmark: 'same initial inventory and terminal liquidation',
      trainingSelection: 'MAX_TRAIN_LIQUIDATION_PNL_ONLY',
      frozenTest: true,
      strictMinimum: {
        tradesPerSplit: STRICT_MIN_TRADES_PER_SPLIT,
        splitDurationMs: STRICT_MIN_SPLIT_MS,
        bothDirections: true,
        testPnlPositive: true,
        testBeatsSameInventoryBuyHold: true,
        continuousPnlPositive: true,
        continuousBeatsBuyHold: true,
        unknownAllowed: false,
      },
    },
    inventory,
    replayLineage: {
      mainReplay: MAIN_REPLAY,
      mainReplaySha256: fileHash(MAIN_REPLAY),
      variantReplay: REPLAY,
      variantReplaySha256: fileHash(REPLAY),
      takerFillBudget: {
        path: resolve('scripts/lib/taker-fill-budget.ts'),
        sha256: fileHash(resolve('scripts/lib/taker-fill-budget.ts')),
        actualNetThreshold: true,
        mapDedupe: true,
        dedupeFunction: 'claimTakerExecutionOpportunity',
      },
      variantDelta:
        'main replay plus --trades-db separation; strict fill budget, actual-net validation and content dedupe copied from main',
    },
    aggregate: {
      markets: MARKETS.length,
      runs: runs.length,
      runsWithReplayError: runs.filter((run) => run.error !== null).length,
      reusedHFixedRuns: runs.filter((run) => run.provenance === 'H_FIXED_REUSED').length,
      nRerunRuns: runs.filter((run) => run.provenance === 'N_RERUN').length,
      marketsWithSelectedTrainingRun: selectedCount,
      strictPositiveMarkets: strictPositiveCount,
      verdict: strictPositiveCount > 0 ? 'STRICT_POSITIVE_FOUND' : 'NO_STRICT_POSITIVE_RETURN',
    },
    coins,
  };
  writeFileSync(AUDIT_PATH, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');

  for (const [base, raw] of Object.entries(coins)) {
    const coin = raw as Json;
    const selected = coin.selection?.selected;
    console.log(
      JSON.stringify({
        base,
        selected: selected
          ? {
              clipUsd: selected.clipUsd,
              minNetBps: selected.minNetBps,
              trainTrades: selected.train?.trades ?? null,
              trainPnlUsd: selected.train?.strategyPnlUsd ?? null,
              testTrades: selected.test?.trades ?? null,
              testPnlUsd: selected.test?.strategyPnlUsd ?? null,
              testBuyHoldUsd: selected.test?.buyHoldLiquidationPnlUsd ?? null,
              testVsBuyHoldUsd: selected.test?.strategyVsBuyHoldLiquidationPnlUsd ?? null,
              unknown: selected.test?.unknown ?? [],
            }
          : null,
        status: coin.strictVerdict?.status ?? 'UNKNOWN',
        reasons: coin.strictVerdict?.reasons ?? [],
      }),
    );
  }
  console.log(JSON.stringify({ audit: AUDIT_PATH, aggregate: payload.aggregate }));
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
