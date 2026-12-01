import { Decimal } from '@arb/core';
import type {
  QueueFillEvent,
  QueueMarketEvent,
  QueueOrderPlan,
  QueueSimulationResult,
} from './maker-queue.js';

const ZERO = new Decimal(0);
const DEFAULT_MAX_EVENT_GAP_MS = 10_000;

export type SharedQueueFillModel = 'risk_averse' | 'touch_fill';

export interface SharedQueueAllocationLog {
  at: number;
  tradeId: number;
  orderId: string;
  venueId: string;
  symbol: string;
  side: QueueOrderPlan['side'];
  price: Decimal;
  queueConsumed: Decimal;
  fillQuantity: Decimal;
  queueAheadAfter: Decimal;
  tradeRemainingAfter: Decimal;
}

export interface SharedQueueAllocationResult {
  results: QueueSimulationResult[];
  allocations: SharedQueueAllocationLog[];
}

interface InternalOrder {
  index: number;
  orderId: string;
  venueId: string;
  symbol: string;
  side: QueueOrderPlan['side'];
  price: Decimal;
  quantity: Decimal;
  placedAt: number;
  expiresAt: number;
  remaining: Decimal;
  queueAhead: Decimal;
  fills: QueueFillEvent[];
  dataGapBeforeFillMs: number | null;
  previousEventAt: number;
}

function compareEvents(left: QueueMarketEvent, right: QueueMarketEvent): number {
  if (left.at !== right.at) return left.at - right.at;
  if (left.kind !== right.kind) return left.kind === 'trade' ? -1 : 1;
  if (left.kind === 'trade' && right.kind === 'trade') return left.trade.id - right.trade.id;
  if (left.kind === 'book' && right.kind === 'book') return left.book.id - right.book.id;
  return 0;
}

function compareCandidates(left: InternalOrder, right: InternalOrder): number {
  const priceOrder =
    left.side === 'buy' ? right.price.cmp(left.price) : left.price.cmp(right.price);
  if (priceOrder !== 0) return priceOrder;
  if (left.placedAt !== right.placedAt) return left.placedAt - right.placedAt;
  return left.index - right.index;
}

function eventTradeKey(event: Extract<QueueMarketEvent, { kind: 'trade' }>): string {
  return `${event.trade.venueId}|${event.trade.id}`;
}

/**
 * Minimal shared allocator for overlapping maker orders.
 *
 * A public trade is one quantity budget. Both queue consumption (risk_averse)
 * and fills draw from that budget, so overlapping orders can never reuse the
 * same trade volume. Same-price orders are handled in placement order; price
 * levels use price-time priority. This intentionally favors conservative
 * partial allocations over modelling a complete exchange matching engine.
 */
export function allocateSharedQueueFills(input: {
  orders: readonly QueueOrderPlan[];
  events: readonly QueueMarketEvent[];
  model: SharedQueueFillModel;
  maxEventGapMs?: number;
}): SharedQueueAllocationResult {
  if (input.model !== 'risk_averse' && input.model !== 'touch_fill') {
    throw new Error(`unsupported shared queue model: ${String(input.model)}`);
  }
  const maxEventGapMs = input.maxEventGapMs ?? DEFAULT_MAX_EVENT_GAP_MS;
  if (!Number.isFinite(maxEventGapMs) || maxEventGapMs < 0) {
    throw new Error('maxEventGapMs must be a non-negative finite number');
  }

  const orders: InternalOrder[] = input.orders.map((order, index) => {
    const quantity = new Decimal(order.quantity);
    const queueAhead = new Decimal(order.queueAheadAtPlacement);
    if (!quantity.isFinite() || quantity.lte(0)) {
      throw new Error(`order ${order.orderId} quantity must be positive`);
    }
    if (!queueAhead.isFinite() || queueAhead.lt(0)) {
      throw new Error(`order ${order.orderId} queueAhead must be non-negative`);
    }
    if (order.expiresAt < order.placedAt) {
      throw new Error(`order ${order.orderId} expires before placement`);
    }
    return {
      index,
      orderId: order.orderId,
      venueId: order.venueId,
      symbol: order.symbol,
      side: order.side,
      price: new Decimal(order.price),
      quantity,
      placedAt: order.placedAt,
      expiresAt: order.expiresAt,
      remaining: new Decimal(quantity),
      queueAhead,
      fills: [],
      dataGapBeforeFillMs: null,
      previousEventAt: order.placedAt,
    };
  });

  const events = [...input.events].sort(compareEvents);
  const allocations: SharedQueueAllocationLog[] = [];
  const allocatedByTrade = new Map<string, Decimal>();

  for (const event of events) {
    const venueId = event.kind === 'trade' ? event.trade.venueId : event.book.venueId;
    const symbol = event.kind === 'trade' ? event.trade.symbol : event.book.symbol;
    for (const order of orders) {
      if (order.venueId !== venueId || order.symbol !== symbol) continue;
      if (event.at < order.placedAt || event.at > order.expiresAt || order.remaining.lte(0)) {
        continue;
      }
      const gapMs = event.at - order.previousEventAt;
      if (gapMs > maxEventGapMs && order.dataGapBeforeFillMs === null && order.fills.length === 0) {
        order.dataGapBeforeFillMs = gapMs;
      }
      order.previousEventAt = event.at;
    }

    if (event.kind !== 'trade') continue;
    const trade = event.trade;
    const key = eventTradeKey(event);
    const alreadyAllocated = allocatedByTrade.get(key) ?? ZERO;
    const tradeBudget = Decimal.max(ZERO, new Decimal(trade.quantity).minus(alreadyAllocated));
    let tradeRemaining = new Decimal(tradeBudget);
    if (tradeRemaining.lte(0)) continue;

    const candidates = orders
      .filter((order) => {
        if (order.venueId !== trade.venueId || order.symbol !== trade.symbol) return false;
        if (order.placedAt > event.at || order.expiresAt < event.at) return false;
        if (order.remaining.lte(0)) return false;
        if (order.side === 'buy') {
          return trade.aggressorSide === 'sell' && trade.price.lte(order.price);
        }
        return trade.aggressorSide === 'buy' && trade.price.gte(order.price);
      })
      .sort(compareCandidates);

    for (const order of candidates) {
      if (tradeRemaining.lte(0)) break;
      const queueConsumed =
        input.model === 'risk_averse' ? Decimal.min(order.queueAhead, tradeRemaining) : ZERO;
      if (queueConsumed.gt(0)) {
        order.queueAhead = order.queueAhead.minus(queueConsumed);
        tradeRemaining = tradeRemaining.minus(queueConsumed);
      }

      const fillQuantity = Decimal.min(order.remaining, tradeRemaining);
      if (fillQuantity.gt(0)) {
        order.remaining = order.remaining.minus(fillQuantity);
        tradeRemaining = tradeRemaining.minus(fillQuantity);
        order.fills.push({
          at: trade.availableAt,
          exchangeTimestamp: trade.exchangeTimestamp,
          tradeId: trade.id,
          quantity: new Decimal(fillQuantity),
          price: new Decimal(order.price),
        });
      }

      if (queueConsumed.gt(0) || fillQuantity.gt(0)) {
        allocations.push({
          at: trade.availableAt,
          tradeId: trade.id,
          orderId: order.orderId,
          venueId: order.venueId,
          symbol: order.symbol,
          side: order.side,
          price: new Decimal(order.price),
          queueConsumed: new Decimal(queueConsumed),
          fillQuantity: new Decimal(fillQuantity),
          queueAheadAfter: new Decimal(order.queueAhead),
          tradeRemainingAfter: new Decimal(tradeRemaining),
        });
      }
    }

    allocatedByTrade.set(
      key,
      alreadyAllocated.plus(new Decimal(tradeBudget).minus(tradeRemaining)),
    );
  }

  const results = orders.map((order): QueueSimulationResult => {
    const filledQuantity = order.quantity.minus(order.remaining);
    let status: QueueSimulationResult['status'];
    let reason: string | null = null;
    if (order.remaining.lte(0)) {
      status = 'filled';
    } else if (order.dataGapBeforeFillMs !== null) {
      status = 'unknown';
      reason = 'data_gap_before_fill';
    } else if (order.fills.length > 0) {
      status = 'partial';
    } else {
      status = 'expired';
      reason = 'order_ttl_elapsed';
    }
    return {
      status,
      fills: order.fills,
      filledQuantity: new Decimal(filledQuantity),
      remainingQuantity: new Decimal(order.remaining),
      queueAheadFinal: new Decimal(order.queueAhead),
      reason,
      dataGapBeforeFillMs: order.dataGapBeforeFillMs,
    };
  });

  return { results, allocations };
}
