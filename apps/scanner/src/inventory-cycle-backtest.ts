import { Decimal, type OhlcvCandle } from '@arb/core';

/**
 * Inventory-aware cycle backtest.
 *
 * This model keeps separate base/quote balances on both venues. It does not
 * assume that a displayed spread is a fill, and it does not silently reset the
 * inventory after an arbitrary bps calculation. A cycle is completed only when
 * an opposite trade has restored the sell venue's base inventory and left no
 * material unhedged base on the buy venue.
 *
 * The initial seed is deliberately one-way: quote on the entry-buy venue and
 * base on the entry-sell venue. This is the same state used by a two-sided
 * rotation before its first trade. It avoids pretending that the account has
 * free inventory on both sides.
 */
export type InventoryFeeCharge = 'base' | 'quote';

export interface InventoryBalances {
  base: Decimal;
  quote: Decimal;
}

export interface InventoryMarketRules {
  feeBps: Decimal;
  buyFeeCharge: InventoryFeeCharge;
  sellFeeCharge: InventoryFeeCharge;
  amountStep: Decimal;
  minAmount?: Decimal;
  minNotional?: Decimal;
}

export interface InventoryTransferRoute {
  asset: 'base' | 'quote';
  fromVenue: string;
  toVenue: string;
  withdrawFee: Decimal;
  minWithdrawAmount?: Decimal;
  depositMinAmount?: Decimal;
}

export interface InventoryTransferPlan {
  base: InventoryTransferRoute;
  quote: InventoryTransferRoute;
  /** Time from entry fill until both transfers have landed. */
  latencyMs: number;
}

export interface InventoryTransferFill {
  asset: 'base' | 'quote';
  fromVenue: string;
  toVenue: string;
  amount: Decimal;
  fee: Decimal;
  received: Decimal;
}

export interface InventoryCycleOptions {
  base: string;
  quote: string;
  venues: readonly string[];
  candlesByVenue: Readonly<Record<string, readonly OhlcvCandle[]>>;
  rulesByVenue: Readonly<Record<string, InventoryMarketRules>>;
  initialBalances: Readonly<Record<string, InventoryBalances>>;
  /** The only initial entry direction allowed by this seed. */
  entryBuyVenue: string;
  entrySellVenue: string;
  timeframeMs: number;
  notional: Decimal;
  sizingMode?: 'notional' | 'balances';
  extraSlippageBps: Decimal;
  safetyBufferBps: Decimal;
  minCandleQuoteVolumeUsd: Decimal;
  minProfitUsd: Decimal;
  entryThresholdBps: Decimal;
  recoveryMinNetBps: Decimal;
  minCycleNetBps: Decimal;
  maxHoldMs: number;
  /** Maximum unhedged buy-venue base, in USD, allowed at cycle completion. */
  maxUnhedgedBaseUsd: Decimal;
  /** Optional per-entry USD cap; zero or omitted means actual balances only. */
  maxCycleNotionalUsd?: Decimal;
  /** Optional explicit real balances for sizingMode=balances. */
  entryBuyBalance?: InventoryBalances;
  entrySellBalance?: InventoryBalances;
  /** The default is reverse-trade restoration. */
  rebalanceMode?: 'reverse' | 'transfer';
  /** Required when rebalanceMode is transfer. */
  transferPlan?: InventoryTransferPlan;
}

export interface InventoryOpportunity {
  buyVenue: string;
  sellVenue: string;
  signalAt: number;
  executionAt: number;
  signalGrossBps: Decimal;
  signalNetBps: Decimal;
  executionGrossBps: Decimal;
  executionNetBps: Decimal;
  executableQuoteUsd: Decimal;
  buyPrice: Decimal;
  sellPrice: Decimal;
}

export interface InventoryFill {
  venue: string;
  side: 'buy' | 'sell';
  price: Decimal;
  grossBase: Decimal;
  netBase: Decimal;
  quoteDelta: Decimal;
  feeBase: Decimal;
  feeQuote: Decimal;
}

export interface InventoryCycleTrade {
  status: 'completed' | 'open' | 'expired';
  entry: InventoryFill[];
  recoveries: InventoryFill[][];
  transfers?: InventoryTransferFill[];
  entryNetBps: Decimal;
  markPrice: Decimal;
  entryAt: number;
  durationMs: number;
  balancesAtEntry: Record<string, InventoryBalances>;
  balancesAfter: Record<string, InventoryBalances>;
  unhedgedBaseUsd: Decimal;
  residualBaseUsd: Decimal;
  cyclePnlUsd?: Decimal;
  cumulativePnlUsd?: Decimal;
  cycleNetBps?: Decimal;
}

export interface InventoryCycleResult {
  base: string;
  quote: string;
  venues: string[];
  entryBuyVenue: string;
  entrySellVenue: string;
  timeframeMs: number;
  notional: Decimal;
  /** Largest observed entry-leg notional across completed cycles; zero when none. */
  effectiveCycleNotionalUsd: Decimal;
  /** Notional of the largest open/pending entry, zero when none. */
  pendingEntryNotionalUsd: Decimal;
  entryThresholdBps: Decimal;
  recoveryMinNetBps: Decimal;
  rebalanceMode: 'reverse' | 'transfer';
  alignedSamples: number;
  observedMs: number;
  entrySignals: number;
  completedCycles: number;
  openEntries: number;
  expiredEntries: number;
  completionRate: Decimal;
  cyclesPerDay: Decimal;
  profitableCycles: number;
  /** Spread capture while base inventory is restored; excludes mark-to-market drift. */
  totalNetPnlUsd: Decimal;
  /** Spread capture of the complete cycle, valued at the final matching mark. */
  spreadCapturePnlUsd: Decimal;
  /** Sum of cycle PnL for completed trades, marked at each recovery price. */
  spreadCaptureCompletedCyclesPnlUsd: Decimal;
  /** Sum of cycle PnL for pending trades where available, marked at each trade price. */
  spreadCapturePendingCyclesPnlUsd: Decimal;
  /** Spread capture divided by the initial two-venue inventory value. */
  spreadReturnOnInventoryBps: Decimal;
  /** Mark-to-market account PnL from the initial inventory mark to the final mark. */
  accountPnlUsd: Decimal;
  initialInventoryValueUsd: Decimal;
  finalInventoryValueUsd: Decimal;
  /** Account PnL divided by the initial two-venue inventory value. */
  returnOnInventoryBps: Decimal;
  /** Taker fees paid by all executed fills, including incomplete cycles. */
  tradingFeesPaidUsd: Decimal;
  /** Withdrawal fees paid by all executed transfers, valued at the cycle mark. */
  withdrawalFeesPaidUsd: Decimal;
  maxDrawdownUsd: Decimal;
  medianCycleNetBps?: Decimal;
  p90CycleNetBps?: Decimal;
  medianCycleDurationMs?: number;
  p90CycleDurationMs?: number;
  maxInventoryExposureMs: number;
  clean: boolean;
  initialBalances: Record<string, InventoryBalances>;
  finalBalances: Record<string, InventoryBalances>;
  unhedgedBaseUsd: Decimal;
  sellVenueBaseDeficitUsd: Decimal;
  totalBaseResidualUsd: Decimal;
  completedTrades: InventoryCycleTrade[];
  pendingTrades: InventoryCycleTrade[];
}

interface FillResult {
  fill: InventoryFill;
  balances: Record<string, InventoryBalances>;
}

function cloneBalances(
  balances: Readonly<Record<string, InventoryBalances>>,
): Record<string, InventoryBalances> {
  return Object.fromEntries(
    Object.entries(balances).map(([venue, row]) => [venue, { base: row.base, quote: row.quote }]),
  );
}

function alignDown(value: Decimal, step: Decimal): Decimal {
  if (!step.isFinite() || step.lte(0)) return value;
  return value.div(step).floor().mul(step);
}

function quoteTurnover(candle: OhlcvCandle): Decimal {
  return candle.quoteVolume ?? candle.volume.mul(candle.close);
}

function feeBps(left: InventoryMarketRules, right: InventoryMarketRules): Decimal {
  return left.feeBps.plus(right.feeBps);
}

function portfolioValue(
  balances: Readonly<Record<string, InventoryBalances>>,
  markPrice: Decimal,
): Decimal {
  return Object.values(balances).reduce(
    (total, row) => total.plus(row.quote).plus(row.base.mul(markPrice)),
    new Decimal(0),
  );
}

function fillFeeUsd(fill: InventoryFill): Decimal {
  return fill.feeQuote.plus(fill.feeBase.mul(fill.price));
}

function tradeWithdrawalFeeUsd(trade: InventoryCycleTrade): Decimal {
  return (trade.transfers ?? []).reduce((total, transfer) => {
    if (transfer.asset === 'quote') return total.plus(transfer.fee);
    return total.plus(transfer.fee.mul(trade.markPrice));
  }, new Decimal(0));
}

function fillNotional(fill: InventoryFill): Decimal {
  return fill.grossBase.mul(fill.price);
}

function pendingCycleNotional(trades: readonly InventoryCycleTrade[]): Decimal {
  return trades.reduce(
    (largest, trade) =>
      Decimal.max(
        largest,
        trade.entry.reduce(
          (largestFill, fill) => Decimal.max(largestFill, fillNotional(fill)),
          new Decimal(0),
        ),
      ),
    new Decimal(0),
  );
}

function completedCycleNotional(trades: readonly InventoryCycleTrade[]): Decimal {
  return trades.reduce(
    (largest, trade) =>
      Decimal.max(
        largest,
        trade.entry.reduce(
          (largestFill, fill) => Decimal.max(largestFill, fillNotional(fill)),
          new Decimal(0),
        ),
      ),
    new Decimal(0),
  );
}

function totalBase(balances: Readonly<Record<string, InventoryBalances>>): Decimal {
  return Object.values(balances).reduce((total, row) => total.plus(row.base), new Decimal(0));
}

function percentile(values: readonly Decimal[], p: number): Decimal | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((left, right) => left.comparedTo(right));
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index];
}

function numberPercentile(values: readonly number[], p: number): number | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((left, right) => left - right);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index];
}

function maxDrawdown(values: readonly Decimal[]): Decimal {
  let cumulative = new Decimal(0);
  let peak = new Decimal(0);
  let worst = new Decimal(0);
  for (const value of values) {
    cumulative = cumulative.plus(value);
    peak = Decimal.max(peak, cumulative);
    worst = Decimal.max(worst, peak.minus(cumulative));
  }
  return worst;
}

function validateOptions(options: InventoryCycleOptions): void {
  if (options.venues.length !== 2) {
    throw new Error('inventory cycle requires exactly two venues');
  }
  if (!options.venues.includes(options.entryBuyVenue)) {
    throw new Error('entry buy venue is not in venue list');
  }
  if (!options.venues.includes(options.entrySellVenue)) {
    throw new Error('entry sell venue is not in venue list');
  }
  if (options.entryBuyVenue === options.entrySellVenue) {
    throw new Error('entry buy and sell venues must differ');
  }
  if (!Number.isInteger(options.timeframeMs) || options.timeframeMs <= 0) {
    throw new Error('inventory timeframe must be a positive integer');
  }
  if (!Number.isInteger(options.maxHoldMs) || options.maxHoldMs <= 0) {
    throw new Error('inventory maxHoldMs must be a positive integer');
  }
  if (options.rebalanceMode === 'transfer') {
    const plan = options.transferPlan;
    if (!plan) throw new Error('transfer mode requires a transfer plan');
    if (!Number.isInteger(plan.latencyMs) || plan.latencyMs < 0) {
      throw new Error('transfer latency must be a non-negative integer');
    }
    if (
      plan.base.asset !== 'base' ||
      plan.quote.asset !== 'quote' ||
      plan.base.fromVenue !== options.entryBuyVenue ||
      plan.base.toVenue !== options.entrySellVenue ||
      plan.quote.fromVenue !== options.entrySellVenue ||
      plan.quote.toVenue !== options.entryBuyVenue
    ) {
      throw new Error('transfer plan directions do not match the entry inventory');
    }
  }
  if (!options.notional.isFinite()) throw new Error('inventory notional must be finite');
  if (options.sizingMode !== 'balances' && !options.notional.gt(0)) {
    throw new Error('inventory notional must be positive');
  }
  if (options.sizingMode === 'balances' && options.notional.lt(0)) {
    throw new Error('inventory notional cannot be negative');
  }
  if (options.maxCycleNotionalUsd && !options.maxCycleNotionalUsd.isFinite()) {
    throw new Error('inventory maxCycleNotionalUsd must be finite');
  }
  if (options.maxCycleNotionalUsd && options.maxCycleNotionalUsd.lt(0)) {
    throw new Error('inventory maxCycleNotionalUsd cannot be negative');
  }
  if (options.sizingMode === 'balances') {
    if (!options.entryBuyBalance || !options.entrySellBalance) {
      throw new Error('balance sizing requires both entry buy and sell balances');
    }
    if (
      !options.entryBuyBalance.quote.isFinite() ||
      !options.entrySellBalance.base.isFinite() ||
      options.entryBuyBalance.quote.lt(0) ||
      options.entrySellBalance.base.lt(0)
    ) {
      throw new Error('balance sizing requires finite non-negative actual balances');
    }
  }
  for (const venue of options.venues) {
    const rules = options.rulesByVenue[venue];
    const balances = options.initialBalances[venue];
    if (!rules || !balances) throw new Error(`missing inventory configuration for ${venue}`);
    if (!rules.feeBps.isFinite() || rules.feeBps.lt(0)) {
      throw new Error(`invalid fee for ${venue}`);
    }
    if (!rules.amountStep.isFinite() || rules.amountStep.lte(0)) {
      throw new Error(`invalid amount step for ${venue}`);
    }
    if (!balances.base.isFinite() || !balances.quote.isFinite()) {
      throw new Error(`invalid initial balance for ${venue}`);
    }
    if (balances.base.lt(0) || balances.quote.lt(0)) {
      throw new Error(`negative initial balance for ${venue}`);
    }
  }
}

function buildOpportunity(input: {
  timestamp: number;
  buyVenue: string;
  sellVenue: string;
  timeframeMs: number;
  buy: Map<number, OhlcvCandle>;
  sell: Map<number, OhlcvCandle>;
  buyRules: InventoryMarketRules;
  sellRules: InventoryMarketRules;
  extraSlippageBps: Decimal;
  safetyBufferBps: Decimal;
  minCandleQuoteVolumeUsd: Decimal;
}): InventoryOpportunity | undefined {
  const executionAt = input.timestamp + input.timeframeMs;
  const signalBuy = input.buy.get(input.timestamp);
  const signalSell = input.sell.get(input.timestamp);
  const executionBuy = input.buy.get(executionAt);
  const executionSell = input.sell.get(executionAt);
  if (!signalBuy || !signalSell || !executionBuy || !executionSell) return undefined;
  const volume = Decimal.min(
    quoteTurnover(signalBuy),
    quoteTurnover(signalSell),
    quoteTurnover(executionBuy),
    quoteTurnover(executionSell),
  );
  if (volume.lt(input.minCandleQuoteVolumeUsd)) return undefined;
  const bufferBps = input.extraSlippageBps.plus(input.safetyBufferBps);
  const buyPrice = executionBuy.open.mul(new Decimal(1).plus(bufferBps.div(10_000)));
  const sellPrice = executionSell.open.mul(new Decimal(1).minus(bufferBps.div(10_000)));
  if (!buyPrice.gt(0) || !sellPrice.gt(0)) return undefined;
  const signalBuyPrice = signalBuy.close.mul(new Decimal(1).plus(bufferBps.div(10_000)));
  const signalSellPrice = signalSell.close.mul(new Decimal(1).minus(bufferBps.div(10_000)));
  if (!signalBuyPrice.gt(0) || !signalSellPrice.gt(0)) return undefined;
  const signalGrossBps = signalSell.close.div(signalBuy.close).minus(1).mul(10_000);
  const executionGrossBps = executionSell.open.div(executionBuy.open).minus(1).mul(10_000);
  const fees = feeBps(input.buyRules, input.sellRules);
  return {
    buyVenue: input.buyVenue,
    sellVenue: input.sellVenue,
    signalAt: input.timestamp,
    executionAt,
    signalGrossBps,
    signalNetBps: signalSellPrice.div(signalBuyPrice).minus(1).mul(10_000).minus(fees),
    executionGrossBps,
    executionNetBps: sellPrice.div(buyPrice).minus(1).mul(10_000).minus(fees),
    executableQuoteUsd: volume,
    buyPrice,
    sellPrice,
  };
}

function buyFill(input: {
  venue: string;
  grossBase: Decimal;
  price: Decimal;
  rules: InventoryMarketRules;
  balances: Record<string, InventoryBalances>;
}): FillResult | undefined {
  const step = input.rules.amountStep;
  const grossBase = alignDown(input.grossBase, step);
  if (!grossBase.gt(0)) return undefined;
  if (input.rules.minAmount && grossBase.lt(input.rules.minAmount)) return undefined;
  const notional = grossBase.mul(input.price);
  if (input.rules.minNotional && notional.lt(input.rules.minNotional)) return undefined;
  const rate = input.rules.feeBps.div(10_000);
  const feeBase = input.rules.buyFeeCharge === 'base' ? grossBase.mul(rate) : new Decimal(0);
  const feeQuote = input.rules.buyFeeCharge === 'quote' ? notional.mul(rate) : new Decimal(0);
  const netBase = grossBase.minus(feeBase);
  const quoteDelta = notional.plus(feeQuote).negated();
  const venueBalance = input.balances[input.venue]!;
  if (venueBalance.quote.lt(quoteDelta.negated())) return undefined;
  const balances = cloneBalances(input.balances);
  balances[input.venue] = {
    base: venueBalance.base.plus(netBase),
    quote: venueBalance.quote.plus(quoteDelta),
  };
  return {
    fill: {
      venue: input.venue,
      side: 'buy',
      price: input.price,
      grossBase,
      netBase,
      quoteDelta,
      feeBase,
      feeQuote,
    },
    balances,
  };
}

function sellFill(input: {
  venue: string;
  grossBase: Decimal;
  price: Decimal;
  rules: InventoryMarketRules;
  balances: Record<string, InventoryBalances>;
}): FillResult | undefined {
  const grossBase = alignDown(input.grossBase, input.rules.amountStep);
  if (!grossBase.gt(0)) return undefined;
  if (input.rules.minAmount && grossBase.lt(input.rules.minAmount)) return undefined;
  const notional = grossBase.mul(input.price);
  if (input.rules.minNotional && notional.lt(input.rules.minNotional)) return undefined;
  const rate = input.rules.feeBps.div(10_000);
  const feeBase = input.rules.sellFeeCharge === 'base' ? grossBase.mul(rate) : new Decimal(0);
  const feeQuote = input.rules.sellFeeCharge === 'quote' ? notional.mul(rate) : new Decimal(0);
  const quoteDelta = notional.minus(feeQuote).minus(feeBase.mul(input.price));
  const venueBalance = input.balances[input.venue]!;
  if (venueBalance.base.lt(grossBase)) return undefined;
  const balances = cloneBalances(input.balances);
  balances[input.venue] = {
    base: venueBalance.base.minus(grossBase),
    quote: venueBalance.quote.plus(quoteDelta),
  };
  return {
    fill: {
      venue: input.venue,
      side: 'sell',
      price: input.price,
      grossBase,
      netBase: new Decimal(0),
      quoteDelta,
      feeBase,
      feeQuote,
    },
    balances,
  };
}

function applyTransfers(input: {
  plan: InventoryTransferPlan;
  balances: Record<string, InventoryBalances>;
}):
  | {
      balances: Record<string, InventoryBalances>;
      transfers: InventoryTransferFill[];
    }
  | undefined {
  const baseAmount = input.balances[input.plan.base.fromVenue]!.base;
  const quoteAmount = input.balances[input.plan.quote.fromVenue]!.quote;
  if (!baseAmount.gt(0) || !quoteAmount.gt(0)) return undefined;
  if (input.plan.base.minWithdrawAmount && baseAmount.lt(input.plan.base.minWithdrawAmount)) {
    return undefined;
  }
  if (input.plan.quote.minWithdrawAmount && quoteAmount.lt(input.plan.quote.minWithdrawAmount)) {
    return undefined;
  }
  const baseReceived = baseAmount.minus(input.plan.base.withdrawFee);
  const quoteReceived = quoteAmount.minus(input.plan.quote.withdrawFee);
  if (!baseReceived.gt(0) || !quoteReceived.gt(0)) return undefined;
  if (input.plan.base.depositMinAmount && baseReceived.lt(input.plan.base.depositMinAmount)) {
    return undefined;
  }
  if (input.plan.quote.depositMinAmount && quoteReceived.lt(input.plan.quote.depositMinAmount)) {
    return undefined;
  }
  const balances = cloneBalances(input.balances);
  balances[input.plan.base.fromVenue] = {
    ...balances[input.plan.base.fromVenue]!,
    base: balances[input.plan.base.fromVenue]!.base.minus(baseAmount),
  };
  balances[input.plan.base.toVenue] = {
    ...balances[input.plan.base.toVenue]!,
    base: balances[input.plan.base.toVenue]!.base.plus(baseReceived),
  };
  balances[input.plan.quote.fromVenue] = {
    ...balances[input.plan.quote.fromVenue]!,
    quote: balances[input.plan.quote.fromVenue]!.quote.minus(quoteAmount),
  };
  balances[input.plan.quote.toVenue] = {
    ...balances[input.plan.quote.toVenue]!,
    quote: balances[input.plan.quote.toVenue]!.quote.plus(quoteReceived),
  };
  return {
    balances,
    transfers: [
      {
        asset: 'base',
        fromVenue: input.plan.base.fromVenue,
        toVenue: input.plan.base.toVenue,
        amount: baseAmount,
        fee: input.plan.base.withdrawFee,
        received: baseReceived,
      },
      {
        asset: 'quote',
        fromVenue: input.plan.quote.fromVenue,
        toVenue: input.plan.quote.toVenue,
        amount: quoteAmount,
        fee: input.plan.quote.withdrawFee,
        received: quoteReceived,
      },
    ],
  };
}

function maxBuyBaseFromQuote(price: Decimal, quote: Decimal, rules: InventoryMarketRules): Decimal {
  const rate = rules.feeBps.div(10_000);
  const divisor = rules.buyFeeCharge === 'quote' ? price.mul(new Decimal(1).plus(rate)) : price;
  return divisor.gt(0) ? quote.div(divisor) : new Decimal(0);
}

function maxSellBaseForNet(amount: Decimal, rules: InventoryMarketRules): Decimal {
  if (rules.buyFeeCharge === 'base') {
    return alignDown(amount.div(new Decimal(1).minus(rules.feeBps.div(10_000))), rules.amountStep);
  }
  return alignDown(amount, rules.amountStep);
}

export function isInventoryCycleRecommendable(
  result: Pick<InventoryCycleResult, 'clean' | 'completedCycles' | 'accountPnlUsd'>,
  minCycles: number,
): boolean {
  return (
    Number.isInteger(minCycles) &&
    minCycles > 0 &&
    result.clean &&
    result.completedCycles >= minCycles &&
    result.accountPnlUsd.isFinite() &&
    result.accountPnlUsd.gt(0)
  );
}

export function analyzeInventoryCycle(options: InventoryCycleOptions): InventoryCycleResult {
  validateOptions(options);
  const buy = new Map<number, OhlcvCandle>();
  const sell = new Map<number, OhlcvCandle>();
  for (const candle of options.candlesByVenue[options.entryBuyVenue] ?? []) {
    if (Number.isFinite(candle.timestamp) && candle.open.gt(0)) buy.set(candle.timestamp, candle);
  }
  for (const candle of options.candlesByVenue[options.entrySellVenue] ?? []) {
    if (Number.isFinite(candle.timestamp) && candle.open.gt(0)) sell.set(candle.timestamp, candle);
  }
  const timestamps = [...buy.keys()]
    .filter((timestamp) => sell.has(timestamp))
    .sort((left, right) => left - right);
  const buyRules = options.rulesByVenue[options.entryBuyVenue]!;
  const sellRules = options.rulesByVenue[options.entrySellVenue]!;
  const startingBalances =
    options.sizingMode === 'balances' && options.entryBuyBalance && options.entrySellBalance
      ? {
          ...options.initialBalances,
          [options.entryBuyVenue]: options.entryBuyBalance,
          [options.entrySellVenue]: options.entrySellBalance,
        }
      : options.initialBalances;
  let balances = cloneBalances(startingBalances);
  let openEntry:
    | {
        entry: InventoryFill[];
        entryNetBps: Decimal;
        entryAt: number;
        balancesAtEntry: Record<string, InventoryBalances>;
      }
    | undefined;
  let lastExecutionAt: number | undefined;
  let entrySignals = 0;
  let expiredEntries = 0;
  let cumulativePnlUsd = new Decimal(0);
  const executedFills: InventoryFill[] = [];
  const completedTrades: InventoryCycleTrade[] = [];
  const pendingTrades: InventoryCycleTrade[] = [];

  const build = (timestamp: number, buyVenue: string, sellVenue: string) =>
    buildOpportunity({
      timestamp,
      buyVenue,
      sellVenue,
      timeframeMs: options.timeframeMs,
      buy: buyVenue === options.entryBuyVenue ? buy : sell,
      sell: sellVenue === options.entrySellVenue ? sell : buy,
      buyRules: buyVenue === options.entryBuyVenue ? buyRules : sellRules,
      sellRules: sellVenue === options.entrySellVenue ? sellRules : buyRules,
      extraSlippageBps: options.extraSlippageBps,
      safetyBufferBps: options.safetyBufferBps,
      minCandleQuoteVolumeUsd: options.minCandleQuoteVolumeUsd,
    });

  for (const timestamp of timestamps) {
    const executionAt = timestamp + options.timeframeMs;
    if (openEntry && executionAt > openEntry.entryAt + options.maxHoldMs) {
      const markPrice = sell.get(timestamp)?.close ?? new Decimal(0);
      expiredEntries += 1;
      pendingTrades.push({
        status: 'expired',
        entry: openEntry.entry,
        recoveries: [],
        entryNetBps: openEntry.entryNetBps,
        markPrice,
        entryAt: openEntry.entryAt,
        durationMs: options.maxHoldMs,
        balancesAtEntry: openEntry.balancesAtEntry,
        balancesAfter: cloneBalances(balances),
        unhedgedBaseUsd: balances[options.entryBuyVenue]!.base.mul(markPrice),
        residualBaseUsd: totalBase(balances).sub(totalBase(startingBalances)).abs().mul(markPrice),
      });
      openEntry = undefined;
      break;
    }
    if (openEntry && options.rebalanceMode === 'transfer') {
      const plan = options.transferPlan;
      if (!plan) throw new Error('transfer plan disappeared');
      if (executionAt < openEntry.entryAt + plan.latencyMs) continue;
      const markPrice = sell.get(timestamp)?.close ?? new Decimal(0);
      const transferred = applyTransfers({ plan, balances });
      if (!transferred) {
        expiredEntries += 1;
        pendingTrades.push({
          status: 'expired',
          entry: openEntry.entry,
          recoveries: [],
          entryNetBps: openEntry.entryNetBps,
          markPrice,
          entryAt: openEntry.entryAt,
          durationMs: Math.min(Math.max(0, executionAt - openEntry.entryAt), options.maxHoldMs),
          balancesAtEntry: openEntry.balancesAtEntry,
          balancesAfter: cloneBalances(balances),
          unhedgedBaseUsd: balances[options.entryBuyVenue]!.base.mul(markPrice),
          residualBaseUsd: totalBase(balances)
            .minus(totalBase(startingBalances))
            .abs()
            .mul(markPrice),
        });
        openEntry = undefined;
        break;
      }
      const cycleNotional = openEntry.entry.reduce(
        (largest, fill) => Decimal.max(largest, fillNotional(fill)),
        new Decimal(0),
      );
      const projectedCyclePnlUsd = portfolioValue(transferred.balances, markPrice).minus(
        portfolioValue(openEntry.balancesAtEntry, markPrice),
      );
      if (projectedCyclePnlUsd.lt(cycleNotional.mul(options.minCycleNetBps).div(10_000))) {
        continue;
      }
      balances = transferred.balances;
      const unhedgedBaseUsd = balances[options.entryBuyVenue]!.base.mul(markPrice);
      const baseDeficitUsd = Decimal.max(
        0,
        startingBalances[options.entrySellVenue]!.base.minus(
          balances[options.entrySellVenue]!.base,
        ),
      ).mul(markPrice);
      const cyclePnlUsd = projectedCyclePnlUsd;
      const trade: InventoryCycleTrade = {
        status: 'completed',
        entry: openEntry.entry,
        recoveries: [],
        transfers: transferred.transfers,
        entryNetBps: openEntry.entryNetBps,
        markPrice,
        entryAt: openEntry.entryAt,
        durationMs: executionAt - openEntry.entryAt,
        balancesAtEntry: openEntry.balancesAtEntry,
        balancesAfter: cloneBalances(balances),
        unhedgedBaseUsd,
        residualBaseUsd: totalBase(balances)
          .minus(totalBase(startingBalances))
          .abs()
          .mul(markPrice),
        cyclePnlUsd,
        cumulativePnlUsd: cumulativePnlUsd.plus(cyclePnlUsd),
        cycleNetBps: cyclePnlUsd.div(cycleNotional).mul(10_000),
      };
      if (
        unhedgedBaseUsd.lte(options.maxUnhedgedBaseUsd) &&
        baseDeficitUsd.lte(options.maxUnhedgedBaseUsd) &&
        cyclePnlUsd.gte(cycleNotional.mul(options.minCycleNetBps).div(10_000))
      ) {
        cumulativePnlUsd = cumulativePnlUsd.plus(cyclePnlUsd);
        completedTrades.push(trade);
        lastExecutionAt = executionAt;
        openEntry = undefined;
        continue;
      }
      pendingTrades.push({ ...trade, status: 'open' });
      openEntry = undefined;
      break;
    }
    if (lastExecutionAt !== undefined && executionAt <= lastExecutionAt) continue;

    if (!openEntry) {
      const opportunity = build(timestamp, options.entryBuyVenue, options.entrySellVenue);
      if (
        !opportunity ||
        !opportunity.signalGrossBps.gt(0) ||
        opportunity.executionNetBps.lt(options.entryThresholdBps) ||
        (options.sizingMode !== 'balances' &&
          options.notional.mul(opportunity.executionNetBps).div(10_000).lt(options.minProfitUsd))
      ) {
        continue;
      }
      const targetGross =
        options.sizingMode === 'balances'
          ? maxBuyBaseFromQuote(
              opportunity.buyPrice,
              balances[options.entryBuyVenue]!.quote,
              buyRules,
            )
          : alignDown(options.notional.div(opportunity.buyPrice), buyRules.amountStep);
      const maxByQuote = maxBuyBaseFromQuote(
        opportunity.buyPrice,
        balances[options.entryBuyVenue]!.quote,
        buyRules,
      );
      const maxBySellBase = alignDown(balances[options.entrySellVenue]!.base, sellRules.amountStep);
      const cappedByNotional =
        options.maxCycleNotionalUsd && options.maxCycleNotionalUsd.gt(0)
          ? alignDown(options.maxCycleNotionalUsd.div(opportunity.buyPrice), buyRules.amountStep)
          : undefined;
      const grossBase =
        options.sizingMode === 'balances'
          ? Decimal.min(maxByQuote, maxBySellBase, ...(cappedByNotional ? [cappedByNotional] : []))
          : Decimal.min(
              targetGross,
              maxByQuote,
              maxBySellBase,
              ...(cappedByNotional ? [cappedByNotional] : []),
            );
      const entryBuy = buyFill({
        venue: options.entryBuyVenue,
        grossBase,
        price: opportunity.buyPrice,
        rules: buyRules,
        balances,
      });
      if (!entryBuy) continue;
      const sellBase = alignDown(entryBuy.fill.netBase, sellRules.amountStep);
      const entrySell = sellFill({
        venue: options.entrySellVenue,
        grossBase: sellBase,
        price: opportunity.sellPrice,
        rules: sellRules,
        balances: entryBuy.balances,
      });
      if (!entrySell) continue;
      openEntry = {
        entry: [entryBuy.fill, entrySell.fill],
        entryNetBps: opportunity.executionNetBps,
        entryAt: opportunity.executionAt,
        balancesAtEntry: cloneBalances(balances),
      };
      balances = entrySell.balances;
      executedFills.push(entryBuy.fill, entrySell.fill);
      lastExecutionAt = opportunity.executionAt;
      entrySignals += 1;
      continue;
    }

    if (executionAt <= openEntry.entryAt) continue;
    const recovery = build(timestamp, options.entrySellVenue, options.entryBuyVenue);
    if (!recovery || recovery.executionNetBps.lt(options.recoveryMinNetBps)) {
      continue;
    }
    const projectedCycleNetBps = openEntry.entryNetBps.plus(recovery.executionNetBps);
    if (projectedCycleNetBps.lt(options.minCycleNetBps)) continue;
    const currentSellBase = balances[options.entrySellVenue]!.base;
    const currentBuyBase = balances[options.entryBuyVenue]!.base;
    const targetRestore = Decimal.max(
      0,
      startingBalances[options.entrySellVenue]!.base.minus(currentSellBase),
    );
    const recoveryTarget = Decimal.min(
      targetRestore,
      alignDown(currentBuyBase, buyRules.amountStep),
    );
    if (!recoveryTarget.gt(0)) continue;
    const recoveryBuyGross =
      options.sizingMode === 'balances'
        ? Decimal.min(
            maxSellBaseForNet(recoveryTarget, sellRules),
            maxBuyBaseFromQuote(
              recovery.buyPrice,
              balances[options.entrySellVenue]!.quote,
              sellRules,
            ),
          )
        : maxSellBaseForNet(recoveryTarget, sellRules);
    if (!recoveryBuyGross.gt(0)) continue;
    const recoveryBuy = buyFill({
      venue: options.entrySellVenue,
      grossBase: recoveryBuyGross,
      price: recovery.buyPrice,
      rules: sellRules,
      balances,
    });
    if (!recoveryBuy) continue;
    const sellBack = sellFill({
      venue: options.entryBuyVenue,
      grossBase:
        options.sizingMode === 'balances'
          ? Decimal.min(recoveryTarget, alignDown(recoveryBuy.fill.netBase, buyRules.amountStep))
          : recoveryBuy.fill.netBase,
      price: recovery.sellPrice,
      rules: buyRules,
      balances: recoveryBuy.balances,
    });
    if (!sellBack) continue;
    balances = sellBack.balances;
    executedFills.push(recoveryBuy.fill, sellBack.fill);
    openEntry = {
      ...openEntry,
      entry: openEntry.entry,
    };
    const markPrice = recovery.sellPrice;
    const unhedgedBaseUsd = balances[options.entryBuyVenue]!.base.mul(markPrice);
    const baseDeficitUsd = Decimal.max(
      0,
      startingBalances[options.entrySellVenue]!.base.minus(balances[options.entrySellVenue]!.base),
    ).mul(markPrice);
    const residualBaseUsd = totalBase(balances)
      .minus(totalBase(startingBalances))
      .mul(markPrice)
      .abs();
    const cycleNotional = openEntry.entry.reduce(
      (largest, fill) => Decimal.max(largest, fillNotional(fill)),
      new Decimal(0),
    );
    const cyclePnlUsd = portfolioValue(balances, markPrice).minus(
      portfolioValue(openEntry.balancesAtEntry, markPrice),
    );
    if (
      unhedgedBaseUsd.lte(options.maxUnhedgedBaseUsd) &&
      baseDeficitUsd.lte(options.maxUnhedgedBaseUsd) &&
      cyclePnlUsd.gte(cycleNotional.mul(options.minCycleNetBps).div(10_000))
    ) {
      cumulativePnlUsd = cumulativePnlUsd.plus(cyclePnlUsd);
      completedTrades.push({
        status: 'completed',
        entry: openEntry.entry,
        recoveries: [[recoveryBuy.fill, sellBack.fill]],
        entryNetBps: openEntry.entryNetBps,
        markPrice,
        entryAt: openEntry.entryAt,
        durationMs: recovery.executionAt - openEntry.entryAt,
        balancesAtEntry: openEntry.balancesAtEntry,
        balancesAfter: cloneBalances(balances),
        unhedgedBaseUsd,
        residualBaseUsd,
        cyclePnlUsd,
        cumulativePnlUsd,
        cycleNetBps: cyclePnlUsd.div(cycleNotional).mul(10_000),
      });
      lastExecutionAt = recovery.executionAt;
      openEntry = undefined;
    }
  }

  if (openEntry) {
    const lastTimestamp = timestamps.at(-1);
    const endAt =
      lastTimestamp === undefined ? openEntry.entryAt : lastTimestamp + options.timeframeMs;
    pendingTrades.push({
      status: 'open',
      entry: openEntry.entry,
      recoveries: [],
      entryNetBps: openEntry.entryNetBps,
      markPrice: sell.get(lastTimestamp ?? 0)?.close ?? new Decimal(0),
      entryAt: openEntry.entryAt,
      durationMs: Math.max(0, Math.min(endAt - openEntry.entryAt, options.maxHoldMs)),
      balancesAtEntry: openEntry.balancesAtEntry,
      balancesAfter: cloneBalances(balances),
      unhedgedBaseUsd: balances[options.entryBuyVenue]!.base.mul(
        sell.get(lastTimestamp ?? 0)?.close ?? new Decimal(0),
      ),
      residualBaseUsd: totalBase(balances)
        .minus(totalBase(startingBalances))
        .abs()
        .mul(sell.get(lastTimestamp ?? 0)?.close ?? new Decimal(0)),
    });
  }

  const observedMs =
    timestamps.length === 0
      ? 0
      : Math.max(0, timestamps.at(-1)! - timestamps[0]! + options.timeframeMs);
  const netValues = completedTrades.flatMap((trade) =>
    trade.cycleNetBps ? [trade.cycleNetBps] : [],
  );
  const durations = completedTrades.map((trade) => trade.durationMs);
  const firstTimestamp = timestamps[0] ?? 0;
  const finalTimestamp = timestamps.at(-1) ?? 0;
  const initialMarkPrice = sell.get(firstTimestamp)?.close ?? new Decimal(0);
  const markPrice = sell.get(finalTimestamp)?.close ?? new Decimal(0);
  const initialInventoryValueUsd = portfolioValue(startingBalances, initialMarkPrice);
  const finalInventoryValueUsd = portfolioValue(balances, markPrice);
  const spreadCapturePnlUsd = finalInventoryValueUsd.minus(
    portfolioValue(startingBalances, markPrice),
  );
  const accountPnlUsd = finalInventoryValueUsd.minus(initialInventoryValueUsd);
  const unhedgedBaseUsd = balances[options.entryBuyVenue]!.base.mul(markPrice);
  const sellVenueBaseDeficitUsd = Decimal.max(
    0,
    startingBalances[options.entrySellVenue]!.base.minus(balances[options.entrySellVenue]!.base),
  ).mul(markPrice);
  const totalBaseResidualUsd = totalBase(balances)
    .minus(totalBase(startingBalances))
    .abs()
    .mul(markPrice);
  const tradingFeesPaidUsd = executedFills.reduce(
    (total, fill) => total.plus(fillFeeUsd(fill)),
    new Decimal(0),
  );
  const withdrawalFeesPaidUsd = [...completedTrades, ...pendingTrades].reduce(
    (total, trade) => total.plus(tradeWithdrawalFeeUsd(trade)),
    new Decimal(0),
  );
  const maxInventoryExposureMs = Math.max(
    0,
    ...completedTrades.map((trade) => trade.durationMs),
    ...pendingTrades.map((trade) => trade.durationMs),
  );

  return {
    base: options.base,
    quote: options.quote,
    venues: [...options.venues],
    entryBuyVenue: options.entryBuyVenue,
    entrySellVenue: options.entrySellVenue,
    timeframeMs: options.timeframeMs,
    notional: options.sizingMode === 'balances' ? new Decimal(0) : options.notional,
    entryThresholdBps: options.entryThresholdBps,
    recoveryMinNetBps: options.recoveryMinNetBps,
    rebalanceMode: options.rebalanceMode ?? 'reverse',
    alignedSamples: timestamps.length,
    observedMs,
    entrySignals,
    completedCycles: completedTrades.length,
    openEntries: pendingTrades.filter((trade) => trade.status === 'open').length,
    expiredEntries,
    completionRate:
      entrySignals > 0 ? new Decimal(completedTrades.length).div(entrySignals) : new Decimal(0),
    cyclesPerDay:
      observedMs > 0
        ? new Decimal(completedTrades.length).mul(86_400_000).div(observedMs)
        : new Decimal(0),
    profitableCycles: completedTrades.filter((trade) => (trade.cyclePnlUsd ?? new Decimal(0)).gt(0))
      .length,
    totalNetPnlUsd: spreadCapturePnlUsd,
    spreadCapturePnlUsd,
    spreadCaptureCompletedCyclesPnlUsd: completedTrades.reduce(
      (total, trade) => total.plus(trade.cyclePnlUsd ?? new Decimal(0)),
      new Decimal(0),
    ),
    spreadCapturePendingCyclesPnlUsd: pendingTrades.reduce(
      (total, trade) => total.plus(trade.cyclePnlUsd ?? new Decimal(0)),
      new Decimal(0),
    ),
    effectiveCycleNotionalUsd: completedCycleNotional(completedTrades),
    pendingEntryNotionalUsd: pendingCycleNotional(pendingTrades),
    spreadReturnOnInventoryBps: initialInventoryValueUsd.gt(0)
      ? spreadCapturePnlUsd.div(initialInventoryValueUsd).mul(10_000)
      : new Decimal(0),
    accountPnlUsd,
    initialInventoryValueUsd,
    finalInventoryValueUsd,
    returnOnInventoryBps: initialInventoryValueUsd.gt(0)
      ? accountPnlUsd.div(initialInventoryValueUsd).mul(10_000)
      : new Decimal(0),
    tradingFeesPaidUsd,
    withdrawalFeesPaidUsd,
    maxDrawdownUsd: maxDrawdown(
      completedTrades.map((trade) => trade.cyclePnlUsd ?? new Decimal(0)),
    ),
    ...(percentile(netValues, 50) ? { medianCycleNetBps: percentile(netValues, 50)! } : {}),
    ...(percentile(netValues, 90) ? { p90CycleNetBps: percentile(netValues, 90)! } : {}),
    ...(numberPercentile(durations, 50) !== undefined
      ? { medianCycleDurationMs: numberPercentile(durations, 50)! }
      : {}),
    ...(numberPercentile(durations, 90) !== undefined
      ? { p90CycleDurationMs: numberPercentile(durations, 90)! }
      : {}),
    maxInventoryExposureMs,
    clean:
      completedTrades.length > 0 &&
      pendingTrades.length === 0 &&
      expiredEntries === 0 &&
      unhedgedBaseUsd.lte(options.maxUnhedgedBaseUsd) &&
      sellVenueBaseDeficitUsd.lte(options.maxUnhedgedBaseUsd) &&
      totalBaseResidualUsd.lte(options.maxUnhedgedBaseUsd),
    initialBalances: cloneBalances(startingBalances),
    finalBalances: cloneBalances(balances),
    unhedgedBaseUsd,
    sellVenueBaseDeficitUsd,
    totalBaseResidualUsd,
    completedTrades,
    pendingTrades,
  };
}
