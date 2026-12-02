import { commonAmountStep, Decimal, floorToStep } from '@arb/core';

const TEN_THOUSAND = new Decimal(10_000);
const ZERO = new Decimal(0);
const ONE = new Decimal(1);

export interface BasisLevel {
  price: Decimal;
  amount: Decimal;
}

export interface BasisBook {
  at: number;
  bids: BasisLevel[];
  asks: BasisLevel[];
}

export type BasisSide = 'carry' | 'reverse';
export type BasisLeg = 'spot_buy' | 'spot_sell' | 'perp_buy' | 'perp_sell';
export type BasisExitReason = 'convergence' | 'stop_loss' | 'max_hold' | 'end_of_data';

export interface BasisMarketSpec {
  spotAmountStep: Decimal;
  spotMinAmount: Decimal;
  spotMinCostUsd: Decimal;
  perpAmountStep: Decimal;
  perpMinAmount: Decimal;
  perpMinCostUsd: Decimal | null;
  perpContractSize: Decimal;
  spotTakerBps: Decimal;
  perpTakerBps: Decimal;
}

export interface BasisLegExecution {
  leg: BasisLeg;
  baseAmount: Decimal;
  contracts: Decimal | null;
  quoteAmount: Decimal;
  feeUsd: Decimal;
  cashDelta: Decimal;
  spotBaseDelta: Decimal;
  perpBaseDelta: Decimal;
  levelsConsumed: number;
  averagePrice: Decimal;
}

export type BasisExecutionResult =
  { ok: true; execution: BasisLegExecution } | { ok: false; reason: string };

export interface BasisLedger {
  usdt: Decimal;
  spotBase: Decimal;
  perpBase: Decimal;
  feesUsd: Decimal;
  minimumUsdt: Decimal;
  minimumSpotBase: Decimal;
  minimumPerpBase: Decimal;
}

export interface OpenBasisPosition {
  side: BasisSide;
  baseQty: Decimal;
  contracts: Decimal;
  openedAt: number;
  entryCashDelta: Decimal;
  entryFeesUsd: Decimal;
  entrySpotQuote: Decimal;
  entryPerpQuote: Decimal;
  entrySpotPrice: Decimal;
  entryPerpPrice: Decimal;
  entryBasisBps: Decimal;
  entryNotionalUsd: Decimal;
  startingSpotBase: Decimal;
  startingPerpBase: Decimal;
  entryLegs: BasisLegExecution[];
}

export interface ClosedBasisTrade {
  side: BasisSide;
  baseQty: Decimal;
  contracts: Decimal;
  openedAt: number;
  closedAt: number;
  holdMs: number;
  entrySpotPrice: Decimal;
  entryPerpPrice: Decimal;
  exitSpotPrice: Decimal;
  exitPerpPrice: Decimal;
  entrySpotQuote: Decimal;
  entryPerpQuote: Decimal;
  exitSpotQuote: Decimal;
  exitPerpQuote: Decimal;
  entryBasisBps: Decimal;
  exitBasisBps: Decimal;
  grossPnlUsd: Decimal;
  feesUsd: Decimal;
  netPnlUsd: Decimal;
  returnBps: Decimal;
  exitReason: BasisExitReason;
  legs: BasisLegExecution[];
}

export interface BasisStrategyParams {
  entryBps: Decimal;
  exitBps: Decimal;
  stopLossBps: Decimal;
  maxHoldMs: number;
  targetNotionalUsd: Decimal;
}

export interface BasisEquityPoint {
  at: number;
  kind: 'initial' | 'mark' | 'trade';
  equityUsd: Decimal;
  drawdownUsd: Decimal;
  drawdownBps: Decimal;
  status: 'OK' | 'UNKNOWN';
  reason: string | null;
}

export interface DrawdownResult {
  maxDrawdownUsd: Decimal;
  maxDrawdownBps: Decimal;
  peakEquityUsd: Decimal;
}

export interface BasisUnknownEvent {
  at: number;
  reason: string;
}

export interface BasisReplayResult {
  startAt: number;
  endAt: number;
  durationMs: number;
  trades: ClosedBasisTrade[];
  equityCurve: BasisEquityPoint[];
  initialEquityUsd: Decimal | null;
  finalEquityUsd: Decimal | null;
  strategyPnlUsd: Decimal | null;
  maxDrawdownUsd: Decimal;
  maxDrawdownBps: Decimal;
  directionCounts: Record<BasisSide, number>;
  entrySignalCount: number;
  entryAttempts: number;
  rejectionReasons: Record<string, number>;
  maxObservedEntryBps: Decimal | null;
  unknownEventCount: number;
  unknownEvents: BasisUnknownEvent[];
  minimumUsdt: Decimal;
  minimumSpotBase: Decimal;
  minimumPerpBase: Decimal;
  terminalLiquidationComplete: boolean;
  terminalOpenPosition: boolean;
  totalFeesUsd: Decimal;
  totalGrossPnlUsd: Decimal;
  finalLedger: BasisLedger;
}

export interface BasisBuyHoldResult {
  initialEquityUsd: Decimal | null;
  finalEquityUsd: Decimal | null;
  pnlUsd: Decimal | null;
  maxDrawdownUsd: Decimal;
  maxDrawdownBps: Decimal;
  equityCurve: BasisEquityPoint[];
  unknownEventCount: number;
  complete: boolean;
}

function incrementReason(reasons: Record<string, number>, reason: string): void {
  reasons[reason] = (reasons[reason] ?? 0) + 1;
}

function requirePositiveDecimal(value: Decimal, label: string): void {
  if (!value.isFinite() || value.lte(0)) throw new Error(`${label} must be positive and finite`);
}

function failureReason(result: { ok: boolean }): string {
  return (result as { reason?: string }).reason ?? 'unknown_failure';
}

function executionOf(result: BasisExecutionResult): BasisLegExecution {
  if (!result.ok) throw new Error(failureReason(result));
  return (result as { ok: true; execution: BasisLegExecution }).execution;
}

export function validateBasisMarketSpec(spec: BasisMarketSpec): string[] {
  const reasons: string[] = [];
  const positive: Array<[string, Decimal]> = [
    ['spotAmountStep', spec.spotAmountStep],
    ['perpAmountStep', spec.perpAmountStep],
    ['perpContractSize', spec.perpContractSize],
  ];
  for (const [label, value] of positive) {
    if (!value.isFinite() || value.lte(0)) reasons.push(`${label}_invalid`);
  }
  const nonNegative: Array<[string, Decimal]> = [
    ['spotMinAmount', spec.spotMinAmount],
    ['spotMinCostUsd', spec.spotMinCostUsd],
    ['perpMinAmount', spec.perpMinAmount],
    ['spotTakerBps', spec.spotTakerBps],
    ['perpTakerBps', spec.perpTakerBps],
  ];
  if (spec.perpMinCostUsd !== null) nonNegative.push(['perpMinCostUsd', spec.perpMinCostUsd]);
  for (const [label, value] of nonNegative) {
    if (!value.isFinite() || value.lt(0)) reasons.push(`${label}_invalid`);
  }
  return reasons;
}

export function parseBasisLevels(raw: string, side: 'bids' | 'asks'): BasisLevel[] {
  const parsed = JSON.parse(raw) as unknown;
  if (!Array.isArray(parsed)) throw new Error(`${side}_json must be an array`);
  const levels = parsed.map((entry) => {
    if (!Array.isArray(entry) || entry.length < 2) throw new Error(`${side}_json invalid level`);
    const price = new Decimal(String(entry[0]));
    const amount = new Decimal(String(entry[1]));
    if (!price.isFinite() || price.lte(0) || !amount.isFinite() || amount.lte(0)) {
      throw new Error(`${side}_json non-positive level`);
    }
    return { price, amount };
  });
  levels.sort((left, right) =>
    side === 'bids' ? right.price.comparedTo(left.price) : left.price.comparedTo(right.price),
  );
  return levels;
}

export function bookAtOrBefore(
  books: readonly BasisBook[],
  at: number,
  maxAgeMs: number,
): BasisBook | null {
  let low = 0;
  let high = books.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (books[middle]!.at <= at) low = middle + 1;
    else high = middle;
  }
  const book = low > 0 ? books[low - 1] : undefined;
  return book && at >= book.at && at - book.at <= maxAgeMs ? book : null;
}

export function bookAtOrAfter(
  books: readonly BasisBook[],
  at: number,
  maxWaitMs: number,
): BasisBook | null {
  let low = 0;
  let high = books.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (books[middle]!.at < at) low = middle + 1;
    else high = middle;
  }
  const book = books[low];
  return book && book.at >= at && book.at - at <= maxWaitMs ? book : null;
}

export type BasisPairFailure =
  | 'spot_book_missing'
  | 'perp_book_missing'
  | 'book_skew_exceeded'
  | 'spot_book_crossed'
  | 'perp_book_crossed';

export function selectBasisPair(
  spotBooks: readonly BasisBook[],
  perpBooks: readonly BasisBook[],
  at: number,
  maxAgeMs: number,
  maxSkewMs: number,
):
  | { ok: true; spot: BasisBook; perp: BasisBook; gapMs: number }
  | { ok: false; reason: BasisPairFailure } {
  const spot = bookAtOrBefore(spotBooks, at, maxAgeMs);
  if (!spot) return { ok: false, reason: 'spot_book_missing' };
  const perp = bookAtOrBefore(perpBooks, at, maxAgeMs);
  if (!perp) return { ok: false, reason: 'perp_book_missing' };
  if (
    spot.bids[0] !== undefined &&
    spot.asks[0] !== undefined &&
    spot.bids[0].price.gte(spot.asks[0].price)
  ) {
    return { ok: false, reason: 'spot_book_crossed' };
  }
  if (
    perp.bids[0] !== undefined &&
    perp.asks[0] !== undefined &&
    perp.bids[0].price.gte(perp.asks[0].price)
  ) {
    return { ok: false, reason: 'perp_book_crossed' };
  }
  const gapMs = Math.abs(spot.at - perp.at);
  if (gapMs > maxSkewMs) return { ok: false, reason: 'book_skew_exceeded' };
  return { ok: true, spot, perp, gapMs };
}

export function matchedBaseStep(spec: BasisMarketSpec): Decimal {
  return commonAmountStep(spec.spotAmountStep, spec.perpContractSize.mul(spec.perpAmountStep));
}

export function planMatchedBaseQuantity(input: {
  targetNotionalUsd: Decimal;
  referencePrice: Decimal;
  spec: BasisMarketSpec;
}): Decimal | null {
  requirePositiveDecimal(input.targetNotionalUsd, 'targetNotionalUsd');
  requirePositiveDecimal(input.referencePrice, 'referencePrice');
  const targetBase = input.targetNotionalUsd.div(input.referencePrice);
  const quantity = floorToStep(targetBase, matchedBaseStep(input.spec));
  return quantity.gt(0) ? quantity : null;
}

export interface SpotWalkResult {
  ok: boolean;
  baseAmount: Decimal;
  quoteAmount: Decimal;
  levelsConsumed: number;
}

export function walkSpotBuyAsks(
  asks: readonly BasisLevel[],
  requestedBase: Decimal,
): SpotWalkResult {
  requirePositiveDecimal(requestedBase, 'requestedBase');
  let remaining = requestedBase;
  let baseAmount = ZERO;
  let quoteAmount = ZERO;
  let levelsConsumed = 0;
  for (const level of asks) {
    if (remaining.lte(0)) break;
    const take = Decimal.min(remaining, level.amount);
    if (take.lte(0)) continue;
    remaining = remaining.minus(take);
    baseAmount = baseAmount.plus(take);
    quoteAmount = quoteAmount.plus(take.mul(level.price));
    levelsConsumed += 1;
  }
  return { ok: remaining.lte(0), baseAmount, quoteAmount, levelsConsumed };
}

export function walkSpotSellBids(
  bids: readonly BasisLevel[],
  requestedBase: Decimal,
): SpotWalkResult {
  requirePositiveDecimal(requestedBase, 'requestedBase');
  let remaining = requestedBase;
  let baseAmount = ZERO;
  let quoteAmount = ZERO;
  let levelsConsumed = 0;
  for (const level of bids) {
    if (remaining.lte(0)) break;
    const take = Decimal.min(remaining, level.amount);
    if (take.lte(0)) continue;
    remaining = remaining.minus(take);
    baseAmount = baseAmount.plus(take);
    quoteAmount = quoteAmount.plus(take.mul(level.price));
    levelsConsumed += 1;
  }
  return { ok: remaining.lte(0), baseAmount, quoteAmount, levelsConsumed };
}

export interface PerpWalkResult {
  ok: boolean;
  contracts: Decimal;
  baseAmount: Decimal;
  quoteAmount: Decimal;
  levelsConsumed: number;
}

export function walkPerpSellBids(
  bids: readonly BasisLevel[],
  requestedContracts: Decimal,
  contractSize: Decimal,
): PerpWalkResult {
  requirePositiveDecimal(requestedContracts, 'requestedContracts');
  requirePositiveDecimal(contractSize, 'contractSize');
  let remaining = requestedContracts;
  let contracts = ZERO;
  let quoteAmount = ZERO;
  let levelsConsumed = 0;
  for (const level of bids) {
    if (remaining.lte(0)) break;
    const take = Decimal.min(remaining, level.amount);
    if (take.lte(0)) continue;
    remaining = remaining.minus(take);
    contracts = contracts.plus(take);
    quoteAmount = quoteAmount.plus(take.mul(contractSize).mul(level.price));
    levelsConsumed += 1;
  }
  return {
    ok: remaining.lte(0),
    contracts,
    baseAmount: contracts.mul(contractSize),
    quoteAmount,
    levelsConsumed,
  };
}

export function walkPerpBuyAsks(
  asks: readonly BasisLevel[],
  requestedContracts: Decimal,
  contractSize: Decimal,
): PerpWalkResult {
  requirePositiveDecimal(requestedContracts, 'requestedContracts');
  requirePositiveDecimal(contractSize, 'contractSize');
  let remaining = requestedContracts;
  let contracts = ZERO;
  let quoteAmount = ZERO;
  let levelsConsumed = 0;
  for (const level of asks) {
    if (remaining.lte(0)) break;
    const take = Decimal.min(remaining, level.amount);
    if (take.lte(0)) continue;
    remaining = remaining.minus(take);
    contracts = contracts.plus(take);
    quoteAmount = quoteAmount.plus(take.mul(contractSize).mul(level.price));
    levelsConsumed += 1;
  }
  return {
    ok: remaining.lte(0),
    contracts,
    baseAmount: contracts.mul(contractSize),
    quoteAmount,
    levelsConsumed,
  };
}
function isAligned(value: Decimal, step: Decimal): boolean {
  return step.gt(0) && value.div(step).isInteger();
}

export function executeBasisLeg(input: {
  leg: BasisLeg;
  baseAmount: Decimal;
  book: BasisBook;
  spec: BasisMarketSpec;
}): BasisExecutionResult {
  requirePositiveDecimal(input.baseAmount, 'baseAmount');
  const isSpot = input.leg === 'spot_buy' || input.leg === 'spot_sell';
  const isBuy = input.leg === 'spot_buy' || input.leg === 'perp_buy';
  const feeBps = isSpot ? input.spec.spotTakerBps : input.spec.perpTakerBps;
  let baseAmount: Decimal;
  let contracts: Decimal | null = null;
  let quoteAmount: Decimal;
  let levelsConsumed: number;

  if (isSpot) {
    if (!isAligned(input.baseAmount, input.spec.spotAmountStep)) {
      return { ok: false, reason: 'spot_amount_step' };
    }
    const walk = isBuy
      ? walkSpotBuyAsks(input.book.asks, input.baseAmount)
      : walkSpotSellBids(input.book.bids, input.baseAmount);
    if (!walk.ok) return { ok: false, reason: 'spot_depth' };
    if (walk.baseAmount.lt(input.spec.spotMinAmount)) {
      return { ok: false, reason: 'spot_min_amount' };
    }
    if (walk.quoteAmount.lt(input.spec.spotMinCostUsd)) {
      return { ok: false, reason: 'spot_min_cost' };
    }
    baseAmount = walk.baseAmount;
    quoteAmount = walk.quoteAmount;
    levelsConsumed = walk.levelsConsumed;
  } else {
    contracts = input.baseAmount.div(input.spec.perpContractSize);
    if (!isAligned(contracts, input.spec.perpAmountStep)) {
      return { ok: false, reason: 'perp_amount_step' };
    }
    const walk = isBuy
      ? walkPerpBuyAsks(input.book.asks, contracts, input.spec.perpContractSize)
      : walkPerpSellBids(input.book.bids, contracts, input.spec.perpContractSize);
    if (!walk.ok) return { ok: false, reason: 'perp_depth' };
    if (walk.contracts.lt(input.spec.perpMinAmount)) {
      return { ok: false, reason: 'perp_min_amount' };
    }
    if (input.spec.perpMinCostUsd !== null && walk.quoteAmount.lt(input.spec.perpMinCostUsd)) {
      return { ok: false, reason: 'perp_min_cost' };
    }
    baseAmount = walk.baseAmount;
    quoteAmount = walk.quoteAmount;
    levelsConsumed = walk.levelsConsumed;
  }

  const feeUsd = quoteAmount.mul(feeBps).div(TEN_THOUSAND);
  const cashDelta = isBuy ? quoteAmount.plus(feeUsd).neg() : quoteAmount.minus(feeUsd);
  const signedBase = isBuy ? baseAmount : baseAmount.neg();
  return {
    ok: true,
    execution: {
      leg: input.leg,
      baseAmount,
      contracts,
      quoteAmount,
      feeUsd,
      cashDelta,
      spotBaseDelta: isSpot ? signedBase : ZERO,
      perpBaseDelta: isSpot ? ZERO : signedBase,
      levelsConsumed,
      averagePrice: quoteAmount.div(baseAmount),
    },
  };
}

export function createBasisLedger(input: {
  usdt: Decimal.Value;
  spotBase?: Decimal.Value;
}): BasisLedger {
  const usdt = new Decimal(input.usdt);
  const spotBase = new Decimal(input.spotBase ?? 0);
  if (!usdt.isFinite() || usdt.lt(0)) throw new Error('initial usdt must be non-negative');
  if (!spotBase.isFinite() || spotBase.lt(0))
    throw new Error('initial spotBase must be non-negative');
  return {
    usdt,
    spotBase,
    perpBase: ZERO,
    feesUsd: ZERO,
    minimumUsdt: usdt,
    minimumSpotBase: spotBase,
    minimumPerpBase: ZERO,
  };
}

export function cloneBasisLedger(ledger: BasisLedger): BasisLedger {
  return {
    usdt: ledger.usdt,
    spotBase: ledger.spotBase,
    perpBase: ledger.perpBase,
    feesUsd: ledger.feesUsd,
    minimumUsdt: ledger.minimumUsdt,
    minimumSpotBase: ledger.minimumSpotBase,
    minimumPerpBase: ledger.minimumPerpBase,
  };
}

function crossesZero(current: Decimal, next: Decimal): boolean {
  return (current.gt(0) && next.lt(0)) || (current.lt(0) && next.gt(0));
}

export type BasisLedgerApplyResult = { ok: true } | { ok: false; reason: string };

export function applyBasisLegs(
  ledger: BasisLedger,
  executions: readonly BasisLegExecution[],
): BasisLedgerApplyResult {
  let cashDelta = ZERO;
  let spotDelta = ZERO;
  let perpDelta = ZERO;
  let feeDelta = ZERO;
  for (const execution of executions) {
    cashDelta = cashDelta.plus(execution.cashDelta);
    spotDelta = spotDelta.plus(execution.spotBaseDelta);
    perpDelta = perpDelta.plus(execution.perpBaseDelta);
    feeDelta = feeDelta.plus(execution.feeUsd);
  }
  const nextUsdt = ledger.usdt.plus(cashDelta);
  const nextSpot = ledger.spotBase.plus(spotDelta);
  const nextPerp = ledger.perpBase.plus(perpDelta);
  if (nextUsdt.lt(0)) return { ok: false, reason: 'cash_insufficient' };
  if (nextSpot.lt(0)) return { ok: false, reason: 'spot_inventory_insufficient' };
  if (crossesZero(ledger.perpBase, nextPerp)) return { ok: false, reason: 'perp_position_flip' };
  ledger.usdt = nextUsdt;
  ledger.spotBase = nextSpot;
  ledger.perpBase = nextPerp;
  ledger.feesUsd = ledger.feesUsd.plus(feeDelta);
  ledger.minimumUsdt = Decimal.min(ledger.minimumUsdt, nextUsdt);
  ledger.minimumSpotBase = Decimal.min(ledger.minimumSpotBase, nextSpot);
  ledger.minimumPerpBase = Decimal.min(ledger.minimumPerpBase, nextPerp);
  return { ok: true };
}

export type BasisEntryResult =
  { ok: true; position: OpenBasisPosition } | { ok: false; reason: string };

export function executeBasisEntry(input: {
  side: BasisSide;
  baseQty: Decimal;
  spotBook: BasisBook;
  perpBook: BasisBook;
  spec: BasisMarketSpec;
  ledger: BasisLedger;
  at: number;
  minimumEntryBps?: Decimal;
}): BasisEntryResult {
  requirePositiveDecimal(input.baseQty, 'baseQty');
  const spotLeg: BasisLeg = input.side === 'carry' ? 'spot_buy' : 'spot_sell';
  const perpLeg: BasisLeg = input.side === 'carry' ? 'perp_sell' : 'perp_buy';
  const spotResult = executeBasisLeg({
    leg: spotLeg,
    baseAmount: input.baseQty,
    book: input.spotBook,
    spec: input.spec,
  });
  if (!spotResult.ok) return { ok: false, reason: failureReason(spotResult) };
  const spotExecution = executionOf(spotResult);
  const perpResult = executeBasisLeg({
    leg: perpLeg,
    baseAmount: input.baseQty,
    book: input.perpBook,
    spec: input.spec,
  });
  if (!perpResult.ok) return { ok: false, reason: failureReason(perpResult) };
  const perpExecution = executionOf(perpResult);

  const entryBasisBps =
    input.side === 'carry'
      ? perpExecution.averagePrice.div(spotExecution.averagePrice).minus(ONE).mul(TEN_THOUSAND)
      : spotExecution.averagePrice.div(perpExecution.averagePrice).minus(ONE).mul(TEN_THOUSAND);
  if (input.minimumEntryBps !== undefined && entryBasisBps.lt(input.minimumEntryBps)) {
    return { ok: false, reason: 'entry_edge_below_threshold' };
  }
  const startingSpotBase = input.ledger.spotBase;
  const startingPerpBase = input.ledger.perpBase;
  const executions = [spotExecution, perpExecution];
  const applied = applyBasisLegs(input.ledger, executions);
  if (!applied.ok) return { ok: false, reason: failureReason(applied) };
  return {
    ok: true,
    position: {
      side: input.side,
      baseQty: spotExecution.baseAmount,
      contracts: perpExecution.contracts ?? ZERO,
      openedAt: input.at,
      entryCashDelta: spotExecution.cashDelta.plus(perpExecution.cashDelta),
      entryFeesUsd: spotExecution.feeUsd.plus(perpExecution.feeUsd),
      entrySpotQuote: spotExecution.quoteAmount,
      entryPerpQuote: perpExecution.quoteAmount,
      entrySpotPrice: spotExecution.averagePrice,
      entryPerpPrice: perpExecution.averagePrice,
      entryBasisBps,
      entryNotionalUsd: spotExecution.quoteAmount,
      startingSpotBase,
      startingPerpBase,
      entryLegs: [spotExecution, perpExecution],
    },
  };
}

export type BasisExitResult = { ok: true; trade: ClosedBasisTrade } | { ok: false; reason: string };

export function executeBasisExit(input: {
  position: OpenBasisPosition;
  spotBook: BasisBook;
  perpBook: BasisBook;
  spec: BasisMarketSpec;
  ledger: BasisLedger;
  at: number;
  reason: BasisExitReason;
}): BasisExitResult {
  const spotLeg: BasisLeg = input.position.side === 'carry' ? 'spot_sell' : 'spot_buy';
  const perpLeg: BasisLeg = input.position.side === 'carry' ? 'perp_buy' : 'perp_sell';
  const spotResult = executeBasisLeg({
    leg: spotLeg,
    baseAmount: input.position.baseQty,
    book: input.spotBook,
    spec: input.spec,
  });
  if (!spotResult.ok) return { ok: false, reason: failureReason(spotResult) };
  const spotExecution = executionOf(spotResult);
  const perpResult = executeBasisLeg({
    leg: perpLeg,
    baseAmount: input.position.baseQty,
    book: input.perpBook,
    spec: input.spec,
  });
  if (!perpResult.ok) return { ok: false, reason: failureReason(perpResult) };
  const perpExecution = executionOf(perpResult);
  const executions = [spotExecution, perpExecution];
  const exitCashDelta = spotExecution.cashDelta.plus(perpExecution.cashDelta);
  const exitFees = spotExecution.feeUsd.plus(perpExecution.feeUsd);
  const projectedSpotBase = input.ledger.spotBase
    .plus(spotExecution.spotBaseDelta)
    .plus(perpExecution.spotBaseDelta);
  const projectedPerpBase = input.ledger.perpBase
    .plus(spotExecution.perpBaseDelta)
    .plus(perpExecution.perpBaseDelta);
  if (
    !projectedSpotBase.eq(input.position.startingSpotBase) ||
    !projectedPerpBase.eq(input.position.startingPerpBase)
  ) {
    return { ok: false, reason: 'inventory_not_restored' };
  }
  const applied = applyBasisLegs(input.ledger, executions);
  if (!applied.ok) return { ok: false, reason: failureReason(applied) };
  const feesUsd = input.position.entryFeesUsd.plus(exitFees);
  const netPnlUsd = input.position.entryCashDelta.plus(exitCashDelta);
  const exitBasisBps =
    input.position.side === 'carry'
      ? perpExecution.averagePrice.div(spotExecution.averagePrice).minus(ONE).mul(TEN_THOUSAND)
      : spotExecution.averagePrice.div(perpExecution.averagePrice).minus(ONE).mul(TEN_THOUSAND);
  return {
    ok: true,
    trade: {
      side: input.position.side,
      baseQty: input.position.baseQty,
      contracts: input.position.contracts,
      openedAt: input.position.openedAt,
      closedAt: input.at,
      holdMs: Math.max(0, input.at - input.position.openedAt),
      entrySpotPrice: input.position.entrySpotPrice,
      entryPerpPrice: input.position.entryPerpPrice,
      exitSpotPrice: spotExecution.averagePrice,
      exitPerpPrice: perpExecution.averagePrice,
      entrySpotQuote: input.position.entrySpotQuote,
      entryPerpQuote: input.position.entryPerpQuote,
      exitSpotQuote: spotExecution.quoteAmount,
      exitPerpQuote: perpExecution.quoteAmount,
      entryBasisBps: input.position.entryBasisBps,
      exitBasisBps,
      grossPnlUsd: netPnlUsd.plus(feesUsd),
      feesUsd,
      netPnlUsd,
      returnBps: input.position.entryNotionalUsd.gt(0)
        ? netPnlUsd.div(input.position.entryNotionalUsd).mul(TEN_THOUSAND)
        : ZERO,
      exitReason: input.reason,
      legs: [...input.position.entryLegs, spotExecution, perpExecution],
    },
  };
}
export type BasisMarkResult =
  | {
      status: 'OK';
      equityUsd: Decimal;
      spotLiquidationUsd: Decimal;
      perpLiquidationUsd: Decimal;
      complete: true;
      reason: null;
    }
  | {
      status: 'UNKNOWN';
      equityUsd: null;
      spotLiquidationUsd: Decimal | null;
      perpLiquidationUsd: Decimal | null;
      complete: false;
      reason: string;
    };

export function markBasisLedger(input: {
  ledger: BasisLedger;
  spotBook: BasisBook | null;
  perpBook: BasisBook | null;
  spec: BasisMarketSpec;
}): BasisMarkResult {
  let spotLiquidationUsd: Decimal | null = ZERO;
  let perpLiquidationUsd: Decimal | null = ZERO;
  if (input.ledger.spotBase.gt(0)) {
    if (input.spotBook === null) {
      return {
        status: 'UNKNOWN',
        equityUsd: null,
        spotLiquidationUsd: null,
        perpLiquidationUsd: null,
        complete: false,
        reason: 'spot_book_missing',
      };
    }
    const spotLeg = executeBasisLeg({
      leg: 'spot_sell',
      baseAmount: input.ledger.spotBase,
      book: input.spotBook,
      spec: input.spec,
    });
    if (!spotLeg.ok) {
      return {
        status: 'UNKNOWN',
        equityUsd: null,
        spotLiquidationUsd: null,
        perpLiquidationUsd: null,
        complete: false,
        reason: `spot_${failureReason(spotLeg)}`,
      };
    }
    spotLiquidationUsd = executionOf(spotLeg).cashDelta;
  }
  if (!input.ledger.perpBase.isZero()) {
    if (input.perpBook === null) {
      return {
        status: 'UNKNOWN',
        equityUsd: null,
        spotLiquidationUsd,
        perpLiquidationUsd: null,
        complete: false,
        reason: 'perp_book_missing',
      };
    }
    const perpLeg = executeBasisLeg({
      leg: input.ledger.perpBase.gt(0) ? 'perp_sell' : 'perp_buy',
      baseAmount: input.ledger.perpBase.abs(),
      book: input.perpBook,
      spec: input.spec,
    });
    if (!perpLeg.ok) {
      return {
        status: 'UNKNOWN',
        equityUsd: null,
        spotLiquidationUsd,
        perpLiquidationUsd: null,
        complete: false,
        reason: `perp_${failureReason(perpLeg)}`,
      };
    }
    perpLiquidationUsd = executionOf(perpLeg).cashDelta;
  }
  const equityUsd = input.ledger.usdt.plus(spotLiquidationUsd).plus(perpLiquidationUsd);
  return {
    status: 'OK',
    equityUsd,
    spotLiquidationUsd,
    perpLiquidationUsd,
    complete: true,
    reason: null,
  };
}

export type BasisPositionMarkResult =
  { ok: true; pnlUsd: Decimal; feesUsd: Decimal } | { ok: false; reason: string };

export function positionLiquidationPnl(input: {
  position: OpenBasisPosition;
  spotBook: BasisBook;
  perpBook: BasisBook;
  spec: BasisMarketSpec;
}): BasisPositionMarkResult {
  const spotLeg: BasisLeg = input.position.side === 'carry' ? 'spot_sell' : 'spot_buy';
  const perpLeg: BasisLeg = input.position.side === 'carry' ? 'perp_buy' : 'perp_sell';
  const spotResult = executeBasisLeg({
    leg: spotLeg,
    baseAmount: input.position.baseQty,
    book: input.spotBook,
    spec: input.spec,
  });
  if (!spotResult.ok) return { ok: false, reason: `spot_${failureReason(spotResult)}` };
  const spotExecution = executionOf(spotResult);
  const perpResult = executeBasisLeg({
    leg: perpLeg,
    baseAmount: input.position.baseQty,
    book: input.perpBook,
    spec: input.spec,
  });
  if (!perpResult.ok) return { ok: false, reason: `perp_${failureReason(perpResult)}` };
  const perpExecution = executionOf(perpResult);
  return {
    ok: true,
    pnlUsd: input.position.entryCashDelta
      .plus(spotExecution.cashDelta)
      .plus(perpExecution.cashDelta),
    feesUsd: input.position.entryFeesUsd.plus(spotExecution.feeUsd).plus(perpExecution.feeUsd),
  };
}

export function entryBasisBps(
  side: BasisSide,
  spotBook: BasisBook,
  perpBook: BasisBook,
): Decimal | null {
  const spotBid = spotBook.bids[0]?.price;
  const spotAsk = spotBook.asks[0]?.price;
  const perpBid = perpBook.bids[0]?.price;
  const perpAsk = perpBook.asks[0]?.price;
  if (!spotBid || !spotAsk || !perpBid || !perpAsk) return null;
  return side === 'carry'
    ? perpBid.div(spotAsk).minus(ONE).mul(TEN_THOUSAND)
    : spotBid.div(perpAsk).minus(ONE).mul(TEN_THOUSAND);
}

export function exitBasisBps(
  side: BasisSide,
  spotBook: BasisBook,
  perpBook: BasisBook,
): Decimal | null {
  const spotBid = spotBook.bids[0]?.price;
  const spotAsk = spotBook.asks[0]?.price;
  const perpBid = perpBook.bids[0]?.price;
  const perpAsk = perpBook.asks[0]?.price;
  if (!spotBid || !spotAsk || !perpBid || !perpAsk) return null;
  return side === 'carry'
    ? perpAsk.div(spotBid).minus(ONE).mul(TEN_THOUSAND)
    : spotAsk.div(perpBid).minus(ONE).mul(TEN_THOUSAND);
}

export type BasisSeedResult =
  | { ok: true; ledger: BasisLedger; quantity: Decimal; feeUsd: Decimal }
  | { ok: false; reason: string };

export function seedBasisSpotInventory(input: {
  book: BasisBook;
  spec: BasisMarketSpec;
  cashUsd: Decimal.Value;
  inventoryUsd: Decimal.Value;
}): BasisSeedResult {
  const inventoryUsd = new Decimal(input.inventoryUsd);
  const ledger = createBasisLedger({ usdt: input.cashUsd });
  if (inventoryUsd.lt(0)) return { ok: false, reason: 'inventory_budget_negative' };
  if (inventoryUsd.isZero()) return { ok: true, ledger, quantity: ZERO, feeUsd: ZERO };
  const ask = input.book.asks[0]?.price;
  if (!ask) return { ok: false, reason: 'spot_book_missing' };
  const feeRate = input.spec.spotTakerBps.div(TEN_THOUSAND);
  let quantity = floorToStep(
    inventoryUsd.div(ask.mul(ONE.plus(feeRate))),
    input.spec.spotAmountStep,
  );
  for (let attempt = 0; attempt < 12 && quantity.gt(0); attempt += 1) {
    const execution = executeBasisLeg({
      leg: 'spot_buy',
      baseAmount: quantity,
      book: input.book,
      spec: input.spec,
    });
    if (execution.ok) {
      const applied = applyBasisLegs(ledger, [executionOf(execution)]);
      if (!applied.ok) return { ok: false, reason: failureReason(applied) };
      return { ok: true, ledger, quantity, feeUsd: executionOf(execution).feeUsd };
    }
    const reason = failureReason(execution);
    if (reason !== 'spot_depth' && reason !== 'cash_insufficient') {
      return { ok: false, reason };
    }
    quantity = floorToStep(quantity.mul('0.9'), input.spec.spotAmountStep);
  }
  return { ok: false, reason: 'seed_depth_missing' };
}
export function computeDrawdown(points: readonly BasisEquityPoint[]): DrawdownResult {
  let peak: Decimal | null = null;
  let maxDrawdownUsd = ZERO;
  let maxDrawdownBps = ZERO;
  for (const point of points) {
    if (point.status !== 'OK') continue;
    if (peak === null || point.equityUsd.gt(peak)) peak = point.equityUsd;
    const drawdown = Decimal.max(ZERO, peak.minus(point.equityUsd));
    const drawdownBps = peak.gt(0) ? drawdown.div(peak).mul(TEN_THOUSAND) : ZERO;
    maxDrawdownUsd = Decimal.max(maxDrawdownUsd, drawdown);
    maxDrawdownBps = Decimal.max(maxDrawdownBps, drawdownBps);
  }
  return { maxDrawdownUsd, maxDrawdownBps, peakEquityUsd: peak ?? ZERO };
}

export function sampleEquityCurve(
  points: readonly BasisEquityPoint[],
  maxPoints = 2_000,
): BasisEquityPoint[] {
  if (maxPoints < 4) throw new Error('maxPoints must be at least 4');
  if (points.length <= maxPoints) return [...points];
  const selected = new Map<number, BasisEquityPoint>();
  selected.set(points[0]!.at, points[0]!);
  selected.set(points[points.length - 1]!.at, points[points.length - 1]!);
  const bucketCount = Math.max(1, Math.floor((maxPoints - 2) / 2));
  const interiorCount = points.length - 2;
  for (let bucket = 0; bucket < bucketCount; bucket += 1) {
    const start = 1 + Math.floor((bucket * interiorCount) / bucketCount);
    const end = 1 + Math.floor(((bucket + 1) * interiorCount) / bucketCount);
    let minimum: BasisEquityPoint | null = null;
    let maximum: BasisEquityPoint | null = null;
    for (let index = start; index < end; index += 1) {
      const point = points[index]!;
      if (point.status !== 'OK') {
        if (minimum === null) minimum = point;
        continue;
      }
      if (minimum === null || (minimum.status === 'OK' && point.equityUsd.lt(minimum.equityUsd))) {
        minimum = point;
      }
      if (maximum === null || point.equityUsd.gt(maximum.equityUsd)) maximum = point;
    }
    if (minimum !== null) selected.set(minimum.at, minimum);
    if (maximum !== null) selected.set(maximum.at, maximum);
  }
  if (selected.size < maxPoints) {
    const stride = Math.max(1, Math.floor(points.length / (maxPoints - selected.size)));
    for (let index = 0; index < points.length && selected.size < maxPoints; index += stride) {
      selected.set(points[index]!.at, points[index]!);
    }
  }
  return [...selected.values()].sort((left, right) => left.at - right.at);
}

export function runBuyHold(input: {
  spotBooks: readonly BasisBook[];
  spec: BasisMarketSpec;
  ledger: BasisLedger;
  startAt: number;
  endAt: number;
  maxAgeMs: number;
  intervalMs: number;
}): BasisBuyHoldResult {
  const ledger = cloneBasisLedger(input.ledger);
  const initialBook =
    bookAtOrBefore(input.spotBooks, input.startAt, input.maxAgeMs) ??
    bookAtOrAfter(input.spotBooks, input.startAt, input.maxAgeMs);
  const initialMark = markBasisLedger({
    ledger,
    spotBook: initialBook,
    perpBook: null,
    spec: input.spec,
  });
  const initialEquity = initialMark.status === 'OK' ? initialMark.equityUsd : null;
  const curve: BasisEquityPoint[] = [];
  let lastEquity = initialEquity ?? ledger.usdt;
  let peak = initialEquity ?? ledger.usdt;
  let unknownEventCount = initialMark.status === 'OK' ? 0 : 1;
  const pushPoint = (at: number, kind: 'initial' | 'mark', mark: BasisMarkResult): void => {
    const status = mark.status === 'OK' ? 'OK' : 'UNKNOWN';
    const equityUsd = mark.status === 'OK' ? mark.equityUsd : lastEquity;
    if (mark.status === 'OK') {
      lastEquity = equityUsd;
      peak = Decimal.max(peak, equityUsd);
    }
    const drawdownUsd = Decimal.max(ZERO, peak.minus(equityUsd));
    curve.push({
      at,
      kind,
      equityUsd,
      drawdownUsd,
      drawdownBps: peak.gt(0) ? drawdownUsd.div(peak).mul(TEN_THOUSAND) : ZERO,
      status,
      reason: mark.status === 'OK' ? null : mark.reason,
    });
  };
  pushPoint(input.startAt, 'initial', initialMark);
  for (let at = input.startAt + input.intervalMs; at <= input.endAt; at += input.intervalMs) {
    const book = bookAtOrBefore(input.spotBooks, at, input.maxAgeMs);
    const mark = markBasisLedger({ ledger, spotBook: book, perpBook: null, spec: input.spec });
    if (mark.status === 'UNKNOWN') unknownEventCount += 1;
    pushPoint(at, 'mark', mark);
  }
  if (curve[curve.length - 1]?.at !== input.endAt) {
    const book = bookAtOrBefore(input.spotBooks, input.endAt, input.maxAgeMs);
    const mark = markBasisLedger({ ledger, spotBook: book, perpBook: null, spec: input.spec });
    if (mark.status === 'UNKNOWN') unknownEventCount += 1;
    pushPoint(input.endAt, 'mark', mark);
  }
  const finalPoint = curve[curve.length - 1]!;
  const finalEquity = finalPoint.status === 'OK' ? finalPoint.equityUsd : null;
  const drawdown = computeDrawdown(curve);
  return {
    initialEquityUsd: initialEquity,
    finalEquityUsd: finalEquity,
    pnlUsd:
      initialEquity !== null && finalEquity !== null ? finalEquity.minus(initialEquity) : null,
    maxDrawdownUsd: drawdown.maxDrawdownUsd,
    maxDrawdownBps: drawdown.maxDrawdownBps,
    equityCurve: curve,
    unknownEventCount,
    complete: finalPoint.status === 'OK',
  };
}
export type BasisSideMode = 'both' | 'carry' | 'reverse';

export function replayBasisStrategy(input: {
  spotBooks: readonly BasisBook[];
  perpBooks: readonly BasisBook[];
  spec: BasisMarketSpec;
  params: BasisStrategyParams;
  ledger: BasisLedger;
  startAt: number;
  endAt: number;
  latencyMs: number;
  maxAgeMs: number;
  maxSkewMs: number;
  intervalMs: number;
  sideMode?: BasisSideMode;
  collectEquityCurve?: boolean;
}): BasisReplayResult {
  const specErrors = validateBasisMarketSpec(input.spec);
  if (specErrors.length > 0) throw new Error(`invalid basis spec: ${specErrors.join(',')}`);
  if (input.endAt <= input.startAt) throw new Error('endAt must be after startAt');
  if (input.latencyMs < 0 || input.intervalMs <= 0) throw new Error('invalid replay timing');
  const ledger = cloneBasisLedger(input.ledger);
  const collectEquityCurve = input.collectEquityCurve ?? true;
  const sideMode = input.sideMode ?? 'both';
  const allowedSides: BasisSide[] = sideMode === 'both' ? ['carry', 'reverse'] : [sideMode];
  const trades: ClosedBasisTrade[] = [];
  const rejectionReasons: Record<string, number> = {};
  const unknownEvents: BasisUnknownEvent[] = [];
  let unknownEventCount = 0;
  const recordUnknown = (at: number, reason: string): void => {
    unknownEventCount += 1;
    if (unknownEvents.length < 100) unknownEvents.push({ at, reason });
  };
  const reject = (reason: string): void => incrementReason(rejectionReasons, reason);

  const initialBook =
    bookAtOrBefore(input.spotBooks, input.startAt, input.maxAgeMs) ??
    bookAtOrAfter(input.spotBooks, input.startAt, input.maxAgeMs);
  const initialMark = markBasisLedger({
    ledger,
    spotBook: initialBook,
    perpBook: null,
    spec: input.spec,
  });
  const initialEquity = initialMark.status === 'OK' ? initialMark.equityUsd : null;
  if (initialMark.status === 'UNKNOWN')
    recordUnknown(input.startAt, `initial_${initialMark.reason}`);

  const equityCurve: BasisEquityPoint[] = [];
  let lastEquity = initialEquity ?? ledger.usdt;
  let peak = initialEquity ?? ledger.usdt;
  const recordEquity = (at: number, kind: 'initial' | 'mark' | 'trade'): BasisEquityPoint => {
    const spotBook = bookAtOrBefore(input.spotBooks, at, input.maxAgeMs);
    const perpBook = bookAtOrBefore(input.perpBooks, at, input.maxAgeMs);
    const mark = markBasisLedger({ ledger, spotBook, perpBook, spec: input.spec });
    const status = mark.status === 'OK' ? 'OK' : 'UNKNOWN';
    const equityUsd = mark.status === 'OK' ? mark.equityUsd : lastEquity;
    if (mark.status === 'OK') {
      lastEquity = equityUsd;
      peak = Decimal.max(peak, equityUsd);
    } else {
      recordUnknown(at, `mark_${mark.reason}`);
    }
    const drawdownUsd = Decimal.max(ZERO, peak.minus(equityUsd));
    const point: BasisEquityPoint = {
      at,
      kind,
      equityUsd,
      drawdownUsd,
      drawdownBps: peak.gt(0) ? drawdownUsd.div(peak).mul(TEN_THOUSAND) : ZERO,
      status,
      reason: mark.status === 'OK' ? null : mark.reason,
    };
    equityCurve.push(point);
    return point;
  };
  recordEquity(input.startAt, 'initial');

  let position: OpenBasisPosition | null = null;
  let entrySignalCount = 0;
  let entryAttempts = 0;
  let maxObservedEntryBps: Decimal | null = null;

  for (let at = input.startAt; at <= input.endAt - input.latencyMs; at += input.intervalMs) {
    if (collectEquityCurve && at !== input.startAt) recordEquity(at, 'mark');
    const decisionPair = selectBasisPair(
      input.spotBooks,
      input.perpBooks,
      at,
      input.maxAgeMs,
      input.maxSkewMs,
    );

    if (position === null) {
      if (!decisionPair.ok) continue;
      const candidates: Array<{ side: BasisSide; bps: Decimal }> = [];
      for (const side of allowedSides) {
        const bps = entryBasisBps(side, decisionPair.spot, decisionPair.perp);
        if (bps === null) continue;
        if (maxObservedEntryBps === null || bps.gt(maxObservedEntryBps)) {
          maxObservedEntryBps = bps;
        }
        if (bps.gte(input.params.entryBps)) candidates.push({ side, bps });
      }
      if (candidates.length === 0) continue;
      entrySignalCount += 1;
      entryAttempts += 1;
      candidates.sort((left, right) => right.bps.comparedTo(left.bps));
      const selectedSide = candidates[0]!.side;
      const executionPair = selectBasisPair(
        input.spotBooks,
        input.perpBooks,
        at + input.latencyMs,
        input.maxAgeMs,
        input.maxSkewMs,
      );
      if (!executionPair.ok) {
        reject(`execution_${failureReason(executionPair)}`);
        continue;
      }
      const referencePrice =
        selectedSide === 'carry'
          ? executionPair.spot.asks[0]?.price
          : executionPair.spot.bids[0]?.price;
      if (!referencePrice) {
        reject('entry_reference_missing');
        continue;
      }
      const baseQty = planMatchedBaseQuantity({
        targetNotionalUsd: input.params.targetNotionalUsd,
        referencePrice,
        spec: input.spec,
      });
      if (baseQty === null) {
        reject('entry_quantity_zero');
        continue;
      }
      const entry = executeBasisEntry({
        side: selectedSide,
        baseQty,
        spotBook: executionPair.spot,
        perpBook: executionPair.perp,
        spec: input.spec,
        ledger,
        at: at + input.latencyMs,
        minimumEntryBps: input.params.entryBps,
      });
      if (!entry.ok) {
        reject(`entry_${failureReason(entry)}`);
        continue;
      }
      position = entry.position;
      continue;
    }

    const positionMark = decisionPair.ok
      ? positionLiquidationPnl({
          position,
          spotBook: decisionPair.spot,
          perpBook: decisionPair.perp,
          spec: input.spec,
        })
      : { ok: false as const, reason: 'decision_book_missing' };
    if (!decisionPair.ok && !collectEquityCurve) {
      recordUnknown(at, `decision_${failureReason(decisionPair)}`);
    }
    if (!positionMark.ok && !collectEquityCurve) {
      recordUnknown(at, `position_${failureReason(positionMark)}`);
    }
    const positionReturnBps =
      positionMark.ok && position.entryNotionalUsd.gt(0)
        ? positionMark.pnlUsd.div(position.entryNotionalUsd).mul(TEN_THOUSAND)
        : null;
    const currentExitBps = decisionPair.ok
      ? exitBasisBps(position.side, decisionPair.spot, decisionPair.perp)
      : null;
    let trigger: BasisExitReason | null = null;
    if (positionReturnBps !== null && positionReturnBps.lte(input.params.stopLossBps.neg())) {
      trigger = 'stop_loss';
    } else if (at - position.openedAt >= input.params.maxHoldMs) {
      trigger = 'max_hold';
    } else if (currentExitBps !== null && currentExitBps.lte(input.params.exitBps)) {
      trigger = 'convergence';
    }
    if (trigger === null) continue;
    const exitPair = selectBasisPair(
      input.spotBooks,
      input.perpBooks,
      at + input.latencyMs,
      input.maxAgeMs,
      input.maxSkewMs,
    );
    if (!exitPair.ok) {
      reject(`exit_execution_${failureReason(exitPair)}`);
      continue;
    }
    const exit = executeBasisExit({
      position,
      spotBook: exitPair.spot,
      perpBook: exitPair.perp,
      spec: input.spec,
      ledger,
      at: at + input.latencyMs,
      reason: trigger,
    });
    if (!exit.ok) {
      reject(`exit_${failureReason(exit)}`);
      continue;
    }
    trades.push(exit.trade);
    position = null;
  }

  let terminalOpenPosition = false;
  if (position !== null) {
    const terminalPair = selectBasisPair(
      input.spotBooks,
      input.perpBooks,
      input.endAt,
      input.maxAgeMs,
      input.maxSkewMs,
    );
    if (!terminalPair.ok) {
      terminalOpenPosition = true;
      recordUnknown(input.endAt, `terminal_${failureReason(terminalPair)}`);
    } else {
      const exit = executeBasisExit({
        position,
        spotBook: terminalPair.spot,
        perpBook: terminalPair.perp,
        spec: input.spec,
        ledger,
        at: input.endAt,
        reason: 'end_of_data',
      });
      if (exit.ok) {
        trades.push(exit.trade);
        position = null;
      } else {
        terminalOpenPosition = true;
        recordUnknown(input.endAt, `terminal_exit_${failureReason(exit)}`);
      }
    }
  }

  const finalPoint = recordEquity(input.endAt, 'trade');
  const finalEquity = finalPoint.status === 'OK' ? finalPoint.equityUsd : null;
  const drawdown = computeDrawdown(equityCurve);
  const directionCounts: Record<BasisSide, number> = { carry: 0, reverse: 0 };
  let totalFeesUsd = ZERO;
  let totalGrossPnlUsd = ZERO;
  for (const trade of trades) {
    directionCounts[trade.side] += 1;
    totalFeesUsd = totalFeesUsd.plus(trade.feesUsd);
    totalGrossPnlUsd = totalGrossPnlUsd.plus(trade.grossPnlUsd);
  }
  return {
    startAt: input.startAt,
    endAt: input.endAt,
    durationMs: input.endAt - input.startAt,
    trades,
    equityCurve,
    initialEquityUsd: initialEquity,
    finalEquityUsd: finalEquity,
    strategyPnlUsd:
      initialEquity !== null && finalEquity !== null ? finalEquity.minus(initialEquity) : null,
    maxDrawdownUsd: drawdown.maxDrawdownUsd,
    maxDrawdownBps: drawdown.maxDrawdownBps,
    directionCounts,
    entrySignalCount,
    entryAttempts,
    rejectionReasons,
    maxObservedEntryBps,
    unknownEventCount,
    unknownEvents,
    minimumUsdt: ledger.minimumUsdt,
    minimumSpotBase: ledger.minimumSpotBase,
    minimumPerpBase: ledger.minimumPerpBase,
    terminalLiquidationComplete: finalPoint.status === 'OK' && !terminalOpenPosition,
    terminalOpenPosition,
    totalFeesUsd,
    totalGrossPnlUsd,
    finalLedger: ledger,
  };
}
export interface BasisStrictWindow {
  run: BasisReplayResult;
  buyHold: BasisBuyHoldResult;
}

export interface BasisStrictResult {
  strictPass: boolean;
  checks: Record<string, boolean>;
  reasons: string[];
}

export function assessBasisStrict(input: {
  train: BasisStrictWindow;
  test: BasisStrictWindow;
  continuous: BasisStrictWindow;
  minSplitDurationMs: number;
  minRoundTrips: number;
}): BasisStrictResult {
  const checks: Record<string, boolean> = {};
  const windows: Array<[string, BasisStrictWindow]> = [
    ['train', input.train],
    ['test', input.test],
    ['continuous', input.continuous],
  ];
  for (const [name, window] of windows) {
    const { run, buyHold } = window;
    checks[`${name}_duration`] = run.durationMs >= input.minSplitDurationMs;
    checks[`${name}_round_trips`] = run.trades.length >= input.minRoundTrips;
    checks[`${name}_two_directions`] =
      run.directionCounts.carry > 0 && run.directionCounts.reverse > 0;
    checks[`${name}_unknown_free`] = run.unknownEventCount === 0 && buyHold.unknownEventCount === 0;
    checks[`${name}_non_negative`] = run.minimumUsdt.gte(0) && run.minimumSpotBase.gte(0);
    checks[`${name}_terminal_liquidation`] = run.terminalLiquidationComplete;
    checks[`${name}_buy_hold_complete`] = buyHold.complete;
    checks[`${name}_positive_pnl`] = run.strategyPnlUsd !== null && run.strategyPnlUsd.gt(0);
    checks[`${name}_beats_buy_hold`] =
      run.strategyPnlUsd !== null &&
      buyHold.pnlUsd !== null &&
      run.strategyPnlUsd.gt(buyHold.pnlUsd);
    checks[`${name}_strict_trades_positive`] =
      run.trades.length > 0 && run.trades.every((trade) => trade.netPnlUsd.gt(0));
  }
  const reasons = Object.entries(checks)
    .filter(([, value]) => !value)
    .map(([key]) => key);
  return { strictPass: reasons.length === 0, checks, reasons };
}
