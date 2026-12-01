import { Decimal, TEN_THOUSAND } from '@arb/core';
import {
  buildQueueEventStream,
  latestBookAtOrBefore,
  makerMarketKey,
  orderIdFor,
  sizeMakerOrder,
  type MakerQueueBook,
  type MakerQueueTrade,
  type MakerSide,
  type MarketConstraints,
  type QueueOrderPlan,
  type VenueFees,
} from './maker-queue.js';
export const EVENT_DRIVEN_REJECTION_REASONS = [
  'missing_market_definition',
  'missing_maker_book',
  'missing_reference_book',
  'cross_venue_gap',
  'missing_trade_evidence',
  'duplicate_active_order',
  'sizing_rejected',
  'missing_reference_quote',
  'below_min_signal',
] as const;
export type EventDrivenRejectionReason = (typeof EVENT_DRIVEN_REJECTION_REASONS)[number];
export type EventDrivenRejectionCounts = Record<EventDrivenRejectionReason, number>;
export interface EventDrivenOrderPlan {
  plan: QueueOrderPlan;
  signalBps: Decimal;
  trigger: 'book' | 'trade_burst';
  triggerAt: number;
  /** Expiry known at placement from the fixed initial TTL. Never extended later. */
  initialExpiresAt: number;
  /** Set when a later price/quantity change replaces this plan. */
  cancelAt: number | null;
}
export interface EventDrivenOrderPlansResult {
  orders: EventDrivenOrderPlan[];
  rejectionCounts: EventDrivenRejectionCounts;
}
export interface EventDrivenOrderPlanInput {
  books: readonly MakerQueueBook[];
  /** Real public maker-venue trades only. Reference-venue trades are ignored. */
  trades: readonly MakerQueueTrade[];
  venueIds: readonly [string, string] | { maker: string; reference: string };
  split: 'train' | 'test';
  constraints: ReadonlyMap<string, MarketConstraints>;
  fees: ReadonlyMap<string, VenueFees>;
  notionalUsd: Decimal;
  ttlMs: number;
  minSignalBps: Decimal;
  maxReferenceAgeMs: number;
  maxCrossVenueGapMs: number;
  maxMakerBookAgeMs?: number;
  tradeBurstMinTrades?: number;
  tradeBurstWindowMs?: number;
}
function assertInteger(name: string, value: number, minimum: number): void {
  if (!Number.isSafeInteger(value) || value < minimum) {
    throw new Error(`${name} must be an integer >= ${minimum}`);
  }
}
function resolveVenues(venueIds: EventDrivenOrderPlanInput['venueIds']): {
  maker: string;
  reference: string;
} {
  const pair = 'maker' in venueIds ? [venueIds.maker, venueIds.reference] : venueIds;
  const maker = pair[0];
  const reference = pair[1];
  if (!maker?.trim() || !reference?.trim()) throw new Error('venueIds must name both venues');
  const normalized = {
    maker: maker.trim().toLowerCase(),
    reference: reference.trim().toLowerCase(),
  };
  if (normalized.maker === normalized.reference) throw new Error('venues must differ');
  return normalized;
}
function validate(input: EventDrivenOrderPlanInput): void {
  if (!input.notionalUsd.isFinite() || input.notionalUsd.lte(0)) {
    throw new Error('notionalUsd must be positive and finite');
  }
  if (!input.minSignalBps.isFinite()) throw new Error('minSignalBps must be finite');
  assertInteger('ttlMs', input.ttlMs, 1);
  assertInteger('maxReferenceAgeMs', input.maxReferenceAgeMs, 0);
  assertInteger('maxCrossVenueGapMs', input.maxCrossVenueGapMs, 0);
  if (input.maxMakerBookAgeMs !== undefined) {
    assertInteger('maxMakerBookAgeMs', input.maxMakerBookAgeMs, 0);
  }
  const hasBurstCount = input.tradeBurstMinTrades !== undefined;
  if (hasBurstCount !== (input.tradeBurstWindowMs !== undefined)) {
    throw new Error('tradeBurstMinTrades and tradeBurstWindowMs must be supplied together');
  }
  if (hasBurstCount) {
    assertInteger('tradeBurstMinTrades', input.tradeBurstMinTrades!, 1);
    assertInteger('tradeBurstWindowMs', input.tradeBurstWindowMs!, 1);
  }
}
function symbolKey(symbol: string): string {
  return symbol.trim().toUpperCase();
}
function groupBooksBySymbol(books: readonly MakerQueueBook[]): Map<string, MakerQueueBook[]> {
  const groups = new Map<string, MakerQueueBook[]>();
  for (const book of books) {
    const key = symbolKey(book.symbol);
    const group = groups.get(key);
    if (group === undefined) groups.set(key, [book]);
    else group.push(book);
  }
  for (const group of groups.values()) {
    group.sort((left, right) => left.availableAt - right.availableAt || left.id - right.id);
  }
  return groups;
}
function emptyRejectionCounts(): EventDrivenRejectionCounts {
  return Object.fromEntries(
    EVENT_DRIVEN_REJECTION_REASONS.map((reason) => [reason, 0]),
  ) as EventDrivenRejectionCounts;
}
export function buildEventDrivenOrderPlans(
  input: EventDrivenOrderPlanInput,
): EventDrivenOrderPlansResult {
  validate(input);
  const venues = resolveVenues(input.venueIds);
  const venueSet = new Set([venues.maker, venues.reference]);
  const books = input.books
    .filter((book) => venueSet.has(book.venueId.trim().toLowerCase()))
    .slice()
    .sort((left, right) => left.availableAt - right.availableAt || left.id - right.id);
  const makerTrades = input.trades
    .filter((trade) => trade.venueId.trim().toLowerCase() === venues.maker)
    .slice()
    .sort((left, right) => left.availableAt - right.availableAt || left.id - right.id);
  const makerBooksBySymbol = groupBooksBySymbol(
    books.filter((book) => book.venueId.trim().toLowerCase() === venues.maker),
  );
  const referenceBooksBySymbol = groupBooksBySymbol(
    books.filter((book) => book.venueId.trim().toLowerCase() === venues.reference),
  );
  const events = buildQueueEventStream(books, makerTrades);
  const orders: EventDrivenOrderPlan[] = [];
  const rejectionCounts = emptyRejectionCounts();
  const lastPlanByKey = new Map<string, EventDrivenOrderPlan>();
  const seenTradeSymbols = new Set<string>();
  const tradeWindows = new Map<string, MakerQueueTrade[]>();
  const reject = (reason: EventDrivenRejectionReason): void => {
    rejectionCounts[reason] += 1;
  };
  const inspectSymbol = (at: number, symbol: string, trigger: 'book' | 'trade_burst'): void => {
    const makerBook = latestBookAtOrBefore(
      makerBooksBySymbol.get(symbol) ?? [],
      at,
      input.maxMakerBookAgeMs ?? input.maxReferenceAgeMs,
    );
    if (makerBook === null) return reject('missing_maker_book');
    const referenceBook = latestBookAtOrBefore(
      referenceBooksBySymbol.get(symbol) ?? [],
      at,
      input.maxReferenceAgeMs,
    );
    if (referenceBook === null) return reject('missing_reference_book');
    const marketKey = makerMarketKey(venues.maker, makerBook.symbol);
    const constraints = input.constraints.get(marketKey);
    const makerFees = input.fees.get(marketKey);
    const referenceFees = input.fees.get(makerMarketKey(venues.reference, makerBook.symbol));
    if (constraints === undefined || makerFees === undefined || referenceFees === undefined) {
      return reject('missing_market_definition');
    }
    if (!seenTradeSymbols.has(symbol)) return reject('missing_trade_evidence');
    if (Math.abs(makerBook.availableAt - referenceBook.availableAt) > input.maxCrossVenueGapMs) {
      return reject('cross_venue_gap');
    }
    for (const side of ['buy', 'sell'] as const satisfies readonly MakerSide[]) {
      const orderKey = `${marketKey}|${side}`;
      const sizing = sizeMakerOrder({
        side,
        book: makerBook,
        notionalUsd: input.notionalUsd,
        constraints,
      });
      if (sizing === null) {
        reject('sizing_rejected');
        continue;
      }
      const reference = side === 'buy' ? referenceBook.bids[0] : referenceBook.asks[0];
      if (reference === undefined) {
        reject('missing_reference_quote');
        continue;
      }
      const grossBps =
        side === 'buy'
          ? reference.price.minus(sizing.price).div(sizing.price).mul(TEN_THOUSAND)
          : sizing.price.minus(reference.price).div(sizing.price).mul(TEN_THOUSAND);
      const signalBps = grossBps.minus(makerFees.makerBps).minus(referenceFees.takerBps);
      if (signalBps.lt(input.minSignalBps)) {
        reject('below_min_signal');
        continue;
      }
      const top = (side === 'buy' ? makerBook.bids[0] : makerBook.asks[0])!;
      const expiresAt = at + input.ttlMs;
      const next: EventDrivenOrderPlan = {
        plan: {
          orderId: orderIdFor({
            scope: 'two_leg',
            split: input.split,
            venueId: venues.maker,
            symbol: makerBook.symbol,
            side,
            placedAt: at,
          }),
          venueId: venues.maker,
          symbol: makerBook.symbol,
          side,
          price: sizing.price,
          quantity: sizing.quantity,
          placedAt: at,
          expiresAt,
          queueAheadAtPlacement: new Decimal(top.amount),
          visibleAtPlacement: new Decimal(top.amount),
        },
        signalBps,
        trigger,
        triggerAt: at,
        initialExpiresAt: expiresAt,
        cancelAt: null,
      };
      const existing = lastPlanByKey.get(orderKey);
      if (
        existing !== undefined &&
        existing.plan.price.eq(next.plan.price) &&
        existing.plan.quantity.eq(next.plan.quantity)
      ) {
        existing.plan.expiresAt = Math.max(existing.plan.expiresAt, expiresAt);
        reject('duplicate_active_order');
        continue;
      }
      if (existing !== undefined) {
        existing.cancelAt = Math.max(existing.plan.placedAt + 1, at);
      }
      orders.push(next);
      lastPlanByKey.set(orderKey, next);
    }
  };
  for (const event of events) {
    if (event.kind === 'book') {
      inspectSymbol(event.at, symbolKey(event.book.symbol), 'book');
      continue;
    }
    const trade = event.trade;
    const symbol = symbolKey(trade.symbol);
    seenTradeSymbols.add(symbol);
    const burstMin = input.tradeBurstMinTrades;
    const burstWindow = input.tradeBurstWindowMs;
    if (burstMin === undefined || burstWindow === undefined) continue;
    const window = [...(tradeWindows.get(symbol) ?? []), trade].filter(
      (item) => event.at - item.availableAt <= burstWindow,
    );
    tradeWindows.set(symbol, window);
    if (window.length >= burstMin) inspectSymbol(event.at, symbol, 'trade_burst');
  }
  return { orders, rejectionCounts };
}
