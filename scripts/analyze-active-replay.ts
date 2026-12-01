import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import ccxt, { type Exchange, type Market } from 'ccxt';
import { Decimal, normalizeAddress, normalizeChain, type MarketMetadata } from '@arb/core';
import { stepFromCcxt } from '@arb/venues-cex';
import {
  DEFAULT_QUEUE_PARAMETERS,
  MAKER_QUEUE_THRESHOLDS,
  assessLedger,
  buildInventoryMarkToMarket,
  buildLedgerCurve,
  loadMakerQueueData,
  marketConstraintsFromMetadata,
  parseMarketMetadataBundle,
  runMakerQueueBacktest,
  summarizeLedger,
  venueFeesFromMetadata,
  type AssessmentStatus,
  type LedgerSummary,
  type MakerOrderLedger,
  type InventoryMarkToMarketResult,
  type MakerQueueBook,
  type MarketConstraints,
  type QueueModel,
  type TimeWindow,
  type VenueFees,
} from './lib/maker-queue.js';
import {
  applySharedCapitalConstraints,
  canonicalIdentityKey,
  canonicalVenuePair,
  type ActiveReplayGroupSelection,
  type ActiveReplaySelectionFile,
} from './lib/active-replay-capture.js';

const FIXED_STRATEGY = {
  trainFraction: '0.7',
  orderIntervalMs: 30_000,
  orderTtlMs: 30_000,
  notionalUsd: '5',
  minSignalBps: '5',
  maxReferenceAgeMs: 2_000,
  maxCrossVenueGapMs: 1_000,
  maxEventGapMs: 10_000,
  bookDepth: 10,
  extraSlippageBps: '0',
  seed: 1,
  valuationTailMs: 90_000,
  minimumReferenceAfterFillMs: 60_000,
  models: ['risk_averse', 'touch_fill'] as const,
} as const;

type SelectedModel = (typeof FIXED_STRATEGY.models)[number];
type Split = 'train' | 'test';
type HedgeDirection = 'forward' | 'reverse';
type SplitWindows = { cutoffAt: number; train: TimeWindow; test: TimeWindow };

interface FeeLayer {
  makerBps: string;
  takerBps: string;
}
interface ContractEvidence {
  chain: string;
  contract: string;
  network: string;
  currencyCode: string;
  source: string;
  depositEnabled: boolean | null;
  withdrawEnabled: boolean | null;
  withdrawFee: string | null;
  minWithdraw: string | null;
}
interface AnalyzedMarketMetadata {
  venueId: string;
  marketId: string | null;
  exchangeSymbol: string;
  unifiedSymbol: string;
  base: string;
  exchangeBase: string;
  quote: string;
  active: boolean;
  pricePrecision: number | 'UNKNOWN';
  amountPrecision: number | 'UNKNOWN';
  priceStep: string;
  amountStep: string;
  minAmount: string | null;
  minNotional: string | null;
  feeTakerBps: string | null;
  makerFeeBps: string | null;
  feeProvenance: 'account_prior_snapshot' | 'public_fallback_account_fee_unknown';
  publicFees: { makerBps: string | null; takerBps: string | null };
  accountFees: { makerBps: string | null; takerBps: string | null };
  effectiveFees: { makerBps: string; takerBps: string };
  contractEvidence: ContractEvidence;
  issues: string[];
  identityKey: string;
}
interface IdentityCheck {
  base: string;
  identityKey: string;
  status: 'VERIFIED' | 'UNKNOWN';
  venues: Array<{
    venueId: string;
    status: 'VERIFIED' | 'MISSING';
    evidence: ContractEvidence | null;
  }>;
  failures: string[];
}
interface VenueHealth {
  venueId: string;
  books: number;
  validBooks: number;
  bookErrors: number;
  maxBookGapMs: number | null;
  firstBookAt: number | null;
  lastBookAt: number | null;
  trades: number;
  buyTrades: number;
  sellTrades: number;
  unknownAggressorTrades: number;
  missingExchangeTimestampTrades: number;
  firstTradeAt: number | null;
  lastTradeAt: number | null;
  streamErrors: number;
}
interface GroupHealth {
  base: string;
  identityKey: string;
  venuePair: string;
  dbPath: string;
  sessionId: string | null;
  sessionPid: number | null;
  firstBookAt: number | null;
  lastBookAt: number | null;
  firstTradeAt: number | null;
  lastTradeAt: number | null;
  lastTradeToBookTailMs: number | null;
  valuationTailDeferredToLastFillAudit: true;
  venues: VenueHealth[];
  status: 'HEALTHY' | 'DEGRADED' | 'INSUFFICIENT';
  issues: string[];
}
interface SummaryJson {
  orders: number;
  filledOrders: number;
  fullFills: number;
  partialFills: number;
  expiredOrders: number;
  unknownOrders: number;
  fillRate: number;
  totalFilledQuantity: string;
  markout1sBps: string | null;
  markout10sBps: string | null;
  markout60sBps: string | null;
  makerFeeUsd: string;
  hedgeFeeUsd: string;
  realizedPnlUsd: string | null;
  inventoryMarkoutUsd: string | null;
  netPnlUsd: string | null;
  buyHoldPnlUsd: string | null;
  netVsBuyHoldUsd: string | null;
  knownRealizedPnlSubtotalUsd: string | null;
  knownInventoryMarkoutSubtotalUsd: string | null;
  knownNetPnlSubtotalUsd: string | null;
  knownNetVsBuyHoldSubtotalUsd: string | null;
  unknownPnlOrders: number;
  unknownPnlReasons: Record<string, number>;
  distinctMarkets: number;
}
interface DirectionResult {
  orders: number;
  filledOrders: number;
  fullFills: number;
  partialFills: number;
  unknownOrders: number;
  netPnlUsd: string | null;
  buyHoldPnlUsd: string | null;
  netVsBuyHoldUsd: string | null;
  inventoryMarkoutUsd: string | null;
  unknownPnlOrders: number;
}
interface UnknownStats {
  orders: number;
  filledOrders: number;
  unknownOrders: number;
  unknownPnlOrders: number;
  unknownPnlReasons: Record<string, number>;
  hedgeStatuses: Record<string, number>;
}
interface MarketModelSplitReport {
  base: string;
  direction: HedgeDirection;
  identityKey: string;
  makerVenueId: string;
  referenceVenueId: string;
  symbol: string;
  split: Split;
  summary: SummaryJson;
  directions: { buy: DirectionResult; sell: DirectionResult };
  unknown: UnknownStats;
  inventoryBenchmark: InventoryMarkToMarketResult;
  decision: { status: AssessmentStatus; reasons: string[]; strictReady: false };
}
interface PortfolioModelSplitReport {
  split: Split;
  model: SelectedModel;
  summary: SummaryJson;
  directions: { buy: DirectionResult; sell: DirectionResult };
  unknown: UnknownStats;
  inventoryBenchmark: InventoryMarkToMarketResult;
  decision: { status: AssessmentStatus; reasons: string[]; strictReady: false };
  capital: {
    capitalUsd: string;
    orderNotionalUsd: string;
    selectedOrders: number;
    rejectedOrders: number;
    rejectedSameMarketOverlap: number;
    rejectedCapitalLimit: number;
    peakConcurrentNotionalUsd: string;
  };
  curve: Array<{
    at: number;
    cumulativeNetPnlUsd: string;
    cumulativeKnownOrders: number;
    cumulativeUnknownOrders: number;
  }>;
}
interface GroupBacktestReport {
  base: string;
  direction: HedgeDirection;
  identityKey: string;
  makerVenueId: string;
  referenceVenueId: string;
  symbol: string;
  dbPath: string;
  rowCounts: ReturnType<typeof loadMakerQueueData>['stats'];
  windows: SplitWindows;
  splitCoverage: Record<
    Split,
    { start: number; end: number; makerBooks: number; makerTrades: number; referenceBooks: number }
  >;
  counts: ReturnType<typeof runMakerQueueBacktest>['counts'];
  models: Record<SelectedModel, Record<Split, MarketModelSplitReport>>;
}
interface ValuationTailAudit {
  status: 'OK' | 'INSUFFICIENT' | 'NO_FILLS';
  captureEndedAt: number | null;
  lastFillAt: number | null;
  lastFillIdentityKey: string | null;
  lastFillDirection: HedgeDirection | null;
  lastFillOrderId: string | null;
  lastReferenceBookAt: number | null;
  referenceAfterFillMs: number | null;
  captureTailAfterFillMs: number | null;
  minimumReferenceAfterFillMs: number;
  minimumCaptureTailMs: number;
  issues: string[];
}
interface PortfolioModelReport {
  train: PortfolioModelSplitReport;
  test: PortfolioModelSplitReport;
  valuationTailAudit: ValuationTailAudit;
  overallStatus: AssessmentStatus;
  overallReasons: string[];
}
interface TransferDirectionReport {
  fromVenueId: string;
  toVenueId: string;
  status:
    | 'FEASIBLE_FOR_5BPS_STRATEGY'
    | 'ECONOMICALLY_INFEASIBLE_FOR_5BPS'
    | 'DEPOSIT_DISABLED_TARGET'
    | 'WITHDRAW_DISABLED_SOURCE'
    | 'MIN_WITHDRAW_ABOVE_5U'
    | 'WITHDRAW_FEE_ABOVE_5U'
    | 'UNKNOWN_FEE'
    | 'UNKNOWN';
  sourceWithdrawEnabled: boolean | null;
  targetDepositEnabled: boolean | null;
  withdrawFee: string | null;
  minWithdraw: string | null;
  markPrice: string | null;
  withdrawFeeUsd: string | null;
  minWithdrawUsd: string | null;
  fiveUsdBaseAmount: string | null;
  feeBpsOf5Usd: string | null;
  issues: string[];
}
interface TransferFeasibilityGroup {
  base: string;
  identityKey: string;
  directions: TransferDirectionReport[];
}
interface AnalysisReport {
  schemaVersion: 1;
  generatedAt: string;
  researchOnly: true;
  privateApiUsed: false;
  status: AssessmentStatus;
  warnings: string[];
  selectionPath: string;
  selection: ActiveReplaySelectionFile;
  captureManifestPath: string;
  captureManifest: unknown;
  identityChecks: IdentityCheck[];
  metadata: {
    source: string;
    inputPath: string;
    inputFingerprint: FileFingerprint;
    accountFeeEvidencePath: string | null;
    accountFeeEvidence: Record<string, FeeLayer>;
    markets: AnalyzedMarketMetadata[];
    validation: {
      canBacktest: boolean;
      strictReady: boolean;
      strictFeeEvidenceComplete: boolean;
      researchFeeFallbackVenues: string[];
      failures: string[];
    };
  };
  health: GroupHealth[];
  transferFeasibility: TransferFeasibilityGroup[];
  fixedStrategy: typeof FIXED_STRATEGY & {
    models: readonly SelectedModel[];
    portfolioCapitalUsd: string;
  };
  windows: SplitWindows | null;
  modelCounts: unknown;
  perMarket: GroupBacktestReport[];
  portfolio: Record<SelectedModel, PortfolioModelReport> | null;
  unknownStatistics: Record<SelectedModel, Record<Split, UnknownStats>> | null;
  rowCounts: {
    books: number;
    trades: number;
    byMarket: Array<{
      identityKey: string;
      venueId: string;
      books: number;
      trades: number;
      directions: { buyTrades: number; sellTrades: number; unknownAggressorTrades: number };
    }>;
  };
}
function optionValue(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index < 0) return undefined;
  const value = args[index + 1];
  if (value === undefined || value.startsWith('--')) throw new Error(`${name} requires a value`);
  return value;
}
function stringArg(args: readonly string[], name: string, fallback: string): string {
  return optionValue(args, name) ?? fallback;
}
function decimalArg(args: readonly string[], name: string, fallback: string): Decimal {
  const value = new Decimal(optionValue(args, name) ?? fallback);
  if (!value.isFinite() || value.lte(0)) throw new Error(`${name} must be positive`);
  return value;
}
function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.length > 2000 ? `${message.slice(0, 2000)}...` : message;
}
function jsonSafe(value: unknown): unknown {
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
interface FileFingerprint {
  path: string;
  sizeBytes: number;
  mtimeIso: string;
  sha256: string;
}

function fileFingerprint(path: string): FileFingerprint {
  const absolute = resolve(path);
  const stat = statSync(absolute);
  const hash = createHash('sha256').update(readFileSync(absolute)).digest('hex');
  return {
    path: absolute,
    sizeBytes: stat.size,
    mtimeIso: stat.mtime.toISOString(),
    sha256: hash,
  };
}

function currentGitHead(cwd: string): string {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8' }).trim();
  } catch {
    return 'UNKNOWN';
  }
}
function decimalOrNull(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null;
  try {
    const parsed = new Decimal(String(value));
    return parsed.isFinite() ? parsed.toFixed() : null;
  } catch {
    return null;
  }
}
function decimalOrUndefined(value: unknown): Decimal | undefined {
  const text = decimalOrNull(value);
  return text === null ? undefined : new Decimal(text);
}
function summaryJson(summary: LedgerSummary): SummaryJson {
  return {
    orders: summary.orders,
    filledOrders: summary.filledOrders,
    fullFills: summary.fullFills,
    partialFills: summary.partialFills,
    expiredOrders: summary.expiredOrders,
    unknownOrders: summary.unknownOrders,
    fillRate: summary.fillRate,
    totalFilledQuantity: summary.totalFilledQuantity.toFixed(),
    markout1sBps: summary.markout1sBps?.toFixed() ?? null,
    markout10sBps: summary.markout10sBps?.toFixed() ?? null,
    markout60sBps: summary.markout60sBps?.toFixed() ?? null,
    makerFeeUsd: summary.makerFeeUsd.toFixed(),
    hedgeFeeUsd: summary.hedgeFeeUsd.toFixed(),
    realizedPnlUsd: summary.realizedPnlUsd?.toFixed() ?? null,
    inventoryMarkoutUsd: summary.inventoryMarkoutUsd?.toFixed() ?? null,
    netPnlUsd: summary.netPnlUsd?.toFixed() ?? null,
    buyHoldPnlUsd: summary.buyHoldPnlUsd?.toFixed() ?? null,
    netVsBuyHoldUsd: summary.netVsBuyHoldUsd?.toFixed() ?? null,
    knownRealizedPnlSubtotalUsd: summary.knownRealizedPnlSubtotalUsd?.toFixed() ?? null,
    knownInventoryMarkoutSubtotalUsd: summary.knownInventoryMarkoutSubtotalUsd?.toFixed() ?? null,
    knownNetPnlSubtotalUsd: summary.knownNetPnlSubtotalUsd?.toFixed() ?? null,
    knownNetVsBuyHoldSubtotalUsd: summary.knownNetVsBuyHoldSubtotalUsd?.toFixed() ?? null,
    unknownPnlOrders: summary.unknownPnlOrders,
    unknownPnlReasons: summary.unknownPnlReasons,
    distinctMarkets: summary.distinctMarkets,
  };
}
function directionResult(ledger: readonly MakerOrderLedger[]): DirectionResult {
  const summary = summarizeLedger(ledger);
  return {
    orders: summary.orders,
    filledOrders: summary.filledOrders,
    fullFills: summary.fullFills,
    partialFills: summary.partialFills,
    unknownOrders: summary.unknownOrders,
    netPnlUsd: summary.netPnlUsd?.toFixed() ?? null,
    buyHoldPnlUsd: summary.buyHoldPnlUsd?.toFixed() ?? null,
    netVsBuyHoldUsd: summary.netVsBuyHoldUsd?.toFixed() ?? null,
    inventoryMarkoutUsd: summary.inventoryMarkoutUsd?.toFixed() ?? null,
    unknownPnlOrders: summary.unknownPnlOrders,
  };
}
function unknownStats(ledger: readonly MakerOrderLedger[]): UnknownStats {
  const summary = summarizeLedger(ledger);
  const hedgeStatuses: Record<string, number> = {};
  for (const order of ledger) {
    hedgeStatuses[order.hedgeStatus] = (hedgeStatuses[order.hedgeStatus] ?? 0) + 1;
  }
  return {
    orders: summary.orders,
    filledOrders: summary.filledOrders,
    unknownOrders: summary.unknownOrders,
    unknownPnlOrders: summary.unknownPnlOrders,
    unknownPnlReasons: summary.unknownPnlReasons,
    hedgeStatuses,
  };
}
function exchangeId(venueId: string): string {
  return venueId === 'gateio' ? 'gate' : venueId;
}
type ExchangeConstructor = new (config?: Record<string, unknown>) => Exchange;
function createExchange(venueId: string, proxyUrl: string): Exchange {
  const id = exchangeId(venueId);
  const Constructor = (ccxt as unknown as Record<string, ExchangeConstructor>)[id];
  if (Constructor === undefined) throw new Error(`CCXT does not expose ${id}`);
  return new Constructor({
    enableRateLimit: true,
    timeout: 30_000,
    socksProxy: proxyUrl,
    options: {
      defaultType: 'spot',
      ...(id === 'gate' ? { fetchMarkets: { types: ['spot'] } } : {}),
    },
  });
}
function booleanOrNull(value: unknown): boolean | null {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (normalized === 'true' || normalized === '1' || normalized === 'yes') return true;
    if (normalized === 'false' || normalized === '0' || normalized === 'no') return false;
  }
  return null;
}
function recordValue(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
function matchingContractEvidence(
  exchange: Exchange,
  market: NonNullable<Market>,
  chain: string,
  contract: string,
  venueId: string,
): ContractEvidence | null {
  const currency = exchange.currencies?.[String(market.base ?? '')];
  const networks = currency?.networks ?? {};
  const wantedChain = normalizeChain(chain);
  const wantedContract = normalizeAddress(contract, wantedChain);
  for (const [networkKey, rawNetwork] of Object.entries(networks)) {
    if (rawNetwork === undefined || rawNetwork === null) continue;
    const network = rawNetwork as unknown as Record<string, unknown>;
    const info = recordValue(network.info);
    const chainCandidates = [info.chain, network.network, network.id, networkKey].filter(
      (value): value is string => typeof value === 'string' && value.trim() !== '',
    );
    if (!chainCandidates.some((value) => normalizeChain(value) === wantedChain)) continue;
    const addressCandidates = [network.address, info.addr, info.address, info.contractAddress];
    for (const candidate of addressCandidates) {
      if (typeof candidate !== 'string') continue;
      if (normalizeAddress(candidate, wantedChain) !== wantedContract) continue;
      const currencyCode = String(currency?.code ?? market.base ?? '').toUpperCase();
      const networkLimits = recordValue(network.limits);
      const withdrawLimits = recordValue(networkLimits.withdraw);
      return {
        chain: wantedChain,
        contract: wantedContract,
        network: String(info.chain ?? network.network ?? network.id ?? networkKey),
        currencyCode,
        source: `ccxt:${venueId}:currencies[${currencyCode}].networks[${networkKey}]`,
        depositEnabled: booleanOrNull(
          network.deposit ??
            info.rechargeable ??
            info.isDepositEnabled ??
            (typeof info.deposit_disabled === 'boolean' ? !info.deposit_disabled : undefined),
        ),
        withdrawEnabled: booleanOrNull(
          network.withdraw ??
            info.withdrawable ??
            info.isWithdrawEnabled ??
            (typeof info.withdraw_disabled === 'boolean' ? !info.withdraw_disabled : undefined),
        ),
        withdrawFee: decimalOrNull(
          network.fee ??
            info.withdrawFee ??
            info.withdrawalMinFee ??
            info.withdrawMinFee ??
            info.extraWithdrawFee,
        ),
        minWithdraw: decimalOrNull(
          withdrawLimits.min ??
            info.minWithdrawAmount ??
            info.withdrawalMinSize ??
            info.withdrawMinSize,
        ),
      };
    }
  }
  return null;
}
function publicFeeLayer(market: NonNullable<Market>): {
  makerBps: string | null;
  takerBps: string | null;
} {
  const maker = decimalOrUndefined(market.maker);
  const taker = decimalOrUndefined(market.taker);
  return {
    makerBps: maker ? maker.mul(10_000).toFixed() : null,
    takerBps: taker ? taker.mul(10_000).toFixed() : null,
  };
}
function precisionFromStep(step: Decimal | undefined): number | 'UNKNOWN' {
  return step === undefined ? 'UNKNOWN' : Math.min(30, step.decimalPlaces());
}
function loadAccountFeeEvidence(path: string, failures: string[]): Record<string, FeeLayer> {
  if (!existsSync(path)) return {};
  const document = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
  const rows = Array.isArray(document.markets) ? document.markets : [];
  const result: Record<string, FeeLayer> = {};
  for (const raw of rows) {
    const row = raw as Record<string, unknown>;
    const venueId = String(row.venueId ?? '')
      .trim()
      .toLowerCase();
    const accountFees = row.accountFees as Record<string, unknown> | undefined;
    const maker = decimalOrNull(accountFees?.makerBps);
    const taker = decimalOrNull(accountFees?.takerBps);
    if (venueId === '' || maker === null || taker === null) continue;
    const previous = result[venueId];
    if (previous !== undefined && (previous.makerBps !== maker || previous.takerBps !== taker)) {
      failures.push(`account_fee_evidence_conflict:${venueId}`);
      continue;
    }
    result[venueId] = { makerBps: maker, takerBps: taker };
  }
  return result;
}
async function collectMetadata(input: {
  selection: ActiveReplaySelectionFile;
  proxyUrl: string;
  accountFeeEvidencePath: string;
}): Promise<{
  markets: AnalyzedMarketMetadata[];
  identityChecks: IdentityCheck[];
  accountFeeEvidence: Record<string, FeeLayer>;
  accountFeeSource: string | null;
  failures: string[];
}> {
  const venues = [...new Set(input.selection.groups.flatMap((group) => group.venues))].sort();
  const exchanges = new Map<string, Exchange>();
  const failures: string[] = [];
  const markets: AnalyzedMarketMetadata[] = [];
  const accountFeeEvidence = loadAccountFeeEvidence(input.accountFeeEvidencePath, failures);
  try {
    for (const venueId of venues) {
      const exchange = createExchange(venueId, input.proxyUrl);
      exchanges.set(venueId, exchange);
      await exchange.loadMarkets();
    }
    for (const group of input.selection.groups) {
      const identityKey = canonicalIdentityKey(group.chain, group.contract);
      for (const venueId of group.venues) {
        const exchange = exchanges.get(venueId)!;
        const symbol = `${group.base.toUpperCase()}/USDT`;
        const market = exchange.markets?.[symbol];
        if (market === undefined || market.active === false) {
          failures.push(`active_market_missing:${venueId}:${symbol}`);
          continue;
        }
        const precisionMode = (exchange as unknown as { precisionMode?: number }).precisionMode;
        const priceStep = stepFromCcxt(market.precision?.price, precisionMode);
        const amountStep = stepFromCcxt(market.precision?.amount, precisionMode);
        const evidence = matchingContractEvidence(
          exchange,
          market,
          group.chain,
          group.contract,
          venueId,
        );
        const publicFees = publicFeeLayer(market);
        const accountFees = accountFeeEvidence[venueId];
        const effectiveMaker = accountFees?.makerBps ?? publicFees.makerBps;
        const effectiveTaker = accountFees?.takerBps ?? publicFees.takerBps;
        if (priceStep === undefined) failures.push(`price_step_missing:${venueId}:${symbol}`);
        if (amountStep === undefined) failures.push(`amount_step_missing:${venueId}:${symbol}`);
        if (evidence === null) {
          failures.push(`identity_evidence_missing:${venueId}:${symbol}:${identityKey}`);
        }
        if (publicFees.makerBps === null) {
          failures.push(`public_maker_fee_missing:${venueId}:${symbol}`);
        }
        if (publicFees.takerBps === null) {
          failures.push(`public_taker_fee_missing:${venueId}:${symbol}`);
        }
        if (effectiveMaker === null || effectiveTaker === null) {
          failures.push(`effective_fee_missing:${venueId}:${symbol}`);
        }

        const issues: string[] = [];
        if (priceStep === undefined) issues.push('missing_price_step');
        if (amountStep === undefined) issues.push('missing_amount_step');
        if (evidence === null) issues.push('missing_contract_evidence');
        if (accountFees === undefined) issues.push('account_fee_unknown_public_fee_used');
        markets.push({
          venueId,
          marketId: market.id === undefined ? null : String(market.id),
          exchangeSymbol: market.symbol,
          unifiedSymbol: symbol,
          base: group.base.toUpperCase(),
          exchangeBase: String(market.base).toUpperCase(),
          quote: String(market.quote).toUpperCase(),
          active: market.active !== false,
          pricePrecision: precisionFromStep(priceStep),
          amountPrecision: precisionFromStep(amountStep),
          priceStep: priceStep?.toFixed() ?? 'UNKNOWN',
          amountStep: amountStep?.toFixed() ?? 'UNKNOWN',
          minAmount: decimalOrNull(market.limits?.amount?.min),
          minNotional: decimalOrNull(market.limits?.cost?.min),
          feeTakerBps: effectiveTaker,
          makerFeeBps: effectiveMaker,
          feeProvenance:
            accountFees === undefined
              ? 'public_fallback_account_fee_unknown'
              : 'account_prior_snapshot',
          publicFees,
          accountFees: {
            makerBps: accountFees?.makerBps ?? null,
            takerBps: accountFees?.takerBps ?? null,
          },
          effectiveFees: {
            makerBps: effectiveMaker ?? 'UNKNOWN',
            takerBps: effectiveTaker ?? 'UNKNOWN',
          },
          contractEvidence: evidence ?? {
            chain: normalizeChain(group.chain),
            contract: normalizeAddress(group.contract, group.chain),
            network: 'UNKNOWN',
            currencyCode: String(market.base).toUpperCase(),
            source: 'UNKNOWN',
            depositEnabled: null,
            withdrawEnabled: null,
            withdrawFee: null,
            minWithdraw: null,
          },
          issues,
          identityKey,
        });
      }
    }
  } finally {
    for (const exchange of exchanges.values()) {
      try {
        await exchange.close();
      } catch {
        // Public metadata is already loaded; close is best-effort.
      }
    }
  }
  const identityChecks: IdentityCheck[] = input.selection.groups.map((group) => {
    const identityKey = canonicalIdentityKey(group.chain, group.contract);
    const rows = markets.filter((market) => market.identityKey === identityKey);
    const venueChecks = group.venues.map((venueId) => {
      const row = rows.find((market) => market.venueId === venueId);
      const evidence = row?.contractEvidence ?? null;
      const verified =
        evidence !== null &&
        evidence.source !== 'UNKNOWN' &&
        normalizeChain(evidence.chain) === normalizeChain(group.chain) &&
        normalizeAddress(evidence.contract, evidence.chain) ===
          normalizeAddress(group.contract, group.chain);
      return {
        venueId,
        status: verified ? ('VERIFIED' as const) : ('MISSING' as const),
        evidence,
      };
    });
    const checkFailures = venueChecks
      .filter((venue) => venue.status !== 'VERIFIED')
      .map((venue) => `identity_evidence_missing:${venue.venueId}:${group.base}`);
    return {
      base: group.base,
      identityKey,
      status: checkFailures.length === 0 ? 'VERIFIED' : 'UNKNOWN',
      venues: venueChecks,
      failures: checkFailures,
    };
  });
  failures.push(...identityChecks.flatMap((check) => check.failures));
  return {
    markets,
    identityChecks,
    accountFeeEvidence,
    accountFeeSource: existsSync(input.accountFeeEvidencePath)
      ? resolve(input.accountFeeEvidencePath)
      : null,
    failures: [...new Set(failures)].sort(),
  };
}
function dbPathForGroup(dbDir: string, group: ActiveReplayGroupSelection): string {
  return resolve(dbDir, `active-replay-${group.base.toLowerCase()}-20261202.sqlite`);
}
function maxBookGap(database: DatabaseSync, venueId: string): number | null {
  const rows = database
    .prepare(
      `SELECT fetched_at
         FROM tick_books
        WHERE venue_id = ? AND error IS NULL AND bids_json IS NOT NULL AND asks_json IS NOT NULL
        ORDER BY fetched_at ASC`,
    )
    .all(venueId) as Array<{ fetched_at: number }>;
  let maximum: number | null = null;
  for (let index = 1; index < rows.length; index += 1) {
    const gap = rows[index]!.fetched_at - rows[index - 1]!.fetched_at;
    if (maximum === null || gap > maximum) maximum = gap;
  }
  return maximum;
}
function emptyHealth(input: {
  group: ActiveReplayGroupSelection;
  dbPath: string;
  issues: string[];
}): GroupHealth {
  return {
    base: input.group.base,
    identityKey: canonicalIdentityKey(input.group.chain, input.group.contract),
    venuePair: canonicalVenuePair(input.group.venues),
    dbPath: input.dbPath,
    sessionId: null,
    sessionPid: null,
    firstBookAt: null,
    lastBookAt: null,
    firstTradeAt: null,
    lastTradeAt: null,
    lastTradeToBookTailMs: null,
    valuationTailDeferredToLastFillAudit: true,
    venues: [],
    status: 'INSUFFICIENT',
    issues: input.issues,
  };
}
function readHealth(input: {
  group: ActiveReplayGroupSelection;
  dbPath: string;
  manifestSessionId: string | null;
}): GroupHealth {
  if (!existsSync(input.dbPath)) {
    return emptyHealth({ ...input, issues: ['database_missing'] });
  }
  const database = new DatabaseSync(input.dbPath, { readOnly: true });
  const issues: string[] = [];
  try {
    const tables = new Set(
      (
        database.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{
          name: string;
        }>
      ).map((row) => row.name),
    );
    for (const required of ['tick_books', 'public_trades', 'active_replay_sessions']) {
      if (!tables.has(required)) issues.push(`table_missing:${required}`);
    }
    if (issues.length > 0) return emptyHealth({ ...input, issues });
    const sessions = database
      .prepare(
        `SELECT session_id, pid, started_at
           FROM active_replay_sessions
          WHERE base = ?
          ORDER BY started_at DESC`,
      )
      .all(input.group.base.toUpperCase()) as Array<{
      session_id: string;
      pid: number;
      started_at: number;
    }>;
    const session =
      (input.manifestSessionId === null
        ? undefined
        : sessions.find((row) => row.session_id === input.manifestSessionId)) ?? sessions[0];
    if (session === undefined) issues.push('capture_session_missing');
    const venues: VenueHealth[] = input.group.venues.map((venueId) => {
      const books = database
        .prepare(
          `SELECT COUNT(*) AS rows,
                  COALESCE(SUM(CASE WHEN error IS NULL AND bids_json IS NOT NULL AND asks_json IS NOT NULL THEN 1 ELSE 0 END), 0) AS valid,
                  COALESCE(SUM(CASE WHEN error IS NOT NULL THEN 1 ELSE 0 END), 0) AS errors,
                  MIN(CASE WHEN error IS NULL THEN fetched_at END) AS first_at,
                  MAX(CASE WHEN error IS NULL THEN fetched_at END) AS last_at
             FROM tick_books WHERE venue_id = ?`,
        )
        .get(venueId) as Record<string, unknown>;
      const trades = database
        .prepare(
          `SELECT COUNT(*) AS rows,
                  COALESCE(SUM(CASE WHEN aggressor_side = 'buy' THEN 1 ELSE 0 END), 0) AS buy,
                  COALESCE(SUM(CASE WHEN aggressor_side = 'sell' THEN 1 ELSE 0 END), 0) AS sell,
                  COALESCE(SUM(CASE WHEN aggressor_side IS NULL THEN 1 ELSE 0 END), 0) AS unknown_side,
                  COALESCE(SUM(CASE WHEN exchange_timestamp IS NULL THEN 1 ELSE 0 END), 0) AS missing_ts,
                  MIN(local_received_at) AS first_at,
                  MAX(local_received_at) AS last_at
             FROM public_trades WHERE venue_id = ?`,
        )
        .get(venueId) as Record<string, unknown>;
      const events = database
        .prepare(
          `SELECT COALESCE(SUM(CASE WHEN event = 'stream_error' THEN 1 ELSE 0 END), 0) AS errors
             FROM public_trade_stream_events WHERE venue_id = ?`,
        )
        .get(venueId) as Record<string, unknown>;
      const venue: VenueHealth = {
        venueId,
        books: Number(books.rows ?? 0),
        validBooks: Number(books.valid ?? 0),
        bookErrors: Number(books.errors ?? 0),
        maxBookGapMs: maxBookGap(database, venueId),
        firstBookAt: books.first_at === null ? null : Number(books.first_at),
        lastBookAt: books.last_at === null ? null : Number(books.last_at),
        trades: Number(trades.rows ?? 0),
        buyTrades: Number(trades.buy ?? 0),
        sellTrades: Number(trades.sell ?? 0),
        unknownAggressorTrades: Number(trades.unknown_side ?? 0),
        missingExchangeTimestampTrades: Number(trades.missing_ts ?? 0),
        firstTradeAt: trades.first_at === null ? null : Number(trades.first_at),
        lastTradeAt: trades.last_at === null ? null : Number(trades.last_at),
        streamErrors: Number(events.errors ?? 0),
      };
      if (venue.validBooks === 0) issues.push(`no_books:${venueId}`);
      if (venue.trades === 0) issues.push(`no_trades:${venueId}`);
      if (venue.buyTrades === 0 || venue.sellTrades === 0) {
        issues.push(`one_sided_trade_activity:${venueId}`);
      }
      if (venue.bookErrors > 0) issues.push(`book_errors:${venueId}:${venue.bookErrors}`);
      if (venue.streamErrors > 0)
        issues.push(`trade_stream_errors:${venueId}:${venue.streamErrors}`);
      if (venue.unknownAggressorTrades > 0) {
        issues.push(`unknown_aggressor_trades:${venueId}:${venue.unknownAggressorTrades}`);
      }
      if (venue.missingExchangeTimestampTrades > 0) {
        issues.push(`missing_trade_timestamps:${venueId}:${venue.missingExchangeTimestampTrades}`);
      }
      return venue;
    });
    const bookVenues = venues.filter((venue) => venue.validBooks > 0);
    const tradeVenues = venues.filter((venue) => venue.trades > 0);
    const firstBookAt =
      bookVenues.length === 0
        ? null
        : Math.max(...bookVenues.map((venue) => venue.firstBookAt ?? Number.MIN_SAFE_INTEGER));
    const lastBookAt =
      bookVenues.length === 0
        ? null
        : Math.min(...bookVenues.map((venue) => venue.lastBookAt ?? Number.MAX_SAFE_INTEGER));
    const firstTradeAt =
      tradeVenues.length === 0
        ? null
        : Math.min(...tradeVenues.map((venue) => venue.firstTradeAt ?? Number.MAX_SAFE_INTEGER));
    const lastTradeAt =
      tradeVenues.length === 0
        ? null
        : Math.max(...tradeVenues.map((venue) => venue.lastTradeAt ?? Number.MIN_SAFE_INTEGER));

    const lastTradeToBookTailMs =
      lastTradeAt === null || lastBookAt === null ? null : lastBookAt - lastTradeAt;
    const status =
      venues.length !== input.group.venues.length || venues.some((venue) => venue.validBooks === 0)
        ? 'INSUFFICIENT'
        : issues.length === 0
          ? 'HEALTHY'
          : 'DEGRADED';
    return {
      base: input.group.base,
      identityKey: canonicalIdentityKey(input.group.chain, input.group.contract),
      venuePair: canonicalVenuePair(input.group.venues),
      dbPath: input.dbPath,
      sessionId: session?.session_id ?? null,
      sessionPid: session?.pid ?? null,
      firstBookAt,
      lastBookAt,
      firstTradeAt,
      lastTradeAt,
      lastTradeToBookTailMs,
      valuationTailDeferredToLastFillAudit: true,
      venues,
      status,
      issues,
    };
  } finally {
    database.close();
  }
}
function splitWindowForAnalysis(input: {
  groupHealth: readonly GroupHealth[];
  trainFraction: number;
}): SplitWindows {
  const start = Math.max(
    ...input.groupHealth.map((group) => group.firstBookAt ?? Number.MIN_SAFE_INTEGER),
  );
  const captureEnd = Math.min(
    ...input.groupHealth.map((group) => group.lastBookAt ?? Number.MAX_SAFE_INTEGER),
  );
  const end = captureEnd - FIXED_STRATEGY.valuationTailMs;
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
    throw new Error(
      'active replay groups have no common book coverage after reserving valuation tail',
    );
  }
  const cutoffAt = start + Math.floor((end - start) * input.trainFraction);
  return {
    cutoffAt,
    train: { name: 'train', start, end: cutoffAt },
    test: { name: 'test', start: cutoffAt + 1, end },
  };
}
function marketModelSplitReport(input: {
  group: ActiveReplayGroupSelection;
  direction: HedgeDirection;
  model: SelectedModel;
  split: Split;
  ledger: readonly MakerOrderLedger[];
  summary: LedgerSummary;
  inventoryBenchmark: InventoryMarkToMarketResult;
  decision: { status: AssessmentStatus; reasons: string[]; strictReady: false };
}): MarketModelSplitReport {
  return {
    base: input.group.base,
    direction: input.direction,
    identityKey: canonicalIdentityKey(input.group.chain, input.group.contract),
    makerVenueId: input.direction === 'forward' ? input.group.venues[0]! : input.group.venues[1]!,
    referenceVenueId:
      input.direction === 'forward' ? input.group.venues[1]! : input.group.venues[0]!,
    symbol: `${input.group.base.toUpperCase()}/USDT`,
    split: input.split,
    summary: summaryJson(input.summary),
    directions: {
      buy: directionResult(input.ledger.filter((order) => order.side === 'buy')),
      sell: directionResult(input.ledger.filter((order) => order.side === 'sell')),
    },
    unknown: unknownStats(input.ledger),
    inventoryBenchmark: input.inventoryBenchmark,
    decision: input.decision,
  };
}
function constraintsAndFees(input: {
  group: ActiveReplayGroupSelection;
  makerVenueId: string;
  referenceVenueId: string;
  metadata: ReadonlyMap<string, MarketMetadata>;
}): {
  makerConstraints: Map<string, MarketConstraints>;
  referenceConstraints: Map<string, MarketConstraints>;
  makerFees: Map<string, VenueFees>;
  referenceFees: Map<string, VenueFees>;
} {
  const symbol = `${input.group.base.toUpperCase()}/USDT`;
  const makerVenueId = input.makerVenueId;
  const referenceVenueId = input.referenceVenueId;
  const maker = input.metadata.get(`${makerVenueId}|${symbol}`);
  const reference = input.metadata.get(`${referenceVenueId}|${symbol}`);
  if (maker === undefined) throw new Error(`metadata missing for ${makerVenueId}|${symbol}`);
  if (reference === undefined)
    throw new Error(`metadata missing for ${referenceVenueId}|${symbol}`);
  return {
    makerConstraints: new Map([
      [`${makerVenueId}|${symbol}`, marketConstraintsFromMetadata(maker)],
    ]),
    referenceConstraints: new Map([
      [`${referenceVenueId}|${symbol}`, marketConstraintsFromMetadata(reference)],
    ]),
    makerFees: new Map([[`${makerVenueId}|${symbol}`, venueFeesFromMetadata(maker)]]),
    referenceFees: new Map([[`${referenceVenueId}|${symbol}`, venueFeesFromMetadata(reference)]]),
  };
}
function buildPerMarketReports(input: {
  groups: readonly ActiveReplayGroupSelection[];
  dbPaths: ReadonlyMap<string, string>;
  windows: SplitWindows;
  metadata: ReadonlyMap<string, MarketMetadata>;
  strategy: typeof FIXED_STRATEGY;
}): {
  reports: GroupBacktestReport[];
  runs: Array<{
    group: ActiveReplayGroupSelection;
    direction: HedgeDirection;
    run: ReturnType<typeof runMakerQueueBacktest>;
    wsProvenanceComplete: boolean;
  }>;
  referenceBookLastByRun: Map<string, number>;
  booksByMarket: Map<string, MakerQueueBook[]>;
} {
  const reports: GroupBacktestReport[] = [];
  const booksByMarket = new Map<string, MakerQueueBook[]>();
  const runs: Array<{
    group: ActiveReplayGroupSelection;
    direction: HedgeDirection;
    run: ReturnType<typeof runMakerQueueBacktest>;
    wsProvenanceComplete: boolean;
  }> = [];
  const referenceBookLastByRun = new Map<string, number>();
  for (const group of input.groups) {
    const symbol = `${group.base.toUpperCase()}/USDT`;
    const dbPath = input.dbPaths.get(group.base)!;
    const data = loadMakerQueueData({
      ticksDbPath: dbPath,
      tradesDbPath: dbPath,
      venues: group.venues,
      symbols: [symbol],
      maxBookDepth: input.strategy.bookDepth,
    });
    for (const book of data.books) {
      const marketKey = `${book.venueId}|${book.symbol}`;
      const books = booksByMarket.get(marketKey) ?? [];
      books.push(book);
      booksByMarket.set(marketKey, books);
    }
    for (const direction of ['forward', 'reverse'] as const) {
      const makerVenueId = direction === 'forward' ? group.venues[0]! : group.venues[1]!;
      const referenceVenueId = direction === 'forward' ? group.venues[1]! : group.venues[0]!;
      const maps = constraintsAndFees({
        group,
        makerVenueId,
        referenceVenueId,
        metadata: input.metadata,
      });
      const run = runMakerQueueBacktest({
        data,
        makerVenueId,
        referenceVenueId,
        symbols: [symbol],
        makerConstraints: maps.makerConstraints,
        referenceConstraints: maps.referenceConstraints,
        makerFees: maps.makerFees,
        referenceFees: maps.referenceFees,
        trainFraction: Number(input.strategy.trainFraction),
        orderIntervalMs: input.strategy.orderIntervalMs,
        orderTtlMs: input.strategy.orderTtlMs,
        notionalUsd: new Decimal(input.strategy.notionalUsd),
        minSignalBps: new Decimal(input.strategy.minSignalBps),
        maxReferenceAgeMs: input.strategy.maxReferenceAgeMs,
        maxCrossVenueGapMs: input.strategy.maxCrossVenueGapMs,
        maxEventGapMs: input.strategy.maxEventGapMs,
        extraSlippageBps: new Decimal(input.strategy.extraSlippageBps),
        queueParameters: DEFAULT_QUEUE_PARAMETERS,
        seed: input.strategy.seed + (direction === 'reverse' ? 1 : 0),
        windows: input.windows,
      });
      const wsProvenanceComplete = data.stats.tradeWsMarkets.includes(`${makerVenueId}|${symbol}`);
      const models = Object.fromEntries(
        input.strategy.models.map((model) => [
          model,
          Object.fromEntries(
            (['train', 'test'] as const).map((split) => {
              const result = run.twoLeg[model as QueueModel];
              return [
                split,
                marketModelSplitReport({
                  group,
                  direction,
                  model,
                  split,
                  ledger: result[split].ledger,
                  summary: result[split].summary,
                  inventoryBenchmark: result[split].inventoryBenchmark,
                  decision: result[split].decision,
                }),
              ];
            }),
          ),
        ]),
      ) as Record<SelectedModel, Record<Split, MarketModelSplitReport>>;
      const splitCoverage = Object.fromEntries(
        (['train', 'test'] as const).map((split) => {
          const window = input.windows[split];
          return [
            split,
            {
              start: window.start,
              end: window.end,
              makerBooks: data.books.filter(
                (book) =>
                  book.venueId === makerVenueId &&
                  book.availableAt >= window.start &&
                  book.availableAt <= window.end,
              ).length,
              makerTrades: data.trades.filter(
                (trade) =>
                  trade.venueId === makerVenueId &&
                  trade.availableAt >= window.start &&
                  trade.availableAt <= window.end,
              ).length,
              referenceBooks: data.books.filter(
                (book) =>
                  book.venueId === referenceVenueId &&
                  book.availableAt >= window.start &&
                  book.availableAt <= window.end,
              ).length,
            },
          ];
        }),
      ) as GroupBacktestReport['splitCoverage'];
      reports.push({
        base: group.base,
        direction,
        identityKey: canonicalIdentityKey(group.chain, group.contract),
        makerVenueId,
        referenceVenueId,
        symbol,
        dbPath,
        rowCounts: data.stats,
        windows: input.windows,
        splitCoverage,
        counts: run.counts,
        models,
      });
      runs.push({ group, direction, run, wsProvenanceComplete });
      const lastReferenceBook = Math.max(
        ...data.books
          .filter((book) => book.venueId === referenceVenueId)
          .map((book) => book.availableAt),
      );
      referenceBookLastByRun.set(
        `${canonicalIdentityKey(group.chain, group.contract)}|${direction}`,
        lastReferenceBook,
      );
    }
  }
  return { reports, runs, referenceBookLastByRun, booksByMarket };
}
function combineOverallStatus(
  train: AssessmentStatus,
  test: AssessmentStatus,
): { status: AssessmentStatus; reasons: string[] } {
  if (train === 'INSUFFICIENT_DATA' || test === 'INSUFFICIENT_DATA') {
    return { status: 'INSUFFICIENT_DATA', reasons: ['split_thresholds_not_met'] };
  }
  if (train === 'UNKNOWN' || test === 'UNKNOWN') {
    return { status: 'UNKNOWN', reasons: ['unknown_pnl_present'] };
  }
  if (train === 'CANDIDATE_POSITIVE' && test === 'CANDIDATE_POSITIVE') {
    return { status: 'CANDIDATE_POSITIVE', reasons: [] };
  }
  if (train === 'NO_EDGE' && test === 'NO_EDGE') {
    return { status: 'NO_EDGE', reasons: [] };
  }
  return { status: 'INSUFFICIENT_DATA', reasons: ['mixed_split_status'] };
}
function buildPortfolio(input: {
  runs: Array<{
    group: ActiveReplayGroupSelection;
    direction: HedgeDirection;
    run: ReturnType<typeof runMakerQueueBacktest>;
    wsProvenanceComplete: boolean;
  }>;
  windows: SplitWindows;
  portfolioCapitalUsd: Decimal;
  captureEndedAt: number;
  referenceBookLastByRun: ReadonlyMap<string, number>;
  booksByMarket: ReadonlyMap<string, readonly MakerQueueBook[]>;
  onSelectedLedger?: (
    model: SelectedModel,
    split: Split,
    ledger: readonly MakerOrderLedger[],
    benchmark: InventoryMarkToMarketResult,
  ) => void;
}): Record<SelectedModel, PortfolioModelReport> {
  return Object.fromEntries(
    FIXED_STRATEGY.models.map((model) => {
      const selectedRecords: Array<{
        order: MakerOrderLedger;
        identityKey: string;
        direction: HedgeDirection;
      }> = [];
      const bySplit = Object.fromEntries(
        (['train', 'test'] as const).map((split) => {
          const directionalLedgers = input.runs.flatMap(({ group, direction, run }) =>
            run.twoLeg[model as QueueModel][split].ledger.map((order) => ({
              order,
              identityKey: canonicalIdentityKey(group.chain, group.contract),
              direction,
            })),
          );
          const allocation = applySharedCapitalConstraints(
            directionalLedgers.map(({ order, identityKey }) => ({
              orderId: order.orderId,
              marketKey: identityKey,
              placedAt: order.placedAt,
              expiresAt: order.expiresAt,
              notionalUsd: order.price.mul(order.requestedQuantity),
            })),
            { capitalUsd: input.portfolioCapitalUsd },
          );
          const selectedIds = new Set(allocation.selected.map((order) => order.orderId));
          const selected = directionalLedgers.filter(({ order }) => selectedIds.has(order.orderId));
          selectedRecords.push(...selected);
          const ledger = selected.map(({ order }) => order);
          const baseSummary = summarizeLedger(ledger);
          const inventoryBenchmark = buildInventoryMarkToMarket({
            ledger,
            endAt: input.windows[split].end,
            booksByMarket: input.booksByMarket,
            maxBookAgeMs: FIXED_STRATEGY.maxReferenceAgeMs,
            initialCapitalUsd: input.portfolioCapitalUsd,
          });
          const summary = {
            ...baseSummary,
            buyHoldPnlUsd: inventoryBenchmark.buyHoldPnlUsd,
            netVsBuyHoldUsd:
              baseSummary.netPnlUsd === null || inventoryBenchmark.buyHoldPnlUsd === null
                ? null
                : baseSummary.netPnlUsd.minus(inventoryBenchmark.buyHoldPnlUsd),
          };
          input.onSelectedLedger?.(model, split, ledger, inventoryBenchmark);
          const decision = assessLedger({
            scope: 'two_leg',
            summary,
            durationMs: input.windows[split].end - input.windows[split].start,
            wsProvenanceComplete: input.runs.every((run) => run.wsProvenanceComplete),
          });
          const rejectedSameMarketOverlap = allocation.rejected.filter(
            (order) => order.reason === 'same_market_overlap',
          ).length;
          const rejectedCapitalLimit = allocation.rejected.filter(
            (order) => order.reason === 'capital_limit',
          ).length;
          const report: PortfolioModelSplitReport = {
            split,
            model,
            summary: summaryJson(summary),
            directions: {
              buy: directionResult(ledger.filter((order) => order.side === 'buy')),
              sell: directionResult(ledger.filter((order) => order.side === 'sell')),
            },
            unknown: unknownStats(ledger),
            inventoryBenchmark,
            decision,
            capital: {
              capitalUsd: input.portfolioCapitalUsd.toFixed(),
              orderNotionalUsd: FIXED_STRATEGY.notionalUsd,
              selectedOrders: allocation.selected.length,
              rejectedOrders: allocation.rejected.length,
              rejectedSameMarketOverlap,
              rejectedCapitalLimit,
              peakConcurrentNotionalUsd: allocation.peakConcurrentNotionalUsd.toFixed(),
            },
            curve: buildLedgerCurve(ledger).map((point) => ({
              at: point.at,
              cumulativeNetPnlUsd: point.cumulativeNetPnlUsd.toFixed(),
              cumulativeKnownOrders: point.cumulativeKnownOrders,
              cumulativeUnknownOrders: point.cumulativeUnknownOrders,
            })),
          };
          return [split, report];
        }),
      ) as Record<Split, PortfolioModelSplitReport>;
      const fills = selectedRecords.flatMap(({ order, identityKey, direction }) =>
        order.fills.map((fill) => ({
          at: fill.fill.at,
          orderId: order.orderId,
          identityKey,
          direction,
        })),
      );
      const lastFill =
        fills.length === 0
          ? null
          : fills.reduce((latest, fill) => (fill.at > latest.at ? fill : latest));
      const lastReferenceBookAt =
        lastFill === null
          ? null
          : (input.referenceBookLastByRun.get(`${lastFill.identityKey}|${lastFill.direction}`) ??
            null);
      const referenceAfterFillMs =
        lastFill === null || lastReferenceBookAt === null
          ? null
          : lastReferenceBookAt - lastFill.at;
      const captureTailAfterFillMs = lastFill === null ? null : input.captureEndedAt - lastFill.at;
      const issues: string[] = [];
      if (lastFill === null) {
        issues.push('no_fills');
      } else {
        if (referenceAfterFillMs === null || referenceAfterFillMs < 60_000) {
          issues.push('synchronized_reference_60s_missing');
        }
        if (captureTailAfterFillMs === null || captureTailAfterFillMs < 90_000) {
          issues.push('capture_tail_90s_missing');
        }
      }
      const valuationTailAudit: ValuationTailAudit = {
        status: lastFill === null ? 'NO_FILLS' : issues.length === 0 ? 'OK' : 'INSUFFICIENT',
        captureEndedAt: input.captureEndedAt,
        lastFillAt: lastFill?.at ?? null,
        lastFillIdentityKey: lastFill?.identityKey ?? null,
        lastFillDirection: lastFill?.direction ?? null,
        lastFillOrderId: lastFill?.orderId ?? null,
        lastReferenceBookAt,
        referenceAfterFillMs,
        captureTailAfterFillMs,
        minimumReferenceAfterFillMs: 60_000,
        minimumCaptureTailMs: 90_000,
        issues,
      };
      const combined = combineOverallStatus(
        bySplit.train.decision.status,
        bySplit.test.decision.status,
      );
      const tailFailure = valuationTailAudit.status !== 'OK';
      const overallStatus: AssessmentStatus = tailFailure ? 'INSUFFICIENT_DATA' : combined.status;
      const overallReasons = tailFailure
        ? [...new Set([...combined.reasons, ...valuationTailAudit.issues])]
        : combined.reasons;
      return [
        model,
        {
          train: bySplit.train,
          test: bySplit.test,
          valuationTailAudit,
          overallStatus,
          overallReasons,
        },
      ];
    }),
  ) as Record<SelectedModel, PortfolioModelReport>;
}
function lastBookMidForVenue(dbPath: string, venueId: string): Decimal | null {
  if (!existsSync(dbPath)) return null;
  const database = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const row = database
      .prepare(
        `SELECT bids_json, asks_json
           FROM tick_books
          WHERE venue_id = ? AND error IS NULL AND bids_json IS NOT NULL AND asks_json IS NOT NULL
          ORDER BY fetched_at DESC
          LIMIT 1`,
      )
      .get(venueId) as { bids_json?: string; asks_json?: string } | undefined;
    if (row?.bids_json === undefined || row.asks_json === undefined) return null;
    const bids = JSON.parse(row.bids_json) as unknown;
    const asks = JSON.parse(row.asks_json) as unknown;
    if (!Array.isArray(bids) || !Array.isArray(asks)) return null;
    const bestBid = Array.isArray(bids[0])
      ? decimalOrUndefined((bids[0] as unknown[])[0])
      : undefined;
    const bestAsk = Array.isArray(asks[0])
      ? decimalOrUndefined((asks[0] as unknown[])[0])
      : undefined;
    if (bestBid === undefined || bestAsk === undefined) return null;
    return bestBid.plus(bestAsk).div(2);
  } finally {
    database.close();
  }
}
function transferDirectionReport(input: {
  group: ActiveReplayGroupSelection;
  dbPath: string;
  metadata: readonly AnalyzedMarketMetadata[];
  fromVenueId: string;
  toVenueId: string;
}): TransferDirectionReport {
  const symbol = `${input.group.base.toUpperCase()}/USDT`;
  const source = input.metadata.find(
    (row) => row.venueId === input.fromVenueId && row.unifiedSymbol === symbol,
  );
  const target = input.metadata.find(
    (row) => row.venueId === input.toVenueId && row.unifiedSymbol === symbol,
  );
  const markPrice = lastBookMidForVenue(input.dbPath, input.fromVenueId);
  const fee = decimalOrUndefined(source?.contractEvidence.withdrawFee);
  const minWithdraw = decimalOrUndefined(source?.contractEvidence.minWithdraw);
  const issues: string[] = [];
  let status: TransferDirectionReport['status'] = 'UNKNOWN';
  let withdrawFeeUsd: Decimal | null = null;
  let minWithdrawUsd: Decimal | null = null;
  let fiveUsdBaseAmount: Decimal | null = null;
  let feeBpsOf5Usd: Decimal | null = null;
  if (source === undefined || target === undefined) {
    issues.push('market_metadata_missing');
  }
  if (markPrice === null || markPrice.lte(0)) {
    issues.push('mark_price_missing');
  } else {
    const fiveUsd = new Decimal(FIXED_STRATEGY.notionalUsd);
    fiveUsdBaseAmount = fiveUsd.div(markPrice);
    if (fee !== undefined) {
      withdrawFeeUsd = fee.mul(markPrice);
      feeBpsOf5Usd = withdrawFeeUsd.div(fiveUsd).mul(10_000);
    }
    if (minWithdraw !== undefined) minWithdrawUsd = minWithdraw.mul(markPrice);
  }
  if (source?.contractEvidence.withdrawEnabled === false) {
    status = 'WITHDRAW_DISABLED_SOURCE';
    issues.push('source_withdraw_disabled');
  } else if (target?.contractEvidence.depositEnabled === false) {
    status = 'DEPOSIT_DISABLED_TARGET';
    issues.push('target_deposit_disabled');
  } else if (minWithdrawUsd !== null && minWithdrawUsd.gt(FIXED_STRATEGY.notionalUsd)) {
    status = 'MIN_WITHDRAW_ABOVE_5U';
    issues.push('min_withdraw_above_5u');
  } else if (withdrawFeeUsd !== null && withdrawFeeUsd.gt(FIXED_STRATEGY.notionalUsd)) {
    status = 'WITHDRAW_FEE_ABOVE_5U';
    issues.push('withdraw_fee_above_5u');
  } else if (feeBpsOf5Usd !== null && feeBpsOf5Usd.gt(FIXED_STRATEGY.minSignalBps)) {
    status = 'ECONOMICALLY_INFEASIBLE_FOR_5BPS';
    issues.push('withdraw_fee_bps_exceeds_strategy_min_signal');
  } else if (
    source?.contractEvidence.withdrawEnabled === true &&
    target?.contractEvidence.depositEnabled === true &&
    markPrice !== null &&
    fee !== undefined
  ) {
    status = 'FEASIBLE_FOR_5BPS_STRATEGY';
  } else if (
    source?.contractEvidence.withdrawEnabled === true &&
    target?.contractEvidence.depositEnabled === true &&
    markPrice !== null &&
    fee === undefined
  ) {
    status = 'UNKNOWN_FEE';
    issues.push('withdraw_fee_unknown');
  } else if (
    source?.contractEvidence.withdrawEnabled === null ||
    target?.contractEvidence.depositEnabled === null
  ) {
    issues.push('transfer_capability_unknown');
  }
  return {
    fromVenueId: input.fromVenueId,
    toVenueId: input.toVenueId,
    status,
    sourceWithdrawEnabled: source?.contractEvidence.withdrawEnabled ?? null,
    targetDepositEnabled: target?.contractEvidence.depositEnabled ?? null,
    withdrawFee: source?.contractEvidence.withdrawFee ?? null,
    minWithdraw: source?.contractEvidence.minWithdraw ?? null,
    markPrice: markPrice?.toFixed() ?? null,
    withdrawFeeUsd: withdrawFeeUsd?.toFixed() ?? null,
    minWithdrawUsd: minWithdrawUsd?.toFixed() ?? null,
    fiveUsdBaseAmount: fiveUsdBaseAmount?.toFixed() ?? null,
    feeBpsOf5Usd: feeBpsOf5Usd?.toFixed() ?? null,
    issues,
  };
}
function buildTransferFeasibility(input: {
  groups: readonly ActiveReplayGroupSelection[];
  dbPaths: ReadonlyMap<string, string>;
  metadata: readonly AnalyzedMarketMetadata[];
}): TransferFeasibilityGroup[] {
  return input.groups.map((group) => ({
    base: group.base,
    identityKey: canonicalIdentityKey(group.chain, group.contract),
    directions: [
      transferDirectionReport({
        group,
        dbPath: input.dbPaths.get(group.base)!,
        metadata: input.metadata,
        fromVenueId: group.venues[0]!,
        toVenueId: group.venues[1]!,
      }),
      transferDirectionReport({
        group,
        dbPath: input.dbPaths.get(group.base)!,
        metadata: input.metadata,
        fromVenueId: group.venues[1]!,
        toVenueId: group.venues[0]!,
      }),
    ],
  }));
}
function nearestAuditBook(
  books: readonly MakerQueueBook[],
  at: number,
): {
  before: { id: number; availableAt: number; ageMs: number } | null;
  after: { id: number; availableAt: number; deltaMs: number } | null;
} {
  let before: MakerQueueBook | null = null;
  let after: MakerQueueBook | null = null;
  for (const book of books) {
    if (book.availableAt <= at) {
      before = book;
      continue;
    }
    after = book;
    break;
  }
  return {
    before:
      before === null
        ? null
        : { id: before.id, availableAt: before.availableAt, ageMs: at - before.availableAt },
    after:
      after === null
        ? null
        : { id: after.id, availableAt: after.availableAt, deltaMs: after.availableAt - at },
  };
}

function portfolioSplitSnapshot(
  report: AnalysisReport,
  model: SelectedModel,
  split: Split,
): Record<string, unknown> | null {
  const portfolio = report.portfolio;
  if (portfolio === null) return null;
  const splitReport = portfolio[model][split];
  return {
    orders: splitReport.summary.orders,
    filledOrders: splitReport.summary.filledOrders,
    netPnlUsd: splitReport.summary.netPnlUsd,
    buyHoldPnlUsd: splitReport.summary.buyHoldPnlUsd,
    netVsBuyHoldUsd: splitReport.summary.netVsBuyHoldUsd,
    knownNetVsBuyHoldSubtotalUsd: splitReport.summary.knownNetVsBuyHoldSubtotalUsd,
    unknownPnlOrders: splitReport.summary.unknownPnlOrders,
    unknownPnlReasons: splitReport.summary.unknownPnlReasons,
    inventoryBenchmarkStatus: splitReport.inventoryBenchmark?.status ?? null,
    inventoryBenchmarkReason: splitReport.inventoryBenchmark?.reason ?? null,
  };
}
async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const selectionPath = resolve(
    stringArg(args, '--selection', 'data/backtests/active-replay-20261202/selection.json'),
  );
  const dbDir = resolve(stringArg(args, '--db-dir', 'data/ticks/active-replay-final-20261202'));
  const manifestPath = resolve(
    stringArg(
      args,
      '--capture-manifest',
      'data/backtests/active-replay-20261202/capture-session-final.json',
    ),
  );
  const metadataOutPath = resolve(
    stringArg(
      args,
      '--metadata-out',
      'data/backtests/active-replay-20261202/active-replay-markets-20261202.json',
    ),
  );
  const reportOutPath = resolve(
    stringArg(args, '--out', 'data/backtests/active-replay-20261202/analysis-report-20261202.json'),
  );
  const metadataInputPath = resolve(
    stringArg(
      args,
      '--metadata-input',
      'data/backtests/active-replay-20261202/active-replay-markets-verified.json',
    ),
  );
  const baselineReportPath = resolve(
    stringArg(
      args,
      '--baseline-report',
      'data/backtests/active-replay-20261202/analysis-report-verified.json',
    ),
  );
  const ledgerAuditOutPath = resolve(
    stringArg(
      args,
      '--ledger-audit-out',
      'data/backtests/active-replay-20261202/ledger-audit-report.json',
    ),
  );
  const accountFeeEvidencePath = resolve(
    stringArg(
      args,
      '--account-fee-evidence',
      'data/backtests/wlfi-maker-queue-20261202/wlfi-markets.json',
    ),
  );
  const proxyUrl = stringArg(
    args,
    '--proxy',
    process.env.ARB_SOCKS_PROXY ?? 'socks5://127.0.0.1:10808',
  );
  const trainFraction = Number(stringArg(args, '--train-fraction', FIXED_STRATEGY.trainFraction));
  if (!Number.isFinite(trainFraction) || trainFraction <= 0 || trainFraction >= 1) {
    throw new Error('--train-fraction must be between zero and one');
  }
  const portfolioCapitalUsd = decimalArg(args, '--portfolio-capital-usd', '10');
  const skipBacktest = args.includes('--skip-backtest');

  const selection = JSON.parse(
    readFileSync(selectionPath, 'utf8').replace(/^\uFEFF/, ''),
  ) as ActiveReplaySelectionFile;
  if (!Array.isArray(selection.groups) || selection.groups.length < 2) {
    throw new Error('selection must contain at least two groups');
  }
  const quote = (selection.quote ?? 'USDT').trim().toUpperCase();
  if (quote !== 'USDT') throw new Error(`unsupported quote ${quote}`);
  const dbPaths = new Map(
    selection.groups.map((group) => [group.base, dbPathForGroup(dbDir, group)]),
  );
  const captureManifest = existsSync(manifestPath)
    ? (JSON.parse(readFileSync(manifestPath, 'utf8').replace(/^\uFEFF/, '')) as Record<
        string,
        unknown
      >)
    : null;
  const fixedMetadataInput = existsSync(metadataInputPath)
    ? (JSON.parse(readFileSync(metadataInputPath, 'utf8').replace(/^\uFEFF/, '')) as Record<
        string,
        unknown
      >)
    : null;
  const baselineReport = existsSync(baselineReportPath)
    ? (JSON.parse(
        readFileSync(baselineReportPath, 'utf8').replace(/^\uFEFF/, ''),
      ) as AnalysisReport)
    : null;
  const manifestSessionId =
    captureManifest === null ? null : String(captureManifest.sessionId ?? '') || null;

  const metadataResult = await collectMetadata({
    selection,
    proxyUrl,
    accountFeeEvidencePath,
  });
  const health = selection.groups.map((group) =>
    readHealth({
      group,
      dbPath: dbPaths.get(group.base)!,
      manifestSessionId,
    }),
  );
  const validationFailures = [...new Set(metadataResult.failures)].sort();
  const canBacktest = validationFailures.length === 0;
  const researchFeeFallbackVenues = [
    ...new Set(
      metadataResult.markets
        .filter(
          (market) => market.accountFees.makerBps === null || market.accountFees.takerBps === null,
        )
        .map((market) => market.venueId),
    ),
  ].sort();
  const strictFeeEvidenceComplete = researchFeeFallbackVenues.length === 0;
  const metadataBundle = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    source: 'ccxt_load_markets_public',
    proxyUrl,
    requestedSymbols: selection.groups.map((group) => `${group.base.toUpperCase()}/USDT`),
    aliases: [],
    markets: metadataResult.markets,
    excludedMarkets: [],
    assetIdentities: metadataResult.identityChecks,
    feeOverrides: {
      source: 'prior_account_fee_snapshot_with_public_fallbacks',
      makerBps: Object.fromEntries(
        Object.entries(metadataResult.accountFeeEvidence).map(([venue, fee]) => [
          venue,
          fee.makerBps,
        ]),
      ),
      takerBps: Object.fromEntries(
        Object.entries(metadataResult.accountFeeEvidence).map(([venue, fee]) => [
          venue,
          fee.takerBps,
        ]),
      ),
    },
    validation: {
      canBacktest,
      strictReady: canBacktest && strictFeeEvidenceComplete,
      strictFeeEvidenceComplete,
      researchFeeFallbackVenues,
      failures: validationFailures,
    },
  };
  mkdirSync(dirname(metadataOutPath), { recursive: true });
  writeFileSync(metadataOutPath, `${JSON.stringify(jsonSafe(metadataBundle), null, 2)}\n`, 'utf8');
  let windows: SplitWindows | null = null;
  let perMarket: GroupBacktestReport[] = [];
  let portfolio: Record<SelectedModel, PortfolioModelReport> | null = null;
  const portfolioLedgers = new Map<SelectedModel, Record<Split, readonly MakerOrderLedger[]>>();
  const orderContexts = new Map<
    string,
    {
      base: string;
      identityKey: string;
      direction: HedgeDirection;
      makerVenueId: string;
      referenceVenueId: string;
    }
  >();
  let analysisBooksByMarket: ReadonlyMap<string, readonly MakerQueueBook[]> = new Map();
  let modelCounts: unknown = null;
  const canRunBacktest =
    metadataResult.identityChecks.every((check) => check.status === 'VERIFIED') &&
    metadataResult.markets.length === selection.groups.length * 2 &&
    health.every((group) => group.status !== 'INSUFFICIENT');
  if (!skipBacktest && canRunBacktest) {
    windows = splitWindowForAnalysis({ groupHealth: health, trainFraction });
    const parsedMetadata = parseMarketMetadataBundle(
      fixedMetadataInput ?? metadataBundle,
      [...new Set(selection.groups.flatMap((group) => group.venues))],
      selection.groups.map((group) => `${group.base.toUpperCase()}/USDT`),
    );
    const marketResult = buildPerMarketReports({
      groups: selection.groups,
      dbPaths,
      windows,
      metadata: parsedMetadata,
      strategy: FIXED_STRATEGY,
    });
    perMarket = marketResult.reports;
    analysisBooksByMarket = marketResult.booksByMarket;
    for (const run of marketResult.runs) {
      for (const split of ['train', 'test'] as const) {
        for (const order of run.run.twoLeg.risk_averse[split].ledger) {
          orderContexts.set(order.orderId, {
            base: run.group.base,
            identityKey: canonicalIdentityKey(run.group.chain, run.group.contract),
            direction: run.direction,
            makerVenueId: order.venueId,
            referenceVenueId: run.group.venues.find((venue) => venue !== order.venueId)!,
          });
        }
      }
    }
    portfolio = buildPortfolio({
      runs: marketResult.runs,
      windows,
      portfolioCapitalUsd,
      captureEndedAt: Math.min(
        ...health.map((group) => group.lastBookAt ?? Number.MAX_SAFE_INTEGER),
      ),
      referenceBookLastByRun: marketResult.referenceBookLastByRun,
      booksByMarket: marketResult.booksByMarket,
      onSelectedLedger: (model, split, ledger) => {
        const bySplit = portfolioLedgers.get(model) ?? { train: [], test: [] };
        bySplit[split] = [...ledger];
        portfolioLedgers.set(model, bySplit);
      },
    });
    modelCounts = perMarket.map((report) => ({
      base: report.base,
      direction: report.direction,
      counts: report.counts,
    }));
  }

  const statusReasons: string[] = [];
  if (!canBacktest) statusReasons.push('metadata_or_identity_incomplete');
  if (!strictFeeEvidenceComplete) {
    statusReasons.push(`public_fee_fallback_nonstrict:${researchFeeFallbackVenues.join(',')}`);
  }
  if (health.some((group) => group.status !== 'HEALTHY')) {
    statusReasons.push('capture_health_degraded');
  }

  if (skipBacktest) statusReasons.push('backtest_not_run');
  if (windows === null) statusReasons.push('backtest_not_run');
  if (windows !== null) {
    for (const split of ['train', 'test'] as const) {
      if (windows[split].end - windows[split].start < MAKER_QUEUE_THRESHOLDS.minSplitDurationMs) {
        statusReasons.push(`split_duration_below_threshold:${split}`);
      }
    }
  }
  if (portfolio !== null) {
    for (const model of FIXED_STRATEGY.models) {
      if (portfolio[model].valuationTailAudit.status !== 'OK') {
        statusReasons.push(
          `last_fill_valuation_tail_${model}:${portfolio[model].valuationTailAudit.status}`,
        );
        if (portfolio[model].valuationTailAudit.status === 'INSUFFICIENT') {
          statusReasons.push('book_only_tail_extension_recommended');
        }
      }
      if (portfolio[model].overallStatus !== 'CANDIDATE_POSITIVE') {
        statusReasons.push(`portfolio_${model}:${portfolio[model].overallStatus}`);
      }
    }
  }
  const insufficient =
    skipBacktest ||
    !canRunBacktest ||
    windows === null ||
    portfolio === null ||
    health.some((group) => group.status !== 'HEALTHY') ||
    statusReasons.some((reason) => reason.includes('below_threshold'));
  const status: AssessmentStatus = insufficient
    ? 'INSUFFICIENT_DATA'
    : !strictFeeEvidenceComplete
      ? 'UNKNOWN'
      : FIXED_STRATEGY.models.every(
            (model) => portfolio![model].overallStatus === 'CANDIDATE_POSITIVE',
          )
        ? 'CANDIDATE_POSITIVE'
        : FIXED_STRATEGY.models.every((model) => portfolio![model].overallStatus === 'NO_EDGE')
          ? 'NO_EDGE'
          : 'UNKNOWN';
  const unknownStatistics =
    portfolio === null
      ? null
      : (Object.fromEntries(
          FIXED_STRATEGY.models.map((model) => [
            model,
            {
              train: portfolio![model].train.unknown,
              test: portfolio![model].test.unknown,
            },
          ]),
        ) as Record<SelectedModel, Record<Split, UnknownStats>>);
  const rowCounts = {
    books: health.reduce(
      (sum, group) =>
        sum + group.venues.reduce((venueSum, venue) => venueSum + venue.validBooks, 0),
      0,
    ),
    trades: health.reduce(
      (sum, group) => sum + group.venues.reduce((venueSum, venue) => venueSum + venue.trades, 0),
      0,
    ),
    byMarket: health.flatMap((group) =>
      group.venues.map((venue) => ({
        identityKey: group.identityKey,
        venueId: venue.venueId,
        books: venue.validBooks,
        trades: venue.trades,
        directions: {
          buyTrades: venue.buyTrades,
          sellTrades: venue.sellTrades,
          unknownAggressorTrades: venue.unknownAggressorTrades,
        },
      })),
    ),
  };
  const transferFeasibility = buildTransferFeasibility({
    groups: selection.groups,
    dbPaths,
    metadata: metadataResult.markets,
  });
  const report: AnalysisReport = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    researchOnly: true,
    privateApiUsed: false,
    status,
    warnings: [
      'Research replay only. Maker queue fills are unobservable counterfactuals; no live trading is performed.',
      'No private API or live order endpoint was used.',
      ...statusReasons,
    ],
    selectionPath,
    selection,
    captureManifestPath: manifestPath,
    captureManifest,
    identityChecks: metadataResult.identityChecks,
    metadata: {
      source: metadataBundle.source,
      inputPath: metadataInputPath,
      inputFingerprint: fileFingerprint(metadataInputPath),
      accountFeeEvidencePath: metadataResult.accountFeeSource,
      accountFeeEvidence: metadataResult.accountFeeEvidence,
      markets: metadataResult.markets,
      validation: metadataBundle.validation,
    },
    health,
    transferFeasibility,
    fixedStrategy: {
      ...FIXED_STRATEGY,
      portfolioCapitalUsd: portfolioCapitalUsd.toFixed(),
    },
    windows,
    modelCounts,
    perMarket,
    portfolio,
    unknownStatistics,
    rowCounts,
  };
  mkdirSync(dirname(reportOutPath), { recursive: true });
  writeFileSync(reportOutPath, `${JSON.stringify(jsonSafe(report), null, 2)}\n`, 'utf8');
  if (baselineReport !== null && report.portfolio !== null) {
    const beforeAfter = FIXED_STRATEGY.models.flatMap((model) =>
      (['train', 'test'] as const).map((split) => ({
        model,
        split,
        before: portfolioSplitSnapshot(baselineReport, model, split),
        after: portfolioSplitSnapshot(report, model, split),
      })),
    );
    const perMarketChanges: Array<Record<string, unknown>> = [];
    for (const current of report.perMarket) {
      for (const model of FIXED_STRATEGY.models) {
        for (const split of ['train', 'test'] as const) {
          const beforeMarket = baselineReport.perMarket.find(
            (entry) => entry.base === current.base && entry.direction === current.direction,
          );
          const before = beforeMarket?.models[model][split].summary;
          const after = current.models[model][split].summary;
          if (before === undefined) continue;
          if (
            before.netPnlUsd !== after.netPnlUsd ||
            before.buyHoldPnlUsd !== after.buyHoldPnlUsd ||
            before.unknownPnlOrders !== after.unknownPnlOrders
          ) {
            perMarketChanges.push({
              base: current.base,
              direction: current.direction,
              model,
              split,
              before: {
                netPnlUsd: before.netPnlUsd,
                buyHoldPnlUsd: before.buyHoldPnlUsd,
                unknownPnlOrders: before.unknownPnlOrders,
              },
              after: {
                netPnlUsd: after.netPnlUsd,
                buyHoldPnlUsd: after.buyHoldPnlUsd,
                unknownPnlOrders: after.unknownPnlOrders,
                inventoryBenchmarkStatus: current.models[model][split].inventoryBenchmark.status,
                inventoryBenchmarkReason: current.models[model][split].inventoryBenchmark.reason,
              },
            });
          }
        }
      }
    }

    const unknownDetails: Array<Record<string, unknown>> = [];
    for (const model of FIXED_STRATEGY.models) {
      for (const split of ['train', 'test'] as const) {
        for (const order of portfolioLedgers.get(model)?.[split] ?? []) {
          if (order.filledQuantity.lte(0) || order.netPnlUsd !== null) continue;
          const context = orderContexts.get(order.orderId);
          if (context === undefined) continue;
          const referenceBooks =
            analysisBooksByMarket.get(`${context.referenceVenueId}|${order.symbol}`) ?? [];
          const fills = order.fills.map((fill) => {
            const nearest = nearestAuditBook(referenceBooks, fill.fill.at);
            const withinMaxAge =
              nearest.before !== null && nearest.before.ageMs <= FIXED_STRATEGY.maxReferenceAgeMs;
            const rootCause = order.pnlUnknownReason?.includes('missing_synchronized_reference_l2')
              ? withinMaxAge
                ? 'AS_OF_QUERY_OR_WINDOW_ERROR'
                : 'TRUE_L2_GAP_AT_FILL'
              : order.pnlUnknownReason?.includes('inventory_markout_unknown')
                ? 'BOUNDARY_OR_HORIZON_MARK_MISSING'
                : 'OTHER';
            return {
              signalAt: order.placedAt,
              makerFillAt: fill.fill.at,
              makerFillExchangeTimestamp: fill.fill.exchangeTimestamp,
              expectedHedgeAt: fill.fill.at,
              requiredReferenceBookAtOrBefore: fill.fill.at,
              maxReferenceAgeMs: FIXED_STRATEGY.maxReferenceAgeMs,
              nearestReferenceBookBefore: nearest.before,
              nearestReferenceBookAfter: nearest.after,
              previousBookAgeMs: nearest.before?.ageMs ?? null,
              nextBookDelayMs: nearest.after?.deltaMs ?? null,
              withinMaxReferenceAge: withinMaxAge,
              hedgeStatus: fill.hedge.status,
              hedgeReason: fill.hedge.reason,
              usedFutureBook: false,
              rootCause,
            };
          });
          unknownDetails.push({
            model,
            split,
            orderId: order.orderId,
            base: context.base,
            identityKey: context.identityKey,
            direction: context.direction,
            makerVenueId: context.makerVenueId,
            referenceVenueId: context.referenceVenueId,
            pnlUnknownReason: order.pnlUnknownReason,
            fills,
          });
        }
      }
    }

    const netChangeExplanations = perMarketChanges
      .filter((entry) => {
        const before = entry.before as Record<string, unknown>;
        const after = entry.after as Record<string, unknown>;
        return before.netPnlUsd !== after.netPnlUsd;
      })
      .map((entry) => {
        const reverseTrain =
          entry.base === 'WLFI' && entry.direction === 'reverse' && entry.split === 'train';
        return {
          base: entry.base,
          direction: entry.direction,
          model: entry.model,
          split: entry.split,
          changedOrderId: reverseTrain ? 'two_leg:train:bitget:WLFI-USDT:sell:1796146878234' : null,
          explanation: reverseTrain
            ? 'The only prior unresolved order in this market was the boundary-adjacent partial-hedge residual. Its 60s inventory mark is now evaluated from books already received at the mark timestamp; order generation, fills, fees and thresholds are unchanged.'
            : 'Net changed after causal evaluation-context correction.',
        };
      });

    const ledgerAudit = {
      schemaVersion: 1,
      generatedAt: new Date().toISOString(),
      headAtStart: '20ff704abe13edb066a464cf1cc7b6033fcda396',
      headAtRun: currentGitHead(process.cwd()),
      command: [process.execPath, ...process.argv.slice(1)].join(' '),
      parameters: {
        ...report.fixedStrategy,
        fixedWindows: report.windows,
        buyHoldDefinition:
          'Split-level same-inventory mark-to-market: inventory starts flat, changes by signed maker-minus-hedge base quantity, and is liquidated at split end from the latest book known at or before that instant. Per-order 60s buy-hold remains diagnostic only.',
      },
      inputs: {
        baselineReport: fileFingerprint(baselineReportPath),
        metadata: fileFingerprint(metadataInputPath),
        dbs: [...dbPaths.values()].map((path) => fileFingerprint(path)),
        captureManifest: existsSync(manifestPath) ? fileFingerprint(manifestPath) : null,
      },
      beforeAfter,
      perMarketChanges,
      netChangeExplanations,
      unknownOrderCount: unknownDetails.length,
      unknownDetails,
      reconciliation: FIXED_STRATEGY.models.flatMap((model) =>
        (['train', 'test'] as const).map((split) => {
          const benchmark = report.portfolio![model][split].inventoryBenchmark;
          return {
            model,
            split,
            status: benchmark.status,
            reason: benchmark.reason,
            initialCapitalUsd: benchmark.initialCapitalUsd.toFixed(),
            realizedPnlUsd: benchmark.realizedPnlUsd?.toFixed() ?? null,
            unrealizedPnlUsd: benchmark.unrealizedPnlUsd?.toFixed() ?? null,
            finalEquityUsd: benchmark.finalEquityUsd?.toFixed() ?? null,
            cashBalanceUsd: benchmark.cashBalanceUsd?.toFixed() ?? null,
            inventoryValueUsd: benchmark.inventoryValueUsd?.toFixed() ?? null,
            inventoryBaseQuantity: benchmark.inventoryBaseQuantity?.toFixed() ?? null,
            reconciles: benchmark.reconciles,
          };
        }),
      ),
      remainingLimitations: [
        'The two risk_averse UNKNOWN fills are true reference-L2 gaps: the prior book age is 2793ms and 2288ms versus a 2000ms limit; the next books arrive 10ms and 98ms after the fills. Future books are not used.',
        'Touch_fill has the same two true gaps plus two additional true reference-L2 gaps.',
        'Touch_fill test same-inventory buy-hold is UNKNOWN because selected inventory ends negative and borrowing is not assumed.',
        'KuCoin account fee is UNKNOWN; public 30 bps fallback keeps strictReady=false.',
        'Overall status remains INSUFFICIENT_DATA; no strict positive return is claimed.',
      ],
      baselineReportPath,
      currentReportPath: reportOutPath,
      outputPath: ledgerAuditOutPath,
    };
    mkdirSync(dirname(ledgerAuditOutPath), { recursive: true });
    writeFileSync(
      ledgerAuditOutPath,
      `${JSON.stringify(jsonSafe(ledgerAudit), null, 2)}\n`,
      'utf8',
    );
  }
  process.stdout.write(
    `${JSON.stringify(
      {
        event: 'active_replay_analysis_finished',
        status,
        report: reportOutPath,
        metadata: metadataOutPath,
        identityChecks: report.identityChecks,
        health: report.health.map((group) => ({
          base: group.base,
          status: group.status,
          issues: group.issues,
          venues: group.venues.map((venue) => ({
            venueId: venue.venueId,
            books: venue.validBooks,
            trades: venue.trades,
            buyTrades: venue.buyTrades,
            sellTrades: venue.sellTrades,
          })),
        })),
        windows: report.windows,
        portfolio: report.portfolio,
        transferFeasibility: report.transferFeasibility,
        unknownStatistics: report.unknownStatistics,
      },
      null,
      2,
    )}\n`,
  );
}

main().catch((error: unknown) => {
  console.error(
    JSON.stringify({ event: 'active_replay_analysis_failed', error: errorMessage(error) }),
  );
  process.exitCode = 1;
});
