import { HOUR_MS, type Candle, type StrictCDataset } from './strict-c-lib.js';

export interface CostModel {
  spotFeeBps: number;
  perpFeeBps: number;
  slippageBpsPerLeg: number;
}

export interface StrategyParams {
  lookbackSettlements: number;
  entryAprPercent: number;
  exitAprPercent: number;
  minHoldHours: number;
  maxHoldHours: number;
  leverage: number;
  reserveFraction: number;
  maintenanceMarginRate: number;
  minEntryBasisBps: number;
}

export interface SizingResult {
  baseQty: number;
  spotNotional: number;
  perpNotional: number;
  margin: number;
  reserve: number;
  entryFees: number;
  totalCapitalUsed: number;
}

export interface TradeResult {
  entryTs: number;
  exitTs: number;
  baseQty: number;
  entrySpot: number;
  exitSpot: number;
  entryPerp: number;
  exitPerp: number;
  entryBasisBps: number;
  exitBasisBps: number;
  fundingPnl: number;
  spotPnl: number;
  perpPnl: number;
  fees: number;
  slippageCost: number;
  netPnl: number;
  returnBps: number;
  fundingSettlements: number;
  fundingDays: number;
  maxMarginTopUp: number;
  liquidated: boolean;
  forcedExit: boolean;
  missingFundingCandles: number;
}

export interface DailyEquityPoint {
  timestamp: number;
  equity: number;
  returnBps: number;
}

export interface BacktestMetrics {
  trades: number;
  fundingSettlements: number;
  netPnl: number;
  returnBps: number;
  fundingPnl: number;
  spotPnl: number;
  perpPnl: number;
  fees: number;
  slippageCost: number;
  maxDrawdownBps: number;
  sharpe: number | null;
  liquidations: number;
  forcedExits: number;
  missingFundingCandles: number;
  timeInMarketDays: number;
}

export interface BacktestResult {
  dataset: StrictCDataset;
  params: StrategyParams;
  costs: CostModel;
  windowStart: number;
  windowEnd: number;
  sleeveCapital: number;
  trades: TradeResult[];
  dailyEquity: DailyEquityPoint[];
  metrics: BacktestMetrics;
  skipped: Record<string, number>;
}

export interface ParameterGrid {
  lookbackSettlements: readonly number[];
  entryAprPercent: readonly number[];
  exitAprPercent: readonly number[];
  minHoldHours: readonly number[];
  maxHoldHours: readonly number[];
  minEntryBasisBps: readonly number[];
}

function floorToStep(value: number, step: number | null): number {
  if (step === null || !Number.isFinite(step) || step <= 0) return value;
  return Math.floor(value / step + 1e-12) * step;
}

function perpBaseStep(dataset: StrictCDataset): number {
  const spec = dataset.spec;
  return spec.perpAmountUnit === 'contract'
    ? spec.perpContractSize * (spec.perpAmountStep ?? 1)
    : (spec.perpAmountStep ?? 1e-12);
}

function perpBaseMinimum(dataset: StrictCDataset): number {
  const spec = dataset.spec;
  return spec.perpAmountUnit === 'contract'
    ? (spec.perpMinAmount ?? 0) * spec.perpContractSize
    : (spec.perpMinAmount ?? 0);
}

export function sizePosition(input: {
  dataset: StrictCDataset;
  spotPrice: number;
  perpPrice: number;
  capital: number;
  params: StrategyParams;
  costs: CostModel;
}): SizingResult | null {
  const { dataset, spotPrice, perpPrice, capital, params, costs } = input;
  if (!(spotPrice > 0) || !(perpPrice > 0) || !(capital > 0)) return null;
  if (!(params.leverage >= 1) || !(params.reserveFraction >= 0)) return null;
  const spotFee = costs.spotFeeBps / 10_000;
  const perpFee = costs.perpFeeBps / 10_000;
  const denominator = 1 + 1 / params.leverage + params.reserveFraction;
  let notional = (capital * 0.995) / denominator;
  const spotStep = dataset.spec.spotAmountStep;
  const perpStep = perpBaseStep(dataset);
  const spotMinAmount = dataset.spec.spotMinAmount ?? 0;
  const perpMinAmount = perpBaseMinimum(dataset);
  const spotMinCost = dataset.spec.spotMinCostUsd ?? 0;
  const perpMinCost = dataset.spec.perpMinCostUsd ?? 0;

  for (let attempt = 0; attempt < 12; attempt += 1) {
    let baseQty = notional / spotPrice;
    baseQty = floorToStep(baseQty, spotStep);
    baseQty = floorToStep(baseQty, perpStep);
    if (baseQty <= 0) return null;
    const spotNotional = baseQty * spotPrice;
    const perpNotional = baseQty * perpPrice;
    const margin = perpNotional / params.leverage;
    const reserve = spotNotional * params.reserveFraction;
    const entryFees = spotNotional * spotFee + perpNotional * perpFee;
    const totalCapitalUsed = spotNotional + margin + reserve + entryFees;
    if (
      baseQty >= spotMinAmount &&
      baseQty >= perpMinAmount &&
      spotNotional >= spotMinCost &&
      perpNotional >= perpMinCost &&
      totalCapitalUsed <= capital
    ) {
      return {
        baseQty,
        spotNotional,
        perpNotional,
        margin,
        reserve,
        entryFees,
        totalCapitalUsed,
      };
    }
    if (spotNotional < spotMinCost || perpNotional < perpMinCost) return null;
    notional *= 0.98;
  }
  return null;
}

function fundingAprPercent(rate: number, intervalHours: number): number {
  if (!Number.isFinite(rate) || !Number.isFinite(intervalHours) || intervalHours <= 0)
    return Number.NaN;
  return rate * ((365 * 24) / intervalHours) * 100;
}

function candleMap(candles: readonly Candle[]): Map<number, Candle> {
  return new Map(candles.map((candle) => [candle.timestamp, candle]));
}

function candleAtOrAfter(
  candles: Map<number, Candle>,
  timestamp: number,
  maxDelayMs: number,
): Candle | null {
  const direct = candles.get(timestamp);
  if (direct) return direct;
  for (let offset = HOUR_MS; offset <= maxDelayMs; offset += HOUR_MS) {
    const candidate = candles.get(timestamp + offset);
    if (candidate) return candidate;
  }
  return null;
}

function candlePairAtOrAfter(
  spotCandles: Map<number, Candle>,
  markCandles: Map<number, Candle>,
  timestamp: number,
  maxDelayMs: number,
): { timestamp: number; spot: Candle; mark: Candle } | null {
  for (let offset = 0; offset <= maxDelayMs; offset += HOUR_MS) {
    const candidateTs = timestamp + offset;
    const spot = spotCandles.get(candidateTs);
    const mark = markCandles.get(candidateTs);
    if (spot && mark) return { timestamp: candidateTs, spot, mark };
  }
  return null;
}

function candleAtOrBefore(candles: readonly Candle[], timestamp: number): Candle | null {
  let low = 0;
  let high = candles.length - 1;
  let best: Candle | null = null;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const candle = candles[middle];
    if (!candle) break;
    if (candle.timestamp <= timestamp) {
      best = candle;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return best;
}

function dayTimestamps(start: number, end: number): number[] {
  const first = Math.ceil(start / HOUR_MS) * HOUR_MS;
  const result: number[] = [];
  for (let timestamp = first; timestamp <= end; timestamp += 24 * HOUR_MS) result.push(timestamp);
  if (result.length === 0 || result[result.length - 1] !== end) result.push(end);
  return result;
}

function standardDeviation(values: readonly number[]): number {
  if (values.length < 2) return 0;
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
  const variance =
    values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (values.length - 1);
  return Math.sqrt(Math.max(0, variance));
}

function maxDrawdownBps(equity: readonly DailyEquityPoint[]): number {
  let peak = Number.NEGATIVE_INFINITY;
  let maxDrawdown = 0;
  for (const point of equity) {
    if (point.equity > peak) peak = point.equity;
    if (peak > 0) {
      const drawdown = ((peak - point.equity) / peak) * 10_000;
      if (drawdown > maxDrawdown) maxDrawdown = drawdown;
    }
  }
  return maxDrawdown;
}

export function runSymbolBacktest(input: {
  dataset: StrictCDataset;
  params: StrategyParams;
  costs: CostModel;
  windowStart: number;
  windowEnd: number;
  sleeveCapital: number;
}): BacktestResult {
  const { dataset, params, costs, windowStart, windowEnd, sleeveCapital } = input;
  const skipped: Record<string, number> = {};
  const mark = (reason: string) => {
    skipped[reason] = (skipped[reason] ?? 0) + 1;
  };

  const funding = dataset.funding.filter(
    (point) => point.timestamp >= windowStart - 14 * 24 * HOUR_MS && point.timestamp <= windowEnd,
  );
  const intervalHours =
    dataset.coverage.fundingIntervalHours ?? dataset.spec.perpFundingIntervalHours;
  const spotMap = candleMap(dataset.spotCandles);
  const markMap = candleMap(dataset.markCandles);
  const trades: TradeResult[] = [];
  let nextEntryAllowedTs = 0;

  if (
    intervalHours === null ||
    intervalHours <= 0 ||
    funding.length < params.lookbackSettlements + 1
  ) {
    const emptyMetrics: BacktestMetrics = {
      trades: 0,
      fundingSettlements: 0,
      netPnl: 0,
      returnBps: 0,
      fundingPnl: 0,
      spotPnl: 0,
      perpPnl: 0,
      fees: 0,
      slippageCost: 0,
      maxDrawdownBps: 0,
      sharpe: null,
      liquidations: 0,
      forcedExits: 0,
      missingFundingCandles: 0,
      timeInMarketDays: 0,
    };
    return {
      dataset,
      params,
      costs,
      windowStart,
      windowEnd,
      sleeveCapital,
      trades,
      dailyEquity: [],
      metrics: emptyMetrics,
      skipped: { insufficient_funding: 1 },
    };
  }

  for (
    let signalIndex = params.lookbackSettlements - 1;
    signalIndex < funding.length;
    signalIndex += 1
  ) {
    const signal = funding[signalIndex];
    if (!signal) continue;
    if (signal.timestamp < windowStart || signal.timestamp > windowEnd) continue;
    const trailing = funding.slice(signalIndex - params.lookbackSettlements + 1, signalIndex + 1);
    if (trailing.length < params.lookbackSettlements) continue;
    const meanRate = trailing.reduce((sum, point) => sum + point.rate, 0) / trailing.length;
    const trailingApr = fundingAprPercent(meanRate, intervalHours);
    if (!Number.isFinite(trailingApr) || trailingApr < params.entryAprPercent) continue;

    const decisionTs = signal.timestamp + HOUR_MS;
    if (decisionTs >= windowEnd) break;
    const entryPair = candlePairAtOrAfter(spotMap, markMap, decisionTs, 4 * HOUR_MS);
    if (!entryPair) {
      mark('missing_entry_candle');
      continue;
    }
    const entrySpotCandle = entryPair.spot;
    const entryMarkCandle = entryPair.mark;
    const entryTs = entryPair.timestamp;
    if (entryTs >= windowEnd) break;
    if (entryTs < nextEntryAllowedTs) continue;
    const entrySpot = entrySpotCandle.open * (1 + costs.slippageBpsPerLeg / 10_000);
    const entryPerp = entryMarkCandle.open * (1 - costs.slippageBpsPerLeg / 10_000);
    const entryBasisBps = (entryPerp / entrySpot - 1) * 10_000;
    if (entryBasisBps < params.minEntryBasisBps) {
      mark('entry_basis_filter');
      continue;
    }
    const sizing = sizePosition({
      dataset,
      spotPrice: entrySpot,
      perpPrice: entryPerp,
      capital: sleeveCapital,
      params,
      costs,
    });
    if (!sizing) {
      mark('insufficient_capital_or_min_notional');
      continue;
    }

    const maxExitTs = entryTs + params.maxHoldHours * HOUR_MS;
    let exitDecisionTs: number | null = null;
    for (let index = signalIndex + 1; index < funding.length; index += 1) {
      const settlement = funding[index];
      if (!settlement) continue;
      if (settlement.timestamp > maxExitTs) {
        exitDecisionTs = maxExitTs;
        break;
      }
      if (settlement.timestamp < entryTs + params.minHoldHours * HOUR_MS) continue;
      const settlementApr = fundingAprPercent(settlement.rate, intervalHours);
      if (settlementApr < params.exitAprPercent) {
        exitDecisionTs = settlement.timestamp + HOUR_MS;
        break;
      }
    }
    if (exitDecisionTs === null) exitDecisionTs = Math.min(maxExitTs, windowEnd);
    if (exitDecisionTs <= entryTs) continue;

    const exitPair = candlePairAtOrAfter(spotMap, markMap, exitDecisionTs, 4 * HOUR_MS);
    if (!exitPair) {
      mark('missing_exit_candle');
      continue;
    }
    let exitSpotCandle = exitPair.spot;
    let exitMarkCandle = exitPair.mark;
    let exitTs = exitPair.timestamp;
    let liquidated = false;
    let forcedExit = false;
    let maxMarginTopUp = 0;
    let margin = sizing.margin;
    let reserve = sizing.reserve;
    const markCandlesBetween = dataset.markCandles.filter(
      (candle) => candle.timestamp >= entryTs && candle.timestamp <= exitTs,
    );
    for (const candle of markCandlesBetween) {
      const worstPrice = candle.high;
      const unrealized = (entryPerp - worstPrice) * sizing.baseQty;
      const equity = margin + unrealized;
      const maintenance = worstPrice * sizing.baseQty * params.maintenanceMarginRate;
      if (equity < maintenance) {
        const topUp = maintenance - equity + sizing.perpNotional * 0.001;
        if (reserve >= topUp) {
          reserve -= topUp;
          margin += topUp;
          maxMarginTopUp = Math.max(maxMarginTopUp, topUp);
        } else {
          liquidated = true;
          exitTs = candle.timestamp;
          const liquidationSpot =
            spotMap.get(exitTs) ?? candleAtOrBefore(dataset.spotCandles, exitTs);
          const liquidationMark = markMap.get(exitTs) ?? candle;
          if (liquidationSpot && liquidationMark) {
            exitSpotCandle = liquidationSpot;
            exitMarkCandle = liquidationMark;
          }
          break;
        }
      }
    }
    if (!exitSpotCandle || !exitMarkCandle) {
      mark('missing_liquidation_candle');
      continue;
    }
    if (exitTs > windowEnd) {
      exitTs = windowEnd;
      forcedExit = true;
      const lastSpot = spotMap.get(exitTs) ?? candleAtOrBefore(dataset.spotCandles, exitTs);
      const lastMark = markMap.get(exitTs) ?? candleAtOrBefore(dataset.markCandles, exitTs);
      if (!lastSpot || !lastMark) {
        mark('missing_window_end_candle');
        continue;
      }
      exitSpotCandle = lastSpot;
      exitMarkCandle = lastMark;
    }

    const exitSpot = exitSpotCandle.open * (1 - costs.slippageBpsPerLeg / 10_000);
    const exitPerp = exitMarkCandle.open * (1 + costs.slippageBpsPerLeg / 10_000);
    const exitBasisBps = (exitPerp / exitSpot - 1) * 10_000;
    let fundingPnl = 0;
    let fundingSettlements = 0;
    let missingFundingCandles = 0;
    for (const settlement of funding) {
      if (settlement.timestamp <= entryTs || settlement.timestamp > exitTs) continue;
      const fundingCandle = markMap.get(settlement.timestamp);
      if (!fundingCandle) {
        missingFundingCandles += 1;
        continue;
      }
      fundingPnl += settlement.rate * sizing.baseQty * fundingCandle.open;
      fundingSettlements += 1;
    }

    const spotPnl = (exitSpot - entrySpot) * sizing.baseQty;
    const perpPnl = (entryPerp - exitPerp) * sizing.baseQty;
    const spotEntryFee = sizing.spotNotional * (costs.spotFeeBps / 10_000);
    const spotExitFee = exitSpot * sizing.baseQty * (costs.spotFeeBps / 10_000);
    const perpEntryFee = sizing.perpNotional * (costs.perpFeeBps / 10_000);
    const perpExitFee = exitPerp * sizing.baseQty * (costs.perpFeeBps / 10_000);
    const fees = spotEntryFee + spotExitFee + perpEntryFee + perpExitFee;
    const liquidationPenalty = liquidated ? exitPerp * sizing.baseQty * 0.005 : 0;
    const slippageCost =
      (entrySpot - entrySpotCandle.open) * sizing.baseQty +
      (entryMarkCandle.open - entryPerp) * sizing.baseQty +
      (exitSpotCandle.open - exitSpot) * sizing.baseQty +
      (exitPerp - exitMarkCandle.open) * sizing.baseQty;
    const netPnl = spotPnl + perpPnl + fundingPnl - fees - liquidationPenalty;
    const fundingDays = (exitTs - entryTs) / (24 * HOUR_MS);
    trades.push({
      entryTs,
      exitTs,
      baseQty: sizing.baseQty,
      entrySpot,
      exitSpot,
      entryPerp,
      exitPerp,
      entryBasisBps,
      exitBasisBps,
      fundingPnl,
      spotPnl,
      perpPnl,
      fees,
      slippageCost,
      netPnl,
      returnBps: (netPnl / sleeveCapital) * 10_000,
      fundingSettlements,
      fundingDays,
      maxMarginTopUp,
      liquidated,
      forcedExit,
      missingFundingCandles,
    });
    nextEntryAllowedTs = exitTs + HOUR_MS;
  }

  const dailyTimestamps = dayTimestamps(windowStart, windowEnd);
  const dailyEquity: DailyEquityPoint[] = dailyTimestamps.map((timestamp) => {
    let equity = sleeveCapital;
    for (const trade of trades) {
      if (trade.entryTs > timestamp) continue;
      if (trade.exitTs <= timestamp) {
        equity += trade.netPnl;
        continue;
      }
      const spotCandle = spotMap.get(timestamp);
      const markCandle = markMap.get(timestamp);
      if (!spotCandle || !markCandle) continue;
      const fundingSoFar = dataset.funding
        .filter((point) => point.timestamp > trade.entryTs && point.timestamp <= timestamp)
        .reduce((sum, point) => {
          const fundingCandle = markMap.get(point.timestamp);
          return fundingCandle ? sum + point.rate * trade.baseQty * fundingCandle.open : sum;
        }, 0);
      const entryFees =
        trade.entrySpot * trade.baseQty * (costs.spotFeeBps / 10_000) +
        trade.entryPerp * trade.baseQty * (costs.perpFeeBps / 10_000);
      equity +=
        (spotCandle.close - trade.entrySpot) * trade.baseQty +
        (trade.entryPerp - markCandle.close) * trade.baseQty +
        fundingSoFar -
        entryFees;
    }
    return { timestamp, equity, returnBps: (equity / sleeveCapital - 1) * 10_000 };
  });

  const netPnl = trades.reduce((sum, trade) => sum + trade.netPnl, 0);
  const fundingPnl = trades.reduce((sum, trade) => sum + trade.fundingPnl, 0);
  const spotPnl = trades.reduce((sum, trade) => sum + trade.spotPnl, 0);
  const perpPnl = trades.reduce((sum, trade) => sum + trade.perpPnl, 0);
  const fees = trades.reduce((sum, trade) => sum + trade.fees, 0);
  const slippageCost = trades.reduce((sum, trade) => sum + trade.slippageCost, 0);
  const dailyReturns = dailyEquity.slice(1).map((point, index) => {
    const previous = dailyEquity[index]?.equity ?? sleeveCapital;
    return previous > 0 ? point.equity / previous - 1 : 0;
  });
  const std = standardDeviation(dailyReturns);
  const mean =
    dailyReturns.length > 0
      ? dailyReturns.reduce((sum, value) => sum + value, 0) / dailyReturns.length
      : 0;
  const metrics: BacktestMetrics = {
    trades: trades.length,
    fundingSettlements: trades.reduce((sum, trade) => sum + trade.fundingSettlements, 0),
    netPnl,
    returnBps: (netPnl / sleeveCapital) * 10_000,
    fundingPnl,
    spotPnl,
    perpPnl,
    fees,
    slippageCost,
    maxDrawdownBps: maxDrawdownBps(dailyEquity),
    sharpe: std > 0 ? (mean / std) * Math.sqrt(365) : null,
    liquidations: trades.filter((trade) => trade.liquidated).length,
    forcedExits: trades.filter((trade) => trade.forcedExit).length,
    missingFundingCandles: trades.reduce((sum, trade) => sum + trade.missingFundingCandles, 0),
    timeInMarketDays: trades.reduce((sum, trade) => sum + trade.fundingDays, 0),
  };
  return {
    dataset,
    params,
    costs,
    windowStart,
    windowEnd,
    sleeveCapital,
    trades,
    dailyEquity,
    metrics,
    skipped,
  };
}

export function parameterCombinations(grid: ParameterGrid): StrategyParams[] {
  const combos: StrategyParams[] = [];
  for (const lookbackSettlements of grid.lookbackSettlements) {
    for (const entryAprPercent of grid.entryAprPercent) {
      for (const exitAprPercent of grid.exitAprPercent) {
        for (const minHoldHours of grid.minHoldHours) {
          for (const maxHoldHours of grid.maxHoldHours) {
            if (maxHoldHours < minHoldHours) continue;
            for (const minEntryBasisBps of grid.minEntryBasisBps) {
              combos.push({
                lookbackSettlements,
                entryAprPercent,
                exitAprPercent,
                minHoldHours,
                maxHoldHours,
                leverage: 1,
                reserveFraction: 0.3,
                maintenanceMarginRate: 0.01,
                minEntryBasisBps,
              });
            }
          }
        }
      }
    }
  }
  return combos;
}

export function selectBestParams(input: {
  dataset: StrictCDataset;
  costs: CostModel;
  windowStart: number;
  windowEnd: number;
  sleeveCapital: number;
  grid: ParameterGrid;
  minTrades: number;
  minFundingSettlements: number;
}): { result: BacktestResult; params: StrategyParams } | null {
  let best: { result: BacktestResult; params: StrategyParams } | null = null;
  for (const params of parameterCombinations(input.grid)) {
    const result = runSymbolBacktest({
      dataset: input.dataset,
      params,
      costs: input.costs,
      windowStart: input.windowStart,
      windowEnd: input.windowEnd,
      sleeveCapital: input.sleeveCapital,
    });
    if (result.metrics.trades < input.minTrades) continue;
    if (result.metrics.fundingSettlements < input.minFundingSettlements) continue;
    if (!(result.metrics.netPnl > 0)) continue;
    if (!best || result.metrics.netPnl > best.result.metrics.netPnl) {
      best = { result, params };
    }
  }
  return best;
}
