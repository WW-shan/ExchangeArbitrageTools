import { createHash } from 'node:crypto';
import {
  Decimal,
  TokenBucketRateLimiter,
  ZERO,
  resolveBaseUnits,
  type Clock,
  type CurrencyMetadata,
  type HealthState,
  type MarketMetadata,
  type OhlcvCandle,
  type OrderBookSnapshot,
  type TickerSnapshot,
  type VenueTier,
} from '@arb/core';
import ccxt, {
  type Balances,
  type Exchange,
  type Market,
  type Order,
  type OrderBook,
  type Trade,
} from 'ccxt';
import type {
  AdapterRuntime,
  AccountCapabilityObservation,
  AccountStatusRequest,
  AccountStatusSnapshot,
  ApiCredentials,
  BalanceSnapshot,
  CexAdapter,
  DepositAddress,
  OpenOrdersQuery,
  OrderQuery,
  OrderRequest,
  OrderState,
  TradeState,
  TransferQuery,
  TransferRecord,
  TransferStatus,
  VenueCapabilities,
  WatchStreamArgs,
  WithdrawalRequest,
  WithdrawalSubmission,
} from './types.js';
import { VENUE_CATALOG, venueDefinition, type VenueMarketType } from './catalog.js';
import {
  networksMatch,
  normalizeAddressTag,
  normalizeCurrencyNetwork,
  normalizeTransferCurrency,
  transactionIdsMatch,
} from './transfer-network.js';

export { normalizeCurrencyNetwork };

type ExchangeConstructor = new (config?: Record<string, unknown>) => Exchange;

function exchangeRegistry(): Record<string, ExchangeConstructor> {
  return ccxt as unknown as Record<string, ExchangeConstructor>;
}

interface ProExchangeLike {
  watchOrderBook(
    symbol: string,
    limit?: number,
    params?: Record<string, unknown>,
  ): Promise<OrderBook>;
  watchOrders?(
    symbol?: string,
    since?: number,
    limit?: number,
    params?: Record<string, unknown>,
  ): Promise<Order[]>;
  watchMyTrades?(
    symbol?: string,
    since?: number,
    limit?: number,
    params?: Record<string, unknown>,
  ): Promise<Trade[]>;
  watchBalance?(params?: Record<string, unknown>): Promise<Balances>;
  close(): Promise<void>;
}

type ProExchangeConstructor = new (config?: Record<string, unknown>) => ProExchangeLike;

function proExchangeRegistry(): Record<string, ProExchangeConstructor> {
  const pro = (ccxt as unknown as { pro?: Record<string, ProExchangeConstructor> }).pro;
  return pro ?? {};
}

const PRO_ID_ALIASES: Record<string, string> = { gateio: 'gate' };

function proExchangeId(exchangeId: string): string {
  return PRO_ID_ALIASES[exchangeId] ?? exchangeId;
}

function ccxtNetworkCode(exchangeId: string, network: string): string {
  // CCXT's Gate deposit-address selector is indexed by unified network code
  // (BEP20), while our transfer layer normalizes the same chain to BSC.
  if (exchangeId === 'gate' && normalizeCurrencyNetwork(network) === 'BSC') return 'BEP20';
  return network;
}

export function isCcxtShutdownError(error: unknown): boolean {
  const pattern = /closedByUser|ExchangeClosedByUser/;
  if (error && typeof error === 'object' && 'message' in error) {
    const candidate = error as { name?: unknown; message?: unknown };
    return pattern.test(`${String(candidate.name ?? '')}: ${String(candidate.message ?? '')}`);
  }
  return pattern.test(String(error));
}

function numberOrUndefined(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function decimalOrUndefined(value: unknown): Decimal | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  try {
    const result = new Decimal(String(value));
    return result.isFinite() ? result : undefined;
  } catch {
    return undefined;
  }
}

function stringOrUndefined(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim() !== '') return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return undefined;
}

function recordOrUndefined(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

const EVM_CONTRACT_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const SUI_APTOS_CONTRACT_ADDRESS = /^0x[0-9a-fA-F]{1,64}$/;
const SOLANA_CONTRACT_ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const TRON_CONTRACT_ADDRESS = /^T[1-9A-HJ-NP-Za-km-z]{33}$/;
const TON_CONTRACT_ADDRESS = /^(?:EQ|UQ|Ef|Uf)[A-Za-z0-9_-]{46}$/;

function isContractAddressForNetwork(value: string, network: string): boolean {
  const normalizedNetwork = normalizeCurrencyNetwork(network);
  if (normalizedNetwork === 'SOL' || normalizedNetwork === 'SOLANA') {
    return !TRON_CONTRACT_ADDRESS.test(value) && SOLANA_CONTRACT_ADDRESS.test(value);
  }
  if (normalizedNetwork === 'TRON' || normalizedNetwork === 'TRC20') {
    return TRON_CONTRACT_ADDRESS.test(value);
  }
  if (normalizedNetwork === 'SUI' || normalizedNetwork === 'APT' || normalizedNetwork === 'APTOS') {
    return SUI_APTOS_CONTRACT_ADDRESS.test(value);
  }
  if (normalizedNetwork === 'TON') return TON_CONTRACT_ADDRESS.test(value);
  return EVM_CONTRACT_ADDRESS.test(value);
}

/**
 * Extract only a token contract address from CCXT currency metadata.
 *
 * CCXT's unified network object does not standardise `address`; Gate exposes
 * the contract at `info.addr` and Bitget at `info.contractAddress`. Never read
 * memo/tag/deposit-address fields, and reject values that are not a valid
 * contract address for the declared chain.
 */
function extractContractAddress(
  networkData: Record<string, unknown>,
  network: string,
): string | undefined {
  const info = recordOrUndefined(networkData['info']);
  const candidates: unknown[] = [
    networkData['address'],
    info?.['addr'],
    info?.['address'],
    info?.['contractAddress'],
  ];
  for (const candidate of candidates) {
    if (typeof candidate !== 'string') continue;
    const value = candidate.trim();
    if (value === '' || !isContractAddressForNetwork(value, network)) continue;
    return value;
  }
  return undefined;
}

function feeCurrency(value: unknown): string | undefined {
  return stringOrUndefined(value)?.trim().toUpperCase() || undefined;
}

interface ExtractedOrderFee {
  cost: Decimal;
  currency?: string;
  source: string;
}

function feeDetailEntries(value: unknown): ExtractedOrderFee[] {
  let detail = value;
  if (typeof detail === 'string') {
    try {
      detail = JSON.parse(detail) as unknown;
    } catch {
      return [];
    }
  }
  const record = recordOrUndefined(detail);
  if (!record) return [];

  const entries: ExtractedOrderFee[] = [];
  for (const [key, rawEntry] of Object.entries(record)) {
    if (key === 'newFees') continue;
    const entry = recordOrUndefined(rawEntry);
    if (!entry) continue;
    const cost = decimalOrUndefined(entry.totalFee ?? entry.fee ?? entry.feeAmount ?? entry.amount);
    if (cost === undefined || cost.eq(0)) continue;
    const currency = feeCurrency(entry.feeCoinCode ?? entry.feeCurrency ?? entry.currency ?? key);
    entries.push({
      cost: cost.abs(),
      ...(currency ? { currency } : {}),
      source: 'info.feeDetail',
    });
  }
  if (entries.length > 0) return entries;

  const newFees = recordOrUndefined(record.newFees);
  const fallbackCost = decimalOrUndefined(newFees?.t ?? newFees?.r ?? newFees?.totalFee);
  if (fallbackCost !== undefined && !fallbackCost.eq(0)) {
    return [{ cost: fallbackCost.abs(), source: 'info.feeDetail.newFees' }];
  }
  return [];
}

function singleFee(entries: readonly ExtractedOrderFee[]): ExtractedOrderFee | undefined {
  if (entries.length === 0) return undefined;
  const currencies = new Set(entries.map((entry) => entry.currency ?? ''));
  if (currencies.size !== 1) return undefined;
  return {
    cost: entries.reduce((total, entry) => total.plus(entry.cost), ZERO),
    ...(entries[0]?.currency ? { currency: entries[0].currency } : {}),
    source: entries[0]?.source ?? 'unknown',
  };
}

/**
 * CCXT does not consistently populate `order.fee` for every venue/endpoint.
 * Gate, for example, returns fee fields only inside `order.info`. Extract the
 * fee and its asset once at the adapter boundary so downstream inventory
 * accounting never has to guess whether a fee is denominated in base or quote.
 */
export function extractOrderFee(order: {
  fee?: { cost?: unknown; currency?: unknown } | null | undefined;
  fees?:
    ReadonlyArray<{ cost?: unknown; currency?: unknown } | null | undefined> | null | undefined;
  info?: unknown;
}): ExtractedOrderFee | undefined {
  const unified = decimalOrUndefined(order.fee?.cost);
  if (unified !== undefined && !unified.eq(0)) {
    return {
      cost: unified.abs(),
      ...(feeCurrency(order.fee?.currency) ? { currency: feeCurrency(order.fee?.currency)! } : {}),
      source: 'order.fee',
    };
  }

  if (Array.isArray(order.fees) && order.fees.length > 0) {
    const components = order.fees
      .map((fee) => {
        if (!fee) return undefined;
        const cost = decimalOrUndefined(fee.cost);
        if (cost === undefined || cost.eq(0)) return undefined;
        const currency = feeCurrency(fee.currency);
        return {
          cost: cost.abs(),
          ...(currency ? { currency } : {}),
          source: 'order.fees',
        } satisfies ExtractedOrderFee;
      })
      .filter((fee): fee is ExtractedOrderFee => fee !== undefined);
    const combined = singleFee(components);
    if (combined) return combined;
  }

  const info = recordOrUndefined(order.info);
  if (!info) return undefined;

  const detail = singleFee(feeDetailEntries(info.feeDetail));
  if (detail) return detail;

  const candidates: Array<{
    costKey: string;
    currencyKeys: string[];
    source: string;
  }> = [
    {
      costKey: 'fee',
      currencyKeys: ['fee_currency', 'feeCurrency', 'feeCoin', 'feeCoinCode', 'feeAsset'],
      source: 'info.fee',
    },
    {
      costKey: 'commission',
      currencyKeys: ['commissionAsset', 'commission_asset', 'feeCurrency', 'feeCoin'],
      source: 'info.commission',
    },
    {
      costKey: 'fillFee',
      currencyKeys: ['fillFeeCoin', 'feeCurrency', 'feeCoin'],
      source: 'info.fillFee',
    },
  ];
  for (const candidate of candidates) {
    const cost = decimalOrUndefined(info[candidate.costKey]);
    if (cost === undefined || cost.eq(0)) continue;
    const currency = candidate.currencyKeys
      .map((key) => feeCurrency(info[key]))
      .find((value): value is string => value !== undefined);
    return {
      cost: cost.abs(),
      ...(currency ? { currency } : {}),
      source: candidate.source,
    };
  }
  return undefined;
}

export function normalizeTransferStatus(value: unknown): TransferStatus {
  const status = String(value ?? '')
    .trim()
    .toLowerCase();
  if (['ok', 'completed', 'complete', 'success', 'done'].includes(status)) return 'completed';
  if (['pending', 'new', 'open', 'waiting'].includes(status)) return 'pending';
  if (['processing', 'inprogress', 'confirming', 'confirmations'].includes(status)) {
    return 'processing';
  }
  if (['canceled', 'cancelled', 'revoked'].includes(status)) return 'canceled';
  if (['failed', 'failure', 'rejected', 'invalid'].includes(status)) return 'failed';
  return 'unknown';
}

function normalizeCcxtTransfer(
  venueId: string,
  direction: 'deposit' | 'withdrawal',
  transaction: Record<string, unknown>,
): TransferRecord {
  const id = stringOrUndefined(transaction.id) ?? '';
  const currency = (stringOrUndefined(transaction.currency) ?? '').toUpperCase();
  const network = stringOrUndefined(transaction.network);
  const address = stringOrUndefined(transaction.address);
  const tag =
    stringOrUndefined(transaction.tag) ?? stringOrUndefined(transaction.memo) ?? undefined;
  const txId = stringOrUndefined(transaction.txid);
  const feeRecord =
    transaction.fee && typeof transaction.fee === 'object' && !Array.isArray(transaction.fee)
      ? (transaction.fee as Record<string, unknown>)
      : undefined;
  const amount = decimalOrUndefined(transaction.amount) ?? ZERO;
  const fee = decimalOrUndefined(feeRecord?.cost);
  const createdAt = normalizeExchangeTimestamp(numberOrUndefined(transaction.timestamp));
  const updatedAt = normalizeExchangeTimestamp(numberOrUndefined(transaction.updated));
  return {
    venueId,
    id,
    direction,
    currency,
    amount,
    status: normalizeTransferStatus(transaction.status),
    ...(network ? { network } : {}),
    ...(address ? { address } : {}),
    ...(tag ? { tag: normalizeAddressTag(tag) } : {}),
    ...(txId ? { txId } : {}),
    ...(fee !== undefined ? { fee } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
    ...(updatedAt !== undefined ? { updatedAt } : {}),
    raw: transaction,
  };
}

function transferMatchesQuery(record: TransferRecord, query: TransferQuery): boolean {
  if (
    query.currency &&
    normalizeTransferCurrency(record.currency) !== normalizeTransferCurrency(query.currency)
  ) {
    return false;
  }
  if (query.id && record.id !== query.id) return false;
  if (query.txId && !transactionIdsMatch(record.txId, query.txId)) return false;
  if (query.network && !networksMatch(record.network, query.network)) return false;
  return true;
}

export function normalizeExchangeTimestamp(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return value;
  if (value > 1e17) return Math.round(value / 1e6);
  if (value > 1e14) return Math.round(value / 1e3);
  if (value < 1e11) return Math.round(value * 1000);
  return value;
}

function responseStatus(error: unknown): number | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const candidate = error as { status?: unknown; response?: { status?: unknown } };
  return numberOrUndefined(candidate.response?.status ?? candidate.status);
}

export function parseRetryAfterMs(error: unknown, now = Date.now()): number | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const candidate = error as {
    retryAfter?: unknown;
    response?: { headers?: unknown };
  };
  const direct = numberOrUndefined(candidate.retryAfter);
  if (direct !== undefined) {
    if (direct > 1e12) return Math.max(0, direct - now);
    if (direct > 1e9) return Math.max(0, direct * 1000 - now);
    return Math.max(0, direct < 1000 ? direct * 1000 : direct);
  }
  const headers = candidate.response?.headers;
  if (headers && typeof headers === 'object' && !Array.isArray(headers)) {
    const values = headers as Record<string, unknown>;
    const raw = values['retry-after'] ?? values['Retry-After'];
    const text = Array.isArray(raw) ? raw[0] : raw;
    if (text !== undefined && text !== null && String(text).trim() !== '') {
      const seconds = Number(text);
      if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
      const date = Date.parse(String(text));
      if (Number.isFinite(date)) return Math.max(0, date - now);
    }
  }
  const message = error instanceof Error ? error.message : String(error);
  const match = message.match(/retry[- ]after[^\d]*(\d+(?:\.\d+)?)/i);
  return match ? Math.max(0, Number(match[1]) * 1000) : undefined;
}

function isNetworkFailure(message: string): boolean {
  return /network|timeout|timed out|socket|econn|enotfound|eai_again|etimedout|fetch failed|connection reset/i.test(
    message,
  );
}

export interface CcxtFailureClassification {
  status: number | undefined;
  rateLimited: boolean;
  permissionDenied: boolean;
  transient: boolean;
  message: string;
}

export function classifyCcxtFailure(error: unknown): CcxtFailureClassification {
  const message = error instanceof Error ? error.message : String(error);
  const status = responseStatus(error);
  const permissionDenied =
    status === 401 ||
    status === 403 ||
    /permission|forbidden|unauthori[sz]ed|invalid.*(?:key|signature|passphrase)|authentication/i.test(
      message,
    );
  const rateLimited =
    status === 418 ||
    status === 429 ||
    (!permissionDenied && /rate.?limit|too many|429|418/i.test(message));
  return {
    status,
    rateLimited,
    permissionDenied,
    transient: rateLimited || isNetworkFailure(message) || (status ?? 0) >= 500,
    message,
  };
}

function statusDigest(value: string): string {
  return `sha256:${createHash('sha256').update(value, 'utf8').digest('hex').slice(0, 16)}`;
}

function gateAccountDetailRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function gateRequiredPairsAllowed(
  raw: unknown,
  requiredPairs: readonly string[],
): boolean | undefined {
  if (!Array.isArray(raw)) return undefined;
  const allowed = new Set(
    raw
      .map((item) => {
        if (typeof item === 'string') return item;
        if (item && typeof item === 'object' && !Array.isArray(item)) {
          const row = item as Record<string, unknown>;
          return row.currency_pair ?? row.pair ?? row.symbol;
        }
        return undefined;
      })
      .filter((item): item is string => typeof item === 'string' && item.trim() !== '')
      .map((item) => item.trim().toUpperCase().replaceAll('/', '_').replaceAll('-', '_')),
  );
  if (allowed.size === 0 || requiredPairs.length === 0) return true;
  return requiredPairs.every((pair) =>
    allowed.has(pair.trim().toUpperCase().replaceAll('/', '_').replaceAll('-', '_')),
  );
}

const CCXT_TICK_SIZE = 4;

export function stepFromCcxt(precision: unknown, precisionMode?: number): Decimal | undefined {
  const tickSize = precisionMode === CCXT_TICK_SIZE;
  if (typeof precision === 'number') {
    if (!Number.isFinite(precision) || precision <= 0) return undefined;
    if (tickSize) return new Decimal(precision);
    if (Number.isInteger(precision)) {
      return precision <= 30 ? new Decimal(10).pow(-precision) : undefined;
    }
    return new Decimal(precision);
  }
  if (typeof precision === 'string' && precision.trim() !== '') {
    const value = decimalOrUndefined(precision);
    if (!value || value.lte(0)) return undefined;
    if (tickSize) return value;
    if (value.gte(1) && value.isInteger()) {
      return value.lte(30) ? new Decimal(10).pow(value.negated().toNumber()) : undefined;
    }
    return value;
  }
  return undefined;
}

function precisionDigitsFromStep(step: Decimal | undefined, fallback = 8): number {
  if (!step || !step.isFinite() || step.lte(0)) return fallback;
  return Math.min(30, step.decimalPlaces());
}
function toMarket(
  venueId: string,
  market: Market | undefined,
  precisionMode?: number,
): MarketMetadata | undefined {
  if (!market || market.active === false || !market.base || !market.quote || !market.symbol) {
    return undefined;
  }
  const baseUnits = resolveBaseUnits(market.base);
  const quote = market.quote.trim().toUpperCase();
  const feeConfig = market as Market & { fee?: { taker?: unknown; maker?: unknown } };
  const taker = decimalOrUndefined(market.taker ?? feeConfig.fee?.taker);
  const maker = decimalOrUndefined(market.maker ?? feeConfig.fee?.maker);
  const amountStep = stepFromCcxt(market.precision?.amount, precisionMode);
  const priceStep = stepFromCcxt(market.precision?.price, precisionMode);
  const minAmount = decimalOrUndefined(market.limits?.amount?.min);
  const minNotional = decimalOrUndefined(market.limits?.cost?.min);
  return {
    venueId,
    exchangeSymbol: market.symbol,
    unifiedSymbol: `${baseUnits.base}/${quote}`,
    base: baseUnits.base,
    ...(baseUnits.alias
      ? { exchangeBase: market.base.trim(), baseMultiplier: baseUnits.multiplier }
      : {}),
    quote,
    active: true,
    pricePrecision: precisionDigitsFromStep(priceStep),
    amountPrecision: precisionDigitsFromStep(amountStep),
    ...(amountStep ? { amountStep } : {}),
    ...(priceStep ? { priceStep } : {}),
    ...(minAmount ? { minAmount } : {}),
    ...(minNotional ? { minNotional } : {}),
    ...(taker !== undefined ? { feeTakerBps: taker.mul(10_000) } : {}),
    ...(maker !== undefined ? { makerFeeBps: maker.mul(10_000) } : {}),
    feeProvenance: taker !== undefined ? 'ccxt' : 'default',
  };
}
function normalizeOrder(
  order: Order,
  venueId: string,
  fallback?: { amount?: Decimal; price?: Decimal; side?: 'buy' | 'sell'; symbol?: string },
): OrderState {
  const amount = decimalOrUndefined(order.amount) ?? fallback?.amount ?? new Decimal(0);
  const filled = decimalOrUndefined(order.filled) ?? new Decimal(0);
  const price = decimalOrUndefined(order.price) ?? fallback?.price;
  const remaining =
    decimalOrUndefined(order.remaining) ??
    (amount.minus(filled).lt(0) ? ZERO : amount.minus(filled));
  const rawStatus = order.status ?? 'unknown';
  const status: OrderState['status'] =
    rawStatus === 'closed' || rawStatus === 'canceled' || rawStatus === 'rejected'
      ? rawStatus
      : rawStatus === 'open' || rawStatus === 'pending' || rawStatus === 'new'
        ? 'open'
        : 'unknown';
  const fee = extractOrderFee(order);
  return {
    venueOrderId: String(order.id),
    ...(order.clientOrderId ? { clientOrderId: String(order.clientOrderId) } : {}),
    symbol: String(order.symbol ?? fallback?.symbol ?? ''),
    side: order.side === 'sell' ? 'sell' : order.side === 'buy' ? 'buy' : (fallback?.side ?? 'buy'),
    type: String(order.type ?? 'unknown'),
    ...(price ? { price } : {}),
    amount,
    filled,
    remaining,
    ...(decimalOrUndefined(order.average)
      ? { averagePrice: decimalOrUndefined(order.average)! }
      : {}),
    ...(fee ? { fee: fee.cost } : {}),
    ...(fee?.currency ? { feeCurrency: fee.currency } : {}),
    status,
    raw: {
      venueId,
      id: order.id,
      status: rawStatus,
      amount: order.amount ?? null,
      filled: order.filled ?? null,
      remaining: order.remaining ?? null,
      timestamp: order.timestamp ?? null,
      info: order.info ?? null,
      ...(fee
        ? {
            normalizedFee: {
              cost: fee.cost.toFixed(),
              currency: fee.currency ?? null,
              source: fee.source,
            },
          }
        : {}),
    },
  };
}

function normalizeTrade(trade: Trade, venueId: string, fallbackSymbol?: string): TradeState {
  const id = stringOrUndefined(trade.id) ?? '';
  const orderId = stringOrUndefined(trade.order);
  const clientOrderId = stringOrUndefined(
    (trade as unknown as Record<string, unknown>).clientOrderId,
  );
  const price = decimalOrUndefined(trade.price) ?? ZERO;
  const amount = decimalOrUndefined(trade.amount) ?? ZERO;
  const cost = decimalOrUndefined(trade.cost);
  const fee = decimalOrUndefined(trade.fee?.cost);
  const currency = feeCurrency(trade.fee?.currency);
  const timestamp = normalizeExchangeTimestamp(numberOrUndefined(trade.timestamp));
  return {
    venueId,
    id,
    venueTradeId: id,
    ...(orderId ? { orderId, venueOrderId: orderId } : {}),
    ...(clientOrderId ? { clientOrderId } : {}),
    symbol: stringOrUndefined(trade.symbol) ?? fallbackSymbol ?? '',
    side: trade.side === 'sell' ? 'sell' : 'buy',
    ...(trade.type ? { type: String(trade.type) } : {}),
    price,
    amount,
    ...(cost !== undefined ? { cost } : {}),
    ...(fee !== undefined ? { fee: fee.abs() } : {}),
    ...(currency ? { feeCurrency: currency } : {}),
    ...(trade.takerOrMaker ? { takerOrMaker: String(trade.takerOrMaker) } : {}),
    ...(timestamp !== undefined ? { timestamp } : {}),
    raw: trade,
  };
}

function normalizeBalances(
  venueId: string,
  balances: Balances,
  fetchedAt: number,
): BalanceSnapshot[] {
  const record = balances as unknown as Record<string, unknown>;
  const freeBalances = recordOrUndefined(record.free);
  const usedBalances = recordOrUndefined(record.used);
  const totalBalances = recordOrUndefined(record.total);

  // fetchBalance returns { free: { USDT: ... }, used: ..., total: ... },
  // while CCXT Pro watchBalance resolves { USDT: { free, used, total }, info }.
  if (freeBalances || usedBalances || totalBalances) {
    const currencies = new Set([
      ...Object.keys(freeBalances ?? {}),
      ...Object.keys(usedBalances ?? {}),
      ...Object.keys(totalBalances ?? {}),
    ]);
    return [...currencies].map((currency) => {
      const free = decimalOrUndefined(freeBalances?.[currency]) ?? new Decimal(0);
      const used = decimalOrUndefined(usedBalances?.[currency]) ?? new Decimal(0);
      return {
        venueId,
        accountId: 'default',
        currency,
        free,
        used,
        total: decimalOrUndefined(totalBalances?.[currency]) ?? free.plus(used),
        fetchedAt,
      };
    });
  }

  return Object.entries(record).flatMap(([currency, value]) => {
    if (currency === 'info' || currency === 'timestamp' || currency === 'datetime') return [];
    const balance = recordOrUndefined(value);
    if (!balance) return [];
    const free = decimalOrUndefined(balance.free) ?? new Decimal(0);
    const used = decimalOrUndefined(balance.used) ?? new Decimal(0);
    return [
      {
        venueId,
        accountId: 'default',
        currency,
        free,
        used,
        total: decimalOrUndefined(balance.total) ?? free.plus(used),
        fetchedAt,
      },
    ];
  });
}

function parseWatchArgs(args: WatchStreamArgs | undefined): {
  since?: number;
  limit?: number;
  params?: Record<string, unknown>;
} {
  if (!args) return {};
  const hasNestedArgs =
    args.since !== undefined || args.limit !== undefined || args.params !== undefined;
  if (!hasNestedArgs) return { params: args };
  const since = numberOrUndefined(args.since);
  const limit = numberOrUndefined(args.limit);
  const params = recordOrUndefined(args.params);
  return {
    ...(since !== undefined ? { since } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...(params ? { params } : {}),
  };
}

export interface CcxtAdapterOptions {
  venueId?: string;
  exchangeId: string;
  tier: VenueTier;
  runtime: AdapterRuntime;
  credentials?: ApiCredentials;
  readOnly?: boolean;
  sandbox?: boolean;
  proxyUrl?: string;
  supportsIoc?: boolean;
  supportsFok?: boolean;
  supportsPostOnly?: boolean;
  marketType?: VenueMarketType;
  timeoutMs?: number;
}

export function normalizeCcxtTimeoutMs(value: number | undefined): number {
  if (value === undefined) return 15_000;
  if (!Number.isInteger(value) || value < 1_000 || value > 300_000) {
    throw new Error('timeoutMs must be an integer between 1000 and 300000');
  }
  return value;
}

export class CcxtCexAdapter implements CexAdapter {
  readonly venueId: string;
  readonly tier: VenueTier;
  readonly capabilities: VenueCapabilities;
  readonly requestTimeoutMs: number;
  readonly #exchange: Exchange;
  readonly #exchangeId: string;
  readonly #config: Record<string, unknown>;
  readonly #marketType: VenueMarketType;
  readonly #runtime: AdapterRuntime;
  #proExchange: ProExchangeLike | undefined;
  #proxyConfigured = false;
  #proxyModulesReady = false;
  #proProxyModulesReady = false;
  #consecutiveFailures = 0;
  #degraded = false;

  constructor(options: CcxtAdapterOptions) {
    const Constructor = exchangeRegistry()[options.exchangeId];
    if (!Constructor) throw new Error(`unknown CCXT exchange: ${options.exchangeId}`);
    this.venueId = options.venueId ?? options.exchangeId;
    this.tier = options.tier;
    this.#exchangeId = options.exchangeId;
    this.#marketType = options.marketType ?? 'spot';
    this.#runtime = options.runtime;
    this.requestTimeoutMs = normalizeCcxtTimeoutMs(options.timeoutMs);
    const config: Record<string, unknown> = {
      enableRateLimit: false,
      timeout: this.requestTimeoutMs,
      options: {
        defaultType: this.#marketType === 'perp' ? 'swap' : 'spot',
        // Bitget's fetchTime probe can reset on the same restricted network
        // as currency discovery. Public market loading does not need it; keep
        // private API clock handling separate from this public fallback.
        adjustForTimeDifference: this.#exchangeId !== 'bitget',
        // Gate's CCXT fetchMarkets defaults to spot + swap + future + option.
        // The extra delivery endpoint is irrelevant to S1 and can fail a
        // spot-only probe on its own. Keep the public market load spot-only.
        ...(this.#exchangeId === 'gate' && this.#marketType === 'spot'
          ? { fetchMarkets: { types: ['spot'] } }
          : {}),
      },
    };
    const socksProxy = process.env.ARB_SOCKS_PROXY;
    const httpProxy =
      options.proxyUrl ??
      process.env.ARB_HTTPS_PROXY ??
      process.env.HTTPS_PROXY ??
      process.env.HTTP_PROXY;
    if (socksProxy) {
      config.socksProxy = socksProxy;
      config.wsSocksProxy = socksProxy;
      this.#proxyConfigured = true;
    } else if (httpProxy) {
      config.httpsProxy = httpProxy;
      config.wssProxy = process.env.ARB_WSS_PROXY ?? httpProxy;
      this.#proxyConfigured = true;
    }
    if (options.credentials) {
      config.apiKey = options.credentials.apiKey;
      config.secret = options.credentials.secret;
      if (options.credentials.password) config.password = options.credentials.password;
    }
    this.#config = config;
    this.#exchange = new Constructor(config);
    if (options.sandbox && this.#exchange.setSandboxMode) this.#exchange.setSandboxMode(true);
    const readOnly = options.readOnly ?? true;
    this.capabilities = {
      publicMarketData: true,
      orderBook: true,
      privateBalances: Boolean(options.credentials),
      createOrder: !readOnly && Boolean(options.credentials),
      fetchOrder: !readOnly && Boolean(options.credentials),
      openOrders:
        Boolean(options.credentials) && typeof this.#exchange.fetchOpenOrders === 'function',
      cancelOrder: !readOnly && Boolean(options.credentials),
      depositAddress:
        Boolean(options.credentials) && typeof this.#exchange.fetchDepositAddress === 'function',
      depositHistory:
        Boolean(options.credentials) && typeof this.#exchange.fetchDeposits === 'function',
      withdrawalHistory:
        Boolean(options.credentials) && typeof this.#exchange.fetchWithdrawals === 'function',
      createWithdrawal:
        !readOnly && Boolean(options.credentials) && typeof this.#exchange.withdraw === 'function',
      websocket: Boolean(proExchangeRegistry()[proExchangeId(options.exchangeId)]),
      ioc: options.supportsIoc ?? false,
      fok: options.supportsFok ?? false,
      postOnly: options.supportsPostOnly ?? false,
    };
  }

  setCredentials(credentials: ApiCredentials): void {
    this.#exchange.apiKey = credentials.apiKey;
    this.#exchange.secret = credentials.secret;
    if (credentials.password) this.#exchange.password = credentials.password;
    this.#config.apiKey = credentials.apiKey;
    this.#config.secret = credentials.secret;
    if (credentials.password) this.#config.password = credentials.password;
    if (this.#proExchange) {
      const pro = this.#proExchange as unknown as Record<string, unknown>;
      pro.apiKey = credentials.apiKey;
      pro.secret = credentials.secret;
      if (credentials.password) pro.password = credentials.password;
    }
  }

  private async call<T>(
    privateRequest: boolean,
    operation: () => Promise<T>,
    priority: 'normal' | 'execution' = 'normal',
  ): Promise<T> {
    await this.ensureProxyModules();
    await this.#runtime.rateLimiter.acquire(priority, privateRequest);
    const started = Date.now();
    try {
      const result = await operation();
      const recovered = this.#degraded;
      this.#consecutiveFailures = 0;
      this.#degraded = false;
      this.#runtime.onSuccess?.(Date.now() - started);
      if (recovered) this.#runtime.onRecover?.();
      return result;
    } catch (error) {
      const { message, status, rateLimited, transient } = classifyCcxtFailure(error);
      if (transient) {
        const retryAfterMs = rateLimited
          ? Math.max(1_000, parseRetryAfterMs(error, Date.now()) ?? 60_000)
          : Math.min(60_000, 1_000 * 2 ** this.#consecutiveFailures);
        this.#consecutiveFailures = Math.min(this.#consecutiveFailures + 1, 6);
        this.#degraded = true;
        this.#runtime.rateLimiter.respectRetryAfter(retryAfterMs);
        const now = this.#runtime.clock?.now() ?? Date.now();
        this.#runtime.onBackoff?.({
          backoffUntil: now + retryAfterMs,
          retryAfterMs,
          reason: rateLimited ? 'rate_limited' : `venue_transient_failure:${status ?? message}`,
          consecutiveFailures: this.#consecutiveFailures,
          rateLimited,
        });
      }
      this.#runtime.onFailure?.(Date.now() - started, rateLimited);
      throw error;
    }
  }

  async loadMarkets(): Promise<MarketMetadata[]> {
    let markets: Record<string, Market>;
    try {
      markets = await this.call(false, () => this.#exchange.loadMarkets());
    } catch (error) {
      // CCXT caches the rejected load promise on the exchange instance. Clear
      // it so a later attempt can recover instead of replaying the failure.
      this.clearMarketsLoading();
      if (!this.shouldRetryBitgetSpotWithoutCurrencies(error)) throw error;
      markets = await this.loadBitgetSpotMarketsWithoutCurrencies();
    }
    return Object.values(markets)
      .filter((market) => {
        const typed = market as Market & { spot?: boolean; swap?: boolean };
        return this.#marketType === 'perp' ? typed.swap === true : typed.spot === true;
      })
      .map((market) => toMarket(this.venueId, market, this.#exchange.precisionMode))
      .filter((market): market is MarketMetadata => market !== undefined)
      .map((market) => ({
        ...market,
        supportsIoc: this.capabilities.ioc,
        supportsFok: this.capabilities.fok,
      }));
  }

  private shouldRetryBitgetSpotWithoutCurrencies(error: unknown): boolean {
    if (this.#exchangeId !== 'bitget' || this.#marketType !== 'spot') return false;
    const { status, rateLimited, permissionDenied, transient, message } =
      classifyCcxtFailure(error);
    if (rateLimited || permissionDenied || !transient) return false;
    if (status !== undefined && status >= 400 && status < 500) return false;
    // Only bypass currency discovery when that specific part of Bitget's
    // loadMarkets path failed. A failure of the spot symbol endpoint itself
    // must not be hidden behind a retry that calls the same endpoint again.
    return (
      /\/api\/v2\/spot\/public\/coins/i.test(message) ||
      /\/api\/v2\/margin\/currencies/i.test(message) ||
      /\/api\/v3\/market\/instruments/i.test(message) ||
      /fetchCurrencies/i.test(message)
    );
  }

  private async loadBitgetSpotMarketsWithoutCurrencies(): Promise<Record<string, Market>> {
    const exchange = this.#exchange;
    const previousFetchCurrencies = exchange.has['fetchCurrencies'];
    const exchangeWithSidecars = exchange as unknown as {
      publicMarginGetV2MarginCurrencies?:
        ((params?: Record<string, unknown>) => Promise<unknown>) | undefined;
      publicUtaGetV3MarketInstruments?:
        ((params?: Record<string, unknown>) => Promise<unknown>) | undefined;
    };
    const fetchMarginCurrencies = exchangeWithSidecars.publicMarginGetV2MarginCurrencies;
    const fetchUtaInstruments = exchangeWithSidecars.publicUtaGetV3MarketInstruments;
    if (typeof fetchMarginCurrencies !== 'function' && typeof fetchUtaInstruments !== 'function') {
      return exchange.loadMarkets(true);
    }
    const previousFetchMarkets = exchange.options['fetchMarkets'];
    const hadFetchMarkets = Object.prototype.hasOwnProperty.call(exchange.options, 'fetchMarkets');
    const hadOwnMarginEndpoint = Object.prototype.hasOwnProperty.call(
      exchange,
      'publicMarginGetV2MarginCurrencies',
    );
    const hadOwnUtaEndpoint = Object.prototype.hasOwnProperty.call(
      exchange,
      'publicUtaGetV3MarketInstruments',
    );

    exchange.has['fetchCurrencies'] = false;
    delete exchange.options['cachedCurrencies'];
    exchange.options['fetchMarkets'] = { types: ['spot'] };
    // Bitget's spot market loader also requests margin currencies and UTA
    // instruments. Those endpoints reset alongside /spot/public/coins on some
    // networks; empty sidecar responses are sufficient because S1 only needs
    // spot symbols and fees.
    if (typeof fetchMarginCurrencies === 'function') {
      exchangeWithSidecars.publicMarginGetV2MarginCurrencies = async () => ({ data: [] });
    }
    if (typeof fetchUtaInstruments === 'function') {
      exchangeWithSidecars.publicUtaGetV3MarketInstruments = async () => ({ data: [] });
    }
    try {
      return await this.call(false, () => exchange.loadMarkets(true));
    } catch (error) {
      this.clearMarketsLoading();
      throw error;
    } finally {
      if (hadOwnMarginEndpoint) {
        exchangeWithSidecars.publicMarginGetV2MarginCurrencies = fetchMarginCurrencies;
      } else {
        delete exchangeWithSidecars.publicMarginGetV2MarginCurrencies;
      }
      if (hadOwnUtaEndpoint) {
        exchangeWithSidecars.publicUtaGetV3MarketInstruments = fetchUtaInstruments;
      } else {
        delete exchangeWithSidecars.publicUtaGetV3MarketInstruments;
      }
      if (previousFetchCurrencies === undefined) delete exchange.has['fetchCurrencies'];
      else exchange.has['fetchCurrencies'] = previousFetchCurrencies;
      delete exchange.options['cachedCurrencies'];
      if (hadFetchMarkets) exchange.options['fetchMarkets'] = previousFetchMarkets;
      else delete exchange.options['fetchMarkets'];
    }
  }

  private clearMarketsLoading(): void {
    (
      this.#exchange as unknown as {
        marketsLoading?: Promise<Record<string, Market>> | undefined;
      }
    ).marketsLoading = undefined;
  }

  async fetchOrderBook(symbol: string, depth: number): Promise<OrderBookSnapshot> {
    if (!Number.isInteger(depth) || depth <= 0) throw new Error('depth must be a positive integer');
    const book = await this.call(false, () =>
      this.#exchange.fetchOrderBook(symbol, this.restDepth(depth)),
    );
    const fetchedAt = this.#runtime.clock?.now() ?? Date.now();
    return this.normalizeBook(symbol, book, fetchedAt);
  }

  async fetchTradingFees(): Promise<Record<string, { takerBps?: Decimal; makerBps?: Decimal }>> {
    const target = this.#exchange as unknown as {
      fetchTradingFees?: () => Promise<Record<string, { taker?: unknown; maker?: unknown }>>;
    };
    if (typeof target.fetchTradingFees !== 'function') return {};
    const fees = await this.call(
      true,
      () => target.fetchTradingFees!.call(this.#exchange),
      'execution',
    );
    const result: Record<string, { takerBps?: Decimal; makerBps?: Decimal }> = {};
    for (const [symbol, fee] of Object.entries(fees ?? {})) {
      const taker = decimalOrUndefined(fee.taker);
      const maker = decimalOrUndefined(fee.maker);
      result[symbol] = {
        ...(taker ? { takerBps: taker.mul(10_000) } : {}),
        ...(maker ? { makerBps: maker.mul(10_000) } : {}),
      };
    }
    return result;
  }

  async fetchOHLCV(
    symbol: string,
    timeframe: string,
    since: number,
    limit: number,
  ): Promise<OhlcvCandle[]> {
    if (!Number.isFinite(since) || since <= 0) throw new Error('OHLCV since must be positive');
    if (!Number.isInteger(limit) || limit <= 0) throw new Error('OHLCV limit must be positive');
    const rows = await this.call(false, () =>
      this.#exchange.fetchOHLCV(symbol, timeframe, since, Math.min(limit, 1000)),
    );
    return rows.flatMap((row) => {
      const timestamp = Number(row[0]);
      const open = decimalOrUndefined(row[1]);
      const high = decimalOrUndefined(row[2]);
      const low = decimalOrUndefined(row[3]);
      const close = decimalOrUndefined(row[4]);
      const volume = decimalOrUndefined(row[5]);
      if (
        !Number.isFinite(timestamp) ||
        timestamp <= 0 ||
        open === undefined ||
        high === undefined ||
        low === undefined ||
        close === undefined ||
        volume === undefined
      ) {
        return [];
      }
      return [{ timestamp, open, high, low, close, volume }];
    });
  }

  async watchOrderBook(
    symbol: string,
    depth: number,
    onBook: (book: OrderBookSnapshot) => void,
    signal?: AbortSignal,
  ): Promise<void> {
    if (!Number.isInteger(depth) || depth <= 0) throw new Error('depth must be a positive integer');
    const exchange = this.proExchange();
    await this.ensureProProxyModules(exchange);
    while (!signal?.aborted) {
      let book: OrderBook;
      try {
        book = await exchange.watchOrderBook(symbol, this.wsDepth(depth));
      } catch (error) {
        if (classifyCcxtFailure(error).rateLimited) {
          await this.discardProExchange(exchange);
        }
        throw error;
      }
      if (signal?.aborted) return;
      const receivedAt = this.#runtime.clock?.now() ?? Date.now();
      onBook(this.normalizeBook(symbol, book, receivedAt, 'websocket'));
    }
  }

  async watchOrders(
    symbol: string | undefined,
    args: WatchStreamArgs | undefined,
    onOrders: (orders: OrderState[]) => void,
    signal?: AbortSignal,
  ): Promise<void> {
    const exchange = this.proExchange();
    const watch = exchange.watchOrders;
    if (typeof watch !== 'function') {
      throw new Error(`CCXT Pro does not support watchOrders for ${this.#exchangeId}`);
    }
    await this.ensureProProxyModules(exchange);
    const parsed = parseWatchArgs(args);
    while (!signal?.aborted) {
      const orders = await watch.call(exchange, symbol, parsed.since, parsed.limit, parsed.params);
      if (signal?.aborted) return;
      onOrders(orders.map((order) => normalizeOrder(order, this.venueId)));
    }
  }

  async watchMyTrades(
    symbol: string | undefined,
    args: WatchStreamArgs | undefined,
    onTrades: (trades: TradeState[]) => void,
    signal?: AbortSignal,
  ): Promise<void> {
    const exchange = this.proExchange();
    const watch = exchange.watchMyTrades;
    if (typeof watch !== 'function') {
      throw new Error(`CCXT Pro does not support watchMyTrades for ${this.#exchangeId}`);
    }
    await this.ensureProProxyModules(exchange);
    const parsed = parseWatchArgs(args);
    while (!signal?.aborted) {
      const trades = await watch.call(exchange, symbol, parsed.since, parsed.limit, parsed.params);
      if (signal?.aborted) return;
      onTrades(trades.map((trade) => normalizeTrade(trade, this.venueId, symbol)));
    }
  }

  watchBalance(
    args: WatchStreamArgs | undefined,
    onBalance: (balances: BalanceSnapshot[]) => void,
    signal?: AbortSignal,
  ): Promise<void>;
  watchBalance(
    symbol: string | undefined,
    args: WatchStreamArgs | undefined,
    onBalance: (balances: BalanceSnapshot[]) => void,
    signal?: AbortSignal,
  ): Promise<void>;
  async watchBalance(
    argsOrSymbol: WatchStreamArgs | string | undefined,
    argsOrCallback: WatchStreamArgs | ((balances: BalanceSnapshot[]) => void) | undefined,
    callbackOrSignal?: ((balances: BalanceSnapshot[]) => void) | AbortSignal,
    signal?: AbortSignal,
  ): Promise<void> {
    let args: WatchStreamArgs | undefined;
    let onBalance: ((balances: BalanceSnapshot[]) => void) | undefined;
    let abortSignal = signal;
    if (typeof argsOrCallback === 'function') {
      args = typeof argsOrSymbol === 'string' ? undefined : argsOrSymbol;
      onBalance = argsOrCallback;
      if (callbackOrSignal instanceof AbortSignal) abortSignal = callbackOrSignal;
    } else {
      args = argsOrCallback;
      if (typeof callbackOrSignal === 'function') onBalance = callbackOrSignal;
      else if (callbackOrSignal instanceof AbortSignal) abortSignal = callbackOrSignal;
    }
    if (!onBalance) throw new Error('watchBalance requires a callback');

    const exchange = this.proExchange();
    const watch = exchange.watchBalance;
    if (typeof watch !== 'function') {
      throw new Error(`CCXT Pro does not support watchBalance for ${this.#exchangeId}`);
    }
    await this.ensureProProxyModules(exchange);
    const parsed = parseWatchArgs(args);
    while (!abortSignal?.aborted) {
      const balances = await watch.call(exchange, parsed.params);
      if (abortSignal?.aborted) return;
      const fetchedAt = this.#runtime.clock?.now() ?? Date.now();
      onBalance(normalizeBalances(this.venueId, balances, fetchedAt));
    }
  }

  async close(): Promise<void> {
    if (this.#proExchange) {
      try {
        await this.#proExchange.close();
      } catch {
        // ignore shutdown errors
      }
      this.#proExchange = undefined;
    }
    const maybeClose = (this.#exchange as unknown as { close?: () => Promise<void> }).close;
    if (typeof maybeClose === 'function') {
      try {
        await maybeClose.call(this.#exchange);
      } catch {
        // ignore shutdown errors
      }
    }
  }

  private proExchange(): ProExchangeLike {
    if (this.#proExchange) return this.#proExchange;
    const id = proExchangeId(this.#exchangeId);
    const Constructor = proExchangeRegistry()[id];
    if (!Constructor) throw new Error(`CCXT pro does not support ${this.#exchangeId}`);
    this.#proExchange = new Constructor({ ...this.#config });
    return this.#proExchange;
  }

  private async discardProExchange(exchange: ProExchangeLike): Promise<void> {
    if (this.#proExchange !== exchange) return;
    // CCXT Pro can cache a rejected watch promise. Drop the failed client so
    // the caller's next subscription attempt constructs a clean instance.
    this.#proExchange = undefined;
    this.#proProxyModulesReady = false;
    try {
      await exchange.close();
    } catch {
      // A fresh client is still required even when shutdown itself fails.
    }
  }

  private async ensureProxyModules(): Promise<void> {
    if (!this.#proxyConfigured || this.#proxyModulesReady) return;
    const target = this.#exchange as unknown as { loadProxyModules?: () => Promise<void> };
    if (typeof target.loadProxyModules === 'function') await target.loadProxyModules();
    this.#proxyModulesReady = true;
  }

  private restDepth(depth: number): number {
    if (this.#exchangeId === 'kucoin') return depth <= 20 ? 20 : 100;
    if (this.#exchangeId === 'bitfinex') return depth <= 25 ? 25 : 100;
    if (this.#exchangeId === 'kraken') {
      if (depth <= 10) return 10;
      if (depth <= 25) return 25;
      if (depth <= 100) return 100;
      return 500;
    }
    return depth;
  }

  private wsDepth(depth: number): number {
    if (this.#exchangeId === 'bybit') {
      if (depth <= 1) return 1;
      if (depth <= 50) return 50;
      if (depth <= 200) return 200;
      return 1000;
    }
    if (this.#exchangeId === 'kraken') {
      if (depth <= 10) return 10;
      if (depth <= 25) return 25;
      if (depth <= 100) return 100;
      if (depth <= 500) return 500;
      return 1000;
    }
    if (this.#exchangeId === 'kucoin') return depth <= 20 ? 20 : 100;
    if (this.#exchangeId === 'bitfinex') return depth <= 25 ? 25 : 100;
    return depth;
  }

  private async ensureProProxyModules(exchange: ProExchangeLike): Promise<void> {
    if (!this.#proxyConfigured || this.#proProxyModulesReady) return;
    const target = exchange as unknown as { loadProxyModules?: () => Promise<void> };
    if (typeof target.loadProxyModules === 'function') await target.loadProxyModules();
    this.#proProxyModulesReady = true;
  }

  async fetchTickers(): Promise<TickerSnapshot[]> {
    const tickers = await this.call(false, () => this.#exchange.fetchTickers());
    const fetchedAt = this.#runtime.clock?.now() ?? Date.now();
    return Object.values(tickers).flatMap((ticker) => {
      if (!ticker.symbol) return [];
      const last = decimalOrUndefined(ticker.last);
      const bid = decimalOrUndefined(ticker.bid);
      const ask = decimalOrUndefined(ticker.ask);
      const baseVolume = decimalOrUndefined(ticker.baseVolume);
      const quoteVolume = decimalOrUndefined(ticker.quoteVolume);
      return [
        {
          venueId: this.venueId,
          exchangeSymbol: ticker.symbol,
          ...(last ? { last } : {}),
          ...(bid ? { bid } : {}),
          ...(ask ? { ask } : {}),
          ...(baseVolume ? { baseVolume } : {}),
          ...(quoteVolume ? { quoteVolume } : {}),
          timestamp: typeof ticker.timestamp === 'number' ? ticker.timestamp : fetchedAt,
        },
      ];
    });
  }

  private normalizeBook(
    symbol: string,
    book: OrderBook,
    fetchedAt: number,
    source: 'rest' | 'websocket' = 'rest',
  ): OrderBookSnapshot {
    const sequence = numberOrUndefined((book as { nonce?: unknown }).nonce);
    const rawExchangeTimestamp = normalizeExchangeTimestamp(numberOrUndefined(book.timestamp));
    // Some venues expose the snapshot/last-change time rather than the message
    // arrival time. Do not report an obviously old timestamp as if it described
    // this fetch; local receivedAt remains the authoritative freshness signal.
    const exchangeTimestamp =
      rawExchangeTimestamp !== undefined && fetchedAt - rawExchangeTimestamp > 5_000
        ? undefined
        : rawExchangeTimestamp;
    const levels = (values: unknown): Array<{ price: Decimal; amount: Decimal }> => {
      if (!Array.isArray(values)) return [];
      return values
        .filter((level): level is [unknown, unknown] => Array.isArray(level) && level.length >= 2)
        .map(([price, amount]) => ({
          price: new Decimal(String(price)),
          amount: new Decimal(String(amount)),
        }))
        .filter((level) => level.price.isFinite() && level.amount.isFinite());
    };
    return {
      venueId: this.venueId,
      exchangeSymbol: symbol,
      fetchedAt,
      receivedAt: fetchedAt,
      ...(exchangeTimestamp !== undefined ? { exchangeTimestamp } : {}),
      ...(sequence !== undefined ? { sequence } : {}),
      asks: levels(book.asks),
      bids: levels(book.bids),
      source,
    };
  }

  async fetchCurrencies(): Promise<CurrencyMetadata[]> {
    const currencies = await this.call(false, () => this.#exchange.fetchCurrencies());
    return Object.values(currencies).map((currency) => ({
      venueId: this.venueId,
      code: currency.code,
      networks: Object.entries(currency.networks ?? {}).map(([network, data]) => {
        const networkData = data as typeof data & {
          withdraw?: boolean;
          deposit?: boolean;
          fee?: unknown;
          address?: unknown;
          info?: unknown;
          limits?: {
            withdraw?: { min?: unknown };
            deposit?: { min?: unknown };
          };
        };
        const normalizedNetwork = normalizeCurrencyNetwork(network);
        const withdrawFee = decimalOrUndefined(networkData.fee);
        const minWithdrawAmount = decimalOrUndefined(networkData.limits?.withdraw?.min);
        const minDepositAmount = decimalOrUndefined(networkData.limits?.deposit?.min);
        const address = extractContractAddress(
          networkData as unknown as Record<string, unknown>,
          normalizedNetwork,
        );
        return {
          network: normalizedNetwork,
          nativeName: network,
          ...(address ? { address } : {}),
          withdrawEnabled: Boolean(networkData.withdraw),
          depositEnabled: Boolean(networkData.deposit),
          ...(withdrawFee ? { withdrawFee } : {}),
          ...(minWithdrawAmount ? { minWithdrawAmount } : {}),
          ...(minDepositAmount ? { minDepositAmount } : {}),
          canArriveQuickly: normalizedNetwork === 'BSC',
        };
      }),
    }));
  }

  async fetchBalances(keys: ApiCredentials): Promise<BalanceSnapshot[]> {
    this.setCredentials(keys);
    const balances = await this.call(true, () => this.#exchange.fetchBalance(), 'execution');
    const fetchedAt = this.#runtime.clock?.now() ?? Date.now();
    return normalizeBalances(this.venueId, balances, fetchedAt);
  }

  async fetchAccountStatus(
    request: AccountStatusRequest,
    keys: ApiCredentials,
  ): Promise<AccountStatusSnapshot> {
    const observedAt = this.#runtime.clock?.now() ?? Date.now();
    if (this.#exchangeId === 'bitget') {
      this.setCredentials(keys);
      const errors: string[] = [];
      let balancesRead: AccountCapabilityObservation = 'unknown';
      try {
        await this.call(true, () => this.#exchange.fetchBalance(), 'execution');
        balancesRead = 'observed_allowed';
      } catch (error) {
        errors.push(
          `balance_read_failed:${error instanceof Error ? error.message : String(error)}`,
        );
      }
      let openOrdersRead: AccountCapabilityObservation = 'unknown';
      const symbol = request.requiredPairs?.[0];
      if (symbol) {
        try {
          await this.call(true, () => this.#exchange.fetchOpenOrders(symbol), 'execution');
          openOrdersRead = 'observed_allowed';
        } catch {
          openOrdersRead = 'unknown';
        }
      }
      return {
        venueId: this.venueId,
        observedAt,
        authenticated: errors.length === 0,
        capabilities: {
          balancesRead,
          openOrdersRead,
          trading: 'unknown',
          withdrawal: 'unknown',
        },
        errors,
      };
    }
    if (this.#exchangeId !== 'gate') {
      return {
        venueId: this.venueId,
        observedAt,
        authenticated: false,
        capabilities: {
          balancesRead: 'unsupported',
          openOrdersRead: 'unsupported',
          trading: 'unknown',
          withdrawal: 'unknown',
        },
        errors: ['account_status_unsupported'],
      };
    }
    const exchange = this.#exchange as unknown as {
      privateAccountGetDetail?: () => Promise<unknown>;
    };
    if (typeof exchange.privateAccountGetDetail !== 'function') {
      throw new Error('Gate account-detail API is unavailable in this CCXT build');
    }
    this.setCredentials(keys);
    const response = await this.call(true, () => exchange.privateAccountGetDetail!(), 'execution');
    const row = gateAccountDetailRecord(response);
    const errors: string[] = [];
    const userId = stringOrUndefined(row.user_id);
    if (!userId) errors.push('gate_account_id_missing');

    const rawIpWhitelist = row.ip_whitelist;
    const ipList = Array.isArray(rawIpWhitelist)
      ? rawIpWhitelist
          .map((value) => stringOrUndefined(value))
          .filter((value): value is string => Boolean(value))
          .sort()
      : undefined;
    if (!Array.isArray(rawIpWhitelist)) errors.push('gate_ip_whitelist_missing');

    const rawPairs = row.currency_pairs;
    if (!Array.isArray(rawPairs)) errors.push('gate_currency_pairs_missing');
    const requiredPairsAllowed = gateRequiredPairsAllowed(rawPairs, request.requiredPairs ?? []);
    const pairCount = Array.isArray(rawPairs) ? rawPairs.length : undefined;

    const key = gateAccountDetailRecord(row.key);
    const mode = numberOrUndefined(key.mode);
    const accountMode = mode === 2 ? 'unified' : mode === 1 ? 'classic' : 'unknown';

    return {
      venueId: this.venueId,
      observedAt,
      authenticated: true,
      ...(userId ? { accountIdHash: statusDigest(userId) } : {}),
      accountMode,
      ipWhitelist: {
        supported: true,
        present: Array.isArray(rawIpWhitelist),
        count: ipList?.length ?? 0,
        ...(ipList ? { digest: statusDigest(JSON.stringify(ipList)) } : {}),
        currentIpAccepted: (ipList?.length ?? 0) > 0,
      },
      pairWhitelist: {
        supported: true,
        ...(pairCount !== undefined ? { count: pairCount } : {}),
        ...(Array.isArray(rawPairs)
          ? { digest: statusDigest(JSON.stringify(rawPairs.map(String).sort())) }
          : {}),
        ...(requiredPairsAllowed !== undefined ? { requiredPairsAllowed } : {}),
      },
      capabilities: {
        balancesRead: 'unknown',
        openOrdersRead: 'unknown',
        trading: 'unknown',
        withdrawal: 'unknown',
      },
      errors,
    };
  }

  async fetchDepositAddress(
    currency: string,
    network: string,
    keys: ApiCredentials,
  ): Promise<DepositAddress> {
    if (!this.capabilities.depositAddress) {
      throw new Error(`${this.venueId} deposit-address API is not available`);
    }
    this.setCredentials(keys);
    const requestNetwork = ccxtNetworkCode(this.#exchangeId, network);
    const response = await this.call(
      true,
      () => this.#exchange.fetchDepositAddress(currency, { network: requestNetwork }),
      'execution',
    );
    const record = response as unknown as Record<string, unknown>;
    const address = stringOrUndefined(record.address);
    if (!address) throw new Error(`${this.venueId} deposit address response is missing address`);
    const returnedNetwork = stringOrUndefined(record.network) ?? network;
    if (!networksMatch(returnedNetwork, network)) {
      throw new Error(
        `${this.venueId} deposit address network mismatch: ${returnedNetwork} != ${network}`,
      );
    }
    const tag = stringOrUndefined(record.tag);
    return {
      venueId: this.venueId,
      currency: currency.toUpperCase(),
      network: returnedNetwork,
      address,
      ...(tag ? { tag } : {}),
      fetchedAt: Date.now(),
      raw: response,
    };
  }

  async fetchDeposits(query: TransferQuery, keys: ApiCredentials): Promise<TransferRecord[]> {
    if (!this.capabilities.depositHistory) {
      throw new Error(`${this.venueId} deposit-history API is not available`);
    }
    this.setCredentials(keys);
    const rows = await this.call(
      true,
      () => this.#exchange.fetchDeposits(query.currency, query.since, query.limit),
      'execution',
    );
    return rows
      .map((row) =>
        normalizeCcxtTransfer(this.venueId, 'deposit', row as unknown as Record<string, unknown>),
      )
      .filter((record) => transferMatchesQuery(record, query));
  }

  async fetchWithdrawals(query: TransferQuery, keys: ApiCredentials): Promise<TransferRecord[]> {
    if (!this.capabilities.withdrawalHistory) {
      throw new Error(`${this.venueId} withdrawal-history API is not available`);
    }
    this.setCredentials(keys);
    const rows = await this.call(
      true,
      () => this.#exchange.fetchWithdrawals(query.currency, query.since, query.limit),
      'execution',
    );
    return rows
      .map((row) =>
        normalizeCcxtTransfer(
          this.venueId,
          'withdrawal',
          row as unknown as Record<string, unknown>,
        ),
      )
      .filter((record) => transferMatchesQuery(record, query));
  }

  async createWithdrawal(
    request: WithdrawalRequest,
    keys: ApiCredentials,
  ): Promise<WithdrawalSubmission> {
    if (!this.capabilities.createWithdrawal) {
      throw new Error(`${this.venueId} withdrawal API is not enabled for this adapter`);
    }
    this.setCredentials(keys);
    const tag = normalizeAddressTag(request.tag);
    const requestNetwork = ccxtNetworkCode(this.#exchangeId, request.network);
    const params: Record<string, unknown> = {
      network: requestNetwork,
      ...(tag ? { tag } : {}),
    };
    const response = await this.call(
      true,
      () =>
        this.#exchange.withdraw(
          request.currency,
          request.amount.toFixed() as unknown as number,
          request.address,
          params,
        ),
      'execution',
    );
    const record = normalizeCcxtTransfer(
      this.venueId,
      'withdrawal',
      response as unknown as Record<string, unknown>,
    );
    return {
      venueId: this.venueId,
      ...(record.id ? { id: record.id } : {}),
      currency: record.currency || request.currency.toUpperCase(),
      network: record.network ?? request.network,
      address: record.address ?? request.address,
      ...(record.tag ? { tag: record.tag } : {}),
      amount: record.amount.gt(0) ? record.amount : request.amount,
      status: record.status,
      ...(record.fee !== undefined ? { fee: record.fee } : {}),
      ...(record.txId ? { txId: record.txId } : {}),
      ...(record.createdAt !== undefined ? { createdAt: record.createdAt } : {}),
      ...(record.updatedAt !== undefined ? { updatedAt: record.updatedAt } : {}),
      raw: record.raw,
    };
  }

  async createOrder(request: OrderRequest, keys: ApiCredentials): Promise<OrderState> {
    this.setCredentials(keys);
    const params: Record<string, unknown> = {};
    if (request.clientOrderId) params.clientOrderId = request.clientOrderId;
    if (request.timeInForce) params.timeInForce = request.timeInForce;
    if (request.postOnly === true) {
      if (!this.capabilities.postOnly) {
        throw new Error(`${this.venueId} post-only orders are not enabled for this adapter`);
      }
      if (request.type !== 'limit') {
        throw new Error('post-only orders must be limit orders');
      }
      if (request.timeInForce === 'IOC' || request.timeInForce === 'FOK') {
        throw new Error('post-only orders cannot use IOC or FOK time in force');
      }
      // CCXT's unified postOnly flag maps to each venue's native flag (for
      // example Gate's poc tif and Bitget's post_only force). Never retry a
      // post-only rejection without this flag.
      params.postOnly = true;
    }
    const order = await this.call(
      true,
      () =>
        this.#exchange.createOrder(
          request.symbol,
          request.type,
          request.side,
          // CCXT forwards these values unchanged; exact decimal strings avoid binary-float drift.
          request.amount.toFixed() as unknown as number,
          request.price?.toFixed() as unknown as number | undefined,
          params,
        ),
      'execution',
    );
    const normalized = normalizeOrder(order, this.venueId, {
      amount: request.amount,
      ...(request.price ? { price: request.price } : {}),
      side: request.side,
      symbol: request.symbol,
    });
    if (normalized.status !== 'unknown' || order.id === undefined || order.id === null) {
      return normalized;
    }
    // Bitget's spot create-order response can contain only the order id. Never
    // turn that into a synthetic zero-fill; query the venue order by id until it
    // exposes a terminal state, while keeping the request amount as a fallback.
    let latest = normalized;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100 * (attempt + 1)));
      try {
        let fetched = await this.fetchOrder(
          {
            venueOrderId: normalized.venueOrderId,
            ...(request.clientOrderId ? { clientOrderId: request.clientOrderId } : {}),
            symbol: request.symbol,
          },
          keys,
        );
        if (!fetched.amount.gt(0)) {
          fetched = {
            ...fetched,
            amount: request.amount,
            remaining: request.amount.minus(fetched.filled),
            ...(fetched.price || !request.price ? {} : { price: request.price }),
            symbol: fetched.symbol || request.symbol,
          };
        }
        latest = fetched;
        if (fetched.status !== 'unknown') return fetched;
      } catch (error) {
        latest = {
          ...latest,
          raw: {
            ...(latest.raw && typeof latest.raw === 'object' ? latest.raw : {}),
            lookupError: String(error),
            lookupAttempt: attempt + 1,
          },
        };
      }
    }
    return latest;
  }

  async fetchOrder(request: OrderQuery, keys: ApiCredentials): Promise<OrderState> {
    this.setCredentials(keys);
    const identifier = request.venueOrderId ?? request.clientOrderId;
    if (!identifier) throw new Error('venueOrderId or clientOrderId is required');
    const params: Record<string, unknown> = {};
    if (request.clientOrderId) params.clientOrderId = request.clientOrderId;
    const order = await this.call(
      true,
      () => this.#exchange.fetchOrder(identifier, request.symbol, params),
      'execution',
    );
    return normalizeOrder(order, this.venueId);
  }

  async fetchOpenOrders(request: OpenOrdersQuery, keys: ApiCredentials): Promise<OrderState[]> {
    this.setCredentials(keys);
    const orders = await this.call(
      true,
      () => this.#exchange.fetchOpenOrders(request.symbol, undefined, undefined),
      'execution',
    );
    return orders.map((order) => normalizeOrder(order, this.venueId));
  }

  async cancelOrder(request: OrderQuery, keys: ApiCredentials): Promise<OrderState> {
    this.setCredentials(keys);
    const identifier = request.venueOrderId ?? request.clientOrderId;
    if (!identifier) throw new Error('venueOrderId or clientOrderId is required');
    const params: Record<string, unknown> = {};
    if (request.clientOrderId) params.clientOrderId = request.clientOrderId;
    const order = await this.call(
      true,
      () => this.#exchange.cancelOrder(identifier, request.symbol, params),
      'execution',
    );
    return normalizeOrder(order, this.venueId);
  }
}

export const CCXT_EXCHANGE_IDS: Readonly<Record<string, string>> = {
  gateio: 'gate',
  cryptocom: 'cryptocom',
};

export function resolveCcxtExchangeId(venueId: string): string {
  return venueDefinition(venueId)?.ccxtId ?? CCXT_EXCHANGE_IDS[venueId] ?? venueId;
}

export const CEX_TIERS: Readonly<Record<string, VenueTier>> = {
  ...Object.fromEntries(
    Object.values(VENUE_CATALOG)
      .filter((venue) => venue.kind === 'cex')
      .map((venue) => [venue.id, venue.tier]),
  ),
};

export function createCcxtAdapter(
  exchangeId: keyof typeof CEX_TIERS | string,
  runtime: AdapterRuntime,
  options: {
    credentials?: ApiCredentials;
    readOnly?: boolean;
    sandbox?: boolean;
    proxyUrl?: string;
    supportsIoc?: boolean;
    supportsFok?: boolean;
    supportsPostOnly?: boolean;
    tier?: VenueTier;
    marketType?: VenueMarketType;
    timeoutMs?: number;
  } = {},
): CcxtCexAdapter {
  if (exchangeId === 'hotcoin') {
    throw new Error('Hotcoin requires HotcoinAdapter, not createCcxtAdapter');
  }
  const definition = venueDefinition(exchangeId);
  const tier = options.tier ?? definition?.tier ?? CEX_TIERS[exchangeId] ?? 'B';
  const marketType = options.marketType ?? definition?.marketType ?? 'spot';
  const resolvedExchangeId = resolveCcxtExchangeId(exchangeId);
  const supportsPostOnly =
    options.supportsPostOnly ?? (resolvedExchangeId === 'gate' || resolvedExchangeId === 'bitget');
  return new CcxtCexAdapter({
    venueId: exchangeId,
    exchangeId: resolvedExchangeId,
    tier,
    marketType,
    runtime,
    ...(options.credentials ? { credentials: options.credentials } : {}),
    ...(options.readOnly !== undefined ? { readOnly: options.readOnly } : {}),
    ...(options.sandbox !== undefined ? { sandbox: options.sandbox } : {}),
    ...(options.proxyUrl !== undefined ? { proxyUrl: options.proxyUrl } : {}),
    ...(options.supportsIoc !== undefined ? { supportsIoc: options.supportsIoc } : {}),
    ...(options.supportsFok !== undefined ? { supportsFok: options.supportsFok } : {}),
    supportsPostOnly,
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
  });
}

export function createPublicRuntime(
  requestsPerSecond = 2,
  clock?: Clock,
  callbacks: Pick<AdapterRuntime, 'onSuccess' | 'onFailure' | 'onBackoff' | 'onRecover'> = {},
): AdapterRuntime {
  return {
    rateLimiter: new TokenBucketRateLimiter(
      {
        requestsPerSecond,
        burst: Math.max(1, requestsPerSecond),
        costPublic: 1,
        costPrivate: 1,
        respectRetryAfter: true,
      },
      clock,
    ),
    ...(clock ? { clock } : {}),
    ...(callbacks.onSuccess ? { onSuccess: callbacks.onSuccess } : {}),
    ...(callbacks.onFailure ? { onFailure: callbacks.onFailure } : {}),
    ...(callbacks.onBackoff ? { onBackoff: callbacks.onBackoff } : {}),
    ...(callbacks.onRecover ? { onRecover: callbacks.onRecover } : {}),
  };
}

export type { HealthState };
