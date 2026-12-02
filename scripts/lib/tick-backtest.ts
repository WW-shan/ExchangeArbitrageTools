import { Decimal, TEN_THOUSAND } from '@arb/core';

export interface BookLevel {
  price: Decimal;
  amount: Decimal;
}

export interface TickBook {
  id: number;
  venueId: string;
  unifiedSymbol: string;
  exchangeSymbol?: string;
  fetchedAt: number;
  bids: BookLevel[];
  asks: BookLevel[];
}

export interface StrictJoin {
  left: TickBook;
  right: TickBook;
  gapMs: number;
}

export type ExecutionBookSelectionFailure =
  'no_execution_book' | 'stale_execution_book' | 'execution_gap_exceeded';

export interface ExecutionBookSelection {
  buyBook: TickBook;
  sellBook: TickBook;
  buyBookAgeMs: number;
  sellBookAgeMs: number;
  gapMs: number;
}

export interface WalkBuyResult {
  baseAmount: Decimal;
  quoteSpent: Decimal;
  levelsConsumed: number;
  filled: boolean;
}

export interface WalkSellResult {
  baseAmount: Decimal;
  quoteReceived: Decimal;
  levelsConsumed: number;
  filled: boolean;
}

export interface WalkTrade {
  baseAmount: Decimal;
  quoteSpent: Decimal;
  quoteReceived: Decimal;
  grossBps: Decimal;
  feesBps: Decimal;
  netBps: Decimal;
  pnlUsd: Decimal;
  buyLevelsConsumed: number;
  sellLevelsConsumed: number;
}

export type WalkTradeFailure = 'insufficient_buy_depth' | 'insufficient_sell_depth';

export interface TickBacktestTrade {
  closedAt: number;
  unifiedSymbol: string;
  buyVenueId: string;
  sellVenueId: string;
  direction: string;
  notional: Decimal;
  grossBps: Decimal;
  feesBps: Decimal;
  netBps: Decimal;
  pnlUsd: Decimal;
  buyBookAgeMs: number;
  sellBookAgeMs: number;
  gapMs: number;
}

export interface AggregateSummary {
  count: number;
  totalPnl: Decimal;
  meanPnl: Decimal;
  medianPnl: Decimal;
  winRate: number;
  meanNetBps: Decimal;
}

export interface TickBacktestResult extends AggregateSummary {
  samplesEvaluated: number;
  samplesRejected: number;
  samplesAccepted: number;
  p05: Decimal;
  p50: Decimal;
  p95: Decimal;
  maxDrawdown: Decimal;
  maxGapObserved: number;
  rejectionReasons: Record<string, number>;
  byPair: Record<string, AggregateSummary>;
  byDirection: Record<string, AggregateSummary>;
  byNotional: Record<string, AggregateSummary>;
  trades: TickBacktestTrade[];
}

export interface TickBacktestOptions {
  maxGapMs: number;
  executionLatencyMs: number;
  notionalSizes: readonly Decimal[];
  minNetBps: Decimal;
  fees: Readonly<Record<string, Decimal>>;
  pairs?: readonly string[] | 'all';
}

export interface EquityCurvePoint {
  trade: TickBacktestTrade;
  equityUsd: Decimal;
  drawdownUsd: Decimal;
}

function assertPositiveDecimal(value: Decimal, label: string): void {
  if (!value.isFinite() || value.lte(0)) throw new Error(`${label} must be positive`);
}

export function parseBookLevels(raw: string, side: 'bids' | 'asks'): BookLevel[] {
  const parsed = JSON.parse(raw) as unknown;
  if (!Array.isArray(parsed)) throw new Error(`${side}_json must be an array`);
  const levels = parsed.map((entry) => {
    if (!Array.isArray(entry) || entry.length < 2) {
      throw new Error(`${side}_json contains an invalid level`);
    }
    const price = new Decimal(String(entry[0]));
    const amount = new Decimal(String(entry[1]));
    if (!price.isFinite() || price.lte(0) || !amount.isFinite() || amount.lte(0)) {
      throw new Error(`${side}_json contains a non-positive level`);
    }
    return { price, amount };
  });
  levels.sort((left, right) =>
    side === 'bids' ? right.price.comparedTo(left.price) : left.price.comparedTo(right.price),
  );
  return levels;
}

export function walkBuyAsks(asks: readonly BookLevel[], requestedQuote: Decimal): WalkBuyResult {
  assertPositiveDecimal(requestedQuote, 'requestedQuote');
  let remainingQuote = requestedQuote;
  let baseAmount = new Decimal(0);
  let quoteSpent = new Decimal(0);
  let levelsConsumed = 0;
  for (const level of asks) {
    if (remainingQuote.lte(0)) break;
    const levelQuote = level.price.mul(level.amount);
    const spend = remainingQuote.lt(levelQuote) ? remainingQuote : levelQuote;
    baseAmount = baseAmount.plus(spend.div(level.price));
    quoteSpent = quoteSpent.plus(spend);
    remainingQuote = remainingQuote.minus(spend);
    levelsConsumed += 1;
  }
  return {
    baseAmount,
    quoteSpent,
    levelsConsumed,
    filled: remainingQuote.lte(0),
  };
}

export function walkSellBids(bids: readonly BookLevel[], requestedBase: Decimal): WalkSellResult {
  assertPositiveDecimal(requestedBase, 'requestedBase');
  let remainingBase = requestedBase;
  let baseAmount = new Decimal(0);
  let quoteReceived = new Decimal(0);
  let levelsConsumed = 0;
  for (const level of bids) {
    if (remainingBase.lte(0)) break;
    const take = remainingBase.lt(level.amount) ? remainingBase : level.amount;
    baseAmount = baseAmount.plus(take);
    quoteReceived = quoteReceived.plus(take.mul(level.price));
    remainingBase = remainingBase.minus(take);
    levelsConsumed += 1;
  }
  return {
    baseAmount,
    quoteReceived,
    levelsConsumed,
    filled: remainingBase.lte(0),
  };
}

export function simulateWalkTrade(input: {
  buyBook: TickBook;
  sellBook: TickBook;
  notional: Decimal;
  buyFeeBps: Decimal;
  sellFeeBps: Decimal;
}): { ok: true; trade: WalkTrade } | { ok: false; reason: WalkTradeFailure } {
  const buy = walkBuyAsks(input.buyBook.asks, input.notional);
  if (!buy.filled) return { ok: false, reason: 'insufficient_buy_depth' };
  const sell = walkSellBids(input.sellBook.bids, buy.baseAmount);
  if (!sell.filled) return { ok: false, reason: 'insufficient_sell_depth' };
  const grossProfit = sell.quoteReceived.minus(buy.quoteSpent);
  const buyFee = buy.quoteSpent.mul(input.buyFeeBps).div(TEN_THOUSAND);
  const sellFee = sell.quoteReceived.mul(input.sellFeeBps).div(TEN_THOUSAND);
  const totalFees = buyFee.plus(sellFee);
  const grossBps = grossProfit.div(buy.quoteSpent).mul(TEN_THOUSAND);
  const feesBps = totalFees.div(buy.quoteSpent).mul(TEN_THOUSAND);
  return {
    ok: true,
    trade: {
      baseAmount: buy.baseAmount,
      quoteSpent: buy.quoteSpent,
      quoteReceived: sell.quoteReceived,
      grossBps,
      feesBps,
      netBps: grossBps.minus(feesBps),
      pnlUsd: grossProfit.minus(totalFees),
      buyLevelsConsumed: buy.levelsConsumed,
      sellLevelsConsumed: sell.levelsConsumed,
    },
  };
}

function compareBooks(left: TickBook, right: TickBook): number {
  return left.fetchedAt - right.fetchedAt || left.id - right.id;
}

export function strictJoinBooks(
  left: readonly TickBook[],
  right: readonly TickBook[],
  maxGapMs: number,
): StrictJoin[] {
  if (!Number.isFinite(maxGapMs) || maxGapMs < 0) {
    throw new Error('maxGapMs must be a non-negative finite number');
  }
  const leftSorted = [...left].sort(compareBooks);
  const rightSorted = [...right].sort(compareBooks);
  const joins: StrictJoin[] = [];
  let leftIndex = 0;
  let rightIndex = 0;
  let latestLeft: TickBook | undefined;
  let latestRight: TickBook | undefined;
  while (leftIndex < leftSorted.length || rightIndex < rightSorted.length) {
    const nextLeftAt = leftSorted[leftIndex]?.fetchedAt ?? Number.POSITIVE_INFINITY;
    const nextRightAt = rightSorted[rightIndex]?.fetchedAt ?? Number.POSITIVE_INFINITY;
    const eventAt = Math.min(nextLeftAt, nextRightAt);
    while (leftIndex < leftSorted.length && leftSorted[leftIndex]!.fetchedAt === eventAt) {
      latestLeft = leftSorted[leftIndex]!;
      leftIndex += 1;
    }
    while (rightIndex < rightSorted.length && rightSorted[rightIndex]!.fetchedAt === eventAt) {
      latestRight = rightSorted[rightIndex]!;
      rightIndex += 1;
    }
    if (!latestLeft || !latestRight) continue;
    const gapMs = Math.abs(latestLeft.fetchedAt - latestRight.fetchedAt);
    if (gapMs <= maxGapMs) {
      joins.push({ left: latestLeft, right: latestRight, gapMs });
    }
  }
  return joins;
}

export function latestBookAtOrBefore(
  books: readonly TickBook[],
  targetTime: number,
): TickBook | undefined {
  let low = 0;
  let high = books.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (books[middle]!.fetchedAt <= targetTime) low = middle + 1;
    else high = middle;
  }
  return low > 0 ? books[low - 1] : undefined;
}

export function selectExecutionBooksAt(input: {
  buyBooks: readonly TickBook[];
  sellBooks: readonly TickBook[];
  executionTime: number;
  maxGapMs: number;
}):
  | { ok: true; selection: ExecutionBookSelection }
  | { ok: false; reason: ExecutionBookSelectionFailure } {
  if (!Number.isFinite(input.maxGapMs) || input.maxGapMs < 0) {
    throw new Error('maxGapMs must be a non-negative finite number');
  }
  if (!Number.isFinite(input.executionTime)) {
    throw new Error('executionTime must be finite');
  }
  const buyBook = latestBookAtOrBefore(input.buyBooks, input.executionTime);
  const sellBook = latestBookAtOrBefore(input.sellBooks, input.executionTime);
  if (!buyBook || !sellBook) return { ok: false, reason: 'no_execution_book' };
  const buyBookAgeMs = input.executionTime - buyBook.fetchedAt;
  const sellBookAgeMs = input.executionTime - sellBook.fetchedAt;
  if (buyBookAgeMs > input.maxGapMs || sellBookAgeMs > input.maxGapMs) {
    return { ok: false, reason: 'stale_execution_book' };
  }
  const gapMs = Math.abs(buyBook.fetchedAt - sellBook.fetchedAt);
  if (gapMs > input.maxGapMs) return { ok: false, reason: 'execution_gap_exceeded' };
  return {
    ok: true,
    selection: { buyBook, sellBook, buyBookAgeMs, sellBookAgeMs, gapMs },
  };
}

function percentile(values: readonly Decimal[], fraction: number): Decimal {
  if (values.length === 0) return new Decimal(0);
  const sorted = [...values].sort((left, right) => left.comparedTo(right));
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(fraction * sorted.length) - 1));
  return sorted[index]!;
}

function compareTrades(left: TickBacktestTrade, right: TickBacktestTrade): number {
  return (
    left.closedAt - right.closedAt ||
    left.unifiedSymbol.localeCompare(right.unifiedSymbol) ||
    left.direction.localeCompare(right.direction) ||
    left.notional.comparedTo(right.notional)
  );
}

function summarizeTrades(trades: readonly TickBacktestTrade[]): AggregateSummary {
  if (trades.length === 0) {
    return {
      count: 0,
      totalPnl: new Decimal(0),
      meanPnl: new Decimal(0),
      medianPnl: new Decimal(0),
      winRate: 0,
      meanNetBps: new Decimal(0),
    };
  }
  const totalPnl = trades.reduce((sum, trade) => sum.plus(trade.pnlUsd), new Decimal(0));
  const totalNetBps = trades.reduce((sum, trade) => sum.plus(trade.netBps), new Decimal(0));
  const wins = trades.filter((trade) => trade.pnlUsd.gt(0)).length;
  return {
    count: trades.length,
    totalPnl,
    meanPnl: totalPnl.div(trades.length),
    medianPnl: percentile(
      trades.map((trade) => trade.pnlUsd),
      0.5,
    ),
    winRate: wins / trades.length,
    meanNetBps: totalNetBps.div(trades.length),
  };
}

function summarizeGroups(
  trades: readonly TickBacktestTrade[],
  keyOf: (trade: TickBacktestTrade) => string,
): Record<string, AggregateSummary> {
  const groups = new Map<string, TickBacktestTrade[]>();
  for (const trade of trades) {
    const key = keyOf(trade);
    const group = groups.get(key) ?? [];
    group.push(trade);
    groups.set(key, group);
  }
  return Object.fromEntries(
    [...groups.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, group]) => [key, summarizeTrades(group)]),
  );
}

function maxDrawdownOf(trades: readonly TickBacktestTrade[]): Decimal {
  let equity = new Decimal(0);
  let peak = new Decimal(0);
  let maximum = new Decimal(0);
  for (const trade of [...trades].sort(compareTrades)) {
    equity = equity.plus(trade.pnlUsd);
    if (equity.gt(peak)) peak = equity;
    const drawdown = peak.minus(equity);
    if (drawdown.gt(maximum)) maximum = drawdown;
  }
  return maximum;
}

export function buildEquityCurve(trades: readonly TickBacktestTrade[]): EquityCurvePoint[] {
  let equity = new Decimal(0);
  let peak = new Decimal(0);
  return [...trades].sort(compareTrades).map((trade) => {
    equity = equity.plus(trade.pnlUsd);
    if (equity.gt(peak)) peak = equity;
    return { trade, equityUsd: equity, drawdownUsd: peak.minus(equity) };
  });
}

function incrementReason(reasons: Record<string, number>, reason: string): void {
  reasons[reason] = (reasons[reason] ?? 0) + 1;
}

function feeFor(fees: Readonly<Record<string, Decimal>>, venueId: string): Decimal {
  const fee = fees[venueId] ?? fees[venueId.toLowerCase()];
  if (!fee) throw new Error(`missing taker fee for venue ${venueId}`);
  return fee;
}

export function runTickBacktest(
  books: readonly TickBook[],
  options: TickBacktestOptions,
): TickBacktestResult {
  if (!Number.isFinite(options.maxGapMs) || options.maxGapMs < 0) {
    throw new Error('maxGapMs must be a non-negative finite number');
  }
  if (!Number.isInteger(options.executionLatencyMs) || options.executionLatencyMs < 0) {
    throw new Error('executionLatencyMs must be a non-negative integer');
  }
  if (options.notionalSizes.length === 0) throw new Error('notionalSizes must not be empty');
  for (const notional of options.notionalSizes) assertPositiveDecimal(notional, 'notional');

  const selectedPairs =
    options.pairs === undefined || options.pairs === 'all'
      ? undefined
      : new Set(options.pairs.map((pair) => pair.trim().toUpperCase()));
  const bySymbol = new Map<string, Map<string, TickBook[]>>();
  for (const book of books) {
    if (selectedPairs && !selectedPairs.has(book.unifiedSymbol.trim().toUpperCase())) continue;
    const symbolKey = book.unifiedSymbol.trim().toUpperCase();
    const venueMap = bySymbol.get(symbolKey) ?? new Map<string, TickBook[]>();
    const venueBooks = venueMap.get(book.venueId) ?? [];
    venueBooks.push(book);
    venueMap.set(book.venueId, venueBooks);
    bySymbol.set(symbolKey, venueMap);
  }
  for (const venueMap of bySymbol.values()) {
    for (const venueBooks of venueMap.values()) venueBooks.sort(compareBooks);
  }

  const trades: TickBacktestTrade[] = [];
  const rejectionReasons: Record<string, number> = {};
  let samplesEvaluated = 0;
  let samplesRejected = 0;
  let maxGapObserved = 0;

  for (const symbol of [...bySymbol.keys()].sort()) {
    const venueMap = bySymbol.get(symbol)!;
    const venues = [...venueMap.keys()].sort();
    for (let leftIndex = 0; leftIndex < venues.length; leftIndex += 1) {
      for (let rightIndex = leftIndex + 1; rightIndex < venues.length; rightIndex += 1) {
        const leftVenue = venues[leftIndex]!;
        const rightVenue = venues[rightIndex]!;
        const leftBooks = venueMap.get(leftVenue)!;
        const rightBooks = venueMap.get(rightVenue)!;
        const joins = strictJoinBooks(leftBooks, rightBooks, options.maxGapMs);
        for (const join of joins) {
          if (join.gapMs > maxGapObserved) maxGapObserved = join.gapMs;
          const decisionTime = Math.max(join.left.fetchedAt, join.right.fetchedAt);
          const executionTime = decisionTime + options.executionLatencyMs;
          for (const direction of [
            { buyVenue: leftVenue, sellVenue: rightVenue },
            { buyVenue: rightVenue, sellVenue: leftVenue },
          ]) {
            samplesEvaluated += 1;
            const buyBooks = venueMap.get(direction.buyVenue)!;
            const sellBooks = venueMap.get(direction.sellVenue)!;
            const selected = selectExecutionBooksAt({
              buyBooks,
              sellBooks,
              executionTime,
              maxGapMs: options.maxGapMs,
            });
            if (!selected.ok) {
              samplesRejected += 1;
              if (selected.ok === false) incrementReason(rejectionReasons, selected.reason);
              continue;
            }
            const { buyBook, sellBook, buyBookAgeMs, sellBookAgeMs, gapMs } = selected.selection;
            if (gapMs > maxGapObserved) maxGapObserved = gapMs;
            if (buyBook.asks.length === 0 || sellBook.bids.length === 0) {
              samplesRejected += 1;
              incrementReason(rejectionReasons, 'empty_book');
              continue;
            }
            const buyFeeBps = feeFor(options.fees, direction.buyVenue);
            const sellFeeBps = feeFor(options.fees, direction.sellVenue);
            let sampleTrades = 0;
            let lastFailure: WalkTradeFailure | undefined;
            let sawBelowThreshold = false;
            for (const notional of options.notionalSizes) {
              const simulated = simulateWalkTrade({
                buyBook,
                sellBook,
                notional,
                buyFeeBps,
                sellFeeBps,
              });
              if (!simulated.ok) {
                if (simulated.ok === false) lastFailure = simulated.reason;
                continue;
              }
              if (simulated.trade.netBps.lt(options.minNetBps)) {
                sawBelowThreshold = true;
                continue;
              }
              sampleTrades += 1;
              trades.push({
                closedAt: executionTime,
                unifiedSymbol: buyBook.unifiedSymbol,
                buyVenueId: direction.buyVenue,
                sellVenueId: direction.sellVenue,
                direction: `${direction.buyVenue}->${direction.sellVenue}`,
                notional,
                grossBps: simulated.trade.grossBps,
                feesBps: simulated.trade.feesBps,
                netBps: simulated.trade.netBps,
                pnlUsd: simulated.trade.pnlUsd,
                buyBookAgeMs,
                sellBookAgeMs,
                gapMs,
              });
            }
            if (sampleTrades === 0) {
              samplesRejected += 1;
              incrementReason(
                rejectionReasons,
                sawBelowThreshold ? 'below_min_net' : (lastFailure ?? 'insufficient_depth'),
              );
            }
          }
        }
      }
    }
  }

  const sortedTrades = [...trades].sort(compareTrades);
  const summary = summarizeTrades(sortedTrades);
  const pnls = sortedTrades.map((trade) => trade.pnlUsd);
  return {
    ...summary,
    samplesEvaluated,
    samplesRejected,
    samplesAccepted: samplesEvaluated - samplesRejected,
    p05: percentile(pnls, 0.05),
    p50: percentile(pnls, 0.5),
    p95: percentile(pnls, 0.95),
    maxDrawdown: maxDrawdownOf(sortedTrades),
    maxGapObserved,
    rejectionReasons,
    byPair: summarizeGroups(sortedTrades, (trade) => trade.unifiedSymbol),
    byDirection: summarizeGroups(sortedTrades, (trade) => trade.direction),
    byNotional: summarizeGroups(sortedTrades, (trade) => trade.notional.toFixed()),
    trades: sortedTrades,
  };
}
