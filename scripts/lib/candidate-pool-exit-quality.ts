import { Decimal } from '@arb/core';
import { walkBuyAsks, walkSellBids, type BookLevel } from './tick-backtest.js';
export { parseCliArgs, dedupeObservations } from './candidate-pool-exit-quality-cli.js';
export interface ExitBook {
  venueId: string;
  receivedAt: number;
  bids: BookLevel[];
  asks: BookLevel[];
}
export interface ExitObservation {
  rowId: number;
  dbPath: string;
  runId: string;
  cycle: number;
  candidateKey: string;
  identityKey: string;
  base: string;
  buyVenueId: string;
  sellVenueId: string;
  observedAt: number;
  buyFeeBps: Decimal;
  sellFeeBps: Decimal;
  buyBook: ExitBook | null;
  sellBook: ExitBook | null;
  identity: { chain: string; address: string } | null;
  transferVerdict: string | null;
  transferReasons: string[];
  mode: string | null;
  stale: boolean;
}
export interface ExitQualityConfig {
  minNetBps: Decimal;
  targetNotionalUsd: Decimal;
  episodeGapMs: number;
  horizonsMs: number[];
  reserveFractions: number[];
  participationRates: number[];
  capitalPerIdentityUsd: Decimal;
  initialInventoryPct: Decimal;
}
export interface DirectionPlan {
  ok: boolean;
  failure: string | null;
  buyVenueId: string;
  sellVenueId: string;
  buyDepthBase: Decimal;
  buyDepthUsd: Decimal;
  sellBidDepthBase: Decimal;
  sellBidDepthUsd: Decimal;
  sellAskDepthBase: Decimal;
  buyBidDepthBase: Decimal;
  buyBidDepthUsd: Decimal;
  grossBase: Decimal;
  netBase: Decimal;
  soldBase: Decimal;
  residualBase: Decimal;
  quoteSpent: Decimal;
  sellGrossQuote: Decimal;
  sellFeeQuote: Decimal;
  sellNetQuote: Decimal;
  costBasisSoldUsd: Decimal;
  signalPnlUsd: Decimal;
  netBps: Decimal;
  capacityParticipation: Decimal;
  targetBase: Decimal;
  bestBuyPrice: Decimal | null;
  bestSellPrice: Decimal | null;
  bestBuybackPrice: Decimal | null;
  bestReverseSellPrice: Decimal | null;
}
export interface DirectionStats {
  directionKey: string;
  identityKey: string;
  base: string;
  buyVenueId: string;
  sellVenueId: string;
  storedDirection: boolean;
  transferVerdict: string | null;
  samples: number;
  validSamples: number;
  staleSamples: number;
  missingBookSamples: number;
  emptySideSamples: number;
  executableSamples: number;
  fullCapacitySamples: number;
  observableEpisodes: number;
  fullCapacityEpisodes: number;
  medianNetBps: Decimal | null;
  medianExitDepthBase: Decimal | null;
  medianExitDepthUsd: Decimal | null;
  medianParticipation: Decimal | null;
  medianBuyLegUsdtNeed: Decimal | null;
  medianSellLegBaseNeed: Decimal | null;
  medianSellablePrice: Decimal | null;
  medianBuybackPrice: Decimal | null;
  medianReverseSellPrice: Decimal | null;
  medianAllBidDepthUsd: Decimal | null;
  medianBuybackCashNeedUsd: Decimal | null;
  medianBidDepthToBuybackRatio: Decimal | null;
  missingIdentitySamples: number;
  missingTransferSamples: number;
}
export interface PairStats {
  pairKey: string;
  identityKey: string;
  base: string;
  buyVenueId: string;
  sellVenueId: string;
  candidateKey: string;
  transferVerdict: string | null;
  transferReasons: string[];
  samples: number;
  unknownSamples: number;
  forwardExecutableSamples: number;
  reverseExecutableSamples: number;
  twoWayDepthSamples: number;
  twoWayProfitableSamples: number;
  forwardOnlySamples: number;
  reverseOnlySamples: number;
  neitherSamples: number;
  medianForwardNetBps: Decimal | null;
  medianReverseNetBps: Decimal | null;
  medianForwardParticipation: Decimal | null;
  medianReverseParticipation: Decimal | null;
  medianSellExitDepthUsd: Decimal | null;
  medianBuyExitDepthUsd: Decimal | null;
  medianAllBidDepthUsd: Decimal | null;
  medianBuybackCashNeedUsd: Decimal | null;
  medianBidDepthToBuybackRatio: Decimal | null;
  medianTwoWayDepthCapacityUsd: Decimal | null;
  medianTwoWayProfitableCapacityUsd: Decimal | null;
  missingIdentitySamples: number;
  missingTransferSamples: number;
}
export interface ForwardReversal {
  horizonMs: number;
  status: 'OBSERVED' | 'UNKNOWN';
  reason: string | null;
  observedAt: number | null;
  netBps: Decimal | null;
  reversionBps: Decimal | null;
  reversionFraction: Decimal | null;
  reverseRoundTripBps: Decimal | null;
  midGapBps: Decimal | null;
  midReversionBps: Decimal | null;
  trueReversal: boolean | null;
}
export interface ExitEpisode {
  episodeId: string;
  directionKey: string;
  candidateKey: string;
  identityKey: string;
  base: string;
  buyVenueId: string;
  sellVenueId: string;
  startAt: number;
  endAt: number;
  signalObservations: number;
  peakNetBps: Decimal;
  medianNetBps: Decimal;
  entryObservedAt: number;
  entryGapBps: Decimal;
  entryBuyAsk: Decimal | null;
  entrySellBid: Decimal | null;
  entryBuybackAsk: Decimal | null;
  entryReverseBid: Decimal | null;
  exitDepthBase: Decimal;
  exitDepthUsd: Decimal;
  allBidDepthUsd: Decimal;
  buybackCashNeedUsd: Decimal | null;
  buybackDepthCoverage: Decimal | null;
  bidDepthToBuybackRatio: Decimal | null;
  buyLegUsdtNeedUsd: Decimal;
  sellLegBaseNeed: Decimal;
  reversals: Record<string, ForwardReversal>;
}
export interface ReversalSummary {
  episodes: number;
  observedByHorizon: Record<string, number>;
  unknownByHorizon: Record<string, number>;
  unknownReasons: Record<string, number>;
  trueReversalEpisodes: number;
  trueReversalByHorizon: Record<string, number>;
}
export interface PolicyVenue {
  usdt: Decimal;
  qty: Decimal;
  costBasisUsd: Decimal;
  initialQty: Decimal;
}
export interface ReservePolicyResult {
  status: 'OK' | 'UNKNOWN';
  unknownReason: string | null;
  candidateKey: string;
  identityKey: string;
  base: string;
  buyVenueId: string;
  sellVenueId: string;
  reserveFraction: number;
  participationRate: number;
  initialCapitalUsd: Decimal;
  initialBaseUsd: Decimal;
  initialUsdtUsd: Decimal;
  initialBuyVenueUsdt: Decimal;
  initialSellVenueBaseUsd: Decimal;
  finalEquityUsd: Decimal | null;
  finalCashUsd: Decimal | null;
  finalBaseMarkUsd: Decimal | null;
  netPnlUsd: Decimal | null;
  holdPnlUsd: Decimal | null;
  deltaVsHoldUsd: Decimal | null;
  signalSpreadPnlUsd: Decimal;
  ledgerRealizedPnlUsd: Decimal;
  unrealizedPnlUsd: Decimal | null;
  forwardTrades: number;
  reverseTrades: number;
  filledVolumeUsd: Decimal;
  maxInventoryOffsetUsd: Decimal;
  maxInventoryOffsetPct: Decimal;
  unhedgedExposureUsd: Decimal | null;
  unhedgedExposurePct: Decimal | null;
  cashRequirementUsd: Decimal;
  baseRequirementUsd: Decimal;
  maxBuyLegUsdt: Decimal;
  maxSellLegBase: Decimal;
  minReservePct: Decimal | null;
  reserveBreaches: number;
  skippedUnknownObservations: number;
  unpricedFinalBase: Decimal;
}
export interface PolicySplitSummary {
  split: 'train' | 'test';
  reserveFraction: number;
  participationRate: number;
  candidateCount: number;
  unknownCandidates: number;
  netPnlUsd: Decimal;
  holdPnlUsd: Decimal;
  deltaVsHoldUsd: Decimal;
  signalSpreadPnlUsd: Decimal;
  ledgerRealizedPnlUsd: Decimal;
  forwardTrades: number;
  reverseTrades: number;
  filledVolumeUsd: Decimal;
  maxInventoryOffsetUsd: Decimal;
  unhedgedExposureUsd: Decimal;
}
export type ExitQualityVerdict = 'TWO_WAY' | 'PERMANENT_DISLOCATION' | 'UNKNOWN' | 'NO_SIGNAL';
export type CandidateAction = 'ADD' | 'WATCH' | 'REMOVE';
export interface ExitQualityMetrics {
  forwardExecutableSamples: number;
  reverseExecutableSamples: number;
  twoWayProfitableSamples: number;
  reverseTrades: number;
  trueReversalEpisodes: number;
  medianReverseNetBps: Decimal | null;
  medianEntryGapBps: Decimal | null;
}
export interface CandidateAnalysis {
  pair: PairStats;
  trainEpisodes: ExitEpisode[];
  testEpisodes: ExitEpisode[];
  trainReversals: ReversalSummary;
  testReversals: ReversalSummary;
  trainPolicy: ReservePolicyResult;
  testPolicy: ReservePolicyResult;
}
export interface CandidateRankingRow {
  rank: number;
  candidateKey: string;
  identityKey: string;
  base: string;
  buyVenueId: string;
  sellVenueId: string;
  transferVerdict: string | null;
  trainForwardEpisodes: number;
  testForwardEpisodes: number;
  testTwoWayDepthSamples: number;
  testTwoWayProfitableSamples: number;
  testForwardTrades: number;
  testReverseTrades: number;
  testObservedReversalEpisodes: number;
  testTrueReversalEpisodes: number;
  trainNetPnlUsd: Decimal | null;
  testNetPnlUsd: Decimal | null;
  testHoldPnlUsd: Decimal | null;
  testDeltaVsHoldUsd: Decimal | null;
  testMaxInventoryOffsetUsd: Decimal | null;
  testUnhedgedExposureUsd: Decimal | null;
  verdict: ExitQualityVerdict;
  action: CandidateAction;
  rationale: string;
}
const ZERO = new Decimal(0);
const ONE = new Decimal(1);
const TEN_THOUSAND = new Decimal(10_000);

export function asDecimal(value: string | number | Decimal): Decimal {
  return value instanceof Decimal ? new Decimal(value) : new Decimal(String(value));
}
export function formatDecimal(value: Decimal | null, digits = 10): string {
  return value === null ? '' : value.toFixed(digits);
}
function median(values: readonly Decimal[]): Decimal | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((left, right) => left.comparedTo(right));
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[middle]!
    : sorted[middle - 1]!.plus(sorted[middle]!).div(2);
}
function feeRate(bps: Decimal): Decimal {
  return bps.div(TEN_THOUSAND);
}
function sumLevels(levels: readonly BookLevel[]): { base: Decimal; usd: Decimal } {
  let base = ZERO;
  let usd = ZERO;
  for (const level of levels) {
    base = base.plus(level.amount);
    usd = usd.plus(level.amount.mul(level.price));
  }
  return { base, usd };
}
function walkBuyBase(
  asks: readonly BookLevel[],
  requestedBase: Decimal,
): { baseAmount: Decimal; quoteSpent: Decimal; filled: boolean } {
  let remaining = requestedBase;
  let quoteSpent = ZERO;
  let baseAmount = ZERO;
  for (const level of asks) {
    if (remaining.lte(0)) break;
    const take = Decimal.min(remaining, level.amount);
    baseAmount = baseAmount.plus(take);
    quoteSpent = quoteSpent.plus(take.mul(level.price));
    remaining = remaining.minus(take);
  }
  return { baseAmount, quoteSpent, filled: remaining.lte(0) };
}
function quoteForBase(asks: readonly BookLevel[], base: Decimal): Decimal | null {
  const walk = walkBuyBase(asks, base);
  return walk.filled ? walk.quoteSpent : null;
}
function failedPlan(
  buyVenueId: string,
  sellVenueId: string,
  failure: string,
  buyBook: ExitBook | null,
  sellBook: ExitBook | null,
): DirectionPlan {
  const buyDepth = buyBook ? sumLevels(buyBook.asks) : { base: ZERO, usd: ZERO };
  const sellBidDepth = sellBook ? sumLevels(sellBook.bids) : { base: ZERO, usd: ZERO };
  return {
    ok: false,
    failure,
    buyVenueId,
    sellVenueId,
    buyDepthBase: buyDepth.base,
    buyDepthUsd: buyDepth.usd,
    buyBidDepthUsd: buyBook ? sumLevels(buyBook.bids).usd : ZERO,
    sellBidDepthBase: sellBidDepth.base,
    sellBidDepthUsd: sellBidDepth.usd,
    sellAskDepthBase: sellBook ? sumLevels(sellBook.asks).base : ZERO,
    buyBidDepthBase: buyBook ? sumLevels(buyBook.bids).base : ZERO,
    grossBase: ZERO,
    netBase: ZERO,
    soldBase: ZERO,
    residualBase: ZERO,
    quoteSpent: ZERO,
    sellGrossQuote: ZERO,
    sellFeeQuote: ZERO,
    sellNetQuote: ZERO,
    costBasisSoldUsd: ZERO,
    signalPnlUsd: ZERO,
    netBps: ZERO,
    capacityParticipation: ZERO,
    targetBase: ZERO,
    bestBuyPrice: buyBook?.asks[0]?.price ?? null,
    bestSellPrice: sellBook?.bids[0]?.price ?? null,
    bestBuybackPrice: sellBook?.asks[0]?.price ?? null,
    bestReverseSellPrice: buyBook?.bids[0]?.price ?? null,
  };
}
export interface PlanDirectionInput {
  buyBook: ExitBook | null;
  sellBook: ExitBook | null;
  buyVenueId: string;
  sellVenueId: string;
  buyFeeBps: Decimal;
  sellFeeBps: Decimal;
  quoteCapUsd: Decimal;
  sellBaseCap?: Decimal | undefined;
}
export function planDirection(input: PlanDirectionInput): DirectionPlan {
  const { buyBook, sellBook } = input;
  if (!buyBook || !sellBook)
    return failedPlan(input.buyVenueId, input.sellVenueId, 'missing_book', buyBook, sellBook);
  if (buyBook.asks.length === 0 || sellBook.bids.length === 0)
    return failedPlan(input.buyVenueId, input.sellVenueId, 'empty_side', buyBook, sellBook);
  if (input.quoteCapUsd.lte(0))
    return failedPlan(input.buyVenueId, input.sellVenueId, 'zero_quote_cap', buyBook, sellBook);
  const buyDepth = sumLevels(buyBook.asks);
  const sellBidDepth = sumLevels(sellBook.bids);
  const buyFee = feeRate(input.buyFeeBps);
  const sellFee = feeRate(input.sellFeeBps);
  if (buyFee.gte(1))
    return failedPlan(input.buyVenueId, input.sellVenueId, 'invalid_buy_fee', buyBook, sellBook);
  const bestBuyPrice = buyBook.asks[0]!.price;
  const targetBase = input.quoteCapUsd.div(bestBuyPrice);
  const buyWalk = walkBuyAsks(buyBook.asks, input.quoteCapUsd);
  if (buyWalk.baseAmount.lte(0))
    return failedPlan(
      input.buyVenueId,
      input.sellVenueId,
      'insufficient_buy_depth',
      buyBook,
      sellBook,
    );
  const sellBaseCap = input.sellBaseCap ?? sellBidDepth.base;
  const maxSellableNet = Decimal.min(sellBaseCap, sellBidDepth.base);
  if (maxSellableNet.lte(0))
    return failedPlan(input.buyVenueId, input.sellVenueId, 'no_sell_capacity', buyBook, sellBook);
  const maxGrossBySell = maxSellableNet.div(ONE.minus(buyFee));
  const grossBase = Decimal.min(buyWalk.baseAmount, maxGrossBySell);
  if (grossBase.lte(0))
    return failedPlan(input.buyVenueId, input.sellVenueId, 'no_feasible_size', buyBook, sellBook);
  const quoteSpent = quoteForBase(buyBook.asks, grossBase);
  if (quoteSpent === null)
    return failedPlan(
      input.buyVenueId,
      input.sellVenueId,
      'insufficient_buy_depth',
      buyBook,
      sellBook,
    );
  const netBase = grossBase.minus(grossBase.mul(buyFee));
  if (netBase.lte(0))
    return failedPlan(input.buyVenueId, input.sellVenueId, 'no_net_base', buyBook, sellBook);
  const soldBase = Decimal.min(netBase, maxSellableNet);
  if (soldBase.lte(0))
    return failedPlan(input.buyVenueId, input.sellVenueId, 'no_sell_capacity', buyBook, sellBook);
  const sellWalk = walkSellBids(sellBook.bids, soldBase);
  if (!sellWalk.filled)
    return failedPlan(
      input.buyVenueId,
      input.sellVenueId,
      'insufficient_sell_depth',
      buyBook,
      sellBook,
    );
  const sellFeeQuote = sellWalk.quoteReceived.mul(sellFee);
  const sellNetQuote = sellWalk.quoteReceived.minus(sellFeeQuote);
  const costBasisSoldUsd = quoteSpent.mul(soldBase).div(netBase);
  const signalPnlUsd = sellNetQuote.minus(costBasisSoldUsd);
  return {
    ok: true,
    failure: null,
    buyVenueId: input.buyVenueId,
    sellVenueId: input.sellVenueId,
    buyDepthBase: buyDepth.base,
    buyDepthUsd: buyDepth.usd,
    buyBidDepthUsd: buyBook ? sumLevels(buyBook.bids).usd : ZERO,
    sellBidDepthBase: sellBidDepth.base,
    sellBidDepthUsd: sellBidDepth.usd,
    sellAskDepthBase: sumLevels(sellBook.asks).base,
    buyBidDepthBase: sumLevels(buyBook.bids).base,
    grossBase,
    netBase,
    soldBase,
    residualBase: netBase.minus(soldBase),
    quoteSpent,
    sellGrossQuote: sellWalk.quoteReceived,
    sellFeeQuote,
    sellNetQuote,
    costBasisSoldUsd,
    signalPnlUsd,
    netBps: signalPnlUsd.div(quoteSpent).mul(TEN_THOUSAND),
    capacityParticipation: soldBase.mul(bestBuyPrice).div(input.quoteCapUsd),
    targetBase,
    bestBuyPrice,
    bestSellPrice: sellBook.bids[0]!.price,
    bestBuybackPrice: sellBook.asks[0]?.price ?? null,
    bestReverseSellPrice: buyBook.bids[0]?.price ?? null,
  };
}
export function planForObservation(
  observation: ExitObservation,
  direction: 'forward' | 'reverse',
  quoteCapUsd: Decimal,
  sellBaseCap?: Decimal,
): DirectionPlan {
  if (direction === 'forward')
    return planDirection({
      buyBook: observation.buyBook,
      sellBook: observation.sellBook,
      buyVenueId: observation.buyVenueId,
      sellVenueId: observation.sellVenueId,
      buyFeeBps: observation.buyFeeBps,
      sellFeeBps: observation.sellFeeBps,
      quoteCapUsd,
      sellBaseCap,
    });
  return planDirection({
    buyBook: observation.sellBook,
    sellBook: observation.buyBook,
    buyVenueId: observation.sellVenueId,
    sellVenueId: observation.buyVenueId,
    buyFeeBps: observation.sellFeeBps,
    sellFeeBps: observation.buyFeeBps,
    quoteCapUsd,
    sellBaseCap,
  });
}
export function directionKeyOf(
  observation: ExitObservation,
  direction: 'forward' | 'reverse',
): string {
  return direction === 'forward'
    ? `${observation.identityKey}|${observation.buyVenueId}->${observation.sellVenueId}`
    : `${observation.identityKey}|${observation.sellVenueId}->${observation.buyVenueId}`;
}
function midPrice(book: ExitBook | null): Decimal | null {
  const bid = book?.bids[0]?.price;
  const ask = book?.asks[0]?.price;
  return bid && ask ? bid.plus(ask).div(2) : null;
}
export function midGapBps(observation: ExitObservation): Decimal | null {
  const buyMid = midPrice(observation.buyBook);
  const sellMid = midPrice(observation.sellBook);
  return buyMid && sellMid && buyMid.gt(0) ? sellMid.div(buyMid).minus(1).mul(TEN_THOUSAND) : null;
}
export function summarizeDirectionStats(
  observations: readonly ExitObservation[],
  config: Pick<ExitQualityConfig, 'minNetBps' | 'targetNotionalUsd' | 'episodeGapMs'>,
): DirectionStats[] {
  const groups = new Map<
    string,
    { observation: ExitObservation; direction: 'forward' | 'reverse' }[]
  >();
  for (const observation of observations) {
    for (const direction of ['forward', 'reverse'] as const) {
      const key = directionKeyOf(observation, direction);
      const list = groups.get(key) ?? [];
      list.push({ observation, direction });
      groups.set(key, list);
    }
  }
  const result: DirectionStats[] = [];
  for (const [key, group] of groups) {
    const first = group[0]!;
    const observation = first.observation;
    const direction = first.direction;
    const directionObservations = group
      .map((item) => item.observation)
      .sort((left, right) => left.observedAt - right.observedAt || left.rowId - right.rowId);
    const stats: DirectionStats = {
      directionKey: key,
      identityKey: observation.identityKey,
      base: observation.base,
      buyVenueId: direction === 'forward' ? observation.buyVenueId : observation.sellVenueId,
      sellVenueId: direction === 'forward' ? observation.sellVenueId : observation.buyVenueId,
      storedDirection: direction === 'forward',
      transferVerdict: observation.transferVerdict,
      samples: group.length,
      validSamples: 0,
      staleSamples: 0,
      missingBookSamples: 0,
      emptySideSamples: 0,
      executableSamples: 0,
      fullCapacitySamples: 0,
      observableEpisodes: 0,
      fullCapacityEpisodes: 0,
      medianNetBps: null,
      medianExitDepthBase: null,
      medianExitDepthUsd: null,
      medianParticipation: null,
      medianBuyLegUsdtNeed: null,
      medianSellLegBaseNeed: null,
      medianSellablePrice: null,
      medianBuybackPrice: null,
      medianReverseSellPrice: null,
      medianAllBidDepthUsd: null,
      medianBuybackCashNeedUsd: null,
      medianBidDepthToBuybackRatio: null,
      missingIdentitySamples: 0,
      missingTransferSamples: 0,
    };
    const nets: Decimal[] = [];
    const depthsBase: Decimal[] = [];
    const depthsUsd: Decimal[] = [];
    const participations: Decimal[] = [];
    const buyNeed: Decimal[] = [];
    const sellNeed: Decimal[] = [];
    const sellablePrices: Decimal[] = [];
    const buybackPrices: Decimal[] = [];
    const reversePrices: Decimal[] = [];
    const allBidDepths: Decimal[] = [];
    const buybackNeeds: Decimal[] = [];
    const bidRatios: Decimal[] = [];
    let lastForwardSignalAt: number | null = null;
    for (const item of directionObservations) {
      if (item.stale) stats.staleSamples += 1;
      if (!item.identity) stats.missingIdentitySamples += 1;
      if (!item.transferVerdict) stats.missingTransferSamples += 1;
      const plan = planForObservation(item, direction, config.targetNotionalUsd);
      if (!plan.ok) {
        if (plan.failure === 'missing_book') stats.missingBookSamples += 1;
        else if (plan.failure === 'empty_side') stats.emptySideSamples += 1;
        continue;
      }
      stats.validSamples += 1;
      nets.push(plan.netBps);
      depthsBase.push(plan.sellBidDepthBase);
      depthsUsd.push(plan.sellBidDepthUsd);
      participations.push(plan.capacityParticipation);
      buyNeed.push(plan.quoteSpent);
      sellNeed.push(plan.targetBase);
      if (plan.bestSellPrice) sellablePrices.push(plan.bestSellPrice);
      if (plan.bestBuybackPrice) buybackPrices.push(plan.bestBuybackPrice);
      if (plan.bestReverseSellPrice) reversePrices.push(plan.bestReverseSellPrice);
      const allBid = plan.buyBidDepthUsd.plus(plan.sellBidDepthUsd);
      allBidDepths.push(allBid);
      const buyback =
        item.sellBook && plan.soldBase.gt(0)
          ? quoteForBase(item.sellBook.asks, plan.soldBase)
          : null;
      if (buyback !== null && buyback.gt(0)) {
        buybackNeeds.push(buyback);
        bidRatios.push(allBid.div(buyback));
      } else buybackNeeds.push(ZERO);
      if (plan.netBps.gte(config.minNetBps)) {
        stats.executableSamples += 1;
        if (
          lastForwardSignalAt === null ||
          item.observedAt - lastForwardSignalAt > config.episodeGapMs
        )
          stats.observableEpisodes += 1;
        lastForwardSignalAt = item.observedAt;
      }
      if (plan.netBps.gte(config.minNetBps) && plan.capacityParticipation.gte(asDecimal('0.999')))
        stats.fullCapacitySamples += 1;
    }
    stats.medianNetBps = median(nets);
    stats.medianExitDepthBase = median(depthsBase);
    stats.medianExitDepthUsd = median(depthsUsd);
    stats.medianParticipation = median(participations);
    stats.medianBuyLegUsdtNeed = median(buyNeed);
    stats.medianSellLegBaseNeed = median(sellNeed);
    stats.medianSellablePrice = median(sellablePrices);
    stats.medianBuybackPrice = median(buybackPrices);
    stats.medianReverseSellPrice = median(reversePrices);
    stats.medianAllBidDepthUsd = median(allBidDepths);
    stats.medianBuybackCashNeedUsd = median(buybackNeeds);
    stats.medianBidDepthToBuybackRatio = median(bidRatios);
    stats.fullCapacityEpisodes =
      stats.fullCapacitySamples > 0 ? Math.max(1, stats.observableEpisodes) : 0;
    result.push(stats);
  }
  return result.sort((left, right) => left.directionKey.localeCompare(right.directionKey));
}

export function summarizePairStats(
  observations: readonly ExitObservation[],
  config: Pick<ExitQualityConfig, 'minNetBps' | 'targetNotionalUsd'>,
): PairStats[] {
  const groups = new Map<string, ExitObservation[]>();
  for (const observation of observations) {
    const key = `${observation.candidateKey}|${observation.identityKey}|${observation.buyVenueId}|${observation.sellVenueId}`;
    const list = groups.get(key) ?? [];
    list.push(observation);
    groups.set(key, list);
  }
  const result: PairStats[] = [];
  for (const [key, group] of groups) {
    const first = group[0]!;
    const sorted = [...group].sort(
      (left, right) => left.observedAt - right.observedAt || left.rowId - right.rowId,
    );
    const stats: PairStats = {
      pairKey: key,
      identityKey: first.identityKey,
      base: first.base,
      buyVenueId: first.buyVenueId,
      sellVenueId: first.sellVenueId,
      candidateKey: first.candidateKey,
      transferVerdict: first.transferVerdict,
      transferReasons: first.transferReasons,
      samples: sorted.length,
      unknownSamples: 0,
      forwardExecutableSamples: 0,
      reverseExecutableSamples: 0,
      twoWayDepthSamples: 0,
      twoWayProfitableSamples: 0,
      forwardOnlySamples: 0,
      reverseOnlySamples: 0,
      neitherSamples: 0,
      medianForwardNetBps: null,
      medianReverseNetBps: null,
      medianForwardParticipation: null,
      medianReverseParticipation: null,
      medianSellExitDepthUsd: null,
      medianBuyExitDepthUsd: null,
      medianAllBidDepthUsd: null,
      medianBuybackCashNeedUsd: null,
      medianBidDepthToBuybackRatio: null,
      medianTwoWayDepthCapacityUsd: null,
      medianTwoWayProfitableCapacityUsd: null,
      missingIdentitySamples: 0,
      missingTransferSamples: 0,
    };
    const forwardNets: Decimal[] = [];
    const reverseNets: Decimal[] = [];
    const forwardParticipations: Decimal[] = [];
    const reverseParticipations: Decimal[] = [];
    const sellDepths: Decimal[] = [];
    const buyDepths: Decimal[] = [];
    const allBidDepths: Decimal[] = [];
    const buybackNeeds: Decimal[] = [];
    const bidRatios: Decimal[] = [];
    const twoWayDepthCapacities: Decimal[] = [];
    const twoWayProfitableCapacities: Decimal[] = [];
    for (const observation of sorted) {
      if (!observation.identity) stats.missingIdentitySamples += 1;
      if (!observation.transferVerdict) stats.missingTransferSamples += 1;
      const forward = planForObservation(observation, 'forward', config.targetNotionalUsd);
      const reverse = planForObservation(observation, 'reverse', config.targetNotionalUsd);
      if (!forward.ok || !reverse.ok) {
        stats.unknownSamples += 1;
        continue;
      }
      forwardNets.push(forward.netBps);
      reverseNets.push(reverse.netBps);
      forwardParticipations.push(forward.capacityParticipation);
      reverseParticipations.push(reverse.capacityParticipation);
      sellDepths.push(forward.sellBidDepthUsd);
      buyDepths.push(reverse.sellBidDepthUsd);
      const allBid = forward.buyBidDepthUsd.plus(forward.sellBidDepthUsd);
      allBidDepths.push(allBid);
      const buyback =
        observation.sellBook && forward.soldBase.gt(0)
          ? quoteForBase(observation.sellBook.asks, forward.soldBase)
          : null;
      if (buyback !== null && buyback.gt(0)) {
        buybackNeeds.push(buyback);
        bidRatios.push(allBid.div(buyback));
      } else buybackNeeds.push(ZERO);
      const forwardOk = forward.netBps.gte(config.minNetBps);
      const reverseOk = reverse.netBps.gte(config.minNetBps);
      if (forward.capacityParticipation.gt(0) && reverse.capacityParticipation.gt(0)) {
        stats.twoWayDepthSamples += 1;
        twoWayDepthCapacities.push(Decimal.min(forward.quoteSpent, reverse.quoteSpent));
      }
      if (forwardOk) stats.forwardExecutableSamples += 1;
      if (reverseOk) stats.reverseExecutableSamples += 1;
      if (forwardOk && reverseOk) {
        stats.twoWayProfitableSamples += 1;
        twoWayProfitableCapacities.push(Decimal.min(forward.quoteSpent, reverse.quoteSpent));
      } else if (forwardOk) stats.forwardOnlySamples += 1;
      else if (reverseOk) stats.reverseOnlySamples += 1;
      else stats.neitherSamples += 1;
    }
    stats.medianForwardNetBps = median(forwardNets);
    stats.medianReverseNetBps = median(reverseNets);
    stats.medianForwardParticipation = median(forwardParticipations);
    stats.medianReverseParticipation = median(reverseParticipations);
    stats.medianSellExitDepthUsd = median(sellDepths);
    stats.medianBuyExitDepthUsd = median(buyDepths);
    stats.medianAllBidDepthUsd = median(allBidDepths);
    stats.medianBuybackCashNeedUsd = median(buybackNeeds);
    stats.medianBidDepthToBuybackRatio = median(bidRatios);
    stats.medianTwoWayDepthCapacityUsd = median(twoWayDepthCapacities);
    stats.medianTwoWayProfitableCapacityUsd = median(twoWayProfitableCapacities);
    result.push(stats);
  }
  return result.sort((left, right) => left.candidateKey.localeCompare(right.candidateKey));
}

export interface SplitObservations {
  cutoff: number;
  train: ExitObservation[];
  test: ExitObservation[];
}
export function splitObservations(
  observations: readonly ExitObservation[],
  trainFraction: number,
): SplitObservations {
  if (!Number.isFinite(trainFraction) || trainFraction <= 0 || trainFraction >= 1)
    throw new Error('trainFraction must be between 0 and 1');
  if (observations.length === 0) return { cutoff: 0, train: [], test: [] };
  const start = Math.min(...observations.map((observation) => observation.observedAt));
  const end = Math.max(...observations.map((observation) => observation.observedAt));
  const cutoff = start + Math.floor((end - start) * trainFraction);
  return {
    cutoff,
    train: observations.filter((observation) => observation.observedAt <= cutoff),
    test: observations.filter((observation) => observation.observedAt > cutoff),
  };
}
function observationsForCandidate(
  observations: readonly ExitObservation[],
  candidateKey: string,
): ExitObservation[] {
  return observations
    .filter((observation) => observation.candidateKey === candidateKey)
    .sort((left, right) => left.observedAt - right.observedAt || left.rowId - right.rowId);
}

export function computeForwardReversal(input: {
  entry: ExitObservation;
  entryPlan: DirectionPlan;
  observations: readonly ExitObservation[];
  horizonMs: number;
  splitEnd: number;
  minNetBps: Decimal;
}): ForwardReversal {
  const { entry, entryPlan, horizonMs, splitEnd } = input;
  const base: ForwardReversal = {
    horizonMs,
    status: 'UNKNOWN',
    reason: null,
    observedAt: null,
    netBps: null,
    reversionBps: null,
    reversionFraction: null,
    reverseRoundTripBps: null,
    midGapBps: null,
    midReversionBps: null,
    trueReversal: null,
  };
  if (entry.observedAt + horizonMs > splitEnd) return { ...base, reason: 'beyond_split_end' };
  const eligible = input.observations.filter(
    (observation) =>
      observation.observedAt > entry.observedAt &&
      observation.observedAt <= entry.observedAt + horizonMs &&
      observation.observedAt >= entry.observedAt + horizonMs * 0.5,
  );
  const horizon = eligible[eligible.length - 1];
  if (!horizon) return { ...base, reason: 'missing_future_observation' };
  if (horizon.stale) return { ...base, reason: 'stale_future_observation' };
  if (!horizon.buyBook || !horizon.sellBook)
    return { ...base, reason: 'missing_future_book', observedAt: horizon.observedAt };
  const entryGap = midGapBps(entry);
  const horizonGap = midGapBps(horizon);
  const horizonForward = planForObservation(horizon, 'forward', entryPlan.quoteSpent);
  const horizonReverse = planForObservation(horizon, 'reverse', entryPlan.quoteSpent);
  if (!horizonForward.ok || !horizonReverse.ok)
    return { ...base, reason: 'no_future_executable_plan', observedAt: horizon.observedAt };
  if (entryGap === null || horizonGap === null)
    return { ...base, reason: 'missing_mid_price', observedAt: horizon.observedAt };
  const exitSell = horizon.buyBook
    ? walkSellBids(horizon.buyBook.bids, entryPlan.netBase)
    : { baseAmount: ZERO, quoteReceived: ZERO, filled: false };
  if (!exitSell.filled)
    return { ...base, reason: 'insufficient_exit_bid_depth', observedAt: horizon.observedAt };
  const buybackGrossBase = entryPlan.soldBase.div(ONE.minus(feeRate(horizon.sellFeeBps)));
  const buyback = horizon.sellBook
    ? walkBuyBase(horizon.sellBook.asks, buybackGrossBase)
    : { baseAmount: ZERO, quoteSpent: ZERO, filled: false };
  if (!buyback.filled)
    return { ...base, reason: 'insufficient_buyback_ask_depth', observedAt: horizon.observedAt };
  const exitSellNet = exitSell.quoteReceived.mul(ONE.minus(feeRate(horizon.buyFeeBps)));
  const roundTripPnl = entryPlan.sellNetQuote
    .minus(entryPlan.quoteSpent)
    .plus(exitSellNet)
    .minus(buyback.quoteSpent);
  const roundTripBps = entryPlan.quoteSpent.gt(0)
    ? roundTripPnl.div(entryPlan.quoteSpent).mul(TEN_THOUSAND)
    : null;
  const reversionBps = entryGap.minus(horizonGap);
  const trueReversal = roundTripBps !== null && roundTripBps.gte(0);
  return {
    horizonMs,
    status: 'OBSERVED',
    reason: null,
    observedAt: horizon.observedAt,
    netBps: horizonForward.netBps,
    reversionBps,
    reversionFraction: entryGap.abs().gt(0) ? reversionBps.div(entryGap.abs()) : null,
    reverseRoundTripBps: roundTripBps,
    midGapBps: horizonGap,
    midReversionBps: reversionBps,
    trueReversal,
  };
}

export interface BuildEpisodesInput {
  observations: readonly ExitObservation[];
  candidateKey: string;
  direction: 'forward' | 'reverse';
  config: Pick<
    ExitQualityConfig,
    'minNetBps' | 'targetNotionalUsd' | 'episodeGapMs' | 'horizonsMs'
  >;
  splitEnd: number;
}
export function buildEpisodes(input: BuildEpisodesInput): ExitEpisode[] {
  const group = observationsForCandidate(input.observations, input.candidateKey);
  const signals: Array<{ observation: ExitObservation; plan: DirectionPlan }> = [];
  for (const observation of group) {
    const plan = planForObservation(observation, input.direction, input.config.targetNotionalUsd);
    if (plan.ok && plan.netBps.gte(input.config.minNetBps) && plan.soldBase.gt(0))
      signals.push({ observation, plan });
  }
  const episodes: ExitEpisode[] = [];
  let current: typeof signals = [];
  const closeEpisode = (): void => {
    if (current.length === 0) return;
    const first = current[0]!;
    const nets = current.map((item) => item.plan.netBps);
    const peak = nets.reduce((best, value) => (value.gt(best) ? value : best), nets[0]!);
    const entry = first.observation;
    const entryPlan = first.plan;
    const entryGap = midGapBps(entry) ?? ZERO;
    const allBidDepthUsd = entryPlan.buyBidDepthUsd.plus(entryPlan.sellBidDepthUsd);
    const buybackCashNeedUsd = entry.sellBook
      ? quoteForBase(entry.sellBook.asks, entryPlan.soldBase)
      : null;
    const buybackDepthCoverage =
      entry.sellBook && entryPlan.soldBase.gt(0)
        ? Decimal.min(
            entry.sellBook.asks.reduce((sum, level) => sum.plus(level.amount), ZERO),
            entryPlan.soldBase,
          ).div(entryPlan.soldBase)
        : null;
    const reversals: Record<string, ForwardReversal> = {};
    for (const horizonMs of input.config.horizonsMs)
      reversals[String(horizonMs)] = computeForwardReversal({
        entry,
        entryPlan,
        observations: group,
        horizonMs,
        splitEnd: input.splitEnd,
        minNetBps: input.config.minNetBps,
      });
    episodes.push({
      episodeId: `${input.candidateKey}|${input.direction}|${entry.observedAt}`,
      directionKey: directionKeyOf(entry, input.direction),
      candidateKey: entry.candidateKey,
      identityKey: entry.identityKey,
      base: entry.base,
      buyVenueId: input.direction === 'forward' ? entry.buyVenueId : entry.sellVenueId,
      sellVenueId: input.direction === 'forward' ? entry.sellVenueId : entry.buyVenueId,
      startAt: entry.observedAt,
      endAt: current[current.length - 1]!.observation.observedAt,
      signalObservations: current.length,
      peakNetBps: peak,
      medianNetBps: median(nets) ?? ZERO,
      entryObservedAt: entry.observedAt,
      entryGapBps: entryGap,
      entryBuyAsk: entryPlan.bestBuyPrice,
      entrySellBid: entryPlan.bestSellPrice,
      entryBuybackAsk: entryPlan.bestBuybackPrice,
      entryReverseBid: entryPlan.bestReverseSellPrice,
      exitDepthBase: entryPlan.sellBidDepthBase,
      exitDepthUsd: entryPlan.sellBidDepthUsd,
      allBidDepthUsd,
      buybackCashNeedUsd,
      buybackDepthCoverage,
      bidDepthToBuybackRatio:
        buybackCashNeedUsd && buybackCashNeedUsd.gt(0)
          ? allBidDepthUsd.div(buybackCashNeedUsd)
          : null,
      buyLegUsdtNeedUsd: entryPlan.quoteSpent,
      sellLegBaseNeed: entryPlan.targetBase,
      reversals,
    });
    current = [];
  };
  for (const signal of signals) {
    const previous = current[current.length - 1];
    if (
      previous &&
      signal.observation.observedAt - previous.observation.observedAt > input.config.episodeGapMs
    )
      closeEpisode();
    current.push(signal);
  }
  closeEpisode();
  return episodes;
}

export function summarizeReversals(
  episodes: readonly ExitEpisode[],
  horizonsMs: readonly number[],
): ReversalSummary {
  const result: ReversalSummary = {
    episodes: episodes.length,
    observedByHorizon: {},
    unknownByHorizon: {},
    unknownReasons: {},
    trueReversalEpisodes: 0,
    trueReversalByHorizon: {},
  };
  for (const horizon of horizonsMs) {
    result.observedByHorizon[String(horizon)] = 0;
    result.unknownByHorizon[String(horizon)] = 0;
    result.trueReversalByHorizon[String(horizon)] = 0;
  }
  let episodesWithTrueReversal = 0;
  for (const episode of episodes) {
    let episodeHasTrueReversal = false;
    for (const horizon of horizonsMs) {
      const reversal = episode.reversals[String(horizon)];
      if (!reversal) continue;
      if (reversal.status === 'OBSERVED') {
        result.observedByHorizon[String(horizon)]! += 1;
        if (reversal.trueReversal) {
          result.trueReversalByHorizon[String(horizon)]! += 1;
          episodeHasTrueReversal = true;
        }
      } else {
        result.unknownByHorizon[String(horizon)]! += 1;
        const reason = reversal.reason ?? 'unknown';
        result.unknownReasons[reason] = (result.unknownReasons[reason] ?? 0) + 1;
      }
    }
    if (episodeHasTrueReversal) episodesWithTrueReversal += 1;
  }
  result.trueReversalEpisodes = episodesWithTrueReversal;
  return result;
}
function markBase(
  book: ExitBook | null,
  qty: Decimal,
  feeBps: Decimal,
): { markUsd: Decimal; unpricedBase: Decimal } {
  if (!book || qty.lte(0)) return { markUsd: ZERO, unpricedBase: ZERO };
  const sell = walkSellBids(book.bids, qty);
  return {
    markUsd: sell.quoteReceived.mul(ONE.minus(feeRate(feeBps))),
    unpricedBase: qty.minus(sell.baseAmount),
  };
}

export interface RunReservePolicyInput {
  observations: readonly ExitObservation[];
  candidateKey: string;
  reserveFraction: number;
  participationRate: number;
  config: Pick<
    ExitQualityConfig,
    'minNetBps' | 'targetNotionalUsd' | 'capitalPerIdentityUsd' | 'initialInventoryPct'
  >;
}

export function runReservePolicy(input: RunReservePolicyInput): ReservePolicyResult {
  const group = observationsForCandidate(input.observations, input.candidateKey);
  const first = group.find(
    (observation) =>
      !observation.stale &&
      observation.buyBook &&
      observation.sellBook &&
      observation.buyBook.asks.length > 0 &&
      observation.sellBook.asks.length > 0 &&
      observation.buyBook.bids.length > 0 &&
      observation.sellBook.bids.length > 0,
  );
  const baseResult: ReservePolicyResult = {
    status: 'UNKNOWN',
    unknownReason: null,
    candidateKey: input.candidateKey,
    identityKey: group[0]?.identityKey ?? '',
    base: group[0]?.base ?? '',
    buyVenueId: group[0]?.buyVenueId ?? '',
    sellVenueId: group[0]?.sellVenueId ?? '',
    reserveFraction: input.reserveFraction,
    participationRate: input.participationRate,
    initialCapitalUsd: input.config.capitalPerIdentityUsd,
    initialBaseUsd: input.config.capitalPerIdentityUsd.mul(input.config.initialInventoryPct),
    initialUsdtUsd: input.config.capitalPerIdentityUsd.mul(
      ONE.minus(input.config.initialInventoryPct),
    ),
    initialBuyVenueUsdt: ZERO,
    initialSellVenueBaseUsd: ZERO,
    finalEquityUsd: null,
    finalCashUsd: null,
    finalBaseMarkUsd: null,
    netPnlUsd: null,
    holdPnlUsd: null,
    deltaVsHoldUsd: null,
    signalSpreadPnlUsd: ZERO,
    ledgerRealizedPnlUsd: ZERO,
    unrealizedPnlUsd: null,
    forwardTrades: 0,
    reverseTrades: 0,
    filledVolumeUsd: ZERO,
    maxInventoryOffsetUsd: ZERO,
    maxInventoryOffsetPct: ZERO,
    unhedgedExposureUsd: null,
    unhedgedExposurePct: null,
    cashRequirementUsd: ZERO,
    baseRequirementUsd: ZERO,
    maxBuyLegUsdt: ZERO,
    maxSellLegBase: ZERO,
    minReservePct: null,
    reserveBreaches: 0,
    skippedUnknownObservations: 0,
    unpricedFinalBase: ZERO,
  };
  if (!first) return { ...baseResult, unknownReason: 'missing_initial_book' };
  const buyAsk = first.buyBook!.asks[0]!.price;
  const sellAsk = first.sellBook!.asks[0]!.price;
  if (buyAsk.lte(0) || sellAsk.lte(0))
    return { ...baseResult, unknownReason: 'invalid_initial_price' };
  const baseUsd = input.config.capitalPerIdentityUsd.mul(input.config.initialInventoryPct);
  const usdtUsd = input.config.capitalPerIdentityUsd.minus(baseUsd);
  const basePerVenueUsd = baseUsd.div(2);
  const usdtPerVenue = usdtUsd.div(2);
  // R3 fix: the seed buys spend real taker fees, so the base inventory actually
  // acquired is (spend / ask) * (1 - feeRate). The previous fee-free seed
  // overstated final equity by spend * feeRate * markFeeFactor.
  const buyFeeFactor = ONE.minus(feeRate(first.buyFeeBps));
  const sellFeeFactor = ONE.minus(feeRate(first.sellFeeBps));
  const buyVenue: PolicyVenue = {
    usdt: new Decimal(usdtPerVenue),
    qty: basePerVenueUsd.div(buyAsk).mul(buyFeeFactor),
    costBasisUsd: new Decimal(basePerVenueUsd),
    initialQty: basePerVenueUsd.div(buyAsk).mul(buyFeeFactor),
  };
  const sellVenue: PolicyVenue = {
    usdt: new Decimal(usdtPerVenue),
    qty: basePerVenueUsd.div(sellAsk).mul(sellFeeFactor),
    costBasisUsd: new Decimal(basePerVenueUsd),
    initialQty: basePerVenueUsd.div(sellAsk).mul(sellFeeFactor),
  };
  const initialBuyQty = new Decimal(buyVenue.initialQty);
  const initialSellQty = new Decimal(sellVenue.initialQty);
  let signalSpreadPnl = ZERO;
  let ledgerRealizedPnl = ZERO;
  let forwardTrades = 0;
  let reverseTrades = 0;
  let filledVolume = ZERO;
  let maxInventoryOffset = ZERO;
  let cashRequirement = ZERO;
  let baseRequirement = ZERO;
  let maxBuyLeg = ZERO;
  let maxSellLeg = ZERO;
  let minReservePct: Decimal | null = null;
  let reserveBreaches = 0;
  let skippedUnknown = 0;
  let lastMidBuy: Decimal | null = null;
  let lastMidSell: Decimal | null = null;
  const updateOffset = (observation: ExitObservation): void => {
    const buyMid = midPrice(observation.buyBook);
    const sellMid = midPrice(observation.sellBook);
    if (buyMid) lastMidBuy = buyMid;
    if (sellMid) lastMidSell = sellMid;
    if (!lastMidBuy || !lastMidSell) return;
    const offset = buyVenue.qty
      .minus(initialBuyQty)
      .abs()
      .mul(lastMidBuy)
      .plus(sellVenue.qty.minus(initialSellQty).abs().mul(lastMidSell));
    if (offset.gt(maxInventoryOffset)) maxInventoryOffset = offset;
    for (const [venue, initial] of [
      [buyVenue, initialBuyQty],
      [sellVenue, initialSellQty],
    ] as const) {
      if (initial.gt(0)) {
        const pct = venue.qty.div(initial);
        if (minReservePct === null || pct.lt(minReservePct)) minReservePct = pct;
      }
    }
  };
  for (const observation of group) {
    if (observation.stale || !observation.buyBook || !observation.sellBook) {
      skippedUnknown += 1;
      continue;
    }
    const targetQuote = input.config.targetNotionalUsd.mul(input.participationRate);
    const forward = planForObservation(
      observation,
      'forward',
      Decimal.min(buyVenue.usdt, targetQuote),
      Decimal.max(ZERO, sellVenue.qty.minus(initialSellQty.mul(input.reserveFraction))),
    );
    const reverse = planForObservation(
      observation,
      'reverse',
      Decimal.min(sellVenue.usdt, targetQuote),
      Decimal.max(ZERO, buyVenue.qty.minus(initialBuyQty.mul(input.reserveFraction))),
    );
    let selected: DirectionPlan | null = null;
    let direction: 'forward' | 'reverse' | null = null;
    if (forward.ok && forward.netBps.gte(input.config.minNetBps)) {
      selected = forward;
      direction = 'forward';
    }
    if (
      reverse.ok &&
      reverse.netBps.gte(input.config.minNetBps) &&
      (!selected || reverse.netBps.gt(selected.netBps))
    ) {
      selected = reverse;
      direction = 'reverse';
    }
    if (!selected || !direction) continue;
    const buyState = direction === 'forward' ? buyVenue : sellVenue;
    const sellState = direction === 'forward' ? sellVenue : buyVenue;
    const soldQtyBefore = sellState.qty;
    const soldCostBasis = soldQtyBefore.gt(0)
      ? sellState.costBasisUsd.mul(selected.soldBase).div(soldQtyBefore)
      : ZERO;
    const transferCostBasis = selected.quoteSpent;
    buyState.usdt = buyState.usdt.minus(selected.quoteSpent);
    buyState.qty = buyState.qty.plus(selected.netBase);
    buyState.costBasisUsd = buyState.costBasisUsd.plus(transferCostBasis);
    sellState.qty = sellState.qty.minus(selected.soldBase);
    sellState.costBasisUsd = sellState.costBasisUsd.minus(soldCostBasis);
    sellState.usdt = sellState.usdt.plus(selected.sellNetQuote);
    signalSpreadPnl = signalSpreadPnl.plus(selected.signalPnlUsd);
    ledgerRealizedPnl = ledgerRealizedPnl.plus(selected.sellNetQuote.minus(soldCostBasis));
    filledVolume = filledVolume.plus(selected.quoteSpent);
    if (direction === 'forward') forwardTrades += 1;
    else reverseTrades += 1;
    cashRequirement = Decimal.max(cashRequirement, selected.quoteSpent);
    baseRequirement = Decimal.max(baseRequirement, selected.soldBase);
    maxBuyLeg = Decimal.max(maxBuyLeg, selected.quoteSpent);
    maxSellLeg = Decimal.max(maxSellLeg, selected.soldBase);
    for (const [venue, initial] of [
      [buyVenue, initialBuyQty],
      [sellVenue, initialSellQty],
    ] as const) {
      if (venue.qty.lt(initial.mul(input.reserveFraction).minus(asDecimal('0.0000000001'))))
        reserveBreaches += 1;
    }
    updateOffset(observation);
  }
  const finalObservation = [...group]
    .reverse()
    .find(
      (observation) =>
        !observation.stale &&
        observation.buyBook &&
        observation.sellBook &&
        observation.buyBook.bids.length > 0 &&
        observation.sellBook.bids.length > 0,
    );
  if (!finalObservation) return { ...baseResult, unknownReason: 'missing_final_book' };
  const buyMark = markBase(finalObservation.buyBook, buyVenue.qty, finalObservation.buyFeeBps);
  const sellMark = markBase(finalObservation.sellBook, sellVenue.qty, finalObservation.sellFeeBps);
  const finalCash = buyVenue.usdt.plus(sellVenue.usdt);
  const finalBaseMark = buyMark.markUsd.plus(sellMark.markUsd);
  const finalEquity = finalCash.plus(finalBaseMark);
  const holdBuyMark = markBase(finalObservation.buyBook, initialBuyQty, finalObservation.buyFeeBps);
  const holdSellMark = markBase(
    finalObservation.sellBook,
    initialSellQty,
    finalObservation.sellFeeBps,
  );
  const holdEquity = usdtUsd.plus(holdBuyMark.markUsd).plus(holdSellMark.markUsd);
  const finalOffset = (
    lastMidBuy ? buyVenue.qty.minus(initialBuyQty).abs().mul(lastMidBuy) : ZERO
  ).plus(lastMidSell ? sellVenue.qty.minus(initialSellQty).abs().mul(lastMidSell) : ZERO);
  const unpricedFinalBase = buyMark.unpricedBase.plus(sellMark.unpricedBase);
  return {
    status: unpricedFinalBase.gt(0) ? 'UNKNOWN' : 'OK',
    unknownReason: unpricedFinalBase.gt(0) ? 'unpriced_final_inventory' : null,
    candidateKey: input.candidateKey,
    identityKey: first.identityKey,
    base: first.base,
    buyVenueId: first.buyVenueId,
    sellVenueId: first.sellVenueId,
    reserveFraction: input.reserveFraction,
    participationRate: input.participationRate,
    initialCapitalUsd: input.config.capitalPerIdentityUsd,
    initialBaseUsd: baseUsd,
    initialUsdtUsd: usdtUsd,
    initialBuyVenueUsdt: usdtPerVenue,
    initialSellVenueBaseUsd: basePerVenueUsd,
    finalEquityUsd: finalEquity,
    finalCashUsd: finalCash,
    finalBaseMarkUsd: finalBaseMark,
    netPnlUsd: finalEquity.minus(input.config.capitalPerIdentityUsd),
    holdPnlUsd: holdEquity.minus(input.config.capitalPerIdentityUsd),
    deltaVsHoldUsd: finalEquity.minus(holdEquity),
    signalSpreadPnlUsd: signalSpreadPnl,
    ledgerRealizedPnlUsd: ledgerRealizedPnl,
    unrealizedPnlUsd: finalBaseMark.minus(buyVenue.costBasisUsd).minus(sellVenue.costBasisUsd),
    forwardTrades,
    reverseTrades,
    filledVolumeUsd: filledVolume,
    maxInventoryOffsetUsd: Decimal.max(maxInventoryOffset, finalOffset),
    maxInventoryOffsetPct: Decimal.max(maxInventoryOffset, finalOffset).div(
      input.config.capitalPerIdentityUsd,
    ),
    unhedgedExposureUsd: finalOffset,
    unhedgedExposurePct: finalOffset.div(input.config.capitalPerIdentityUsd),
    cashRequirementUsd: cashRequirement,
    baseRequirementUsd: baseRequirement,
    maxBuyLegUsdt: maxBuyLeg,
    maxSellLegBase: maxSellLeg,
    minReservePct,
    reserveBreaches,
    skippedUnknownObservations: skippedUnknown,
    unpricedFinalBase,
  };
}

export function summarizePolicyResults(
  results: readonly ReservePolicyResult[],
  split: 'train' | 'test',
  reserveFraction: number,
  participationRate: number,
): PolicySplitSummary {
  const summary: PolicySplitSummary = {
    split,
    reserveFraction,
    participationRate,
    candidateCount: 0,
    unknownCandidates: 0,
    netPnlUsd: ZERO,
    holdPnlUsd: ZERO,
    deltaVsHoldUsd: ZERO,
    signalSpreadPnlUsd: ZERO,
    ledgerRealizedPnlUsd: ZERO,
    forwardTrades: 0,
    reverseTrades: 0,
    filledVolumeUsd: ZERO,
    maxInventoryOffsetUsd: ZERO,
    unhedgedExposureUsd: ZERO,
  };
  for (const result of results) {
    summary.candidateCount += 1;
    if (result.status !== 'OK') {
      summary.unknownCandidates += 1;
      continue;
    }
    summary.netPnlUsd = summary.netPnlUsd.plus(result.netPnlUsd ?? ZERO);
    summary.holdPnlUsd = summary.holdPnlUsd.plus(result.holdPnlUsd ?? ZERO);
    summary.deltaVsHoldUsd = summary.deltaVsHoldUsd.plus(result.deltaVsHoldUsd ?? ZERO);
    summary.signalSpreadPnlUsd = summary.signalSpreadPnlUsd.plus(result.signalSpreadPnlUsd);
    summary.ledgerRealizedPnlUsd = summary.ledgerRealizedPnlUsd.plus(result.ledgerRealizedPnlUsd);
    summary.forwardTrades += result.forwardTrades;
    summary.reverseTrades += result.reverseTrades;
    summary.filledVolumeUsd = summary.filledVolumeUsd.plus(result.filledVolumeUsd);
    summary.maxInventoryOffsetUsd = Decimal.max(
      summary.maxInventoryOffsetUsd,
      result.maxInventoryOffsetUsd,
    );
    summary.unhedgedExposureUsd = summary.unhedgedExposureUsd.plus(
      result.unhedgedExposureUsd ?? ZERO,
    );
  }
  return summary;
}

export function selectPolicyFromTrain(summaries: readonly PolicySplitSummary[]): {
  reserveFraction: number;
  participationRate: number;
} {
  const train = summaries.filter((summary) => summary.split === 'train');
  if (train.length === 0) throw new Error('no train policy summaries');
  // Unknown candidates are excluded from the summed PnL. Ranking those summaries
  // against fully known ones would treat missing evidence as zero PnL.
  const eligible = train.filter((summary) => summary.unknownCandidates === 0);
  if (eligible.length === 0) throw new Error('no fully known train policy summaries');
  const sorted = [...eligible].sort((left, right) => {
    const pnl = right.netPnlUsd.comparedTo(left.netPnlUsd);
    if (pnl !== 0) return pnl;
    if (right.reserveFraction !== left.reserveFraction)
      return right.reserveFraction - left.reserveFraction;
    return left.participationRate - right.participationRate;
  });
  return {
    reserveFraction: sorted[0]!.reserveFraction,
    participationRate: sorted[0]!.participationRate,
  };
}

export function classifyExitQuality(metrics: ExitQualityMetrics): ExitQualityVerdict {
  if (metrics.forwardExecutableSamples <= 0) return 'NO_SIGNAL';
  if (
    metrics.twoWayProfitableSamples > 0 ||
    metrics.reverseTrades > 0 ||
    metrics.trueReversalEpisodes > 0
  )
    return 'TWO_WAY';
  if (
    metrics.reverseExecutableSamples === 0 &&
    metrics.medianReverseNetBps !== null &&
    metrics.medianReverseNetBps.lt(0) &&
    metrics.medianEntryGapBps !== null &&
    metrics.medianEntryGapBps.abs().gte(50)
  )
    return 'PERMANENT_DISLOCATION';
  return 'UNKNOWN';
}

export function buildCandidateRanking(
  candidates: readonly CandidateAnalysis[],
): CandidateRankingRow[] {
  const rows = candidates.map((candidate) => {
    const pair = candidate.pair;
    const medianEntryGap = median(candidate.testEpisodes.map((episode) => episode.entryGapBps));
    const verdict = classifyExitQuality({
      forwardExecutableSamples: pair.forwardExecutableSamples,
      reverseExecutableSamples: pair.reverseExecutableSamples,
      twoWayProfitableSamples: pair.twoWayProfitableSamples,
      reverseTrades: candidate.testPolicy.reverseTrades,
      trueReversalEpisodes: candidate.testReversals.trueReversalEpisodes,
      medianReverseNetBps: pair.medianReverseNetBps,
      medianEntryGapBps: medianEntryGap,
    });
    const action: CandidateAction =
      verdict === 'TWO_WAY' &&
      (candidate.trainPolicy.netPnlUsd ?? ZERO).gt(0) &&
      (candidate.trainPolicy.deltaVsHoldUsd ?? ZERO).gt(0)
        ? 'ADD'
        : verdict === 'PERMANENT_DISLOCATION' || verdict === 'NO_SIGNAL'
          ? 'REMOVE'
          : 'WATCH';
    const rationale =
      verdict === 'PERMANENT_DISLOCATION'
        ? `forward ${pair.forwardExecutableSamples} executable samples vs reverse ${pair.reverseExecutableSamples}; median reverse ${formatDecimal(pair.medianReverseNetBps, 1)} bps; ${candidate.testReversals.trueReversalEpisodes}/${candidate.testReversals.episodes} true reversals`
        : verdict === 'TWO_WAY'
          ? `two-way samples ${pair.twoWayProfitableSamples}; reverse trades ${candidate.testPolicy.reverseTrades}; true reversals ${candidate.testReversals.trueReversalEpisodes}`
          : verdict === 'NO_SIGNAL'
            ? 'no forward executable samples'
            : 'insufficient or conflicting exit evidence';
    return {
      rank: 0,
      candidateKey: pair.candidateKey,
      identityKey: pair.identityKey,
      base: pair.base,
      buyVenueId: pair.buyVenueId,
      sellVenueId: pair.sellVenueId,
      transferVerdict: pair.transferVerdict,
      trainForwardEpisodes: candidate.trainEpisodes.length,
      testForwardEpisodes: candidate.testEpisodes.length,
      testTwoWayDepthSamples: pair.twoWayDepthSamples,
      testTwoWayProfitableSamples: pair.twoWayProfitableSamples,
      testForwardTrades: candidate.testPolicy.forwardTrades,
      testReverseTrades: candidate.testPolicy.reverseTrades,
      testObservedReversalEpisodes: candidate.testReversals.episodes,
      testTrueReversalEpisodes: candidate.testReversals.trueReversalEpisodes,
      trainNetPnlUsd: candidate.trainPolicy.netPnlUsd,
      testNetPnlUsd: candidate.testPolicy.netPnlUsd,
      testHoldPnlUsd: candidate.testPolicy.holdPnlUsd,
      testDeltaVsHoldUsd: candidate.testPolicy.deltaVsHoldUsd,
      testMaxInventoryOffsetUsd: candidate.testPolicy.maxInventoryOffsetUsd,
      testUnhedgedExposureUsd: candidate.testPolicy.unhedgedExposureUsd,
      verdict,
      action,
      rationale,
    };
  });
  return rows
    .sort((left, right) => {
      const leftPnl = left.testNetPnlUsd ?? asDecimal('-999999999');
      const rightPnl = right.testNetPnlUsd ?? asDecimal('-999999999');
      return rightPnl.comparedTo(leftPnl) || left.candidateKey.localeCompare(right.candidateKey);
    })
    .map((row, index) => ({ ...row, rank: index + 1 }));
}

export interface ExitQualityReconciliation {
  valid: boolean;
  reason: string | null;
  equityUsd: Decimal | null;
  pnlUsd: Decimal | null;
  realizedPlusUnrealizedUsd: Decimal | null;
}

export function reconcileReservePolicyResult(
  result: ReservePolicyResult,
): ExitQualityReconciliation {
  if (
    result.status !== 'OK' ||
    result.finalEquityUsd === null ||
    result.finalCashUsd === null ||
    result.finalBaseMarkUsd === null ||
    result.netPnlUsd === null ||
    result.unrealizedPnlUsd === null
  )
    return {
      valid: false,
      reason: result.unknownReason ?? 'unknown_result',
      equityUsd: result.finalEquityUsd,
      pnlUsd: result.netPnlUsd,
      realizedPlusUnrealizedUsd: null,
    };
  const equityUsd = result.finalCashUsd.plus(result.finalBaseMarkUsd);
  const pnlUsd = equityUsd.minus(result.initialCapitalUsd);
  const realizedPlusUnrealizedUsd = result.ledgerRealizedPnlUsd.plus(result.unrealizedPnlUsd);
  const tolerance = new Decimal('0.000000001');
  const valid =
    equityUsd.minus(result.finalEquityUsd).abs().lte(tolerance) &&
    pnlUsd.minus(result.netPnlUsd).abs().lte(tolerance) &&
    pnlUsd.minus(realizedPlusUnrealizedUsd).abs().lte(tolerance);
  return {
    valid,
    reason: valid ? null : 'accounting_mismatch',
    equityUsd,
    pnlUsd,
    realizedPlusUnrealizedUsd,
  };
}

export function enforceReservePolicyReconciliation(
  results: readonly ReservePolicyResult[],
): ReservePolicyResult[] {
  return results.map((result) => {
    if (result.status !== 'OK') return result;
    const reconciliation = reconcileReservePolicyResult(result);
    if (reconciliation.valid) return result;
    return {
      ...result,
      status: 'UNKNOWN' as const,
      unknownReason: 'accounting_mismatch',
      finalEquityUsd: null,
      finalCashUsd: null,
      finalBaseMarkUsd: null,
      netPnlUsd: null,
      holdPnlUsd: null,
      deltaVsHoldUsd: null,
      unrealizedPnlUsd: null,
    };
  });
}
