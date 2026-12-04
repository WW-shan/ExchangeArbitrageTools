export const TAKER_STRICT_VALIDITY = {
  minTwoLegFilledOrdersPerSplit: 50,
  minSplitDurationMs: 30 * 60 * 1_000,
} as const;

export interface TakerStrictSplitEvidence {
  startAt: number;
  endAt: number;
  trades: readonly {
    partial: boolean;
    buyVenueId: string;
    sellVenueId: string;
  }[];
  unknown: readonly string[];
  minimumBalances: Record<string, Record<string, string | number>>;
  cashConservation: {
    balanced: boolean;
  };
  liquidation: Record<string, unknown>;
  buyHold: Record<string, unknown>;
}

export interface TakerStrictChecks {
  sampleReady: boolean;
  trainSampleReady: boolean;
  testSampleReady: boolean;
  continuousSampleReady: boolean;
  twoWayTrain: boolean;
  twoWayTest: boolean;
  continuousTwoWay: boolean;
  trainPositive: boolean;
  durationsReady: boolean;
  continuousDurationReady: boolean;
  unknownFree: boolean;
  continuousUnknownFree: boolean;
  nonNegativeBalances: boolean;
  continuousNonNegativeBalances: boolean;
  continuousCashConservation: boolean;
  continuousLiquidationComplete: boolean;
  continuousBuyHoldComplete: boolean;
  feeCurrencyVerified: boolean;
  assetIdentityVerified: boolean;
  testPnlPositive: boolean;
  testBeatsBuyHold: boolean;
  continuousPnlPositive: boolean;
  continuousBeatsBuyHold: boolean;
  trainPnlUsd: number | null;
  testPnlUsd: number | null;
  continuousPnlUsd: number | null;
  trainBuyHoldLiquidationPnlUsd: number | null;
  testBuyHoldLiquidationPnlUsd: number | null;
  continuousBuyHoldLiquidationPnlUsd: number | null;
}

export interface TakerStrictReadiness {
  strictReady: boolean;
  strictPositiveReturn: boolean;
  checks: TakerStrictChecks;
  reasons: string[];
}

function asNumberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function completeTradeCount(result: TakerStrictSplitEvidence): number {
  return result.trades.filter((trade) => trade.partial === false).length;
}

function directionCount(result: TakerStrictSplitEvidence): number {
  return new Set(
    result.trades
      .filter((trade) => trade.partial === false)
      .map((trade) => `${trade.buyVenueId}->${trade.sellVenueId}`),
  ).size;
}

function hasNonNegativeMinimumBalances(result: TakerStrictSplitEvidence): boolean {
  const balances = Object.values(result.minimumBalances);
  return (
    balances.length > 0 &&
    balances.every(
      (balance) => Number(balance['minUsdtUsd']) >= 0 && Number(balance['minBaseQty']) >= 0,
    )
  );
}

function hasCompleteKnownLiquidation(input: {
  result: TakerStrictSplitEvidence;
  strategyPnlUsd: number | null;
  buyHoldLiquidationPnlUsd: number | null;
}): boolean {
  return (
    input.result.unknown.length === 0 &&
    input.strategyPnlUsd !== null &&
    input.buyHoldLiquidationPnlUsd !== null &&
    input.result.liquidation.complete === true &&
    input.result.buyHold.complete === true
  );
}

export function evaluateTakerStrictReadiness(input: {
  train: TakerStrictSplitEvidence;
  test: TakerStrictSplitEvidence;
  continuous: TakerStrictSplitEvidence;
  feeCurrencyVerified: boolean;
  assetIdentityVerified: boolean;
}): TakerStrictReadiness {
  const trainPnl = asNumberOrNull(input.train.liquidation.strategyPnlUsd);
  const testPnl = asNumberOrNull(input.test.liquidation.strategyPnlUsd);
  const continuousPnl = asNumberOrNull(input.continuous.liquidation.strategyPnlUsd);
  const trainBuyHold = asNumberOrNull(input.train.buyHold.liquidationPnlUsd);
  const testBuyHold = asNumberOrNull(input.test.buyHold.liquidationPnlUsd);
  const continuousBuyHold = asNumberOrNull(input.continuous.buyHold.liquidationPnlUsd);
  const trainPositive =
    trainPnl !== null && trainBuyHold !== null && trainPnl > 0 && trainPnl > trainBuyHold;
  const testPnlPositive = testPnl !== null && testPnl > 0;
  const testBeatsBuyHold = testPnl !== null && testBuyHold !== null && testPnl > testBuyHold;
  const continuousPnlPositive = continuousPnl !== null && continuousPnl > 0;
  const continuousBeatsBuyHold =
    continuousPnl !== null && continuousBuyHold !== null && continuousPnl > continuousBuyHold;
  const trainKnown = hasCompleteKnownLiquidation({
    result: input.train,
    strategyPnlUsd: trainPnl,
    buyHoldLiquidationPnlUsd: trainBuyHold,
  });
  const testKnown = hasCompleteKnownLiquidation({
    result: input.test,
    strategyPnlUsd: testPnl,
    buyHoldLiquidationPnlUsd: testBuyHold,
  });
  const continuousKnown = hasCompleteKnownLiquidation({
    result: input.continuous,
    strategyPnlUsd: continuousPnl,
    buyHoldLiquidationPnlUsd: continuousBuyHold,
  });
  const unknownFree = trainKnown && testKnown && continuousKnown && trainPositive;
  const trainSampleReady =
    completeTradeCount(input.train) >= TAKER_STRICT_VALIDITY.minTwoLegFilledOrdersPerSplit;
  const testSampleReady =
    completeTradeCount(input.test) >= TAKER_STRICT_VALIDITY.minTwoLegFilledOrdersPerSplit;
  const continuousSampleReady =
    completeTradeCount(input.continuous) >= TAKER_STRICT_VALIDITY.minTwoLegFilledOrdersPerSplit;
  const sampleReady = trainSampleReady && testSampleReady && continuousSampleReady;
  const twoWayTrain = directionCount(input.train) >= 2;
  const twoWayTest = directionCount(input.test) >= 2;
  const continuousTwoWay = directionCount(input.continuous) >= 2;
  const trainDurationReady =
    input.train.endAt - input.train.startAt >= TAKER_STRICT_VALIDITY.minSplitDurationMs;
  const testDurationReady =
    input.test.endAt - input.test.startAt >= TAKER_STRICT_VALIDITY.minSplitDurationMs;
  const continuousDurationReady =
    input.continuous.endAt - input.continuous.startAt >= TAKER_STRICT_VALIDITY.minSplitDurationMs;
  const durationsReady = trainDurationReady && testDurationReady && continuousDurationReady;
  const continuousCashConservation = input.continuous.cashConservation.balanced === true;
  const continuousNonNegativeBalances = hasNonNegativeMinimumBalances(input.continuous);
  const nonNegativeBalances = [input.train, input.test, input.continuous].every(
    (result) => hasNonNegativeMinimumBalances(result) && result.cashConservation.balanced === true,
  );
  const checks: TakerStrictChecks = {
    sampleReady,
    trainSampleReady,
    testSampleReady,
    continuousSampleReady,
    twoWayTrain,
    twoWayTest,
    continuousTwoWay,
    trainPositive,
    durationsReady,
    continuousDurationReady,
    unknownFree,
    continuousUnknownFree: continuousKnown,
    nonNegativeBalances,
    continuousNonNegativeBalances,
    continuousCashConservation,
    continuousLiquidationComplete: input.continuous.liquidation.complete === true,
    continuousBuyHoldComplete: input.continuous.buyHold.complete === true,
    feeCurrencyVerified: input.feeCurrencyVerified,
    assetIdentityVerified: input.assetIdentityVerified,
    testPnlPositive,
    testBeatsBuyHold,
    continuousPnlPositive,
    continuousBeatsBuyHold,
    trainPnlUsd: trainPnl,
    testPnlUsd: testPnl,
    continuousPnlUsd: continuousPnl,
    trainBuyHoldLiquidationPnlUsd: trainBuyHold,
    testBuyHoldLiquidationPnlUsd: testBuyHold,
    continuousBuyHoldLiquidationPnlUsd: continuousBuyHold,
  };
  const reasons: string[] = [];
  if (!sampleReady) reasons.push('trade_count_below_min_per_split');
  if (!twoWayTrain || !twoWayTest || !continuousTwoWay)
    reasons.push('two_way_direction_evidence_missing');
  if (!trainPositive) reasons.push('train_not_positive_or_below_buyhold');
  if (!durationsReady) reasons.push('split_duration_below_min');
  if (!unknownFree) reasons.push('unknown_present');
  if (!nonNegativeBalances) reasons.push('negative_balance_present');
  if (!input.feeCurrencyVerified) reasons.push('fee_currency_unverified');
  if (!input.assetIdentityVerified) reasons.push('asset_identity_unverified');
  if (!testPnlPositive) reasons.push('test_pnl_not_positive');
  if (!testBeatsBuyHold) reasons.push('test_not_better_than_buyhold_liquidation');
  if (!continuousPnlPositive || !continuousBeatsBuyHold)
    reasons.push('continuous_not_positive_or_below_buyhold');
  const strictReady = reasons.length === 0;
  return {
    strictReady,
    strictPositiveReturn: strictReady,
    checks,
    reasons,
  };
}
