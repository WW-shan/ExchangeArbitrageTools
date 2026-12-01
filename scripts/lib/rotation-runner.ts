import { Decimal } from '@arb/core';
import {
  computeBuyAndHoldBaseline,
  planRotation,
  ROTATION_VENUES,
  type RotationAction,
  type RotationDecision,
  type RotationDirection,
  type RotationMarketRules,
  type RotationPolicyTargets,
  type RotationVenueId,
  type RotationVenueInventory,
} from './rotation-policy.js';
import {
  selectExecutionBooksAt,
  strictJoinBooks,
  walkSellBids,
  type TickBook,
} from './tick-backtest.js';

const ZERO = new Decimal(0);
const ONE = new Decimal(1);
const EPSILON = new Decimal('1e-9');

export interface RotationRunnerMarketRules extends RotationMarketRules {
  priceStep: Decimal;
}

export interface RotationRunnerInput {
  symbol: string;
  books: Readonly<Record<RotationVenueId, readonly TickBook[]>>;
  initialInventories: Readonly<Record<RotationVenueId, RotationVenueInventory>>;
  markets: Readonly<Record<RotationVenueId, RotationRunnerMarketRules>>;
  fees: Readonly<Record<RotationVenueId, Decimal>>;
  targets: RotationPolicyTargets;
  executionLatencyMs: number;
  maxGapMs: number;
  equitySampleMs?: number;
}

export interface RotationEquityPoint {
  at: number;
  executableEquityUsd: Decimal;
  buyHoldEquityUsd: Decimal;
  strategyGainVsBuyHoldUsd: Decimal;
  realizedPnlUsd: Decimal;
  drawdownUsd: Decimal;
}

export interface RotationRunnerAction {
  sequence: number;
  signalAt: number;
  attemptedAt: number | null;
  executedAt: number | null;
  signalAction: RotationAction;
  executedAction: RotationAction | null;
  status: 'executed' | 'rejected';
  reasonCode: string;
  rejectionReason: string | null;
  direction: RotationDirection | null;
  plannedBaseAmount: Decimal;
  executedBaseAmount: Decimal;
  proceedsUsd: Decimal;
  realizedPnlUsd: Decimal;
  policyPlannedEquityDeltaUsd: Decimal;
  actualExecutableEquityDeltaUsd: Decimal;
  sellBookIds: readonly number[];
  warnings: readonly string[];
}

export interface RotationRunnerResult {
  symbol: string;
  initialInventories: Record<RotationVenueId, RotationVenueInventory>;
  finalInventories: Record<RotationVenueId, RotationVenueInventory>;
  initialExecutableEquityUsd: Decimal;
  finalExecutableEquityUsd: Decimal;
  absoluteEquityPnlUsd: Decimal;
  buyHoldFinalEquityUsd: Decimal;
  buyHoldPnlUsd: Decimal;
  strategyGainVsBuyHoldUsd: Decimal;
  realizedPnlUsd: Decimal;
  unrealizedPnlUsd: Decimal;
  initialInventoryRealizablePnlUsd: Decimal;
  finalInventoryRealizablePnlUsd: Decimal;
  finalCostBasisUsd: Decimal;
  totalProceedsUsd: Decimal;
  maxDrawdownUsd: Decimal;
  actions: RotationRunnerAction[];
  rejectionReasons: Record<string, number>;
  equityCurve: RotationEquityPoint[];
  accountingInvariantOk: boolean;
  executionModel: {
    mode: 'inventory_only_plan_projection';
    latencyMs: number;
    limitations: readonly string[];
  };
}

interface PendingAction {
  signalAt: number;
  executeAt: number;
  signalDecision: RotationDecision;
}

interface MarkResult {
  currentEquityUsd: Decimal;
  buyHoldEquityUsd: Decimal;
  gainUsd: Decimal;
}

function cloneInventory(inventory: RotationVenueInventory): RotationVenueInventory {
  return {
    usdt: new Decimal(inventory.usdt),
    base: new Decimal(inventory.base),
    costBasisUsd: new Decimal(inventory.costBasisUsd),
  };
}

function cloneInventories(
  inventories: Readonly<Record<RotationVenueId, RotationVenueInventory>>,
): Record<RotationVenueId, RotationVenueInventory> {
  return {
    gateio: cloneInventory(inventories.gateio),
    bitget: cloneInventory(inventories.bitget),
  };
}

function maxDecimal(...values: Decimal[]): Decimal {
  let result = values[0]!;
  for (const value of values.slice(1)) if (value.gt(result)) result = value;
  return result;
}

function approxEqual(left: Decimal, right: Decimal, tolerance = EPSILON): boolean {
  return left
    .minus(right)
    .abs()
    .lte(tolerance.mul(maxDecimal(ONE, left.abs(), right.abs())));
}

function assertNonNegative(inventory: RotationVenueInventory, label: string): void {
  if (inventory.usdt.lt(0) || inventory.base.lt(0) || inventory.costBasisUsd.lt(0)) {
    throw new Error(`${label} inventory becomes negative`);
  }
}

function rotationMarketRules(
  markets: Readonly<Record<RotationVenueId, RotationRunnerMarketRules>>,
): Record<RotationVenueId, RotationMarketRules> {
  return {
    gateio: {
      amountStep: markets.gateio.amountStep,
      ...(markets.gateio.minAmount !== undefined ? { minAmount: markets.gateio.minAmount } : {}),
      ...(markets.gateio.minNotional !== undefined
        ? { minNotional: markets.gateio.minNotional }
        : {}),
    },
    bitget: {
      amountStep: markets.bitget.amountStep,
      ...(markets.bitget.minAmount !== undefined ? { minAmount: markets.bitget.minAmount } : {}),
      ...(markets.bitget.minNotional !== undefined
        ? { minNotional: markets.bitget.minNotional }
        : {}),
    },
  };
}

function normalizeBooks(
  books: Readonly<Record<RotationVenueId, readonly TickBook[]>>,
  symbol: string,
): Record<RotationVenueId, TickBook[]> {
  const normalized = {} as Record<RotationVenueId, TickBook[]>;
  for (const venue of ROTATION_VENUES) {
    normalized[venue] = [...books[venue]]
      .map((book) => {
        if (book.venueId !== venue) {
          throw new Error(`book ${book.id} has venue ${book.venueId}, expected ${venue}`);
        }
        if (book.unifiedSymbol.trim().toUpperCase() !== symbol) {
          throw new Error(`book ${book.id} has symbol ${book.unifiedSymbol}, expected ${symbol}`);
        }
        return book;
      })
      .sort((left, right) => left.fetchedAt - right.fetchedAt || left.id - right.id);
  }
  return normalized;
}

function inventoryAgeMs(
  baseAgeStart: Readonly<Record<RotationVenueId, number | null>>,
  inventories: Readonly<Record<RotationVenueId, RotationVenueInventory>>,
  at: number,
): Record<RotationVenueId, number> {
  return {
    gateio:
      inventories.gateio.base.lte(0) || baseAgeStart.gateio === null
        ? 0
        : Math.max(0, at - baseAgeStart.gateio),
    bitget:
      inventories.bitget.base.lte(0) || baseAgeStart.bitget === null
        ? 0
        : Math.max(0, at - baseAgeStart.bitget),
  };
}

function updateInventoryAge(
  baseAgeStart: Record<RotationVenueId, number | null>,
  before: Readonly<Record<RotationVenueId, RotationVenueInventory>>,
  after: Readonly<Record<RotationVenueId, RotationVenueInventory>>,
  at: number,
): void {
  for (const venue of ROTATION_VENUES) {
    if (after[venue].base.lte(0)) baseAgeStart[venue] = null;
    else if (before[venue].base.lte(0) || baseAgeStart[venue] === null) baseAgeStart[venue] = at;
  }
}

function policyInput(input: {
  symbol: string;
  decisionAt: number;
  books: Readonly<Record<RotationVenueId, TickBook>>;
  inventories: Readonly<Record<RotationVenueId, RotationVenueInventory>>;
  initialInventories: Readonly<Record<RotationVenueId, RotationVenueInventory>>;
  markets: Readonly<Record<RotationVenueId, RotationMarketRules>>;
  fees: Readonly<Record<RotationVenueId, Decimal>>;
  targets: RotationPolicyTargets;
  ageStart: Readonly<Record<RotationVenueId, number | null>>;
  previousBatch?: { direction: RotationDirection; executedAt: number };
}): Parameters<typeof planRotation>[0] {
  return {
    symbol: input.symbol,
    decisionAt: input.decisionAt,
    books: input.books,
    inventories: input.inventories,
    markets: input.markets,
    fees: input.fees,
    inventoryAgeMs: inventoryAgeMs(input.ageStart, input.inventories, input.decisionAt),
    targets: input.targets,
    buyHoldInitialInventories: input.initialInventories,
    ...(input.previousBatch !== undefined ? { previousBatch: input.previousBatch } : {}),
  };
}

function verifyInventoryPlan(input: {
  plan: NonNullable<RotationDecision['plan']>;
  books: Readonly<Record<RotationVenueId, TickBook>>;
  inventories: Readonly<Record<RotationVenueId, RotationVenueInventory>>;
  fees: Readonly<Record<RotationVenueId, Decimal>>;
}): Record<RotationVenueId, RotationVenueInventory> {
  if (input.plan.kind === 'arbitrage' || input.plan.buyLeg !== null) {
    throw new Error('inventory_execution_requires_sell_only_plan');
  }
  const next = cloneInventories(input.inventories);
  for (const leg of input.plan.sellLegs) {
    const book = input.books[leg.venueId];
    if (book === undefined || book.id !== leg.bookId) {
      throw new Error(`plan_book_mismatch:${leg.venueId}:${leg.bookId}`);
    }
    const inventory = input.inventories[leg.venueId];
    if (leg.baseAmount.lte(0) || leg.baseAmount.gt(inventory.base)) {
      throw new Error(`plan_sell_balance_invalid:${leg.venueId}`);
    }
    const walk = walkSellBids(book.bids, leg.baseAmount);
    if (!walk.filled) throw new Error(`plan_depth_no_longer_fills:${leg.venueId}`);
    const feeUsd = walk.quoteReceived.mul(input.fees[leg.venueId].div(10_000));
    const netProceedsUsd = walk.quoteReceived.minus(feeUsd);
    const costBasisRemovedUsd = leg.baseAmount.eq(inventory.base)
      ? inventory.costBasisUsd
      : inventory.costBasisUsd.mul(leg.baseAmount).div(inventory.base);
    const realizedPnlUsd = netProceedsUsd.minus(costBasisRemovedUsd);
    if (!approxEqual(walk.quoteReceived, leg.grossProceedsUsd)) {
      throw new Error(`plan_gross_proceeds_mismatch:${leg.venueId}`);
    }
    if (!approxEqual(feeUsd, leg.feeUsd) || !approxEqual(netProceedsUsd, leg.netProceedsUsd)) {
      throw new Error(`plan_fee_mismatch:${leg.venueId}`);
    }
    if (!approxEqual(costBasisRemovedUsd, leg.costBasisRemovedUsd)) {
      throw new Error(`plan_cost_basis_mismatch:${leg.venueId}`);
    }
    if (!approxEqual(realizedPnlUsd, leg.realizedPnlUsd)) {
      throw new Error(`plan_realized_pnl_mismatch:${leg.venueId}`);
    }
    const state = next[leg.venueId];
    state.usdt = state.usdt.plus(netProceedsUsd);
    state.base = state.base.minus(leg.baseAmount);
    state.costBasisUsd = state.costBasisUsd.minus(costBasisRemovedUsd);
    if (state.base.lte(0)) {
      state.base = ZERO;
      state.costBasisUsd = ZERO;
    }
  }
  for (const venue of ROTATION_VENUES) {
    const projected = input.plan.projectedVenues[venue];
    const actual = next[venue];
    if (
      !approxEqual(projected.usdt, actual.usdt) ||
      !approxEqual(projected.base, actual.base) ||
      !approxEqual(projected.costBasisUsd, actual.costBasisUsd)
    ) {
      throw new Error(`plan_projected_venues_mismatch:${venue}`);
    }
    assertNonNegative(actual, venue);
  }
  return next;
}

function actionFromDecision(input: {
  sequence: number;
  signalAt: number;
  attemptedAt: number | null;
  executedAt: number | null;
  signalDecision: RotationDecision;
  executedDecision: RotationDecision | null;
  status: 'executed' | 'rejected';
  rejectionReason: string | null;
  actualEquityDeltaUsd: Decimal;
  executedBaseAmount?: Decimal;
}): RotationRunnerAction {
  const decision = input.executedDecision ?? input.signalDecision;
  const plan = decision.plan;
  return {
    sequence: input.sequence,
    signalAt: input.signalAt,
    attemptedAt: input.attemptedAt,
    executedAt: input.executedAt,
    signalAction: input.signalDecision.action,
    executedAction: input.status === 'executed' ? decision.action : null,
    status: input.status,
    reasonCode: decision.reasonCode,
    rejectionReason: input.rejectionReason,
    direction: plan?.direction ?? null,
    plannedBaseAmount: plan?.plannedBaseAmount ?? ZERO,
    executedBaseAmount:
      input.status === 'executed'
        ? (input.executedBaseAmount ?? plan?.plannedBaseAmount ?? ZERO)
        : ZERO,
    proceedsUsd: input.status === 'executed' ? (plan?.proceedsUsd ?? ZERO) : ZERO,
    realizedPnlUsd: input.status === 'executed' ? (plan?.realizedPnlUsd ?? ZERO) : ZERO,
    policyPlannedEquityDeltaUsd: plan?.executableEquityDeltaUsd ?? ZERO,
    actualExecutableEquityDeltaUsd: input.actualEquityDeltaUsd,
    sellBookIds: plan?.sellLegs.map((leg) => leg.bookId) ?? [],
    warnings: plan?.warnings ?? [],
  };
}

export function runRotationRunner(input: RotationRunnerInput): RotationRunnerResult {
  if (input.symbol.trim() === '') throw new Error('symbol must not be empty');
  if (!Number.isInteger(input.executionLatencyMs) || input.executionLatencyMs < 0) {
    throw new Error('executionLatencyMs must be a non-negative integer');
  }
  if (!Number.isFinite(input.maxGapMs) || input.maxGapMs < 0) {
    throw new Error('maxGapMs must be a non-negative finite number');
  }
  const symbol = input.symbol.trim().toUpperCase();
  const books = normalizeBooks(input.books, symbol);
  const markets = rotationMarketRules(input.markets);
  const initialInventories = cloneInventories(input.initialInventories);
  const current = cloneInventories(input.initialInventories);
  const ageStart: Record<RotationVenueId, number | null> = { gateio: null, bitget: null };
  const usedBooks = new Set<string>();
  const actions: RotationRunnerAction[] = [];
  const rejectionReasons: Record<string, number> = {};
  const equityCurve: RotationEquityPoint[] = [];
  const sampleMs = input.equitySampleMs ?? 1_000;
  let initialEquityUsd = ZERO;
  let buyHoldInitialEquityUsd = ZERO;
  let peakEquityUsd = ZERO;
  let hasInitialMark = false;
  let maxDrawdownUsd = ZERO;
  let finalMark: MarkResult = { currentEquityUsd: ZERO, buyHoldEquityUsd: ZERO, gainUsd: ZERO };
  let hasFinalMark = false;
  let lastSampleAt: number | null = null;
  let cumulativeRealizedUsd = ZERO;
  let cumulativeProceedsUsd = ZERO;

  const reject = (reason: string): void => {
    rejectionReasons[reason] = (rejectionReasons[reason] ?? 0) + 1;
  };

  const markInventories = (
    inventories: Readonly<Record<RotationVenueId, RotationVenueInventory>>,
    selected: Readonly<Record<RotationVenueId, TickBook>>,
  ): MarkResult => {
    const currentMark = computeBuyAndHoldBaseline({
      symbol,
      inventories,
      books: selected,
      fees: input.fees,
    });
    const buyHoldMark = computeBuyAndHoldBaseline({
      symbol,
      inventories: initialInventories,
      books: selected,
      fees: input.fees,
    });
    return {
      currentEquityUsd: currentMark.equityUsd,
      buyHoldEquityUsd: buyHoldMark.equityUsd,
      gainUsd: currentMark.equityUsd.minus(buyHoldMark.equityUsd),
    };
  };

  const mark = (
    at: number,
    selected: Readonly<Record<RotationVenueId, TickBook>>,
    forcePoint: boolean,
  ): MarkResult => {
    const result = markInventories(current, selected);
    if (!hasInitialMark) {
      initialEquityUsd = result.currentEquityUsd;
      buyHoldInitialEquityUsd = result.buyHoldEquityUsd;
      peakEquityUsd = result.currentEquityUsd;
      hasInitialMark = true;
    }
    const peak = peakEquityUsd;
    const drawdownUsd = maxDecimal(ZERO, peak.minus(result.currentEquityUsd));
    maxDrawdownUsd = maxDecimal(maxDrawdownUsd, drawdownUsd);
    peakEquityUsd = maxDecimal(peak, result.currentEquityUsd);
    if (forcePoint || lastSampleAt === null || sampleMs <= 0 || at - lastSampleAt >= sampleMs) {
      equityCurve.push({
        at,
        executableEquityUsd: result.currentEquityUsd,
        buyHoldEquityUsd: result.buyHoldEquityUsd,
        strategyGainVsBuyHoldUsd: result.gainUsd,
        realizedPnlUsd: cumulativeRealizedUsd,
        drawdownUsd,
      });
      lastSampleAt = at;
    }
    finalMark = result;
    hasFinalMark = true;
    return result;
  };

  const executePending = (pending: PendingAction): void => {
    const selectedResult = selectExecutionBooksAt({
      buyBooks: books.gateio,
      sellBooks: books.bitget,
      executionTime: pending.executeAt,
      maxGapMs: input.maxGapMs,
    });
    if (!selectedResult.ok) {
      reject(selectedResult.reason);
      actions.push(
        actionFromDecision({
          sequence: actions.length + 1,
          signalAt: pending.signalAt,
          attemptedAt: pending.executeAt,
          executedAt: null,
          signalDecision: pending.signalDecision,
          executedDecision: null,
          status: 'rejected',
          rejectionReason: selectedResult.reason,
          actualEquityDeltaUsd: ZERO,
        }),
      );
      return;
    }
    const selected = {
      gateio: selectedResult.selection.buyBook,
      bitget: selectedResult.selection.sellBook,
    };
    const executedDecision = planRotation(
      policyInput({
        symbol,
        decisionAt: pending.executeAt,
        books: selected,
        inventories: current,
        initialInventories,
        markets,
        fees: input.fees,
        targets: input.targets,
        ageStart,
      }),
    );
    if (executedDecision.action !== pending.signalDecision.action) {
      reject('execution_action_changed');
      actions.push(
        actionFromDecision({
          sequence: actions.length + 1,
          signalAt: pending.signalAt,
          attemptedAt: pending.executeAt,
          executedAt: null,
          signalDecision: pending.signalDecision,
          executedDecision,
          status: 'rejected',
          rejectionReason: 'execution_action_changed',
          actualEquityDeltaUsd: ZERO,
        }),
      );
      return;
    }
    if (executedDecision.action === 'ARBITRAGE') {
      reject('arbitrage_requires_core_ledger');
      actions.push(
        actionFromDecision({
          sequence: actions.length + 1,
          signalAt: pending.signalAt,
          attemptedAt: pending.executeAt,
          executedAt: null,
          signalDecision: pending.signalDecision,
          executedDecision,
          status: 'rejected',
          rejectionReason: 'arbitrage_requires_core_ledger',
          actualEquityDeltaUsd: ZERO,
        }),
      );
      return;
    }
    const plan = executedDecision.plan;
    if (plan === null) {
      reject('execution_plan_missing');
      actions.push(
        actionFromDecision({
          sequence: actions.length + 1,
          signalAt: pending.signalAt,
          attemptedAt: pending.executeAt,
          executedAt: null,
          signalDecision: pending.signalDecision,
          executedDecision,
          status: 'rejected',
          rejectionReason: 'execution_plan_missing',
          actualEquityDeltaUsd: ZERO,
        }),
      );
      return;
    }
    for (const leg of plan.sellLegs) {
      if (usedBooks.has(`${leg.venueId}:sell:${leg.bookId}`)) {
        reject('book_already_used');
        actions.push(
          actionFromDecision({
            sequence: actions.length + 1,
            signalAt: pending.signalAt,
            attemptedAt: pending.executeAt,
            executedAt: null,
            signalDecision: pending.signalDecision,
            executedDecision,
            status: 'rejected',
            rejectionReason: 'book_already_used',
            actualEquityDeltaUsd: ZERO,
          }),
        );
        return;
      }
    }
    let next: Record<RotationVenueId, RotationVenueInventory>;
    try {
      next = verifyInventoryPlan({
        plan,
        books: selected,
        inventories: current,
        fees: input.fees,
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      reject(reason);
      actions.push(
        actionFromDecision({
          sequence: actions.length + 1,
          signalAt: pending.signalAt,
          attemptedAt: pending.executeAt,
          executedAt: null,
          signalDecision: pending.signalDecision,
          executedDecision,
          status: 'rejected',
          rejectionReason: reason,
          actualEquityDeltaUsd: ZERO,
        }),
      );
      return;
    }
    const beforeMark = markInventories(current, selected);
    const afterMark = markInventories(next, selected);
    const actualDelta = afterMark.currentEquityUsd.minus(beforeMark.currentEquityUsd);
    if (!approxEqual(actualDelta, plan.executableEquityDeltaUsd)) {
      reject('plan_equity_delta_mismatch');
      actions.push(
        actionFromDecision({
          sequence: actions.length + 1,
          signalAt: pending.signalAt,
          attemptedAt: pending.executeAt,
          executedAt: null,
          signalDecision: pending.signalDecision,
          executedDecision,
          status: 'rejected',
          rejectionReason: 'plan_equity_delta_mismatch',
          actualEquityDeltaUsd: ZERO,
        }),
      );
      return;
    }
    const before = cloneInventories(current);
    for (const venue of ROTATION_VENUES) {
      current[venue] = cloneInventory(next[venue]);
      assertNonNegative(current[venue], venue);
    }
    for (const leg of plan.sellLegs) usedBooks.add(`${leg.venueId}:sell:${leg.bookId}`);
    cumulativeRealizedUsd = cumulativeRealizedUsd.plus(plan.realizedPnlUsd);
    cumulativeProceedsUsd = cumulativeProceedsUsd.plus(plan.proceedsUsd);
    updateInventoryAge(ageStart, before, current, pending.executeAt);
    mark(pending.executeAt, selected, true);
    actions.push(
      actionFromDecision({
        sequence: actions.length + 1,
        signalAt: pending.signalAt,
        attemptedAt: pending.executeAt,
        executedAt: pending.executeAt,
        signalDecision: pending.signalDecision,
        executedDecision,
        status: 'executed',
        rejectionReason: null,
        actualEquityDeltaUsd: actualDelta,
      }),
    );
  };

  const joins = strictJoinBooks(books.gateio, books.bitget, input.maxGapMs);
  if (joins.length === 0) throw new Error(`no strict two-venue books for ${symbol}`);
  const firstAt = Math.max(joins[0]!.left.fetchedAt, joins[0]!.right.fetchedAt);
  for (const venue of ROTATION_VENUES) {
    if (initialInventories[venue].base.gt(0)) ageStart[venue] = firstAt;
  }

  let decisionIndex = 0;
  let pending: PendingAction | undefined;
  while (decisionIndex < joins.length || pending !== undefined) {
    const nextJoin = joins[decisionIndex];
    const nextAt =
      nextJoin === undefined
        ? Number.POSITIVE_INFINITY
        : Math.max(nextJoin.left.fetchedAt, nextJoin.right.fetchedAt);
    if (pending !== undefined && pending.executeAt <= nextAt) {
      executePending(pending);
      pending = undefined;
      continue;
    }
    if (nextJoin === undefined) break;
    decisionIndex += 1;
    const selectedJoin = { gateio: nextJoin.left, bitget: nextJoin.right };
    mark(nextAt, selectedJoin, false);
    const decision = planRotation(
      policyInput({
        symbol,
        decisionAt: nextAt,
        books: selectedJoin,
        inventories: current,
        initialInventories,
        markets,
        fees: input.fees,
        targets: input.targets,
        ageStart,
      }),
    );
    if (decision.action === 'WAIT') {
      reject(`policy_${decision.reasonCode}`);
      continue;
    }
    if (decision.plan === null) {
      reject('policy_plan_missing');
      continue;
    }
    if (decision.action === 'ARBITRAGE') {
      reject('arbitrage_requires_core_ledger');
      actions.push(
        actionFromDecision({
          sequence: actions.length + 1,
          signalAt: nextAt,
          attemptedAt: null,
          executedAt: null,
          signalDecision: decision,
          executedDecision: null,
          status: 'rejected',
          rejectionReason: 'arbitrage_requires_core_ledger',
          actualEquityDeltaUsd: ZERO,
        }),
      );
      continue;
    }
    if (pending !== undefined) {
      reject('batch_in_progress');
      continue;
    }
    pending = {
      signalAt: nextAt,
      executeAt: nextAt + input.executionLatencyMs,
      signalDecision: decision,
    };
  }
  if (pending !== undefined) executePending(pending);

  if (!hasInitialMark || !hasFinalMark) {
    throw new Error(`runner produced no marked equity for ${symbol}`);
  }
  const initialUsdt = initialInventories.gateio.usdt.plus(initialInventories.bitget.usdt);
  const initialCostBasis = initialInventories.gateio.costBasisUsd.plus(
    initialInventories.bitget.costBasisUsd,
  );
  const finalUsdt = current.gateio.usdt.plus(current.bitget.usdt);
  const finalCostBasis = current.gateio.costBasisUsd.plus(current.bitget.costBasisUsd);
  const initialInventoryRealizablePnlUsd = initialEquityUsd
    .minus(initialUsdt)
    .minus(initialCostBasis);
  const finalInventoryRealizablePnlUsd = finalMark.currentEquityUsd
    .minus(finalUsdt)
    .minus(finalCostBasis);
  const absoluteEquityPnlUsd = finalMark.currentEquityUsd.minus(initialEquityUsd);
  const unrealizedPnlUsd = absoluteEquityPnlUsd.minus(cumulativeRealizedUsd);
  const reconciledPnlUsd = cumulativeRealizedUsd
    .plus(finalInventoryRealizablePnlUsd)
    .minus(initialInventoryRealizablePnlUsd);
  return {
    symbol,
    initialInventories,
    finalInventories: cloneInventories(current),
    initialExecutableEquityUsd: initialEquityUsd,
    finalExecutableEquityUsd: finalMark.currentEquityUsd,
    absoluteEquityPnlUsd,
    buyHoldFinalEquityUsd: finalMark.buyHoldEquityUsd,
    buyHoldPnlUsd: finalMark.buyHoldEquityUsd.minus(buyHoldInitialEquityUsd),
    strategyGainVsBuyHoldUsd: finalMark.currentEquityUsd.minus(finalMark.buyHoldEquityUsd),
    realizedPnlUsd: cumulativeRealizedUsd,
    unrealizedPnlUsd,
    initialInventoryRealizablePnlUsd,
    finalInventoryRealizablePnlUsd,
    finalCostBasisUsd: finalCostBasis,
    totalProceedsUsd: cumulativeProceedsUsd,
    maxDrawdownUsd,
    actions,
    rejectionReasons,
    equityCurve,
    accountingInvariantOk: approxEqual(absoluteEquityPnlUsd, reconciledPnlUsd, new Decimal('1e-7')),
    executionModel: {
      mode: 'inventory_only_plan_projection',
      latencyMs: input.executionLatencyMs,
      limitations: [
        'ARBITRAGE plans are reported but not executed because the core planner is not exported',
        'inventory actions are sell-only plans whose projectedVenues and legs are replayed and verified',
        'FOK fills are assumed full at the selected execution books; partial fills and maker queue are not modeled',
      ],
    },
  };
}
