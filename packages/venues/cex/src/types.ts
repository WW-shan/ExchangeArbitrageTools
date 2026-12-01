import {
  Decimal,
  TokenBucketRateLimiter,
  type Clock,
  type CurrencyMetadata,
  type MarketMetadata,
  type OhlcvCandle,
  type OrderBookSnapshot,
  type TickerSnapshot,
  type VenueTier,
} from '@arb/core';

export interface ApiCredentials {
  apiKey: string;
  secret: string;
  password?: string;
}

export interface VenueCapabilities {
  publicMarketData: boolean;
  orderBook: boolean;
  privateBalances: boolean;
  createOrder: boolean;
  fetchOrder: boolean;
  openOrders?: boolean;
  cancelOrder: boolean;
  depositAddress?: boolean;
  depositHistory?: boolean;
  withdrawalHistory?: boolean;
  createWithdrawal?: boolean;
  websocket: boolean;
  ioc: boolean;
  fok: boolean;
  /**
   * Whether the adapter may submit post-only orders. Optional at the type
   * level only because the custom Hotcoin adapter predates this capability;
   * the CCXT factory always reports an explicit boolean.
   */
  postOnly?: boolean;
}

export type TransferDirection = 'deposit' | 'withdrawal';

export type TransferStatus =
  'pending' | 'processing' | 'completed' | 'failed' | 'canceled' | 'unknown';

export interface DepositAddress {
  venueId: string;
  currency: string;
  network: string;
  address: string;
  tag?: string;
  fetchedAt: number;
  raw: unknown;
}

export interface TransferQuery {
  currency: string;
  network?: string;
  id?: string;
  txId?: string;
  since?: number;
  limit?: number;
}

export interface TransferRecord {
  venueId: string;
  id: string;
  direction: TransferDirection;
  currency: string;
  network?: string;
  address?: string;
  tag?: string;
  amount: Decimal;
  fee?: Decimal;
  txId?: string;
  status: TransferStatus;
  createdAt?: number;
  updatedAt?: number;
  raw: unknown;
}

export interface WithdrawalRequest {
  currency: string;
  network: string;
  amount: Decimal;
  address: string;
  tag?: string;
  remark?: string;
}

export interface WithdrawalSubmission {
  venueId: string;
  id?: string;
  currency: string;
  network?: string;
  address?: string;
  tag?: string;
  amount: Decimal;
  fee?: Decimal;
  txId?: string;
  status: TransferStatus;
  createdAt?: number;
  updatedAt?: number;
  raw: unknown;
}

export interface OrderRequest {
  symbol: string;
  side: 'buy' | 'sell';
  type: 'limit' | 'market';
  amount: Decimal;
  price?: Decimal;
  timeInForce?: 'GTC' | 'IOC' | 'FOK';
  postOnly?: boolean;
  clientOrderId: string;
}

export interface WatchStreamArgs {
  since?: number;
  limit?: number;
  params?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface OrderState {
  venueOrderId: string;
  clientOrderId?: string;
  symbol: string;
  side: 'buy' | 'sell';
  type: string;
  price?: Decimal;
  amount: Decimal;
  filled: Decimal;
  remaining: Decimal;
  averagePrice?: Decimal;
  fee?: Decimal;
  feeCurrency?: string;
  status: 'open' | 'closed' | 'canceled' | 'rejected' | 'unknown';
  raw: unknown;
}

export interface TradeState {
  venueId: string;
  id: string;
  venueTradeId: string;
  orderId?: string;
  venueOrderId?: string;
  clientOrderId?: string;
  symbol: string;
  side: 'buy' | 'sell';
  type?: string;
  price: Decimal;
  amount: Decimal;
  cost?: Decimal;
  fee?: Decimal;
  feeCurrency?: string;
  takerOrMaker?: 'taker' | 'maker' | string;
  timestamp?: number;
  raw: unknown;
}

export interface OrderQuery {
  venueOrderId?: string;
  clientOrderId?: string;
  symbol?: string;
}

export interface OpenOrdersQuery {
  symbol?: string;
}

export interface BalanceSnapshot {
  venueId: string;
  accountId: string;
  currency: string;
  free: Decimal;
  used: Decimal;
  total: Decimal;
  fetchedAt: number;
}

export type AccountCapabilityObservation =
  'observed_allowed' | 'observed_denied' | 'unsupported' | 'unknown';

export interface AccountStatusRequest {
  requiredPairs?: readonly string[];
}

export interface AccountWhitelistObservation {
  supported: boolean;
  present?: boolean;
  count?: number;
  digest?: string;
  currentIpAccepted?: boolean;
}

export interface AccountPairWhitelistObservation {
  supported: boolean;
  count?: number;
  digest?: string;
  requiredPairsAllowed?: boolean;
}

export interface AccountStatusSnapshot {
  venueId: string;
  observedAt: number;
  authenticated: boolean;
  accountIdHash?: string;
  accountMode?: 'classic' | 'unified' | 'unknown';
  ipWhitelist?: AccountWhitelistObservation;
  pairWhitelist?: AccountPairWhitelistObservation;
  capabilities: {
    balancesRead: AccountCapabilityObservation;
    openOrdersRead: AccountCapabilityObservation;
    trading: AccountCapabilityObservation;
    withdrawal: AccountCapabilityObservation;
  };
  errors: string[];
}

export interface CexAdapter {
  readonly venueId: string;
  readonly tier: VenueTier;
  readonly capabilities: VenueCapabilities;
  loadMarkets(): Promise<MarketMetadata[]>;
  fetchTickers?(): Promise<TickerSnapshot[]>;
  fetchOHLCV?(
    symbol: string,
    timeframe: string,
    since: number,
    limit: number,
  ): Promise<OhlcvCandle[]>;
  fetchTradingFees?(): Promise<Record<string, { takerBps?: Decimal; makerBps?: Decimal }>>;
  fetchOrderBook(symbol: string, depth: number): Promise<OrderBookSnapshot>;
  watchOrderBook?(
    symbol: string,
    depth: number,
    onBook: (book: OrderBookSnapshot) => void,
    signal?: AbortSignal,
  ): Promise<void>;
  watchOrders?(
    symbol: string | undefined,
    args: WatchStreamArgs | undefined,
    onOrders: (orders: OrderState[]) => void,
    signal?: AbortSignal,
  ): Promise<void>;
  watchMyTrades?(
    symbol: string | undefined,
    args: WatchStreamArgs | undefined,
    onTrades: (trades: TradeState[]) => void,
    signal?: AbortSignal,
  ): Promise<void>;
  watchBalance?(
    args: WatchStreamArgs | undefined,
    onBalance: (balances: BalanceSnapshot[]) => void,
    signal?: AbortSignal,
  ): Promise<void>;
  watchBalance?(
    symbol: string | undefined,
    args: WatchStreamArgs | undefined,
    onBalance: (balances: BalanceSnapshot[]) => void,
    signal?: AbortSignal,
  ): Promise<void>;
  fetchCurrencies?(): Promise<CurrencyMetadata[]>;
  fetchBalances?(keys: ApiCredentials): Promise<BalanceSnapshot[]>;
  fetchAccountStatus?(
    request: AccountStatusRequest,
    keys: ApiCredentials,
  ): Promise<AccountStatusSnapshot>;
  fetchDepositAddress?(
    currency: string,
    network: string,
    keys: ApiCredentials,
  ): Promise<DepositAddress>;
  fetchDeposits?(query: TransferQuery, keys: ApiCredentials): Promise<TransferRecord[]>;
  fetchWithdrawals?(query: TransferQuery, keys: ApiCredentials): Promise<TransferRecord[]>;
  createWithdrawal?(
    request: WithdrawalRequest,
    keys: ApiCredentials,
  ): Promise<WithdrawalSubmission>;
  createOrder?(request: OrderRequest, keys: ApiCredentials): Promise<OrderState>;
  fetchOrder?(request: OrderQuery, keys: ApiCredentials): Promise<OrderState>;
  fetchOpenOrders?(request: OpenOrdersQuery, keys: ApiCredentials): Promise<OrderState[]>;
  cancelOrder?(request: OrderQuery, keys: ApiCredentials): Promise<OrderState>;
  close?(): Promise<void>;
}

export interface AdapterRuntime {
  rateLimiter: TokenBucketRateLimiter;
  clock?: Clock;
  onSuccess?: (latencyMs: number) => void;
  onFailure?: (latencyMs: number, rateLimited: boolean) => void;
  onBackoff?: (state: {
    backoffUntil: number;
    retryAfterMs: number;
    reason: string;
    consecutiveFailures: number;
    rateLimited: boolean;
  }) => void;
  onRecover?: () => void;
}
