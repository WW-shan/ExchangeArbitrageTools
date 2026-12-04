import {
  Decimal,
  assessRotationReadiness,
  canonicalAmountFromExchange,
  marketBaseMultiplier,
  marketExchangeBase,
  type MarketMetadata,
  type OpportunityResult,
  type RotationBalances,
} from '@arb/core';
import type {
  ArbitrageRepository,
  InventoryCycleRecord,
  InventoryCycleStatus,
  LoadedOpportunity,
  RotationHeartbeat,
} from '@arb/storage';
import { applyFeeOverride, mergeAccountFeeFile } from '@arb/venues-cex';
import {
  decideAutoRotation,
  decideAutoRebalance,
  estimateRotationRebalance,
  evaluatePreparationGate,
  rotationDirection,
  rotationPairConfig,
  rotationRebalanceTargets,
  rotationRequirementFromOpportunity,
  scannerDirectionForRotation,
  venuesForRotationDirection,
} from './auto-rotation.js';
import { refreshBalances } from './balance-service.js';
import { checkNoOpenOrders } from './open-orders.js';
import type { PreflightCache } from './preflight-cache.js';
import type { RecoveryVenue } from './bootstrap.js';
import type { ExecutorConfig, RotationPairConfig } from './config.js';
import { attemptAutomaticResidualHedge } from './auto-residual-hedge.js';
import {
  attemptAutomaticInventorySeed,
  type InventoryStabilityObservation,
} from './auto-inventory.js';
import {
  attemptAutomaticInventoryRebalance,
  type AutomaticInventoryRebalanceResult,
  type InventoryRebalanceTrigger,
} from './inventory-rebalance.js';
import { CexLiveExecutor, type ExecutionVenue } from './coordinator.js';
import { writeHeartbeat } from './heartbeat.js';
import { s1BatchId } from './handoff.js';
import { executionVenue, findMarket, healthStates, splitInstrument } from './runtime.js';
import { evaluateAccountPermissions, type AccountPermissionReport } from './account-permissions.js';
import type { StoredCredential } from './secret-store.js';
import {
  TRANSFER_BATCH_STATUS,
  executeTransferBatch,
  planTransferBatch,
  reconcileTransferBatch,
  type TransferVenues,
} from './transfer-service.js';

const EXECUTOR_STARTED_AT = Date.now();
const INVENTORY_CYCLE_UNRESOLVED_STATUSES = [
  'PENDING',
  'OPEN',
  'RECOVERING',
  'UNKNOWN',
  'EXPIRED',
] as const satisfies readonly InventoryCycleStatus[];

export interface AutoRotationSupervisorOptions {
  repository: ArbitrageRepository;
  config: ExecutorConfig;
  adapters: Readonly<Record<string, RecoveryVenue>>;
  engine: CexLiveExecutor;
  engineFactory?: (legMode: import('./coordinator.js').LegExecutionMode) => CexLiveExecutor;
  preflightCache?: PreflightCache;
  shouldStop?: () => boolean;
  sleep?: (ms: number) => Promise<void>;
  clock?: () => number;
  accountStatusCredentials?: readonly StoredCredential[];
  transferVenues?: TransferVenues;
}

interface PairBalances {
  readinessBalances: RotationBalances;
  fresh: boolean;
  reasons: string[];
}

interface PreparationCandidate {
  loaded: LoadedOpportunity;
  pair: RotationPairConfig;
  buy: ExecutionVenue;
  sell: ExecutionVenue;
  direction: 'gate->hotcoin' | 'hotcoin->gate';
  opportunity: OpportunityResult;
  batchId: string;
  preparation: {
    maxCostBps: Decimal;
    maxCostUsd: Decimal;
  };
}

interface ExecutionSelection {
  loaded: LoadedOpportunity;
  buy: ExecutionVenue;
  sell: ExecutionVenue;
  batchId: string;
  opportunity: OpportunityResult;
  direction: 'gate->hotcoin' | 'hotcoin->gate';
  intent: 'arbitrage' | 'inventory_preparation' | 'inventory_recovery';
  cycleRecovery?: InventoryRecoverySelection['cycleRecovery'];
  preparation?: {
    maxCostBps: Decimal;
    maxCostUsd: Decimal;
  };
}

interface UnfundedCandidate {
  loaded: LoadedOpportunity;
  pair: RotationPairConfig;
  direction: 'gate->hotcoin' | 'hotcoin->gate';
  readiness: ReturnType<typeof assessRotationReadiness>;
  requirement: NonNullable<ReturnType<typeof rotationRequirementFromOpportunity>>;
  balances: PairBalances;
}

export interface InventoryRecoverySelection {
  loaded: LoadedOpportunity;
  pair: RotationPairConfig;
  buy: ExecutionVenue;
  sell: ExecutionVenue;
  batchId: string;
  opportunity: OpportunityResult;
  direction: 'gate->hotcoin' | 'hotcoin->gate';
  intent: 'inventory_recovery';
  cycleId: number;
  cycleRecovery: {
    cycleId: number;
    minCycleNetBps: Decimal;
    minRecoveryNetBps: Decimal;
    maxRecoveryLossBps: Decimal;
    maxRecoveryLossUsd: Decimal;
  };
}

export function executionIntentFields(input: {
  intent: ExecutionSelection['intent'];
  preparation?: ExecutionSelection['preparation'];
  cycleRecovery?: ExecutionSelection['cycleRecovery'];
  recoveryConfig: Pick<ExecutorConfig['autoRotation']['cycleRecovery'], 'enabled' | 'maxHoldMs'>;
}): {
  intent?: 'inventory_preparation' | 'inventory_recovery';
  preparation?: NonNullable<ExecutionSelection['preparation']>;
  cycleEntry?: { maxHoldMs: number };
  cycleRecovery?: NonNullable<ExecutionSelection['cycleRecovery']>;
} {
  if (input.intent === 'inventory_preparation') {
    return input.preparation
      ? { intent: input.intent, preparation: input.preparation }
      : { intent: input.intent };
  }
  if (input.intent === 'inventory_recovery') {
    return input.cycleRecovery
      ? { intent: input.intent, cycleRecovery: input.cycleRecovery }
      : { intent: input.intent };
  }
  return input.recoveryConfig.enabled
    ? { cycleEntry: { maxHoldMs: input.recoveryConfig.maxHoldMs } }
    : {};
}

export function isRotationExecutionVenue(
  venueId: string,
  pair?: Pick<RotationPairConfig, 'venues'>,
): boolean {
  const venues = pair?.venues ?? ['gateio', 'hotcoin'];
  return venues.includes(venueId.trim().toLowerCase());
}

function sleepDefault(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function balanceCurrency(marketBase: string, quote: string): { base: string; quote: string } {
  return { base: marketBase.toUpperCase(), quote: quote.toUpperCase() };
}

export function pairBalances(
  repository: ArbitrageRepository,
  pair: RotationPairConfig,
  markets: Record<string, MarketMetadata[]>,
  now: number,
  maxAgeMs: number,
): PairBalances {
  const reasons: string[] = [];
  const [venueA, venueB] = pair.venues;
  const gateMarket = markets[venueA]?.find(
    (market) =>
      market.active &&
      market.base.toUpperCase() === pair.base &&
      market.quote.toUpperCase() === pair.quote,
  );
  const hotMarket = markets[venueB]?.find(
    (market) =>
      market.active &&
      market.base.toUpperCase() === pair.base &&
      market.quote.toUpperCase() === pair.quote,
  );
  if (!gateMarket) reasons.push(`${venueA}_market_missing`);
  if (!hotMarket) reasons.push(`${venueB}_market_missing`);
  if (!gateMarket || !hotMarket) {
    return {
      readinessBalances: {
        gateBase: new Decimal(0),
        gateQuote: new Decimal(0),
        hotcoinBase: new Decimal(0),
        hotcoinQuote: new Decimal(0),
      },
      fresh: false,
      reasons,
    };
  }
  const gateCurrencies = balanceCurrency(marketExchangeBase(gateMarket), pair.quote);
  const hotCurrencies = balanceCurrency(marketExchangeBase(hotMarket), pair.quote);
  const rows = repository.latestBalances({ maxAgeMs: maxAgeMs + 1, now });
  const venueFresh = (venueId: string): boolean =>
    rows.some((balance) => balance.venueId === venueId && balance.fetchedAt >= now - maxAgeMs);
  if (!venueFresh(venueA)) reasons.push(`${venueA}_balance_snapshot_stale`);
  if (!venueFresh(venueB)) reasons.push(`${venueB}_balance_snapshot_stale`);
  const free = (venueId: string, currency: string): Decimal =>
    rows.find(
      (balance) =>
        balance.venueId === venueId &&
        balance.currency.trim().toUpperCase() === currency.trim().toUpperCase(),
    )?.free ?? new Decimal(0);
  return {
    readinessBalances: {
      gateBase: canonicalAmountFromExchange(
        free(venueA, gateCurrencies.base),
        marketBaseMultiplier(gateMarket),
      ),
      gateQuote: free(venueA, gateCurrencies.quote),
      hotcoinBase: canonicalAmountFromExchange(
        free(venueB, hotCurrencies.base),
        marketBaseMultiplier(hotMarket),
      ),
      hotcoinQuote: free(venueB, hotCurrencies.quote),
    },
    fresh: reasons.length === 0,
    reasons,
  };
}

function logEvent(payload: Record<string, unknown>): void {
  console.log(JSON.stringify({ at: new Date().toISOString(), mode: 'auto_rotation', ...payload }));
}

const BALANCE_REBALANCE_REJECTIONS = new Set([
  'insufficient_balance',
  'below_min_notional',
  'insufficient_depth',
]);

function inventoryRebalanceTrigger(
  repository: ArbitrageRepository,
  pair: RotationPairConfig,
  now: number,
  config: ExecutorConfig['autoRotation']['inventory'],
  maxSignalAgeMs = config.rebalanceSignalMaxAgeMs,
): InventoryRebalanceTrigger | undefined {
  const instrument = `${pair.base}/${pair.quote}`.toUpperCase();
  const effectiveMaxAgeMs = Math.min(config.rebalanceSignalMaxAgeMs, maxSignalAgeMs);
  const rows = repository.recentS1Opportunities({
    now,
    maxAgeMs: effectiveMaxAgeMs,
    instruments: [instrument],
    maxCandidates: 200,
    validOnly: false,
  });
  let best: { trigger: InventoryRebalanceTrigger; edgeBps: Decimal; sampledAt: number } | undefined;
  for (const loaded of rows) {
    const opportunity = loaded.opportunity;
    if (now - opportunity.sampledAt > effectiveMaxAgeMs) continue;
    const balanceBlocked =
      !opportunity.valid &&
      opportunity.rejectionReasons.includes('insufficient_balance') &&
      opportunity.rejectionReasons.every((reason) => BALANCE_REBALANCE_REJECTIONS.has(reason));
    if (!balanceBlocked) continue;
    if (opportunity.netProfitBps.lt(config.minRebalanceEdgeBps)) continue;
    if (opportunity.venueBuy === opportunity.venueSell) continue;
    if (
      !pair.venues.includes(opportunity.venueBuy) ||
      !pair.venues.includes(opportunity.venueSell)
    ) {
      continue;
    }
    if (
      best &&
      (opportunity.sampledAt < best.sampledAt ||
        (opportunity.sampledAt === best.sampledAt && opportunity.netProfitBps.lte(best.edgeBps)))
    ) {
      if (opportunity.sampledAt < best.sampledAt) break;
      continue;
    }
    best = {
      edgeBps: opportunity.netProfitBps,
      sampledAt: opportunity.sampledAt,
      trigger: {
        venueId: opportunity.venueBuy,
        otherVenueId: opportunity.venueSell,
        edgeBps: opportunity.netProfitBps,
        expectedProfitUsd: opportunity.conservativeNetProfit,
        signalNotional: opportunity.requestedNotional,
        sampledAt: opportunity.sampledAt,
        opportunityId: loaded.id,
      },
    };
  }
  return best?.trigger;
}

export interface InventoryRebalanceTarget {
  pair: RotationPairConfig;
  trigger: InventoryRebalanceTrigger;
}

export function selectInventoryRebalanceTarget(input: {
  repository: ArbitrageRepository;
  pairs: readonly RotationPairConfig[];
  now: number;
  config: ExecutorConfig['autoRotation']['inventory'];
  maxSignalAgeMs?: number;
}): InventoryRebalanceTarget | undefined {
  const { repository, pairs, now, config, maxSignalAgeMs } = input;
  let best: InventoryRebalanceTarget | undefined;
  for (const pair of pairs) {
    const trigger = inventoryRebalanceTrigger(repository, pair, now, config, maxSignalAgeMs);
    if (!trigger) continue;
    if (
      best &&
      (trigger.sampledAt < best.trigger.sampledAt ||
        (trigger.sampledAt === best.trigger.sampledAt && trigger.edgeBps.lte(best.trigger.edgeBps)))
    ) {
      continue;
    }
    best = { pair, trigger };
  }
  return best;
}

const FUNDING_BALANCE_MAX_AGE_MS = 120_000;
const MAX_FUNDING_PAIR_CANDIDATES = 8;

export function selectInventoryFundingPairs(input: {
  repository: ArbitrageRepository;
  pairs: readonly RotationPairConfig[];
  targetPair: RotationPairConfig;
  trigger: InventoryRebalanceTrigger;
  markets: Readonly<Record<string, MarketMetadata[]>>;
  now: number;
}): RotationPairConfig[] {
  const { repository, pairs, targetPair, trigger, markets, now } = input;
  const balances = repository.latestBalances({
    now,
    maxAgeMs: FUNDING_BALANCE_MAX_AGE_MS,
  });
  const candidates = pairs
    .map((pair, index) => ({ pair, index }))
    .filter(
      ({ pair }) =>
        (pair.base !== targetPair.base || pair.quote !== targetPair.quote) &&
        pair.venues.includes(trigger.venueId) &&
        pair.venues.includes(trigger.otherVenueId),
    )
    .map(({ pair, index }) => {
      const market = findMarket(
        markets[trigger.venueId] ?? [],
        trigger.venueId,
        pair.base,
        pair.quote,
      );
      if (!market) return { pair, index, free: new Decimal(0) };
      const exchangeBase = marketExchangeBase(market);
      const balance = balances.find(
        (row) =>
          row.venueId.trim().toLowerCase() === trigger.venueId.trim().toLowerCase() &&
          row.currency.trim().toUpperCase() === exchangeBase.trim().toUpperCase(),
      );
      return { pair, index, free: balance?.free ?? new Decimal(0) };
    })
    .filter(({ free }) => free.gt(0))
    .sort((left, right) => right.free.comparedTo(left.free) || left.index - right.index)
    .map(({ pair }) => pair);
  return [targetPair, ...candidates].slice(0, MAX_FUNDING_PAIR_CANDIDATES);
}

function logAccountState(
  repository: ArbitrageRepository,
  config: ExecutorConfig,
  markets: Record<string, MarketMetadata[]>,
  now: number,
): void {
  const maxAgeMs = Math.max(config.autoRotation.balanceRefreshMs * 2, 30_000);
  const pairs = config.autoRotation.pairs.map((pair) => {
    const balances = pairBalances(repository, pair, markets, now, maxAgeMs);
    const [venueA, venueB] = pair.venues;
    return {
      pair: `${pair.base}/${pair.quote}`,
      venues: {
        [venueA]: {
          base: balances.readinessBalances.gateBase.toFixed(),
          quote: balances.readinessBalances.gateQuote.toFixed(),
        },
        [venueB]: {
          base: balances.readinessBalances.hotcoinBase.toFixed(),
          quote: balances.readinessBalances.hotcoinQuote.toFixed(),
        },
      },
      fresh: balances.fresh,
      reasons: balances.reasons,
    };
  });
  logEvent({
    status: 'account_state',
    openExecutions: repository.countOpenExecutions(),
    unresolvedOrders: repository.countUnresolvedOrders(),
    pairs,
  });
}

function heartbeatAccount(
  repository: ArbitrageRepository,
  now: number,
): NonNullable<RotationHeartbeat['account']> {
  const balances = repository
    .latestBalances({ now })
    .filter((row) => row.free.gt(0) || row.used.gt(0))
    .map((row) => ({
      venueId: row.venueId,
      asset: row.currency,
      free: row.free.toFixed(),
      used: row.used.toFixed(),
      total: row.total.toFixed(),
      fetchedAt: row.fetchedAt,
      ageMs: Math.max(0, now - row.fetchedAt),
    }));
  const unhedged = repository.openUnhedgedInventory().map((row) => ({
    batchId: String(row.batch_id),
    venueId: String(row.venue_id),
    asset: String(row.asset),
    amount: String(row.amount),
    direction: String(row.direction),
    createdAt: Number(row.created_at),
  }));
  const recentExecutions = (
    repository.db
      .prepare(
        `SELECT strategy, batch_id, status, realized_profit, opened_at, closed_at
         FROM executions ORDER BY id DESC LIMIT 8`,
      )
      .all() as Array<Record<string, unknown>>
  ).map((row) => ({
    batchId: String(row.batch_id),
    strategy: String(row.strategy),
    status: String(row.status),
    realizedProfit: row.realized_profit === null ? null : String(row.realized_profit),
    openedAt: Number(row.opened_at),
    closedAt: row.closed_at === null ? null : Number(row.closed_at),
  }));
  return { capturedAt: now, balances, unhedged, recentExecutions };
}

function recordHeartbeat(
  repository: ArbitrageRepository,
  config: ExecutorConfig,
  state: 'running' | 'stopped',
  lastWaitReasons?: string[],
  phase?: string,
): void {
  try {
    const now = Date.now();
    writeHeartbeat(
      process.env.ARB_ROTATION_EXECUTOR_HEARTBEAT ?? config.autoRotation.heartbeatFile,
      {
        version: 1,
        role: 'executor',
        ...(process.env.ARB_ROTATION_RUN_ID ? { runId: process.env.ARB_ROTATION_RUN_ID } : {}),
        pid: process.pid,
        startedAt: Number(process.env.ARB_ROTATION_STARTED_AT ?? EXECUTOR_STARTED_AT),
        updatedAt: now,
        state,
        phase: state === 'stopped' ? 'STOPPED' : (phase ?? 'RUNNING'),
        lastProgressAt: now,
        openExecutions: repository.countOpenExecutions(),
        unresolvedOrders: repository.countUnresolvedOrders(),
        account: heartbeatAccount(repository, now),
        ...(lastWaitReasons ? { lastWaitReasons } : {}),
        details: {
          autoExecutionEnabled: repository.getSetting('auto_execution_enabled'),
          supervised: process.env.ARB_ROTATION_SUPERVISED === '1',
        },
      },
    );
  } catch (error) {
    logEvent({ status: 'heartbeat_failed', error: String(error) });
  }
}

async function loadMarkets(
  adapters: Readonly<Record<string, RecoveryVenue>>,
  config: ExecutorConfig,
): Promise<Record<string, MarketMetadata[]>> {
  const feeOverrides = mergeAccountFeeFile(config.feeOverrides, config.feeFile);
  const result: Record<string, MarketMetadata[]> = {};
  const venueIds = [...new Set(config.autoRotation.pairs.flatMap((pair) => [...pair.venues]))];
  for (const venueId of venueIds) {
    const adapter = adapters[venueId]?.adapter;
    if (!adapter) throw new Error(`missing trade adapter for ${venueId}`);
    result[venueId] = (await adapter.loadMarkets()).map((market) =>
      applyFeeOverride(market, feeOverrides),
    );
  }
  return result;
}

function actionableCandidate(input: {
  repository: ArbitrageRepository;
  config: ExecutorConfig;
  markets: Awaited<ReturnType<typeof loadMarkets>>;
  adapters: Readonly<Record<string, RecoveryVenue>>;
  candidates: readonly LoadedOpportunity[];
  now: number;
  lastAttemptAt?: number;
}):
  | {
      loaded: LoadedOpportunity;
      pair: RotationPairConfig;
      buy: ExecutionVenue;
      sell: ExecutionVenue;
      decision: ReturnType<typeof decideAutoRotation>;
    }
  | { waitReasons: string[]; unfunded?: UnfundedCandidate } {
  const { repository, config, markets, adapters, candidates, now, lastAttemptAt } = input;
  const states = healthStates(repository);
  let lastWait: string[] = ['no_valid_opportunity'];
  let bestUnfunded: UnfundedCandidate | undefined;
  for (const loaded of candidates) {
    const opportunity = loaded.opportunity;
    const pair = rotationPairConfig(config.autoRotation.pairs, opportunity.instrumentKey);
    const instrument = splitInstrument(opportunity.instrumentKey);
    if (!pair || !instrument) {
      lastWait = ['pair_not_whitelisted'];
      continue;
    }
    if (
      !isRotationExecutionVenue(opportunity.venueBuy, pair) ||
      !isRotationExecutionVenue(opportunity.venueSell, pair)
    ) {
      lastWait = [`monitor_only_route:${opportunity.venueBuy}->${opportunity.venueSell}`];
      continue;
    }
    const buyHealth = states.get(opportunity.venueBuy) ?? 'D';
    const sellHealth = states.get(opportunity.venueSell) ?? 'D';
    if ((buyHealth !== 'A' && buyHealth !== 'B') || (sellHealth !== 'A' && sellHealth !== 'B')) {
      lastWait = [
        `venue_health_blocked:${opportunity.venueBuy}=${buyHealth},${opportunity.venueSell}=${sellHealth}`,
      ];
      continue;
    }
    const requirement = rotationRequirementFromOpportunity(loaded);
    if (!requirement) {
      lastWait = ['buy_depth_price_missing'];
      continue;
    }
    const balances = pairBalances(
      repository,
      pair,
      markets,
      now,
      Math.max(config.autoRotation.balanceRefreshMs * 2, 30_000),
    );
    if (!balances.fresh) {
      lastWait = balances.reasons;
      continue;
    }
    let buy: ExecutionVenue;
    let sell: ExecutionVenue;
    try {
      buy = executionVenue(
        opportunity.venueBuy,
        markets[opportunity.venueBuy] ?? [],
        instrument,
        adapters,
        states,
        config.feeOverrides,
        opportunity.metadata?.buySymbol,
      );
      sell = executionVenue(
        opportunity.venueSell,
        markets[opportunity.venueSell] ?? [],
        instrument,
        adapters,
        states,
        config.feeOverrides,
        opportunity.metadata?.sellSymbol,
      );
    } catch (error) {
      lastWait = [`market_resolution_failed:${String(error)}`];
      continue;
    }
    const readiness = assessRotationReadiness(balances.readinessBalances, requirement);
    const decision = decideAutoRotation({
      loaded,
      ageMs: Math.max(0, now - opportunity.sampledAt),
      pair,
      readiness,
      liveEnabled: config.liveEnabled,
      autoExecutionEnabled: config.autoRotation.enabled,
      persistedAutoExecutionEnabled: repository.getSetting('auto_execution_enabled') === 'true',
      killSwitch: repository.getSetting('kill_switch') !== 'false',
      openExecutions: repository.countOpenExecutions(),
      unresolvedOrders: repository.countUnresolvedOrders(),
      alreadyExecuted: repository.executionForOpportunity(loaded.id) !== undefined,
      dailyRealizedLoss: repository.riskSnapshot(now).dailyRealizedLoss,
      dailyMaxLoss: config.riskLimits.dailyMaxLoss,
      maxOrderNotional: config.riskLimits.maxOrderNotional,
      maxSignalAgeMs: config.autoRotation.maxSignalAgeMs,
      ...(lastAttemptAt !== undefined ? { lastAttemptAt } : {}),
      now,
      cooldownMs: config.autoRotation.cooldownMs,
    });
    if (decision.action === 'EXECUTE') {
      return { loaded, pair, buy, sell, decision };
    }
    if (
      !bestUnfunded &&
      decision.action === 'WAIT' &&
      decision.reasons.includes('direction_not_funded') &&
      decision.direction
    ) {
      bestUnfunded = {
        loaded,
        pair,
        direction: decision.direction,
        readiness,
        requirement,
        balances,
      };
    }
    lastWait = [...decision.reasons];
  }
  return { waitReasons: lastWait, ...(bestUnfunded ? { unfunded: bestUnfunded } : {}) };
}

function preparationCandidate(input: {
  repository: ArbitrageRepository;
  config: ExecutorConfig;
  markets: Awaited<ReturnType<typeof loadMarkets>>;
  adapters: Readonly<Record<string, RecoveryVenue>>;
  candidates: readonly LoadedOpportunity[];
  now: number;
}): { candidate: PreparationCandidate } | { waitReasons: string[] } {
  const { repository, config, markets, adapters, candidates, now } = input;
  const preparation = config.autoRotation.preparation;
  if (!preparation.enabled) return { waitReasons: ['preparation_disabled'] };
  if (repository.getSetting('balance_mismatch') === 'true') {
    return { waitReasons: ['preparation_balance_mismatch'] };
  }
  if (repository.countOpenExecutions() > 0) {
    return { waitReasons: ['preparation_open_execution'] };
  }
  if (repository.countUnresolvedOrders() > 0) {
    return { waitReasons: ['preparation_unresolved_order'] };
  }
  if (repository.riskSnapshot(now).dailyRealizedLoss.gte(config.riskLimits.dailyMaxLoss)) {
    return { waitReasons: ['preparation_daily_loss_limit'] };
  }
  const states = healthStates(repository);
  const profitOnly = new Set([
    'gross_profit_below_threshold',
    'conservative_profit_below_threshold',
  ]);
  let lastReason = 'preparation_not_available';
  for (const pair of config.autoRotation.pairs) {
    const balances = pairBalances(
      repository,
      pair,
      markets,
      now,
      Math.max(config.autoRotation.balanceRefreshMs * 2, 30_000),
    );
    if (!balances.fresh) continue;
    for (const direction of ['gate->hotcoin', 'hotcoin->gate'] as const) {
      const scannerDirection = scannerDirectionForRotation(direction, pair);
      const loaded = candidates.find(
        (candidate) =>
          candidate.opportunity.instrumentKey === `${pair.base}/${pair.quote}` &&
          candidate.opportunity.direction === scannerDirection &&
          now - candidate.opportunity.sampledAt <= config.autoRotation.maxSignalAgeMs,
      );
      if (!loaded) continue;
      const reasons = loaded.opportunity.rejectionReasons;
      if (reasons.length === 0 || !reasons.every((reason) => profitOnly.has(reason))) continue;
      const depthNetBps = loaded.opportunity.requestedNotional.gt(0)
        ? loaded.opportunity.depthNetProfit.div(loaded.opportunity.requestedNotional).mul(10_000)
        : new Decimal(Number.NEGATIVE_INFINITY);
      const requestedNotional = Decimal.min(
        loaded.opportunity.requestedNotional,
        preparation.maxNotional,
        ...(pair.maxNotional.gt(0) ? [pair.maxNotional] : []),
      );
      if (requestedNotional.lt(config.minSizingNotional)) continue;
      const costBps = depthNetBps.lt(0) ? depthNetBps.abs() : new Decimal(0);
      const costUsd = costBps.div(10_000).mul(requestedNotional);
      const matchingCalibrations = Object.values(preparation.calibration)
        .filter(
          (entry) =>
            entry.pair === `${pair.base}/${pair.quote}` &&
            entry.direction === direction &&
            entry.prepBandBps.gte(costBps),
        )
        .sort((left, right) => left.prepBandBps.comparedTo(right.prepBandBps));
      const calibration = matchingCalibrations[0];
      if (!calibration) {
        lastReason = Object.values(preparation.calibration).some(
          (entry) => entry.pair === `${pair.base}/${pair.quote}` && entry.direction === direction,
        )
          ? 'preparation_cost_above_calibrated_band'
          : 'preparation_calibration_missing';
        continue;
      }
      const gate = evaluatePreparationGate({
        calibration,
        requestedNotional,
        costBps,
        minReverseProbability: preparation.minReverseProbability,
        maxHoldMs: preparation.maxHoldMs,
        minExpectedValueBps: preparation.minExpectedValueBps,
        minExpectedValueUsd: preparation.minExpectedValueUsd,
      });
      if (!gate.allowed) {
        lastReason = gate.reasons[0] ?? lastReason;
        continue;
      }
      const maxCostBps = gate.breakEvenCostBps!.minus(preparation.minExpectedValueBps);
      const maxCostUsd = requestedNotional.mul(maxCostBps).div(10_000);
      const adjustedExpectedValueBps = gate.adjustedExpectedValueBps!;
      const adjustedExpectedValueUsd = gate.adjustedExpectedValueUsd!;
      const opportunity: OpportunityResult = {
        ...loaded.opportunity,
        requestedNotional,
        valid: true,
        rejectionReasons: [],
        metadata: {
          ...(loaded.opportunity.metadata ?? {}),
          intent: 'inventory_preparation',
          preparationCostBps: costBps.toFixed(),
          preparationCostUsd: costUsd.toFixed(),
          preparationBreakEvenCostBps: gate.breakEvenCostBps!.toFixed(),
          preparationMaxCostBps: maxCostBps.toFixed(),
          preparationMaxCostUsd: maxCostUsd.toFixed(),
          reversionProbability: calibration!.reverseProbability.toFixed(),
          reversionHorizonMs: String(calibration!.horizonMs),
          calibrationExpectedValueBps: calibration!.expectedValueBps.toFixed(),
          adjustedExpectedValueBps: adjustedExpectedValueBps.toFixed(),
          adjustedExpectedValueUsd: adjustedExpectedValueUsd.toFixed(),
          calibrationSamples: String(calibration!.candidateSamples),
        },
      };
      const requirement = rotationRequirementFromOpportunity({ id: loaded.id, opportunity });
      if (!requirement) continue;
      const readiness = assessRotationReadiness(balances.readinessBalances, requirement);
      const funded = direction === 'gate->hotcoin' ? readiness.gateToHot : readiness.hotToGate;
      if (!funded) continue;
      const [venueBuy, venueSell] = venuesForRotationDirection(direction, pair);
      if (states.get(venueBuy) !== 'A' || states.get(venueSell) !== 'A') continue;
      let buy: ExecutionVenue;
      let sell: ExecutionVenue;
      try {
        buy = executionVenue(
          venueBuy,
          markets[venueBuy] ?? [],
          { base: pair.base, quote: pair.quote },
          adapters,
          states,
          config.feeOverrides,
          opportunity.metadata?.buySymbol,
        );
        sell = executionVenue(
          venueSell,
          markets[venueSell] ?? [],
          { base: pair.base, quote: pair.quote },
          adapters,
          states,
          config.feeOverrides,
          opportunity.metadata?.sellSymbol,
        );
      } catch {
        continue;
      }
      if (repository.executionForOpportunity(loaded.id) !== undefined) continue;
      return {
        candidate: {
          loaded,
          pair,
          buy,
          sell,
          direction,
          opportunity,
          batchId: `PREP-${pair.base}-${now}-${venueBuy}-${venueSell}`,
          preparation: {
            maxCostBps,
            maxCostUsd,
          },
        },
      };
    }
  }
  return { waitReasons: [lastReason] };
}

export function selectInventoryRecoveryCandidate(input: {
  repository: ArbitrageRepository;
  config: ExecutorConfig;
  markets: Awaited<ReturnType<typeof loadMarkets>>;
  adapters: Readonly<Record<string, RecoveryVenue>>;
  cycles: readonly InventoryCycleRecord[];
  candidates: readonly LoadedOpportunity[];
  now: number;
  lastAttemptAt?: number;
}): { candidate: InventoryRecoverySelection } | { waitReasons: string[] } {
  const { repository, config, markets, adapters, cycles, candidates, now } = input;
  const recovery = config.autoRotation.cycleRecovery;
  if (!recovery.enabled) return { waitReasons: ['cycle_recovery_disabled'] };
  const blocking = cycles.find((cycle) => cycle.status !== 'OPEN');
  if (blocking) {
    return { waitReasons: [`inventory_cycle_${blocking.status.toLowerCase()}`] };
  }
  if (cycles.length === 0) return { waitReasons: ['no_open_inventory_cycle'] };
  if (repository.riskSnapshot(now).dailyRealizedLoss.gte(config.riskLimits.dailyMaxLoss)) {
    return { waitReasons: ['inventory_recovery_daily_loss_limit'] };
  }
  if (repository.countOpenExecutions() > 0) {
    return { waitReasons: ['inventory_recovery_open_execution'] };
  }
  if (repository.countUnresolvedOrders() > 0) {
    return { waitReasons: ['inventory_recovery_unresolved_order'] };
  }
  if (
    input.lastAttemptAt !== undefined &&
    now - input.lastAttemptAt < config.autoRotation.cooldownMs
  ) {
    return { waitReasons: ['inventory_recovery_cooldown'] };
  }

  const states = healthStates(repository);
  const orderedCandidates = [...candidates].sort(
    (left, right) => right.opportunity.sampledAt - left.opportunity.sampledAt,
  );
  let lastReason = 'inventory_recovery_signal_missing';
  for (const cycle of cycles) {
    if (cycle.status !== 'OPEN') continue;
    if (cycle.expiresAt <= now) {
      lastReason = 'cycle_recovery_expired';
      continue;
    }
    if (!cycle.entryBaseAmount || !cycle.entryBaseAmount.gt(0)) {
      lastReason = 'cycle_recovery_base_missing';
      continue;
    }
    const pair = rotationPairConfig(config.autoRotation.pairs, `${cycle.base}/${cycle.quote}`);
    if (!pair) {
      lastReason = 'cycle_recovery_pair_not_whitelisted';
      continue;
    }
    const [venueA, venueB] = pair.venues.map((venue) => venue.toLowerCase());
    const cycleBuy = cycle.buyVenue.toLowerCase();
    const cycleSell = cycle.sellVenue.toLowerCase();
    if (!(
      (cycleBuy === venueA && cycleSell === venueB) ||
      (cycleBuy === venueB && cycleSell === venueA)
    )) {
      lastReason = 'cycle_recovery_pair_config_changed';
      continue;
    }

    for (const loaded of orderedCandidates) {
      const opportunity = loaded.opportunity;
      const ageMs = Math.max(0, now - opportunity.sampledAt);
      if (ageMs > config.autoRotation.maxSignalAgeMs) continue;
      if (opportunity.instrumentKey.trim().toUpperCase() !== `${cycle.base}/${cycle.quote}`) {
        continue;
      }
      if (
        opportunity.venueBuy.toLowerCase() !== cycleSell ||
        opportunity.venueSell.toLowerCase() !== cycleBuy
      ) {
        continue;
      }
      if (repository.executionForOpportunity(loaded.id) !== undefined) continue;
      if (states.get(cycleSell) !== 'A' || states.get(cycleBuy) !== 'A') {
        lastReason = 'inventory_recovery_venue_health_blocked';
        continue;
      }
      const direction = rotationDirection(loaded, pair);
      if (!direction) continue;
      let buy: ExecutionVenue;
      let sell: ExecutionVenue;
      try {
        buy = executionVenue(
          cycleSell,
          markets[cycleSell] ?? [],
          { base: cycle.base, quote: cycle.quote },
          adapters,
          states,
          config.feeOverrides,
          opportunity.metadata?.buySymbol,
        );
        sell = executionVenue(
          cycleBuy,
          markets[cycleBuy] ?? [],
          { base: cycle.base, quote: cycle.quote },
          adapters,
          states,
          config.feeOverrides,
          opportunity.metadata?.sellSymbol,
        );
      } catch (error) {
        lastReason = `inventory_recovery_market_resolution_failed:${String(error)}`;
        continue;
      }
      return {
        candidate: {
          loaded,
          pair,
          buy,
          sell,
          batchId: `RECOVERY-${cycle.id}-${opportunity.sampledAt}`,
          opportunity,
          direction,
          intent: 'inventory_recovery',
          cycleId: cycle.id,
          cycleRecovery: {
            cycleId: cycle.id,
            minCycleNetBps: recovery.minCycleNetBps,
            minRecoveryNetBps: recovery.minRecoveryNetBps,
            maxRecoveryLossBps: recovery.maxRecoveryLossBps,
            maxRecoveryLossUsd: recovery.maxRecoveryLossUsd,
          },
        },
      };
    }
  }
  return { waitReasons: [lastReason] };
}

type RebalanceAttempt =
  | { action: 'NOOP' | 'WAIT' | 'BLOCKED'; reasons: string[] }
  | { action: 'PLANNED'; batchId: string; reasons: string[] }
  | { action: 'COMPLETED' | 'SAFE_STOP'; batchId: string; reasons: string[] };

async function rebalanceUnfundedCandidate(input: {
  repository: ArbitrageRepository;
  config: ExecutorConfig;
  transferVenues?: TransferVenues;
  unfunded: UnfundedCandidate;
  now: number;
}): Promise<RebalanceAttempt> {
  const { repository, config, transferVenues, unfunded, now } = input;
  if (!transferVenues) return { action: 'WAIT', reasons: ['transfer_venues_unavailable'] };
  const opportunity = unfunded.loaded.opportunity;
  const basePrice = opportunity.expectedBuyPrice ?? opportunity.expectedSellPrice;
  if (!basePrice || basePrice.lte(0)) {
    return { action: 'WAIT', reasons: ['rebalance_asset_price_unknown'] };
  }
  const quote = unfunded.pair.quote.toUpperCase();
  const assetPricesUsd: Record<string, Decimal> = {
    [unfunded.pair.base.toUpperCase()]: basePrice,
    ...(['USDT', 'USDC', 'FDUSD', 'BUSD', 'DAI'].includes(quote)
      ? { [quote]: new Decimal(1) }
      : {}),
  };
  const estimate = estimateRotationRebalance({
    direction: unfunded.direction,
    base: unfunded.pair.base,
    quote: unfunded.pair.quote,
    balances: unfunded.balances.readinessBalances,
    requirement: unfunded.requirement,
    venues: unfunded.pair.venues,
    allowlist: config.transfers.allowlist,
    assetPricesUsd,
  });
  if (estimate.legs.length === 0) return { action: 'NOOP', reasons: ['no_transfer_required'] };

  const gate = decideAutoRebalance({
    transfersEnabled: config.transfers.enabled,
    releaseMode: config.transfers.releaseMode,
    autoReleaseArmed: repository.getSetting('transfer_auto_release_enabled') === 'true',
    openExecutions: repository.countOpenExecutions(),
    unresolvedOrders: repository.countUnresolvedOrders(),
    activeTransferBatches: repository.countActiveTransferBatches(),
    signalAgeMs: Math.max(0, now - opportunity.sampledAt),
    maxSignalAgeMs: config.autoRotation.maxSignalAgeMs,
    expectedTransferCostUsd: estimate.totalCostUsd,
    maxCostUsd: config.transfers.maxCostUsd,
    minNetEdgeBps: config.transfers.minNetEdgeBps,
    conservativeNetProfit: opportunity.conservativeNetProfit,
    requestedNotional: opportunity.requestedNotional,
    expectedArrivalMs: estimate.expectedArrivalMs,
    maxArrivalMs: config.transfers.maxArrivalMs,
  });
  if (gate.action === 'WAIT' || gate.action === 'BLOCKED') {
    return {
      action: gate.action,
      reasons: [...gate.reasons, ...estimate.reasons],
    };
  }

  const pending = repository
    .listTransferBatches(20)
    .find(
      (batch) =>
        batch.status === TRANSFER_BATCH_STATUS.PLANNED ||
        batch.status === TRANSFER_BATCH_STATUS.READY,
    );
  if (pending) {
    return { action: 'WAIT', reasons: [`transfer_plan_pending:${pending.id}`] };
  }

  const targets = rotationRebalanceTargets({
    direction: unfunded.direction,
    base: unfunded.pair.base,
    quote: unfunded.pair.quote,
    balances: unfunded.balances.readinessBalances,
    requirement: unfunded.requirement,
    venues: unfunded.pair.venues,
    withdrawFees: estimate.withdrawFees,
  });
  if (targets.length === 0) return { action: 'NOOP', reasons: ['no_transfer_targets'] };
  const batch = planTransferBatch({
    repository,
    config: config.transfers,
    targets,
    assetPricesUsd,
    batchId: `ROT-${unfunded.pair.base}-${now}-${unfunded.direction.replace('->', '-')}`,
    now,
  });
  if (batch.status === TRANSFER_BATCH_STATUS.BLOCKED) {
    return { action: 'BLOCKED', reasons: [batch.safeModeReason ?? 'transfer_plan_blocked'] };
  }
  if (gate.action === 'PLAN_MANUAL') {
    return { action: 'PLANNED', batchId: batch.id, reasons: ['manual_release_plan_created'] };
  }
  const result = await executeTransferBatch({
    repository,
    config: config.transfers,
    venues: transferVenues,
    batchId: batch.id,
    liveEnabled: config.liveEnabled,
    killSwitch: repository.getSetting('kill_switch') !== 'false',
    confirmBatchId: batch.id,
    confirmationMode: 'automatic',
    operator: 'auto_supervisor',
    now: () => now,
  });
  if (result.status === TRANSFER_BATCH_STATUS.COMPLETED) {
    return { action: 'COMPLETED', batchId: batch.id, reasons: [] };
  }
  if (result.status === TRANSFER_BATCH_STATUS.SAFE_STOP) {
    return { action: 'SAFE_STOP', batchId: batch.id, reasons: result.reasons };
  }
  return { action: 'WAIT', reasons: [`transfer_${result.status}`, ...result.reasons] };
}

export async function runAutoRotationSupervisor(
  options: AutoRotationSupervisorOptions,
): Promise<void> {
  const clock = options.clock ?? Date.now;
  const sleep = options.sleep ?? sleepDefault;
  const { repository, config, adapters, engine } = options;
  const transferVenues = options.transferVenues;
  const abModeByRoute = new Map<string, 'parallel_fok' | 'maker_taker'>();
  const abModeForRoute = (
    instrument: string,
    direction: string,
  ): 'parallel_fok' | 'maker_taker' => {
    const key = `${instrument}|${direction}`;
    const mode = abModeByRoute.get(key) === 'parallel_fok' ? 'maker_taker' : 'parallel_fok';
    abModeByRoute.set(key, mode);
    repository.recordAudit('executor', 'ab_mode_selected', { instrument, direction, mode });
    return mode;
  };
  if (!config.autoRotation.enabled) throw new Error('auto_rotation.enabled is false');
  const markets = await loadMarkets(adapters, config);
  const instruments = config.autoRotation.pairs.map((pair) => `${pair.base}/${pair.quote}`);
  const executionVenueIds = [
    ...new Set(config.autoRotation.pairs.flatMap((pair) => [...pair.venues])),
  ];
  const balanceVenues = executionVenueIds.flatMap((venueId) => {
    const adapter = adapters[venueId];
    return adapter ? [{ adapter: adapter.adapter, credentials: adapter.credentials }] : [];
  });
  if (balanceVenues.length !== executionVenueIds.length) {
    const missing = executionVenueIds.filter((venueId) => !adapters[venueId]);
    throw new Error(`auto rotation requires trade credentials for: ${missing.join(', ')}`);
  }
  const openOrderVenues = [
    ...new Map(
      config.autoRotation.pairs
        .flatMap((pair) =>
          [...pair.venues].flatMap((venueId) => {
            const bundle = adapters[venueId];
            const market = findMarket(markets[venueId] ?? [], venueId, pair.base, pair.quote);
            if (!bundle || !market) return [];
            return [
              {
                adapter: bundle.adapter,
                credentials: bundle.credentials,
                symbol: market.exchangeSymbol,
              },
            ];
          }),
        )
        .map((venue) => [`${venue.adapter.venueId}|${venue.symbol}`, venue] as const),
    ).values(),
  ];
  const openOrderCacheKeys = openOrderVenues.map(
    (venue) => `${venue.adapter.venueId}|${venue.symbol}`,
  );
  const statusCredentials = options.accountStatusCredentials ?? [];
  const statusTradeCredentials = statusCredentials.filter(
    (credential) => credential.role === 'trade',
  );
  const accountStatusVenues = Object.fromEntries(
    statusTradeCredentials.flatMap((credential) => {
      const bundle = adapters[credential.venueId];
      return bundle
        ? [[credential.venueId, { adapter: bundle.adapter, credentials: credential }]]
        : [];
    }),
  );
  let lastBalanceAt = 0;
  let lastPreflightRefreshAt = 0;
  let preflightRefreshInFlight = false;
  let lastAccountStatusAt = 0;
  let lastAccountStatusSuccessAt = 0;
  let accountStatusReport: AccountPermissionReport | undefined;
  let lastAttemptAt: number | undefined;
  let lastPreparationAt: number | undefined;
  let lastExecutionClosedAt = repository.latestClosedExecutionAt();
  let lastCarryLogAt = 0;
  let preparationKey: string | undefined;
  let preparationFirstSeenAt = 0;
  let consecutiveFailures = 0;
  let lastWaitLogAt = 0;
  let lastTransferReconcileAt = 0;
  let lastRebalanceLogAt = 0;
  let lastInventoryCheckAt = 0;
  let inventoryPairIndex = 0;
  let inventoryRetryAt = 0;
  let lastRebalanceAttemptAt = 0;
  let lastInventoryLogAt = 0;
  let accountStateLogged = false;
  let heartbeatPhase = 'STARTING';
  let heartbeatWaitReasons: string[] | undefined;
  const failedOpportunityUntil = new Map<number, number>();
  const inventoryObservations = new Map<string, InventoryStabilityObservation>();
  const refreshPreflightCache = async (): Promise<void> => {
    const cache = options.preflightCache;
    if (!cache || preflightRefreshInFlight) return;
    preflightRefreshInFlight = true;
    const startedAt = clock();
    try {
      const [refreshed, openOrders] = await Promise.all([
        refreshBalances(repository, balanceVenues, startedAt),
        openOrderVenues.length > 0
          ? checkNoOpenOrders(openOrderVenues, { requireSupported: true })
          : Promise.resolve({ ok: true, orders: [], errors: [] }),
      ]);
      const rows = repository.latestBalances({
        maxAgeMs: Math.max(
          (config.autoRotation.preflightBalanceMaxAgeMs ?? 3000) * 2,
          config.autoRotation.balanceRefreshMs * 2,
        ),
        now: clock(),
      });
      cache.recordBalances(rows);
      if (
        openOrderVenues.length > 0 &&
        openOrders.errors.every((error) => error === 'open_orders_present')
      ) {
        cache.recordOpenOrders(openOrderCacheKeys, openOrders, clock());
      }
      lastPreflightRefreshAt = clock();
      if (refreshed.errors.length > 0) {
        logEvent({ status: 'balance_refresh_failed', errors: refreshed.errors });
      } else if (!accountStateLogged) {
        logAccountState(repository, config, markets, lastPreflightRefreshAt);
        accountStateLogged = true;
      }
    } catch (error) {
      repository.recordRiskEvent(
        'warning',
        'preflight_cache_refresh_failed',
        String(error),
        {},
        clock(),
      );
    } finally {
      preflightRefreshInFlight = false;
    }
  };
  const forcePreflightRefresh = (): void => {
    lastPreflightRefreshAt = 0;
    void refreshPreflightCache();
  };
  const invalidateBalanceCache = (): void => {
    if (options.preflightCache) forcePreflightRefresh();
    else lastBalanceAt = 0;
  };
  repository.setSetting('auto_execution_enabled', 'true');
  repository.recordAudit('executor', 'auto_rotation_started', {
    pairs: instruments,
    maxSignalAgeMs: config.autoRotation.maxSignalAgeMs,
    cooldownMs: config.autoRotation.cooldownMs,
  });
  logEvent({ status: 'started', pairs: instruments });
  recordHeartbeat(repository, config, 'running');
  const heartbeatTimer = setInterval(() => {
    recordHeartbeat(repository, config, 'running', heartbeatWaitReasons, heartbeatPhase);
  }, 5000);
  heartbeatTimer.unref?.();
  await refreshPreflightCache();

  while (!(options.shouldStop?.() ?? false)) {
    let now = clock();
    recordHeartbeat(repository, config, 'running', heartbeatWaitReasons, heartbeatPhase);
    if (repository.getSetting('kill_switch') !== 'false') {
      // A latched kill switch stops NEW risk. A naked position is not new risk:
      // it is the exposure the latch exists to bound, and it still has to be
      // flattened. Measured 2026-11-19: one hedge miss left 2880 WARD naked,
      // the supervisor exited, and the watchdog read exit 0 as a clean stop, so
      // nothing retried for 3.7 hours.
      //
      // Keep retrying here while anything is still open, using the normal
      // cooldown as backoff. Leave the loop only once the book is flat, or when
      // hedging is disabled by policy (a human must then act).
      const naked = repository.openUnhedgedInventory();
      if (naked.length === 0) {
        recordHeartbeat(repository, config, 'stopped', ['kill_switch_on']);
        logEvent({ status: 'stopped', reason: 'kill_switch_on' });
        break;
      }
      heartbeatPhase = 'HEDGING';
      heartbeatWaitReasons = ['kill_switch_on', `naked_inventory_${naked.length}`];
      let hedgeDisabled = false;
      for (const row of naked) {
        try {
          const hedged = await attemptAutomaticResidualHedge({
            repository,
            config,
            adapters,
            batchId: String(row.batch_id),
          });
          const retriedAt = clock();
          const retryResult = {
            batchId: String(row.batch_id),
            hedgeStatus: hedged.status,
            attempted: hedged.attempted,
            reasons: hedged.reasons,
          };
          repository.recordAudit('executor', 'kill_switch_hedge_retry', retryResult, retriedAt);
          logEvent({ status: 'kill_switch_hedge_retry', ...retryResult });
          if (
            hedged.reasons.includes('auto_residual_hedge_disabled') ||
            hedged.reasons.includes('persisted_automatic_execution_disabled')
          ) {
            hedgeDisabled = true;
          }
        } catch (error) {
          repository.recordRiskEvent(
            'critical',
            'kill_switch_hedge_retry_failed',
            'retrying a naked position while the kill switch is latched',
            { batchId: String(row.batch_id), error: String(error) },
            clock(),
          );
        }
      }
      if (repository.openUnhedgedInventory().length === 0) {
        // Flattening the exposure resolves the incident, but it does not
        // reconcile the account or release the safety latch. Only the
        // reconciliation-aware operator CLI may clear the persisted kill switch.
        repository.recordAudit(
          'executor',
          'kill_switch_hedge_flattened',
          { hedged: naked.length, operatorReleaseRequired: true },
          clock(),
        );
        logEvent({
          status: 'kill_switch_hedge_flattened',
          hedged: naked.length,
          operatorReleaseRequired: true,
        });
        recordHeartbeat(repository, config, 'stopped', ['kill_switch_on', 'residual_flattened']);
        logEvent({ status: 'stopped', reason: 'kill_switch_on' });
        break;
      }
      if (hedgeDisabled) {
        recordHeartbeat(repository, config, 'stopped', ['kill_switch_on', 'hedge_disabled']);
        logEvent({ status: 'stopped', reason: 'kill_switch_on_hedge_disabled' });
        break;
      }
      await sleep(config.autoRotation.cooldownMs);
      continue;
    }
    if (!config.liveEnabled || repository.getSetting('live_enabled') !== 'true') {
      recordHeartbeat(repository, config, 'stopped', ['live_disabled']);
      logEvent({ status: 'stopped', reason: 'live_disabled' });
      break;
    }
    if (repository.getSetting('auto_execution_enabled') !== 'true') {
      recordHeartbeat(repository, config, 'stopped', ['auto_execution_disabled']);
      logEvent({ status: 'stopped', reason: 'auto_execution_disabled' });
      break;
    }
    if (!options.preflightCache && now - lastBalanceAt >= config.autoRotation.balanceRefreshMs) {
      heartbeatPhase = 'BALANCING';
      const refreshed = await refreshBalances(repository, balanceVenues, now);
      now = clock();
      lastBalanceAt = now;
      if (refreshed.errors.length > 0) {
        logEvent({ status: 'balance_refresh_failed', errors: refreshed.errors });
        await sleep(config.autoRotation.pollIntervalMs);
        continue;
      }
      if (!accountStateLogged) {
        logAccountState(repository, config, markets, now);
        accountStateLogged = true;
      }
    } else if (
      options.preflightCache &&
      now - lastPreflightRefreshAt >= config.autoRotation.balanceRefreshMs
    ) {
      heartbeatPhase = 'BALANCING';
      lastPreflightRefreshAt = now;
      void refreshPreflightCache();
    }
    now = clock();
    heartbeatPhase = 'CHECKING_ACCOUNT';
    if (
      config.accountStatus.enabled &&
      now - lastAccountStatusAt >= config.accountStatus.refreshMs
    ) {
      lastAccountStatusAt = now;
      accountStatusReport = await evaluateAccountPermissions({
        repository,
        credentials: statusCredentials,
        venues: accountStatusVenues,
        requiredPairs: instruments,
        config: config.accountStatus,
        now,
      });
      repository.recordAudit('executor', 'account_status_checked', accountStatusReport, now);
      logEvent({
        status: 'account_status',
        health: accountStatusReport.health,
        reasons: accountStatusReport.reasons,
      });
      if (accountStatusReport.health !== 'BLOCK') {
        lastAccountStatusSuccessAt = now;
      } else {
        const transient = accountStatusReport.reasons.every((reason) =>
          /account_status_query_failed/.test(reason),
        );
        const stale = now - lastAccountStatusSuccessAt > config.accountStatus.staleMs;
        if (!transient || stale) {
          const reason = transient ? 'account_status_stale' : 'account_status_blocked';
          repository.setSetting('kill_switch', 'true', now);
          repository.recordRiskEvent(
            'critical',
            reason,
            accountStatusReport.reasons.join(','),
            accountStatusReport,
            now,
          );
          recordHeartbeat(repository, config, 'stopped', [reason]);
          logEvent({ status: 'stopped', reason, health: accountStatusReport.health });
          break;
        }
        await sleep(config.autoRotation.pollIntervalMs);
        continue;
      }
    }
    if (
      config.accountStatus.enabled &&
      (lastAccountStatusSuccessAt === 0 ||
        now - lastAccountStatusSuccessAt > config.accountStatus.staleMs)
    ) {
      const reason = 'account_status_stale';
      repository.setSetting('kill_switch', 'true', now);
      repository.recordRiskEvent('critical', reason, 'account status snapshot is stale', {}, now);
      recordHeartbeat(repository, config, 'stopped', [reason]);
      logEvent({ status: 'stopped', reason });
      break;
    }
    now = clock();
    const activeTransfers = repository.activeTransferBatches();
    if (activeTransfers.length > 0) {
      if (!transferVenues) {
        heartbeatWaitReasons = ['active_transfer_without_transfer_venues'];
        await sleep(config.autoRotation.pollIntervalMs);
        continue;
      }
      if (now - lastTransferReconcileAt >= config.transfers.pollIntervalMs) {
        lastTransferReconcileAt = now;
        for (const batch of activeTransfers) {
          const reconciled = await reconcileTransferBatch({
            repository,
            config: config.transfers,
            venues: transferVenues,
            batchId: batch.id,
            now,
          });
          logEvent({
            status: 'transfer_reconciled',
            batchId: batch.id,
            transferStatus: reconciled.status,
            reasons: reconciled.reasons,
          });
          if (reconciled.status === TRANSFER_BATCH_STATUS.SAFE_STOP) {
            repository.setSetting('kill_switch', 'true', now);
            recordHeartbeat(repository, config, 'stopped', ['transfer_safe_stop']);
            logEvent({ status: 'stopped', reason: 'transfer_safe_stop', batchId: batch.id });
            return;
          }
          if (reconciled.status === TRANSFER_BATCH_STATUS.COMPLETED) {
            invalidateBalanceCache();
          }
        }
      }
      heartbeatWaitReasons = ['active_transfer'];
      await sleep(config.autoRotation.pollIntervalMs);
      continue;
    }

    now = clock();
    for (const [opportunityId, until] of failedOpportunityUntil) {
      if (until <= now) failedOpportunityUntil.delete(opportunityId);
    }
    repository.expireInventoryCycles(now);
    const unresolvedInventoryCycles = repository.inventoryCyclesByStatus(
      INVENTORY_CYCLE_UNRESOLVED_STATUSES,
    );
    const expiredInventoryCycles = unresolvedInventoryCycles.filter(
      (cycle) => cycle.status === 'EXPIRED',
    );
    if (expiredInventoryCycles.length > 0) {
      const reason = 'inventory_cycle_expired';
      repository.setSetting('kill_switch', 'true', now);
      repository.recordRiskEvent(
        'critical',
        reason,
        'inventory cycle expired without confirmed recovery; manual reconciliation is required',
        {
          cycles: expiredInventoryCycles.map((cycle) => ({
            id: cycle.id,
            pair: `${cycle.base}/${cycle.quote}`,
            entryBatchId: cycle.entryBatchId,
            buyVenue: cycle.buyVenue,
            sellVenue: cycle.sellVenue,
            entryBaseAmount: cycle.entryBaseAmount?.toFixed() ?? null,
            expiresAt: cycle.expiresAt,
          })),
        },
        now,
      );
      repository.recordAudit(
        'executor',
        'inventory_cycle_expiry_blocked',
        { cycleIds: expiredInventoryCycles.map((cycle) => cycle.id) },
        now,
      );
      recordHeartbeat(repository, config, 'stopped', [reason]);
      logEvent({
        status: 'stopped',
        reason,
        cycles: expiredInventoryCycles.map((cycle) => ({
          id: cycle.id,
          pair: `${cycle.base}/${cycle.quote}`,
          expiresAt: cycle.expiresAt,
        })),
      });
      break;
    }
    const blockingInventoryCycles = unresolvedInventoryCycles;
    let executionSelection: ExecutionSelection | undefined;
    if (blockingInventoryCycles.length > 0) {
      const recoveryCandidates = repository
        .recentS1Opportunities({
          now,
          maxAgeMs: config.autoRotation.maxSignalAgeMs,
          instruments,
          maxCandidates: 400,
          validOnly: false,
        })
        .filter((candidate) => (failedOpportunityUntil.get(candidate.id) ?? 0) <= now);
      const recoverySelection = selectInventoryRecoveryCandidate({
        repository,
        config,
        markets,
        adapters,
        cycles: blockingInventoryCycles,
        candidates: recoveryCandidates,
        now,
        ...(lastAttemptAt !== undefined ? { lastAttemptAt } : {}),
      });
      if ('candidate' in recoverySelection) {
        executionSelection = recoverySelection.candidate;
        heartbeatPhase = 'RECOVERING';
      } else {
        heartbeatPhase = 'WAIT';
        heartbeatWaitReasons = recoverySelection.waitReasons;
        if (now - lastWaitLogAt >= 15_000) {
          lastWaitLogAt = now;
          logEvent({
            status: 'inventory_recovery_waiting',
            cycles: blockingInventoryCycles.map((cycle) => ({
              id: cycle.id,
              status: cycle.status,
              expiresAt: cycle.expiresAt,
            })),
            reasons: recoverySelection.waitReasons,
            candidates: recoveryCandidates.length,
          });
        }
        await sleep(config.autoRotation.pollIntervalMs);
        continue;
      }
    }
    // A confirmed dislocation is executable through the same two-leg state
    // machine: buy the venue whose ask spiked, sell into the venue still on
    // its baseline. Ask for both strategies so a spike is not silently
    // filtered out by the S1-only query.
    const candidates = executionSelection
      ? []
      : repository
          .recentValidS1Opportunities({
            now,
            maxAgeMs: config.autoRotation.maxSignalAgeMs,
            instruments,
            maxCandidates: 200,
            strategies: ['S1', 'DISLOCATION'],
          })
          .filter((candidate) => (failedOpportunityUntil.get(candidate.id) ?? 0) <= now);
    // Rank by profit, but treat signals inside a small bps band as tied and
    // prefer the fresher one.
    //
    // Sorting on profit alone means the same old signal keeps winning every
    // poll until it expires, so the executor starts each batch from a quote
    // recorded seconds ago. Measured 2026-11-18: signal age at execution start
    // was 844-2609 ms (p50 1452), while preflight itself takes 1-3 ms. The
    // extra latency was not work, it was staleness.
    //
    // A 15 bps band is inside our own noise floor (fills moved 60-160 bps in
    // one second), so preferring the newer quote costs essentially nothing in
    // expected edge and buys back most of that staleness.
    const freshnessBandBps = new Decimal(15);
    candidates.sort((left, right) => {
      const leftBps = left.opportunity.netProfitBps;
      const rightBps = right.opportunity.netProfitBps;
      if (leftBps.minus(rightBps).abs().lte(freshnessBandBps)) {
        return right.opportunity.sampledAt - left.opportunity.sampledAt;
      }
      return rightBps.comparedTo(leftBps);
    });
    const normalSelection = executionSelection
      ? undefined
      : actionableCandidate({
          repository,
          config,
          markets,
          adapters,
          candidates,
          now,
          ...(lastAttemptAt !== undefined ? { lastAttemptAt } : {}),
        });
    if (normalSelection && 'waitReasons' in normalSelection) {
      heartbeatPhase = 'WAIT';
      heartbeatWaitReasons = normalSelection.waitReasons;
      if (normalSelection.unfunded && config.transfers.enabled && transferVenues) {
        try {
          const attempt = await rebalanceUnfundedCandidate({
            repository,
            config,
            transferVenues,
            unfunded: normalSelection.unfunded,
            now,
          });
          if (attempt.action === 'PLANNED') {
            repository.recordAudit(
              'system',
              'rotation_rebalance_planned',
              { batchId: attempt.batchId, direction: normalSelection.unfunded.direction },
              now,
            );
            logEvent({
              status: 'rebalance_planned',
              batchId: attempt.batchId,
              direction: normalSelection.unfunded.direction,
              reasons: attempt.reasons,
            });
            await sleep(config.autoRotation.pollIntervalMs);
            continue;
          }
          if (attempt.action === 'COMPLETED') {
            logEvent({
              status: 'rebalance_completed',
              batchId: attempt.batchId,
              direction: normalSelection.unfunded.direction,
            });
            invalidateBalanceCache();
            await sleep(config.autoRotation.pollIntervalMs);
            continue;
          }
          if (attempt.action === 'SAFE_STOP') {
            repository.setSetting('kill_switch', 'true', now);
            recordHeartbeat(repository, config, 'stopped', ['transfer_safe_stop']);
            logEvent({
              status: 'stopped',
              reason: 'transfer_safe_stop',
              batchId: attempt.batchId,
              details: attempt.reasons,
            });
            return;
          }
          if (now - lastRebalanceLogAt >= 15_000) {
            lastRebalanceLogAt = now;
            logEvent({
              status: 'rebalance_waiting',
              action: attempt.action,
              direction: normalSelection.unfunded.direction,
              reasons: attempt.reasons,
            });
          }
        } catch (error) {
          repository.recordRiskEvent(
            'warning',
            'rotation_rebalance_plan_failed',
            error instanceof Error ? error.message : String(error),
            { direction: normalSelection.unfunded.direction },
            now,
          );
          if (now - lastRebalanceLogAt >= 15_000) {
            lastRebalanceLogAt = now;
            logEvent({
              status: 'rebalance_waiting',
              action: 'BLOCKED',
              direction: normalSelection.unfunded.direction,
              reasons: [error instanceof Error ? error.message : String(error)],
            });
          }
        }
      }
      const prepCandidates = repository.recentS1Opportunities({
        now,
        maxAgeMs: config.autoRotation.maxSignalAgeMs,
        instruments,
        maxCandidates: 400,
      });
      const preparation = preparationCandidate({
        repository,
        config,
        markets,
        adapters,
        candidates: prepCandidates,
        now,
      });
      if ('candidate' in preparation) {
        const key = `${preparation.candidate.pair.base}|${preparation.candidate.direction}`;
        if (preparationKey !== key) {
          preparationKey = key;
          preparationFirstSeenAt = now;
        }
        if (now - preparationFirstSeenAt >= config.autoRotation.preparation.minStableMs) {
          executionSelection = {
            ...preparation.candidate,
            intent: 'inventory_preparation',
          };
          heartbeatPhase = 'PREPARING';
        } else if (now - lastWaitLogAt >= 15_000) {
          logEvent({
            status: 'preparation_waiting',
            pair: key,
            stableForMs: now - preparationFirstSeenAt,
            requiredMs: config.autoRotation.preparation.minStableMs,
          });
          lastWaitLogAt = now;
        }
      } else {
        preparationKey = undefined;
        if (now - lastWaitLogAt >= 15_000) {
          logEvent({
            status: 'waiting',
            reasons: normalSelection.waitReasons,
            preparation: preparation.waitReasons,
            candidates: candidates.length,
          });
          lastWaitLogAt = now;
        }
      }
      if (!executionSelection) {
        if (
          config.autoRotation.inventory.enabled &&
          now >= inventoryRetryAt &&
          now - lastInventoryCheckAt >= config.autoRotation.inventory.checkIntervalMs &&
          repository.countActiveTransferBatches() === 0
        ) {
          const roundRobinInventoryPair =
            config.autoRotation.pairs[inventoryPairIndex % config.autoRotation.pairs.length]!;
          inventoryPairIndex += 1;
          lastInventoryCheckAt = now;
          const rebalanceTarget = selectInventoryRebalanceTarget({
            repository,
            pairs: config.autoRotation.pairs,
            now,
            config: config.autoRotation.inventory,
            maxSignalAgeMs: config.autoRotation.maxSignalAgeMs,
          });
          const inventoryPair = rebalanceTarget?.pair ?? roundRobinInventoryPair;
          const rebalanceTrigger = rebalanceTarget?.trigger;
          const inventoryKey = `${inventoryPair.base}/${inventoryPair.quote}|${inventoryPair.venues.join('->')}`;
          if (rebalanceTrigger && now - lastRebalanceAttemptAt >= 5_000) {
            lastRebalanceAttemptAt = now;
            heartbeatPhase = 'REBALANCING';
            const fundingPairs = selectInventoryFundingPairs({
              repository,
              pairs: config.autoRotation.pairs,
              targetPair: inventoryPair,
              trigger: rebalanceTrigger,
              markets,
              now,
            });
            let filled = false;
            let fatal = false;
            let lastAttempt: AutomaticInventoryRebalanceResult | undefined;
            for (const fundingPair of fundingPairs) {
              const rebalanceAttempt = await attemptAutomaticInventoryRebalance({
                repository,
                config,
                adapters,
                markets,
                pair: fundingPair,
                trigger:
                  fundingPair === inventoryPair
                    ? rebalanceTrigger
                    : { ...rebalanceTrigger, fundingOnly: true },
                now,
              });
              lastAttempt = rebalanceAttempt;
              if (rebalanceAttempt.status === 'FILLED') {
                invalidateBalanceCache();
                repository.recordAudit(
                  'executor',
                  'inventory_rebalance_supervisor_result',
                  {
                    batchId: rebalanceAttempt.batchId ?? null,
                    executionId: rebalanceAttempt.executionId ?? null,
                    pair: inventoryKey,
                    fundingPair: `${fundingPair.base}/${fundingPair.quote}`,
                    filled: rebalanceAttempt.filled?.toFixed() ?? null,
                    edgeBps: rebalanceTrigger.edgeBps.toFixed(),
                  },
                  clock(),
                );
                logEvent({
                  status: 'inventory_rebalance_filled',
                  batchId: rebalanceAttempt.batchId ?? null,
                  executionId: rebalanceAttempt.executionId ?? null,
                  pair: inventoryKey,
                  fundingPair: `${fundingPair.base}/${fundingPair.quote}`,
                  filled: rebalanceAttempt.filled?.toFixed() ?? null,
                  edgeBps: rebalanceTrigger.edgeBps.toFixed(),
                });
                filled = true;
                break;
              }
              if (
                rebalanceAttempt.status === 'UNKNOWN' ||
                rebalanceAttempt.status === 'PARTIAL' ||
                rebalanceAttempt.status === 'ACCOUNTING_UNKNOWN'
              ) {
                inventoryRetryAt = clock() + config.autoRotation.inventory.retryCooldownMs;
                recordHeartbeat(repository, config, 'stopped', [
                  `inventory_rebalance_${rebalanceAttempt.status.toLowerCase()}`,
                ]);
                logEvent({
                  status: 'stopped',
                  reason: `inventory_rebalance_${rebalanceAttempt.status.toLowerCase()}`,
                  pair: inventoryKey,
                  fundingPair: `${fundingPair.base}/${fundingPair.quote}`,
                  batchId: rebalanceAttempt.batchId ?? null,
                  reasons: rebalanceAttempt.reasons,
                });
                fatal = true;
                break;
              }
              if (rebalanceAttempt.status === 'REJECTED') {
                inventoryRetryAt = clock() + config.autoRotation.inventory.retryCooldownMs;
                break;
              }
            }
            if (filled) {
              await sleep(config.autoRotation.pollIntervalMs);
              continue;
            }
            if (fatal) break;
            if (lastAttempt) {
              heartbeatWaitReasons = [
                ...normalSelection.waitReasons,
                ...lastAttempt.reasons.map((reason) => `rebalance:${reason}`),
              ];
              if (now - lastInventoryLogAt >= 15_000) {
                lastInventoryLogAt = now;
                logEvent({
                  status: 'inventory_rebalance_waiting',
                  pair: inventoryKey,
                  action: lastAttempt.status,
                  edgeBps: rebalanceTrigger.edgeBps.toFixed(),
                  reasons: lastAttempt.reasons,
                });
              }
            }
          }
          if (!rebalanceTrigger && config.autoRotation.inventory.requireSignalForSeed) {
            heartbeatPhase = 'WAIT';
            heartbeatWaitReasons = [
              ...normalSelection.waitReasons,
              'inventory:inventory_seed_signal_missing',
            ];
            if (now - lastInventoryLogAt >= 15_000) {
              lastInventoryLogAt = now;
              logEvent({
                status: 'inventory_waiting',
                pair: inventoryKey,
                action: 'WAIT',
                reasons: ['inventory_seed_signal_missing'],
              });
            }
            await sleep(config.autoRotation.pollIntervalMs);
            continue;
          }
          heartbeatPhase = 'SEEDING';
          const inventoryAttempt = await attemptAutomaticInventorySeed({
            repository,
            config,
            adapters,
            markets,
            pair: inventoryPair,
            now,
            ...(rebalanceTrigger ? { preferredVenueId: rebalanceTrigger.otherVenueId } : {}),
            ...(inventoryObservations.has(inventoryKey)
              ? { previousObservation: inventoryObservations.get(inventoryKey)! }
              : {}),
          });
          if (inventoryAttempt.observation) {
            inventoryObservations.set(inventoryKey, inventoryAttempt.observation);
          } else {
            inventoryObservations.delete(inventoryKey);
          }
          if (inventoryAttempt.status === 'FILLED') {
            invalidateBalanceCache();
            repository.recordAudit(
              'executor',
              'inventory_seed_supervisor_result',
              {
                batchId: inventoryAttempt.batchId ?? null,
                executionId: inventoryAttempt.executionId ?? null,
                pair: inventoryKey,
                status: inventoryAttempt.status,
                filled: inventoryAttempt.filled?.toFixed() ?? null,
              },
              clock(),
            );
            logEvent({
              status: 'inventory_seed_filled',
              batchId: inventoryAttempt.batchId ?? null,
              executionId: inventoryAttempt.executionId ?? null,
              pair: inventoryKey,
              filled: inventoryAttempt.filled?.toFixed() ?? null,
            });
          } else if (
            inventoryAttempt.status === 'UNKNOWN' ||
            inventoryAttempt.status === 'PARTIAL'
          ) {
            inventoryRetryAt = clock() + config.autoRotation.inventory.retryCooldownMs;
            recordHeartbeat(repository, config, 'stopped', [
              `inventory_seed_${inventoryAttempt.status.toLowerCase()}`,
            ]);
            logEvent({
              status: 'stopped',
              reason: `inventory_seed_${inventoryAttempt.status.toLowerCase()}`,
              pair: inventoryKey,
              batchId: inventoryAttempt.batchId ?? null,
              reasons: inventoryAttempt.reasons,
            });
            break;
          } else {
            if (inventoryAttempt.status === 'REJECTED') {
              inventoryRetryAt = clock() + config.autoRotation.inventory.retryCooldownMs;
            }
            heartbeatWaitReasons = [
              ...normalSelection.waitReasons,
              ...inventoryAttempt.reasons.map((reason) => `inventory:${reason}`),
            ];
            if (now - lastInventoryLogAt >= 15_000) {
              lastInventoryLogAt = now;
              logEvent({
                status: 'inventory_waiting',
                pair: inventoryKey,
                action: inventoryAttempt.status,
                reasons: inventoryAttempt.reasons,
              });
            }
            heartbeatPhase = 'WAIT';
          }
        }
        if (
          lastPreparationAt !== undefined &&
          (lastExecutionClosedAt === undefined || lastExecutionClosedAt <= lastPreparationAt) &&
          now - lastPreparationAt >= config.autoRotation.preparation.maxHoldMs &&
          now - lastCarryLogAt >= 60_000
        ) {
          logEvent({
            status: 'preparation_carrying',
            preparationAt: lastPreparationAt,
            carriedForMs: now - lastPreparationAt,
            maxHoldMs: config.autoRotation.preparation.maxHoldMs,
          });
          lastCarryLogAt = now;
        }
        await sleep(config.autoRotation.pollIntervalMs);
        continue;
      }
    } else if (normalSelection) {
      executionSelection = {
        loaded: normalSelection.loaded,
        buy: normalSelection.buy,
        sell: normalSelection.sell,
        batchId: s1BatchId(normalSelection.loaded),
        opportunity: normalSelection.loaded.opportunity,
        direction: normalSelection.decision.direction!,
        intent: 'arbitrage',
      };
    }

    if (!executionSelection) {
      heartbeatPhase = 'WAIT';
      heartbeatWaitReasons = ['no_execution_selection'];
      await sleep(config.autoRotation.pollIntervalMs);
      continue;
    }

    const {
      loaded,
      buy,
      sell,
      batchId,
      opportunity,
      direction,
      intent,
      preparation,
      cycleRecovery,
    } = executionSelection;
    if (repository.countActiveTransferBatches() > 0) {
      heartbeatWaitReasons = ['active_transfer'];
      await sleep(config.autoRotation.pollIntervalMs);
      continue;
    }
    if (
      typeof buy.adapter.fetchOpenOrders !== 'function' ||
      typeof sell.adapter.fetchOpenOrders !== 'function'
    ) {
      const reason = 'open_orders_query_unsupported';
      repository.recordRiskEvent(
        'critical',
        'auto_open_orders_unsupported',
        reason,
        { direction, buyVenue: buy.adapter.venueId, sellVenue: sell.adapter.venueId },
        now,
      );
      repository.setSetting('kill_switch', 'true', now);
      recordHeartbeat(repository, config, 'stopped', [reason]);
      logEvent({ status: 'stopped', reason, direction });
      break;
    }
    const executionStartedAt = clock();
    lastAttemptAt = executionStartedAt;
    if (intent === 'inventory_preparation') lastPreparationAt = now;
    heartbeatPhase =
      intent === 'inventory_preparation'
        ? 'PREPARING'
        : intent === 'inventory_recovery'
          ? 'RECOVERING'
          : 'EXECUTING';
    repository.recordAudit(
      'executor',
      intent === 'inventory_preparation'
        ? 'inventory_preparation_attempt'
        : intent === 'inventory_recovery'
          ? 'inventory_recovery_attempt'
          : 'auto_rotation_attempt',
      {
        batchId,
        opportunityId: loaded.id,
        direction,
        netProfitBps: opportunity.netProfitBps.toFixed(),
        requestedNotional: opportunity.requestedNotional.toFixed(),
        signalAgeMs: Math.max(0, executionStartedAt - opportunity.sampledAt),
        ...(preparation
          ? {
              preparationMaxCostBps: preparation.maxCostBps.toFixed(),
              preparationMaxCostUsd: preparation.maxCostUsd.toFixed(),
            }
          : {}),
        ...(cycleRecovery ? { cycleId: cycleRecovery.cycleId } : {}),
      },
      executionStartedAt,
    );
    logEvent({
      status:
        intent === 'inventory_preparation'
          ? 'preparing'
          : intent === 'inventory_recovery'
            ? 'recovering'
            : 'executing',
      batchId,
      opportunityId: loaded.id,
      direction: `${buy.adapter.venueId}->${sell.adapter.venueId}`,
      signalAgeMs: Math.max(0, executionStartedAt - opportunity.sampledAt),
      netProfitBps: opportunity.netProfitBps.toFixed(),
      requestedNotional: opportunity.requestedNotional.toFixed(),
      ...(preparation
        ? {
            preparationMaxCostBps: preparation.maxCostBps.toFixed(),
            preparationMaxCostUsd: preparation.maxCostUsd.toFixed(),
          }
        : {}),
      ...(cycleRecovery ? { cycleId: cycleRecovery.cycleId } : {}),
    });
    try {
      const instrument = opportunity.instrumentKey;
      const executionEngine =
        intent !== 'inventory_preparation' && config.autoRotation.abEnabled
          ? (options.engineFactory ?? (() => engine))(abModeForRoute(instrument, direction))
          : engine;
      const result = await executionEngine.execute({
        batchId,
        opportunity,
        opportunityId: loaded.id,
        buy,
        sell,
        confirmedBatchId: batchId,
        confirmationMode: 'automatic',
        ...executionIntentFields({
          intent,
          ...(preparation ? { preparation } : {}),
          ...(cycleRecovery ? { cycleRecovery } : {}),
          recoveryConfig: config.autoRotation.cycleRecovery,
        }),
      });
      const resultAt = clock();
      if (result.outcome === 'CLOSED' || result.ordersSubmitted > 0) {
        invalidateBalanceCache();
      }
      lastExecutionClosedAt = resultAt;
      preparationKey = undefined;
      repository.recordAudit(
        'executor',
        intent === 'inventory_preparation'
          ? 'inventory_preparation_result'
          : intent === 'inventory_recovery'
            ? 'inventory_recovery_result'
            : 'auto_rotation_result',
        {
          batchId,
          intent,
          direction: `${buy.adapter.venueId}->${sell.adapter.venueId}`,
          ...(cycleRecovery ? { cycleId: cycleRecovery.cycleId } : {}),
          outcome: result.outcome,
          reasons: result.reasons,
          signalAgeMs: Math.max(0, executionStartedAt - opportunity.sampledAt),
          selectionToExecutionStartMs: Math.max(0, executionStartedAt - now),
          signalAgeAtResultMs: Math.max(0, resultAt - opportunity.sampledAt),
          executionDurationMs: Math.max(0, resultAt - executionStartedAt),
          endToEndLatencyMs: Math.max(0, resultAt - opportunity.sampledAt),
          executionTiming: result.timing ?? null,
          realizedProfit: result.realizedProfit?.toFixed() ?? null,
        },
        resultAt,
      );
      logEvent({
        status: 'result',
        batchId,
        intent,
        direction: `${buy.adapter.venueId}->${sell.adapter.venueId}`,
        ...(cycleRecovery ? { cycleId: cycleRecovery.cycleId } : {}),
        outcome: result.outcome,
        reasons: result.reasons,
        signalAgeMs: Math.max(0, executionStartedAt - opportunity.sampledAt),
        selectionToExecutionStartMs: Math.max(0, executionStartedAt - now),
        signalAgeAtResultMs: Math.max(0, resultAt - opportunity.sampledAt),
        executionDurationMs: Math.max(0, resultAt - executionStartedAt),
        endToEndLatencyMs: Math.max(0, resultAt - opportunity.sampledAt),
        executionTiming: result.timing ?? null,
        realizedProfit: result.realizedProfit?.toFixed() ?? null,
      });
      if (result.outcome === 'CLOSED' || result.ordersSubmitted > 0) {
        failedOpportunityUntil.delete(loaded.id);
      } else {
        failedOpportunityUntil.set(loaded.id, clock() + 5000);
      }
      if (result.outcome === 'CLOSED') {
        consecutiveFailures = 0;
      } else if (result.outcome === 'SAFE_STOP') {
        logEvent({ status: 'stopped', reason: 'safe_stop', batchId });
        if (config.autoRotation.residualHedge.enabled) {
          heartbeatPhase = 'HEDGING';
          try {
            const hedged = await attemptAutomaticResidualHedge({
              repository,
              config,
              adapters,
              batchId,
            });
            const hedgedAt = clock();
            const hedgeResult = {
              batchId,
              hedgeStatus: hedged.status,
              attempted: hedged.attempted,
              reasons: hedged.reasons,
              hedgeBatchId: hedged.hedgeBatchId ?? null,
              hedgeExecutionId: hedged.hedgeExecutionId ?? null,
              venueId: hedged.plan?.venueId ?? null,
              orderStatus: hedged.order?.status ?? null,
              orderFilled: hedged.order?.filled.toFixed() ?? null,
              realizedProfit: hedged.realizedProfit?.toFixed() ?? null,
              killSwitch: repository.getSetting('kill_switch'),
            };
            repository.recordAudit('executor', 'auto_residual_hedge_result', hedgeResult, hedgedAt);
            logEvent({ status: 'residual_hedge_result', ...hedgeResult });
            // Flattening the residual does not reconcile the account or
            // release the safety latch. The supervisor stops here and leaves
            // the persisted kill switch for the operator release CLI.
            if (hedged.status === 'HEDGED') {
              repository.recordAudit(
                'executor',
                'auto_residual_hedge_flattened',
                {
                  batchId,
                  hedgeBatchId: hedged.hedgeBatchId ?? null,
                  operatorReleaseRequired: true,
                },
                clock(),
              );
              logEvent({
                status: 'residual_hedge_flattened',
                batchId,
                operatorReleaseRequired: true,
              });
              recordHeartbeat(repository, config, 'stopped', [
                'kill_switch_on',
                'residual_flattened',
              ]);
              logEvent({ status: 'stopped', reason: 'kill_switch_on', batchId });
              break;
            }
          } catch (error) {
            const failedAt = clock();
            repository.recordAudit(
              'executor',
              'auto_residual_hedge_error',
              { batchId, error: String(error), killSwitch: repository.getSetting('kill_switch') },
              failedAt,
            );
            repository.recordRiskEvent(
              'critical',
              'auto_residual_hedge_error',
              'automatic residual hedge failed; inventory remains unresolved',
              { batchId, error: String(error) },
              failedAt,
            );
            logEvent({
              status: 'residual_hedge_result',
              batchId,
              hedgeStatus: 'BLOCKED',
              attempted: false,
              reasons: ['auto_residual_hedge_error'],
              error: String(error),
            });
          }
        }
        // The naked leg is either flattened or still latched. A flattened batch
        // must fall through to the normal cooldown so the next signal can trade;
        // a still-latched one is caught by the kill-switch check at loop top.
        await sleep(config.autoRotation.cooldownMs);
        continue;
      } else if (result.ordersSubmitted > 0) {
        consecutiveFailures += 1;
        if (consecutiveFailures >= config.autoRotation.maxConsecutiveFailures) {
          repository.setSetting('kill_switch', 'true', clock());
          repository.recordRiskEvent(
            'critical',
            'auto_rotation_failure_limit',
            'consecutive execution failures',
            {
              consecutiveFailures,
              batchId,
            },
            clock(),
          );
          logEvent({ status: 'stopped', reason: 'failure_limit', batchId });
          break;
        }
      } else {
        consecutiveFailures = 0;
      }
    } catch (error) {
      consecutiveFailures += 1;
      repository.setSetting('kill_switch', 'true', clock());
      repository.recordRiskEvent(
        'critical',
        'auto_rotation_unexpected_error',
        String(error),
        {
          batchId,
          consecutiveFailures,
        },
        clock(),
      );
      recordHeartbeat(repository, config, 'stopped', ['unexpected_error']);
      logEvent({ status: 'stopped', reason: 'unexpected_error', error: String(error), batchId });
      break;
    }
    await sleep(config.autoRotation.cooldownMs);
  }
  clearInterval(heartbeatTimer);
  repository.setSetting('auto_execution_enabled', 'false', clock());
  repository.recordAudit('executor', 'auto_rotation_stopped', { at: clock() }, clock());
  recordHeartbeat(repository, config, 'stopped', ['ended']);
  logEvent({ status: 'ended' });
}
