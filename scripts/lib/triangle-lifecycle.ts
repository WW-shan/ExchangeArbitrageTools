import { Decimal, floorToStep } from '@arb/core';

const ZERO = new Decimal(0);
const ONE = new Decimal(1);
const TEN_THOUSAND = new Decimal(10_000);

export interface BookLevel {
  price: Decimal;
  amount: Decimal;
}

export interface TriangleBook {
  id: number;
  at: number;
  symbol: string;
  bids: BookLevel[];
  asks: BookLevel[];
}

export interface MarketRule {
  amountStep: Decimal;
  minAmount: Decimal;
  minNotional: Decimal;
}

export type Side = 'buy' | 'sell';

export interface TriangleDefinition {
  name: string;
  symbols: readonly [string, string, string];
  currencies: readonly [string, string, string, string];
}

export interface TriangleDirection {
  triangleName: string;
  direction: 'forward' | 'reverse';
  label: string;
  symbols: [string, string, string];
  currencies: [string, string, string, string];
  sides: [Side, Side, Side];
}

export const TRIANGLES: readonly TriangleDefinition[] = [
  {
    name: 'ETH_BTC',
    symbols: ['ETH/USDT', 'ETH/BTC', 'BTC/USDT'],
    currencies: ['USDT', 'ETH', 'BTC', 'USDT'],
  },
  {
    name: 'GT_BTC',
    symbols: ['BTC/USDT', 'GT/BTC', 'GT/USDT'],
    currencies: ['USDT', 'BTC', 'GT', 'USDT'],
  },
  {
    name: 'KLV_ETH',
    symbols: ['ETH/USDT', 'KLV/ETH', 'KLV/USDT'],
    currencies: ['USDT', 'ETH', 'KLV', 'USDT'],
  },
  {
    name: 'RBC_ETH',
    symbols: ['ETH/USDT', 'RBC/ETH', 'RBC/USDT'],
    currencies: ['USDT', 'ETH', 'RBC', 'USDT'],
  },
  {
    name: 'CSPR_ETH',
    symbols: ['ETH/USDT', 'CSPR/ETH', 'CSPR/USDT'],
    currencies: ['USDT', 'ETH', 'CSPR', 'USDT'],
  },
];

export function parseBookLevels(raw: string): BookLevel[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const levels: BookLevel[] = [];
  for (const entry of parsed) {
    if (!Array.isArray(entry) || entry.length < 2) continue;
    try {
      const price = new Decimal(String(entry[0]));
      const amount = new Decimal(String(entry[1]));
      if (price.isFinite() && amount.isFinite() && price.gt(0) && amount.gt(0)) {
        levels.push({ price, amount });
      }
    } catch {
      // Invalid numeric literals are not tradable levels.
    }
  }
  return levels;
}

export function bookIssues(book: TriangleBook): string[] {
  const issues: string[] = [];
  if (book.bids.length === 0) issues.push('empty_bids');
  if (book.asks.length === 0) issues.push('empty_asks');
  for (let index = 1; index < book.bids.length; index += 1) {
    if (book.bids[index]!.price.gt(book.bids[index - 1]!.price)) {
      issues.push('bids_not_descending');
      break;
    }
  }
  for (let index = 1; index < book.asks.length; index += 1) {
    if (book.asks[index]!.price.lt(book.asks[index - 1]!.price)) {
      issues.push('asks_not_ascending');
      break;
    }
  }
  if (book.bids.length > 0 && book.asks.length > 0) {
    if (book.bids[0]!.price.gt(book.asks[0]!.price)) issues.push('crossed');
    else if (book.bids[0]!.price.eq(book.asks[0]!.price)) issues.push('locked');
  }
  return issues;
}

function sideForSymbol(symbol: string, from: string, to: string): Side {
  const [base, quote] = symbol.split('/');
  if (base === from && quote === to) return 'sell';
  if (base === to && quote === from) return 'buy';
  throw new Error(`symbol ${symbol} does not connect ${from}->${to}`);
}

export function deriveDirection(triangle: TriangleDefinition, reverse: boolean): TriangleDirection {
  const symbols = (reverse ? [...triangle.symbols].reverse() : [...triangle.symbols]) as [
    string,
    string,
    string,
  ];
  const currencies = (reverse ? [...triangle.currencies].reverse() : [...triangle.currencies]) as [
    string,
    string,
    string,
    string,
  ];
  const sides = symbols.map((symbol, index) =>
    sideForSymbol(symbol, currencies[index]!, currencies[index + 1]!),
  ) as [Side, Side, Side];
  const direction = reverse ? 'reverse' : 'forward';
  return {
    triangleName: triangle.name,
    direction,
    label: `${triangle.name}:${direction}`,
    symbols,
    currencies,
    sides,
  };
}

export function allTriangleDirections(): TriangleDirection[] {
  return TRIANGLES.flatMap((triangle) => [
    deriveDirection(triangle, false),
    deriveDirection(triangle, true),
  ]);
}

function validateFeeRate(feeRatePerLeg: Decimal): void {
  if (!feeRatePerLeg.isFinite() || feeRatePerLeg.lt(0) || feeRatePerLeg.gte(1)) {
    throw new Error('fee rate per leg must be finite and in [0, 1)');
  }
}

export function feeFloorBps(feeRatePerLeg: Decimal): Decimal {
  validateFeeRate(feeRatePerLeg);
  return ONE.minus(ONE.minus(feeRatePerLeg).pow(3)).mul(TEN_THOUSAND);
}

export function latestBookAtOrBefore(
  books: readonly TriangleBook[],
  at: number,
  maxAgeMs: number,
): TriangleBook | null {
  let low = 0;
  let high = books.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (books[middle]!.at <= at) low = middle + 1;
    else high = middle;
  }
  const book = low === 0 ? undefined : books[low - 1];
  return book !== undefined && at - book.at <= maxAgeMs ? book : null;
}

function firstBookAtOrAfter(
  books: readonly TriangleBook[],
  at: number,
  maxAgeMs: number,
): TriangleBook | null {
  let low = 0;
  let high = books.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (books[middle]!.at < at) low = middle + 1;
    else high = middle;
  }
  const book = books[low];
  return book !== undefined && book.at - at <= maxAgeMs ? book : null;
}

export interface WalkBuyResult {
  spentQuote: Decimal;
  receivedBase: Decimal;
  filled: boolean;
  levelsConsumed: number;
}

export function walkBuy(book: TriangleBook, quoteBudget: Decimal): WalkBuyResult {
  let remaining = quoteBudget;
  let receivedBase = ZERO;
  let levelsConsumed = 0;
  for (const level of book.asks) {
    if (remaining.lte(0)) break;
    const cost = Decimal.min(remaining, level.amount.mul(level.price));
    if (cost.lte(0)) continue;
    remaining = remaining.minus(cost);
    receivedBase = receivedBase.plus(cost.div(level.price));
    levelsConsumed += 1;
  }
  return {
    spentQuote: quoteBudget.minus(remaining),
    receivedBase,
    filled: remaining.lte(0),
    levelsConsumed,
  };
}

export interface WalkSellResult {
  soldBase: Decimal;
  receivedQuote: Decimal;
  filled: boolean;
  levelsConsumed: number;
}

export function walkSell(book: TriangleBook, baseAmount: Decimal): WalkSellResult {
  let remaining = baseAmount;
  let receivedQuote = ZERO;
  let levelsConsumed = 0;
  for (const level of book.bids) {
    if (remaining.lte(0)) break;
    const take = Decimal.min(remaining, level.amount);
    if (take.lte(0)) continue;
    remaining = remaining.minus(take);
    receivedQuote = receivedQuote.plus(take.mul(level.price));
    levelsConsumed += 1;
  }
  return {
    soldBase: baseAmount.minus(remaining),
    receivedQuote,
    filled: remaining.lte(0),
    levelsConsumed,
  };
}

export interface LegExecution {
  symbol: string;
  side: Side;
  inputAsset: string;
  outputAsset: string;
  requestedInput: Decimal;
  executedInput: Decimal;
  grossOutput: Decimal;
  feeOutput: Decimal;
  netOutput: Decimal;
  residualInput: Decimal;
  status: 'filled' | 'partial' | 'rejected';
  reason: string | null;
  levelsConsumed: number;
}

function rejectedLeg(input: {
  symbol: string;
  side: Side;
  inputAsset: string;
  outputAsset: string;
  requestedInput: Decimal;
  residualInput: Decimal;
  reason: string;
}): LegExecution {
  return {
    symbol: input.symbol,
    side: input.side,
    inputAsset: input.inputAsset,
    outputAsset: input.outputAsset,
    requestedInput: input.requestedInput,
    executedInput: ZERO,
    grossOutput: ZERO,
    feeOutput: ZERO,
    netOutput: ZERO,
    residualInput: input.residualInput,
    status: 'rejected',
    reason: input.reason,
    levelsConsumed: 0,
  };
}

export function executeBuyLeg(input: {
  book: TriangleBook;
  rule: MarketRule;
  budget: Decimal;
  feeRate: Decimal;
  inputAsset: string;
  outputAsset: string;
}): LegExecution {
  validateFeeRate(input.feeRate);
  const base = {
    symbol: input.book.symbol,
    side: 'buy' as const,
    inputAsset: input.inputAsset,
    outputAsset: input.outputAsset,
    requestedInput: input.budget,
  };
  if (!input.budget.isFinite() || input.budget.lte(0)) {
    return rejectedLeg({ ...base, residualInput: input.budget, reason: 'no_budget' });
  }
  const raw = walkBuy(input.book, input.budget);
  const quantity = floorToStep(raw.receivedBase, input.rule.amountStep);
  if (quantity.lte(0) || quantity.lt(input.rule.minAmount)) {
    return rejectedLeg({ ...base, residualInput: input.budget, reason: 'amount_constraint' });
  }
  let remaining = quantity;
  let spent = ZERO;
  let levelsConsumed = 0;
  for (const level of input.book.asks) {
    if (remaining.lte(0)) break;
    const take = Decimal.min(remaining, level.amount);
    if (take.lte(0)) continue;
    remaining = remaining.minus(take);
    spent = spent.plus(take.mul(level.price));
    levelsConsumed += 1;
  }
  if (remaining.gt(0)) {
    return rejectedLeg({ ...base, residualInput: input.budget, reason: 'depth' });
  }
  if (spent.lt(input.rule.minNotional)) {
    return rejectedLeg({ ...base, residualInput: input.budget, reason: 'min_notional' });
  }
  const feeOutput = quantity.mul(input.feeRate);
  return {
    ...base,
    executedInput: spent,
    grossOutput: quantity,
    feeOutput,
    netOutput: quantity.minus(feeOutput),
    residualInput: input.budget.minus(spent),
    status: raw.filled ? 'filled' : 'partial',
    reason: raw.filled ? null : 'depth',
    levelsConsumed,
  };
}

export function executeSellLeg(input: {
  book: TriangleBook;
  rule: MarketRule;
  amount: Decimal;
  feeRate: Decimal;
  inputAsset: string;
  outputAsset: string;
}): LegExecution {
  validateFeeRate(input.feeRate);
  const base = {
    symbol: input.book.symbol,
    side: 'sell' as const,
    inputAsset: input.inputAsset,
    outputAsset: input.outputAsset,
    requestedInput: input.amount,
  };
  if (!input.amount.isFinite() || input.amount.lte(0)) {
    return rejectedLeg({ ...base, residualInput: input.amount, reason: 'no_inventory' });
  }
  const quantity = floorToStep(input.amount, input.rule.amountStep);
  if (quantity.lte(0) || quantity.lt(input.rule.minAmount)) {
    return rejectedLeg({ ...base, residualInput: input.amount, reason: 'amount_constraint' });
  }
  const walk = walkSell(input.book, quantity);
  if (walk.receivedQuote.lt(input.rule.minNotional)) {
    return rejectedLeg({ ...base, residualInput: input.amount, reason: 'min_notional' });
  }
  const feeOutput = walk.receivedQuote.mul(input.feeRate);
  return {
    ...base,
    executedInput: walk.soldBase,
    grossOutput: walk.receivedQuote,
    feeOutput,
    netOutput: walk.receivedQuote.minus(feeOutput),
    residualInput: input.amount.minus(walk.soldBase),
    status: walk.filled ? 'filled' : 'partial',
    reason: walk.filled ? null : 'depth',
    levelsConsumed: walk.levelsConsumed,
  };
}

function balancesRecord(balances: ReadonlyMap<string, Decimal>): Record<string, string> {
  const record: Record<string, string> = {};
  const entries = [...balances.entries()].sort(([left], [right]) => left.localeCompare(right));
  for (const [asset, amount] of entries) record[asset] = amount.toFixed();
  return record;
}

export interface CycleExecution {
  direction: TriangleDirection;
  status: 'completed' | 'blocked';
  legs: LegExecution[];
  initialBalances: Record<string, string>;
  finalBalances: Record<string, string>;
  usdtDelta: Decimal;
  residualAssets: Record<string, string>;
  failureReason: string | null;
}

export function executeTriangleCycle(input: {
  direction: TriangleDirection;
  books: readonly [TriangleBook, TriangleBook, TriangleBook];
  rules: ReadonlyMap<string, MarketRule>;
  balances: ReadonlyMap<string, Decimal>;
  desiredQuote: Decimal;
  feeRatePerLeg: Decimal;
}): CycleExecution {
  const work = new Map<string, Decimal>();
  for (const [asset, amount] of input.balances) work.set(asset, amount);
  const initialBalances = balancesRecord(work);
  const initialUsdt = work.get('USDT') ?? ZERO;
  const legs: LegExecution[] = [];
  let failureReason: string | null = null;
  for (let index = 0; index < 3; index += 1) {
    const symbol = input.direction.symbols[index]!;
    const side = input.direction.sides[index]!;
    const source = input.direction.currencies[index]!;
    const target = input.direction.currencies[index + 1]!;
    const rule = input.rules.get(symbol);
    if (rule === undefined) throw new Error(`missing market rule: ${symbol}`);
    const available = work.get(source) ?? ZERO;
    const requestedInput = index === 0 ? Decimal.min(input.desiredQuote, available) : available;
    if (requestedInput.lte(0)) {
      failureReason = `${index}:no_inventory`;
      break;
    }
    const leg =
      side === 'buy'
        ? executeBuyLeg({
            book: input.books[index]!,
            rule,
            budget: requestedInput,
            feeRate: input.feeRatePerLeg,
            inputAsset: source,
            outputAsset: target,
          })
        : executeSellLeg({
            book: input.books[index]!,
            rule,
            amount: requestedInput,
            feeRate: input.feeRatePerLeg,
            inputAsset: source,
            outputAsset: target,
          });
    legs.push(leg);
    if (leg.status === 'rejected') {
      failureReason = `${index}:${leg.reason ?? 'rejected'}`;
      break;
    }
    work.set(source, available.minus(leg.executedInput));
    work.set(target, (work.get(target) ?? ZERO).plus(leg.netOutput));
  }
  const finalUsdt = work.get('USDT') ?? ZERO;
  const residualAssets: Record<string, string> = {};
  for (const [asset, amount] of work) {
    if (asset !== 'USDT' && amount.gt(0)) residualAssets[asset] = amount.toFixed();
  }
  return {
    direction: input.direction,
    status: failureReason === null ? 'completed' : 'blocked',
    legs,
    initialBalances,
    finalBalances: balancesRecord(work),
    usdtDelta: finalUsdt.minus(initialUsdt),
    residualAssets,
    failureReason,
  };
}

export interface LiquidationEvent {
  asset: string;
  symbol: string;
  amount: Decimal;
  executedQuantity: Decimal;
  grossProceeds: Decimal;
  fee: Decimal;
  netProceeds: Decimal;
  residual: Decimal;
  status: 'filled' | 'partial' | 'rejected' | 'unknown';
  reason: string | null;
}

export interface LiquidationResult {
  complete: boolean;
  finalBalances: Record<string, string>;
  usdtBalance: Decimal;
  proceedsUsdt: Decimal;
  events: LiquidationEvent[];
  unknownAssets: string[];
}

export function liquidateInventory(input: {
  balances: ReadonlyMap<string, Decimal>;
  booksBySymbol: ReadonlyMap<string, readonly TriangleBook[]>;
  rules: ReadonlyMap<string, MarketRule>;
  feeRate: Decimal;
  at: number;
  maxAgeMs: number;
}): LiquidationResult {
  const work = new Map<string, Decimal>();
  for (const [asset, amount] of input.balances) work.set(asset, amount);
  const initialUsdt = work.get('USDT') ?? ZERO;
  const events: LiquidationEvent[] = [];
  const unknownAssets: string[] = [];
  const assets = [...work.keys()]
    .filter((asset) => asset !== 'USDT' && (work.get(asset) ?? ZERO).gt(0))
    .sort((left, right) => left.localeCompare(right));
  for (const asset of assets) {
    const amount = work.get(asset) ?? ZERO;
    const symbol = `${asset}/USDT`;
    const rule = input.rules.get(symbol);
    const book = latestBookAtOrBefore(
      input.booksBySymbol.get(symbol) ?? [],
      input.at,
      input.maxAgeMs,
    );
    if (rule === undefined || book === null) {
      unknownAssets.push(asset);
      events.push({
        asset,
        symbol,
        amount,
        executedQuantity: ZERO,
        grossProceeds: ZERO,
        fee: ZERO,
        netProceeds: ZERO,
        residual: amount,
        status: 'unknown',
        reason: rule === undefined ? 'missing_rule' : 'missing_book',
      });
      continue;
    }
    const execution = executeSellLeg({
      book,
      rule,
      amount,
      feeRate: input.feeRate,
      inputAsset: asset,
      outputAsset: 'USDT',
    });
    if (execution.status === 'rejected') {
      events.push({
        asset,
        symbol,
        amount,
        executedQuantity: ZERO,
        grossProceeds: ZERO,
        fee: ZERO,
        netProceeds: ZERO,
        residual: amount,
        status: 'rejected',
        reason: execution.reason,
      });
      continue;
    }
    work.set(asset, execution.residualInput);
    work.set('USDT', (work.get('USDT') ?? ZERO).plus(execution.netOutput));
    events.push({
      asset,
      symbol,
      amount,
      executedQuantity: execution.executedInput,
      grossProceeds: execution.grossOutput,
      fee: execution.feeOutput,
      netProceeds: execution.netOutput,
      residual: execution.residualInput,
      status: execution.status,
      reason: execution.reason,
    });
  }
  const finalUsdt = work.get('USDT') ?? ZERO;
  let complete = unknownAssets.length === 0;
  for (const [asset, amount] of work) {
    if (asset !== 'USDT' && amount.gt(0)) complete = false;
  }
  return {
    complete,
    finalBalances: balancesRecord(work),
    usdtBalance: finalUsdt,
    proceedsUsdt: finalUsdt.minus(initialUsdt),
    events,
    unknownAssets,
  };
}

export interface InventoryMark {
  navUsd: Decimal;
  complete: boolean;
  unknownAssets: string[];
  residualAssets: Record<string, string>;
}

export function markInventoryToUsdt(input: {
  balances: ReadonlyMap<string, Decimal>;
  booksBySymbol: ReadonlyMap<string, readonly TriangleBook[]>;
  rules: ReadonlyMap<string, MarketRule>;
  feeRate: Decimal;
  at: number;
  maxAgeMs: number;
}): InventoryMark {
  const liquidation = liquidateInventory(input);
  const residualAssets: Record<string, string> = {};
  for (const [asset, amount] of Object.entries(liquidation.finalBalances)) {
    if (asset !== 'USDT' && new Decimal(amount).gt(0)) residualAssets[asset] = amount;
  }
  return {
    navUsd: liquidation.usdtBalance,
    complete: liquidation.complete,
    unknownAssets: liquidation.unknownAssets,
    residualAssets,
  };
}

export interface DrawdownResult {
  maxDrawdownUsd: Decimal;
  maxDrawdownBps: Decimal;
  peakIndex: number;
  troughIndex: number;
}

export function computeMaxDrawdown(values: readonly Decimal[]): DrawdownResult {
  if (values.length === 0) {
    return { maxDrawdownUsd: ZERO, maxDrawdownBps: ZERO, peakIndex: -1, troughIndex: -1 };
  }
  let peak = values[0]!;
  let peakIndex = 0;
  let maxDrawdownUsd = ZERO;
  let maxDrawdownBps = ZERO;
  let drawdownPeakIndex = 0;
  let troughIndex = 0;
  for (let index = 1; index < values.length; index += 1) {
    const value = values[index]!;
    if (value.gt(peak)) {
      peak = value;
      peakIndex = index;
      continue;
    }
    const drawdown = peak.minus(value);
    if (drawdown.gt(maxDrawdownUsd)) {
      maxDrawdownUsd = drawdown;
      maxDrawdownBps = peak.gt(0) ? drawdown.div(peak).mul(TEN_THOUSAND) : ZERO;
      drawdownPeakIndex = peakIndex;
      troughIndex = index;
    }
  }
  return {
    maxDrawdownUsd,
    maxDrawdownBps,
    peakIndex: drawdownPeakIndex,
    troughIndex,
  };
}

export function triangleGrossBps(
  direction: TriangleDirection,
  books: readonly [TriangleBook, TriangleBook, TriangleBook],
): Decimal {
  let rate = ONE;
  for (let index = 0; index < 3; index += 1) {
    const book = books[index]!;
    if (book.bids.length === 0 || book.asks.length === 0) {
      throw new Error(`empty book at ${book.symbol}`);
    }
    const side = direction.sides[index]!;
    rate = side === 'buy' ? rate.div(book.asks[0]!.price) : rate.mul(book.bids[0]!.price);
  }
  return rate.minus(1).mul(TEN_THOUSAND);
}

export interface TriangleScanOptions {
  direction: TriangleDirection;
  booksBySymbol: ReadonlyMap<string, readonly TriangleBook[]>;
  window: { start: number; end: number };
  sampleMs: number;
  latencyMs: number;
  maxAgeMs: number;
  feeFloorBps: Decimal;
}

export interface TriangleScanResult {
  direction: string;
  sides: [Side, Side, Side];
  path: string;
  samples: number;
  maxGrossBps: Decimal | null;
  maxGrossAt: number | null;
  bestBooks: Array<{ symbol: string; at: number; ageMs: number; bid: string; ask: string }> | null;
  signalSamples: number;
  maxNetUpperBps: Decimal | null;
}

export function scanTriangleUpperBound(options: TriangleScanOptions): TriangleScanResult {
  if (!Number.isInteger(options.sampleMs) || options.sampleMs <= 0) {
    throw new Error('sampleMs must be a positive integer');
  }
  if (!Number.isInteger(options.latencyMs) || options.latencyMs < 0) {
    throw new Error('latencyMs must be a non-negative integer');
  }
  const streams = options.direction.symbols.map(
    (symbol) => options.booksBySymbol.get(symbol) ?? [],
  );
  if (streams.some((stream) => stream.length === 0)) {
    return {
      direction: options.direction.label,
      sides: options.direction.sides,
      path: options.direction.currencies.join('->'),
      samples: 0,
      maxGrossBps: null,
      maxGrossAt: null,
      bestBooks: null,
      signalSamples: 0,
      maxNetUpperBps: null,
    };
  }
  const start = Math.max(options.window.start, ...streams.map((stream) => stream[0]!.at));
  const end = Math.min(
    options.window.end,
    ...streams.map((stream) => stream[stream.length - 1]!.at),
  );
  if (end < start) {
    return {
      direction: options.direction.label,
      sides: options.direction.sides,
      path: options.direction.currencies.join('->'),
      samples: 0,
      maxGrossBps: null,
      maxGrossAt: null,
      bestBooks: null,
      signalSamples: 0,
      maxNetUpperBps: null,
    };
  }
  const firstAt = Math.ceil(start / options.sampleMs) * options.sampleMs;
  let samples = 0;
  let maxGrossBps: Decimal | null = null;
  let maxGrossAt: number | null = null;
  let bestBooks: TriangleScanResult['bestBooks'] = null;
  let signalSamples = 0;
  for (let at = firstAt; at <= end; at += options.sampleMs) {
    const books = options.direction.symbols.map((symbol) =>
      latestBookAtOrBefore(options.booksBySymbol.get(symbol) ?? [], at, options.maxAgeMs),
    );
    if (books.some((book) => book === null)) continue;
    const typed = books as [TriangleBook, TriangleBook, TriangleBook];
    const gross = triangleGrossBps(options.direction, typed);
    samples += 1;
    if (gross.gt(options.feeFloorBps)) signalSamples += 1;
    if (maxGrossBps === null || gross.gt(maxGrossBps)) {
      maxGrossBps = gross;
      maxGrossAt = at;
      bestBooks = typed.map((book) => ({
        symbol: book.symbol,
        at: book.at,
        ageMs: at - book.at,
        bid: book.bids[0]!.price.toFixed(),
        ask: book.asks[0]!.price.toFixed(),
      }));
    }
  }
  return {
    direction: options.direction.label,
    sides: options.direction.sides,
    path: options.direction.currencies.join('->'),
    samples,
    maxGrossBps,
    maxGrossAt,
    bestBooks,
    signalSamples,
    maxNetUpperBps: maxGrossBps === null ? null : maxGrossBps.minus(options.feeFloorBps),
  };
}

export function depthReturnBps(input: {
  direction: TriangleDirection;
  books: readonly [TriangleBook, TriangleBook, TriangleBook];
  notionalUsd: Decimal;
}): Decimal | null {
  if (!input.notionalUsd.isFinite() || input.notionalUsd.lte(0)) {
    throw new Error('notionalUsd must be positive');
  }
  let amount = input.notionalUsd;
  for (let index = 0; index < 3; index += 1) {
    const book = input.books[index]!;
    if (input.direction.sides[index] === 'buy') {
      const walk = walkBuy(book, amount);
      if (!walk.filled) return null;
      amount = walk.receivedBase;
    } else {
      const walk = walkSell(book, amount);
      if (!walk.filled) return null;
      amount = walk.receivedQuote;
    }
  }
  return amount.div(input.notionalUsd).minus(1).mul(TEN_THOUSAND);
}

export interface LifecycleOptions {
  initialUsdt: Decimal;
  desiredQuote: Decimal;
  feeRatePerLeg: Decimal;
  latencyMs: number;
  sampleMs: number;
  maxAgeMs: number;
  minSignalBps: Decimal;
}

export interface LifecycleCurvePoint {
  at: number;
  navUsd: Decimal;
  complete: boolean;
}

export interface BuyHoldResult {
  entryAsset: string;
  entrySymbol: string;
  entryAt: number | null;
  quantity: Decimal;
  exitAt: number | null;
  finalUsdt: Decimal | null;
  pnlUsd: Decimal | null;
  returnBps: Decimal | null;
  complete: boolean;
  reason: string | null;
}

export interface LifecycleSummary {
  direction: string;
  startAt: number;
  endAt: number;
  initialUsdt: Decimal;
  finalUsdt: Decimal;
  realizedPnlUsd: Decimal;
  realizedReturnBps: Decimal;
  cycles: CycleExecution[];
  completedCycles: number;
  blockedCycles: number;
  partialCycles: number;
  signalSamples: number;
  curve: LifecycleCurvePoint[];
  maxDrawdownUsd: Decimal;
  maxDrawdownBps: Decimal;
  terminal: LiquidationResult;
  buyHold: BuyHoldResult;
}

function computeBuyHold(input: {
  direction: TriangleDirection;
  booksBySymbol: ReadonlyMap<string, readonly TriangleBook[]>;
  rules: ReadonlyMap<string, MarketRule>;
  window: { start: number; end: number };
  initialUsdt: Decimal;
  feeRate: Decimal;
  maxAgeMs: number;
}): BuyHoldResult {
  const entrySymbol = input.direction.symbols[0];
  const entryAsset = input.direction.currencies[1];
  const entryStream = input.booksBySymbol.get(entrySymbol) ?? [];
  const entryBook =
    latestBookAtOrBefore(entryStream, input.window.start, input.maxAgeMs) ??
    firstBookAtOrAfter(entryStream, input.window.start, input.maxAgeMs);
  if (entryBook === null) {
    return {
      entryAsset,
      entrySymbol,
      entryAt: null,
      quantity: ZERO,
      exitAt: null,
      finalUsdt: null,
      pnlUsd: null,
      returnBps: null,
      complete: false,
      reason: 'missing_entry_book',
    };
  }
  const rule = input.rules.get(entrySymbol);
  if (rule === undefined) {
    return {
      entryAsset,
      entrySymbol,
      entryAt: entryBook.at,
      quantity: ZERO,
      exitAt: null,
      finalUsdt: null,
      pnlUsd: null,
      returnBps: null,
      complete: false,
      reason: 'missing_entry_rule',
    };
  }
  const entry = executeBuyLeg({
    book: entryBook,
    rule,
    budget: input.initialUsdt,
    feeRate: input.feeRate,
    inputAsset: 'USDT',
    outputAsset: entryAsset,
  });
  if (entry.status === 'rejected') {
    return {
      entryAsset,
      entrySymbol,
      entryAt: entryBook.at,
      quantity: ZERO,
      exitAt: null,
      finalUsdt: null,
      pnlUsd: null,
      returnBps: null,
      complete: false,
      reason: `entry:${entry.reason ?? 'rejected'}`,
    };
  }
  const exitSymbol = `${entryAsset}/USDT`;
  const exitStream = input.booksBySymbol.get(exitSymbol) ?? [];
  const exitBook = latestBookAtOrBefore(exitStream, input.window.end, input.maxAgeMs);
  const exitRule = input.rules.get(exitSymbol);
  if (exitBook === null || exitRule === undefined) {
    return {
      entryAsset,
      entrySymbol,
      entryAt: entryBook.at,
      quantity: entry.netOutput,
      exitAt: exitBook?.at ?? null,
      finalUsdt: null,
      pnlUsd: null,
      returnBps: null,
      complete: false,
      reason: exitBook === null ? 'missing_exit_book' : 'missing_exit_rule',
    };
  }
  const exit = executeSellLeg({
    book: exitBook,
    rule: exitRule,
    amount: entry.netOutput,
    feeRate: input.feeRate,
    inputAsset: entryAsset,
    outputAsset: 'USDT',
  });
  if (exit.status === 'rejected' || exit.residualInput.gt(0)) {
    return {
      entryAsset,
      entrySymbol,
      entryAt: entryBook.at,
      quantity: entry.netOutput,
      exitAt: exitBook.at,
      finalUsdt: null,
      pnlUsd: null,
      returnBps: null,
      complete: false,
      reason: `exit:${exit.reason ?? 'incomplete'}`,
    };
  }
  const pnl = exit.netOutput.minus(input.initialUsdt);
  return {
    entryAsset,
    entrySymbol,
    entryAt: entryBook.at,
    quantity: entry.netOutput,
    exitAt: exitBook.at,
    finalUsdt: exit.netOutput,
    pnlUsd: pnl,
    returnBps: pnl.div(input.initialUsdt).mul(TEN_THOUSAND),
    complete: true,
    reason: null,
  };
}

export function runInventoryLifecycle(input: {
  direction: TriangleDirection;
  booksBySymbol: ReadonlyMap<string, readonly TriangleBook[]>;
  rules: ReadonlyMap<string, MarketRule>;
  window: { start: number; end: number };
  options: LifecycleOptions;
}): LifecycleSummary {
  if (!Number.isInteger(input.options.sampleMs) || input.options.sampleMs <= 0) {
    throw new Error('sampleMs must be a positive integer');
  }
  if (!Number.isInteger(input.options.latencyMs) || input.options.latencyMs < 0) {
    throw new Error('latencyMs must be a non-negative integer');
  }
  const balances = new Map<string, Decimal>([['USDT', input.options.initialUsdt]]);
  const cycles: CycleExecution[] = [];
  const curve: LifecycleCurvePoint[] = [
    { at: input.window.start, navUsd: input.options.initialUsdt, complete: true },
  ];
  const threshold = feeFloorBps(input.options.feeRatePerLeg).plus(input.options.minSignalBps);
  let signalSamples = 0;
  let at = Math.ceil(input.window.start / input.options.sampleMs) * input.options.sampleMs;
  while (at + 3 * input.options.latencyMs <= input.window.end) {
    const signalBooks = input.direction.symbols.map((symbol) =>
      latestBookAtOrBefore(input.booksBySymbol.get(symbol) ?? [], at, input.options.maxAgeMs),
    );
    if (signalBooks.some((book) => book === null)) {
      at += input.options.sampleMs;
      continue;
    }
    const typedSignal = signalBooks as [TriangleBook, TriangleBook, TriangleBook];
    if (!triangleGrossBps(input.direction, typedSignal).gt(threshold)) {
      at += input.options.sampleMs;
      continue;
    }
    signalSamples += 1;
    const executionBooks = input.direction.symbols.map((symbol, index) =>
      latestBookAtOrBefore(
        input.booksBySymbol.get(symbol) ?? [],
        at + (index + 1) * input.options.latencyMs,
        input.options.maxAgeMs,
      ),
    );
    if (executionBooks.some((book) => book === null)) {
      at += input.options.sampleMs;
      continue;
    }
    const cycle = executeTriangleCycle({
      direction: input.direction,
      books: executionBooks as [TriangleBook, TriangleBook, TriangleBook],
      rules: input.rules,
      balances,
      desiredQuote: input.options.desiredQuote,
      feeRatePerLeg: input.options.feeRatePerLeg,
    });
    cycles.push(cycle);
    for (const [asset, amount] of Object.entries(cycle.finalBalances)) {
      balances.set(asset, new Decimal(amount));
    }
    const cycleEnd = at + 3 * input.options.latencyMs;
    const mark = markInventoryToUsdt({
      balances,
      booksBySymbol: input.booksBySymbol,
      rules: input.rules,
      feeRate: input.options.feeRatePerLeg,
      at: cycleEnd,
      maxAgeMs: input.options.maxAgeMs,
    });
    curve.push({ at: cycleEnd, navUsd: mark.navUsd, complete: mark.complete });
    at = cycleEnd + input.options.sampleMs;
  }
  const terminal = liquidateInventory({
    balances,
    booksBySymbol: input.booksBySymbol,
    rules: input.rules,
    feeRate: input.options.feeRatePerLeg,
    at: input.window.end,
    maxAgeMs: Math.max(input.options.maxAgeMs, 60_000),
  });
  const finalUsdt = terminal.usdtBalance;
  curve.push({ at: input.window.end, navUsd: finalUsdt, complete: terminal.complete });
  const drawdown = computeMaxDrawdown(curve.map((point) => point.navUsd));
  const buyHold = computeBuyHold({
    direction: input.direction,
    booksBySymbol: input.booksBySymbol,
    rules: input.rules,
    window: input.window,
    initialUsdt: input.options.initialUsdt,
    feeRate: input.options.feeRatePerLeg,
    maxAgeMs: Math.max(input.options.maxAgeMs, 60_000),
  });
  const realizedPnlUsd = finalUsdt.minus(input.options.initialUsdt);
  return {
    direction: input.direction.label,
    startAt: input.window.start,
    endAt: input.window.end,
    initialUsdt: input.options.initialUsdt,
    finalUsdt,
    realizedPnlUsd,
    realizedReturnBps: input.options.initialUsdt.gt(0)
      ? realizedPnlUsd.div(input.options.initialUsdt).mul(TEN_THOUSAND)
      : ZERO,
    cycles,
    completedCycles: cycles.filter((cycle) => cycle.status === 'completed').length,
    blockedCycles: cycles.filter((cycle) => cycle.status === 'blocked').length,
    partialCycles: cycles.filter((cycle) => cycle.legs.some((leg) => leg.status === 'partial'))
      .length,
    signalSamples,
    curve,
    maxDrawdownUsd: drawdown.maxDrawdownUsd,
    maxDrawdownBps: drawdown.maxDrawdownBps,
    terminal,
    buyHold,
  };
}

export interface LifecycleParameterSet {
  desiredQuote: Decimal;
  minSignalBps: Decimal;
}

export interface TrainTestLifecycleResult {
  selected: { desiredQuote: string; minSignalBps: string } | null;
  trainRuns: LifecycleSummary[];
  test: LifecycleSummary | null;
  testFrozen: boolean;
  reason: string | null;
}

export function runTrainTestLifecycle(input: {
  direction: TriangleDirection;
  booksBySymbol: ReadonlyMap<string, readonly TriangleBook[]>;
  rules: ReadonlyMap<string, MarketRule>;
  trainWindow: { start: number; end: number };
  testWindow: { start: number; end: number };
  initialUsdt: Decimal;
  feeRatePerLeg: Decimal;
  latencyMs: number;
  sampleMs: number;
  maxAgeMs: number;
  parameterGrid: readonly LifecycleParameterSet[];
}): TrainTestLifecycleResult {
  if (input.parameterGrid.length === 0) {
    return { selected: null, trainRuns: [], test: null, testFrozen: true, reason: 'empty_grid' };
  }
  const trainRuns: LifecycleSummary[] = [];
  let best: { summary: LifecycleSummary; parameter: LifecycleParameterSet } | null = null;
  for (const parameter of input.parameterGrid) {
    const summary = runInventoryLifecycle({
      direction: input.direction,
      booksBySymbol: input.booksBySymbol,
      rules: input.rules,
      window: input.trainWindow,
      options: {
        initialUsdt: input.initialUsdt,
        desiredQuote: parameter.desiredQuote,
        feeRatePerLeg: input.feeRatePerLeg,
        latencyMs: input.latencyMs,
        sampleMs: input.sampleMs,
        maxAgeMs: input.maxAgeMs,
        minSignalBps: parameter.minSignalBps,
      },
    });
    trainRuns.push(summary);
    if (
      best === null ||
      summary.realizedPnlUsd.gt(best.summary.realizedPnlUsd) ||
      (summary.realizedPnlUsd.eq(best.summary.realizedPnlUsd) &&
        parameter.desiredQuote.lt(best.parameter.desiredQuote))
    ) {
      best = { summary, parameter };
    }
  }
  if (best === null || !best.summary.realizedPnlUsd.gt(0) || !best.summary.terminal.complete) {
    return {
      selected: null,
      trainRuns,
      test: null,
      testFrozen: true,
      reason: 'no_positive_complete_train_candidate',
    };
  }
  const test = runInventoryLifecycle({
    direction: input.direction,
    booksBySymbol: input.booksBySymbol,
    rules: input.rules,
    window: input.testWindow,
    options: {
      initialUsdt: input.initialUsdt,
      desiredQuote: best.parameter.desiredQuote,
      feeRatePerLeg: input.feeRatePerLeg,
      latencyMs: input.latencyMs,
      sampleMs: input.sampleMs,
      maxAgeMs: input.maxAgeMs,
      minSignalBps: best.parameter.minSignalBps,
    },
  });
  return {
    selected: {
      desiredQuote: best.parameter.desiredQuote.toFixed(),
      minSignalBps: best.parameter.minSignalBps.toFixed(),
    },
    trainRuns,
    test,
    testFrozen: true,
    reason: null,
  };
}
