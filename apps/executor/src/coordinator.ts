import {
  BatchStateMachine,
  Decimal,
  ExecutionGate,
  ZERO,
  alignAmountDown,
  alignToCommonAmountStep,
  canonicalAmountFromExchange,
  canonicalMarketForEvaluation,
  canonicalPriceFromExchange,
  calculateSellDepthByBase,
  evaluateS1InventoryRecovery,
  evaluateS1Preparation,
  evaluateS1Direction,
  exchangeAmountFromCanonical,
  exchangePriceFromCanonical,
  isAligned,
  marketBaseMultiplier,
  marketExchangeBase,
  marketsShareUnderlying,
  normalizeBookForMarket,
  validateOrderBook,
  type BatchState,
  type HealthState,
  type MarketMetadata,
  type OpportunityResult,
  type RiskLimits,
} from '@arb/core';
import type { ArbitrageRepository, InventoryCycleRecord } from '@arb/storage';
import { accountClosedTrade, type ClosedTradeAccounting } from './profit-accounting.js';
import { checkNoOpenOrders } from './open-orders.js';
import { isTransientNetworkError } from './network-retry.js';
import { PreflightCache } from './preflight-cache.js';
import type {
  ApiCredentials,
  BalanceSnapshot,
  CexAdapter,
  OrderQuery,
  OrderState,
} from '@arb/venues-cex';

export interface ExecutionVenue {
  adapter: CexAdapter;
  market: MarketMetadata;
  credentials: ApiCredentials;
  healthState: HealthState;
  feeRebatePct?: Decimal;
}

export interface LiveExecutionRequest {
  batchId: string;
  opportunity: OpportunityResult;
  opportunityId?: number;
  buy: ExecutionVenue;
  sell: ExecutionVenue;
  confirmedBatchId: string;
  confirmationMode?: ExecutionConfirmationMode;
  intent?: 'arbitrage' | 'inventory_preparation' | 'inventory_recovery';
  preparation?: {
    maxCostBps: Decimal;
    maxCostUsd: Decimal;
  };
  cycleEntry?: {
    maxHoldMs: number;
  };
  cycleRecovery?: {
    cycleId: number;
    minCycleNetBps: Decimal;
    minRecoveryNetBps: Decimal;
    maxRecoveryLossBps: Decimal;
    maxRecoveryLossUsd: Decimal;
  };
}

export type ExecutionConfirmationMode = 'manual' | 'automatic';

function feeInQuote(input: {
  fee: Decimal;
  feeCurrency?: string | undefined;
  base: string;
  quote: string;
  price: Decimal;
}): Decimal {
  if (!input.fee.gt(0)) return ZERO;
  const currency = input.feeCurrency?.trim().toUpperCase();
  if (currency === input.base.trim().toUpperCase()) return input.fee.mul(input.price);
  return input.fee;
}

function baseFeeAmount(input: { fee: Decimal; feeCurrency?: string; base: string }): Decimal {
  if (!input.fee.gt(0)) return ZERO;
  return input.feeCurrency?.trim().toUpperCase() === input.base.trim().toUpperCase()
    ? input.fee
    : ZERO;
}

export type LiveExecutionOutcome =
  'BLOCKED' | 'PREFLIGHT_FAILED' | 'LEG1_REJECTED' | 'PARALLEL_REJECTED' | 'CLOSED' | 'SAFE_STOP';

export type LegExecutionMode = 'serial' | 'parallel_fok' | 'maker_taker';

export interface LiveExecutionResult {
  batchId: string;
  outcome: LiveExecutionOutcome;
  state: BatchState;
  states: BatchState[];
  reasons: string[];
  realizedProfit?: Decimal;
  ordersSubmitted: number;
  timing?: LiveExecutionTiming;
}

export interface LiveExecutionTiming {
  executeStartedAt: number;
  bookFetchStartedAt?: number;
  bookFetchCompletedAt?: number;
  balanceFetchStartedAt?: number;
  balanceFetchCompletedAt?: number;
  openOrderCheckCompletedAt?: number;
  evaluationCompletedAt?: number;
  preflightAt?: number;
  balanceSource?: 'cache' | 'rest';
  openOrderSource?: 'cache' | 'rest';
  bookSources?: {
    buy: 'hot' | 'snapshot' | 'rest';
    sell: 'hot' | 'snapshot' | 'rest';
  };
}

interface PreparedLimitOrder {
  symbol: string;
  side: 'buy' | 'sell';
  type: 'limit';
  amount: Decimal;
  price: Decimal;
  timeInForce: 'IOC' | 'FOK';
  clientOrderId: string;
}

type FreshBookResult =
  | {
      ok: true;
      book: import('@arb/core').OrderBookSnapshot;
      source: 'hot' | 'snapshot' | 'rest';
      ageMs: number;
      fetchMs: number;
    }
  | { ok: false; reasons: string[] };

interface VenueBalanceBaseline {
  base?: BalanceSnapshot;
  quote?: BalanceSnapshot;
}

interface ParallelFokPlan {
  request: LiveExecutionRequest;
  executionId: number;
  preflightAt: number;
  buyPrice: Decimal;
  sellPrice: Decimal;
  buyAmount: Decimal;
  sellAmount: Decimal;
  buyMultiplier: Decimal;
  sellMultiplier: Decimal;
  buyBalanceBaseline: VenueBalanceBaseline;
  sellBalanceBaseline: VenueBalanceBaseline;
  markOrderSubmitted?: () => void;
  transition: (to: BatchState) => void;
  safeStop: (reason: string) => LiveExecutionResult;
  outcome: (value: LiveExecutionOutcome, realized?: Decimal) => LiveExecutionResult;
  finalizeCycle: (entryBaseAmount: Decimal) => boolean;
  abortCycle: () => void;
  cycleMetadata: () => Record<string, unknown>;
  states: () => readonly BatchState[];
}

function findBalance(
  rows: readonly BalanceSnapshot[],
  venueId: string,
  currency: string,
): BalanceSnapshot | undefined {
  return rows.find(
    (balance) =>
      balance.venueId === venueId && balance.currency.toUpperCase() === currency.toUpperCase(),
  );
}

function venueBalanceBaseline(
  venue: ExecutionVenue,
  rows: readonly BalanceSnapshot[],
): VenueBalanceBaseline {
  const base = findBalance(rows, venue.adapter.venueId, marketExchangeBase(venue.market));
  const quote = findBalance(rows, venue.adapter.venueId, venue.market.quote);
  return {
    ...(base ? { base } : {}),
    ...(quote ? { quote } : {}),
  };
}

function sameBalanceValue(left?: BalanceSnapshot, right?: BalanceSnapshot): boolean {
  const normalize = (value?: BalanceSnapshot): string =>
    value ? `${value.free.toFixed()}|${value.used.toFixed()}|${value.total.toFixed()}` : 'missing';
  return normalize(left) === normalize(right);
}

function hasBalanceCurrencies(
  rows: readonly BalanceSnapshot[],
  venueId: string,
  currencies: readonly string[],
): boolean {
  const present = new Set(
    rows.filter((row) => row.venueId === venueId).map((row) => row.currency.trim().toUpperCase()),
  );
  return currencies.every((currency) => present.has(currency.trim().toUpperCase()));
}

function syntheticNoFillOrder(
  order: {
    venueOrderId?: string;
    clientOrderId: string;
    symbol: string;
    side: 'buy' | 'sell';
    type: string;
    price?: Decimal;
    amount: Decimal;
  },
  reason: string,
): OrderState {
  return {
    venueOrderId: order.venueOrderId ?? order.clientOrderId,
    clientOrderId: order.clientOrderId,
    symbol: order.symbol,
    side: order.side,
    type: order.type,
    ...(order.price ? { price: order.price } : {}),
    amount: order.amount,
    filled: ZERO,
    remaining: order.amount,
    status: 'canceled',
    raw: { reconciliation: reason },
  };
}

function isDefinitiveNoFillCreateError(error: unknown): boolean {
  return /FOK_NOT_FILL|cannot be filled completely|ioc[^\n]*not[^\n]*fill/i.test(String(error));
}

function isOrderNotFoundError(message: string): boolean {
  if (/ordernotfound|client_id_not_found/i.test(message)) return true;
  return /\u59d4\u5355\u4e0d\u5b58\u5728|order not found/i.test(message);
}

function terminalOrderCanBeTrusted(order: OrderState): boolean {
  if (order.amount.lt(0) || order.filled.lt(0) || order.remaining.lt(0)) return false;
  if (order.filled.gt(order.amount)) return false;
  if (order.status === 'closed') {
    return order.filled.eq(order.amount) && order.remaining.eq(0);
  }
  if (order.status === 'canceled') {
    return order.filled.plus(order.remaining).eq(order.amount);
  }
  if (order.status === 'rejected') {
    return order.filled.eq(0) && order.remaining.eq(order.amount);
  }
  return false;
}

export interface CexLiveExecutorOptions {
  repository: ArbitrageRepository;
  gate: ExecutionGate;
  limits: RiskLimits;
  liveEnabled: boolean;
  autoExecutionEnabled?: boolean;
  legMode?: LegExecutionMode;
  preflightCache?: PreflightCache;
  /** Max loss accepted to flatten a position whose first leg already filled. */
  maxPostFillExitLossUsd?: Decimal;
  settings: {
    maxOrderbookAgeMs: number;
    orderbookDepth?: number;
    maxSignalAgeMs?: number;
    maxPreflightMs?: number;
    minNetProfitBps: Decimal;
    maxSlippageBps: Decimal;
    minProfitUsd: Decimal;
    safetyBufferBps: Decimal;
    maxGasCostUsd: Decimal;
    maxTransferTaxBps: Decimal;
    minBuyQuoteReserveUsd?: Decimal;
    preflightBalanceMaxAgeMs?: number;
    preflightOpenOrderMaxAgeMs?: number;
    preflightHotBookMaxAgeMs?: number;
  };
  sleep?: (ms: number) => Promise<void>;
  clock?: () => number;
}

/**
 * How stale a sell-side book may be when we are about to close an open position.
 *
 * The strategy's whole window is ~2.6 s (median profitable episode) and our
 * round trip is also ~2.6 s. Reusing a 3 s cached book at the moment of the
 * hedge means trading on a market we know has moved.
 */
const POST_FILL_BOOK_MAX_AGE_MS = 400;

/**
 * How old a preflight book may be when the order is actually submitted.
 *
 * Preflight reads the book, then spends 1.5-2 s on private REST calls
 * (balance + open orders) before the first order leaves. The book age at
 * decision time is therefore not the age at submission time.
 *
 * Measured on 48 real S1 executions: sell-leg fill rate by book age at
 * submission was 8/9 below 500 ms, 6/7 at 500-1000 ms, 9/24 at 1-2 s, 0/3 at
 * 2-3 s and 1/5 above. Execution 139 submitted its sell into a 4.9 s old book,
 * filled zero, and left 5289 WARD unhedged.
 *
 * 1500 ms keeps almost every measured fill and rejects the population that
 * never fills.
 */
const SUBMIT_BOOK_MAX_AGE_MS = 1_500;

function normalizedInstrument(market: MarketMetadata): string {
  return `${market.base}/${market.quote}`.trim().toUpperCase();
}

function feeConfigured(value: Decimal | undefined): boolean {
  return value !== undefined && value.isFinite() && value.gte(0);
}

function storedMultiplierMatches(market: MarketMetadata, stored: string | undefined): boolean {
  if (stored === undefined || stored.trim() === '') return true;
  try {
    return new Decimal(stored).eq(marketBaseMultiplier(market));
  } catch {
    return false;
  }
}

function hasLiveExecutionCapabilities(venue: ExecutionVenue): boolean {
  const capabilities = venue.adapter.capabilities;
  return (
    capabilities.privateBalances &&
    capabilities.createOrder &&
    capabilities.fetchOrder &&
    capabilities.cancelOrder &&
    typeof venue.adapter.fetchBalances === 'function' &&
    typeof venue.adapter.createOrder === 'function' &&
    typeof venue.adapter.fetchOrder === 'function' &&
    typeof venue.adapter.cancelOrder === 'function'
  );
}

function routeIsConsistent(request: LiveExecutionRequest): boolean {
  const opportunity = request.opportunity;
  const buyInstrument = normalizedInstrument(request.buy.market);
  const sellInstrument = normalizedInstrument(request.sell.market);
  const storedBuySymbol = opportunity.metadata?.buySymbol;
  const storedSellSymbol = opportunity.metadata?.sellSymbol;
  return (
    (opportunity.strategy === 'S1' || opportunity.strategy === 'DISLOCATION') &&
    request.buy.adapter.venueId === opportunity.venueBuy &&
    request.sell.adapter.venueId === opportunity.venueSell &&
    request.buy.market.venueId === request.buy.adapter.venueId &&
    request.sell.market.venueId === request.sell.adapter.venueId &&
    request.buy.market.active &&
    request.sell.market.active &&
    buyInstrument === sellInstrument &&
    buyInstrument === opportunity.instrumentKey.trim().toUpperCase() &&
    (!storedBuySymbol || storedBuySymbol === request.buy.market.exchangeSymbol) &&
    (!storedSellSymbol || storedSellSymbol === request.sell.market.exchangeSymbol) &&
    storedMultiplierMatches(request.buy.market, opportunity.metadata?.buyBaseMultiplier) &&
    storedMultiplierMatches(request.sell.market, opportunity.metadata?.sellBaseMultiplier)
  );
}

function executionStrategy(request: LiveExecutionRequest): string {
  if (request.intent === 'inventory_preparation') return 'PREP';
  if (request.intent === 'inventory_recovery') return 'RECOVERY';
  // A dislocation is its own execution record so spike-trade P&L can be
  // measured separately from normal S1 rotation.
  return request.opportunity.strategy === 'DISLOCATION' ? 'DISLOCATION' : 'S1';
}

export class CexLiveExecutor {
  readonly #repository: ArbitrageRepository;
  readonly #gate: ExecutionGate;
  readonly #limits: RiskLimits;
  readonly #liveEnabled: boolean;
  readonly #autoExecutionEnabled: boolean;
  readonly #legMode: LegExecutionMode;
  readonly #preflightCache: PreflightCache | undefined;
  readonly #settings: CexLiveExecutorOptions['settings'];
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #clock: () => number;
  /**
   * Largest loss we will accept to flatten a position we already filled.
   * Beyond this, stopping (and raising an operator alert) is cheaper than
   * dumping into a collapsed book.
   */
  readonly #maxPostFillExitLossUsd: Decimal;

  constructor(options: CexLiveExecutorOptions) {
    this.#repository = options.repository;
    this.#gate = options.gate;
    this.#limits = options.limits;
    this.#liveEnabled = options.liveEnabled;
    this.#autoExecutionEnabled = options.autoExecutionEnabled === true;
    this.#legMode = options.legMode ?? 'serial';
    this.#preflightCache = options.preflightCache;
    this.#settings = options.settings;
    this.#maxPostFillExitLossUsd = options.maxPostFillExitLossUsd ?? new Decimal(0.5);
    this.#sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.#clock = options.clock ?? Date.now;
  }

  // Called by the supervisor once a SAFE_STOP has been fully resolved (for
  // example by a confirmed residual hedge). Without this the persisted latch
  // stays on and every later signal is refused.
  releaseKillSwitch(): void {
    this.#gate.setKillSwitch(false);
  }

  async execute(request: LiveExecutionRequest): Promise<LiveExecutionResult> {
    const executeStartedAt = this.#clock();
    const timing: LiveExecutionTiming = { executeStartedAt };
    const machine = new BatchStateMachine();
    const states: BatchState[] = ['IDLE'];
    const reasons: string[] = [];
    let ordersSubmitted = 0;
    let entryCycleId: number | undefined;
    let recoveryCycleId: number | undefined;
    let cycleAttemptFinalized = false;
    const cycleExecutionMetadata = (): Record<string, unknown> => ({
      ...(entryCycleId !== undefined ? { cycleId: entryCycleId } : {}),
      ...(recoveryCycleId !== undefined ? { cycleId: recoveryCycleId } : {}),
    });
    const finalizeFailedCycleAttempt = (value: LiveExecutionOutcome): void => {
      if (cycleAttemptFinalized || value === 'CLOSED') return;
      cycleAttemptFinalized = true;
      const now = this.#clock();
      try {
        const withoutFill =
          value === 'BLOCKED' ||
          value === 'PREFLIGHT_FAILED' ||
          value === 'LEG1_REJECTED' ||
          value === 'PARALLEL_REJECTED';
        if (recoveryCycleId !== undefined) {
          if (withoutFill) {
            this.#repository.releaseInventoryCycle(
              recoveryCycleId,
              `attempt_${value.toLowerCase()}`,
              now,
            );
          } else {
            this.#repository.failInventoryCycle(
              recoveryCycleId,
              'UNKNOWN',
              `attempt_${value.toLowerCase()}`,
              now,
            );
          }
          return;
        }
        if (entryCycleId !== undefined) {
          this.#repository.failInventoryCycle(
            entryCycleId,
            withoutFill ? 'VOID' : 'UNKNOWN',
            `attempt_${value.toLowerCase()}`,
            now,
          );
        }
      } catch (error) {
        this.#repository.recordRiskEvent(
          'critical',
          'inventory_cycle_state_persist_failed',
          error instanceof Error ? error.message : String(error),
          { batchId: request.batchId, outcome: value },
          now,
        );
        this.#gate.setKillSwitch(true, 'inventory_cycle_state_persist_failed');
        this.#repository.setSetting('kill_switch', 'true', now);
      }
    };
    const transition = (to: BatchState): void => {
      machine.transition(to);
      states.push(to);
      const executionId = this.#executionIds.get(request.batchId);
      if (executionId !== undefined) {
        // A terminal state must also stamp closed_at.
        //
        // countOpenExecutions() counts rows where closed_at IS NULL, so a
        // PREFLIGHT_FAILED execution that never wrote closed_at counted as
        // "open" forever. Measured 2026-11-19: one rejected preflight blocked
        // every later candidate with waitReason=open_execution for as long as
        // the process lived.
        const terminal = machine.isTerminal();
        this.#repository.updateExecutionStatus(executionId, to, {
          metadata: { states: [...states], ...cycleExecutionMetadata() },
          ...(terminal ? { closedAt: this.#clock() } : {}),
        });
      }
    };
    const outcome = (value: LiveExecutionOutcome, realized?: Decimal): LiveExecutionResult => {
      finalizeFailedCycleAttempt(value);
      return {
        batchId: request.batchId,
        outcome: value,
        state: machine.state,
        states,
        reasons,
        ordersSubmitted,
        timing: { ...timing },
        ...(realized ? { realizedProfit: realized } : {}),
      };
    };
    const safeStop = (reason: string): LiveExecutionResult => {
      reasons.push(reason);
      this.#gate.setKillSwitch(true, reason);
      this.#repository.setSetting('kill_switch', 'true', this.#clock());
      this.#repository.recordRiskEvent('critical', 'execution_safe_stop', reason, {
        batchId: request.batchId,
        states,
      });
      if (machine.state !== 'SAFE_STOP') transition('SAFE_STOP');
      const executionId = this.#executionIds.get(request.batchId);
      if (executionId !== undefined) {
        this.#repository.updateExecutionStatus(executionId, 'SAFE_STOP', {
          safeModeReason: reason,
          metadata: { states: [...states], reasons: [...reasons], ...cycleExecutionMetadata() },
        });
      }
      return outcome('SAFE_STOP');
    };
    const intent = request.intent ?? 'arbitrage';
    const preparation = intent === 'inventory_preparation' ? request.preparation : undefined;
    const recoveryBudget = intent === 'inventory_recovery' ? request.cycleRecovery : undefined;
    const cycleEntry = intent === 'arbitrage' ? request.cycleEntry : undefined;
    if (intent === 'inventory_preparation' && !preparation) {
      reasons.push('preparation_budget_missing');
      return outcome('BLOCKED');
    }
    if (intent === 'inventory_recovery' && !recoveryBudget) {
      reasons.push('cycle_recovery_budget_missing');
      return outcome('BLOCKED');
    }
    if (
      cycleEntry &&
      (!Number.isInteger(cycleEntry.maxHoldMs) ||
        cycleEntry.maxHoldMs < 60_000 ||
        cycleEntry.maxHoldMs > 604_800_000)
    ) {
      reasons.push('cycle_entry_budget_invalid');
      return outcome('BLOCKED');
    }
    let recoveryCycle: InventoryCycleRecord | undefined;
    if (recoveryBudget) {
      if (
        !Number.isInteger(recoveryBudget.cycleId) ||
        recoveryBudget.cycleId <= 0 ||
        !recoveryBudget.minCycleNetBps.isFinite() ||
        recoveryBudget.minCycleNetBps.lt(0) ||
        !recoveryBudget.minRecoveryNetBps.isFinite() ||
        recoveryBudget.minRecoveryNetBps.gt(0) ||
        !recoveryBudget.maxRecoveryLossBps.isFinite() ||
        recoveryBudget.maxRecoveryLossBps.lt(0) ||
        recoveryBudget.maxRecoveryLossBps.gt(1_000) ||
        recoveryBudget.maxRecoveryLossBps.lt(recoveryBudget.minRecoveryNetBps.abs()) ||
        !recoveryBudget.maxRecoveryLossUsd.isFinite() ||
        recoveryBudget.maxRecoveryLossUsd.lt(0) ||
        recoveryBudget.maxRecoveryLossUsd.gt(this.#limits.dailyMaxLoss)
      ) {
        reasons.push('cycle_recovery_budget_invalid');
        return outcome('BLOCKED');
      }
      recoveryCycle = this.#repository.inventoryCycle(recoveryBudget.cycleId);
      if (!recoveryCycle) {
        reasons.push('cycle_recovery_not_found');
        return outcome('BLOCKED');
      }
      if (recoveryCycle.status !== 'OPEN') {
        reasons.push(`cycle_recovery_not_open:${recoveryCycle.status}`);
        return outcome('BLOCKED');
      }
      if (recoveryCycle.expiresAt <= executeStartedAt) {
        reasons.push('cycle_recovery_expired');
        return outcome('BLOCKED');
      }
      if (!recoveryCycle.entryBaseAmount || !recoveryCycle.entryBaseAmount.gt(0)) {
        reasons.push('cycle_recovery_base_missing');
        return outcome('BLOCKED');
      }
      if (
        recoveryCycle.base.toUpperCase() !== request.opportunity.instrumentKey.split('/')[0] ||
        recoveryCycle.quote.toUpperCase() !== request.opportunity.instrumentKey.split('/')[1] ||
        recoveryCycle.buyVenue !== request.sell.adapter.venueId ||
        recoveryCycle.sellVenue !== request.buy.adapter.venueId
      ) {
        reasons.push('cycle_recovery_route_mismatch');
        return outcome('BLOCKED');
      }
    }

    const finalizeSuccessfulCycle = (
      executionId: number,
      recoveryNetBps: Decimal,
      entryBaseAmount: Decimal,
    ): boolean => {
      try {
        if (entryCycleId !== undefined) {
          this.#repository.activateInventoryCycle(
            entryCycleId,
            executionId,
            entryBaseAmount,
            this.#clock(),
          );
        }
        if (recoveryCycle && recoveryCycleId !== undefined) {
          this.#repository.completeInventoryCycle({
            cycleId: recoveryCycleId,
            recoveryExecutionId: executionId,
            recoveryNetBps,
            combinedNetBps: recoveryCycle.entryNetBps.plus(recoveryNetBps),
            now: this.#clock(),
          });
        }
        cycleAttemptFinalized = true;
        return true;
      } catch (error) {
        cycleAttemptFinalized = true;
        const message = error instanceof Error ? error.message : String(error);
        this.#repository.recordRiskEvent(
          'critical',
          'inventory_cycle_state_persist_failed',
          message,
          {
            batchId: request.batchId,
            ...(entryCycleId !== undefined ? { entryCycleId } : {}),
            ...(recoveryCycleId !== undefined ? { recoveryCycleId } : {}),
          },
          this.#clock(),
        );
        this.#gate.setKillSwitch(true, 'inventory_cycle_state_persist_failed');
        this.#repository.setSetting('kill_switch', 'true', this.#clock());
        return false;
      }
    };

    if (!this.#liveEnabled) {
      reasons.push('live_execution_disabled');
      return outcome('BLOCKED');
    }
    if (request.confirmedBatchId !== request.batchId) {
      reasons.push('manual_confirmation_mismatch');
      return outcome('BLOCKED');
    }
    const confirmationMode = request.confirmationMode ?? 'manual';
    if (confirmationMode === 'automatic') {
      if (!this.#autoExecutionEnabled) {
        reasons.push('automatic_execution_disabled');
        return outcome('BLOCKED');
      }
      if (this.#repository.getSetting('auto_execution_enabled') !== 'true') {
        reasons.push('persisted_automatic_execution_disabled');
        return outcome('BLOCKED');
      }
    }
    this.#repository.recordAudit(
      confirmationMode === 'automatic' ? 'executor' : 'operator',
      confirmationMode === 'automatic'
        ? 'automatic_batch_confirmation'
        : 'manual_batch_confirmation',
      {
        batchId: request.batchId,
        confirmedBatchId: request.confirmedBatchId,
        opportunityId: request.opportunityId ?? null,
        confirmationMode,
        confirmedAt: this.#clock(),
      },
      this.#clock(),
    );
    if (this.#repository.getSetting('kill_switch') !== 'false') {
      this.#gate.setKillSwitch(true, 'persisted_kill_switch_on');
      reasons.push('persisted_kill_switch_on');
      return outcome('BLOCKED');
    }
    if (
      !this.#repository.venueExecutionEnabled(request.buy.adapter.venueId) ||
      !this.#repository.venueExecutionEnabled(request.sell.adapter.venueId)
    ) {
      reasons.push('venue_execution_disabled');
      return outcome('BLOCKED');
    }
    if (!routeIsConsistent(request)) {
      reasons.push('route_mismatch');
      return outcome('BLOCKED');
    }
    if (!hasLiveExecutionCapabilities(request.buy) || !hasLiveExecutionCapabilities(request.sell)) {
      reasons.push('venue_execution_capability_missing');
      return outcome('BLOCKED');
    }

    transition('OPPORTUNITY_FOUND');
    transition('PREFLIGHT_CHECK');
    const initialSignalAgeMs = Math.max(0, this.#clock() - request.opportunity.sampledAt);
    if (
      this.#settings.maxSignalAgeMs !== undefined &&
      initialSignalAgeMs > this.#settings.maxSignalAgeMs
    ) {
      reasons.push('signal_expired');
      transition('PREFLIGHT_FAILED');
      return outcome('PREFLIGHT_FAILED');
    }
    if (this.#repository.getSetting('balance_mismatch') === 'true') {
      transition('BALANCE_MISMATCH');
      return safeStop('persisted_balance_mismatch');
    }
    const risk = this.#repository.riskSnapshot(this.#clock());
    const preflightStartedAt = this.#clock();
    timing.balanceFetchStartedAt = preflightStartedAt;
    timing.bookFetchStartedAt = preflightStartedAt;
    // The balance, open-order and both order-book reads are independent. Start
    // all of them together so a slow private REST call never serializes the
    // public book fetch that decides whether the opportunity still exists.
    const balanceFetchPromise = this.fetchBalanceRows(request).then((result) => {
      timing.balanceFetchCompletedAt = this.#clock();
      return result;
    });
    const openOrderCheckPromise = this.checkOpenOrders(request).then((result) => {
      timing.openOrderCheckCompletedAt = this.#clock();
      return result;
    });
    const bookFetchPromise = Promise.all([
      this.fetchFreshBook(request.buy),
      this.fetchFreshBook(request.sell),
    ]).then(([buyBookResult, sellBookResult]) => {
      timing.bookFetchCompletedAt = this.#clock();
      return { buyBookResult, sellBookResult };
    });
    const [balanceRows, openOrderCheck, books] = await Promise.all([
      balanceFetchPromise,
      openOrderCheckPromise,
      bookFetchPromise,
    ]);
    if (balanceRows.ok) timing.balanceSource = balanceRows.source;
    timing.openOrderSource = openOrderCheck.source;
    if (!balanceRows.ok) {
      reasons.push(...balanceRows.reasons);
      transition('PREFLIGHT_FAILED');
      return outcome('PREFLIGHT_FAILED');
    }
    if (openOrderCheck.orders.length > 0) {
      return safeStop('open_orders_present');
    }
    if (!openOrderCheck.ok) {
      reasons.push(...openOrderCheck.errors);
      transition('PREFLIGHT_FAILED');
      return outcome('PREFLIGHT_FAILED');
    }
    const { buyBookResult, sellBookResult } = books;
    if (buyBookResult.ok && sellBookResult.ok) {
      timing.bookSources = { buy: buyBookResult.source, sell: sellBookResult.source };
    }
    if (!buyBookResult.ok || !sellBookResult.ok) {
      if (!buyBookResult.ok) reasons.push(...buyBookResult.reasons);
      if (!sellBookResult.ok) reasons.push(...sellBookResult.reasons);
      transition('PREFLIGHT_FAILED');
      return outcome('PREFLIGHT_FAILED');
    }
    const evaluatedAt = this.#clock();
    const buyMultiplier = marketBaseMultiplier(request.buy.market);
    const sellMultiplier = marketBaseMultiplier(request.sell.market);
    const buyEvalMarket = canonicalMarketForEvaluation(request.buy.market);
    const sellEvalMarket = canonicalMarketForEvaluation(request.sell.market);
    const buyEvalBook = normalizeBookForMarket(buyBookResult.book, request.buy.market);
    const sellEvalBook = normalizeBookForMarket(sellBookResult.book, request.sell.market);
    if (
      !marketsShareUnderlying(
        request.buy.market,
        buyBookResult.book,
        request.sell.market,
        sellBookResult.book,
      )
    ) {
      reasons.push('alias_price_mismatch');
      transition('PREFLIGHT_FAILED');
      return outcome('PREFLIGHT_FAILED');
    }
    // A dislocation is by definition a price far from the reference mid and a
    // spread far above the S1 suspicious-spread ceiling. Those two guards exist
    // to catch broken books during normal S1; the dislocation detector has
    // already proved one venue moved while the other stayed on its own
    // baseline. Keeping them here would reject every real spike at preflight,
    // which is exactly what happened to IR/USDT (1,213 bps, 3.3 minutes).
    const dislocation = request.opportunity.strategy === 'DISLOCATION';
    const baseSettings = dislocation
      ? { ...this.#settings, suspiciousSpreadBps: ZERO, maxPriceDeviationBps: ZERO }
      : this.#settings;
    const evaluationSettings =
      preparation || recoveryBudget
        ? {
            ...baseSettings,
            safetyBufferBps: ZERO,
            minProfitUsd: ZERO,
            minNetProfitBps: ZERO,
          }
        : baseSettings;
    // The scanner signal may be much larger than the inventory actually held.
    // Evaluate recovery fees and loss budgets against the cycle-capped quantity,
    // otherwise a 30-USDT signal can reject a safe 10-USDT recovery.
    const recoveryBestAsk = buyEvalBook.asks[0]?.price;
    const recoveryRequestedNotional =
      recoveryCycle?.entryBaseAmount && recoveryBestAsk?.gt(0)
        ? Decimal.min(
            request.opportunity.requestedNotional,
            recoveryCycle.entryBaseAmount.mul(recoveryBestAsk),
          )
        : request.opportunity.requestedNotional;
    const evaluationInput = {
      base: buyEvalMarket.base,
      quote: buyEvalMarket.quote,
      buyMarket: buyEvalMarket,
      sellMarket: sellEvalMarket,
      buyBook: buyEvalBook,
      sellBook: sellEvalBook,
      requestedNotional: recoveryRequestedNotional,
      settings: evaluationSettings,
      now: evaluatedAt,
      venueHealth: {
        [request.buy.adapter.venueId]: request.buy.healthState,
        [request.sell.adapter.venueId]: request.sell.healthState,
      },
    } as const;
    const refreshed = preparation
      ? evaluateS1Preparation(evaluationInput, preparation)
      : recoveryBudget && recoveryCycle
        ? evaluateS1InventoryRecovery(evaluationInput, {
            entryNetBps: recoveryCycle.entryNetBps,
            minCycleNetBps: recoveryBudget.minCycleNetBps,
            minRecoveryNetBps: recoveryBudget.minRecoveryNetBps,
            maxRecoveryLossBps: recoveryBudget.maxRecoveryLossBps,
            maxRecoveryLossUsd: recoveryBudget.maxRecoveryLossUsd,
          })
        : evaluateS1Direction(evaluationInput);
    timing.evaluationCompletedAt = this.#clock();
    if (!refreshed.valid) {
      reasons.push(...refreshed.rejectionReasons);
      transition('PREFLIGHT_FAILED');
      return outcome('PREFLIGHT_FAILED');
    }
    if (!refreshed.expectedBuyPrice || !refreshed.expectedSellPrice) {
      reasons.push('price_precision_invalid');
      transition('PREFLIGHT_FAILED');
      return outcome('PREFLIGHT_FAILED');
    }
    const leg1Price = exchangePriceFromCanonical(refreshed.expectedBuyPrice, buyMultiplier);
    const plannedSellPrice = exchangePriceFromCanonical(
      refreshed.expectedSellPrice,
      sellMultiplier,
    );
    if (
      !request.buy.market.priceStep ||
      !request.sell.market.priceStep ||
      !request.buy.market.amountStep ||
      !request.sell.market.amountStep ||
      !buyEvalMarket.priceStep ||
      !sellEvalMarket.priceStep ||
      !isAligned(refreshed.expectedBuyPrice, buyEvalMarket.priceStep) ||
      !isAligned(refreshed.expectedSellPrice, sellEvalMarket.priceStep) ||
      !isAligned(leg1Price, request.buy.market.priceStep) ||
      !isAligned(plannedSellPrice, request.sell.market.priceStep)
    ) {
      reasons.push('price_precision_invalid');
      transition('PREFLIGHT_FAILED');
      return outcome('PREFLIGHT_FAILED');
    }
    const makerTaker = this.#legMode === 'maker_taker';
    if (
      makerTaker &&
      (!request.buy.adapter.capabilities.postOnly || !request.sell.adapter.capabilities.postOnly)
    ) {
      reasons.push('maker_taker_post_only_unsupported');
      transition('PREFLIGHT_FAILED');
      return outcome('PREFLIGHT_FAILED');
    }
    const parallelFok = this.#legMode === 'parallel_fok';
    if (parallelFok && (!request.buy.market.supportsFok || !request.sell.market.supportsFok)) {
      reasons.push('parallel_fok_unsupported');
      transition('PREFLIGHT_FAILED');
      return outcome('PREFLIGHT_FAILED');
    }
    const executableBase = refreshed.buyDepth?.executableBaseAmount ?? ZERO;
    const plannedBase =
      recoveryCycle?.entryBaseAmount !== null && recoveryCycle?.entryBaseAmount !== undefined
        ? Decimal.min(executableBase, recoveryCycle.entryBaseAmount)
        : executableBase;
    let plannedLeg1Amount = alignAmountDown(
      exchangeAmountFromCanonical(plannedBase, buyMultiplier),
      request.buy.market.amountStep!,
    );
    let plannedLeg2Amount = alignAmountDown(
      exchangeAmountFromCanonical(plannedBase, sellMultiplier),
      request.sell.market.amountStep!,
    );
    if (parallelFok) {
      const commonCanonical = alignToCommonAmountStep(
        Decimal.min(
          canonicalAmountFromExchange(plannedLeg1Amount, buyMultiplier),
          canonicalAmountFromExchange(plannedLeg2Amount, sellMultiplier),
        ),
        buyEvalMarket.amountStep!,
        sellEvalMarket.amountStep!,
      );
      plannedLeg1Amount = alignAmountDown(
        exchangeAmountFromCanonical(commonCanonical, buyMultiplier),
        request.buy.market.amountStep,
      );
      plannedLeg2Amount = alignAmountDown(
        exchangeAmountFromCanonical(commonCanonical, sellMultiplier),
        request.sell.market.amountStep,
      );
    }
    const plannedBuyCanonical = canonicalAmountFromExchange(plannedLeg1Amount, buyMultiplier);
    const plannedSellCanonical = canonicalAmountFromExchange(plannedLeg2Amount, sellMultiplier);
    const plannedBuyNotional = plannedLeg1Amount.mul(leg1Price);
    const plannedSellNotional = plannedSellCanonical.mul(plannedSellPrice);
    if (parallelFok && !plannedBuyCanonical.eq(plannedSellCanonical)) {
      reasons.push('parallel_amount_mismatch');
      transition('PREFLIGHT_FAILED');
      return outcome('PREFLIGHT_FAILED');
    }
    if (
      !plannedLeg1Amount.gt(0) ||
      !plannedLeg2Amount.gt(0) ||
      (request.buy.market.minAmount && plannedLeg1Amount.lt(request.buy.market.minAmount)) ||
      (request.sell.market.minAmount && plannedLeg2Amount.lt(request.sell.market.minAmount)) ||
      (request.buy.market.minNotional && plannedBuyNotional.lt(request.buy.market.minNotional)) ||
      (request.sell.market.minNotional && plannedSellNotional.lt(request.sell.market.minNotional))
    ) {
      reasons.push('below_min_notional');
      transition('PREFLIGHT_FAILED');
      return outcome('PREFLIGHT_FAILED');
    }
    const buyFeeBps = request.buy.market.feeTakerBps ?? ZERO;
    const requiredQuote = plannedBuyNotional
      .mul(new Decimal(1).plus(buyFeeBps.div(10_000)))
      .mul('1.01');
    const balances = this.validateBalances(
      request,
      balanceRows,
      requiredQuote,
      parallelFok ? plannedSellCanonical : plannedBase,
    );
    if (!balances.ok) {
      reasons.push(...balances.reasons);
      if (
        balances.reasons.includes('buy_quote_balance_insufficient') ||
        balances.reasons.includes('sell_base_balance_insufficient')
      ) {
        transition('BALANCE_MISMATCH');
        return safeStop('preflight_balance_mismatch');
      }
      transition('PREFLIGHT_FAILED');
      return outcome('PREFLIGHT_FAILED');
    }
    const balanceBaselines = { buy: balances.buy, sell: balances.sell };
    const preflightAt = this.#clock();
    timing.preflightAt = preflightAt;
    const signalAgeMs = Math.max(0, preflightAt - request.opportunity.sampledAt);
    const preflightMs = Math.max(0, preflightAt - executeStartedAt);
    if (
      this.#settings.maxPreflightMs !== undefined &&
      preflightMs > this.#settings.maxPreflightMs
    ) {
      reasons.push('preflight_too_slow');
      transition('PREFLIGHT_FAILED');
      return outcome('PREFLIGHT_FAILED');
    }
    if (
      this.#settings.maxSignalAgeMs !== undefined &&
      signalAgeMs > this.#settings.maxSignalAgeMs
    ) {
      reasons.push('signal_expired_at_preflight');
      transition('PREFLIGHT_FAILED');
      return outcome('PREFLIGHT_FAILED');
    }
    const decision = this.#gate.preflight({
      requestedNotional: refreshed.requestedNotional,
      expectedNetProfit: refreshed.conservativeNetProfit,
      expectedNetProfitBps: refreshed.netProfitBps,
      openBatches: this.#repository.countOpenExecutions(),
      unresolvedUnknownOrders: this.#repository.countUnresolvedOrders(),
      dailyRealizedLoss: risk.dailyRealizedLoss,
      dailyRebalanceCost: risk.dailyRebalanceCost,
      unhedgedInventoryRisk: risk.unhedgedInventoryRisk,
      buyBookAgeMs: Math.max(0, preflightAt - buyBookResult.book.fetchedAt),
      sellBookAgeMs: Math.max(0, preflightAt - sellBookResult.book.fetchedAt),
      buyVenueHealth: request.buy.healthState,
      sellVenueHealth: request.sell.healthState,
      manualConfirmation: request.confirmedBatchId === request.batchId,
      iocOrFokSupported: Boolean(
        (request.buy.market.supportsIoc || request.buy.market.supportsFok) &&
        (request.sell.market.supportsIoc || request.sell.market.supportsFok),
      ),
      feesConfigured:
        feeConfigured(request.buy.market.feeTakerBps) &&
        feeConfigured(request.sell.market.feeTakerBps),
      precisionConfigured: Boolean(
        request.buy.market.amountStep &&
        request.sell.market.amountStep &&
        request.buy.market.priceStep &&
        request.sell.market.priceStep,
      ),
      balanceMismatch: false,
      ...(preparation ? { preparation } : {}),
      ...(recoveryBudget && recoveryCycle
        ? {
            cycleRecovery: {
              projectedCycleNetBps: recoveryCycle.entryNetBps.plus(refreshed.netProfitBps),
              minCycleNetBps: recoveryBudget.minCycleNetBps,
              minRecoveryNetBps: recoveryBudget.minRecoveryNetBps,
              maxRecoveryLossBps: recoveryBudget.maxRecoveryLossBps,
              maxRecoveryLossUsd: recoveryBudget.maxRecoveryLossUsd,
            },
          }
        : {}),
    });
    if (!decision.allowed) {
      reasons.push(...decision.reasons);
      transition('PREFLIGHT_FAILED');
      return outcome('PREFLIGHT_FAILED');
    }

    const preflight = {
      strategy: executionStrategy(request),
      intent,
      ...(preparation
        ? {
            preparation: {
              maxCostBps: preparation.maxCostBps.toFixed(),
              maxCostUsd: preparation.maxCostUsd.toFixed(),
            },
          }
        : {}),
      ...(recoveryBudget && recoveryCycle
        ? {
            cycleRecovery: {
              cycleId: recoveryCycle.id,
              entryNetBps: recoveryCycle.entryNetBps.toFixed(),
              recoveryNetBps: refreshed.netProfitBps.toFixed(),
              projectedCycleNetBps: recoveryCycle.entryNetBps
                .plus(refreshed.netProfitBps)
                .toFixed(),
              minCycleNetBps: recoveryBudget.minCycleNetBps.toFixed(),
              minRecoveryNetBps: recoveryBudget.minRecoveryNetBps.toFixed(),
              maxRecoveryLossBps: recoveryBudget.maxRecoveryLossBps.toFixed(),
              maxRecoveryLossUsd: recoveryBudget.maxRecoveryLossUsd.toFixed(),
            },
          }
        : {}),
      evaluatedAt,
      preflightAt,
      timing: {
        executeStartedAt,
        bookFetchStartedAt: timing.bookFetchStartedAt,
        bookFetchCompletedAt: timing.bookFetchCompletedAt,
        bookFetchMs: Math.max(
          0,
          (timing.bookFetchCompletedAt ?? 0) - (timing.bookFetchStartedAt ?? 0),
        ),
        balanceFetchStartedAt: timing.balanceFetchStartedAt,
        balanceFetchCompletedAt: timing.balanceFetchCompletedAt,
        balanceFetchMs: Math.max(
          0,
          (timing.balanceFetchCompletedAt ?? 0) - (timing.balanceFetchStartedAt ?? 0),
        ),
        openOrderCheckCompletedAt: timing.openOrderCheckCompletedAt,
        openOrderCheckMs: Math.max(
          0,
          (timing.openOrderCheckCompletedAt ?? 0) - (timing.bookFetchStartedAt ?? 0),
        ),
        ...(timing.balanceSource ? { balanceSource: timing.balanceSource } : {}),
        ...(timing.openOrderSource ? { openOrderSource: timing.openOrderSource } : {}),
        ...(timing.bookSources ? { bookSources: timing.bookSources } : {}),
        preflightMs: Math.max(0, preflightAt - executeStartedAt),
      },
      signalAgeMs: Math.max(0, preflightAt - request.opportunity.sampledAt),
      executeLatencyMs: Math.max(0, preflightAt - executeStartedAt),
      requestedNotional: refreshed.requestedNotional.toFixed(),
      refreshed: {
        grossSpread: refreshed.grossSpread.toFixed(),
        totalCost: refreshed.totalCost.toFixed(),
        depthNetProfit: refreshed.depthNetProfit.toFixed(),
        conservativeNetProfit: refreshed.conservativeNetProfit.toFixed(),
        netProfitBps: refreshed.netProfitBps.toFixed(),
        expectedBuyPrice: refreshed.expectedBuyPrice?.toFixed() ?? null,
        expectedSellPrice: refreshed.expectedSellPrice?.toFixed() ?? null,
        buyDepth: refreshed.buyDepth
          ? {
              executableBaseAmount: refreshed.buyDepth.executableBaseAmount.toFixed(),
              executableQuoteAmount: refreshed.buyDepth.executableQuoteAmount.toFixed(),
              averagePrice: refreshed.buyDepth.averagePrice.toFixed(),
              worstPrice: refreshed.buyDepth.worstPrice.toFixed(),
              levelsConsumed: refreshed.buyDepth.levelsConsumed,
              insufficientDepth: refreshed.buyDepth.insufficientDepth,
            }
          : null,
      },
      orderbooks: {
        buy: {
          venueId: buyBookResult.book.venueId,
          symbol: buyBookResult.book.exchangeSymbol,
          fetchedAt: buyBookResult.book.fetchedAt,
          bids: buyBookResult.book.bids.map((level) => ({
            price: level.price.toFixed(),
            amount: level.amount.toFixed(),
          })),
          asks: buyBookResult.book.asks.map((level) => ({
            price: level.price.toFixed(),
            amount: level.amount.toFixed(),
          })),
        },
        sell: {
          venueId: sellBookResult.book.venueId,
          symbol: sellBookResult.book.exchangeSymbol,
          fetchedAt: sellBookResult.book.fetchedAt,
          bids: sellBookResult.book.bids.map((level) => ({
            price: level.price.toFixed(),
            amount: level.amount.toFixed(),
          })),
          asks: sellBookResult.book.asks.map((level) => ({
            price: level.price.toFixed(),
            amount: level.amount.toFixed(),
          })),
        },
      },
      balanceRequirements: {
        quoteCurrency: request.buy.market.quote,
        requiredQuote: requiredQuote.toFixed(),
        baseCurrency: marketExchangeBase(request.sell.market),
        requiredBase: (parallelFok ? plannedSellCanonical : plannedBase).toFixed(),
        requiredExchangeBase: plannedLeg2Amount.toFixed(),
        canonicalBase: request.buy.market.base,
        buyBaseMultiplier: buyMultiplier.toFixed(),
        sellBaseMultiplier: sellMultiplier.toFixed(),
      },
      riskSnapshot: {
        dailyRealizedLoss: risk.dailyRealizedLoss.toFixed(),
        dailyRebalanceCost: risk.dailyRebalanceCost.toFixed(),
        unhedgedInventoryRisk: risk.unhedgedInventoryRisk.toFixed(),
      },
      gateDecision: decision,
    };

    if (cycleEntry) {
      entryCycleId = this.#repository.createInventoryCycle({
        base: buyEvalMarket.base,
        quote: buyEvalMarket.quote,
        buyVenue: request.buy.adapter.venueId,
        sellVenue: request.sell.adapter.venueId,
        entryBatchId: request.batchId,
        entryNetBps: refreshed.netProfitBps,
        entryNotional: refreshed.requestedNotional,
        holdMs: cycleEntry.maxHoldMs,
        createdAt: preflightAt,
      });
    }

    let executionId: number;
    try {
      executionId = this.#repository.createExecution({
        strategy: executionStrategy(request),
        batchId: request.batchId,
        status: 'PREFLIGHT_CHECK',
        plannedNotional: refreshed.requestedNotional,
        expectedProfit: refreshed.conservativeNetProfit,
        openedAt: preflightAt,
        ...(request.opportunityId !== undefined ? { opportunityId: request.opportunityId } : {}),
        preflight,
        metadata: {
          opportunityKey: refreshed.opportunityKey,
          instrumentKey: refreshed.instrumentKey,
          direction: refreshed.direction,
          intent,
          ...(entryCycleId !== undefined ? { cycleId: entryCycleId } : {}),
          ...(recoveryBudget ? { cycleId: recoveryBudget.cycleId } : {}),
        },
      });
    } catch (error) {
      if (entryCycleId !== undefined) {
        this.#repository.failInventoryCycle(
          entryCycleId,
          'VOID',
          'execution_create_failed',
          this.#clock(),
        );
      }
      throw error;
    }
    this.#executionIds.set(request.batchId, executionId);
    this.#repository.updateExecutionPreflight(executionId, preflight);
    this.#repository.addExecutionLeg({
      executionId,
      legNumber: 1,
      venueId: request.buy.adapter.venueId,
      side: 'buy',
      requestedAmount: plannedLeg1Amount,
      requestedPrice: leg1Price,
      status: 'planned',
      clientOrderId: `${request.batchId}-L1`,
    });
    this.#repository.addExecutionLeg({
      executionId,
      legNumber: 2,
      venueId: request.sell.adapter.venueId,
      side: 'sell',
      requestedAmount: plannedLeg2Amount,
      requestedPrice: plannedSellPrice,
      status: 'planned',
      clientOrderId: `${request.batchId}-L2`,
    });
    this.#repository.updateExecutionStatus(executionId, 'PREFLIGHT_CHECK');

    if (recoveryBudget && recoveryCycle) {
      const claimed = this.#repository.claimInventoryCycle({
        cycleId: recoveryCycle.id,
        recoveryBatchId: request.batchId,
        now: preflightAt,
      });
      if (!claimed) {
        reasons.push('cycle_recovery_claim_failed');
        transition('PREFLIGHT_FAILED');
        return outcome('PREFLIGHT_FAILED');
      }
      recoveryCycleId = recoveryCycle.id;
    }

    // Final age check immediately before the order leaves.
    //
    // Preflight read both books, then spent up to ~2 s on private REST. The
    // book that justified the trade is that much older by the time we submit.
    // Re-checking here is the last cheap place to refuse: once leg 1 fills we
    // own the position whether or not the sell side still exists.
    const submitBookAgeMs = Math.max(0, this.#clock() - sellBookResult.book.fetchedAt);
    if (submitBookAgeMs > SUBMIT_BOOK_MAX_AGE_MS) {
      reasons.push('sell_book_too_old_at_submit');
      this.#repository.recordRiskEvent(
        'warning',
        'sell_book_too_old_at_submit',
        'sell-side book aged past the submit ceiling between preflight and submission',
        {
          batchId: request.batchId,
          sellBookAgeMs: submitBookAgeMs,
          ceilingMs: SUBMIT_BOOK_MAX_AGE_MS,
        },
      );
      transition('PREFLIGHT_FAILED');
      return outcome('PREFLIGHT_FAILED');
    }

    if (parallelFok) {
      ordersSubmitted += 2;
      return this.executeParallelFok({
        request,
        executionId,
        preflightAt,
        buyPrice: leg1Price,
        sellPrice: plannedSellPrice,
        buyAmount: plannedLeg1Amount,
        sellAmount: plannedLeg2Amount,
        buyMultiplier,
        sellMultiplier,
        buyBalanceBaseline: balanceBaselines.buy,
        sellBalanceBaseline: balanceBaselines.sell,
        transition,
        safeStop,
        outcome,
        finalizeCycle: (entryBaseAmount) =>
          finalizeSuccessfulCycle(executionId, refreshed.netProfitBps, entryBaseAmount),
        abortCycle: () => finalizeFailedCycleAttempt('LEG1_REJECTED'),
        cycleMetadata: cycleExecutionMetadata,
        states: () => states,
      });
    }
    if (makerTaker) {
      return this.executeMakerTaker({
        request,
        executionId,
        preflightAt,
        buyPrice: leg1Price,
        sellPrice: plannedSellPrice,
        buyAmount: plannedLeg1Amount,
        sellAmount: plannedLeg2Amount,
        buyMultiplier,
        sellMultiplier,
        buyBalanceBaseline: balanceBaselines.buy,
        sellBalanceBaseline: balanceBaselines.sell,
        markOrderSubmitted: () => {
          ordersSubmitted += 1;
        },
        transition,
        safeStop,
        outcome,
        finalizeCycle: (entryBaseAmount) =>
          finalizeSuccessfulCycle(executionId, refreshed.netProfitBps, entryBaseAmount),
        abortCycle: () => finalizeFailedCycleAttempt('LEG1_REJECTED'),
        cycleMetadata: cycleExecutionMetadata,
        states: () => states,
      });
    }

    transition('LEG1_SUBMITTING');
    const leg1TimeInForce = makerTaker
      ? ('GTC' as const)
      : request.buy.market.supportsIoc
        ? ('IOC' as const)
        : ('FOK' as const);
    const leg1Request = {
      symbol: request.buy.market.exchangeSymbol,
      side: 'buy' as const,
      type: 'limit' as const,
      amount: plannedLeg1Amount,
      price: leg1Price,
      timeInForce: leg1TimeInForce,
      clientOrderId: `${request.batchId}-L1`,
      ...(makerTaker ? { postOnly: true } : {}),
    };
    this.prepareOrder(request, 1, leg1Request);
    let leg1: OrderState;
    let leg1NoFill = false;
    ordersSubmitted += 1;
    try {
      leg1 = await request.buy.adapter.createOrder!(leg1Request, request.buy.credentials);
      this.persistOrder(request, 1, leg1);
    } catch (error) {
      if (isDefinitiveNoFillCreateError(error)) {
        leg1 = syntheticNoFillOrder(leg1Request, 'definitive_ioc_or_fok_no_fill');
        leg1NoFill = true;
        this.persistOrder(request, 1, leg1);
        this.#repository.recordRiskEvent(
          'info',
          'definitive_no_fill_submission',
          'venue explicitly rejected an IOC/FOK order without filling',
          {
            batchId: request.batchId,
            leg: 1,
            venueId: request.buy.adapter.venueId,
            error: String(error),
          },
        );
      } else {
        this.markSubmissionUnknown(request, 1, leg1Request, error);
        this.#repository.updateExecutionStatus(executionId, 'LEG1_UNKNOWN', {
          safeModeReason: 'ambiguous_leg1_submission',
        });
        transition('LEG1_UNKNOWN');
        const recovered = await this.reconcile(request, request.buy, 1);
        if (recovered.ok && recovered.order.filled.gt(0)) {
          this.recordUnhedgedInventory(
            request,
            executionId,
            canonicalAmountFromExchange(recovered.order.filled, buyMultiplier),
            this.conservativePrice(
              recovered.order.averagePrice
                ? canonicalPriceFromExchange(recovered.order.averagePrice, buyMultiplier)
                : refreshed.expectedBuyPrice,
              refreshed.expectedSellPrice,
            ),
            'ambiguous_leg1_fill_reconciled',
          );
        }
        return safeStop('ambiguous_leg1_submission');
      }
    }

    const reconciledLeg1 = leg1NoFill
      ? { ok: true as const, order: leg1 }
      : await this.reconcile(request, request.buy, 1, leg1, balanceBaselines.buy, leg1TimeInForce);
    transition('LEG1_RECONCILING');
    if (!reconciledLeg1.ok) return safeStop(reconciledLeg1.reason);
    let first = reconciledLeg1.order;
    if (first.status === 'rejected') {
      transition('LEG1_REJECTED');
      this.#repository.updateExecutionStatus(executionId, 'LEG1_REJECTED', {
        closedAt: this.#clock(),
      });
      return outcome('LEG1_REJECTED');
    }
    if (first.filled.lt(first.amount) || first.remaining.gt(0)) {
      transition('LEG1_PARTIAL');
      if (first.status === 'open' && first.remaining.gt(0)) {
        const canceled = await this.cancelRemaining(request, request.buy, 1, first);
        if (!canceled.ok) {
          this.recordUnhedgedInventory(
            request,
            executionId,
            canonicalAmountFromExchange(first.filled, buyMultiplier),
            this.conservativePrice(
              first.averagePrice
                ? canonicalPriceFromExchange(first.averagePrice, buyMultiplier)
                : refreshed.expectedBuyPrice,
              refreshed.expectedSellPrice,
            ),
            'leg1_partial_cancel_unconfirmed',
          );
          return safeStop(canceled.reason);
        }
        first = canceled.order;
      }
      this.#repository.updateExecutionLeg(`${request.batchId}-L1`, {
        status: first.filled.gt(0) ? 'partial' : 'canceled',
        filledAmount: first.filled,
        averageFillPrice: first.averagePrice,
        feePaid: first.fee,
        orderId: first.venueOrderId,
      });
      if (first.filled.lte(0)) {
        finalizeFailedCycleAttempt('LEG1_REJECTED');
        transition('CLOSED');
        const closedAt = this.#clock();
        this.#repository.updateExecutionStatus(executionId, 'CLOSED', {
          realizedProfit: ZERO,
          closedAt,
          grossSpread: ZERO,
          fees: first.fee ?? ZERO,
          latencyMs: Math.max(0, closedAt - preflightAt),
          inventoryDelta: {
            baseAsset: request.buy.market.base,
            baseDelta: '0',
            quoteAsset: request.buy.market.quote,
            quoteDelta: '0',
          },
          metadata: {
            states: [...states],
            outcome: 'CLOSED',
            leg1Filled: '0',
            ...cycleExecutionMetadata(),
          },
        });
        return outcome('CLOSED', ZERO);
      }
    }
    transition('HEDGE_DECISION');
    const boughtCanonical = canonicalAmountFromExchange(first.filled, buyMultiplier);
    const buyCanonicalAverage = first.averagePrice
      ? canonicalPriceFromExchange(first.averagePrice, buyMultiplier)
      : refreshed.expectedBuyPrice;
    const secondBookResult = await this.fetchFreshBook(request.sell, {
      purpose: 'post_fill',
      maxAgeMs: POST_FILL_BOOK_MAX_AGE_MS,
    });
    if (!secondBookResult.ok) {
      this.recordUnhedgedInventory(
        request,
        executionId,
        boughtCanonical,
        this.conservativePrice(buyCanonicalAverage, refreshed.expectedSellPrice),
        'leg2_orderbook_unavailable',
      );
      return safeStop(secondBookResult.reasons.join(','));
    }
    const sellHedgeBook = normalizeBookForMarket(secondBookResult.book, request.sell.market);
    const sellDepth = calculateSellDepthByBase(sellHedgeBook, boughtCanonical);
    const sellExecutionPrice = sellDepth.worstPrice.gt(0)
      ? exchangePriceFromCanonical(sellDepth.worstPrice, sellMultiplier)
      : ZERO;
    if (
      !request.sell.market.priceStep ||
      !sellEvalMarket.priceStep ||
      !isAligned(sellDepth.worstPrice, sellEvalMarket.priceStep) ||
      !isAligned(sellExecutionPrice, request.sell.market.priceStep)
    ) {
      this.recordUnhedgedInventory(
        request,
        executionId,
        boughtCanonical,
        this.conservativePrice(buyCanonicalAverage, refreshed.expectedSellPrice),
        'leg2_price_precision_invalid',
      );
      return safeStop('leg2_price_precision_invalid');
    }
    if (sellDepth.insufficientDepth) {
      this.recordUnhedgedInventory(
        request,
        executionId,
        boughtCanonical,
        this.conservativePrice(buyCanonicalAverage, refreshed.expectedSellPrice),
        'insufficient_leg2_depth',
      );
      return safeStop('insufficient_leg2_depth');
    }
    const leg2Canonical = alignAmountDown(boughtCanonical, sellEvalMarket.amountStep!);
    const leg2Amount = alignAmountDown(
      exchangeAmountFromCanonical(leg2Canonical, sellMultiplier),
      request.sell.market.amountStep!,
    );
    const leg2CanonicalActual = canonicalAmountFromExchange(leg2Amount, sellMultiplier);
    const executionSellDepth = leg2Amount.gt(0)
      ? calculateSellDepthByBase(sellHedgeBook, leg2CanonicalActual)
      : undefined;
    if (
      !leg2Amount.gt(0) ||
      !executionSellDepth ||
      executionSellDepth.insufficientDepth ||
      (request.sell.market.minAmount && leg2Amount.lt(request.sell.market.minAmount)) ||
      (request.sell.market.minNotional &&
        executionSellDepth.executableQuoteAmount.lt(request.sell.market.minNotional))
    ) {
      this.recordUnhedgedInventory(
        request,
        executionId,
        boughtCanonical,
        this.conservativePrice(buyCanonicalAverage, sellDepth.averagePrice),
        'leg2_below_minimum',
      );
      return safeStop('leg2_below_minimum');
    }
    const buyFee = first.fee ?? ZERO;
    const buyFeeQuote = feeInQuote({
      fee: buyFee,
      ...(first.feeCurrency ? { feeCurrency: first.feeCurrency } : {}),
      base: request.buy.market.base,
      quote: request.buy.market.quote,
      price: first.averagePrice ?? leg1Price,
    });
    const buyCost = (first.averagePrice ?? leg1Price).mul(first.filled).plus(buyFeeQuote);
    const sellFee = executionSellDepth.executableQuoteAmount.mul(
      (request.sell.market.feeTakerBps ?? ZERO).div(10_000),
    );
    const projectedProfit = executionSellDepth.executableQuoteAmount.minus(sellFee).minus(buyCost);
    const postFillProfitBps = request.opportunity.requestedNotional.gt(0)
      ? projectedProfit.div(request.opportunity.requestedNotional).mul(10_000)
      : new Decimal(Number.NEGATIVE_INFINITY);
    const preparationCostTooHigh =
      preparation !== undefined &&
      (projectedProfit.lt(preparation.maxCostUsd.neg()) ||
        postFillProfitBps.lt(preparation.maxCostBps.neg()));
    // Leg 1 is already filled, so the base asset is sitting on the venue. Not
    // selling it is not "avoiding a loss": it is choosing to keep an open
    // position that the strategy never sized or hedged.
    //
    // Measured consequence of the old behaviour (2026-11-18, Gate->Bitget
    // WARD): 27 buys filled, only 1 sell filled. 14 stops were
    // `leg2_partial_fill` and 12 were `post_fill_profit_not_positive`, and the
    // day's S1 result was -2.54 USDT. Every one of those stops left inventory
    // behind at a price the strategy had already judged unattractive.
    //
    // The post-fill edge can genuinely be negative: Bitget's ask moved on 49%
    // of 1-second horizons in our recorded books. But the correct response to
    // "the spread is gone" is to exit what we already own, not to keep it.
    // The only case that still stops is one where exiting would lock in a loss
    // larger than the configured loss ceiling - a real risk limit, not an
    // edge test.
    const exitLossUsd = projectedProfit.lt(0) ? projectedProfit.neg() : ZERO;
    const exitLossCeiling = preparation?.maxCostUsd ?? this.#maxPostFillExitLossUsd;
    if (exitLossUsd.gt(exitLossCeiling)) {
      this.recordUnhedgedInventory(
        request,
        executionId,
        boughtCanonical,
        this.conservativePrice(buyCanonicalAverage, executionSellDepth.averagePrice),
        'post_fill_exit_loss_above_ceiling',
      );
      return safeStop('post_fill_exit_loss_above_ceiling');
    }
    if (preparationCostTooHigh && preparation) {
      this.#repository.recordRiskEvent(
        'warning',
        'post_fill_preparation_cost_high',
        'preparation cost above ceiling but exiting the filled position',
        { batchId: request.batchId, projectedProfit: projectedProfit.toFixed() },
      );
    }
    const precisionResidual = boughtCanonical.minus(leg2CanonicalActual);
    if (precisionResidual.gt(0)) {
      this.recordUnhedgedInventory(
        request,
        executionId,
        precisionResidual,
        this.conservativePrice(buyCanonicalAverage, executionSellDepth.averagePrice),
        'leg2_precision_residual',
      );
    }
    this.#repository.updateExecutionLeg(`${request.batchId}-L1`, {
      status: 'filled',
      filledAmount: first.filled,
      averageFillPrice: first.averagePrice,
      feePaid: first.fee,
      orderId: first.venueOrderId,
    });

    transition('LEG2_SUBMITTING');
    const leg2TimeInForce = request.sell.market.supportsIoc ? ('IOC' as const) : ('FOK' as const);
    const leg2Request = {
      symbol: request.sell.market.exchangeSymbol,
      side: 'sell' as const,
      type: 'limit' as const,
      amount: leg2Amount,
      price: sellExecutionPrice,
      timeInForce: leg2TimeInForce,
      clientOrderId: `${request.batchId}-L2`,
    };
    this.prepareOrder(request, 2, leg2Request);
    let leg2: OrderState;
    let leg2NoFill = false;
    ordersSubmitted += 1;
    try {
      leg2 = await request.sell.adapter.createOrder!(leg2Request, request.sell.credentials);
      this.persistOrder(request, 2, leg2);
    } catch (error) {
      if (isDefinitiveNoFillCreateError(error)) {
        leg2 = syntheticNoFillOrder(leg2Request, 'definitive_ioc_or_fok_no_fill');
        leg2NoFill = true;
        this.persistOrder(request, 2, leg2);
        this.#repository.recordRiskEvent(
          'warning',
          'definitive_no_fill_submission',
          'venue explicitly rejected the hedge IOC/FOK order without filling',
          {
            batchId: request.batchId,
            leg: 2,
            venueId: request.sell.adapter.venueId,
            error: String(error),
          },
        );
      } else {
        this.markSubmissionUnknown(request, 2, leg2Request, error);
        this.#repository.updateExecutionStatus(executionId, 'LEG2_UNKNOWN');
        transition('LEG2_UNKNOWN');
        const recovered = await this.reconcile(
          request,
          request.sell,
          2,
          undefined,
          balanceBaselines.sell,
          leg2TimeInForce,
        );
        const reconciledFill = recovered.ok ? recovered.order.filled : ZERO;
        const reconciledCanonical = canonicalAmountFromExchange(reconciledFill, sellMultiplier);
        this.recordUnhedgedInventory(
          request,
          executionId,
          Decimal.max(0, boughtCanonical.minus(reconciledCanonical)),
          this.conservativePrice(buyCanonicalAverage, executionSellDepth.averagePrice),
          'ambiguous_leg2_submission',
        );
        return safeStop('ambiguous_leg2_submission');
      }
    }

    const reconciledLeg2 = leg2NoFill
      ? { ok: true as const, order: leg2 }
      : await this.reconcile(
          request,
          request.sell,
          2,
          leg2,
          balanceBaselines.sell,
          leg2TimeInForce,
        );
    transition('LEG2_RECONCILING');
    if (!reconciledLeg2.ok) {
      this.recordUnhedgedInventory(
        request,
        executionId,
        boughtCanonical,
        this.conservativePrice(buyCanonicalAverage, executionSellDepth.averagePrice),
        'leg2_reconcile_failed',
      );
      return safeStop(reconciledLeg2.reason);
    }
    let second = reconciledLeg2.order;
    if (second.status === 'rejected') {
      transition('LEG2_REJECTED');
      this.recordUnhedgedInventory(
        request,
        executionId,
        boughtCanonical,
        this.conservativePrice(buyCanonicalAverage, executionSellDepth.averagePrice),
        'leg2_rejected',
      );
      return safeStop('leg2_rejected');
    }
    if (second.filled.lt(second.amount) || second.remaining.gt(0)) {
      transition('LEG2_PARTIAL');
      if (second.status === 'open' && second.remaining.gt(0)) {
        const canceled = await this.cancelRemaining(request, request.sell, 2, second);
        if (!canceled.ok) {
          this.recordUnhedgedInventory(
            request,
            executionId,
            Decimal.max(
              0,
              boughtCanonical.minus(canonicalAmountFromExchange(second.filled, sellMultiplier)),
            ),
            this.conservativePrice(buyCanonicalAverage, executionSellDepth.averagePrice),
            'leg2_partial_cancel_unconfirmed',
          );
          return safeStop(canceled.reason);
        }
        second = canceled.order;
      }
      this.#repository.updateExecutionLeg(`${request.batchId}-L2`, {
        status: 'partial',
        filledAmount: second.filled,
        averageFillPrice: second.averagePrice,
        feePaid: second.fee,
        orderId: second.venueOrderId,
      });
      this.recordUnhedgedInventory(
        request,
        executionId,
        Decimal.max(
          0,
          boughtCanonical.minus(canonicalAmountFromExchange(second.filled, sellMultiplier)),
        ),
        this.conservativePrice(buyCanonicalAverage, executionSellDepth.averagePrice),
        'leg2_partial_fill',
      );
      return safeStop('leg2_partial_fill');
    }
    const soldCanonical = canonicalAmountFromExchange(second.filled, sellMultiplier);
    const cycleEntryBaseAmount = Decimal.max(
      0,
      Decimal.min(
        soldCanonical,
        boughtCanonical.minus(
          baseFeeAmount({
            fee: buyFee,
            ...(first.feeCurrency ? { feeCurrency: first.feeCurrency } : {}),
            base: request.buy.market.base,
          }),
        ),
      ),
    );
    if (!finalizeSuccessfulCycle(executionId, refreshed.netProfitBps, cycleEntryBaseAmount)) {
      return safeStop('inventory_cycle_state_persist_failed');
    }
    transition('CLOSED');
    const sellCanonicalAverage = second.averagePrice
      ? canonicalPriceFromExchange(second.averagePrice, sellMultiplier)
      : canonicalPriceFromExchange(sellExecutionPrice, sellMultiplier);
    const accounting = await this.reconcileClosedTrade({
      request,
      buyBaseline: balanceBaselines.buy,
      sellBaseline: balanceBaselines.sell,
      buyBaseFilled: boughtCanonical,
      sellBaseFilled: soldCanonical,
      buyPrice: buyCanonicalAverage,
      sellPrice: sellCanonicalAverage,
    });
    const sellFeeActual = second.fee ?? ZERO;
    const sellFeeQuote = feeInQuote({
      fee: sellFeeActual,
      ...(second.feeCurrency ? { feeCurrency: second.feeCurrency } : {}),
      base: request.sell.market.base,
      quote: request.sell.market.quote,
      price: second.averagePrice ?? sellExecutionPrice,
    });
    const sellProceeds = (second.averagePrice ?? sellExecutionPrice).mul(second.filled);
    const fallbackRealized = sellProceeds.minus(sellFeeQuote).minus(buyCost);
    const fallbackGrossSpread = sellProceeds.minus(
      (first.averagePrice ?? leg1Price).mul(first.filled),
    );
    const realized = accounting?.economicProfit ?? fallbackRealized;
    const grossSpread = accounting?.grossSpread ?? fallbackGrossSpread;
    const fees = accounting?.netFeesQuote ?? buyFeeQuote.plus(sellFeeQuote);
    const riskProfit = accounting?.cashProfit ?? realized;
    this.#repository.updateExecutionLeg(`${request.batchId}-L2`, {
      status: 'filled',
      filledAmount: second.filled,
      averageFillPrice: second.averagePrice,
      feePaid: second.fee,
      orderId: second.venueOrderId,
    });
    const closedAt = this.#clock();
    this.#repository.updateExecutionStatus(executionId, 'CLOSED', {
      realizedProfit: realized,
      closedAt,
      grossSpread,
      fees,
      latencyMs: Math.max(0, closedAt - preflightAt),
      inventoryDelta: {
        baseAsset: request.buy.market.base,
        baseDelta: (
          accounting?.baseDelta ??
          boughtCanonical
            .minus(
              baseFeeAmount({
                fee: buyFee,
                ...(first.feeCurrency ? { feeCurrency: first.feeCurrency } : {}),
                base: request.buy.market.base,
              }),
            )
            .minus(soldCanonical)
        ).toFixed(),
        quoteAsset: request.buy.market.quote,
        quoteDelta: (accounting?.quoteDelta ?? realized).toFixed(),
      },
      metadata: {
        states: [...states],
        outcome: 'CLOSED',
        ...cycleExecutionMetadata(),
        leg1Filled: first.filled.toFixed(),
        leg2Filled: second.filled.toFixed(),
        leg1CanonicalFilled: boughtCanonical.toFixed(),
        leg2CanonicalFilled: soldCanonical.toFixed(),
        buyExchangeBase: marketExchangeBase(request.buy.market),
        sellExchangeBase: marketExchangeBase(request.sell.market),
        buyBaseMultiplier: buyMultiplier.toFixed(),
        sellBaseMultiplier: sellMultiplier.toFixed(),
        leg1AveragePrice: first.averagePrice?.toFixed() ?? null,
        leg2AveragePrice: second.averagePrice?.toFixed() ?? null,
        ...(accounting
          ? {
              profitAccounting: 'balance_delta_with_accrued_rebate',
              cashProfitQuote: accounting.cashProfit.toFixed(),
              rebateReceivableQuote: accounting.rebateReceivableQuote.toFixed(),
              grossFeesQuote: accounting.grossFeesQuote.toFixed(),
              netFeesQuote: accounting.netFeesQuote.toFixed(),
              economicProfitQuote: accounting.economicProfit.toFixed(),
              buyGrossFeeQuote: accounting.buyGrossFeeQuote.toFixed(),
              sellGrossFeeQuote: accounting.sellGrossFeeQuote.toFixed(),
              baseDelta: accounting.baseDelta.toFixed(),
              quoteDelta: accounting.quoteDelta.toFixed(),
              markPrice: accounting.markPrice.toFixed(),
            }
          : {
              profitAccounting: 'order_fee_fallback',
              buyFeeQuote: buyFeeQuote.toFixed(),
              sellFeeQuote: sellFeeQuote.toFixed(),
              buyFeeCurrency: first.feeCurrency ?? null,
              sellFeeCurrency: second.feeCurrency ?? null,
            }),
      },
    });
    if (riskProfit.lt(0)) this.#repository.addRealizedLoss(riskProfit.abs(), closedAt);
    return outcome('CLOSED', realized);
  }

  private async executeParallelFok(plan: ParallelFokPlan): Promise<LiveExecutionResult> {
    const { request } = plan;
    plan.transition('PARALLEL_SUBMITTING');
    const buyOrder: PreparedLimitOrder = {
      symbol: request.buy.market.exchangeSymbol,
      side: 'buy',
      type: 'limit',
      amount: plan.buyAmount,
      price: plan.buyPrice,
      timeInForce: 'FOK',
      clientOrderId: `${request.batchId}-L1`,
    };
    const sellOrder: PreparedLimitOrder = {
      symbol: request.sell.market.exchangeSymbol,
      side: 'sell',
      type: 'limit',
      amount: plan.sellAmount,
      price: plan.sellPrice,
      timeInForce: 'FOK',
      clientOrderId: `${request.batchId}-L2`,
    };
    this.prepareOrder(request, 1, buyOrder);
    this.prepareOrder(request, 2, sellOrder);
    const [buySubmission, sellSubmission] = await Promise.all([
      this.submitParallelFokLeg(request, 1, buyOrder),
      this.submitParallelFokLeg(request, 2, sellOrder),
    ]);
    const responseAt = this.#clock();
    const submissionStartSkewMs = Math.abs(buySubmission.submittedAt - sellSubmission.submittedAt);
    const responseSkewMs = Math.abs(buySubmission.respondedAt - sellSubmission.respondedAt);
    this.#repository.recordAudit(
      'executor',
      'parallel_fok_submission_timing',
      {
        batchId: request.batchId,
        preflightToSubmitMs: Math.max(
          0,
          Math.min(buySubmission.submittedAt, sellSubmission.submittedAt) - plan.preflightAt,
        ),
        submissionStartSkewMs,
        responseSkewMs,
        submissionLatencyMs: {
          buy: Math.max(0, buySubmission.respondedAt - buySubmission.submittedAt),
          sell: Math.max(0, sellSubmission.respondedAt - sellSubmission.submittedAt),
        },
        buy: {
          ok: buySubmission.ok,
          submittedAt: buySubmission.submittedAt,
          respondedAt: buySubmission.respondedAt,
          ...(buySubmission.ok ? {} : { error: buySubmission.error }),
        },
        sell: {
          ok: sellSubmission.ok,
          submittedAt: sellSubmission.submittedAt,
          respondedAt: sellSubmission.respondedAt,
          ...(sellSubmission.ok ? {} : { error: sellSubmission.error }),
        },
      },
      responseAt,
    );

    plan.transition('PARALLEL_RECONCILING');
    const [buyReconciliation, sellReconciliation] = await Promise.all([
      this.reconcile(
        request,
        request.buy,
        1,
        buySubmission.ok ? buySubmission.order : undefined,
        plan.buyBalanceBaseline,
        'FOK',
      ),
      this.reconcile(
        request,
        request.sell,
        2,
        sellSubmission.ok ? sellSubmission.order : undefined,
        plan.sellBalanceBaseline,
        'FOK',
      ),
    ]);
    const reconcileCompletedAt = this.#clock();
    this.#repository.recordAudit(
      'executor',
      'parallel_fok_reconciliation_timing',
      {
        batchId: request.batchId,
        reconcileCompletedAt,
        submissionResponseToReconcileMs: Math.max(0, reconcileCompletedAt - responseAt),
        preflightToReconcileMs: Math.max(0, reconcileCompletedAt - plan.preflightAt),
        buyOk: buyReconciliation.ok,
        sellOk: sellReconciliation.ok,
      },
      reconcileCompletedAt,
    );
    let buyOrderState = buyReconciliation.ok ? buyReconciliation.order : undefined;
    let sellOrderState = sellReconciliation.ok ? sellReconciliation.order : undefined;

    const cancellationTasks: Array<
      Promise<{
        leg: 1 | 2;
        result: { ok: true; order: OrderState } | { ok: false; reason: string };
      }>
    > = [];
    if (buyOrderState?.status === 'open' && buyOrderState.remaining.gt(0)) {
      cancellationTasks.push(
        this.cancelRemaining(request, request.buy, 1, buyOrderState).then((result) => ({
          leg: 1 as const,
          result,
        })),
      );
    }
    if (sellOrderState?.status === 'open' && sellOrderState.remaining.gt(0)) {
      cancellationTasks.push(
        this.cancelRemaining(request, request.sell, 2, sellOrderState).then((result) => ({
          leg: 2 as const,
          result,
        })),
      );
    }
    let cancellationFailure: string | undefined;
    for (const cancellation of await Promise.all(cancellationTasks)) {
      if (!cancellation.result.ok) {
        cancellationFailure = cancellation.result.reason;
      } else if (cancellation.leg === 1) {
        buyOrderState = cancellation.result.order;
      } else {
        sellOrderState = cancellation.result.order;
      }
    }

    const buyFilledCanonical = buyOrderState
      ? canonicalAmountFromExchange(buyOrderState.filled, plan.buyMultiplier)
      : undefined;
    const sellFilledCanonical = sellOrderState
      ? canonicalAmountFromExchange(sellOrderState.filled, plan.sellMultiplier)
      : undefined;
    const unresolvedReasons = [
      ...(!buyReconciliation.ok ? [buyReconciliation.reason] : []),
      ...(!sellReconciliation.ok ? [sellReconciliation.reason] : []),
      ...(cancellationFailure ? [cancellationFailure] : []),
    ];
    if (unresolvedReasons.length > 0 || !buyOrderState || !sellOrderState) {
      const actualDeltas = await this.fetchActualBaseDeltas(
        request,
        plan.buyBalanceBaseline,
        plan.sellBalanceBaseline,
      );
      this.recordParallelResidualRisk(
        request,
        plan.executionId,
        actualDeltas?.buy.gt(0) ? actualDeltas.buy : buyFilledCanonical,
        actualDeltas?.sell.gt(0) ? actualDeltas.sell : sellFilledCanonical,
        buyOrderState?.averagePrice ?? plan.buyPrice,
        sellOrderState?.averagePrice ?? plan.sellPrice,
        'parallel_unresolved_fill',
      );
      return plan.safeStop(unresolvedReasons.join(',') || 'parallel_leg_unresolved');
    }

    const buyFilled = buyOrderState.filled;
    const sellFilled = sellOrderState.filled;
    if (buyFilled.eq(0) && sellFilled.eq(0)) {
      plan.transition('PARALLEL_REJECTED');
      const closedAt = this.#clock();
      this.#repository.updateExecutionStatus(plan.executionId, 'PARALLEL_REJECTED', {
        realizedProfit: ZERO,
        closedAt,
        latencyMs: Math.max(0, closedAt - plan.preflightAt),
        metadata: {
          states: [...plan.states()],
          outcome: 'PARALLEL_REJECTED',
          ...plan.cycleMetadata(),
          mode: 'parallel_fok',
          submissionStartSkewMs,
          responseSkewMs,
        },
      });
      this.#repository.recordRiskEvent(
        'warning',
        'parallel_fok_rejected',
        'both FOK legs finished without a fill',
        {
          batchId: request.batchId,
          buyStatus: buyOrderState.status,
          sellStatus: sellOrderState.status,
        },
      );
      return plan.outcome('PARALLEL_REJECTED');
    }

    const buyComplete =
      buyOrderState.filled.gte(buyOrderState.amount) && buyOrderState.remaining.lte(0);
    const sellComplete =
      sellOrderState.filled.gte(sellOrderState.amount) && sellOrderState.remaining.lte(0);
    const boughtCanonical = canonicalAmountFromExchange(buyFilled, plan.buyMultiplier);
    const soldCanonical = canonicalAmountFromExchange(sellFilled, plan.sellMultiplier);
    if (!buyComplete || !sellComplete) {
      this.recordParallelResidualRisk(
        request,
        plan.executionId,
        boughtCanonical,
        soldCanonical,
        buyOrderState.averagePrice ?? plan.buyPrice,
        sellOrderState.averagePrice ?? plan.sellPrice,
        'parallel_incomplete_fill',
      );
      return plan.safeStop('parallel_leg_not_fully_filled');
    }
    const fillMismatch = boughtCanonical.minus(soldCanonical).abs();
    const buyStepCanonical = (request.buy.market.amountStep ?? ZERO).mul(plan.buyMultiplier);
    const sellStepCanonical = (request.sell.market.amountStep ?? ZERO).mul(plan.sellMultiplier);
    const fillMismatchTolerance = Decimal.max(
      buyStepCanonical,
      sellStepCanonical,
      boughtCanonical.mul('0.001'),
    );
    if (fillMismatch.gt(fillMismatchTolerance)) {
      const actualDeltas = await this.fetchActualBaseDeltas(
        request,
        plan.buyBalanceBaseline,
        plan.sellBalanceBaseline,
      );
      this.recordParallelResidualRisk(
        request,
        plan.executionId,
        actualDeltas?.buy.gt(0) ? actualDeltas.buy : boughtCanonical,
        actualDeltas?.sell.gt(0) ? actualDeltas.sell : soldCanonical,
        buyOrderState.averagePrice ?? plan.buyPrice,
        sellOrderState.averagePrice ?? plan.sellPrice,
        'parallel_fill_mismatch',
      );
      return plan.safeStop('parallel_fill_mismatch');
    }
    if (fillMismatch.gt(0)) {
      this.#repository.recordRiskEvent(
        'warning',
        'parallel_fill_dust',
        'parallel fills differ within one venue step / 10 bps',
        {
          batchId: request.batchId,
          buyFilled: buyFilled.toFixed(),
          sellFilled: sellFilled.toFixed(),
          mismatchCanonical: fillMismatch.toFixed(),
          toleranceCanonical: fillMismatchTolerance.toFixed(),
        },
      );
    }

    const buyAverage = buyOrderState.averagePrice ?? plan.buyPrice;
    const sellAverage = sellOrderState.averagePrice ?? plan.sellPrice;
    const buyFee = buyOrderState.fee ?? ZERO;
    const sellFee = sellOrderState.fee ?? ZERO;
    const buyFeeQuote = feeInQuote({
      fee: buyFee,
      ...(buyOrderState.feeCurrency ? { feeCurrency: buyOrderState.feeCurrency } : {}),
      base: request.buy.market.base,
      quote: request.buy.market.quote,
      price: buyAverage,
    });
    const sellFeeQuote = feeInQuote({
      fee: sellFee,
      ...(sellOrderState.feeCurrency ? { feeCurrency: sellOrderState.feeCurrency } : {}),
      base: request.sell.market.base,
      quote: request.sell.market.quote,
      price: sellAverage,
    });
    const buyCost = buyAverage.mul(buyFilled).plus(buyFeeQuote);
    const sellProceeds = sellAverage.mul(sellFilled);
    const fallbackRealized = sellProceeds.minus(sellFeeQuote).minus(buyCost);
    const fallbackGrossSpread = sellProceeds.minus(buyAverage.mul(buyFilled));
    this.#repository.updateExecutionLeg(`${request.batchId}-L1`, {
      status: 'filled',
      filledAmount: buyFilled,
      averageFillPrice: buyOrderState.averagePrice,
      feePaid: buyOrderState.fee,
      orderId: buyOrderState.venueOrderId,
    });
    this.#repository.updateExecutionLeg(`${request.batchId}-L2`, {
      status: 'filled',
      filledAmount: sellFilled,
      averageFillPrice: sellOrderState.averagePrice,
      feePaid: sellOrderState.fee,
      orderId: sellOrderState.venueOrderId,
    });
    const parallelCycleEntryBaseAmount = Decimal.max(
      0,
      Decimal.min(
        soldCanonical,
        boughtCanonical.minus(
          baseFeeAmount({
            fee: buyFee,
            ...(buyOrderState.feeCurrency ? { feeCurrency: buyOrderState.feeCurrency } : {}),
            base: request.buy.market.base,
          }),
        ),
      ),
    );
    if (!plan.finalizeCycle(parallelCycleEntryBaseAmount)) {
      return plan.safeStop('inventory_cycle_state_persist_failed');
    }
    plan.transition('CLOSED');
    const accounting = await this.reconcileClosedTrade({
      request,
      buyBaseline: plan.buyBalanceBaseline,
      sellBaseline: plan.sellBalanceBaseline,
      buyBaseFilled: boughtCanonical,
      sellBaseFilled: soldCanonical,
      buyPrice: canonicalPriceFromExchange(buyAverage, plan.buyMultiplier),
      sellPrice: canonicalPriceFromExchange(sellAverage, plan.sellMultiplier),
    });
    const realized = accounting?.economicProfit ?? fallbackRealized;
    const grossSpread = accounting?.grossSpread ?? fallbackGrossSpread;
    const fees = accounting?.netFeesQuote ?? buyFeeQuote.plus(sellFeeQuote);
    const riskProfit = accounting?.cashProfit ?? realized;
    const closedAt = this.#clock();
    this.#repository.updateExecutionStatus(plan.executionId, 'CLOSED', {
      realizedProfit: realized,
      closedAt,
      grossSpread,
      fees,
      latencyMs: Math.max(0, closedAt - plan.preflightAt),
      inventoryDelta: {
        baseAsset: request.buy.market.base,
        baseDelta: (
          accounting?.baseDelta ??
          boughtCanonical
            .minus(
              baseFeeAmount({
                fee: buyFee,
                ...(buyOrderState.feeCurrency ? { feeCurrency: buyOrderState.feeCurrency } : {}),
                base: request.buy.market.base,
              }),
            )
            .minus(soldCanonical)
        ).toFixed(),
        quoteAsset: request.buy.market.quote,
        quoteDelta: (accounting?.quoteDelta ?? realized).toFixed(),
      },
      metadata: {
        states: [...plan.states()],
        outcome: 'CLOSED',
        ...plan.cycleMetadata(),
        mode: 'parallel_fok',
        submissionStartSkewMs,
        responseSkewMs,
        leg1Filled: buyFilled.toFixed(),
        leg2Filled: sellFilled.toFixed(),
        leg1CanonicalFilled: boughtCanonical.toFixed(),
        leg2CanonicalFilled: soldCanonical.toFixed(),
        fillMismatchCanonical: fillMismatch.toFixed(),
        fillMismatchToleranceCanonical: fillMismatchTolerance.toFixed(),
        leg1AveragePrice: buyOrderState.averagePrice?.toFixed() ?? null,
        leg2AveragePrice: sellOrderState.averagePrice?.toFixed() ?? null,
        ...(accounting
          ? {
              profitAccounting: 'balance_delta_with_accrued_rebate',
              cashProfitQuote: accounting.cashProfit.toFixed(),
              rebateReceivableQuote: accounting.rebateReceivableQuote.toFixed(),
              grossFeesQuote: accounting.grossFeesQuote.toFixed(),
              netFeesQuote: accounting.netFeesQuote.toFixed(),
              economicProfitQuote: accounting.economicProfit.toFixed(),
              buyGrossFeeQuote: accounting.buyGrossFeeQuote.toFixed(),
              sellGrossFeeQuote: accounting.sellGrossFeeQuote.toFixed(),
              baseDelta: accounting.baseDelta.toFixed(),
              quoteDelta: accounting.quoteDelta.toFixed(),
              markPrice: accounting.markPrice.toFixed(),
            }
          : {
              profitAccounting: 'order_fee_fallback',
              buyFeeQuote: buyFeeQuote.toFixed(),
              sellFeeQuote: sellFeeQuote.toFixed(),
              buyFeeCurrency: buyOrderState.feeCurrency ?? null,
              sellFeeCurrency: sellOrderState.feeCurrency ?? null,
            }),
      },
    });
    if (riskProfit.lt(0)) this.#repository.addRealizedLoss(riskProfit.abs(), closedAt);
    return plan.outcome('CLOSED', realized);
  }

  private async executeMakerTaker(plan: ParallelFokPlan): Promise<LiveExecutionResult> {
    const { request } = plan;
    const makerLeg = 1 as const;
    const makerVenue = request.buy;
    const makerPrice = plan.buyPrice;
    const makerMultiplier = plan.buyMultiplier;
    const makerRequest = {
      symbol: makerVenue.market.exchangeSymbol,
      side: 'buy' as const,
      type: 'limit' as const,
      amount: plan.buyAmount,
      price: makerPrice,
      timeInForce: 'GTC' as const,
      postOnly: true,
      clientOrderId: `${request.batchId}-L1`,
    };
    const fillFrom = (order: OrderState) => ({
      makerFilledCanonical: canonicalAmountFromExchange(order.filled, makerMultiplier),
      makerAverageCanonical: order.averagePrice
        ? canonicalPriceFromExchange(order.averagePrice, makerMultiplier)
        : undefined,
      makerFeeAmount: order.fee ?? ZERO,
      ...(order.feeCurrency ? { makerFeeCurrency: order.feeCurrency } : {}),
      makerFeeQuote: feeInQuote({
        fee: order.fee ?? ZERO,
        feeCurrency: order.feeCurrency,
        base: request.buy.market.base,
        quote: request.buy.market.quote,
        price: makerPrice,
      }),
    });
    this.prepareOrder(request, 1, makerRequest);
    plan.transition('MAKER_SUBMITTING');
    try {
      plan.markOrderSubmitted?.();
      const submitted = await makerVenue.adapter.createOrder!(makerRequest, makerVenue.credentials);
      this.persistOrder(request, makerLeg, submitted);
      plan.transition('MAKER_WORKING');
      if (submitted.status !== 'open') {
        const reconciled = await this.reconcile(
          request,
          makerVenue,
          makerLeg,
          submitted,
          makerLeg === 1 ? plan.buyBalanceBaseline : plan.sellBalanceBaseline,
          'GTC',
        );
        if (!reconciled.ok) return plan.safeStop(reconciled.reason);
        if (reconciled.order.filled.lte(0)) {
          plan.transition('MAKER_RECONCILING');
          plan.abortCycle();
          plan.transition('CLOSED');
          const closedAt = this.#clock();
          this.#repository.updateExecutionStatus(plan.executionId, 'CLOSED', {
            realizedProfit: ZERO,
            closedAt,
            grossSpread: ZERO,
            fees: ZERO,
            latencyMs: Math.max(0, closedAt - plan.preflightAt),
            metadata: {
              states: [...plan.states()],
              outcome: 'CLOSED',
              mode: 'maker_taker',
              result: 'no_fill',
            },
          });
          return plan.outcome('CLOSED', ZERO);
        }
        return this.hedgeMakerFill(plan, fillFrom(reconciled.order));
      }
      const cancelDeadline =
        this.#clock() + Math.min(30_000, Math.max(0, SUBMIT_BOOK_MAX_AGE_MS * 10));
      let working = submitted;
      while (this.#clock() < cancelDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 200));
        const fetched = await makerVenue.adapter.fetchOrder!(
          this.orderQuery(request, makerVenue, makerLeg, working),
          makerVenue.credentials,
        );
        working = fetched;
        this.updatePersistedOrder(request, makerLeg, fetched, 'maker_poll');
        if (fetched.filled.gt(0) || fetched.status !== 'open') {
          return this.hedgeMakerFill(plan, fillFrom(fetched));
        }
      }
      const canceled = await this.cancelRemaining(request, makerVenue, makerLeg, working);
      let final: OrderState;
      if (!canceled.ok) {
        const reconciled = await this.reconcile(
          request,
          makerVenue,
          makerLeg,
          working,
          makerLeg === 1 ? plan.buyBalanceBaseline : plan.sellBalanceBaseline,
          'GTC',
        );
        if (!reconciled.ok) {
          this.recordUnhedgedInventory(
            request,
            plan.executionId,
            canonicalAmountFromExchange(working.filled, makerMultiplier),
            this.conservativePrice(
              working.averagePrice
                ? canonicalPriceFromExchange(working.averagePrice, makerMultiplier)
                : makerPrice,
              plan.sellPrice,
            ),
            'maker_cancel_unconfirmed',
          );
          return plan.safeStop(reconciled.reason);
        }
        final = reconciled.order;
        if (final.status === 'open' || final.status === 'unknown') {
          this.recordUnhedgedInventory(
            request,
            plan.executionId,
            canonicalAmountFromExchange(final.filled, makerMultiplier),
            this.conservativePrice(
              final.averagePrice
                ? canonicalPriceFromExchange(final.averagePrice, makerMultiplier)
                : makerPrice,
              plan.sellPrice,
            ),
            'maker_cancel_unconfirmed',
          );
          return plan.safeStop('maker_cancel_unconfirmed');
        }
      } else {
        final = canceled.order;
      }
      if (final.filled.gt(0)) {
        return this.hedgeMakerFill(plan, fillFrom(final));
      }
      plan.transition('MAKER_RECONCILING');
      plan.abortCycle();
      plan.transition('CLOSED');
      const closedAt = this.#clock();
      this.#repository.updateExecutionStatus(plan.executionId, 'CLOSED', {
        realizedProfit: ZERO,
        closedAt,
        grossSpread: ZERO,
        fees: ZERO,
        latencyMs: Math.max(0, closedAt - plan.preflightAt),
        metadata: {
          states: [...plan.states()],
          outcome: 'CLOSED',
          mode: 'maker_taker',
          result: 'timeout_no_fill',
        },
      });
      return plan.outcome('CLOSED', ZERO);
    } catch (error) {
      this.markSubmissionUnknown(request, makerLeg, makerRequest, error);
      this.#repository.updateExecutionStatus(plan.executionId, 'MAKER_REJECTED', {
        safeModeReason: 'ambiguous_maker_submission',
        closedAt: this.#clock(),
      });
      plan.transition('MAKER_REJECTED');
      return plan.safeStop('ambiguous_maker_submission');
    }
  }

  private async hedgeMakerFill(
    plan: ParallelFokPlan,
    fill: {
      makerFilledCanonical: Decimal;
      makerAverageCanonical: Decimal | undefined;
      makerFeeAmount: Decimal;
      makerFeeCurrency?: string;
      makerFeeQuote: Decimal;
    },
  ): Promise<LiveExecutionResult> {
    const { request } = plan;
    const takerVenue = request.sell;
    const takerPrice = plan.sellPrice;
    const takerRequest = {
      symbol: takerVenue.market.exchangeSymbol,
      side: 'sell' as const,
      type: 'limit' as const,
      amount: exchangeAmountFromCanonical(fill.makerFilledCanonical, plan.sellMultiplier),
      price: takerPrice,
      timeInForce: (takerVenue.market.supportsFok ? 'FOK' : 'IOC') as 'FOK' | 'IOC',
      clientOrderId: `${request.batchId}-L2`,
    };
    this.prepareOrder(request, 2, takerRequest);
    try {
      const submitted = await takerVenue.adapter.createOrder!(takerRequest, takerVenue.credentials);
      this.persistOrder(request, 2, submitted);
      plan.transition('MAKER_RECONCILING');
      plan.transition('LEG2_RECONCILING');
      const reconciled = await this.reconcile(
        request,
        takerVenue,
        2,
        submitted,
        plan.sellBalanceBaseline,
        takerRequest.timeInForce,
      );
      if (!reconciled.ok) {
        this.recordUnhedgedInventory(
          request,
          plan.executionId,
          fill.makerFilledCanonical,
          this.conservativePrice(fill.makerAverageCanonical ?? plan.buyPrice, takerPrice),
          'maker_hedge_reconcile_failed',
        );
        return plan.safeStop(reconciled.reason);
      }
      const takerFilledCanonical = canonicalAmountFromExchange(
        reconciled.order.filled,
        plan.sellMultiplier,
      );
      if (takerFilledCanonical.lt(fill.makerFilledCanonical)) {
        this.recordUnhedgedInventory(
          request,
          plan.executionId,
          fill.makerFilledCanonical.minus(takerFilledCanonical),
          this.conservativePrice(
            fill.makerAverageCanonical ?? plan.buyPrice,
            reconciled.order.averagePrice
              ? canonicalPriceFromExchange(reconciled.order.averagePrice, plan.sellMultiplier)
              : takerPrice,
          ),
          'maker_hedge_partial_fill',
        );
        return plan.safeStop('maker_hedge_partial_fill');
      }
      this.#repository.updateExecutionLeg(`${request.batchId}-L1`, {
        status: 'filled',
        filledAmount: exchangeAmountFromCanonical(fill.makerFilledCanonical, plan.buyMultiplier),
        averageFillPrice: fill.makerAverageCanonical
          ? canonicalPriceFromExchange(fill.makerAverageCanonical, plan.buyMultiplier)
          : undefined,
        feePaid: fill.makerFeeQuote,
      });
      this.#repository.updateExecutionLeg(`${request.batchId}-L2`, {
        status: reconciled.order.filled.gte(reconciled.order.amount) ? 'filled' : 'partial',
        filledAmount: reconciled.order.filled,
        averageFillPrice: reconciled.order.averagePrice,
        feePaid: reconciled.order.fee,
        orderId: reconciled.order.venueOrderId,
      });
      plan.transition('CLOSED');
      const closedAt = this.#clock();
      const takerAverageCanonical = reconciled.order.averagePrice
        ? canonicalPriceFromExchange(reconciled.order.averagePrice, plan.sellMultiplier)
        : plan.sellPrice;
      const fallback = takerAverageCanonical
        .mul(fill.makerFilledCanonical)
        .minus(fill.makerFeeQuote);
      const accounting = await this.reconcileClosedTrade({
        request,
        buyBaseline: plan.buyBalanceBaseline,
        sellBaseline: plan.sellBalanceBaseline,
        buyBaseFilled: fill.makerFilledCanonical,
        sellBaseFilled: takerFilledCanonical,
        buyPrice: fill.makerAverageCanonical ?? plan.buyPrice,
        sellPrice: takerAverageCanonical,
      });
      const realized = accounting?.economicProfit ?? fallback;
      const grossSpread = accounting?.grossSpread ?? fallback;
      const fees = accounting?.netFeesQuote ?? fill.makerFeeQuote;
      const riskProfit = accounting?.cashProfit ?? realized;
      const cycleEntryBaseAmount = Decimal.max(
        0,
        Decimal.min(
          takerFilledCanonical,
          fill.makerFilledCanonical.minus(
            baseFeeAmount({
              fee: fill.makerFeeAmount,
              ...(fill.makerFeeCurrency ? { feeCurrency: fill.makerFeeCurrency } : {}),
              base: request.buy.market.base,
            }),
          ),
        ),
      );
      if (!plan.finalizeCycle(cycleEntryBaseAmount)) {
        return plan.safeStop('inventory_cycle_state_persist_failed');
      }
      this.#repository.updateExecutionStatus(plan.executionId, 'CLOSED', {
        realizedProfit: realized,
        closedAt,
        grossSpread,
        fees,
        latencyMs: Math.max(0, closedAt - plan.preflightAt),
        inventoryDelta: {
          baseAsset: request.buy.market.base,
          baseDelta: (
            accounting?.baseDelta ?? fill.makerFilledCanonical.minus(takerFilledCanonical)
          ).toFixed(),
          quoteAsset: request.buy.market.quote,
          quoteDelta: (accounting?.quoteDelta ?? realized).toFixed(),
        },
        metadata: {
          states: [...plan.states()],
          outcome: 'CLOSED',
          ...plan.cycleMetadata(),
          mode: 'maker_taker',
          makerFilledCanonical: fill.makerFilledCanonical.toFixed(),
          takerFilledCanonical: takerFilledCanonical.toFixed(),
          makerAveragePrice: fill.makerAverageCanonical?.toFixed() ?? null,
          takerAveragePrice: takerAverageCanonical.toFixed(),
          hedgeDelayMs: Math.max(0, closedAt - plan.preflightAt),
        },
      });
      if (riskProfit.lt(0)) this.#repository.addRealizedLoss(riskProfit.abs(), closedAt);
      return plan.outcome('CLOSED', realized);
    } catch (error) {
      this.markSubmissionUnknown(request, 2, takerRequest, error);
      plan.transition('MAKER_RECONCILING');
      plan.transition('LEG2_UNKNOWN');
      this.recordUnhedgedInventory(
        request,
        plan.executionId,
        fill.makerFilledCanonical,
        this.conservativePrice(fill.makerAverageCanonical ?? plan.buyPrice, takerPrice),
        'ambiguous_maker_hedge_submission',
      );
      this.#repository.updateExecutionStatus(plan.executionId, 'LEG2_UNKNOWN');
      return plan.safeStop('ambiguous_maker_hedge_submission');
    }
  }

  private async submitParallelFokLeg(
    request: LiveExecutionRequest,
    leg: 1 | 2,
    order: PreparedLimitOrder,
  ): Promise<
    | { ok: true; order: OrderState; submittedAt: number; respondedAt: number }
    | { ok: false; error: string; submittedAt: number; respondedAt: number }
  > {
    const venue = leg === 1 ? request.buy : request.sell;
    const submittedAt = this.#clock();
    try {
      const state = await venue.adapter.createOrder!(order, venue.credentials);
      this.persistOrder(request, leg, state);
      return { ok: true, order: state, submittedAt, respondedAt: this.#clock() };
    } catch (error) {
      if (isDefinitiveNoFillCreateError(error)) {
        const state = syntheticNoFillOrder(order, 'definitive_ioc_or_fok_no_fill');
        this.persistOrder(request, leg, state);
        this.#repository.recordRiskEvent(
          'info',
          'definitive_no_fill_submission',
          'venue explicitly rejected a parallel FOK order without filling',
          {
            batchId: request.batchId,
            leg,
            venueId: venue.adapter.venueId,
            error: String(error),
          },
        );
        return { ok: true, order: state, submittedAt, respondedAt: this.#clock() };
      }
      this.markSubmissionUnknown(request, leg, order, error);
      return { ok: false, error: String(error), submittedAt, respondedAt: this.#clock() };
    }
  }

  private recordParallelResidualRisk(
    request: LiveExecutionRequest,
    executionId: number,
    buyFilled: Decimal | undefined,
    sellFilled: Decimal | undefined,
    buyPrice: Decimal | undefined,
    sellPrice: Decimal | undefined,
    reason: string,
  ): void {
    const bought = buyFilled ?? ZERO;
    const sold = sellFilled ?? ZERO;
    if (bought.gt(sold)) {
      this.recordUnhedgedInventoryAt(
        request,
        executionId,
        request.buy,
        bought.minus(sold),
        this.conservativePrice(buyPrice, sellPrice),
        `${reason}_long`,
        'long',
      );
    } else if (sold.gt(bought)) {
      this.recordUnhedgedInventoryAt(
        request,
        executionId,
        request.sell,
        sold.minus(bought),
        this.conservativeShortPrice(buyPrice, sellPrice),
        `${reason}_inventory_shortfall`,
        'short',
      );
    }
  }

  readonly #executionIds = new Map<string, number>();

  private async fetchBalanceRows(
    request: LiveExecutionRequest,
  ): Promise<
    | { ok: true; buy: BalanceSnapshot[]; sell: BalanceSnapshot[]; source: 'cache' | 'rest' }
    | { ok: false; reasons: string[] }
  > {
    const now = this.#clock();
    const maxAgeMs = this.#settings.preflightBalanceMaxAgeMs ?? 0;
    const buyVenueId = request.buy.adapter.venueId;
    const sellVenueId = request.sell.adapter.venueId;
    const buyCurrencyBase = marketExchangeBase(request.buy.market);
    const sellCurrencyBase = marketExchangeBase(request.sell.market);
    const cachedBuy = this.#preflightCache?.balancesForVenue(buyVenueId, {
      maxAgeMs,
      now,
      currencies: [buyCurrencyBase, request.buy.market.quote],
    });
    const cachedSell = this.#preflightCache?.balancesForVenue(sellVenueId, {
      maxAgeMs,
      now,
      currencies: [sellCurrencyBase, request.sell.market.quote],
    });
    if (
      maxAgeMs > 0 &&
      cachedBuy &&
      cachedSell &&
      hasBalanceCurrencies(cachedBuy, buyVenueId, [buyCurrencyBase, request.buy.market.quote]) &&
      hasBalanceCurrencies(cachedSell, sellVenueId, [sellCurrencyBase, request.sell.market.quote])
    ) {
      return { ok: true, buy: cachedBuy, sell: cachedSell, source: 'cache' };
    }
    try {
      const [buyBalances, sellBalances] = await Promise.all([
        request.buy.adapter.fetchBalances!(request.buy.credentials),
        request.sell.adapter.fetchBalances!(request.sell.credentials),
      ]);
      for (const balance of [...buyBalances, ...sellBalances]) {
        this.#repository.recordBalance(balance);
        this.#repository.recordInventorySnapshot({
          venueId: balance.venueId,
          accountId: balance.accountId,
          asset: balance.currency,
          free: balance.free,
          used: balance.used,
          total: balance.total,
          capturedAt: balance.fetchedAt,
        });
      }
      this.#preflightCache?.recordBalances([...buyBalances, ...sellBalances]);
      return { ok: true, buy: buyBalances, sell: sellBalances, source: 'rest' };
    } catch (error) {
      return { ok: false, reasons: [`balance_fetch_failed: ${String(error)}`] };
    }
  }

  private async checkOpenOrders(request: LiveExecutionRequest): Promise<{
    ok: boolean;
    orders: OrderState[];
    errors: string[];
    source: 'cache' | 'rest';
  }> {
    const venues = [
      {
        adapter: request.buy.adapter,
        credentials: request.buy.credentials,
        symbol: request.buy.market.exchangeSymbol,
      },
      {
        adapter: request.sell.adapter,
        credentials: request.sell.credentials,
        symbol: request.sell.market.exchangeSymbol,
      },
    ];
    const keys = venues.map((venue) => `${venue.adapter.venueId}|${venue.symbol}`);
    const cached = this.#preflightCache?.openOrdersFor(keys, {
      maxAgeMs: this.#settings.preflightOpenOrderMaxAgeMs ?? 0,
      now: this.#clock(),
    });
    if (cached) return { ...cached, source: 'cache' };
    let result = await checkNoOpenOrders(venues);
    for (
      let attempt = 1;
      attempt < 3 && result.errors.some(isTransientNetworkError);
      attempt += 1
    ) {
      await this.#sleep(500);
      result = await checkNoOpenOrders(venues);
    }
    // Do not cache transient query failures: the next preflight must retry REST
    // instead of inheriting a stale error until the freshness window expires.
    if (result.errors.every((error) => error === 'open_orders_present')) {
      this.#preflightCache?.recordOpenOrders(keys, result, this.#clock());
    }
    return { ...result, source: 'rest' };
  }

  private validateBalances(
    request: LiveExecutionRequest,
    rows: { buy: BalanceSnapshot[]; sell: BalanceSnapshot[] },
    requiredQuote: Decimal,
    requiredBase: Decimal,
  ):
    | { ok: true; buy: VenueBalanceBaseline; sell: VenueBalanceBaseline }
    | { ok: false; reasons: string[] } {
    const quoteBalance = rows.buy.find(
      (balance) =>
        balance.venueId === request.buy.adapter.venueId &&
        balance.currency.toUpperCase() === request.buy.market.quote.toUpperCase(),
    );
    const baseBalance = rows.sell.find(
      (balance) =>
        balance.venueId === request.sell.adapter.venueId &&
        balance.currency.toUpperCase() === marketExchangeBase(request.sell.market).toUpperCase(),
    );
    const reasons: string[] = [];
    if (!quoteBalance || quoteBalance.free.lt(requiredQuote))
      reasons.push('buy_quote_balance_insufficient');
    const quoteReserve = this.#settings.minBuyQuoteReserveUsd ?? ZERO;
    if (
      quoteBalance &&
      quoteBalance.free.gte(requiredQuote) &&
      quoteBalance.free.minus(requiredQuote).lt(quoteReserve)
    ) {
      reasons.push('buy_quote_reserve_insufficient');
    }
    const baseFreeCanonical = baseBalance
      ? baseBalance.free.mul(marketBaseMultiplier(request.sell.market))
      : ZERO;
    if (!baseBalance || baseFreeCanonical.lt(requiredBase))
      reasons.push('sell_base_balance_insufficient');
    return reasons.length === 0
      ? {
          ok: true,
          buy: venueBalanceBaseline(request.buy, rows.buy),
          sell: venueBalanceBaseline(request.sell, rows.sell),
        }
      : { ok: false, reasons };
  }

  private async fetchFreshBook(
    venue: ExecutionVenue,
    options: { maxAgeMs?: number; purpose?: 'preflight' | 'post_fill' } = {},
  ): Promise<FreshBookResult> {
    const observedAt = this.#clock();
    // Preflight may reuse a cached book to stay fast. Re-fetching after leg 1
    // has filled is different: the position is already open, and a cached book
    // describes a market that has moved on.
    //
    // Measured 2026-11-18: the post-fill sell used a book 1030-1581 ms old,
    // then FOK'd 4138 WARD into it and filled zero while that cached bid still
    // showed 12391 WARD. A 1 USDT FOK probe against a live book filled 5/5 in
    // ~750 ms, so the order type was never the problem - the book was.
    const hotBookMaxAgeMs =
      options.maxAgeMs ??
      (options.purpose === 'post_fill'
        ? POST_FILL_BOOK_MAX_AGE_MS
        : (this.#settings.preflightHotBookMaxAgeMs ?? 750));
    const hot =
      options.purpose === 'post_fill'
        ? undefined
        : this.#repository.latestHotOrderbook(venue.adapter.venueId, venue.market.exchangeSymbol, {
            maxAgeMs: hotBookMaxAgeMs,
            now: observedAt,
          });
    if (hot) {
      const hotValidation = validateOrderBook(hot, {
        expectedVenueId: venue.adapter.venueId,
        expectedSymbol: venue.market.exchangeSymbol,
        maxAgeMs: hotBookMaxAgeMs,
        now: observedAt,
      });
      if (hotValidation.valid) {
        return {
          ok: true,
          book: hotValidation.book,
          source: 'hot',
          ageMs: Math.max(0, observedAt - hot.fetchedAt),
          fetchMs: 0,
        };
      }
    }
    const cached =
      options.purpose === 'post_fill'
        ? undefined
        : this.#repository.latestOrderbook(venue.adapter.venueId, venue.market.exchangeSymbol, {
            maxAgeMs: hotBookMaxAgeMs,
            now: observedAt,
          });
    if (cached) {
      const cachedValidation = validateOrderBook(cached, {
        expectedVenueId: venue.adapter.venueId,
        expectedSymbol: venue.market.exchangeSymbol,
        maxAgeMs: hotBookMaxAgeMs,
        now: observedAt,
      });
      if (cachedValidation.valid) {
        return {
          ok: true,
          book: cachedValidation.book,
          source: 'snapshot',
          ageMs: Math.max(0, observedAt - cached.fetchedAt),
          fetchMs: 0,
        };
      }
    }
    const fetchStartedAt = this.#clock();
    try {
      const book = await venue.adapter.fetchOrderBook(
        venue.market.exchangeSymbol,
        this.#settings.orderbookDepth ?? 20,
      );
      const restObservedAt = this.#clock();
      const validation = validateOrderBook(book, {
        expectedVenueId: venue.adapter.venueId,
        expectedSymbol: venue.market.exchangeSymbol,
        maxAgeMs: this.#settings.maxOrderbookAgeMs,
        now: restObservedAt,
      });
      return validation.valid
        ? {
            ok: true,
            book: validation.book,
            source: 'rest',
            ageMs: Math.max(0, restObservedAt - book.fetchedAt),
            fetchMs: Math.max(0, restObservedAt - fetchStartedAt),
          }
        : { ok: false, reasons: validation.reasons };
    } catch (error) {
      // REST is the only acceptable source for a post-fill decision, but a
      // failed REST call must not strand a naked position. Fall back to a
      // *fresh* cached book, and only within the strict window: a 3 s old
      // snapshot is what caused the original zero-fill.
      if (options.purpose === 'post_fill') {
        const fallback = this.#repository.latestHotOrderbook(
          venue.adapter.venueId,
          venue.market.exchangeSymbol,
          { maxAgeMs: POST_FILL_BOOK_MAX_AGE_MS, now: this.#clock() },
        );
        const candidates = [
          fallback,
          this.#repository.latestOrderbook(venue.adapter.venueId, venue.market.exchangeSymbol, {
            maxAgeMs: POST_FILL_BOOK_MAX_AGE_MS,
            now: this.#clock(),
          }),
        ].filter((book): book is NonNullable<typeof book> => book !== undefined);
        for (const candidateBook of candidates) {
          const fallbackValidation = validateOrderBook(candidateBook, {
            expectedVenueId: venue.adapter.venueId,
            expectedSymbol: venue.market.exchangeSymbol,
            maxAgeMs: POST_FILL_BOOK_MAX_AGE_MS,
            now: this.#clock(),
          });
          if (fallbackValidation.valid) {
            return {
              ok: true,
              book: fallbackValidation.book,
              source: candidateBook.source === 'rest' ? 'rest' : 'snapshot',
              ageMs: Math.max(0, this.#clock() - candidateBook.fetchedAt),
              fetchMs: 0,
            };
          }
        }
      }
      return { ok: false, reasons: [`orderbook_fetch_failed: ${String(error)}`] };
    }
  }

  private async reconcileClosedTrade(input: {
    request: LiveExecutionRequest;
    buyBaseline: VenueBalanceBaseline;
    sellBaseline: VenueBalanceBaseline;
    buyBaseFilled: Decimal;
    sellBaseFilled: Decimal;
    buyPrice: Decimal;
    sellPrice: Decimal;
  }): Promise<ClosedTradeAccounting | undefined> {
    const { request } = input;
    if (!request.buy.adapter.fetchBalances || !request.sell.adapter.fetchBalances) {
      return undefined;
    }
    try {
      const [buyRows, sellRows] = await Promise.all([
        request.buy.adapter.fetchBalances(request.buy.credentials),
        request.sell.adapter.fetchBalances(request.sell.credentials),
      ]);
      for (const row of [...buyRows, ...sellRows]) {
        this.#repository.recordBalance(row);
        this.#repository.recordInventorySnapshot({
          venueId: row.venueId,
          accountId: row.accountId,
          asset: row.currency,
          free: row.free,
          used: row.used,
          total: row.total,
          capturedAt: row.fetchedAt,
        });
      }
      const buyBase = findBalance(
        buyRows,
        request.buy.adapter.venueId,
        marketExchangeBase(request.buy.market),
      );
      const buyQuote = findBalance(buyRows, request.buy.adapter.venueId, request.buy.market.quote);
      const sellBase = findBalance(
        sellRows,
        request.sell.adapter.venueId,
        marketExchangeBase(request.sell.market),
      );
      const sellQuote = findBalance(
        sellRows,
        request.sell.adapter.venueId,
        request.sell.market.quote,
      );
      if (!buyBase || !buyQuote || !sellBase || !sellQuote) return undefined;
      if (
        !input.buyBaseline.base ||
        !input.buyBaseline.quote ||
        !input.sellBaseline.base ||
        !input.sellBaseline.quote
      ) {
        return undefined;
      }
      const buyMultiplier = marketBaseMultiplier(request.buy.market);
      const sellMultiplier = marketBaseMultiplier(request.sell.market);
      const buyBaseBefore = input.buyBaseline.base.total.mul(buyMultiplier);
      const buyBaseAfter = buyBase.total.mul(buyMultiplier);
      const sellBaseBefore = input.sellBaseline.base.total.mul(sellMultiplier);
      const sellBaseAfter = sellBase.total.mul(sellMultiplier);
      const buyBaseDelta = buyBaseAfter.minus(buyBaseBefore);
      const sellBaseDelta = sellBaseAfter.minus(sellBaseBefore);
      const buyQuoteDelta = buyQuote.total.minus(input.buyBaseline.quote.total);
      const sellQuoteDelta = sellQuote.total.minus(input.sellBaseline.quote.total);
      const tolerance = Decimal.max(
        new Decimal('0.01'),
        input.buyBaseFilled.mul('0.01'),
        input.sellBaseFilled.mul('0.01'),
      );
      const plausible =
        buyBaseDelta.gt(0) &&
        sellBaseDelta.lt(0) &&
        buyQuoteDelta.lte(0) &&
        sellQuoteDelta.gte(0) &&
        buyBaseDelta.minus(input.buyBaseFilled).abs().lte(tolerance) &&
        sellBaseDelta.plus(input.sellBaseFilled).abs().lte(tolerance);
      if (!plausible) return undefined;
      return accountClosedTrade({
        buyBaseFilled: input.buyBaseFilled,
        sellBaseFilled: input.sellBaseFilled,
        buyPrice: input.buyPrice,
        sellPrice: input.sellPrice,
        buyBaseline: {
          base: buyBaseBefore,
          quote: input.buyBaseline.quote.total,
        },
        buyFinal: { base: buyBaseAfter, quote: buyQuote.total },
        sellBaseline: {
          base: sellBaseBefore,
          quote: input.sellBaseline.quote.total,
        },
        sellFinal: { base: sellBaseAfter, quote: sellQuote.total },
        buyRebatePct: request.buy.feeRebatePct ?? ZERO,
        sellRebatePct: request.sell.feeRebatePct ?? ZERO,
      });
    } catch (error) {
      this.#repository.recordRiskEvent(
        'warning',
        'post_trade_balance_reconciliation_failed',
        'could not reconcile closed trade from balances',
        { batchId: request.batchId, error: String(error) },
      );
      return undefined;
    }
  }

  private async fetchActualBaseDeltas(
    request: LiveExecutionRequest,
    buyBaseline: VenueBalanceBaseline,
    sellBaseline: VenueBalanceBaseline,
  ): Promise<{ buy: Decimal; sell: Decimal } | undefined> {
    if (!request.buy.adapter.fetchBalances || !request.sell.adapter.fetchBalances) return undefined;
    if (!buyBaseline.base || !sellBaseline.base) return undefined;
    try {
      const [buyRows, sellRows] = await Promise.all([
        request.buy.adapter.fetchBalances(request.buy.credentials),
        request.sell.adapter.fetchBalances(request.sell.credentials),
      ]);
      for (const row of [...buyRows, ...sellRows]) {
        this.#repository.recordBalance(row);
        this.#repository.recordInventorySnapshot({
          venueId: row.venueId,
          accountId: row.accountId,
          asset: row.currency,
          free: row.free,
          used: row.used,
          total: row.total,
          capturedAt: row.fetchedAt,
        });
      }
      const buyBase = findBalance(
        buyRows,
        request.buy.adapter.venueId,
        marketExchangeBase(request.buy.market),
      );
      const sellBase = findBalance(
        sellRows,
        request.sell.adapter.venueId,
        marketExchangeBase(request.sell.market),
      );
      if (!buyBase || !sellBase) return undefined;
      const buyMultiplier = marketBaseMultiplier(request.buy.market);
      const sellMultiplier = marketBaseMultiplier(request.sell.market);
      const buy = buyBase.total.mul(buyMultiplier).minus(buyBaseline.base.total.mul(buyMultiplier));
      const sell = sellBase.total
        .mul(sellMultiplier)
        .minus(sellBaseline.base.total.mul(sellMultiplier));
      return { buy: Decimal.max(0, buy), sell: Decimal.max(0, sell.negated()) };
    } catch (error) {
      this.#repository.recordRiskEvent(
        'warning',
        'residual_balance_reconciliation_failed',
        'could not derive residual amount from balances; falling back to order fills',
        { batchId: request.batchId, error: String(error) },
      );
      return undefined;
    }
  }

  private async reconcile(
    request: LiveExecutionRequest,
    venue: ExecutionVenue,
    legNumber: 1 | 2,
    submitted?: OrderState,
    baseline?: VenueBalanceBaseline,
    timeInForce?: 'IOC' | 'FOK' | 'GTC',
  ): Promise<{ ok: true; order: OrderState } | { ok: false; reason: string }> {
    if (submitted && terminalOrderCanBeTrusted(submitted)) {
      this.recordOrderEvent(request, legNumber, 'reconcile_terminal_fast_path', {
        status: submitted.status,
        filled: submitted.filled.toFixed(),
        remaining: submitted.remaining.toFixed(),
      });
      return { ok: true, order: submitted };
    }
    let lastError = '';
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const query = this.orderQuery(request, venue, legNumber, submitted);
      try {
        const order = await venue.adapter.fetchOrder!(query, venue.credentials);
        this.updatePersistedOrder(request, legNumber, order, `reconcile_query_${attempt + 1}`);
        if (order.status === 'unknown') {
          lastError = `leg${legNumber}_unknown_order_state`;
        } else {
          return { ok: true, order };
        }
      } catch (error) {
        lastError = `leg${legNumber}_reconcile_failed: ${String(error)}`;
        this.recordOrderEvent(request, legNumber, `reconcile_query_${attempt + 1}_error`, {
          query,
          error: String(error),
          attempt: attempt + 1,
        });
      }
      await this.#sleep(250 * (attempt + 1));
    }
    if (submitted && baseline && timeInForce && isOrderNotFoundError(lastError)) {
      const confirmed = await this.confirmNoFillFromBalances(
        request,
        venue,
        legNumber,
        submitted,
        baseline,
      );
      if (confirmed.ok) return confirmed;
      lastError = confirmed.reason;
    }
    this.#repository.updateExecutionLeg(`${request.batchId}-L${legNumber}`, {
      status: 'unknown',
      error: lastError,
    });
    return { ok: false, reason: lastError };
  }

  private async confirmNoFillFromBalances(
    request: LiveExecutionRequest,
    venue: ExecutionVenue,
    legNumber: 1 | 2,
    submitted: OrderState,
    baseline: VenueBalanceBaseline,
  ): Promise<{ ok: true; order: OrderState } | { ok: false; reason: string }> {
    if (!venue.adapter.fetchBalances) {
      return { ok: false, reason: `leg${legNumber}_no_fill_confirmation_unsupported` };
    }
    if (!submitted.filled.eq(0)) {
      return { ok: false, reason: `leg${legNumber}_no_fill_confirmation_has_fill` };
    }
    if ((legNumber === 1 && !baseline.quote) || (legNumber === 2 && !baseline.base)) {
      return { ok: false, reason: `leg${legNumber}_no_fill_confirmation_missing_balance` };
    }
    let lastError = '';
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      await this.#sleep(750);
      try {
        const rows = await venue.adapter.fetchBalances(venue.credentials);
        for (const balance of rows) {
          this.#repository.recordBalance(balance);
          this.#repository.recordInventorySnapshot({
            venueId: balance.venueId,
            accountId: balance.accountId,
            asset: balance.currency,
            free: balance.free,
            used: balance.used,
            total: balance.total,
            capturedAt: balance.fetchedAt,
          });
        }
        const current = venueBalanceBaseline(venue, rows);
        const unchanged =
          sameBalanceValue(baseline.base, current.base) &&
          sameBalanceValue(baseline.quote, current.quote);
        this.#repository.recordAudit(
          'executor',
          'no_fill_balance_check',
          {
            batchId: request.batchId,
            leg: legNumber,
            venueId: venue.adapter.venueId,
            attempt,
            unchanged,
            baselineBase: baseline.base?.total.toFixed() ?? null,
            baselineQuote: baseline.quote?.total.toFixed() ?? null,
            currentBase: current.base?.total.toFixed() ?? null,
            currentQuote: current.quote?.total.toFixed() ?? null,
          },
          this.#clock(),
        );
        if (!unchanged) {
          return { ok: false, reason: `leg${legNumber}_not_found_balance_changed` };
        }
      } catch (error) {
        lastError = `leg${legNumber}_no_fill_balance_query_failed: ${String(error)}`;
      }
    }
    if (lastError) return { ok: false, reason: lastError };

    const order = syntheticNoFillOrder(
      {
        venueOrderId: submitted.venueOrderId,
        clientOrderId: submitted.clientOrderId ?? `${request.batchId}-L${legNumber}`,
        symbol: submitted.symbol,
        side: submitted.side,
        type: submitted.type,
        ...(submitted.price ? { price: submitted.price } : {}),
        amount: submitted.amount,
      },
      'balance_confirmed_no_fill_after_not_found',
    );
    this.updatePersistedOrder(request, legNumber, order, 'balance_confirmed_no_fill');
    this.#repository.recordRiskEvent(
      'warning',
      'order_not_found_confirmed_no_fill',
      'venue did not expose the IOC/FOK order, but balances prove it did not fill or rest',
      {
        batchId: request.batchId,
        leg: legNumber,
        venueId: venue.adapter.venueId,
        venueOrderId: submitted.venueOrderId,
      },
    );
    return { ok: true, order };
  }

  private persistOrder(request: LiveExecutionRequest, leg: 1 | 2, order: OrderState): void {
    this.updatePersistedOrder(request, leg, order, 'submission_response');
  }

  private prepareOrder(
    request: LiveExecutionRequest,
    leg: 1 | 2,
    order: {
      symbol: string;
      side: 'buy' | 'sell';
      type: 'limit';
      amount: Decimal;
      price: Decimal;
      timeInForce: 'IOC' | 'FOK' | 'GTC';
      postOnly?: boolean;
      clientOrderId: string;
    },
  ): void {
    const venue = leg === 1 ? request.buy : request.sell;
    const now = this.#clock();
    const executionId = this.#executionIds.get(request.batchId);
    this.#repository.recordOrder({
      venueId: venue.adapter.venueId,
      clientOrderId: order.clientOrderId,
      ...(executionId !== undefined ? { executionId } : {}),
      symbol: order.symbol,
      side: order.side,
      type: order.type,
      price: order.price,
      amount: order.amount,
      filledAmount: ZERO,
      status: 'pending',
      timeInForce: order.timeInForce,
      ...(order.postOnly !== undefined ? { postOnly: order.postOnly } : {}),
      now,
    });
    this.recordOrderEvent(request, leg, 'submission_request', {
      symbol: order.symbol,
      side: order.side,
      type: order.type,
      amount: order.amount.toFixed(),
      price: order.price.toFixed(),
      timeInForce: order.timeInForce,
      ...(order.postOnly !== undefined ? { postOnly: order.postOnly } : {}),
      clientOrderId: order.clientOrderId,
    });
  }

  private markSubmissionUnknown(
    request: LiveExecutionRequest,
    leg: 1 | 2,
    order: {
      symbol: string;
      side: 'buy' | 'sell';
      type: 'limit';
      amount: Decimal;
      price: Decimal;
      timeInForce: 'IOC' | 'FOK' | 'GTC';
      postOnly?: boolean;
      clientOrderId: string;
    },
    error: unknown,
  ): void {
    const venue = leg === 1 ? request.buy : request.sell;
    const now = this.#clock();
    const executionId = this.#executionIds.get(request.batchId);
    this.#repository.recordOrder({
      venueId: venue.adapter.venueId,
      clientOrderId: order.clientOrderId,
      ...(executionId !== undefined ? { executionId } : {}),
      symbol: order.symbol,
      side: order.side,
      type: order.type,
      price: order.price,
      amount: order.amount,
      filledAmount: ZERO,
      status: 'unknown',
      now,
    });
    this.recordOrderEvent(request, leg, 'submission_error', {
      error: String(error),
      attempt: 1,
      ...(order.postOnly !== undefined ? { postOnly: order.postOnly } : {}),
    });
    this.#repository.updateExecutionLeg(`${request.batchId}-L${leg}`, {
      status: 'unknown',
      error: String(error),
    });
  }

  private async cancelRemaining(
    request: LiveExecutionRequest,
    venue: ExecutionVenue,
    leg: 1 | 2,
    order: OrderState,
  ): Promise<{ ok: true; order: OrderState } | { ok: false; reason: string }> {
    if (!order.remaining.gt(0) || order.status !== 'open') return { ok: true, order };
    const query = this.orderQuery(request, venue, leg, order);
    try {
      this.recordOrderEvent(request, leg, 'cancel_request', { query });
      const canceled = await venue.adapter.cancelOrder!(query, venue.credentials);
      this.updatePersistedOrder(request, leg, canceled, 'cancel_response');
    } catch (error) {
      this.recordOrderEvent(request, leg, 'cancel_error', {
        query,
        error: String(error),
      });
      return { ok: false, reason: `leg${leg}_cancel_failed: ${String(error)}` };
    }

    let lastError = `leg${leg}_cancel_not_confirmed`;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await this.#sleep(150 * (attempt + 1));
      try {
        const finalOrder = await venue.adapter.fetchOrder!(query, venue.credentials);
        this.updatePersistedOrder(request, leg, finalOrder, `cancel_confirm_query_${attempt + 1}`);
        if (
          finalOrder.status === 'closed' ||
          finalOrder.status === 'canceled' ||
          finalOrder.status === 'rejected'
        ) {
          return { ok: true, order: finalOrder };
        }
        lastError = `leg${leg}_cancel_not_confirmed:${finalOrder.status}`;
      } catch (error) {
        lastError = `leg${leg}_cancel_confirmation_failed: ${String(error)}`;
        this.recordOrderEvent(request, leg, `cancel_confirm_query_${attempt + 1}_error`, {
          query,
          error: String(error),
          attempt: attempt + 1,
        });
      }
    }
    return { ok: false, reason: lastError };
  }

  private updatePersistedOrder(
    request: LiveExecutionRequest,
    leg: 1 | 2,
    order: OrderState,
    eventType: string,
  ): void {
    const venue = leg === 1 ? request.buy : request.sell;
    const now = this.#clock();
    const clientOrderId = `${request.batchId}-L${leg}`;
    const executionId = this.#executionIds.get(request.batchId);
    this.#repository.recordOrder({
      venueId: venue.adapter.venueId,
      venueOrderId: order.venueOrderId,
      clientOrderId,
      ...(executionId !== undefined ? { executionId } : {}),
      symbol: order.symbol,
      side: order.side,
      type: order.type,
      price: order.price ?? ZERO,
      amount: order.amount,
      filledAmount: order.filled,
      ...(order.averagePrice ? { averagePrice: order.averagePrice } : {}),
      ...(order.fee ? { fee: order.fee } : {}),
      ...(order.feeCurrency ? { feeCurrency: order.feeCurrency } : {}),
      status: order.status,
      now,
    });
    this.#repository.recordOrderEvent(
      clientOrderId,
      eventType,
      {
        at: now,
        status: order.status,
        filled: order.filled.toFixed(),
        remaining: order.remaining.toFixed(),
        raw: order.raw,
      },
      now,
    );
    this.#repository.updateExecutionLeg(clientOrderId, {
      status: this.executionLegStatus(order),
      filledAmount: order.filled,
      ...(order.averagePrice ? { averageFillPrice: order.averagePrice } : {}),
      ...(order.fee ? { feePaid: order.fee } : {}),
      orderId: order.venueOrderId,
    });
  }

  private recordOrderEvent(
    request: LiveExecutionRequest,
    leg: 1 | 2,
    eventType: string,
    payload: unknown,
  ): void {
    const now = this.#clock();
    this.#repository.recordOrderEvent(
      `${request.batchId}-L${leg}`,
      eventType,
      { at: now, ...(typeof payload === 'object' && payload ? payload : { value: payload }) },
      now,
    );
  }

  private orderQuery(
    request: LiveExecutionRequest,
    venue: ExecutionVenue,
    leg: 1 | 2,
    order?: OrderState,
  ): OrderQuery {
    const query: OrderQuery = {
      clientOrderId: `${request.batchId}-L${leg}`,
      symbol: venue.market.exchangeSymbol,
    };
    if (order?.venueOrderId) query.venueOrderId = order.venueOrderId;
    return query;
  }

  private executionLegStatus(order: OrderState): string {
    if (order.status === 'closed') {
      return order.filled.gt(0) && order.filled.lt(order.amount) ? 'partial' : 'filled';
    }
    if (order.status === 'canceled') return order.filled.gt(0) ? 'partial' : 'canceled';
    if (order.status === 'rejected') return 'rejected';
    if (order.status === 'open') return order.filled.gt(0) ? 'partial' : 'submitted';
    return 'unknown';
  }

  private recordUnhedgedInventory(
    request: LiveExecutionRequest,
    executionId: number,
    canonicalAmount: Decimal,
    canonicalUnitPrice: Decimal,
    reason: string,
  ): number | undefined {
    return this.recordUnhedgedInventoryAt(
      request,
      executionId,
      request.buy,
      canonicalAmount,
      canonicalUnitPrice,
      reason,
      'long',
    );
  }

  private recordUnhedgedInventoryAt(
    request: LiveExecutionRequest,
    executionId: number,
    venue: ExecutionVenue,
    canonicalAmount: Decimal,
    canonicalUnitPrice: Decimal,
    reason: string,
    direction: 'long' | 'short',
  ): number | undefined {
    if (!canonicalAmount.gt(0)) return undefined;
    const multiplier = marketBaseMultiplier(venue.market);
    const exchangeAmount = exchangeAmountFromCanonical(canonicalAmount, multiplier);
    const usdValue = canonicalAmount.mul(canonicalUnitPrice.gt(0) ? canonicalUnitPrice : ZERO);
    const exchangeBase = marketExchangeBase(venue.market);
    const id = this.#repository.recordUnhedgedInventory({
      executionId,
      batchId: request.batchId,
      venueId: venue.adapter.venueId,
      asset: exchangeBase,
      amount: exchangeAmount,
      usdValue,
      direction,
      reason,
      createdAt: this.#clock(),
    });
    this.#repository.recordRiskEvent(
      'critical',
      'unhedged_inventory',
      reason,
      {
        batchId: request.batchId,
        unhedgedInventoryId: id,
        venueId: venue.adapter.venueId,
        asset: exchangeBase,
        amount: exchangeAmount.toFixed(),
        canonicalAsset: venue.market.base,
        canonicalAmount: canonicalAmount.toFixed(),
        baseMultiplier: multiplier.toFixed(),
        direction,
        usdValue: usdValue.toFixed(),
      },
      this.#clock(),
    );
    return id;
  }

  private conservativePrice(first?: Decimal, second?: Decimal): Decimal {
    const prices = [first, second].filter(
      (price): price is Decimal => price !== undefined && price.gt(0),
    );
    if (prices.length === 0) return ZERO;
    return prices.reduce((lowest, price) => (price.lt(lowest) ? price : lowest));
  }

  private conservativeShortPrice(first?: Decimal, second?: Decimal): Decimal {
    const prices = [first, second].filter(
      (price): price is Decimal => price !== undefined && price.gt(0),
    );
    if (prices.length === 0) return ZERO;
    return prices.reduce((highest, price) => (price.gt(highest) ? price : highest));
  }
}
