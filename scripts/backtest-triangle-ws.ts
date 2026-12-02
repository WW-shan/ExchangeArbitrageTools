import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { Decimal, floorToStep } from '@arb/core';
import type { BookLevel } from './lib/tick-backtest.js';

interface Book {
  id: number;
  at: number;
  symbol: string;
  base: string;
  quote: string;
  bids: BookLevel[];
  asks: BookLevel[];
}

interface MarketRule {
  amountStep: Decimal;
  minAmount: Decimal;
  minNotional: Decimal;
}

interface Triangle {
  name: string;
  symbols: [string, string, string];
  currencies: [string, string, string, string];
  sides: ['buy' | 'sell', 'buy' | 'sell', 'buy' | 'sell'];
}

interface Execution {
  signalAt: number;
  direction: string;
  startQuote: Decimal;
  finalQuote: Decimal;
  netBps: Decimal;
  legs: Array<Record<string, unknown>>;
}

interface Evaluation {
  amount: Decimal;
  legs: Array<Record<string, unknown>>;
  reason: string | null;
}

function evaluateTriangle(input: {
  symbols: readonly string[];
  sides: readonly ('buy' | 'sell')[];
  books: readonly Book[];
  rules: ReadonlyMap<string, MarketRule>;
  amount: Decimal;
  feeRate: Decimal;
}): Evaluation {
  let amount = input.amount;
  const legs: Array<Record<string, unknown>> = [];
  for (let index = 0; index < 3; index += 1) {
    const symbol = input.symbols[index]!;
    const book = input.books[index]!;
    const leg = executeLeg({
      book,
      rule: input.rules.get(symbol)!,
      side: input.sides[index]!,
      amount,
      feeRate: input.feeRate,
    });
    legs.push({
      symbol,
      side: input.sides[index],
      at: book.at,
      input: leg.input.toFixed(),
      output: leg.output.toFixed(),
      dust: leg.dust.toFixed(),
      reason: leg.reason,
    });
    if (leg.reason) return { amount, legs, reason: `${index}:${leg.reason}` };
    amount = leg.output;
  }
  return { amount, legs, reason: null };
}

const TRIANGLES: Triangle[] = [
  {
    name: 'ETH_BTC',
    symbols: ['ETH/USDT', 'ETH/BTC', 'BTC/USDT'],
    currencies: ['USDT', 'ETH', 'BTC', 'USDT'],
    sides: ['buy', 'sell', 'sell'],
  },
  {
    name: 'GT_BTC',
    symbols: ['BTC/USDT', 'GT/BTC', 'GT/USDT'],
    currencies: ['USDT', 'BTC', 'GT', 'USDT'],
    sides: ['buy', 'sell', 'sell'],
  },
  {
    name: 'KLV_ETH',
    symbols: ['ETH/USDT', 'KLV/ETH', 'KLV/USDT'],
    currencies: ['USDT', 'ETH', 'KLV', 'USDT'],
    sides: ['buy', 'sell', 'sell'],
  },
  {
    name: 'RBC_ETH',
    symbols: ['ETH/USDT', 'RBC/ETH', 'RBC/USDT'],
    currencies: ['USDT', 'ETH', 'RBC', 'USDT'],
    sides: ['buy', 'sell', 'sell'],
  },
  {
    name: 'CSPR_ETH',
    symbols: ['ETH/USDT', 'CSPR/ETH', 'CSPR/USDT'],
    currencies: ['USDT', 'ETH', 'CSPR', 'USDT'],
    sides: ['buy', 'sell', 'sell'],
  },
];

function arg(name: string, fallback: string): string {
  const index = process.argv.indexOf(name);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1]! : fallback;
}

function parseLevels(raw: string): BookLevel[] {
  const parsed = JSON.parse(raw) as unknown;
  if (!Array.isArray(parsed)) return [];
  return parsed.flatMap((entry) => {
    if (!Array.isArray(entry) || entry.length < 2) return [];
    const price = new Decimal(String(entry[0]));
    const amount = new Decimal(String(entry[1]));
    return price.gt(0) && amount.gt(0) ? [{ price, amount }] : [];
  });
}

function latest(books: readonly Book[], at: number, maxAgeMs: number): Book | null {
  let low = 0;
  let high = books.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (books[middle]!.at <= at) low = middle + 1;
    else high = middle;
  }
  const book = low === 0 ? undefined : books[low - 1];
  return book && at - book.at >= 0 && at - book.at <= maxAgeMs ? book : null;
}

function walkSell(
  book: Book,
  requestedBase: Decimal,
): { output: Decimal; input: Decimal; depth: boolean } {
  let remaining = requestedBase;
  let output = new Decimal(0);
  for (const level of book.bids) {
    if (remaining.lte(0)) break;
    const take = Decimal.min(remaining, level.amount);
    remaining = remaining.minus(take);
    output = output.plus(take.mul(level.price));
  }
  return { output, input: requestedBase.minus(remaining), depth: remaining.lte(0) };
}

function walkBuy(book: Book, budget: Decimal): { output: Decimal; input: Decimal; depth: boolean } {
  let remaining = budget;
  let output = new Decimal(0);
  for (const level of book.asks) {
    if (remaining.lte(0)) break;
    const cost = Decimal.min(remaining, level.amount.mul(level.price));
    remaining = remaining.minus(cost);
    output = output.plus(cost.div(level.price));
  }
  return { output, input: budget.minus(remaining), depth: remaining.lte(0) };
}

function executeLeg(input: {
  book: Book;
  rule: MarketRule;
  side: 'buy' | 'sell';
  amount: Decimal;
  feeRate: Decimal;
}): { output: Decimal; input: Decimal; dust: Decimal; reason: string | null } {
  const { book, rule, side, amount, feeRate } = input;
  if (side === 'buy') {
    const raw = walkBuy(book, amount);
    const quantity = floorToStep(raw.output, rule.amountStep);
    if (quantity.lte(0) || quantity.lt(rule.minAmount))
      return {
        output: new Decimal(0),
        input: amount,
        dust: new Decimal(0),
        reason: 'amount_constraint',
      };
    let actualInput = new Decimal(0);
    let actualOutput = new Decimal(0);
    let remaining = quantity;
    for (const level of book.asks) {
      if (remaining.lte(0)) break;
      const take = Decimal.min(remaining, level.amount);
      remaining = remaining.minus(take);
      actualOutput = actualOutput.plus(take);
      actualInput = actualInput.plus(take.mul(level.price));
    }
    if (remaining.gt(0) || actualInput.lt(rule.minNotional))
      return {
        output: new Decimal(0),
        input: amount,
        dust: new Decimal(0),
        reason: 'depth_or_notional',
      };
    const dust = raw.output.minus(actualOutput);
    return {
      output: actualOutput.mul(new Decimal(1).minus(feeRate)),
      input: actualInput,
      dust,
      reason: null,
    };
  }
  const quantity = floorToStep(amount, rule.amountStep);
  if (quantity.lte(0) || quantity.lt(rule.minAmount))
    return { output: new Decimal(0), input: amount, dust: amount, reason: 'amount_constraint' };
  const walk = walkSell(book, quantity);
  if (!walk.depth || walk.output.lt(rule.minNotional))
    return {
      output: new Decimal(0),
      input: amount,
      dust: amount.minus(quantity),
      reason: 'depth_or_notional',
    };
  return {
    output: walk.output.mul(new Decimal(1).minus(feeRate)),
    input: quantity,
    dust: amount.minus(quantity),
    reason: null,
  };
}

function main(): void {
  const database = new DatabaseSync(
    resolve(arg('--db', 'data/ticks/strict-f/cross-quote.sqlite')),
    { readOnly: true },
  );
  const feeBps = new Decimal(arg('--fee-bps', '20'));
  const feeRate = feeBps.div(10_000);
  const latencyMs = Number(arg('--latency-ms', '250'));
  const maxAgeMs = Number(arg('--max-age-ms', '5000'));
  const requestedQuote = new Decimal(arg('--notional-usd', '10'));
  const sampleMs = Number(arg('--sample-ms', '1000'));
  if (!Number.isInteger(latencyMs) || latencyMs < 0 || !Number.isInteger(maxAgeMs) || maxAgeMs < 0)
    throw new Error('invalid timing');
  const rows = database
    .prepare(
      "SELECT id,unified_symbol,base,quote,received_at,bids_json,asks_json FROM tick_books WHERE source='websocket' AND error IS NULL ORDER BY received_at,id",
    )
    .all() as Array<Record<string, unknown>>;
  const bySymbol = new Map<string, Book[]>();
  for (const row of rows) {
    const symbol = String(row.unified_symbol);
    const book: Book = {
      id: Number(row.id),
      at: Number(row.received_at),
      symbol,
      base: String(row.base),
      quote: String(row.quote),
      bids: parseLevels(String(row.bids_json)),
      asks: parseLevels(String(row.asks_json)),
    };
    if (book.bids.length === 0 || book.asks.length === 0) continue;
    const list = bySymbol.get(symbol) ?? [];
    list.push(book);
    bySymbol.set(symbol, list);
  }
  const rules = new Map<string, MarketRule>();
  const metadataPath = arg('--metadata', '');
  if (metadataPath === '' || !existsSync(metadataPath)) throw new Error('--metadata is required');
  const metadata = JSON.parse(readFileSync(metadataPath, 'utf8').replace(/^\uFEFF/, '')) as {
    markets?: Array<Record<string, unknown>>;
  };
  for (const market of metadata.markets ?? []) {
    if (market.venueId !== 'gateio') continue;
    const symbol = String(market.unifiedSymbol);
    const amountStep = new Decimal(String(market.amountStep));
    const minAmount = new Decimal(String(market.minAmount));
    const minNotional = new Decimal(String(market.minNotional));
    if (amountStep.gt(0) && minAmount.gte(0) && minNotional.gte(0))
      rules.set(symbol, { amountStep, minAmount, minNotional });
  }
  const executions: Execution[] = [];
  const rejectionCounts: Record<string, number> = {};
  const grossByDirection: Record<
    string,
    { samples: number; positive: number; maxBps: string; minBps: string }
  > = {};
  for (const triangle of TRIANGLES) {
    const streams = triangle.symbols.map((symbol) => bySymbol.get(symbol) ?? []);
    if (streams.some((stream) => stream.length === 0)) continue;
    if (triangle.symbols.some((symbol) => !rules.has(symbol))) continue;
    const start = Math.max(...streams.map((stream) => stream[0]!.at));
    const end = Math.min(...streams.map((stream) => stream[stream.length - 1]!.at));
    for (const reverse of [false, true]) {
      const symbols = reverse
        ? ([...triangle.symbols].reverse() as [string, string, string])
        : triangle.symbols;
      const currencies = reverse
        ? ([...triangle.currencies].reverse() as [string, string, string, string])
        : triangle.currencies;
      const sides = symbols.map((symbol, index) => {
        const [base, quote] = symbol.split('/');
        return base === currencies[index] && quote === currencies[index + 1] ? 'sell' : 'buy';
      }) as ['buy' | 'sell', 'buy' | 'sell', 'buy' | 'sell'];
      const direction = `${triangle.name}:${reverse ? 'reverse' : 'forward'}`;
      const gross = { samples: 0, positive: 0, maxBps: '-Infinity', minBps: 'Infinity' };
      grossByDirection[direction] = gross;
      for (let at = start; at <= end - 3 * latencyMs; at += sampleMs) {
        const signalBooks = symbols.map((symbol) => latest(bySymbol.get(symbol)!, at, maxAgeMs));
        if (signalBooks.some((book) => book === null)) continue;
        const signal = evaluateTriangle({
          symbols,
          sides,
          books: signalBooks as Book[],
          rules,
          amount: requestedQuote,
          feeRate,
        });
        if (signal.reason) {
          rejectionCounts[`${direction}:signal_${signal.reason}`] =
            (rejectionCounts[`${direction}:signal_${signal.reason}`] ?? 0) + 1;
          continue;
        }
        const signalBps = signal.amount.div(requestedQuote).minus(1).mul(10_000);
        gross.samples += 1;
        if (signalBps.gt(0)) gross.positive += 1;
        if (signalBps.gt(new Decimal(gross.maxBps))) gross.maxBps = signalBps.toFixed();
        if (signalBps.lt(new Decimal(gross.minBps))) gross.minBps = signalBps.toFixed();
        if (signal.amount.lte(requestedQuote)) continue;
        const actualBooks = symbols.map((symbol, index) =>
          latest(bySymbol.get(symbol)!, at + (index + 1) * latencyMs, maxAgeMs),
        );
        if (actualBooks.some((book) => book === null)) {
          rejectionCounts[`${direction}:execution_book_missing`] =
            (rejectionCounts[`${direction}:execution_book_missing`] ?? 0) + 1;
          continue;
        }
        const actual = evaluateTriangle({
          symbols,
          sides,
          books: actualBooks as Book[],
          rules,
          amount: requestedQuote,
          feeRate,
        });
        if (actual.reason) {
          rejectionCounts[`${direction}:${actual.reason}`] =
            (rejectionCounts[`${direction}:${actual.reason}`] ?? 0) + 1;
          continue;
        }
        executions.push({
          signalAt: at,
          direction,
          startQuote: requestedQuote,
          finalQuote: actual.amount,
          netBps: actual.amount.div(requestedQuote).minus(1).mul(10_000),
          legs: actual.legs,
        });
      }
    }
  }
  const outputPath = resolve(arg('--out', 'data/backtests/strict-f/triangle-discovery.json'));
  mkdirSync(dirname(outputPath), { recursive: true });
  writeFileSync(
    outputPath,
    JSON.stringify(
      {
        researchOnly: true,
        simulationOnly: true,
        executionModel: 'sequential three-leg public-book walk with per-leg 250ms delay',
        warning:
          'Not atomic; failed-leg residual risk requires separate terminal-inventory replay. This output cannot pass strict readiness.',
        feeBps: feeBps.toFixed(),
        latencyMs,
        maxAgeMs,
        requestedQuote: requestedQuote.toFixed(),
        rows: rows.length,
        grossByDirection,
        rejectionCounts,
        count: executions.length,
        positiveCount: executions.filter((item) => item.finalQuote.gt(item.startQuote)).length,
        totalNetQuote: executions
          .reduce((sum, item) => sum.plus(item.finalQuote.minus(item.startQuote)), new Decimal(0))
          .toFixed(),
        executions,
      },
      null,
      2,
    ),
  );
  console.log(
    JSON.stringify({
      outputPath,
      rows: rows.length,
      count: executions.length,
      positiveCount: executions.filter((item) => item.finalQuote.gt(item.startQuote)).length,
      totalNetQuote: executions
        .reduce((sum, item) => sum.plus(item.finalQuote.minus(item.startQuote)), new Decimal(0))
        .toFixed(),
      rejectionCounts,
    }),
  );
  database.close();
}

main();
