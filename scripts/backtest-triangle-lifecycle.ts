import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Decimal } from '@arb/core';
import {
  TRIANGLES,
  allTriangleDirections,
  bookIssues,
  depthReturnBps,
  feeFloorBps,
  parseBookLevels,
  runTrainTestLifecycle,
  type LifecycleParameterSet,
  type MarketRule,
  type Side,
  type TriangleBook,
  type TriangleDirection,
} from './lib/triangle-lifecycle.js';

const ZERO = new Decimal(0);
const TEN_THOUSAND = new Decimal(10_000);

interface SymbolStats {
  rows: number;
  valid: number;
  firstAt: number | null;
  lastAt: number | null;
}

interface TopBook {
  id: number;
  at: number;
  symbol: string;
  bid: Decimal;
  ask: Decimal;
}

interface MetadataBundle {
  generatedAt?: string;
  source?: string;
  markets?: Array<Record<string, unknown>>;
}

function arg(name: string, fallback: string): string {
  const index = process.argv.indexOf(name);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1]! : fallback;
}

function parseIntegerArg(name: string, fallback: number, minimum: number): number {
  const value = Number(arg(name, String(fallback)));
  if (!Number.isInteger(value) || value < minimum) throw new Error(`invalid ${name}`);
  return value;
}

function loadMetadata(
  path: string,
  targetSymbols: ReadonlySet<string>,
): {
  rules: Map<string, MarketRule>;
  generatedAt: string | null;
  source: string | null;
} {
  if (!existsSync(path)) throw new Error(`metadata not found: ${path}`);
  const bundle = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, '')) as MetadataBundle;
  const rules = new Map<string, MarketRule>();
  for (const market of bundle.markets ?? []) {
    if (market.venueId !== 'gateio') continue;
    if (market.active === false) continue;
    const symbol = String(market.unifiedSymbol);
    if (!targetSymbols.has(symbol)) continue;
    const amountStep = new Decimal(String(market.amountStep));
    const minAmount = new Decimal(String(market.minAmount));
    const minNotional = new Decimal(String(market.minNotional));
    if (
      amountStep.isFinite() &&
      amountStep.gt(0) &&
      minAmount.isFinite() &&
      minAmount.gte(0) &&
      minNotional.isFinite() &&
      minNotional.gte(0)
    ) {
      rules.set(symbol, { amountStep, minAmount, minNotional });
    }
  }
  return {
    rules,
    generatedAt: bundle.generatedAt ?? null,
    source: bundle.source ?? null,
  };
}

function parseBookRow(row: Record<string, unknown>): TriangleBook {
  const symbol = String(row.unified_symbol);
  return {
    id: Number(row.id),
    at: Number(row.received_at),
    symbol,
    bids: parseBookLevels(String(row.bids_json ?? '')),
    asks: parseBookLevels(String(row.asks_json ?? '')),
  };
}

function loadBooksByIds(database: DatabaseSync, ids: readonly number[]): Map<string, TriangleBook> {
  const unique = [...new Set(ids)];
  const books = new Map<string, TriangleBook>();
  if (unique.length === 0) return books;
  const placeholders = unique.map(() => '?').join(',');
  const rows = database
    .prepare(
      `SELECT id,unified_symbol,received_at,bids_json,asks_json FROM tick_books ` +
        `WHERE id IN (${placeholders})`,
    )
    .all(...unique) as Array<Record<string, unknown>>;
  for (const row of rows) {
    const book = parseBookRow(row);
    if (bookIssues(book).length === 0) books.set(book.symbol, book);
  }
  return books;
}

function loadFullBooksForSymbols(
  database: DatabaseSync,
  symbols: readonly string[],
): Map<string, TriangleBook[]> {
  const placeholders = symbols.map(() => '?').join(',');
  const statement = database.prepare(
    `SELECT id,unified_symbol,received_at,bids_json,asks_json FROM tick_books ` +
      `WHERE source='websocket' AND error IS NULL AND unified_symbol IN (${placeholders}) ` +
      `ORDER BY received_at,id`,
  );
  const booksBySymbol = new Map<string, TriangleBook[]>();
  for (const symbol of symbols) booksBySymbol.set(symbol, []);
  for (const row of statement.iterate(...symbols) as Iterable<Record<string, unknown>>) {
    const book = parseBookRow(row);
    if (bookIssues(book).length > 0) continue;
    const stream = booksBySymbol.get(book.symbol);
    if (stream !== undefined) stream.push(book);
  }
  return booksBySymbol;
}

interface MutableDirectionScan {
  direction: TriangleDirection;
  samples: number;
  maxGrossBps: Decimal | null;
  maxGrossAt: number | null;
  bestBooks: Array<{ symbol: string; at: number; ageMs: number; bid: string; ask: string }> | null;
  bestBookIds: [number, number, number] | null;
  signalSamples: number;
}

function scanTopBookStream(input: {
  database: DatabaseSync;
  symbols: readonly string[];
  directions: readonly TriangleDirection[];
  sampleMs: number;
  maxAgeMs: number;
  feeFloorBps: Decimal;
}): {
  stats: Map<string, SymbolStats>;
  firstTopBySymbol: Map<string, TopBook>;
  scans: Array<{
    direction: string;
    sides: [Side, Side, Side];
    path: string;
    samples: number;
    maxGrossBps: Decimal | null;
    maxGrossAt: number | null;
    bestBooks: Array<{
      symbol: string;
      at: number;
      ageMs: number;
      bid: string;
      ask: string;
    }> | null;
    bestBookIds: [number, number, number] | null;
    signalSamples: number;
    maxNetUpperBps: Decimal | null;
  }>;
  invalidBooks: number;
  issueCounts: Record<string, number>;
} {
  const stats = new Map<string, SymbolStats>();
  for (const symbol of input.symbols) {
    stats.set(symbol, { rows: 0, valid: 0, firstAt: null, lastAt: null });
  }
  const latestBySymbol = new Map<string, TopBook>();
  const firstTopBySymbol = new Map<string, TopBook>();
  const mutable: MutableDirectionScan[] = input.directions.map((direction) => ({
    direction,
    samples: 0,
    maxGrossBps: null,
    maxGrossAt: null,
    bestBooks: null,
    bestBookIds: null,
    signalSamples: 0,
  }));
  let invalidBooks = 0;
  const issueCounts: Record<string, number> = {};
  const evaluateBucket = (bucket: number): void => {
    const at = bucket + input.sampleMs - 1;
    for (const scan of mutable) {
      const tops: TopBook[] = [];
      let eligible = true;
      for (const symbol of scan.direction.symbols) {
        const top = latestBySymbol.get(symbol);
        if (top === undefined || at - top.at > input.maxAgeMs) {
          eligible = false;
          break;
        }
        tops.push(top);
      }
      if (!eligible) continue;
      let rate = new Decimal(1);
      for (let index = 0; index < 3; index += 1) {
        const top = tops[index]!;
        rate = scan.direction.sides[index] === 'buy' ? rate.div(top.ask) : rate.mul(top.bid);
      }
      const gross = rate.minus(1).mul(TEN_THOUSAND);
      scan.samples += 1;
      if (gross.gt(input.feeFloorBps)) scan.signalSamples += 1;
      if (scan.maxGrossBps === null || gross.gt(scan.maxGrossBps)) {
        scan.maxGrossBps = gross;
        scan.maxGrossAt = at;
        scan.bestBookIds = [tops[0]!.id, tops[1]!.id, tops[2]!.id];
        scan.bestBooks = tops.map((top) => ({
          symbol: top.symbol,
          at: top.at,
          ageMs: at - top.at,
          bid: top.bid.toFixed(),
          ask: top.ask.toFixed(),
        }));
      }
    }
  };
  const placeholders = input.symbols.map(() => '?').join(',');
  const statement = input.database.prepare(
    `SELECT id,unified_symbol,received_at,bids_json,asks_json FROM tick_books ` +
      `WHERE source='websocket' AND error IS NULL AND unified_symbol IN (${placeholders}) ` +
      `ORDER BY received_at,id`,
  );
  let nextBucket: number | null = null;
  let lastBucket: number | null = null;
  for (const row of statement.iterate(...input.symbols) as Iterable<Record<string, unknown>>) {
    const symbol = String(row.unified_symbol);
    const at = Number(row.received_at);
    const bucket = Math.floor(at / input.sampleMs) * input.sampleMs;
    if (nextBucket === null) nextBucket = bucket;
    while (nextBucket < bucket) {
      evaluateBucket(nextBucket);
      nextBucket += input.sampleMs;
    }
    lastBucket = bucket;
    const stat = stats.get(symbol) ?? { rows: 0, valid: 0, firstAt: null, lastAt: null };
    stat.rows += 1;
    const book = parseBookRow(row);
    const issues = bookIssues(book);
    if (issues.length > 0) {
      invalidBooks += 1;
      for (const issue of issues) issueCounts[issue] = (issueCounts[issue] ?? 0) + 1;
      stats.set(symbol, stat);
      continue;
    }
    stat.valid += 1;
    stat.firstAt = stat.firstAt === null ? at : Math.min(stat.firstAt, at);
    stat.lastAt = stat.lastAt === null ? at : Math.max(stat.lastAt, at);
    stats.set(symbol, stat);
    const top: TopBook = {
      id: book.id,
      at,
      symbol,
      bid: book.bids[0]!.price,
      ask: book.asks[0]!.price,
    };
    latestBySymbol.set(symbol, top);
    if (!firstTopBySymbol.has(symbol)) firstTopBySymbol.set(symbol, top);
  }
  if (nextBucket !== null && lastBucket !== null) {
    while (nextBucket <= lastBucket) {
      evaluateBucket(nextBucket);
      nextBucket += input.sampleMs;
    }
  }
  return {
    stats,
    firstTopBySymbol,
    invalidBooks,
    issueCounts,
    scans: mutable.map((scan) => ({
      direction: scan.direction.label,
      sides: scan.direction.sides,
      path: scan.direction.currencies.join('->'),
      samples: scan.samples,
      maxGrossBps: scan.maxGrossBps,
      maxGrossAt: scan.maxGrossAt,
      bestBooks: scan.bestBooks,
      bestBookIds: scan.bestBookIds,
      signalSamples: scan.signalSamples,
      maxNetUpperBps: scan.maxGrossBps === null ? null : scan.maxGrossBps.minus(input.feeFloorBps),
    })),
  };
}

function summaryRecord(summary: {
  direction: string;
  startAt: number;
  endAt: number;
  initialUsdt: Decimal;
  finalUsdt: Decimal;
  realizedPnlUsd: Decimal;
  realizedReturnBps: Decimal;
  completedCycles: number;
  blockedCycles: number;
  partialCycles: number;
  signalSamples: number;
  maxDrawdownUsd: Decimal;
  maxDrawdownBps: Decimal;
  terminal: { complete: boolean; finalBalances: Record<string, string> };
  buyHold: {
    entryAsset: string;
    quantity: Decimal;
    finalUsdt: Decimal | null;
    pnlUsd: Decimal | null;
    returnBps: Decimal | null;
    complete: boolean;
    reason: string | null;
  };
  curve: Array<{ at: number; navUsd: Decimal; complete: boolean }>;
  cycles: Array<{
    status: string;
    failureReason: string | null;
    usdtDelta: Decimal;
    residualAssets: Record<string, string>;
  }>;
}): Record<string, unknown> {
  return {
    direction: summary.direction,
    startAt: summary.startAt,
    endAt: summary.endAt,
    initialUsdt: summary.initialUsdt.toFixed(),
    finalUsdt: summary.finalUsdt.toFixed(),
    realizedPnlUsd: summary.realizedPnlUsd.toFixed(),
    realizedReturnBps: summary.realizedReturnBps.toFixed(),
    completedCycles: summary.completedCycles,
    blockedCycles: summary.blockedCycles,
    partialCycles: summary.partialCycles,
    signalSamples: summary.signalSamples,
    maxDrawdownUsd: summary.maxDrawdownUsd.toFixed(),
    maxDrawdownBps: summary.maxDrawdownBps.toFixed(),
    terminalComplete: summary.terminal.complete,
    terminalResidual: summary.terminal.finalBalances,
    buyHold: {
      entryAsset: summary.buyHold.entryAsset,
      quantity: summary.buyHold.quantity.toFixed(),
      finalUsdt: summary.buyHold.finalUsdt?.toFixed() ?? null,
      pnlUsd: summary.buyHold.pnlUsd?.toFixed() ?? null,
      returnBps: summary.buyHold.returnBps?.toFixed() ?? null,
      complete: summary.buyHold.complete,
      reason: summary.buyHold.reason,
    },
    curve: summary.curve.map((point) => ({
      at: point.at,
      navUsd: point.navUsd.toFixed(),
      complete: point.complete,
    })),
    cycles: summary.cycles.map((cycle) => ({
      status: cycle.status,
      failureReason: cycle.failureReason,
      usdtDelta: cycle.usdtDelta.toFixed(),
      residualAssets: cycle.residualAssets,
    })),
  };
}

function runLifecycleCandidates(input: {
  candidates: ReadonlyArray<{
    direction: TriangleDirection;
    booksBySymbol: ReadonlyMap<string, readonly TriangleBook[]>;
  }>;
  rules: ReadonlyMap<string, MarketRule>;
  feeRate: Decimal;
  latencyMs: number;
  sampleMs: number;
  maxAgeMs: number;
  initialUsdt: Decimal;
}): Record<string, unknown> {
  const runs: Array<Record<string, unknown>> = [];
  for (const candidate of input.candidates) {
    const direction = candidate.direction;
    const streams = direction.symbols.map((symbol) => candidate.booksBySymbol.get(symbol) ?? []);
    if (streams.some((stream) => stream.length === 0)) {
      runs.push({ direction: direction.label, error: 'missing_symbol_stream' });
      continue;
    }
    const start = Math.max(...streams.map((stream) => stream[0]!.at));
    const end = Math.min(...streams.map((stream) => stream[stream.length - 1]!.at));
    const span = end - start;
    if (span <= 1_000) {
      runs.push({ direction: direction.label, error: 'window_too_short' });
      continue;
    }
    const trainEnd = start + Math.floor(span * 0.7);
    const grid: LifecycleParameterSet[] = [10, 25, 50, 100]
      .map((notional) => new Decimal(notional))
      .filter((notional) => notional.lte(input.initialUsdt))
      .map((desiredQuote) => ({ desiredQuote, minSignalBps: ZERO }));
    if (grid.length === 0) {
      grid.push({ desiredQuote: input.initialUsdt, minSignalBps: ZERO });
    }
    const result = runTrainTestLifecycle({
      direction,
      booksBySymbol: candidate.booksBySymbol,
      rules: input.rules,
      trainWindow: { start, end: trainEnd },
      testWindow: { start: trainEnd, end },
      initialUsdt: input.initialUsdt,
      feeRatePerLeg: input.feeRate,
      latencyMs: input.latencyMs,
      sampleMs: input.sampleMs,
      maxAgeMs: input.maxAgeMs,
      parameterGrid: grid,
    });
    runs.push({
      direction: direction.label,
      selected: result.selected,
      testFrozen: result.testFrozen,
      reason: result.reason,
      train: result.trainRuns.map(summaryRecord),
      test: result.test === null ? null : summaryRecord(result.test),
    });
  }
  return { executed: true, runs };
}

function stepGranularity(input: {
  firstTopBySymbol: ReadonlyMap<string, TopBook>;
  rules: ReadonlyMap<string, MarketRule>;
  notional: Decimal;
}): Record<string, unknown> {
  const midUsd = (asset: string): Decimal | null => {
    if (asset === 'USDT') return new Decimal(1);
    const top = input.firstTopBySymbol.get(`${asset}/USDT`);
    if (top === undefined) return null;
    return top.bid.plus(top.ask).div(2);
  };
  const result: Record<string, unknown> = {};
  for (const [symbol, rule] of [...input.rules.entries()].sort(([left], [right]) =>
    left.localeCompare(right),
  )) {
    const [base, quote] = symbol.split('/');
    if (base === undefined || quote === undefined) continue;
    const top = input.firstTopBySymbol.get(symbol);
    if (top === undefined) {
      result[symbol] = { amountStep: rule.amountStep.toFixed(), stepBpsAtNotional: null };
      continue;
    }
    const midQuote = top.bid.plus(top.ask).div(2);
    const quoteUsd = midUsd(quote);
    const stepUsd = quoteUsd === null ? null : rule.amountStep.mul(midQuote).mul(quoteUsd);
    result[symbol] = {
      amountStep: rule.amountStep.toFixed(),
      minAmount: rule.minAmount.toFixed(),
      minNotional: rule.minNotional.toFixed(),
      midQuote: midQuote.toFixed(),
      stepNotionalUsd: stepUsd?.toFixed() ?? null,
      stepBpsAtNotional: stepUsd?.div(input.notional).mul(TEN_THOUSAND).toFixed() ?? null,
    };
  }
  return result;
}

function main(): void {
  const dbPath = resolve(arg('--db', 'data/ticks/strict-f/cross-quote.sqlite'));
  const metadataPath = resolve(arg('--metadata', 'data/backtests/dislocation-markets.json'));
  const feeBps = new Decimal(arg('--fee-bps', '20'));
  const latencyMs = parseIntegerArg('--latency-ms', 250, 0);
  const sampleMs = parseIntegerArg('--sample-ms', 250, 1);
  const maxAgeMs = parseIntegerArg('--max-age-ms', 5000, 0);
  const notionalUsd = new Decimal(arg('--notional-usd', '10'));
  const initialUsdt = new Decimal(arg('--initial-usdt', '100'));
  if (!feeBps.isFinite() || feeBps.lt(0) || feeBps.gte(10_000)) throw new Error('invalid fee');
  if (!notionalUsd.isFinite() || notionalUsd.lte(0)) throw new Error('invalid notional');
  if (!initialUsdt.isFinite() || initialUsdt.lte(0)) throw new Error('invalid initial USDT');
  const feeRate = feeBps.div(TEN_THOUSAND);
  const feeFloor = feeFloorBps(feeRate);
  const targetSymbols = new Set(TRIANGLES.flatMap((triangle) => [...triangle.symbols]));
  const metadata = loadMetadata(metadataPath, targetSymbols);
  const database = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const integrity = database
      .prepare(
        `SELECT ` +
          `(SELECT COUNT(*) FROM tick_books) AS total_rows, ` +
          `(SELECT COUNT(*) FROM tick_books WHERE source='websocket' AND error IS NULL) AS websocket_rows, ` +
          `(SELECT COUNT(*) FROM tick_books WHERE source='websocket' AND error IS NULL AND ` +
          `(bids_json IS NULL OR asks_json IS NULL OR json_valid(bids_json)=0 OR json_valid(asks_json)=0)) AS bad_json_rows`,
      )
      .get() as Record<string, unknown>;
    const directions = allTriangleDirections();
    const streamed = scanTopBookStream({
      database,
      symbols: [...targetSymbols],
      directions,
      sampleMs,
      maxAgeMs,
      feeFloorBps: feeFloor,
    });
    const symbolStats: Record<string, SymbolStats> = {};
    for (const [symbol, stat] of [...streamed.stats.entries()].sort(([left], [right]) =>
      left.localeCompare(right),
    )) {
      symbolStats[symbol] = stat;
    }
    const scans = streamed.scans;
    const comparable = scans.filter(
      (scan): scan is typeof scan & { maxGrossBps: Decimal } => scan.maxGrossBps !== null,
    );
    const best = comparable.reduce<(typeof comparable)[number] | null>(
      (current, scan) =>
        current === null || scan.maxGrossBps.gt(current.maxGrossBps) ? scan : current,
      null,
    );
    const maxGrossBps = best?.maxGrossBps ?? null;
    const hasSignal = maxGrossBps !== null && maxGrossBps.gt(feeFloor);
    const stepAudit = stepGranularity({
      firstTopBySymbol: streamed.firstTopBySymbol,
      rules: metadata.rules,
      notional: notionalUsd,
    });
    const worstSteps = Object.entries(stepAudit)
      .map(([symbol, value]) => {
        const record = value as Record<string, unknown>;
        return {
          symbol,
          amountStep: String(record.amountStep ?? ''),
          stepNotionalUsd: record.stepNotionalUsd === null ? null : String(record.stepNotionalUsd),
          stepBpsAtNotional:
            record.stepBpsAtNotional === null ? null : String(record.stepBpsAtNotional),
        };
      })
      .filter((entry) => entry.stepBpsAtNotional !== null)
      .sort((left, right) => Number(right.stepBpsAtNotional) - Number(left.stepBpsAtNotional))
      .slice(0, 5);
    const directionDetails = scans.map((scan) => {
      const direction = directions.find((item) => item.label === scan.direction)!;
      let depthBpsAtBest10: string | null = null;
      let depthBpsAtBest100: string | null = null;
      if (scan.bestBookIds !== null && scan.maxGrossAt !== null) {
        const loadedById = loadBooksByIds(database, scan.bestBookIds);
        const books = direction.symbols.map((symbol) => loadedById.get(symbol));
        if (books.every((book): book is TriangleBook => book !== undefined)) {
          const typed = books as [TriangleBook, TriangleBook, TriangleBook];
          depthBpsAtBest10 =
            depthReturnBps({
              direction,
              books: typed,
              notionalUsd,
            })?.toFixed() ?? null;
          depthBpsAtBest100 =
            depthReturnBps({
              direction,
              books: typed,
              notionalUsd: new Decimal(100),
            })?.toFixed() ?? null;
        }
      }
      return {
        direction: scan.direction,
        path: scan.path,
        sides: scan.sides,
        samples: scan.samples,
        maxGrossBps: scan.maxGrossBps?.toFixed() ?? null,
        maxGrossAt: scan.maxGrossAt,
        bestBooks: scan.bestBooks,
        samplesAboveFeeFloor: scan.signalSamples,
        maxNetUpperBps: scan.maxNetUpperBps?.toFixed() ?? null,
        depthBpsAtBest10,
        depthBpsAtBest100,
      };
    });
    const output: Record<string, unknown> = {
      status: hasSignal ? 'signal_found' : 'rejected_no_signal',
      researchOnly: true,
      simulationOnly: true,
      liveTrading: false,
      database: dbPath,
      metadata: metadataPath,
      metadataGeneratedAt: metadata.generatedAt,
      metadataSource: metadata.source,
      feeBpsPerLeg: feeBps.toFixed(),
      feeFloorBps: feeFloor.toFixed(),
      latencyMs,
      sampleMs,
      maxAgeMs,
      notionalUsd: notionalUsd.toFixed(),
      dataIntegrity: {
        totalRows: Number(integrity.total_rows ?? 0),
        websocketRows: Number(integrity.websocket_rows ?? 0),
        badJsonRows: Number(integrity.bad_json_rows ?? 0),
        invalidBooks: streamed.invalidBooks,
        issueCounts: streamed.issueCounts,
      },
      symbolStats,
      modelAudit: {
        directionCount: directions.length,
        feeModel: {
          feeBpsPerLeg: feeBps.toFixed(),
          threeLegMultiplier: new Decimal(1).minus(feeRate).pow(3).toFixed(),
          feeFloorBps: feeFloor.toFixed(),
        },
        stepGranularity: stepAudit,
        worstStepGranularity: worstSteps,
        directions: directions.map((direction) => ({
          direction: direction.label,
          path: direction.currencies.join('->'),
          sides: direction.sides,
          legs: direction.symbols.map((symbol, index) => ({
            symbol,
            side: direction.sides[index],
            from: direction.currencies[index],
            to: direction.currencies[index + 1],
          })),
        })),
      },
      directions: directionDetails,
      best:
        best === null
          ? null
          : {
              direction: best.direction,
              maxGrossBps: best.maxGrossBps.toFixed(),
              maxGrossAt: best.maxGrossAt,
              feeFloorBps: feeFloor.toFixed(),
              gapToFeeFloorBps: best.maxGrossBps.minus(feeFloor).toFixed(),
            },
    };
    if (!hasSignal) {
      output.ledger = {
        executed: false,
        reason:
          'maximum zero-fee executable upper bound is below the three-leg fee floor; ' +
          'no inventory cycle was simulated and no trade was manufactured',
      };
    } else {
      const candidates = directions
        .filter((direction) => {
          const scan = scans.find((item) => item.direction === direction.label);
          return scan?.maxGrossBps !== null && scan?.maxGrossBps.gt(feeFloor);
        })
        .map((direction) => ({
          direction,
          booksBySymbol: loadFullBooksForSymbols(database, direction.symbols),
        }));
      output.ledger = runLifecycleCandidates({
        candidates,
        rules: metadata.rules,
        feeRate,
        latencyMs,
        sampleMs,
        maxAgeMs,
        initialUsdt,
      });
    }
    const fullSerialized = JSON.stringify(
      output,
      (_key, value: unknown) => (value instanceof Decimal ? value.toFixed() : value),
      2,
    );
    const outputPath = arg('--out', '');
    if (outputPath !== '') {
      const resolved = resolve(outputPath);
      mkdirSync(dirname(resolved), { recursive: true });
      writeFileSync(resolved, `${fullSerialized}\n`, 'utf8');
    }
    const compact = {
      status: output.status,
      researchOnly: output.researchOnly,
      simulationOnly: output.simulationOnly,
      liveTrading: output.liveTrading,
      feeBpsPerLeg: feeBps.toFixed(),
      feeFloorBps: feeFloor.toFixed(),
      latencyMs,
      sampleMs,
      maxAgeMs,
      notionalUsd: notionalUsd.toFixed(),
      dataIntegrity: output.dataIntegrity,
      worstStepGranularity: worstSteps,
      best: output.best,
      directions: directionDetails.map((detail) => ({
        direction: detail.direction,
        path: detail.path,
        sides: detail.sides,
        samples: detail.samples,
        maxGrossBps: detail.maxGrossBps,
        maxNetUpperBps: detail.maxNetUpperBps,
        samplesAboveFeeFloor: detail.samplesAboveFeeFloor,
        depthBpsAtBest10: detail.depthBpsAtBest10,
        depthBpsAtBest100: detail.depthBpsAtBest100,
      })),
      ledger: output.ledger,
      outputPath: outputPath === '' ? null : resolve(outputPath),
    };
    console.log(
      JSON.stringify(
        compact,
        (_key, value: unknown) => (value instanceof Decimal ? value.toFixed() : value),
        2,
      ),
    );
  } finally {
    database.close();
  }
}

main();
