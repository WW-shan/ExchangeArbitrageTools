import { Decimal, type OhlcvCandle } from '@arb/core';

/**
 * A two-leg inventory cycle:
 *
 *   neutral -> buy on cheap venue / sell on rich venue
 *           -> sell the acquired base on the rich venue / buy it back on the
 *              cheap venue
 *           -> neutral
 *
 * The first leg is not a completed cycle. It merely opens inventory exposure.
 * A coin is only counted as a repeatable candidate when the opposite leg
 * restores the two-venue inventory within the configured holding limit.
 */
export interface CycleBacktestOptions {
  base: string;
  quote: string;
  venues: readonly string[];
  candlesByVenue: Readonly<Record<string, readonly OhlcvCandle[]>>;
  feeBpsByVenue: Readonly<Record<string, Decimal>>;
  timeframeMs: number;
  notional: Decimal;
  safetyBufferBps: Decimal;
  extraSlippageBps: Decimal;
  minCandleQuoteVolumeUsd: Decimal;
  minProfitUsd: Decimal;
  /** Minimum net edge required to open a cycle. There is no implicit 200 bps cap. */
  entryThresholdBps: Decimal;
  /** Minimum net edge for the opposite leg that restores inventory. */
  recoveryMinNetBps: Decimal;
  /** Minimum total net edge accepted for the completed cycle. */
  minCycleNetBps: Decimal;
  maxHoldMs: number;
}

export interface CycleOpportunity {
  buyVenue: string;
  sellVenue: string;
  signalAt: number;
  executionAt: number;
  signalGrossBps: Decimal;
  signalNetBps: Decimal;
  executionGrossBps: Decimal;
  executionNetBps: Decimal;
  executableQuoteUsd: Decimal;
}

export interface CompletedCycleTrade {
  status: 'completed';
  entry: CycleOpportunity;
  recovery: CycleOpportunity;
  cycleNetBps: Decimal;
  netPnlUsd: Decimal;
  durationMs: number;
}

export interface PendingCycleTrade {
  status: 'open' | 'expired';
  entry: CycleOpportunity;
  durationMs: number;
}

export type CycleTrade = CompletedCycleTrade | PendingCycleTrade;

export interface CyclePairResult {
  base: string;
  quote: string;
  venues: string[];
  timeframeMs: number;
  notional: Decimal;
  entryThresholdBps: Decimal;
  recoveryMinNetBps: Decimal;
  minCycleNetBps: Decimal;
  alignedSamples: number;
  observedMs: number;
  entrySignals: number;
  completedCycles: number;
  openEntries: number;
  expiredEntries: number;
  completionRate: Decimal;
  cyclesPerDay: Decimal;
  profitableCycles: number;
  totalNetPnlUsd: Decimal;
  maxDrawdownUsd: Decimal;
  medianCycleNetBps?: Decimal;
  p90CycleNetBps?: Decimal;
  medianCycleDurationMs?: number;
  p90CycleDurationMs?: number;
  maxInventoryExposureMs: number;
  firstEntryAt?: number;
  lastRecoveryAt?: number;
  completedTrades: CompletedCycleTrade[];
  pendingTrades: PendingCycleTrade[];
}

function validateOptions(options: CycleBacktestOptions): void {
  if (options.base.trim() === '' || options.quote.trim() === '') {
    throw new Error('cycle backtest base and quote are required');
  }
  if (options.venues.length !== 2 || options.venues[0] === options.venues[1]) {
    throw new Error('cycle backtest requires exactly two distinct venues');
  }
  if (!Number.isInteger(options.timeframeMs) || options.timeframeMs <= 0) {
    throw new Error('cycle timeframe must be a positive integer');
  }
  if (!Number.isInteger(options.maxHoldMs) || options.maxHoldMs <= 0) {
    throw new Error('cycle maxHoldMs must be a positive integer');
  }
  if (!options.notional.isFinite() || !options.notional.gt(0)) {
    throw new Error('cycle notional must be positive and finite');
  }
  for (const [name, value] of [
    ['safetyBufferBps', options.safetyBufferBps],
    ['extraSlippageBps', options.extraSlippageBps],
    ['minCandleQuoteVolumeUsd', options.minCandleQuoteVolumeUsd],
    ['minProfitUsd', options.minProfitUsd],
    ['entryThresholdBps', options.entryThresholdBps],
    ['recoveryMinNetBps', options.recoveryMinNetBps],
    ['minCycleNetBps', options.minCycleNetBps],
  ] as const) {
    if (!value.isFinite()) throw new Error(`${name} must be finite`);
  }
  if (options.minCandleQuoteVolumeUsd.lt(0) || options.minProfitUsd.lt(0)) {
    throw new Error('cycle volume and profit floors must be non-negative');
  }
  if (options.entryThresholdBps.lt(0)) {
    throw new Error('cycle entry threshold must be non-negative');
  }
  if (options.minCycleNetBps.lt(0)) {
    throw new Error('cycle minimum net edge must be non-negative');
  }
}

function candleMap(candles: readonly OhlcvCandle[]): Map<number, OhlcvCandle> {
  const result = new Map<number, OhlcvCandle>();
  for (const candle of candles) {
    if (!Number.isFinite(candle.timestamp) || candle.timestamp <= 0) continue;
    if (
      !candle.open.isFinite() ||
      !candle.close.isFinite() ||
      !candle.open.gt(0) ||
      !candle.close.gt(0)
    ) {
      continue;
    }
    result.set(candle.timestamp, candle);
  }
  return result;
}

function quoteTurnover(candle: OhlcvCandle): Decimal {
  return candle.quoteVolume ?? candle.volume.mul(candle.close);
}

function netBps(grossBps: Decimal, costBps: Decimal): Decimal {
  return grossBps.minus(costBps);
}

function percentile(values: readonly Decimal[], percentileValue: number): Decimal | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((left, right) => left.comparedTo(right));
  const index = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((percentileValue / 100) * sorted.length) - 1),
  );
  return sorted[index];
}

function numberPercentile(values: readonly number[], percentileValue: number): number | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((left, right) => left - right);
  const index = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((percentileValue / 100) * sorted.length) - 1),
  );
  return sorted[index];
}

function opportunityAt(input: {
  timestamp: number;
  buyVenue: string;
  sellVenue: string;
  timeframeMs: number;
  buy: Map<number, OhlcvCandle>;
  sell: Map<number, OhlcvCandle>;
  buyFeeBps: Decimal;
  sellFeeBps: Decimal;
  extraSlippageBps: Decimal;
  safetyBufferBps: Decimal;
  minCandleQuoteVolumeUsd: Decimal;
}): CycleOpportunity | undefined {
  const executionAt = input.timestamp + input.timeframeMs;
  const signalBuy = input.buy.get(input.timestamp);
  const signalSell = input.sell.get(input.timestamp);
  const executionBuy = input.buy.get(executionAt);
  const executionSell = input.sell.get(executionAt);
  if (!signalBuy || !signalSell || !executionBuy || !executionSell) return undefined;

  const executableQuoteUsd = Decimal.min(
    quoteTurnover(signalBuy),
    quoteTurnover(signalSell),
    quoteTurnover(executionBuy),
    quoteTurnover(executionSell),
  );
  if (executableQuoteUsd.lt(input.minCandleQuoteVolumeUsd)) return undefined;

  const costBps = input.buyFeeBps
    .plus(input.sellFeeBps)
    .plus(input.extraSlippageBps)
    .plus(input.safetyBufferBps);
  const signalGrossBps = signalSell.close.div(signalBuy.close).minus(1).mul(10_000);
  const executionGrossBps = executionSell.open.div(executionBuy.open).minus(1).mul(10_000);
  return {
    buyVenue: input.buyVenue,
    sellVenue: input.sellVenue,
    signalAt: input.timestamp,
    executionAt,
    signalGrossBps,
    signalNetBps: netBps(signalGrossBps, costBps),
    executionGrossBps,
    executionNetBps: netBps(executionGrossBps, costBps),
    executableQuoteUsd,
  };
}

function maxDrawdown(values: readonly Decimal[]): Decimal {
  let cumulative = new Decimal(0);
  let peak = new Decimal(0);
  let worst = new Decimal(0);
  for (const value of values) {
    cumulative = cumulative.plus(value);
    if (cumulative.gt(peak)) peak = cumulative;
    const drawdown = peak.minus(cumulative);
    if (drawdown.gt(worst)) worst = drawdown;
  }
  return Decimal.max(0, worst);
}

export function analyzeCyclePair(options: CycleBacktestOptions): CyclePairResult {
  validateOptions(options);
  const [firstVenue, secondVenue] = options.venues;
  if (!firstVenue || !secondVenue) throw new Error('cycle venues are required');
  const first = candleMap(options.candlesByVenue[firstVenue] ?? []);
  const second = candleMap(options.candlesByVenue[secondVenue] ?? []);
  const venues = [firstVenue, secondVenue];
  const timestamps = [...first.keys()]
    .filter((timestamp) => second.has(timestamp))
    .sort((left, right) => left - right);
  const firstFee = options.feeBpsByVenue[firstVenue] ?? new Decimal(0);
  const secondFee = options.feeBpsByVenue[secondVenue] ?? new Decimal(0);
  const completedTrades: CompletedCycleTrade[] = [];
  const pendingTrades: PendingCycleTrade[] = [];
  let open: CycleOpportunity | undefined;
  let lastExecutionAt: number | undefined;
  let entrySignals = 0;
  let expiredEntries = 0;

  const build = (timestamp: number, buyVenue: string, sellVenue: string) =>
    opportunityAt({
      timestamp,
      buyVenue,
      sellVenue,
      timeframeMs: options.timeframeMs,
      buy: buyVenue === firstVenue ? first : second,
      sell: sellVenue === firstVenue ? first : second,
      buyFeeBps: buyVenue === firstVenue ? firstFee : secondFee,
      sellFeeBps: sellVenue === firstVenue ? firstFee : secondFee,
      extraSlippageBps: options.extraSlippageBps,
      safetyBufferBps: options.safetyBufferBps,
      minCandleQuoteVolumeUsd: options.minCandleQuoteVolumeUsd,
    });

  for (const timestamp of timestamps) {
    const executionAt = timestamp + options.timeframeMs;
    if (open && executionAt > open.executionAt + options.maxHoldMs) {
      expiredEntries += 1;
      pendingTrades.push({
        status: 'expired',
        entry: open,
        durationMs: options.maxHoldMs,
      });
      open = undefined;
      break;
    }
    if (lastExecutionAt !== undefined && executionAt <= lastExecutionAt) continue;

    if (!open) {
      const candidates = [
        build(timestamp, firstVenue, secondVenue),
        build(timestamp, secondVenue, firstVenue),
      ]
        .filter((candidate): candidate is CycleOpportunity => candidate !== undefined)
        .filter(
          (candidate) =>
            candidate.signalGrossBps.gt(0) &&
            candidate.executionNetBps.gte(options.entryThresholdBps) &&
            options.notional.mul(candidate.executionNetBps).div(10_000).gte(options.minProfitUsd),
        )
        .sort((left, right) => {
          const byNet = right.executionNetBps.comparedTo(left.executionNetBps);
          if (byNet !== 0) return byNet;
          return `${left.buyVenue}->${left.sellVenue}`.localeCompare(
            `${right.buyVenue}->${right.sellVenue}`,
          );
        });
      const entry = candidates[0];
      if (!entry) continue;
      open = entry;
      lastExecutionAt = entry.executionAt;
      entrySignals += 1;
      continue;
    }

    if (executionAt <= open.executionAt) continue;
    const recovery = build(timestamp, open.sellVenue, open.buyVenue);
    if (
      !recovery ||
      !recovery.signalGrossBps.gt(0) ||
      recovery.executionNetBps.lt(options.recoveryMinNetBps)
    ) {
      continue;
    }
    const cycleNetBps = open.executionNetBps.plus(recovery.executionNetBps);
    if (cycleNetBps.lt(options.minCycleNetBps)) continue;
    completedTrades.push({
      status: 'completed',
      entry: open,
      recovery,
      cycleNetBps,
      netPnlUsd: options.notional.mul(cycleNetBps).div(10_000),
      durationMs: recovery.executionAt - open.executionAt,
    });
    lastExecutionAt = recovery.executionAt;
    open = undefined;
  }

  if (open) {
    const lastTimestamp = timestamps.at(-1);
    const endAt =
      lastTimestamp === undefined ? open.executionAt : lastTimestamp + options.timeframeMs;
    pendingTrades.push({
      status: 'open',
      entry: open,
      durationMs: Math.max(0, Math.min(endAt - open.executionAt, options.maxHoldMs)),
    });
  }

  const netValues = completedTrades.map((trade) => trade.cycleNetBps);
  const durationValues = completedTrades.map((trade) => trade.durationMs);
  const pnlValues = completedTrades.map((trade) => trade.netPnlUsd);
  const totalNetPnlUsd = pnlValues.reduce((total, value) => total.plus(value), new Decimal(0));
  const firstEntryAt = [
    ...completedTrades.map((trade) => trade.entry.executionAt),
    ...pendingTrades.map((trade) => trade.entry.executionAt),
  ].sort((left, right) => left - right)[0];
  const lastRecoveryAt = completedTrades
    .map((trade) => trade.recovery.executionAt)
    .sort((left, right) => left - right)
    .at(-1);
  const observedMs =
    timestamps.length === 0
      ? 0
      : Math.max(0, timestamps.at(-1)! - timestamps[0]! + options.timeframeMs);
  const cyclesPerDay =
    observedMs > 0
      ? new Decimal(completedTrades.length).mul(86_400_000).div(observedMs)
      : new Decimal(0);
  const completionRate =
    entrySignals > 0 ? new Decimal(completedTrades.length).div(entrySignals) : new Decimal(0);
  const maxInventoryExposureMs = Math.max(
    0,
    ...completedTrades.map((trade) => trade.durationMs),
    ...pendingTrades.map((trade) => trade.durationMs),
  );

  return {
    base: options.base,
    quote: options.quote,
    venues,
    timeframeMs: options.timeframeMs,
    notional: options.notional,
    entryThresholdBps: options.entryThresholdBps,
    recoveryMinNetBps: options.recoveryMinNetBps,
    minCycleNetBps: options.minCycleNetBps,
    alignedSamples: timestamps.length,
    observedMs,
    entrySignals,
    completedCycles: completedTrades.length,
    openEntries: pendingTrades.filter((trade) => trade.status === 'open').length,
    expiredEntries,
    completionRate,
    cyclesPerDay,
    profitableCycles: completedTrades.filter((trade) => trade.cycleNetBps.gt(0)).length,
    totalNetPnlUsd,
    maxDrawdownUsd: maxDrawdown(pnlValues),
    ...(percentile(netValues, 50) ? { medianCycleNetBps: percentile(netValues, 50)! } : {}),
    ...(percentile(netValues, 90) ? { p90CycleNetBps: percentile(netValues, 90)! } : {}),
    ...(numberPercentile(durationValues, 50) !== undefined
      ? { medianCycleDurationMs: numberPercentile(durationValues, 50)! }
      : {}),
    ...(numberPercentile(durationValues, 90) !== undefined
      ? { p90CycleDurationMs: numberPercentile(durationValues, 90)! }
      : {}),
    maxInventoryExposureMs,
    ...(firstEntryAt !== undefined ? { firstEntryAt } : {}),
    ...(lastRecoveryAt !== undefined ? { lastRecoveryAt } : {}),
    completedTrades,
    pendingTrades,
  };
}

export function rankCyclePairs(results: readonly CyclePairResult[]): CyclePairResult[] {
  return [...results].sort((left, right) => {
    if (left.completedCycles !== right.completedCycles) {
      return right.completedCycles - left.completedCycles;
    }
    const byPnl = right.totalNetPnlUsd.comparedTo(left.totalNetPnlUsd);
    if (byPnl !== 0) return byPnl;
    const byCompletion = right.completionRate.comparedTo(left.completionRate);
    if (byCompletion !== 0) return byCompletion;
    return `${left.base}/${left.quote}:${left.venues.join('-')}`.localeCompare(
      `${right.base}/${right.quote}:${right.venues.join('-')}`,
    );
  });
}

export function rankCyclePairsByProfit(results: readonly CyclePairResult[]): CyclePairResult[] {
  return [...results].sort((left, right) => {
    const byPnl = right.totalNetPnlUsd.comparedTo(left.totalNetPnlUsd);
    if (byPnl !== 0) return byPnl;
    if (left.completedCycles !== right.completedCycles) {
      return right.completedCycles - left.completedCycles;
    }
    const byCompletion = right.completionRate.comparedTo(left.completionRate);
    if (byCompletion !== 0) return byCompletion;
    return `${left.base}/${left.quote}:${left.venues.join('-')}`.localeCompare(
      `${right.base}/${right.quote}:${right.venues.join('-')}`,
    );
  });
}

export function bestCyclePair(results: readonly CyclePairResult[]): CyclePairResult | undefined {
  return rankCyclePairs(results).find((result) => result.completedCycles > 0);
}
