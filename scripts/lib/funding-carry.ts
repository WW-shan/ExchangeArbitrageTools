import { Decimal } from '@arb/core';

export const HOUR_MS = 3_600_000;
export const DAY_MS = 86_400_000;

const ZERO = new Decimal(0);
const ONE = new Decimal(1);
const TEN_THOUSAND = new Decimal(10_000);
const HOURS_PER_YEAR = new Decimal(8_760);
const DUST = new Decimal('1e-18');

type DecimalValue = Decimal.Value;

export interface FundingCarryCandle {
  timestamp: number;
  open: DecimalValue;
  high: DecimalValue;
  low: DecimalValue;
  close: DecimalValue;
  volume?: DecimalValue;
}

export interface FundingCarryFundingPoint {
  timestamp: number;
  rate: DecimalValue;
  source?: string;
}

export interface FundingCarryMarketSpec {
  venue?: string;
  base?: string;
  spotSymbol?: string;
  perpSymbol?: string;
  spotTakerBps: DecimalValue;
  perpTakerBps: DecimalValue;
  spotMakerBps?: DecimalValue;
  perpMakerBps?: DecimalValue;
  spotAmountStep?: DecimalValue | null;
  spotMinAmount?: DecimalValue | null;
  spotMinCostUsd?: DecimalValue | null;
  perpAmountStep?: DecimalValue | null;
  perpMinAmount?: DecimalValue | null;
  perpMinCostUsd?: DecimalValue | null;
  perpAmountUnit?: 'contract' | 'base';
  perpContractSize?: DecimalValue | null;
  perpMaxLeverage?: DecimalValue | null;
  perpFundingIntervalHours?: DecimalValue | null;
  // Maintenance margin rate from the venue's risk-limit tier for this market.
  // When set, backtest callers use this instead of the grid's default 0.01.
  maintenanceMarginRate?: DecimalValue | null;
}

export interface FundingCarryDataset {
  venue?: string;
  base: string;
  spec: FundingCarryMarketSpec;
  funding: readonly FundingCarryFundingPoint[];
  spotCandles: readonly FundingCarryCandle[];
  markCandles: readonly FundingCarryCandle[];
  coverage?: unknown;
  warnings?: readonly string[];
}

export interface ResolvedFundingCarrySpec {
  venue: string;
  base: string;
  spotTakerBps: Decimal;
  perpTakerBps: Decimal;
  spotAmountStep: Decimal | null;
  spotMinAmount: Decimal;
  spotMinCostUsd: Decimal;
  perpAmountStep: Decimal | null;
  perpAmountBaseStep: Decimal | null;
  perpMinAmountBase: Decimal;
  perpMinCostUsd: Decimal;
  perpAmountUnit: 'contract' | 'base';
  perpContractSize: Decimal;
  perpMaxLeverage: Decimal | null;
  perpFundingIntervalHours: Decimal | null;
  maintenanceMarginRate: Decimal | null;
}

export interface PreparedFundingCarryCandle {
  timestamp: number;
  open: Decimal;
  high: Decimal;
  low: Decimal;
  close: Decimal;
  volume: Decimal;
}

export interface NormalizedFundingPoint {
  rawTimestamp: number;
  timestamp: number;
  rate: Decimal;
  gapHours: Decimal | null;
}

export interface FundingTimestampAudit {
  rawRows: number;
  normalizedRows: number;
  duplicateRows: number;
  conflictingRows: number;
  jitterRows: number;
  maxJitterMs: number;
  irregularGapRows: number;
  declaredIntervalHours: Decimal | null;
  observedIntervalHours: Decimal | null;
  intervals: Array<{ hours: string; count: number }>;
}

export interface PreparedFundingCarryDataset {
  dataset: FundingCarryDataset;
  spec: ResolvedFundingCarrySpec;
  funding: NormalizedFundingPoint[];
  fundingAudit: FundingTimestampAudit;
  fundingValid: boolean;
  spotCandles: PreparedFundingCarryCandle[];
  markCandles: PreparedFundingCarryCandle[];
  spotByTimestamp: Map<number, PreparedFundingCarryCandle>;
  markByTimestamp: Map<number, PreparedFundingCarryCandle>;
  issues: string[];
  contractUnitIssues: string[];
  annualizedTrailingApr: (endIndex: number, lookback: DecimalValue) => Decimal | null;
}

export interface FundingCarryParams {
  lookbackSettlements: number;
  entryAprPercent: DecimalValue;
  exitAprPercent: DecimalValue;
  minHoldHours: DecimalValue;
  maxHoldHours: DecimalValue;
  minEntryBasisBps: DecimalValue;
  leverage: DecimalValue;
  reserveFraction: DecimalValue;
  maintenanceMarginRate: DecimalValue;
}

export interface FundingCarryParameterGrid {
  lookbackSettlements: readonly number[];
  entryAprPercent: readonly DecimalValue[];
  exitAprPercent: readonly DecimalValue[];
  minHoldHours: readonly DecimalValue[];
  maxHoldHours: readonly DecimalValue[];
  minEntryBasisBps: readonly DecimalValue[];
  // Per-base maintenance margin rates sourced from exchange risk-limit tiers.
  // Defaults to ['0.01'] when omitted for backward compatibility.
  maintenanceMarginRates?: readonly DecimalValue[];
}

export interface FundingCarryCostModel {
  spotFeeBps: DecimalValue;
  perpTakerBps: DecimalValue;
  perpFeeBps: DecimalValue;
  slippageBpsPerLeg: DecimalValue;
  regime: 'PUBLIC_CCXT' | 'ACCOUNT_ASSUMPTION' | 'CUSTOM';
}

export interface FundingCarrySizing {
  baseQty: Decimal;
  perpContracts: Decimal | null;
  spotNotional: Decimal;
  perpNotional: Decimal;
  margin: Decimal;
  reserve: Decimal;
  entryFees: Decimal;
  totalCapitalUsed: Decimal;
}

export interface FundingCarryBookLevel {
  price: DecimalValue;
  amount: DecimalValue;
}

export interface FundingCarryBook {
  timestamp: number;
  bids: readonly FundingCarryBookLevel[];
  asks: readonly FundingCarryBookLevel[];
}

export interface FundingCarryDepthFill {
  filledBase: Decimal;
  quote: Decimal;
  averagePrice: Decimal | null;
  complete: boolean;
  worstPrice: Decimal | null;
}

export interface FundingCarryFourLegResult {
  entrySpot: FundingCarryDepthFill;
  entryPerp: FundingCarryDepthFill;
  exitSpot: FundingCarryDepthFill;
  exitPerp: FundingCarryDepthFill;
  fees: Decimal;
  netPnl: Decimal;
  complete: boolean;
  failure: string | null;
}

export type FundingCarryExitReason = 'signal' | 'max_hold' | 'window_end' | 'liquidation';

export interface FundingCarryTradeResult {
  entryTs: number;
  exitTs: number;
  baseQty: Decimal;
  perpContracts: Decimal | null;
  entrySpot: Decimal;
  exitSpot: Decimal;
  entryPerp: Decimal;
  exitPerp: Decimal;
  entryBasisBps: Decimal;
  exitBasisBps: Decimal;
  fundingPnl: Decimal;
  spotPnl: Decimal;
  perpPnl: Decimal;
  fees: Decimal;
  slippageCost: Decimal;
  liquidationPenalty: Decimal;
  netPnl: Decimal;
  returnBps: Decimal;
  buyHoldPnl: Decimal;
  netVsBuyHold: Decimal;
  fundingSettlements: number;
  missingFundingMarks: number;
  fundingDays: Decimal;
  maxMarginTopUp: Decimal;
  liquidated: boolean;
  forcedExit: boolean;
  exitReason: FundingCarryExitReason;
  valuationUnknown: boolean;
  fillEvidence: 'CANDLE_OPEN' | 'DEPTH';
  depthVerified: boolean;
  residualSpotQty: Decimal;
  residualPerpQty: Decimal;
}

export interface FundingCarryEquityPoint {
  timestamp: number;
  equity: Decimal;
  returnBps: Decimal;
  drawdownBps: Decimal;
  buyHoldEquity: Decimal;
  buyHoldReturnBps: Decimal;
}

export interface FundingCarryMetrics {
  trades: number;
  fundingSettlements: number;
  netPnl: Decimal;
  returnBps: Decimal;
  fundingPnl: Decimal;
  spotPnl: Decimal;
  perpPnl: Decimal;
  fees: Decimal;
  slippageCost: Decimal;
  buyHoldPnl: Decimal;
  netVsBuyHold: Decimal;
  maxDrawdownBps: Decimal;
  sharpe: number | null;
  liquidations: number;
  forcedExits: number;
  missingFundingMarks: number;
  unknownValuationPoints: number;
  negativeCashEvents: number;
  terminalLiquidationComplete: boolean;
  residualSpotQty: Decimal;
  residualPerpQty: Decimal;
  finalEquity: Decimal;
  timeInMarketDays: Decimal;
  averageHoldHours: Decimal | null;
  winRate: number | null;
}

export interface FundingCarryRunResult {
  dataset: FundingCarryDataset;
  prepared: PreparedFundingCarryDataset;
  params: FundingCarryParams;
  costs: FundingCarryCostModel;
  windowStart: number;
  windowEnd: number;
  sleeveCapital: Decimal;
  trades: FundingCarryTradeResult[];
  equityCurve: FundingCarryEquityPoint[];
  metrics: FundingCarryMetrics;
  skipped: Record<string, number>;
  dataIssues: string[];
}

export interface FundingCarryAssessmentInput {
  trainMetrics: FundingCarryMetrics;
  testMetrics: FundingCarryMetrics;
  continuousMetrics: FundingCarryMetrics;
  minTradesPerSplit: number;
  minFundingSettlementsPerSplit: number;
  fundingTimestampsValid: boolean;
  contractUnitsVerified: boolean;
  depthVerified: boolean;
  privateFeesVerified: boolean;
  forwardValidated: boolean;
}

export interface FundingCarryAssessment {
  strictPass: boolean;
  researchPass: boolean;
  checks: Record<string, boolean>;
  reasons: string[];
}

export const DEFAULT_FUNDING_CARRY_GRID: FundingCarryParameterGrid = {
  lookbackSettlements: [1, 3, 7, 14],
  entryAprPercent: ['0', '10', '20', '40'],
  exitAprPercent: ['-100', '0', '5'],
  minHoldHours: ['0', '4', '24', '72', '168'],
  maxHoldHours: ['24', '72', '168', '336', '720'],
  minEntryBasisBps: ['-100', '0', '20', '40'],
};

export function dec(value: DecimalValue): Decimal {
  if (value === '') throw new Error('empty numeric value');
  const result = value instanceof Decimal ? value : new Decimal(value);
  if (!result.isFinite()) throw new Error(`non-finite numeric value: ${String(value)}`);
  return result;
}

function decOrZero(value: DecimalValue | null | undefined): Decimal {
  return value === null || value === undefined ? ZERO : dec(value);
}

function decOrNull(value: DecimalValue | null | undefined): Decimal | null {
  return value === null || value === undefined ? null : dec(value);
}

function positiveOrNull(value: DecimalValue | null | undefined): Decimal | null {
  const parsed = decOrNull(value);
  return parsed !== null && parsed.gt(0) ? parsed : null;
}

function clampDust(value: Decimal): Decimal {
  return value.abs().lt(DUST) ? ZERO : value;
}

function medianDecimal(values: readonly Decimal[]): Decimal | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((left, right) => left.cmp(right));
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[middle] ?? null;
  const left = sorted[middle - 1];
  const right = sorted[middle];
  return left && right ? left.plus(right).div(2) : null;
}

export function jsonSafe(value: unknown): unknown {
  if (value instanceof Decimal) return value.toFixed();
  if (Array.isArray(value)) return value.map(jsonSafe);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, entry]) => [
        key,
        jsonSafe(entry),
      ]),
    );
  }
  return value;
}

export function normalizeFundingSettlements(
  funding: readonly FundingCarryFundingPoint[],
  declaredIntervalHours?: DecimalValue | null,
): {
  points: NormalizedFundingPoint[];
  audit: FundingTimestampAudit;
  valid: boolean;
  issues: string[];
} {
  const issues: string[] = [];
  const declared = positiveOrNull(declaredIntervalHours);
  const rawRows = funding.length;
  const sorted = [...funding].sort((left, right) => left.timestamp - right.timestamp);
  if (
    funding.some((point, index) => index > 0 && point.timestamp < funding[index - 1]!.timestamp)
  ) {
    issues.push('funding_rows_unsorted');
  }

  let jitterRows = 0;
  let maxJitterMs = 0;
  let duplicateRows = 0;
  let conflictingRows = 0;
  const byTimestamp = new Map<number, { rate: Decimal; rawTimestamp: number }>();

  for (const point of sorted) {
    if (!Number.isFinite(point.timestamp) || point.timestamp <= 0) {
      issues.push('funding_timestamp_invalid');
      continue;
    }
    const rate = dec(point.rate);
    const normalized = Math.round(point.timestamp / 60_000) * 60_000;
    const jitter = Math.abs(point.timestamp - normalized);
    if (jitter > 0) {
      jitterRows += 1;
      if (jitter > maxJitterMs) maxJitterMs = jitter;
    }
    const existing = byTimestamp.get(normalized);
    if (existing) {
      if (existing.rate.eq(rate)) {
        duplicateRows += 1;
      } else {
        conflictingRows += 1;
        issues.push('funding_settlement_conflict');
      }
      continue;
    }
    byTimestamp.set(normalized, { rate, rawTimestamp: point.timestamp });
  }

  const points: NormalizedFundingPoint[] = [];
  const sortedTimestamps = [...byTimestamp.keys()].sort((left, right) => left - right);
  let previous: NormalizedFundingPoint | null = null;
  const intervals: Decimal[] = [];
  let irregularGapRows = 0;
  for (const timestamp of sortedTimestamps) {
    const entry = byTimestamp.get(timestamp)!;
    const gapHours = previous ? new Decimal(timestamp - previous.timestamp).div(HOUR_MS) : null;
    const point: NormalizedFundingPoint = {
      rawTimestamp: entry.rawTimestamp,
      timestamp,
      rate: entry.rate,
      gapHours,
    };
    points.push(point);
    if (gapHours !== null && gapHours.gt(0)) {
      intervals.push(gapHours);
      if (declared !== null) {
        const ratio = gapHours.div(declared);
        const nearest = ratio.toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
        const tolerance = Decimal.max(new Decimal('0.01'), nearest.abs().mul('0.02'));
        if (ratio.lt('0.5') || ratio.minus(nearest).abs().gt(tolerance)) irregularGapRows += 1;
      }
    }
    previous = point;
  }

  if (points.length < 2) issues.push('funding_rows_too_few');
  const observedIntervalHours = medianDecimal(intervals);
  const intervalBuckets = new Map<string, number>();
  for (const interval of intervals) {
    const key = interval.toDecimalPlaces(4, Decimal.ROUND_HALF_EVEN).toFixed();
    intervalBuckets.set(key, (intervalBuckets.get(key) ?? 0) + 1);
  }
  const audit: FundingTimestampAudit = {
    rawRows,
    normalizedRows: points.length,
    duplicateRows,
    conflictingRows,
    jitterRows,
    maxJitterMs,
    irregularGapRows,
    declaredIntervalHours: declared,
    observedIntervalHours,
    intervals: [...intervalBuckets.entries()]
      .sort((left, right) => right[1] - left[1])
      .map(([hours, count]) => ({ hours, count })),
  };
  return {
    points,
    audit,
    valid:
      conflictingRows === 0 && points.length >= 2 && !issues.includes('funding_timestamp_invalid'),
    issues: [...new Set(issues)],
  };
}

function resolveSpec(
  base: FundingCarryMarketSpec,
  spotAmountStepOverride: DecimalValue | null | undefined,
): ResolvedFundingCarrySpec {
  const unit = base.perpAmountUnit ?? 'base';
  const contractSize = positiveOrNull(base.perpContractSize) ?? ONE;
  const perpAmountStep = positiveOrNull(base.perpAmountStep);
  return {
    venue: String(base.venue ?? ''),
    base: String(base.base ?? ''),
    spotTakerBps: dec(base.spotTakerBps),
    perpTakerBps: dec(base.perpTakerBps),
    spotAmountStep: positiveOrNull(spotAmountStepOverride ?? base.spotAmountStep),
    spotMinAmount: decOrZero(base.spotMinAmount),
    spotMinCostUsd: decOrZero(base.spotMinCostUsd),
    perpAmountStep,
    perpAmountBaseStep:
      unit === 'contract' ? (perpAmountStep?.mul(contractSize) ?? null) : perpAmountStep,
    perpMinAmountBase:
      unit === 'contract'
        ? decOrZero(base.perpMinAmount).mul(contractSize)
        : decOrZero(base.perpMinAmount),
    perpMinCostUsd: decOrZero(base.perpMinCostUsd),
    perpAmountUnit: unit,
    perpContractSize: contractSize,
    perpMaxLeverage: positiveOrNull(base.perpMaxLeverage),
    perpFundingIntervalHours: positiveOrNull(base.perpFundingIntervalHours),
    maintenanceMarginRate: positiveOrNull(base.maintenanceMarginRate),
  };
}

function prepareCandles(
  candles: readonly FundingCarryCandle[],
  label: 'spot' | 'mark',
): { candles: PreparedFundingCarryCandle[]; issues: string[] } {
  const issues: string[] = [];
  const map = new Map<number, PreparedFundingCarryCandle>();
  for (const candle of candles) {
    if (!Number.isFinite(candle.timestamp) || candle.timestamp <= 0) {
      issues.push(`${label}_candle_timestamp_invalid`);
      continue;
    }
    const open = dec(candle.open);
    const high = dec(candle.high);
    const low = dec(candle.low);
    const close = dec(candle.close);
    if (open.lte(0) || high.lte(0) || low.lte(0) || close.lte(0)) {
      issues.push(`${label}_candle_price_invalid`);
      continue;
    }
    if (high.lt(low) || high.lt(open) || high.lt(close) || low.gt(open) || low.gt(close)) {
      issues.push(`${label}_candle_ohlc_invalid`);
      continue;
    }
    if (map.has(candle.timestamp)) issues.push(`${label}_candle_duplicate_timestamp`);
    map.set(candle.timestamp, {
      timestamp: candle.timestamp,
      open,
      high,
      low,
      close,
      volume: decOrZero(candle.volume),
    });
  }
  if (map.size < 2) issues.push(`${label}_candles_too_few`);
  return {
    candles: [...map.values()].sort((left, right) => left.timestamp - right.timestamp),
    issues: [...new Set(issues)],
  };
}

function contractUnitIssues(spec: ResolvedFundingCarrySpec): string[] {
  const issues: string[] = [];
  if (spec.spotAmountStep === null && spec.spotMinAmount.gt(0)) {
    issues.push('spot_amount_step_unknown');
  }
  if (spec.spotAmountStep !== null && spec.spotMinAmount.gt(0)) {
    const ratio = spec.spotAmountStep.div(spec.spotMinAmount);
    if (ratio.gt('10000')) issues.push('spot_amount_step_inconsistent');
  }
  if (spec.perpAmountUnit === 'contract') {
    if (spec.perpAmountStep === null) issues.push('perp_contract_step_unknown');
    if (!spec.perpContractSize.gt(0)) issues.push('perp_contract_size_unknown');
  } else if (spec.perpAmountStep === null) {
    issues.push('perp_amount_step_unknown');
  }
  return issues;
}

export function prepareFundingCarryDataset(
  dataset: FundingCarryDataset,
  options: { spotAmountStepOverride?: DecimalValue | null } = {},
): PreparedFundingCarryDataset {
  const spec = resolveSpec(dataset.spec, options.spotAmountStepOverride);
  const normalized = normalizeFundingSettlements(dataset.funding, spec.perpFundingIntervalHours);
  const spot = prepareCandles(dataset.spotCandles, 'spot');
  const mark = prepareCandles(dataset.markCandles, 'mark');
  const unitIssues = contractUnitIssues(spec);
  const issues = [...normalized.issues, ...spot.issues, ...mark.issues, ...unitIssues];
  const observed = normalized.audit.observedIntervalHours;
  const fallbackInterval = spec.perpFundingIntervalHours ?? observed;

  const annualizedTrailingApr = (endIndex: number, lookbackValue: DecimalValue): Decimal | null => {
    const lookbackNumber =
      typeof lookbackValue === 'number' ? lookbackValue : Number(dec(lookbackValue).toNumber());
    if (!Number.isInteger(lookbackNumber) || lookbackNumber <= 0) return null;
    if (endIndex < lookbackNumber - 1 || endIndex >= normalized.points.length) return null;
    const startIndex = endIndex - lookbackNumber + 1;
    const end = normalized.points[endIndex]!;
    let elapsedHours: Decimal | null = null;
    if (startIndex > 0) {
      const anchor = normalized.points[startIndex - 1]!;
      elapsedHours = new Decimal(end.timestamp - anchor.timestamp).div(HOUR_MS);
    } else if (fallbackInterval !== null) {
      elapsedHours = fallbackInterval.mul(lookbackNumber);
    }
    if (elapsedHours === null || elapsedHours.lte(0)) return null;
    let sum = ZERO;
    for (let index = startIndex; index <= endIndex; index += 1) {
      sum = sum.plus(normalized.points[index]!.rate);
    }
    return sum.div(elapsedHours).mul(HOURS_PER_YEAR).mul(100);
  };

  return {
    dataset,
    spec,
    funding: normalized.points,
    fundingAudit: normalized.audit,
    fundingValid: normalized.valid,
    spotCandles: spot.candles,
    markCandles: mark.candles,
    spotByTimestamp: new Map(spot.candles.map((candle) => [candle.timestamp, candle])),
    markByTimestamp: new Map(mark.candles.map((candle) => [candle.timestamp, candle])),
    issues: [...new Set(issues)],
    contractUnitIssues: unitIssues,
    annualizedTrailingApr,
  };
}

function floorToStep(value: Decimal, step: Decimal | null): Decimal {
  if (step === null || !step.gt(0)) return value;
  return value.div(step).floor().mul(step);
}

export function sizeFundingCarryPosition(input: {
  spec: ResolvedFundingCarrySpec;
  spotPrice: DecimalValue;
  perpPrice: DecimalValue;
  capital: DecimalValue;
  leverage: DecimalValue;
  reserveFraction: DecimalValue;
  spotFeeBps: DecimalValue;
  perpFeeBps: DecimalValue;
}): FundingCarrySizing | null {
  const spotPrice = dec(input.spotPrice);
  const perpPrice = dec(input.perpPrice);
  const capital = dec(input.capital);
  const leverage = dec(input.leverage);
  const reserveFraction = dec(input.reserveFraction);
  const spotFee = dec(input.spotFeeBps).div(TEN_THOUSAND);
  const perpFee = dec(input.perpFeeBps).div(TEN_THOUSAND);
  if (!spotPrice.gt(0) || !perpPrice.gt(0) || !capital.gt(0)) return null;
  if (!leverage.gte(1) || reserveFraction.lt(0)) return null;

  const denominator = ONE.plus(ONE.div(leverage)).plus(reserveFraction);
  let notional = capital.mul('0.995').div(denominator);
  for (let attempt = 0; attempt < 24; attempt += 1) {
    let baseQty = floorToStep(notional.div(spotPrice), input.spec.spotAmountStep);
    baseQty = floorToStep(baseQty, input.spec.perpAmountBaseStep);
    if (input.spec.spotAmountStep !== null && baseQty.gt(0)) {
      baseQty = floorToStep(baseQty, input.spec.spotAmountStep);
    }
    if (!baseQty.gt(0)) return null;
    const spotNotional = baseQty.mul(spotPrice);
    const perpNotional = baseQty.mul(perpPrice);
    const margin = perpNotional.div(leverage);
    const reserve = spotNotional.mul(reserveFraction);
    const entryFees = spotNotional.mul(spotFee).plus(perpNotional.mul(perpFee));
    const totalCapitalUsed = spotNotional.plus(margin).plus(reserve).plus(entryFees);
    const minOk =
      baseQty.gte(input.spec.spotMinAmount) &&
      baseQty.gte(input.spec.perpMinAmountBase) &&
      spotNotional.gte(input.spec.spotMinCostUsd) &&
      perpNotional.gte(input.spec.perpMinCostUsd);
    if (minOk && totalCapitalUsed.lte(capital)) {
      return {
        baseQty,
        perpContracts:
          input.spec.perpAmountUnit === 'contract'
            ? baseQty.div(input.spec.perpContractSize)
            : null,
        spotNotional,
        perpNotional,
        margin,
        reserve,
        entryFees,
        totalCapitalUsed,
      };
    }
    if (!minOk) return null;
    notional = notional.mul('0.98');
  }
  return null;
}

function lowerBound(candles: readonly PreparedFundingCarryCandle[], timestamp: number): number {
  let low = 0;
  let high = candles.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (candles[middle]!.timestamp < timestamp) low = middle + 1;
    else high = middle;
  }
  return low;
}

function candleAtOrBefore(
  candles: readonly PreparedFundingCarryCandle[],
  timestamp: number,
): PreparedFundingCarryCandle | null {
  const index = lowerBound(candles, timestamp + 1) - 1;
  return index >= 0 ? (candles[index] ?? null) : null;
}

function candlePairAtOrAfter(
  prepared: PreparedFundingCarryDataset,
  timestamp: number,
  maxDelayMs: number,
): {
  timestamp: number;
  spot: PreparedFundingCarryCandle;
  mark: PreparedFundingCarryCandle;
} | null {
  let index = lowerBound(prepared.spotCandles, timestamp);
  for (; index < prepared.spotCandles.length; index += 1) {
    const spot = prepared.spotCandles[index]!;
    if (spot.timestamp - timestamp > maxDelayMs) break;
    const mark = prepared.markByTimestamp.get(spot.timestamp);
    if (mark) return { timestamp: spot.timestamp, spot, mark };
  }
  return null;
}

function candlePairAtOrBefore(
  prepared: PreparedFundingCarryDataset,
  timestamp: number,
): {
  timestamp: number;
  spot: PreparedFundingCarryCandle;
  mark: PreparedFundingCarryCandle;
} | null {
  let index = lowerBound(prepared.spotCandles, timestamp + 1) - 1;
  for (; index >= 0; index -= 1) {
    const spot = prepared.spotCandles[index]!;
    const mark = prepared.markByTimestamp.get(spot.timestamp);
    if (mark) return { timestamp: spot.timestamp, spot, mark };
  }
  return null;
}

function markCandleForSettlement(
  prepared: PreparedFundingCarryDataset,
  timestamp: number,
): PreparedFundingCarryCandle | null {
  const hourStart = Math.floor(timestamp / HOUR_MS) * HOUR_MS;
  const exact = prepared.markByTimestamp.get(hourStart);
  if (exact && timestamp - hourStart <= 5 * 60_000) return exact;
  const before = candleAtOrBefore(prepared.markCandles, timestamp);
  if (before && timestamp - before.timestamp <= 5 * 60_000) return before;
  return null;
}

function firstFundingAfter(points: readonly NormalizedFundingPoint[], timestamp: number): number {
  let low = 0;
  let high = points.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (points[middle]!.timestamp <= timestamp) low = middle + 1;
    else high = middle;
  }
  return low;
}

function pointAnnualizedApr(
  point: NormalizedFundingPoint,
  fallbackInterval: Decimal | null,
): Decimal | null {
  const hours = point.gapHours ?? fallbackInterval;
  return hours !== null && hours.gt(0) ? point.rate.div(hours).mul(HOURS_PER_YEAR).mul(100) : null;
}

function walkBookSide(
  levels: readonly FundingCarryBookLevel[],
  targetBase: Decimal,
): FundingCarryDepthFill {
  let remaining = targetBase;
  let filled = ZERO;
  let quote = ZERO;
  let worstPrice: Decimal | null = null;
  for (const level of levels) {
    if (!remaining.gt(0)) break;
    const price = dec(level.price);
    const amount = dec(level.amount);
    if (!price.gt(0) || !amount.gt(0)) continue;
    const take = Decimal.min(remaining, amount);
    if (!take.gt(0)) continue;
    filled = filled.plus(take);
    quote = quote.plus(take.mul(price));
    remaining = remaining.minus(take);
    worstPrice = price;
  }
  return {
    filledBase: filled,
    quote,
    averagePrice: filled.gt(0) ? quote.div(filled) : null,
    complete: remaining.lte(DUST),
    worstPrice,
  };
}

export function walkBuyBook(book: FundingCarryBook, baseQty: DecimalValue): FundingCarryDepthFill {
  return walkBookSide(book.asks, dec(baseQty));
}

export function walkSellBook(book: FundingCarryBook, baseQty: DecimalValue): FundingCarryDepthFill {
  return walkBookSide(book.bids, dec(baseQty));
}

export function executeFundingCarryFourLegs(input: {
  entrySpotBook: FundingCarryBook;
  entryPerpBook: FundingCarryBook;
  exitSpotBook: FundingCarryBook;
  exitPerpBook: FundingCarryBook;
  baseQty: DecimalValue;
  spotFeeBps: DecimalValue;
  perpFeeBps: DecimalValue;
}): FundingCarryFourLegResult {
  const baseQty = dec(input.baseQty);
  const entrySpot = walkBuyBook(input.entrySpotBook, baseQty);
  const entryPerp = walkSellBook(input.entryPerpBook, baseQty);
  const exitSpot = walkSellBook(input.exitSpotBook, baseQty);
  const exitPerp = walkBuyBook(input.exitPerpBook, baseQty);
  const spotFee = dec(input.spotFeeBps).div(TEN_THOUSAND);
  const perpFee = dec(input.perpFeeBps).div(TEN_THOUSAND);
  const fees = entrySpot.quote
    .mul(spotFee)
    .plus(exitSpot.quote.mul(spotFee))
    .plus(entryPerp.quote.mul(perpFee))
    .plus(exitPerp.quote.mul(perpFee));
  const netPnl = exitSpot.quote
    .minus(entrySpot.quote)
    .plus(entryPerp.quote.minus(exitPerp.quote))
    .minus(fees);
  let failure: string | null = null;
  if (!entrySpot.complete) failure = 'entry_spot_depth';
  else if (!entryPerp.complete) failure = 'entry_perp_depth';
  else if (!exitSpot.complete) failure = 'exit_spot_depth';
  else if (!exitPerp.complete) failure = 'exit_perp_depth';
  return {
    entrySpot,
    entryPerp,
    exitSpot,
    exitPerp,
    fees,
    netPnl,
    complete: failure === null,
    failure,
  };
}

export function parameterCombinations(grid: FundingCarryParameterGrid): FundingCarryParams[] {
  const combos: FundingCarryParams[] = [];
  const maintenanceMarginRates = grid.maintenanceMarginRates ?? ['0.01'];
  for (const maintenanceMarginRate of maintenanceMarginRates) {
    if (!dec(maintenanceMarginRate).gt(0))
      throw new Error('maintenanceMarginRate must be positive');
  }
  for (const lookbackSettlements of grid.lookbackSettlements) {
    for (const entryAprPercent of grid.entryAprPercent) {
      for (const exitAprPercent of grid.exitAprPercent) {
        for (const minHoldHours of grid.minHoldHours) {
          for (const maxHoldHours of grid.maxHoldHours) {
            if (dec(maxHoldHours).lt(dec(minHoldHours))) continue;
            for (const minEntryBasisBps of grid.minEntryBasisBps) {
              for (const maintenanceMarginRate of maintenanceMarginRates) {
                combos.push({
                  lookbackSettlements,
                  entryAprPercent,
                  exitAprPercent,
                  minHoldHours,
                  maxHoldHours,
                  minEntryBasisBps,
                  leverage: '1',
                  reserveFraction: '0.3',
                  maintenanceMarginRate,
                });
              }
            }
          }
        }
      }
    }
  }
  return combos;
}

function emptyMetrics(capital: Decimal): FundingCarryMetrics {
  return {
    trades: 0,
    fundingSettlements: 0,
    netPnl: ZERO,
    returnBps: ZERO,
    fundingPnl: ZERO,
    spotPnl: ZERO,
    perpPnl: ZERO,
    fees: ZERO,
    slippageCost: ZERO,
    buyHoldPnl: ZERO,
    netVsBuyHold: ZERO,
    maxDrawdownBps: ZERO,
    sharpe: null,
    liquidations: 0,
    forcedExits: 0,
    missingFundingMarks: 0,
    unknownValuationPoints: 0,
    negativeCashEvents: 0,
    terminalLiquidationComplete: true,
    residualSpotQty: ZERO,
    residualPerpQty: ZERO,
    finalEquity: capital,
    timeInMarketDays: ZERO,
    averageHoldHours: null,
    winRate: null,
  };
}

export function emptyFundingCarryMetrics(capital: DecimalValue): FundingCarryMetrics {
  return emptyMetrics(dec(capital));
}

function maxDrawdown(curve: readonly FundingCarryEquityPoint[]): Decimal {
  let peak: Decimal | null = null;
  let max = ZERO;
  for (const point of curve) {
    if (peak === null || point.equity.gt(peak)) peak = point.equity;
    if (peak !== null && peak.gt(0)) {
      const drawdown = peak.minus(point.equity).div(peak).mul(TEN_THOUSAND);
      if (drawdown.gt(max)) max = drawdown;
    }
  }
  return max;
}

function hourlyReturns(curve: readonly FundingCarryEquityPoint[]): number[] {
  const returns: number[] = [];
  for (let index = 1; index < curve.length; index += 1) {
    const previous = curve[index - 1]!.equity;
    const current = curve[index]!.equity;
    if (previous.gt(0)) returns.push(current.div(previous).minus(1).toNumber());
  }
  return returns;
}

function sharpeFromCurve(curve: readonly FundingCarryEquityPoint[]): number | null {
  const returns = hourlyReturns(curve);
  if (returns.length < 2) return null;
  const mean = returns.reduce((sum, value) => sum + value, 0) / returns.length;
  const variance =
    returns.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (returns.length - 1);
  const std = Math.sqrt(Math.max(0, variance));
  return std > 0 ? (mean / std) * Math.sqrt(365 * 24) : null;
}

function buildingTimestamps(windowStart: number, windowEnd: number): number[] {
  const first = Math.ceil(windowStart / HOUR_MS) * HOUR_MS;
  const timestamps: number[] = [];
  for (let timestamp = first; timestamp <= windowEnd; timestamp += HOUR_MS) {
    timestamps.push(timestamp);
  }
  if (timestamps.length === 0 || timestamps[timestamps.length - 1] !== windowEnd) {
    timestamps.push(windowEnd);
  }
  return timestamps;
}

function fundingSoFar(input: {
  prepared: PreparedFundingCarryDataset;
  trade: FundingCarryTradeResult;
  timestamp: number;
}): { pnl: Decimal; missing: number } {
  let pnl = ZERO;
  let missing = 0;
  let index = firstFundingAfter(input.prepared.funding, input.trade.entryTs);
  for (; index < input.prepared.funding.length; index += 1) {
    const point = input.prepared.funding[index]!;
    if (point.timestamp > input.timestamp) break;
    const mark = markCandleForSettlement(input.prepared, point.timestamp);
    if (!mark) {
      missing += 1;
      continue;
    }
    pnl = pnl.plus(point.rate.mul(input.trade.baseQty).mul(mark.open));
  }
  return { pnl, missing };
}

function buildEquityCurve(input: {
  prepared: PreparedFundingCarryDataset;
  trades: readonly FundingCarryTradeResult[];
  costs: FundingCarryCostModel;
  windowStart: number;
  windowEnd: number;
  sleeveCapital: Decimal;
}): {
  curve: FundingCarryEquityPoint[];
  unknownValuationPoints: number;
  negativeCashEvents: number;
} {
  const timestamps = buildingTimestamps(input.windowStart, input.windowEnd);
  const curve: FundingCarryEquityPoint[] = [];
  let unknownValuationPoints = 0;
  let negativeCashEvents = 0;
  let peak: Decimal | null = null;
  for (const timestamp of timestamps) {
    let equity = input.sleeveCapital;
    let buyHoldEquity = input.sleeveCapital;
    for (const trade of input.trades) {
      if (timestamp < trade.entryTs) continue;
      if (timestamp >= trade.exitTs) {
        equity = equity.plus(trade.netPnl);
        buyHoldEquity = buyHoldEquity.plus(trade.buyHoldPnl);
        continue;
      }
      const spot = candleAtOrBefore(input.prepared.spotCandles, timestamp);
      const mark = candleAtOrBefore(input.prepared.markCandles, timestamp);
      const stale = 2 * HOUR_MS;
      if (
        !spot ||
        !mark ||
        timestamp - spot.timestamp > stale ||
        timestamp - mark.timestamp > stale
      ) {
        unknownValuationPoints += 1;
        continue;
      }
      const funding = fundingSoFar({ prepared: input.prepared, trade, timestamp });
      unknownValuationPoints += funding.missing;
      const entrySpotFee = trade.entrySpot
        .mul(trade.baseQty)
        .mul(dec(input.costs.spotFeeBps).div(TEN_THOUSAND));
      const entryPerpFee = trade.entryPerp
        .mul(trade.baseQty)
        .mul(dec(input.costs.perpFeeBps).div(TEN_THOUSAND));
      equity = equity
        .plus(spot.close.minus(trade.entrySpot).mul(trade.baseQty))
        .plus(trade.entryPerp.minus(mark.close).mul(trade.baseQty))
        .plus(funding.pnl)
        .minus(entrySpotFee)
        .minus(entryPerpFee);
      buyHoldEquity = buyHoldEquity
        .plus(spot.close.minus(trade.entrySpot).mul(trade.baseQty))
        .minus(entrySpotFee);
    }
    equity = clampDust(equity);
    buyHoldEquity = clampDust(buyHoldEquity);
    if (equity.lt(0)) negativeCashEvents += 1;
    if (peak === null || equity.gt(peak)) peak = equity;
    const drawdownBps =
      peak !== null && peak.gt(0) ? peak.minus(equity).div(peak).mul(TEN_THOUSAND) : ZERO;
    curve.push({
      timestamp,
      equity,
      returnBps: equity.div(input.sleeveCapital).minus(1).mul(TEN_THOUSAND),
      drawdownBps,
      buyHoldEquity,
      buyHoldReturnBps: buyHoldEquity.div(input.sleeveCapital).minus(1).mul(TEN_THOUSAND),
    });
  }
  return { curve, unknownValuationPoints, negativeCashEvents };
}

function validateRunParams(params: FundingCarryParams): void {
  if (!Number.isInteger(params.lookbackSettlements) || params.lookbackSettlements <= 0) {
    throw new Error('lookbackSettlements must be a positive integer');
  }
  if (!dec(params.maxHoldHours).gte(HOUR_MS / HOUR_MS)) {
    throw new Error('maxHoldHours must be at least one hour');
  }
  if (dec(params.minHoldHours).gt(dec(params.maxHoldHours))) {
    throw new Error('minHoldHours cannot exceed maxHoldHours');
  }
  if (!dec(params.leverage).gte(1)) throw new Error('leverage must be at least one');
  if (dec(params.reserveFraction).lt(0)) throw new Error('reserveFraction cannot be negative');
}

export function runFundingCarryBacktest(input: {
  prepared: PreparedFundingCarryDataset;
  params: FundingCarryParams;
  costs: FundingCarryCostModel;
  windowStart: number;
  windowEnd: number;
  sleeveCapital: DecimalValue;
  buildCurve?: boolean;
}): FundingCarryRunResult {
  validateRunParams(input.params);
  const { prepared, params, costs } = input;
  const sleeveCapital = dec(input.sleeveCapital);
  if (!(input.windowStart < input.windowEnd)) throw new Error('windowStart must precede windowEnd');
  if (!sleeveCapital.gt(0)) throw new Error('sleeveCapital must be positive');
  const spotFeeRate = dec(costs.spotFeeBps).div(TEN_THOUSAND);
  const perpFeeRate = dec(costs.perpFeeBps).div(TEN_THOUSAND);
  const slippage = dec(costs.slippageBpsPerLeg).div(TEN_THOUSAND);
  const leverage = dec(params.leverage);
  const reserveFraction = dec(params.reserveFraction);
  const maintenanceMarginRate = dec(params.maintenanceMarginRate);
  const minHoldHours = dec(params.minHoldHours);
  const maxHoldHours = dec(params.maxHoldHours);
  const entryApr = dec(params.entryAprPercent);
  const exitApr = dec(params.exitAprPercent);
  const minEntryBasisBps = dec(params.minEntryBasisBps);
  const skipped: Record<string, number> = {};
  const mark = (reason: string) => {
    skipped[reason] = (skipped[reason] ?? 0) + 1;
  };

  const trades: FundingCarryTradeResult[] = [];
  let nextEntryAllowedTs = 0;
  const fallbackInterval =
    prepared.spec.perpFundingIntervalHours ?? prepared.fundingAudit.observedIntervalHours;

  for (
    let signalIndex = params.lookbackSettlements - 1;
    signalIndex < prepared.funding.length;
    signalIndex += 1
  ) {
    const signal = prepared.funding[signalIndex]!;
    if (signal.timestamp < input.windowStart || signal.timestamp > input.windowEnd) continue;
    const trailingApr = prepared.annualizedTrailingApr(signalIndex, params.lookbackSettlements);
    if (trailingApr === null || trailingApr.lt(entryApr)) continue;
    const decisionTs = signal.timestamp + HOUR_MS;
    if (decisionTs > input.windowEnd) break;
    const entryPair = candlePairAtOrAfter(prepared, decisionTs, HOUR_MS);
    if (!entryPair) {
      mark('missing_entry_candle');
      continue;
    }
    const entryTs = entryPair.timestamp;
    if (entryTs < nextEntryAllowedTs) continue;
    const entrySpot = entryPair.spot.open.mul(ONE.plus(slippage));
    const entryPerp = entryPair.mark.open.mul(ONE.minus(slippage));
    const entryBasisBps = entryPerp.div(entrySpot).minus(1).mul(TEN_THOUSAND);
    if (entryBasisBps.lt(minEntryBasisBps)) {
      mark('entry_basis_filter');
      continue;
    }
    const sizing = sizeFundingCarryPosition({
      spec: prepared.spec,
      spotPrice: entrySpot,
      perpPrice: entryPerp,
      capital: sleeveCapital,
      leverage,
      reserveFraction,
      spotFeeBps: costs.spotFeeBps,
      perpFeeBps: costs.perpFeeBps,
    });
    if (!sizing) {
      mark('insufficient_capital_or_min_notional');
      continue;
    }

    const maxExitTs = entryTs + maxHoldHours.mul(HOUR_MS).toNumber();
    let exitDecisionTs = maxExitTs;
    let exitReason: FundingCarryExitReason = 'max_hold';
    let firstExitFundingIndex = firstFundingAfter(prepared.funding, entryTs);
    for (let index = firstExitFundingIndex; index < prepared.funding.length; index += 1) {
      const settlement = prepared.funding[index]!;
      if (settlement.timestamp > maxExitTs) break;
      if (settlement.timestamp < entryTs + minHoldHours.mul(HOUR_MS).toNumber()) continue;
      const settlementApr = pointAnnualizedApr(settlement, fallbackInterval);
      if (settlementApr !== null && settlementApr.lt(exitApr)) {
        exitDecisionTs = settlement.timestamp + HOUR_MS;
        exitReason = 'signal';
        break;
      }
    }
    exitDecisionTs = Math.min(exitDecisionTs, input.windowEnd);
    let exitPair = candlePairAtOrAfter(prepared, exitDecisionTs, HOUR_MS);
    let forcedExit = false;
    let valuationUnknown = false;
    if (!exitPair) {
      exitPair = candlePairAtOrBefore(prepared, input.windowEnd);
      forcedExit = true;
      exitReason = 'window_end';
      valuationUnknown = true;
      if (!exitPair) {
        mark('missing_exit_candle_after_entry');
        continue;
      }
    } else if (exitPair.timestamp > input.windowEnd) {
      exitPair = candlePairAtOrBefore(prepared, input.windowEnd);
      forcedExit = true;
      exitReason = 'window_end';
      if (!exitPair) {
        mark('missing_window_end_candle_after_entry');
        continue;
      }
    }
    let exitTs = exitPair.timestamp;
    let exitSpotCandle = exitPair.spot;
    let exitMarkCandle = exitPair.mark;
    let exitSpot = exitSpotCandle.open.mul(ONE.minus(slippage));
    let exitPerp = exitMarkCandle.open.mul(ONE.plus(slippage));
    let liquidated = false;
    let maxMarginTopUp = ZERO;
    let margin = sizing.margin;
    let reserve = sizing.reserve;

    let markIndex = lowerBound(prepared.markCandles, entryTs);
    for (; markIndex < prepared.markCandles.length; markIndex += 1) {
      const candle = prepared.markCandles[markIndex]!;
      if (candle.timestamp >= exitTs) break;
      const worstPrice = candle.high;
      const unrealized = entryPerp.minus(worstPrice).mul(sizing.baseQty);
      const marginEquity = margin.plus(unrealized);
      const maintenance = worstPrice.mul(sizing.baseQty).mul(maintenanceMarginRate);
      if (marginEquity.lt(maintenance)) {
        const topUp = maintenance.minus(marginEquity).plus(sizing.perpNotional.mul('0.001'));
        if (reserve.gte(topUp)) {
          reserve = reserve.minus(topUp);
          margin = margin.plus(topUp);
          if (topUp.gt(maxMarginTopUp)) maxMarginTopUp = topUp;
        } else {
          liquidated = true;
          exitTs = candle.timestamp;
          const spotCandle =
            prepared.spotByTimestamp.get(exitTs) ?? candleAtOrBefore(prepared.spotCandles, exitTs);
          if (!spotCandle) {
            mark('missing_liquidation_spot_candle');
            valuationUnknown = true;
            exitSpot = entrySpot;
            exitPerp = candle.high;
            exitReason = 'liquidation';
            break;
          }
          exitSpotCandle = spotCandle;
          exitMarkCandle = candle;
          exitSpot = spotCandle.open.mul(ONE.minus(slippage));
          exitPerp = candle.high;
          exitReason = 'liquidation';
          break;
        }
      }
    }
    if (liquidated && exitTs <= entryTs) {
      exitTs = Math.min(entryTs + HOUR_MS, input.windowEnd);
      exitReason = 'liquidation';
    }

    const entrySpotNotional = entrySpot.mul(sizing.baseQty);
    const entryPerpNotional = entryPerp.mul(sizing.baseQty);
    const exitSpotNotional = exitSpot.mul(sizing.baseQty);
    const exitPerpNotional = exitPerp.mul(sizing.baseQty);
    const fees = entrySpotNotional
      .mul(spotFeeRate)
      .plus(exitSpotNotional.mul(spotFeeRate))
      .plus(entryPerpNotional.mul(perpFeeRate))
      .plus(exitPerpNotional.mul(perpFeeRate));
    const liquidationPenalty = liquidated ? exitPerpNotional.mul('0.005') : ZERO;
    const slippageCost = entrySpot
      .minus(entryPair.spot.open)
      .mul(sizing.baseQty)
      .plus(entryPair.mark.open.minus(entryPerp).mul(sizing.baseQty))
      .plus(exitSpotCandle.open.minus(exitSpot).mul(sizing.baseQty))
      .plus(exitPerp.minus(exitMarkCandle.open).mul(sizing.baseQty));
    let fundingPnl = ZERO;
    let fundingSettlements = 0;
    let missingFundingMarks = 0;
    let fundingIndex = firstFundingAfter(prepared.funding, entryTs);
    for (; fundingIndex < prepared.funding.length; fundingIndex += 1) {
      const settlement = prepared.funding[fundingIndex]!;
      if (settlement.timestamp > exitTs) break;
      const settlementMark = markCandleForSettlement(prepared, settlement.timestamp);
      if (!settlementMark) {
        missingFundingMarks += 1;
        valuationUnknown = true;
        continue;
      }
      fundingPnl = fundingPnl.plus(settlement.rate.mul(sizing.baseQty).mul(settlementMark.open));
      fundingSettlements += 1;
    }
    const spotPnl = exitSpot.minus(entrySpot).mul(sizing.baseQty);
    const perpPnl = entryPerp.minus(exitPerp).mul(sizing.baseQty);
    const netPnl = spotPnl.plus(perpPnl).plus(fundingPnl).minus(fees).minus(liquidationPenalty);
    const buyHoldPnl = spotPnl
      .minus(entrySpotNotional.mul(spotFeeRate))
      .minus(exitSpotNotional.mul(spotFeeRate));
    const fundingDays = new Decimal(exitTs - entryTs).div(DAY_MS);
    trades.push({
      entryTs,
      exitTs,
      baseQty: sizing.baseQty,
      perpContracts: sizing.perpContracts,
      entrySpot,
      exitSpot,
      entryPerp,
      exitPerp,
      entryBasisBps,
      exitBasisBps: exitPerp.div(exitSpot).minus(1).mul(TEN_THOUSAND),
      fundingPnl,
      spotPnl,
      perpPnl,
      fees,
      slippageCost,
      liquidationPenalty,
      netPnl,
      returnBps: netPnl.div(sleeveCapital).mul(TEN_THOUSAND),
      buyHoldPnl,
      netVsBuyHold: netPnl.minus(buyHoldPnl),
      fundingSettlements,
      missingFundingMarks,
      fundingDays,
      maxMarginTopUp,
      liquidated,
      forcedExit,
      exitReason,
      valuationUnknown,
      fillEvidence: 'CANDLE_OPEN',
      depthVerified: false,
      residualSpotQty: ZERO,
      residualPerpQty: ZERO,
    });
    nextEntryAllowedTs = exitTs + HOUR_MS;
  }

  const curveInfo =
    input.buildCurve === false
      ? { curve: [] as FundingCarryEquityPoint[], unknownValuationPoints: 0, negativeCashEvents: 0 }
      : buildEquityCurve({
          prepared,
          trades,
          costs,
          windowStart: input.windowStart,
          windowEnd: input.windowEnd,
          sleeveCapital,
        });
  const netPnl = trades.reduce((total, trade) => total.plus(trade.netPnl), ZERO);
  const sum = (selector: (trade: FundingCarryTradeResult) => Decimal): Decimal =>
    trades.reduce((total, trade) => total.plus(selector(trade)), ZERO);
  const fundingPnl = sum((trade) => trade.fundingPnl);
  const spotPnl = sum((trade) => trade.spotPnl);
  const perpPnl = sum((trade) => trade.perpPnl);
  const fees = sum((trade) => trade.fees);
  const slippageCost = sum((trade) => trade.slippageCost);
  const buyHoldPnl = sum((trade) => trade.buyHoldPnl);
  const netVsBuyHold = netPnl.minus(buyHoldPnl);
  const fundingSettlements = trades.reduce((total, trade) => total + trade.fundingSettlements, 0);
  const missingFundingMarks = trades.reduce((total, trade) => total + trade.missingFundingMarks, 0);
  const liquidations = trades.filter((trade) => trade.liquidated).length;
  const forcedExits = trades.filter((trade) => trade.forcedExit).length;
  const residualSpotQty = sum((trade) => trade.residualSpotQty);
  const residualPerpQty = sum((trade) => trade.residualPerpQty);
  const timeInMarketDays = sum((trade) => trade.fundingDays);
  const holdHours = trades.map((trade) => trade.fundingDays.mul(24));
  const averageHoldHours =
    holdHours.length > 0
      ? holdHours.reduce((total, value) => total.plus(value), ZERO).div(holdHours.length)
      : null;
  const winRate =
    trades.length > 0 ? trades.filter((trade) => trade.netPnl.gt(0)).length / trades.length : null;
  const finalEquity =
    curveInfo.curve.length > 0
      ? curveInfo.curve[curveInfo.curve.length - 1]!.equity
      : sleeveCapital.plus(netPnl);
  const metrics: FundingCarryMetrics = {
    trades: trades.length,
    fundingSettlements,
    netPnl,
    returnBps: netPnl.div(sleeveCapital).mul(TEN_THOUSAND),
    fundingPnl,
    spotPnl,
    perpPnl,
    fees,
    slippageCost,
    buyHoldPnl,
    netVsBuyHold,
    maxDrawdownBps: maxDrawdown(curveInfo.curve),
    sharpe: sharpeFromCurve(curveInfo.curve),
    liquidations,
    forcedExits,
    missingFundingMarks,
    unknownValuationPoints: curveInfo.unknownValuationPoints,
    negativeCashEvents: curveInfo.negativeCashEvents,
    terminalLiquidationComplete: residualSpotQty.abs().lte(DUST) && residualPerpQty.abs().lte(DUST),
    residualSpotQty,
    residualPerpQty,
    finalEquity,
    timeInMarketDays,
    averageHoldHours,
    winRate,
  };
  return {
    dataset: prepared.dataset,
    prepared,
    params,
    costs,
    windowStart: input.windowStart,
    windowEnd: input.windowEnd,
    sleeveCapital,
    trades,
    equityCurve: curveInfo.curve,
    metrics,
    skipped,
    dataIssues: prepared.issues,
  };
}

export function selectFundingCarryParams(input: {
  prepared: PreparedFundingCarryDataset;
  costs: FundingCarryCostModel;
  windowStart: number;
  windowEnd: number;
  sleeveCapital: DecimalValue;
  grid: FundingCarryParameterGrid;
  minTrades: number;
  minFundingSettlements: number;
  // When the dataset declares its own maintenance margin rate (from the venue's
  // risk-limit tier), override the grid's default for every combination.
  maintenanceMarginRateOverride?: DecimalValue | undefined;
}): { result: FundingCarryRunResult; params: FundingCarryParams } | null {
  let best: { result: FundingCarryRunResult; params: FundingCarryParams } | null = null;
  const grid: FundingCarryParameterGrid = input.maintenanceMarginRateOverride
    ? { ...input.grid, maintenanceMarginRates: [input.maintenanceMarginRateOverride] }
    : input.grid;
  for (const params of parameterCombinations(grid)) {
    const result = runFundingCarryBacktest({
      prepared: input.prepared,
      params,
      costs: input.costs,
      windowStart: input.windowStart,
      windowEnd: input.windowEnd,
      sleeveCapital: input.sleeveCapital,
      buildCurve: false,
    });
    if (result.metrics.trades < input.minTrades) continue;
    if (result.metrics.fundingSettlements < input.minFundingSettlements) continue;
    if (!result.metrics.netPnl.gt(0)) continue;
    if (result.metrics.liquidations !== 0) continue;
    if (result.metrics.missingFundingMarks !== 0) continue;
    if (result.metrics.unknownValuationPoints !== 0) continue;
    if (!result.metrics.terminalLiquidationComplete) continue;
    if (
      !best ||
      result.metrics.netPnl.gt(best.result.metrics.netPnl) ||
      (result.metrics.netPnl.eq(best.result.metrics.netPnl) &&
        result.metrics.fundingSettlements > best.result.metrics.fundingSettlements)
    ) {
      best = { result, params };
    }
  }
  return best;
}

export function aggregateFundingCarryMetrics(
  results: readonly FundingCarryRunResult[],
  initialCapital: DecimalValue,
): FundingCarryMetrics {
  const capital = dec(initialCapital);
  if (results.length === 0) return emptyMetrics(capital);
  const metrics = emptyMetrics(capital);
  let netPnl = ZERO;
  let fundingPnl = ZERO;
  let spotPnl = ZERO;
  let perpPnl = ZERO;
  let fees = ZERO;
  let slippageCost = ZERO;
  let buyHoldPnl = ZERO;
  let timeInMarketDays = ZERO;
  let totalTrades = 0;
  let wins = 0;
  let fundingSettlements = 0;
  let missingFundingMarks = 0;
  let unknownValuationPoints = 0;
  let negativeCashEvents = 0;
  let liquidations = 0;
  let forcedExits = 0;
  let residualSpotQty = ZERO;
  let residualPerpQty = ZERO;
  for (const result of results) {
    netPnl = netPnl.plus(result.metrics.netPnl);
    fundingPnl = fundingPnl.plus(result.metrics.fundingPnl);
    spotPnl = spotPnl.plus(result.metrics.spotPnl);
    perpPnl = perpPnl.plus(result.metrics.perpPnl);
    fees = fees.plus(result.metrics.fees);
    slippageCost = slippageCost.plus(result.metrics.slippageCost);
    buyHoldPnl = buyHoldPnl.plus(result.metrics.buyHoldPnl);
    timeInMarketDays = timeInMarketDays.plus(result.metrics.timeInMarketDays);
    totalTrades += result.metrics.trades;
    wins += result.trades.filter((trade) => trade.netPnl.gt(0)).length;
    fundingSettlements += result.metrics.fundingSettlements;
    missingFundingMarks += result.metrics.missingFundingMarks;
    unknownValuationPoints += result.metrics.unknownValuationPoints;
    negativeCashEvents += result.metrics.negativeCashEvents;
    liquidations += result.metrics.liquidations;
    forcedExits += result.metrics.forcedExits;
    residualSpotQty = residualSpotQty.plus(result.metrics.residualSpotQty);
    residualPerpQty = residualPerpQty.plus(result.metrics.residualPerpQty);
  }
  metrics.trades = totalTrades;
  metrics.fundingSettlements = fundingSettlements;
  metrics.netPnl = netPnl;
  metrics.returnBps = netPnl.div(capital).mul(TEN_THOUSAND);
  metrics.fundingPnl = fundingPnl;
  metrics.spotPnl = spotPnl;
  metrics.perpPnl = perpPnl;
  metrics.fees = fees;
  metrics.slippageCost = slippageCost;
  metrics.buyHoldPnl = buyHoldPnl;
  metrics.netVsBuyHold = netPnl.minus(buyHoldPnl);
  metrics.liquidations = liquidations;
  metrics.forcedExits = forcedExits;
  metrics.missingFundingMarks = missingFundingMarks;
  metrics.unknownValuationPoints = unknownValuationPoints;
  metrics.negativeCashEvents = negativeCashEvents;
  metrics.terminalLiquidationComplete =
    residualSpotQty.abs().lte(DUST) && residualPerpQty.abs().lte(DUST);
  metrics.residualSpotQty = residualSpotQty;
  metrics.residualPerpQty = residualPerpQty;
  metrics.finalEquity = capital.plus(netPnl);
  metrics.timeInMarketDays = timeInMarketDays;
  metrics.averageHoldHours = totalTrades > 0 ? timeInMarketDays.mul(24).div(totalTrades) : null;
  metrics.winRate = totalTrades > 0 ? wins / totalTrades : null;
  return metrics;
}

export function assessFundingCarryResult(
  input: FundingCarryAssessmentInput,
): FundingCarryAssessment {
  const checks: Record<string, boolean> = {};
  for (const [label, metrics] of [
    ['train', input.trainMetrics],
    ['test', input.testMetrics],
    ['continuous', input.continuousMetrics],
  ] as const) {
    checks[`${label}_trade_count`] = metrics.trades >= input.minTradesPerSplit;
    checks[`${label}_funding_settlements`] =
      metrics.fundingSettlements >= input.minFundingSettlementsPerSplit;
    checks[`${label}_positive_pnl`] = metrics.netPnl.gt(0);
    checks[`${label}_positive_return`] = metrics.returnBps.gt(0);
    checks[`${label}_beats_buy_hold`] = metrics.netVsBuyHold.gt(0);
    checks[`${label}_no_liquidations`] = metrics.liquidations === 0;
    checks[`${label}_unknown_free`] =
      metrics.missingFundingMarks === 0 && metrics.unknownValuationPoints === 0;
    checks[`${label}_no_negative_cash`] = metrics.negativeCashEvents === 0;
    checks[`${label}_liquidation_complete`] =
      metrics.terminalLiquidationComplete &&
      metrics.residualSpotQty.abs().lte(DUST) &&
      metrics.residualPerpQty.abs().lte(DUST);
  }
  checks.funding_timestamps_valid = input.fundingTimestampsValid;
  checks.contract_units_verified = input.contractUnitsVerified;
  checks.depth_verified = input.depthVerified;
  checks.private_fees_verified = input.privateFeesVerified;
  checks.forward_validated = input.forwardValidated;
  const researchChecks = Object.entries(checks).filter(
    ([key]) => !['depth_verified', 'private_fees_verified', 'forward_validated'].includes(key),
  );
  const researchReasons = researchChecks.filter(([, value]) => !value).map(([key]) => key);
  const reasons = Object.entries(checks)
    .filter(([, value]) => !value)
    .map(([key]) => key);
  return {
    strictPass: reasons.length === 0,
    researchPass: researchReasons.length === 0,
    checks,
    reasons,
  };
}
