import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { Decimal } from '@arb/core';
import {
  latestBookAtOrBefore,
  parseBookLevels,
  simulateWalkTrade,
  type BookLevel,
  type TickBook,
} from './lib/tick-backtest.js';

const ZERO = new Decimal(0);

export interface OpportunityBook extends TickBook {
  tickId: string;
}

export interface TickSequenceEntry {
  tickId: string;
  tickAt: number;
}

export type OpportunityStatus =
  | 'positive'
  | 'decision_book_gap'
  | 'decision_insufficient_depth'
  | 'decision_below_min_net'
  | 'execution_book_missing'
  | 'execution_book_stale'
  | 'execution_book_gap'
  | 'execution_insufficient_depth'
  | 'execution_below_min_net';

export interface OpportunityObservation {
  tickId: string;
  tickIndex: number;
  unifiedSymbol: string;
  direction: string;
  buyVenueId: string;
  sellVenueId: string;
  decisionAt: number;
  executionAt: number;
  decisionBuyFetchedAt: number;
  decisionSellFetchedAt: number;
  executionBuyFetchedAt: number;
  executionSellFetchedAt: number;
  decisionNetBps: Decimal;
  executionNetBps: Decimal;
  maxFullFillNotionalUsd: Decimal;
  bestPnlNotionalUsd: Decimal;
  bestNetBps: Decimal;
  bestPnlUsd: Decimal;
  status: OpportunityStatus;
}

export interface OpportunityObservationOptions {
  venues: readonly [string, string];
  tickSequence: readonly TickSequenceEntry[];
  feesBps: Readonly<Record<string, Decimal>>;
  probeNotionalUsd: Decimal;
  minNetBps: Decimal;
  executionLatencyMs: number;
  maxExecutionBookAgeMs: number;
  maxCrossVenueGapMs: number;
}

export interface FullFillDepthAnalysis {
  maxFullFillNotionalUsd: Decimal;
  bestPnlNotionalUsd: Decimal;
  bestNetBps: Decimal;
  bestPnlUsd: Decimal;
}

export interface FullFillDepthOptions {
  buyBook: TickBook;
  sellBook: TickBook;
  buyFeeBps: Decimal;
  sellFeeBps: Decimal;
  extraNotionals?: readonly Decimal[];
}

export interface OpportunityEpisodeOptions {
  maxEpisodeGapMs: number;
}

export interface OpportunityEpisode {
  unifiedSymbol: string;
  direction: string;
  startAt: number;
  endAt: number;
  durationMs: number;
  executionStartAt: number;
  executionEndAt: number;
  sampleCount: number;
  maxNetBps: Decimal;
  medianNetBps: Decimal;
  maxFullFillNotionalUsd: Decimal;
  maxBestPnlNotionalUsd: Decimal;
  theoreticalPnlUpperBoundUsd: Decimal;
  firstPositiveSampleOnlyPnlUpperBoundUsd: Decimal;
}

export interface OpportunityDirectionSummary {
  unifiedSymbol: string;
  direction: string;
  episodeCount: number;
  sustainedEpisodeCount: number;
  sampleCount: number;
  totalPositiveDurationMs: number;
  longestEpisodeMs: number;
  maxNetBps: Decimal;
  maxFullFillNotionalUsd: Decimal;
  maxBestPnlNotionalUsd: Decimal;
  theoreticalPnlUpperBoundUsd: Decimal;
  firstPositiveSampleOnlyPnlUpperBoundUsd: Decimal;
}

export interface ObservationTimeSplit {
  boundaryAt: number;
  train: OpportunityObservation[];
  test: OpportunityObservation[];
}

function assertPositiveDecimal(value: Decimal, label: string): void {
  if (!value.isFinite() || value.lte(0)) throw new Error(`${label} must be positive`);
}

function assertNonNegativeDecimal(value: Decimal, label: string): void {
  if (!value.isFinite() || value.lt(0)) throw new Error(`${label} must be non-negative`);
}

function assertNonNegativeInteger(value: number, label: string): void {
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`${label} must be a non-negative integer`);
  }
}

function compareDecimal(left: Decimal, right: Decimal): number {
  return left.comparedTo(right);
}

function medianDecimal(values: readonly Decimal[]): Decimal {
  if (values.length === 0) return ZERO;
  const sorted = [...values].sort(compareDecimal);
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[middle]!;
  return sorted[middle - 1]!.plus(sorted[middle]!).div(2);
}

function normalizeBook(book: OpportunityBook): OpportunityBook {
  return {
    ...book,
    bids: [...book.bids].sort((left, right) => right.price.comparedTo(left.price)),
    asks: [...book.asks].sort((left, right) => left.price.comparedTo(right.price)),
  };
}

export function maxFullFillNotionalUsd(
  buyAsks: readonly BookLevel[],
  sellBids: readonly BookLevel[],
): Decimal {
  let remainingSellBase = ZERO;
  for (const level of sellBids) remainingSellBase = remainingSellBase.plus(level.amount);
  if (remainingSellBase.lte(0)) return ZERO;

  let notional = ZERO;
  for (const level of buyAsks) {
    if (remainingSellBase.lte(0)) break;
    const baseAmount = remainingSellBase.lt(level.amount) ? remainingSellBase : level.amount;
    notional = notional.plus(baseAmount.mul(level.price));
    remainingSellBase = remainingSellBase.minus(baseAmount);
  }
  return notional;
}

function bidBaseThresholdCandidates(
  asks: readonly BookLevel[],
  bids: readonly BookLevel[],
  maxNotional: Decimal,
): Decimal[] {
  if (asks.length === 0 || bids.length === 0) return [];
  const candidates: Decimal[] = [];
  let askIndex = 0;
  let askRemaining = asks[askIndex]!.amount;
  let filledBase = ZERO;
  let quoteForFilledBase = ZERO;
  let targetBase = ZERO;

  for (const bid of bids) {
    targetBase = targetBase.plus(bid.amount);
    while (askIndex < asks.length) {
      const ask = asks[askIndex]!;
      const remainingTargetBase = targetBase.minus(filledBase);
      if (remainingTargetBase.lte(0)) {
        candidates.push(quoteForFilledBase);
        break;
      }
      if (remainingTargetBase.lte(askRemaining)) {
        quoteForFilledBase = quoteForFilledBase.plus(remainingTargetBase.mul(ask.price));
        askRemaining = askRemaining.minus(remainingTargetBase);
        filledBase = targetBase;
        if (quoteForFilledBase.lte(maxNotional)) candidates.push(quoteForFilledBase);
        break;
      }

      quoteForFilledBase = quoteForFilledBase.plus(askRemaining.mul(ask.price));
      filledBase = filledBase.plus(askRemaining);
      askIndex += 1;
      if (askIndex < asks.length) askRemaining = asks[askIndex]!.amount;
    }
    if (askIndex >= asks.length) break;
  }
  return candidates;
}

export function fullFillDepthCandidates(
  buyAsks: readonly BookLevel[],
  sellBids: readonly BookLevel[],
  extraNotionals: readonly Decimal[] = [],
): Decimal[] {
  const asks = [...buyAsks].sort((left, right) => left.price.comparedTo(right.price));
  const bids = [...sellBids].sort((left, right) => right.price.comparedTo(left.price));
  const maxNotional = maxFullFillNotionalUsd(asks, bids);
  if (maxNotional.lte(0)) return [];

  const candidates: Decimal[] = [maxNotional, ...extraNotionals];
  let cumulativeAskNotional = ZERO;
  for (const ask of asks) {
    cumulativeAskNotional = cumulativeAskNotional.plus(ask.price.mul(ask.amount));
    if (cumulativeAskNotional.gte(maxNotional)) {
      candidates.push(maxNotional);
      break;
    }
    candidates.push(cumulativeAskNotional);
  }
  candidates.push(...bidBaseThresholdCandidates(asks, bids, maxNotional));

  const sorted = candidates
    .filter((value) => value.isFinite() && value.gt(0) && value.lte(maxNotional))
    .sort(compareDecimal);
  const unique: Decimal[] = [];
  for (const value of sorted) {
    if (unique.length === 0 || !value.eq(unique[unique.length - 1]!)) unique.push(value);
  }
  return unique;
}

export function analyzeFullFillDepth(input: FullFillDepthOptions): FullFillDepthAnalysis {
  const maxNotional = maxFullFillNotionalUsd(input.buyBook.asks, input.sellBook.bids);
  if (maxNotional.lte(0)) {
    return {
      maxFullFillNotionalUsd: ZERO,
      bestPnlNotionalUsd: ZERO,
      bestNetBps: ZERO,
      bestPnlUsd: ZERO,
    };
  }

  const candidates = fullFillDepthCandidates(
    input.buyBook.asks,
    input.sellBook.bids,
    input.extraNotionals ?? [],
  );
  let bestPnlNotionalUsd = ZERO;
  let bestNetBps = ZERO;
  let bestPnlUsd = ZERO;

  for (const notional of candidates) {
    const simulated = simulateWalkTrade({
      buyBook: input.buyBook,
      sellBook: input.sellBook,
      notional,
      buyFeeBps: input.buyFeeBps,
      sellFeeBps: input.sellFeeBps,
    });
    if (!simulated.ok || simulated.trade.pnlUsd.lte(bestPnlUsd)) continue;
    bestPnlNotionalUsd = notional;
    bestNetBps = simulated.trade.netBps;
    bestPnlUsd = simulated.trade.pnlUsd;
  }

  return {
    maxFullFillNotionalUsd: maxNotional,
    bestPnlNotionalUsd,
    bestNetBps,
    bestPnlUsd,
  };
}

function validateObservationOptions(options: OpportunityObservationOptions): void {
  if (options.venues.length !== 2 || options.venues[0] === options.venues[1]) {
    throw new Error('venues must contain two distinct venue ids');
  }
  assertPositiveDecimal(options.probeNotionalUsd, 'probeNotionalUsd');
  assertNonNegativeDecimal(options.minNetBps, 'minNetBps');
  assertNonNegativeInteger(options.executionLatencyMs, 'executionLatencyMs');
  assertNonNegativeInteger(options.maxExecutionBookAgeMs, 'maxExecutionBookAgeMs');
  assertNonNegativeInteger(options.maxCrossVenueGapMs, 'maxCrossVenueGapMs');
  for (const venueId of options.venues) {
    const fee = options.feesBps[venueId];
    if (!fee || !fee.isFinite() || fee.lt(0)) {
      throw new Error(`missing or invalid taker fee for ${venueId}`);
    }
  }
}

export function buildOpportunityObservations(
  books: readonly OpportunityBook[],
  options: OpportunityObservationOptions,
): OpportunityObservation[] {
  validateObservationOptions(options);
  const orderedTicks = [...options.tickSequence].sort(
    (left, right) => left.tickAt - right.tickAt || left.tickId.localeCompare(right.tickId),
  );
  const tickIndexes = new Map<string, number>();
  for (let index = 0; index < orderedTicks.length; index += 1) {
    const tick = orderedTicks[index]!;
    if (!Number.isFinite(tick.tickAt) || tick.tickAt <= 0) {
      throw new Error(`tick ${tick.tickId} has an invalid timestamp`);
    }
    if (tickIndexes.has(tick.tickId)) throw new Error(`duplicate tick id: ${tick.tickId}`);
    tickIndexes.set(tick.tickId, index);
  }

  const histories = new Map<string, Map<string, OpportunityBook[]>>();
  const currentBySymbol = new Map<string, Map<string, Map<string, OpportunityBook>>>();
  for (const original of books) {
    const book = normalizeBook(original);
    if (!tickIndexes.has(book.tickId)) {
      throw new Error(`book ${book.id} references unknown tick ${book.tickId}`);
    }
    const venueMap = histories.get(book.unifiedSymbol) ?? new Map<string, OpportunityBook[]>();
    const venueBooks = venueMap.get(book.venueId) ?? [];
    venueBooks.push(book);
    venueMap.set(book.venueId, venueBooks);
    histories.set(book.unifiedSymbol, venueMap);

    const symbolCurrent = currentBySymbol.get(book.unifiedSymbol) ?? new Map();
    const venueCurrent = symbolCurrent.get(book.venueId) ?? new Map();
    if (venueCurrent.has(book.tickId)) {
      throw new Error(
        `duplicate book for ${book.unifiedSymbol} ${book.venueId} tick ${book.tickId}`,
      );
    }
    venueCurrent.set(book.tickId, book);
    symbolCurrent.set(book.venueId, venueCurrent);
    currentBySymbol.set(book.unifiedSymbol, symbolCurrent);
  }

  for (const venueMap of histories.values()) {
    for (const venueBooks of venueMap.values()) {
      venueBooks.sort((left, right) => left.fetchedAt - right.fetchedAt || left.id - right.id);
    }
  }

  const [leftVenue, rightVenue] = options.venues;
  const directions = [
    { buyVenueId: leftVenue, sellVenueId: rightVenue },
    { buyVenueId: rightVenue, sellVenueId: leftVenue },
  ];
  const observations: OpportunityObservation[] = [];

  for (const unifiedSymbol of [...currentBySymbol.keys()].sort()) {
    const symbolCurrent = currentBySymbol.get(unifiedSymbol)!;
    const symbolHistories = histories.get(unifiedSymbol)!;
    for (const [tickId, tickIndex] of tickIndexes) {
      const leftBook = symbolCurrent.get(leftVenue)?.get(tickId);
      const rightBook = symbolCurrent.get(rightVenue)?.get(tickId);
      if (!leftBook || !rightBook) continue;
      const decisionAt = Math.max(leftBook.fetchedAt, rightBook.fetchedAt);
      const executionAt = decisionAt + options.executionLatencyMs;
      const decisionGapMs = Math.abs(leftBook.fetchedAt - rightBook.fetchedAt);

      for (const direction of directions) {
        const decisionBuy = direction.buyVenueId === leftVenue ? leftBook : rightBook;
        const decisionSell = direction.sellVenueId === leftVenue ? leftBook : rightBook;
        const buyFeeBps = options.feesBps[direction.buyVenueId]!;
        const sellFeeBps = options.feesBps[direction.sellVenueId]!;
        const directionId = `${direction.buyVenueId}->${direction.sellVenueId}`;
        const observation: OpportunityObservation = {
          tickId,
          tickIndex,
          unifiedSymbol,
          direction: directionId,
          buyVenueId: direction.buyVenueId,
          sellVenueId: direction.sellVenueId,
          decisionAt,
          executionAt,
          decisionBuyFetchedAt: decisionBuy.fetchedAt,
          decisionSellFetchedAt: decisionSell.fetchedAt,
          executionBuyFetchedAt: 0,
          executionSellFetchedAt: 0,
          decisionNetBps: ZERO,
          executionNetBps: ZERO,
          maxFullFillNotionalUsd: ZERO,
          bestPnlNotionalUsd: ZERO,
          bestNetBps: ZERO,
          bestPnlUsd: ZERO,
          status: 'decision_book_gap',
        };
        if (decisionGapMs > options.maxCrossVenueGapMs) {
          observations.push(observation);
          continue;
        }

        const decisionTrade = simulateWalkTrade({
          buyBook: decisionBuy,
          sellBook: decisionSell,
          notional: options.probeNotionalUsd,
          buyFeeBps,
          sellFeeBps,
        });
        if (!decisionTrade.ok) {
          observation.status = 'decision_insufficient_depth';
          observations.push(observation);
          continue;
        }
        observation.decisionNetBps = decisionTrade.trade.netBps;
        if (decisionTrade.trade.netBps.lte(options.minNetBps)) {
          observation.status = 'decision_below_min_net';
          observations.push(observation);
          continue;
        }

        const executionBuy = latestBookAtOrBefore(
          symbolHistories.get(direction.buyVenueId) ?? [],
          executionAt,
        );
        const executionSell = latestBookAtOrBefore(
          symbolHistories.get(direction.sellVenueId) ?? [],
          executionAt,
        );
        if (!executionBuy || !executionSell) {
          observation.status = 'execution_book_missing';
          observations.push(observation);
          continue;
        }
        observation.executionBuyFetchedAt = executionBuy.fetchedAt;
        observation.executionSellFetchedAt = executionSell.fetchedAt;
        const buyAgeMs = executionAt - executionBuy.fetchedAt;
        const sellAgeMs = executionAt - executionSell.fetchedAt;
        if (
          buyAgeMs < 0 ||
          sellAgeMs < 0 ||
          buyAgeMs > options.maxExecutionBookAgeMs ||
          sellAgeMs > options.maxExecutionBookAgeMs
        ) {
          observation.status = 'execution_book_stale';
          observations.push(observation);
          continue;
        }
        if (
          Math.abs(executionBuy.fetchedAt - executionSell.fetchedAt) > options.maxCrossVenueGapMs
        ) {
          observation.status = 'execution_book_gap';
          observations.push(observation);
          continue;
        }

        const executionTrade = simulateWalkTrade({
          buyBook: executionBuy,
          sellBook: executionSell,
          notional: options.probeNotionalUsd,
          buyFeeBps,
          sellFeeBps,
        });
        if (!executionTrade.ok) {
          observation.status = 'execution_insufficient_depth';
          observations.push(observation);
          continue;
        }
        observation.executionNetBps = executionTrade.trade.netBps;
        if (executionTrade.trade.netBps.lte(options.minNetBps)) {
          observation.status = 'execution_below_min_net';
          observations.push(observation);
          continue;
        }

        const depth = analyzeFullFillDepth({
          buyBook: executionBuy,
          sellBook: executionSell,
          buyFeeBps,
          sellFeeBps,
          extraNotionals: [options.probeNotionalUsd],
        });
        observation.maxFullFillNotionalUsd = depth.maxFullFillNotionalUsd;
        observation.bestPnlNotionalUsd = depth.bestPnlNotionalUsd;
        observation.bestNetBps = depth.bestNetBps;
        observation.bestPnlUsd = depth.bestPnlUsd;
        observation.status = depth.bestPnlUsd.gt(0) ? 'positive' : 'execution_below_min_net';
        observations.push(observation);
      }
    }
  }

  return observations.sort(
    (left, right) =>
      left.tickIndex - right.tickIndex ||
      left.unifiedSymbol.localeCompare(right.unifiedSymbol) ||
      left.direction.localeCompare(right.direction),
  );
}

function makeEpisode(run: readonly OpportunityObservation[]): OpportunityEpisode {
  const first = run[0]!;
  const last = run[run.length - 1]!;
  const executionNetBps = run.map((observation) => observation.executionNetBps);
  let maxNetBps = ZERO;
  let maxFullFillNotionalUsd = ZERO;
  let maxBestPnlNotionalUsd = ZERO;
  let theoreticalPnlUpperBoundUsd = ZERO;
  for (const observation of run) {
    if (observation.executionNetBps.gt(maxNetBps)) maxNetBps = observation.executionNetBps;
    if (observation.maxFullFillNotionalUsd.gt(maxFullFillNotionalUsd)) {
      maxFullFillNotionalUsd = observation.maxFullFillNotionalUsd;
    }
    if (observation.bestPnlNotionalUsd.gt(maxBestPnlNotionalUsd)) {
      maxBestPnlNotionalUsd = observation.bestPnlNotionalUsd;
    }
    theoreticalPnlUpperBoundUsd = theoreticalPnlUpperBoundUsd.plus(observation.bestPnlUsd);
  }
  return {
    unifiedSymbol: first.unifiedSymbol,
    direction: first.direction,
    startAt: first.decisionAt,
    endAt: last.decisionAt,
    durationMs: Math.max(0, last.decisionAt - first.decisionAt),
    executionStartAt: first.executionAt,
    executionEndAt: last.executionAt,
    sampleCount: run.length,
    maxNetBps,
    medianNetBps: medianDecimal(executionNetBps),
    maxFullFillNotionalUsd,
    maxBestPnlNotionalUsd,
    theoreticalPnlUpperBoundUsd,
    firstPositiveSampleOnlyPnlUpperBoundUsd: first.bestPnlUsd,
  };
}

export function buildOpportunityEpisodes(
  observations: readonly OpportunityObservation[],
  options: OpportunityEpisodeOptions,
): OpportunityEpisode[] {
  if (!Number.isInteger(options.maxEpisodeGapMs) || options.maxEpisodeGapMs < 0) {
    throw new Error('maxEpisodeGapMs must be a non-negative integer');
  }

  const grouped = new Map<string, OpportunityObservation[]>();
  for (const observation of observations) {
    const key = `${observation.unifiedSymbol}\u0000${observation.direction}`;
    const group = grouped.get(key) ?? [];
    group.push(observation);
    grouped.set(key, group);
  }

  const episodes: OpportunityEpisode[] = [];
  for (const group of grouped.values()) {
    group.sort((left, right) => left.tickIndex - right.tickIndex);
    let run: OpportunityObservation[] = [];
    for (const observation of group) {
      const previous = run[run.length - 1];
      const continues =
        previous !== undefined &&
        observation.tickIndex === previous.tickIndex + 1 &&
        observation.decisionAt - previous.decisionAt <= options.maxEpisodeGapMs;
      if (observation.status !== 'positive' || !continues) {
        if (run.length > 0) episodes.push(makeEpisode(run));
        run = [];
      }
      if (observation.status === 'positive') run.push(observation);
    }
    if (run.length > 0) episodes.push(makeEpisode(run));
  }

  return episodes.sort(
    (left, right) =>
      right.durationMs - left.durationMs ||
      right.maxBestPnlNotionalUsd.comparedTo(left.maxBestPnlNotionalUsd) ||
      right.maxFullFillNotionalUsd.comparedTo(left.maxFullFillNotionalUsd) ||
      right.theoreticalPnlUpperBoundUsd.comparedTo(left.theoreticalPnlUpperBoundUsd) ||
      left.unifiedSymbol.localeCompare(right.unifiedSymbol) ||
      left.direction.localeCompare(right.direction),
  );
}

export function splitObservationsByTime(
  observations: readonly OpportunityObservation[],
  testFraction: number,
): ObservationTimeSplit {
  if (!Number.isFinite(testFraction) || testFraction <= 0 || testFraction >= 1) {
    throw new Error('testFraction must be greater than 0 and less than 1');
  }
  if (observations.length === 0) throw new Error('cannot split an empty observation set');
  let minAt = Number.POSITIVE_INFINITY;
  let maxAt = Number.NEGATIVE_INFINITY;
  for (const observation of observations) {
    if (observation.decisionAt < minAt) minAt = observation.decisionAt;
    if (observation.decisionAt > maxAt) maxAt = observation.decisionAt;
  }
  const boundaryAt = Math.floor(minAt + (maxAt - minAt) * (1 - testFraction));
  return {
    boundaryAt,
    train: observations.filter((observation) => observation.decisionAt <= boundaryAt),
    test: observations.filter((observation) => observation.decisionAt > boundaryAt),
  };
}

export function summarizeOpportunityEpisodes(
  episodes: readonly OpportunityEpisode[],
): OpportunityDirectionSummary[] {
  const grouped = new Map<string, OpportunityEpisode[]>();
  for (const episode of episodes) {
    const key = `${episode.unifiedSymbol}\u0000${episode.direction}`;
    const group = grouped.get(key) ?? [];
    group.push(episode);
    grouped.set(key, group);
  }

  const summaries: OpportunityDirectionSummary[] = [];
  for (const group of grouped.values()) {
    const first = group[0]!;
    let sampleCount = 0;
    let totalPositiveDurationMs = 0;
    let longestEpisodeMs = 0;
    let maxNetBps = ZERO;
    let maxFullFillNotionalUsd = ZERO;
    let maxBestPnlNotionalUsd = ZERO;
    let theoreticalPnlUpperBoundUsd = ZERO;
    let firstPositiveSampleOnlyPnlUpperBoundUsd = ZERO;
    for (const episode of group) {
      sampleCount += episode.sampleCount;
      totalPositiveDurationMs += episode.durationMs;
      if (episode.durationMs > longestEpisodeMs) longestEpisodeMs = episode.durationMs;
      if (episode.maxNetBps.gt(maxNetBps)) maxNetBps = episode.maxNetBps;
      if (episode.maxFullFillNotionalUsd.gt(maxFullFillNotionalUsd)) {
        maxFullFillNotionalUsd = episode.maxFullFillNotionalUsd;
      }
      if (episode.maxBestPnlNotionalUsd.gt(maxBestPnlNotionalUsd)) {
        maxBestPnlNotionalUsd = episode.maxBestPnlNotionalUsd;
      }
      theoreticalPnlUpperBoundUsd = theoreticalPnlUpperBoundUsd.plus(
        episode.theoreticalPnlUpperBoundUsd,
      );
      firstPositiveSampleOnlyPnlUpperBoundUsd = firstPositiveSampleOnlyPnlUpperBoundUsd.plus(
        episode.firstPositiveSampleOnlyPnlUpperBoundUsd,
      );
    }
    summaries.push({
      unifiedSymbol: first.unifiedSymbol,
      direction: first.direction,
      episodeCount: group.length,
      sustainedEpisodeCount: group.filter((episode) => episode.sampleCount > 1).length,
      sampleCount,
      totalPositiveDurationMs,
      longestEpisodeMs,
      maxNetBps,
      maxFullFillNotionalUsd,
      maxBestPnlNotionalUsd,
      theoreticalPnlUpperBoundUsd,
      firstPositiveSampleOnlyPnlUpperBoundUsd,
    });
  }

  return summaries.sort(
    (left, right) =>
      right.totalPositiveDurationMs - left.totalPositiveDurationMs ||
      right.maxBestPnlNotionalUsd.comparedTo(left.maxBestPnlNotionalUsd) ||
      right.maxFullFillNotionalUsd.comparedTo(left.maxFullFillNotionalUsd) ||
      right.theoreticalPnlUpperBoundUsd.comparedTo(left.theoreticalPnlUpperBoundUsd) ||
      left.unifiedSymbol.localeCompare(right.unifiedSymbol) ||
      left.direction.localeCompare(right.direction),
  );
}

function arg(name: string, fallback: string): string {
  const index = process.argv.indexOf(name);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1]! : fallback;
}

function listArg(name: string, fallback: string): string[] {
  return arg(name, fallback)
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
}

function positiveDecimalArg(name: string, fallback: string): Decimal {
  const value = new Decimal(arg(name, fallback));
  assertPositiveDecimal(value, name);
  return value;
}

function nonNegativeDecimalArg(name: string, fallback: string): Decimal {
  const value = new Decimal(arg(name, fallback));
  assertNonNegativeDecimal(value, name);
  return value;
}

function nonNegativeIntegerArg(name: string, fallback: string): number {
  const value = Number(arg(name, fallback));
  assertNonNegativeInteger(value, name);
  return value;
}

function parseFeeBps(raw: string): Record<string, Decimal> {
  const fees: Record<string, Decimal> = {};
  for (const entry of raw.split(',')) {
    const value = entry.trim();
    if (!value) continue;
    const equals = value.indexOf('=');
    if (equals <= 0 || equals === value.length - 1) {
      throw new Error(`invalid --fees entry ${value}; expected venue=bps`);
    }
    const venueId = value.slice(0, equals).trim().toLowerCase();
    const fee = new Decimal(value.slice(equals + 1).trim());
    if (!venueId || !fee.isFinite() || fee.lt(0)) {
      throw new Error(`invalid --fees entry ${value}; expected venue=bps`);
    }
    fees[venueId] = fee;
  }
  return fees;
}

interface RawTickRow {
  id: number;
  tick_id: string;
  venue_id: string;
  unified_symbol: string;
  fetched_at: number;
  bids_json: string | null;
  asks_json: string | null;
  error: string | null;
}

interface LoadedTickData {
  symbols: string[];
  rows: number;
  errorRows: number;
  invalidBookRows: number;
  books: OpportunityBook[];
  tickSequence: TickSequenceEntry[];
  firstTickAt: number;
  lastTickAt: number;
}

function loadTickData(dbPath: string, requestedSymbols: readonly string[] | 'all'): LoadedTickData {
  if (!existsSync(dbPath)) throw new Error(`database not found: ${dbPath}`);
  const db = new DatabaseSync(dbPath, { readOnly: true });
  let availableSymbols: string[];
  let rows: RawTickRow[];
  try {
    availableSymbols = (
      db
        .prepare(
          `SELECT DISTINCT unified_symbol
           FROM tick_books
           WHERE venue_id IN ('gateio', 'bitget')
           ORDER BY unified_symbol ASC`,
        )
        .all() as Array<{ unified_symbol: string }>
    )
      .map((row) => String(row.unified_symbol).trim().toUpperCase())
      .filter(Boolean);
    const selectedSymbols =
      requestedSymbols === 'all'
        ? availableSymbols
        : requestedSymbols.map((symbol) => symbol.trim().toUpperCase()).filter(Boolean);
    if (selectedSymbols.length === 0) throw new Error('no symbols selected');
    const symbolFilter =
      requestedSymbols === 'all'
        ? ''
        : ` AND UPPER(unified_symbol) IN (${selectedSymbols.map(() => '?').join(', ')})`;
    rows = db
      .prepare(
        `SELECT id, tick_id, venue_id, unified_symbol, fetched_at, bids_json, asks_json, error
         FROM tick_books
         WHERE venue_id IN ('gateio', 'bitget')${symbolFilter}
         ORDER BY fetched_at ASC, id ASC`,
      )
      .all(...(requestedSymbols === 'all' ? [] : selectedSymbols)) as unknown as RawTickRow[];
  } finally {
    db.close();
  }

  const selectedSymbols =
    requestedSymbols === 'all'
      ? availableSymbols
      : requestedSymbols.map((symbol) => symbol.trim().toUpperCase()).filter(Boolean);
  if (selectedSymbols.length === 0) throw new Error('no symbols selected');
  const selected = new Set(selectedSymbols);
  const selectedRows = rows.filter((row) => selected.has(String(row.unified_symbol).toUpperCase()));

  const tickTimes = new Map<string, number>();
  const books: OpportunityBook[] = [];
  let errorRows = 0;
  let invalidBookRows = 0;
  for (const row of selectedRows) {
    const fetchedAt = Number(row.fetched_at);
    if (!Number.isFinite(fetchedAt) || fetchedAt <= 0) {
      throw new Error(`tick_books row ${row.id} has an invalid fetched_at`);
    }
    const tickId = String(row.tick_id);
    const existingTickAt = tickTimes.get(tickId);
    if (existingTickAt === undefined || fetchedAt < existingTickAt)
      tickTimes.set(tickId, fetchedAt);
    if (row.error !== null) {
      errorRows += 1;
      continue;
    }
    if (row.bids_json === null || row.asks_json === null) {
      invalidBookRows += 1;
      continue;
    }
    try {
      books.push({
        id: Number(row.id),
        tickId,
        venueId: String(row.venue_id),
        unifiedSymbol: String(row.unified_symbol).trim().toUpperCase(),
        fetchedAt,
        bids: parseBookLevels(String(row.bids_json), 'bids'),
        asks: parseBookLevels(String(row.asks_json), 'asks'),
      });
    } catch {
      invalidBookRows += 1;
    }
  }

  const tickSequence = [...tickTimes.entries()]
    .map(([tickId, tickAt]) => ({ tickId, tickAt }))
    .sort((left, right) => left.tickAt - right.tickAt || left.tickId.localeCompare(right.tickId));
  if (tickSequence.length === 0) throw new Error('no Gate/Bitget tick rows matched the selection');
  return {
    symbols: selectedSymbols,
    rows: selectedRows.length,
    errorRows,
    invalidBookRows,
    books,
    tickSequence,
    firstTickAt: tickSequence[0]!.tickAt,
    lastTickAt: tickSequence[tickSequence.length - 1]!.tickAt,
  };
}

function numberJson(value: Decimal, digits = 12): number {
  const parsed = Number(value.toFixed(digits));
  return Object.is(parsed, -0) ? 0 : parsed;
}

function isoTime(value: number): string {
  return new Date(value).toISOString();
}

function serializeEpisode(episode: OpportunityEpisode): Record<string, unknown> {
  return {
    unifiedSymbol: episode.unifiedSymbol,
    direction: episode.direction,
    startAt: isoTime(episode.startAt),
    endAt: isoTime(episode.endAt),
    durationMs: episode.durationMs,
    executionStartAt: isoTime(episode.executionStartAt),
    executionEndAt: isoTime(episode.executionEndAt),
    sampleCount: episode.sampleCount,
    maxNetBps: numberJson(episode.maxNetBps),
    medianNetBps: numberJson(episode.medianNetBps),
    maxFullFillNotionalUsd: numberJson(episode.maxFullFillNotionalUsd),
    maxBestPnlNotionalUsd: numberJson(episode.maxBestPnlNotionalUsd),
    theoreticalPnlUpperBoundUsd: numberJson(episode.theoreticalPnlUpperBoundUsd),
    firstPositiveSampleOnlyPnlUpperBoundUsd: numberJson(
      episode.firstPositiveSampleOnlyPnlUpperBoundUsd,
    ),
  };
}

function serializeSummary(summary: OpportunityDirectionSummary): Record<string, unknown> {
  return {
    unifiedSymbol: summary.unifiedSymbol,
    direction: summary.direction,
    episodeCount: summary.episodeCount,
    sustainedEpisodeCount: summary.sustainedEpisodeCount,
    sampleCount: summary.sampleCount,
    totalPositiveDurationMs: summary.totalPositiveDurationMs,
    longestEpisodeMs: summary.longestEpisodeMs,
    maxNetBps: numberJson(summary.maxNetBps),
    maxFullFillNotionalUsd: numberJson(summary.maxFullFillNotionalUsd),
    maxBestPnlNotionalUsd: numberJson(summary.maxBestPnlNotionalUsd),
    theoreticalPnlUpperBoundUsd: numberJson(summary.theoreticalPnlUpperBoundUsd),
    firstPositiveSampleOnlyPnlUpperBoundUsd: numberJson(
      summary.firstPositiveSampleOnlyPnlUpperBoundUsd,
    ),
  };
}

function topEpisodes(
  episodes: readonly OpportunityEpisode[],
  limit: number,
): Record<string, unknown>[] {
  return (limit === 0 ? episodes : episodes.slice(0, limit)).map(serializeEpisode);
}

function main(): void {
  const dbPath = resolve(arg('--db', 'data/ticks/backtest-ticks.sqlite'));
  const symbolsArg = arg('--symbols', 'all').trim();
  const requestedSymbols: readonly string[] | 'all' =
    symbolsArg.toLowerCase() === 'all' ? 'all' : listArg('--symbols', 'all');
  const feesBps = parseFeeBps(arg('--fees', 'gateio=2.97,bitget=2'));
  const probeNotionalUsd = positiveDecimalArg('--probe-notional-usd', '5');
  const minNetBps = nonNegativeDecimalArg('--min-net-bps', '0');
  const executionLatencyMs = nonNegativeIntegerArg('--execution-latency-ms', '250');
  const maxExecutionBookAgeMs = nonNegativeIntegerArg('--max-execution-book-age-ms', '1000');
  const maxCrossVenueGapMs = nonNegativeIntegerArg('--max-cross-venue-gap-ms', '500');
  const maxEpisodeGapMs = nonNegativeIntegerArg('--max-episode-gap-ms', '1000');
  const testFraction = Number(arg('--test-fraction', '0.3'));
  if (!Number.isFinite(testFraction) || testFraction <= 0 || testFraction >= 1) {
    throw new Error('--test-fraction must be greater than 0 and less than 1');
  }
  const summaryOnly = process.argv.includes('--summary-only');
  const requestedTop = nonNegativeIntegerArg('--top', summaryOnly ? '20' : '0');
  const top = summaryOnly && requestedTop === 0 ? 20 : requestedTop;

  const loaded = loadTickData(dbPath, requestedSymbols);
  const observations = buildOpportunityObservations(loaded.books, {
    venues: ['gateio', 'bitget'],
    tickSequence: loaded.tickSequence,
    feesBps,
    probeNotionalUsd,
    minNetBps,
    executionLatencyMs,
    maxExecutionBookAgeMs,
    maxCrossVenueGapMs,
  });
  if (observations.length === 0) throw new Error('no paired Gate/Bitget observations were built');
  const split = splitObservationsByTime(observations, testFraction);
  const trainEpisodes = buildOpportunityEpisodes(split.train, { maxEpisodeGapMs });
  const testEpisodes = buildOpportunityEpisodes(split.test, { maxEpisodeGapMs });
  const trainSummary = summarizeOpportunityEpisodes(trainEpisodes);
  const testSummary = summarizeOpportunityEpisodes(testEpisodes);
  const fixedMinNetBps = new Decimal(5);
  const fixedThresholdObservations = minNetBps.eq(fixedMinNetBps)
    ? observations
    : buildOpportunityObservations(loaded.books, {
        venues: ['gateio', 'bitget'],
        tickSequence: loaded.tickSequence,
        feesBps,
        probeNotionalUsd,
        minNetBps: fixedMinNetBps,
        executionLatencyMs,
        maxExecutionBookAgeMs,
        maxCrossVenueGapMs,
      });
  const fixedTrainObservations = fixedThresholdObservations.filter(
    (observation) => observation.decisionAt <= split.boundaryAt,
  );
  const fixedTestObservations = fixedThresholdObservations.filter(
    (observation) => observation.decisionAt > split.boundaryAt,
  );
  const fixedTrainSummary = summarizeOpportunityEpisodes(
    buildOpportunityEpisodes(fixedTrainObservations, { maxEpisodeGapMs }),
  );
  const fixedTestSummary = summarizeOpportunityEpisodes(
    buildOpportunityEpisodes(fixedTestObservations, { maxEpisodeGapMs }),
  );
  const rejectedCount = observations.filter(
    (observation) => observation.status !== 'positive',
  ).length;
  const reasons = [...new Set(observations.map((observation) => observation.status))]
    .filter((status) => status !== 'positive')
    .sort();
  const rejectionReasons = Object.fromEntries(
    reasons.map((status) => [
      status,
      observations.filter((observation) => observation.status === status).length,
    ]),
  );

  const payload = {
    generatedAt: new Date().toISOString(),
    db: dbPath,
    mode: 'read_only_upper_bound_analysis',
    output: {
      summaryOnly,
      episodesPerPartition: top === 0 ? 'all' : top,
    },
    source: {
      venues: ['gateio', 'bitget'],
      symbols: loaded.symbols,
      rows: loaded.rows,
      errorRows: loaded.errorRows,
      invalidBookRows: loaded.invalidBookRows,
      usableBooks: loaded.books.length,
      ticks: loaded.tickSequence.length,
      firstTickAt: isoTime(loaded.firstTickAt),
      lastTickAt: isoTime(loaded.lastTickAt),
    },
    assumptions: {
      probeNotionalUsd: numberJson(probeNotionalUsd),
      minNetBps: numberJson(minNetBps),
      takerFeeBps: Object.fromEntries(
        Object.entries(feesBps)
          .sort(([left], [right]) => left.localeCompare(right))
          .map(([venue, fee]) => [venue, numberJson(fee)]),
      ),
      executionLatencyMs,
      maxExecutionBookAgeMs,
      maxCrossVenueGapMs,
      maxEpisodeGapMs,
      testFraction,
      nonFutureDataRule:
        'The decision uses only the paired books from the current capture tick. Execution uses only the latest book at or before decisionAt + executionLatencyMs.',
      theoreticalPnlNote:
        'theoreticalPnlUpperBoundUsd treats every positive 250 ms sample in the same ongoing episode as if it could independently fill at its own best depth. Re-filling the same liquidity at every sample makes this a severe upper bound, not a portfolio return.',
      firstPositiveSampleOnlyNote:
        'firstPositiveSampleOnlyPnlUpperBoundUsd trades only the first positive sample of each episode. It avoids repeatedly consuming the same depth but still assumes immediate complete fills, no queueing or market impact, and is an upper bound.',
      maxFullFillNote:
        'maxFullFillNotionalUsd is liquidity capacity. maxBestPnlNotionalUsd is the size at the best modeled full-fill PnL and is the more actionable depth measure.',
    },
    observations: {
      total: observations.length,
      positive: observations.length - rejectedCount,
      rejected: rejectedCount,
      rejectionReasons,
    },
    split: {
      boundaryAt: isoTime(split.boundaryAt),
      trainSamples: split.train.length,
      testSamples: split.test.length,
    },
    train: {
      summaries: trainSummary.map(serializeSummary),
      episodes: topEpisodes(trainEpisodes, top),
    },
    test: {
      summaries: testSummary.map(serializeSummary),
      episodes: topEpisodes(testEpisodes, top),
    },
    testHasPositiveEdge: testSummary.length > 0,
    testPositiveEdges: testSummary.map((summary) => ({
      unifiedSymbol: summary.unifiedSymbol,
      direction: summary.direction,
      sustainedEpisodeCount: summary.sustainedEpisodeCount,
      totalPositiveDurationMs: summary.totalPositiveDurationMs,
      maxNetBps: numberJson(summary.maxNetBps),
      maxBestPnlNotionalUsd: numberJson(summary.maxBestPnlNotionalUsd),
      theoreticalPnlUpperBoundUsd: numberJson(summary.theoreticalPnlUpperBoundUsd),
      firstPositiveSampleOnlyPnlUpperBoundUsd: numberJson(
        summary.firstPositiveSampleOnlyPnlUpperBoundUsd,
      ),
    })),
    fixedThreshold5: {
      minNetBps: numberJson(fixedMinNetBps),
      train: {
        summaries: fixedTrainSummary.map(serializeSummary),
      },
      test: {
        summaries: fixedTestSummary.map(serializeSummary),
      },
      trainHasPositiveEdge: fixedTrainSummary.length > 0,
      testHasPositiveEdge: fixedTestSummary.length > 0,
      testPositiveEdges: fixedTestSummary.map((summary) => ({
        unifiedSymbol: summary.unifiedSymbol,
        direction: summary.direction,
        sustainedEpisodeCount: summary.sustainedEpisodeCount,
        totalPositiveDurationMs: summary.totalPositiveDurationMs,
        maxNetBps: numberJson(summary.maxNetBps),
        maxBestPnlNotionalUsd: numberJson(summary.maxBestPnlNotionalUsd),
        theoreticalPnlUpperBoundUsd: numberJson(summary.theoreticalPnlUpperBoundUsd),
        firstPositiveSampleOnlyPnlUpperBoundUsd: numberJson(
          summary.firstPositiveSampleOnlyPnlUpperBoundUsd,
        ),
      })),
    },
  };
  console.log(JSON.stringify(payload, null, 2));
}

function runCli(): void {
  try {
    main();
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
}

const invokedPath = process.argv[1];
if (invokedPath && import.meta.url === pathToFileURL(resolve(invokedPath)).href) {
  runCli();
}
