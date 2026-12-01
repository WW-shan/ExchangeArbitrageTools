import { DatabaseSync } from 'node:sqlite';
import { Decimal, type OrderBookSnapshot } from '@arb/core';
import { walkBuyAsks, walkSellBids } from './tick-backtest.js';

const TEN_THOUSAND = new Decimal(10_000);
const DEFAULT_FEE_BPS = new Decimal(10);

type JsonRecord = Record<string, unknown>;

export interface CandidateSeedVariant {
  sourcePath: string;
  sourceGeneratedAt: string | null;
  requestedNotionalUsd: string | null;
  grossBps: string | null;
  netBps: string | null;
  pnlUsd: string | null;
  transferVerdict: string | null;
}

export interface CandidatePoolEntry {
  key: string;
  identityKey: string;
  base: string;
  quote: string;
  buyVenueId: string;
  sellVenueId: string;
  buySymbol: string;
  sellSymbol: string;
  seedGrossBps: string | null;
  seedNetBps: string | null;
  /** Single-snapshot research estimate from the source file, never income. */
  seedPnlUsd: string | null;
  seedRequestedNotionalUsd: string | null;
  buyFeeBps: string;
  sellFeeBps: string;
  identity: JsonRecord;
  transfer: JsonRecord | null;
  mode: string | null;
  executionStatus: string | null;
  variants: CandidateSeedVariant[];
}

export interface CandidateSource {
  path: string;
  generatedAt: string | null;
  rows: readonly unknown[];
}

export interface CandidatePoolBuildOptions {
  venues?: readonly string[];
  targetNotionalUsd?: Decimal;
  maxCandidates?: number;
  maxPerBase?: number;
  maxPerIdentity?: number;
  maxPerDirection?: number;
}

export interface CandidatePoolBuildStats {
  files: number;
  rowsRead: number;
  rowsAccepted: number;
  rowsRejected: number;
  rowsFilteredByVenue: number;
  duplicateRows: number;
  dedupedCandidates: number;
  selectedCandidates: number;
}

export interface CandidatePoolBuildResult {
  entries: CandidatePoolEntry[];
  stats: CandidatePoolBuildStats;
}

function asRecord(value: unknown): JsonRecord | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as JsonRecord)
    : undefined;
}

function readString(record: JsonRecord, key: string): string | undefined {
  const value = record[key];
  if (typeof value === 'string' && value.trim() !== '') return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return undefined;
}

function readDecimalString(record: JsonRecord, key: string): string | null {
  const value = readString(record, key);
  if (value === undefined) return null;
  try {
    const parsed = new Decimal(value);
    return parsed.isFinite() ? parsed.toFixed() : null;
  } catch {
    return null;
  }
}

function upper(value: string | undefined): string | undefined {
  return value?.trim().toUpperCase();
}

function lower(value: string | undefined): string | undefined {
  return value?.trim().toLowerCase();
}

function jsonRecord(value: unknown): JsonRecord | null {
  const record = asRecord(value);
  if (!record) return null;
  return JSON.parse(JSON.stringify(record)) as JsonRecord;
}

/**
 * The upstream scanner groups candidates by symbol. This module only accepts
 * rows that also carry an explicit shared chain + contract address, so a bare
 * symbol match can never enter the pool.
 */
export function candidateIdentityKey(identity: JsonRecord): string | undefined {
  const chain = readString(identity, 'chain');
  const address = readString(identity, 'address');
  if (!chain || !address || !/^0x[0-9a-fA-F]{40}$/.test(address)) return undefined;
  return `${chain.toLowerCase()}:${address.toLowerCase()}`;
}

/** Known cross-code conflicts that must never be merged by symbol. */
const KNOWN_SYMBOL_CONFLICTS: ReadonlyArray<{
  base: string;
  venues: readonly string[];
  reason: string;
}> = [
  {
    base: 'UP',
    venues: ['gateio', 'bitget'],
    reason:
      'UP: Bitget=Superform BASE 0x5b..., Gate=Unitas BSC 0x000008...; Bitget Unitas code is UNITAS',
  },
  {
    base: 'UNITAS',
    venues: ['gateio', 'bitget'],
    reason:
      'UNITAS is the Bitget code for Unitas; Gate lists Unitas as UP. A same-symbol UNITAS pair is not evidence of the same asset.',
  },
];

export function knownSymbolConflict(
  base: string,
  buyVenueId: string,
  sellVenueId: string,
): string | undefined {
  for (const conflict of KNOWN_SYMBOL_CONFLICTS) {
    if (conflict.base !== base) continue;
    if (conflict.venues.includes(buyVenueId) && conflict.venues.includes(sellVenueId)) {
      return conflict.reason;
    }
  }
  return undefined;
}

export function extractCandidateRows(document: unknown): unknown[] {
  if (Array.isArray(document)) return [...document];
  const record = asRecord(document);
  if (!record) throw new Error('candidate document must be an object or array');
  for (const key of ['executableInventoryCandidates', 'candidates', 'rows']) {
    const value = record[key];
    if (Array.isArray(value)) return [...value];
  }
  throw new Error(
    'candidate document has no executableInventoryCandidates, candidates, or rows array',
  );
}

export function extractGeneratedAt(document: unknown): string | null {
  const record = asRecord(document);
  const value = record?.generatedAt;
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

export function normalizeCandidateRow(
  raw: unknown,
  source: { path: string; generatedAt: string | null },
  venues?: ReadonlySet<string>,
): CandidatePoolEntry | undefined {
  const record = asRecord(raw);
  if (!record) return undefined;
  const base = upper(readString(record, 'base'));
  const quote = upper(readString(record, 'quote') ?? 'USDT');
  const buyVenueId = lower(readString(record, 'buyVenueId'));
  const sellVenueId = lower(readString(record, 'sellVenueId'));
  if (!base || !quote || !buyVenueId || !sellVenueId || buyVenueId === sellVenueId) {
    return undefined;
  }
  if (venues && (!venues.has(buyVenueId) || !venues.has(sellVenueId))) return undefined;
  if (knownSymbolConflict(base, buyVenueId, sellVenueId)) return undefined;
  const identity = jsonRecord(record.identity);
  const identityKey = identity ? candidateIdentityKey(identity) : undefined;
  if (!identity || !identityKey) return undefined;
  const transfer = jsonRecord(record.transfer);
  const requestedNotionalUsd = readDecimalString(record, 'requestedNotionalUsd');
  const grossBps = readDecimalString(record, 'grossBps');
  const netBps = readDecimalString(record, 'netBps');
  const pnlUsd = readDecimalString(record, 'pnlUsd');
  return {
    key: `${base}|${buyVenueId}|${sellVenueId}`,
    identityKey,
    base,
    quote,
    buyVenueId,
    sellVenueId,
    buySymbol: readString(record, 'buySymbol') ?? `${base}/${quote}`,
    sellSymbol: readString(record, 'sellSymbol') ?? `${base}/${quote}`,
    seedGrossBps: grossBps,
    seedNetBps: netBps,
    seedPnlUsd: pnlUsd,
    seedRequestedNotionalUsd: requestedNotionalUsd,
    buyFeeBps: readDecimalString(record, 'buyFeeBps') ?? DEFAULT_FEE_BPS.toFixed(),
    sellFeeBps: readDecimalString(record, 'sellFeeBps') ?? DEFAULT_FEE_BPS.toFixed(),
    identity,
    transfer,
    mode: readString(record, 'mode') ?? null,
    executionStatus: readString(record, 'executionStatus') ?? null,
    variants: [
      {
        sourcePath: source.path,
        sourceGeneratedAt: source.generatedAt,
        requestedNotionalUsd,
        grossBps,
        netBps,
        pnlUsd,
        transferVerdict:
          transfer && typeof transfer.verdict === 'string' ? String(transfer.verdict) : null,
      },
    ],
  };
}

function decimalOrNull(value: string | null): Decimal | null {
  if (value === null) return null;
  try {
    const parsed = new Decimal(value);
    return parsed.isFinite() ? parsed : null;
  } catch {
    return null;
  }
}

function compareRepresentative(
  left: CandidatePoolEntry,
  right: CandidatePoolEntry,
  targetNotionalUsd: Decimal,
): number {
  const leftNotional = decimalOrNull(left.seedRequestedNotionalUsd);
  const rightNotional = decimalOrNull(right.seedRequestedNotionalUsd);
  const leftBelow = leftNotional === null || leftNotional.lt(targetNotionalUsd) ? 1 : 0;
  const rightBelow = rightNotional === null || rightNotional.lt(targetNotionalUsd) ? 1 : 0;
  if (leftBelow !== rightBelow) return leftBelow - rightBelow;
  if (leftNotional !== null && rightNotional !== null) {
    const distance = leftNotional
      .minus(targetNotionalUsd)
      .abs()
      .comparedTo(rightNotional.minus(targetNotionalUsd).abs());
    if (distance !== 0) return distance;
  } else if (leftNotional !== rightNotional) {
    return leftNotional === null ? 1 : -1;
  }
  const leftNet = decimalOrNull(left.seedNetBps) ?? new Decimal(Number.NEGATIVE_INFINITY);
  const rightNet = decimalOrNull(right.seedNetBps) ?? new Decimal(Number.NEGATIVE_INFINITY);
  return rightNet.comparedTo(leftNet);
}

function mergeVariants(left: CandidatePoolEntry, right: CandidatePoolEntry): void {
  const seen = new Set(
    left.variants.map(
      (variant) =>
        `${variant.sourcePath}|${variant.requestedNotionalUsd ?? ''}|${variant.netBps ?? ''}`,
    ),
  );
  for (const variant of right.variants) {
    const key = `${variant.sourcePath}|${variant.requestedNotionalUsd ?? ''}|${variant.netBps ?? ''}`;
    if (!seen.has(key)) {
      left.variants.push(variant);
      seen.add(key);
    }
  }
}

function compareEntriesBySeedNet(left: CandidatePoolEntry, right: CandidatePoolEntry): number {
  const leftNet = decimalOrNull(left.seedNetBps);
  const rightNet = decimalOrNull(right.seedNetBps);
  if (leftNet === null && rightNet === null) return left.key.localeCompare(right.key);
  if (leftNet === null) return 1;
  if (rightNet === null) return -1;
  return rightNet.comparedTo(leftNet) || left.key.localeCompare(right.key);
}

export function selectDiverseCandidates(
  entries: readonly CandidatePoolEntry[],
  options: Pick<
    CandidatePoolBuildOptions,
    'maxCandidates' | 'maxPerBase' | 'maxPerIdentity' | 'maxPerDirection'
  >,
): CandidatePoolEntry[] {
  const maxCandidates = options.maxCandidates ?? 20;
  const maxPerBase = options.maxPerBase ?? 1;
  const maxPerIdentity = options.maxPerIdentity ?? 1;
  const maxPerDirection = options.maxPerDirection ?? 0;
  if (!Number.isInteger(maxCandidates) || maxCandidates <= 0) {
    throw new Error('maxCandidates must be a positive integer');
  }
  if (!Number.isInteger(maxPerBase) || maxPerBase <= 0) {
    throw new Error('maxPerBase must be a positive integer');
  }
  if (!Number.isInteger(maxPerIdentity) || maxPerIdentity <= 0) {
    throw new Error('maxPerIdentity must be a positive integer');
  }
  if (!Number.isInteger(maxPerDirection) || maxPerDirection < 0) {
    throw new Error('maxPerDirection must be a non-negative integer (0 means unlimited)');
  }
  const byBase = new Map<string, number>();
  const byIdentity = new Map<string, number>();
  const byDirection = new Map<string, number>();
  const selected: CandidatePoolEntry[] = [];
  for (const entry of [...entries].sort(compareEntriesBySeedNet)) {
    if (selected.length >= maxCandidates) break;
    const baseCount = byBase.get(entry.base) ?? 0;
    const identityCount = byIdentity.get(entry.identityKey) ?? 0;
    const directionKey = `${entry.buyVenueId}>${entry.sellVenueId}`;
    const directionCount = byDirection.get(directionKey) ?? 0;
    if (baseCount >= maxPerBase || identityCount >= maxPerIdentity) {
      continue;
    }
    if (maxPerDirection > 0 && directionCount >= maxPerDirection) continue;
    selected.push(entry);
    byBase.set(entry.base, baseCount + 1);
    byIdentity.set(entry.identityKey, identityCount + 1);
    byDirection.set(directionKey, directionCount + 1);
  }
  return selected;
}

export function buildCandidatePool(
  sources: readonly CandidateSource[],
  options: CandidatePoolBuildOptions = {},
): CandidatePoolBuildResult {
  const venues = options.venues
    ? new Set(options.venues.map((venue) => venue.toLowerCase()))
    : undefined;
  const targetNotionalUsd = options.targetNotionalUsd ?? new Decimal(20);
  const groups = new Map<string, CandidatePoolEntry[]>();
  let rowsRead = 0;
  let rowsAccepted = 0;
  let rowsRejected = 0;
  let rowsFilteredByVenue = 0;
  for (const source of sources) {
    for (const row of source.rows) {
      rowsRead += 1;
      const record = asRecord(row);
      const buyVenueId = lower(readString(record ?? {}, 'buyVenueId'));
      const sellVenueId = lower(readString(record ?? {}, 'sellVenueId'));
      if (
        venues &&
        buyVenueId &&
        sellVenueId &&
        (!venues.has(buyVenueId) || !venues.has(sellVenueId))
      ) {
        rowsFilteredByVenue += 1;
        continue;
      }
      const normalized = normalizeCandidateRow(row, source, venues);
      if (!normalized) {
        rowsRejected += 1;
        continue;
      }
      rowsAccepted += 1;
      // Keep contract identity inside the dedupe key: two reports using the
      // same symbol but different addresses must never be merged.
      const groupKey = `${normalized.key}|${normalized.identityKey}`;
      const group = groups.get(groupKey) ?? [];
      group.push(normalized);
      groups.set(groupKey, group);
    }
  }

  const representatives: CandidatePoolEntry[] = [];
  let duplicateRows = 0;
  for (const group of groups.values()) {
    duplicateRows += Math.max(0, group.length - 1);
    const [first, ...rest] = [...group].sort((left, right) =>
      compareRepresentative(left, right, targetNotionalUsd),
    );
    if (!first) continue;
    for (const duplicate of rest) mergeVariants(first, duplicate);
    representatives.push(first);
  }

  const entries = selectDiverseCandidates(representatives, options);
  return {
    entries,
    stats: {
      files: sources.length,
      rowsRead,
      rowsAccepted,
      rowsRejected,
      rowsFilteredByVenue,
      duplicateRows,
      dedupedCandidates: representatives.length,
      selectedCandidates: entries.length,
    },
  };
}

export interface BookDepthMetrics {
  bestBid: string | null;
  bestAsk: string | null;
  mid: string | null;
  spreadBps: string | null;
  bidNotionalTotal: string;
  askNotionalTotal: string;
  bidNotionalWithin100Bps: string;
  askNotionalWithin100Bps: string;
  bidNotionalWithin500Bps: string;
  askNotionalWithin500Bps: string;
  top10BidNotional: string;
  top10AskNotional: string;
  top10Imbalance: string | null;
  askToBidDepthRatio100Bps: string | null;
}

function depthWithinBps(
  levels: OrderBookSnapshot['bids'],
  best: Decimal,
  side: 'bids' | 'asks',
  bps: Decimal,
): Decimal {
  const bound =
    side === 'bids'
      ? best.mul(TEN_THOUSAND.minus(bps)).div(TEN_THOUSAND)
      : best.mul(TEN_THOUSAND.plus(bps)).div(TEN_THOUSAND);
  let total = new Decimal(0);
  for (const level of levels) {
    if (side === 'bids' ? level.price.lt(bound) : level.price.gt(bound)) continue;
    total = total.plus(level.price.mul(level.amount));
  }
  return total;
}

function sumNotional(levels: readonly { price: Decimal; amount: Decimal }[]): Decimal {
  return levels.reduce((total, level) => total.plus(level.price.mul(level.amount)), new Decimal(0));
}

export function bookDepthMetrics(book: OrderBookSnapshot): BookDepthMetrics {
  const bestBid = book.bids[0]?.price ?? null;
  const bestAsk = book.asks[0]?.price ?? null;
  const mid = bestBid !== null && bestAsk !== null ? bestBid.plus(bestAsk).div(2) : null;
  const spreadBps =
    bestBid !== null && bestAsk !== null && bestBid.gt(0)
      ? bestAsk.minus(bestBid).div(bestBid).mul(TEN_THOUSAND)
      : null;
  const top10BidNotional = sumNotional(book.bids.slice(0, 10));
  const top10AskNotional = sumNotional(book.asks.slice(0, 10));
  const combined = top10BidNotional.plus(top10AskNotional);
  const top10Imbalance = combined.gt(0)
    ? top10BidNotional.minus(top10AskNotional).div(combined)
    : null;
  const bid100 =
    bestBid !== null
      ? depthWithinBps(book.bids, bestBid, 'bids', new Decimal(100))
      : new Decimal(0);
  const ask100 =
    bestAsk !== null
      ? depthWithinBps(book.asks, bestAsk, 'asks', new Decimal(100))
      : new Decimal(0);
  return {
    bestBid: bestBid?.toFixed() ?? null,
    bestAsk: bestAsk?.toFixed() ?? null,
    mid: mid?.toFixed() ?? null,
    spreadBps: spreadBps?.toFixed() ?? null,
    bidNotionalTotal: sumNotional(book.bids).toFixed(),
    askNotionalTotal: sumNotional(book.asks).toFixed(),
    bidNotionalWithin100Bps: bid100.toFixed(),
    askNotionalWithin100Bps: ask100.toFixed(),
    bidNotionalWithin500Bps:
      bestBid !== null
        ? depthWithinBps(book.bids, bestBid, 'bids', new Decimal(500)).toFixed()
        : '0',
    askNotionalWithin500Bps:
      bestAsk !== null
        ? depthWithinBps(book.asks, bestAsk, 'asks', new Decimal(500)).toFixed()
        : '0',
    top10BidNotional: top10BidNotional.toFixed(),
    top10AskNotional: top10AskNotional.toFixed(),
    top10Imbalance: top10Imbalance?.toFixed() ?? null,
    askToBidDepthRatio100Bps: bid100.gt(0) ? ask100.div(bid100).toFixed() : null,
  };
}

export interface SerializedBook {
  venueId: string;
  exchangeSymbol: string;
  fetchedAt: number;
  receivedAt: number | null;
  exchangeTimestamp: number | null;
  sequence: number | null;
  source: string;
  bids: Array<[string, string]>;
  asks: Array<[string, string]>;
}

export function serializeBook(book: OrderBookSnapshot): SerializedBook {
  return {
    venueId: book.venueId,
    exchangeSymbol: book.exchangeSymbol,
    fetchedAt: book.fetchedAt,
    receivedAt: book.receivedAt ?? null,
    exchangeTimestamp: book.exchangeTimestamp ?? null,
    sequence: book.sequence ?? null,
    source: book.source,
    bids: book.bids.map((level) => [level.price.toFixed(), level.amount.toFixed()]),
    asks: book.asks.map((level) => [level.price.toFixed(), level.amount.toFixed()]),
  };
}

export interface ObservationDepthSummary {
  buyBook: BookDepthMetrics;
  sellBook: BookDepthMetrics;
  depthCoverageRatio: string | null;
  buyLegThin: boolean;
  sellLegThin: boolean;
  oneSidedDepth: boolean;
}

export interface ObservationErrorSummary {
  buyBookAgeMs: number | null;
  sellBookAgeMs: number | null;
  legGapMs: number;
  exchangeTimestampGapMs: number | null;
  buyFeedLatencyMs: number | null;
  sellFeedLatencyMs: number | null;
  buyExchangeTimestampMissing: boolean;
  sellExchangeTimestampMissing: boolean;
  stale: boolean;
  futureSkew: boolean;
  maxBookAgeMs: number;
}

export interface CandidateObservation {
  type: 'observation';
  schemaVersion: 1;
  cycle: number;
  candidateKey: string;
  identityKey: string;
  base: string;
  quote: string;
  buyVenueId: string;
  sellVenueId: string;
  buySymbol: string;
  sellSymbol: string;
  notionalUsd: string;
  observedAt: number;
  buyBook: SerializedBook;
  sellBook: SerializedBook;
  fees: { buyFeeBps: string; sellFeeBps: string };
  topSpreadBps: string | null;
  executable: {
    ok: boolean;
    failure: string | null;
    baseAmount: string | null;
    buyQuoteSpent: string | null;
    sellQuoteReceived: string | null;
    grossBps: string | null;
    feesBps: string | null;
    netBps: string | null;
    /** Single-snapshot depth estimate. Never summed or treated as realized income. */
    researchNetPnlUsdNotRealized: string | null;
  };
  depth: ObservationDepthSummary;
  observationError: ObservationErrorSummary;
  identity: JsonRecord;
  transfer: JsonRecord | null;
  mode: string | null;
  seed: {
    netBps: string | null;
    requestedNotionalUsd: string | null;
    variants: CandidateSeedVariant[];
  };
  researchOnly: true;
  pnlInterpretation: 'single-snapshot-depth-estimate-not-realized-income';
  error: string | null;
}

export interface BuildCandidateObservationInput {
  entry: CandidatePoolEntry;
  cycle: number;
  notionalUsd: Decimal;
  buyBook: OrderBookSnapshot;
  sellBook: OrderBookSnapshot;
  buyFeeBps?: Decimal;
  sellFeeBps?: Decimal;
  observedAt: number;
  maxBookAgeMs?: number;
}

function bookAgeMs(book: OrderBookSnapshot, observedAt: number): number {
  const receivedAt = book.receivedAt ?? book.fetchedAt;
  return Math.max(0, observedAt - receivedAt);
}

function feedLatencyMs(book: OrderBookSnapshot): number | null {
  if (book.exchangeTimestamp === undefined) return null;
  const receivedAt = book.receivedAt ?? book.fetchedAt;
  return receivedAt - book.exchangeTimestamp;
}

export function buildCandidateObservation(
  input: BuildCandidateObservationInput,
): CandidateObservation {
  const notionalUsd = input.notionalUsd;
  if (!notionalUsd.isFinite() || notionalUsd.lte(0)) {
    throw new Error('notionalUsd must be positive');
  }
  const buyFeeBps = input.buyFeeBps ?? new Decimal(input.entry.buyFeeBps);
  const sellFeeBps = input.sellFeeBps ?? new Decimal(input.entry.sellFeeBps);
  const buy = walkBuyAsks(input.buyBook.asks, notionalUsd);
  let executable: CandidateObservation['executable'];
  if (!buy.filled) {
    executable = {
      ok: false,
      failure: 'insufficient_buy_depth',
      baseAmount: buy.baseAmount.toFixed(),
      buyQuoteSpent: buy.quoteSpent.toFixed(),
      sellQuoteReceived: null,
      grossBps: null,
      feesBps: null,
      netBps: null,
      researchNetPnlUsdNotRealized: null,
    };
  } else {
    const sell = walkSellBids(input.sellBook.bids, buy.baseAmount);
    if (!sell.filled) {
      executable = {
        ok: false,
        failure: 'insufficient_sell_depth',
        baseAmount: buy.baseAmount.toFixed(),
        buyQuoteSpent: buy.quoteSpent.toFixed(),
        sellQuoteReceived: sell.quoteReceived.toFixed(),
        grossBps: null,
        feesBps: null,
        netBps: null,
        researchNetPnlUsdNotRealized: null,
      };
    } else {
      const grossProfit = sell.quoteReceived.minus(buy.quoteSpent);
      const grossBps = grossProfit.div(buy.quoteSpent).mul(TEN_THOUSAND);
      const totalFees = buy.quoteSpent
        .mul(buyFeeBps)
        .div(TEN_THOUSAND)
        .plus(sell.quoteReceived.mul(sellFeeBps).div(TEN_THOUSAND));
      const feesBps = totalFees.div(buy.quoteSpent).mul(TEN_THOUSAND);
      executable = {
        ok: true,
        failure: null,
        baseAmount: buy.baseAmount.toFixed(),
        buyQuoteSpent: buy.quoteSpent.toFixed(),
        sellQuoteReceived: sell.quoteReceived.toFixed(),
        grossBps: grossBps.toFixed(),
        feesBps: feesBps.toFixed(),
        netBps: grossBps.minus(feesBps).toFixed(),
        researchNetPnlUsdNotRealized: grossProfit.minus(totalFees).toFixed(),
      };
    }
  }

  const buyDepth = bookDepthMetrics(input.buyBook);
  const sellDepth = bookDepthMetrics(input.sellBook);
  const buyAskWithin100 = new Decimal(buyDepth.askNotionalWithin100Bps);
  const sellBidWithin100 = new Decimal(sellDepth.bidNotionalWithin100Bps);
  const coverage = Decimal.min(buyAskWithin100.div(notionalUsd), sellBidWithin100.div(notionalUsd));
  const buyLegThin = buyAskWithin100.lt(notionalUsd);
  const sellLegThin = sellBidWithin100.lt(notionalUsd);
  const buyTop = input.buyBook.asks[0]?.price;
  const sellTop = input.sellBook.bids[0]?.price;
  const topSpreadBps =
    buyTop !== undefined && sellTop !== undefined && buyTop.gt(0)
      ? sellTop.minus(buyTop).div(buyTop).mul(TEN_THOUSAND).toFixed()
      : null;
  const buyReceivedAt = input.buyBook.receivedAt ?? input.buyBook.fetchedAt;
  const sellReceivedAt = input.sellBook.receivedAt ?? input.sellBook.fetchedAt;
  const buyExchangeTimestamp = input.buyBook.exchangeTimestamp ?? null;
  const sellExchangeTimestamp = input.sellBook.exchangeTimestamp ?? null;
  const exchangeTimestampGapMs =
    buyExchangeTimestamp !== null && sellExchangeTimestamp !== null
      ? Math.abs(buyExchangeTimestamp - sellExchangeTimestamp)
      : null;
  const maxBookAgeMs = input.maxBookAgeMs ?? 5000;
  const buyAge = bookAgeMs(input.buyBook, input.observedAt);
  const sellAge = bookAgeMs(input.sellBook, input.observedAt);
  const futureSkew =
    (buyExchangeTimestamp !== null && buyExchangeTimestamp > buyReceivedAt + 1000) ||
    (sellExchangeTimestamp !== null && sellExchangeTimestamp > sellReceivedAt + 1000);

  return {
    type: 'observation',
    schemaVersion: 1,
    cycle: input.cycle,
    candidateKey: input.entry.key,
    identityKey: input.entry.identityKey,
    base: input.entry.base,
    quote: input.entry.quote,
    buyVenueId: input.entry.buyVenueId,
    sellVenueId: input.entry.sellVenueId,
    buySymbol: input.entry.buySymbol,
    sellSymbol: input.entry.sellSymbol,
    notionalUsd: notionalUsd.toFixed(),
    observedAt: input.observedAt,
    buyBook: serializeBook(input.buyBook),
    sellBook: serializeBook(input.sellBook),
    fees: { buyFeeBps: buyFeeBps.toFixed(), sellFeeBps: sellFeeBps.toFixed() },
    topSpreadBps,
    executable,
    depth: {
      buyBook: buyDepth,
      sellBook: sellDepth,
      depthCoverageRatio: coverage.toFixed(),
      buyLegThin,
      sellLegThin,
      oneSidedDepth: buyLegThin || sellLegThin,
    },
    observationError: {
      buyBookAgeMs: buyAge,
      sellBookAgeMs: sellAge,
      legGapMs: Math.abs(buyReceivedAt - sellReceivedAt),
      exchangeTimestampGapMs,
      buyFeedLatencyMs: feedLatencyMs(input.buyBook),
      sellFeedLatencyMs: feedLatencyMs(input.sellBook),
      buyExchangeTimestampMissing: buyExchangeTimestamp === null,
      sellExchangeTimestampMissing: sellExchangeTimestamp === null,
      stale: buyAge > maxBookAgeMs || sellAge > maxBookAgeMs,
      futureSkew,
      maxBookAgeMs,
    },
    identity: input.entry.identity,
    transfer: input.entry.transfer,
    mode: input.entry.mode,
    seed: {
      netBps: input.entry.seedNetBps,
      requestedNotionalUsd: input.entry.seedRequestedNotionalUsd,
      variants: input.entry.variants,
    },
    researchOnly: true,
    pnlInterpretation: 'single-snapshot-depth-estimate-not-realized-income',
    error: null,
  };
}

export const CANDIDATE_POOL_SCHEMA = `
  CREATE TABLE IF NOT EXISTS candidate_pool_runs (
    run_id TEXT PRIMARY KEY,
    started_at INTEGER NOT NULL,
    finished_at INTEGER,
    status TEXT NOT NULL,
    entries_json TEXT NOT NULL,
    config_json TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS candidate_pool_cycles (
    run_id TEXT NOT NULL,
    cycle INTEGER NOT NULL,
    started_at INTEGER NOT NULL,
    finished_at INTEGER NOT NULL,
    candidates INTEGER NOT NULL,
    observations INTEGER NOT NULL,
    errors INTEGER NOT NULL,
    PRIMARY KEY (run_id, cycle)
  );
  CREATE TABLE IF NOT EXISTS candidate_pool_observations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL,
    cycle INTEGER NOT NULL,
    candidate_key TEXT NOT NULL,
    identity_key TEXT NOT NULL,
    base TEXT NOT NULL,
    quote TEXT NOT NULL,
    buy_venue_id TEXT NOT NULL,
    sell_venue_id TEXT NOT NULL,
    notional_usd TEXT NOT NULL,
    observed_at INTEGER NOT NULL,
    buy_fetched_at INTEGER,
    buy_received_at INTEGER,
    buy_exchange_ts INTEGER,
    sell_fetched_at INTEGER,
    sell_received_at INTEGER,
    sell_exchange_ts INTEGER,
    buy_book_age_ms INTEGER,
    sell_book_age_ms INTEGER,
    leg_gap_ms INTEGER,
    stale INTEGER NOT NULL,
    net_bps TEXT,
    gross_bps TEXT,
    research_net_pnl_usd_not_realized TEXT,
    identity_chain TEXT,
    identity_address TEXT,
    transfer_verdict TEXT,
    error TEXT,
    payload_json TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS candidate_pool_candidate_time_idx
    ON candidate_pool_observations(candidate_key, observed_at);
  CREATE INDEX IF NOT EXISTS candidate_pool_identity_time_idx
    ON candidate_pool_observations(identity_key, observed_at);
  CREATE INDEX IF NOT EXISTS candidate_pool_cycle_idx
    ON candidate_pool_observations(run_id, cycle);
`;

export interface CandidateObservationError {
  type: 'observation_error';
  schemaVersion: 1;
  cycle: number;
  candidateKey: string;
  identityKey: string;
  base: string;
  quote: string;
  buyVenueId: string;
  sellVenueId: string;
  buySymbol: string;
  sellSymbol: string;
  notionalUsd: string;
  observedAt: number;
  identity: JsonRecord;
  transfer: JsonRecord | null;
  error: string;
  researchOnly: true;
}

export function buildCandidateObservationError(input: {
  entry: CandidatePoolEntry;
  cycle: number;
  notionalUsd: Decimal;
  observedAt: number;
  error: string;
}): CandidateObservationError {
  return {
    type: 'observation_error',
    schemaVersion: 1,
    cycle: input.cycle,
    candidateKey: input.entry.key,
    identityKey: input.entry.identityKey,
    base: input.entry.base,
    quote: input.entry.quote,
    buyVenueId: input.entry.buyVenueId,
    sellVenueId: input.entry.sellVenueId,
    buySymbol: input.entry.buySymbol,
    sellSymbol: input.entry.sellSymbol,
    notionalUsd: input.notionalUsd.toFixed(),
    observedAt: input.observedAt,
    identity: input.entry.identity,
    transfer: input.entry.transfer,
    error: input.error,
    researchOnly: true,
  };
}

export interface CandidatePoolRunStart {
  runId: string;
  startedAt: number;
  entries: readonly CandidatePoolEntry[];
  config: Record<string, unknown>;
}

export interface CandidatePoolCycleRecord {
  runId: string;
  cycle: number;
  startedAt: number;
  finishedAt: number;
  candidates: number;
  observations: number;
  errors: number;
}

export interface CandidatePoolStoreStats {
  totalRows: number;
  validRows: number;
  errorRows: number;
  distinctCandidates: number;
  distinctCycles: number;
  firstObservedAt: number | null;
  lastObservedAt: number | null;
}

export class CandidatePoolStore {
  readonly #database: DatabaseSync;
  readonly #clock: () => number;

  constructor(options: { database: DatabaseSync; clock?: () => number }) {
    this.#database = options.database;
    this.#clock = options.clock ?? (() => Date.now());
    this.#database.exec(CANDIDATE_POOL_SCHEMA);
  }

  recordRunStart(input: CandidatePoolRunStart): void {
    this.#database
      .prepare(
        `INSERT INTO candidate_pool_runs
           (run_id, started_at, finished_at, status, entries_json, config_json)
         VALUES (?, ?, NULL, 'running', ?, ?)`,
      )
      .run(
        input.runId,
        Math.trunc(input.startedAt),
        JSON.stringify(input.entries),
        JSON.stringify(input.config),
      );
  }

  recordCycle(input: CandidatePoolCycleRecord): void {
    this.#database
      .prepare(
        `INSERT INTO candidate_pool_cycles
           (run_id, cycle, started_at, finished_at, candidates, observations, errors)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.runId,
        input.cycle,
        Math.trunc(input.startedAt),
        Math.trunc(input.finishedAt),
        input.candidates,
        input.observations,
        input.errors,
      );
  }

  recordObservation(runId: string, observation: CandidateObservation): void {
    const buy = observation.buyBook;
    const sell = observation.sellBook;
    const identityChain =
      typeof observation.identity.chain === 'string' ? observation.identity.chain : null;
    const identityAddress =
      typeof observation.identity.address === 'string' ? observation.identity.address : null;
    const transferVerdict =
      observation.transfer && typeof observation.transfer.verdict === 'string'
        ? observation.transfer.verdict
        : null;
    this.#database
      .prepare(
        `INSERT INTO candidate_pool_observations
           (run_id, cycle, candidate_key, identity_key, base, quote, buy_venue_id, sell_venue_id,
            notional_usd, observed_at, buy_fetched_at, buy_received_at, buy_exchange_ts,
            sell_fetched_at, sell_received_at, sell_exchange_ts, buy_book_age_ms, sell_book_age_ms,
            leg_gap_ms, stale, net_bps, gross_bps, research_net_pnl_usd_not_realized,
            identity_chain, identity_address, transfer_verdict, error, payload_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
      )
      .run(
        runId,
        observation.cycle,
        observation.candidateKey,
        observation.identityKey,
        observation.base,
        observation.quote,
        observation.buyVenueId,
        observation.sellVenueId,
        observation.notionalUsd,
        Math.trunc(observation.observedAt),
        Math.trunc(buy.fetchedAt),
        buy.receivedAt === null ? null : Math.trunc(buy.receivedAt),
        buy.exchangeTimestamp === null ? null : Math.trunc(buy.exchangeTimestamp),
        Math.trunc(sell.fetchedAt),
        sell.receivedAt === null ? null : Math.trunc(sell.receivedAt),
        sell.exchangeTimestamp === null ? null : Math.trunc(sell.exchangeTimestamp),
        observation.observationError.buyBookAgeMs,
        observation.observationError.sellBookAgeMs,
        observation.observationError.legGapMs,
        observation.observationError.stale ? 1 : 0,
        observation.executable.netBps,
        observation.executable.grossBps,
        observation.executable.researchNetPnlUsdNotRealized,
        identityChain,
        identityAddress,
        transferVerdict,
        JSON.stringify(observation),
        this.#clock(),
      );
  }

  recordError(runId: string, observation: CandidateObservationError): void {
    const identityChain =
      typeof observation.identity.chain === 'string' ? observation.identity.chain : null;
    const identityAddress =
      typeof observation.identity.address === 'string' ? observation.identity.address : null;
    const transferVerdict =
      observation.transfer && typeof observation.transfer.verdict === 'string'
        ? observation.transfer.verdict
        : null;
    this.#database
      .prepare(
        `INSERT INTO candidate_pool_observations
           (run_id, cycle, candidate_key, identity_key, base, quote, buy_venue_id, sell_venue_id,
            notional_usd, observed_at, stale, identity_chain, identity_address, transfer_verdict,
            error, payload_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        runId,
        observation.cycle,
        observation.candidateKey,
        observation.identityKey,
        observation.base,
        observation.quote,
        observation.buyVenueId,
        observation.sellVenueId,
        observation.notionalUsd,
        Math.trunc(observation.observedAt),
        identityChain,
        identityAddress,
        transferVerdict,
        observation.error,
        JSON.stringify(observation),
        this.#clock(),
      );
  }

  finalizeRun(runId: string, status: string, finishedAt: number): void {
    this.#database
      .prepare(`UPDATE candidate_pool_runs SET status = ?, finished_at = ? WHERE run_id = ?`)
      .run(status, Math.trunc(finishedAt), runId);
  }

  stats(): CandidatePoolStoreStats {
    const row = this.#database
      .prepare(
        `SELECT COUNT(*) AS total_rows,
                COALESCE(SUM(CASE WHEN error IS NULL THEN 1 ELSE 0 END), 0) AS valid_rows,
                COALESCE(SUM(CASE WHEN error IS NOT NULL THEN 1 ELSE 0 END), 0) AS error_rows,
                COUNT(DISTINCT candidate_key) AS distinct_candidates,
                COUNT(DISTINCT cycle) AS distinct_cycles,
                MIN(observed_at) AS first_observed_at,
                MAX(observed_at) AS last_observed_at
         FROM candidate_pool_observations`,
      )
      .get() as Record<string, unknown>;
    return {
      totalRows: Number(row.total_rows ?? 0),
      validRows: Number(row.valid_rows ?? 0),
      errorRows: Number(row.error_rows ?? 0),
      distinctCandidates: Number(row.distinct_candidates ?? 0),
      distinctCycles: Number(row.distinct_cycles ?? 0),
      firstObservedAt: row.first_observed_at === null ? null : Number(row.first_observed_at),
      lastObservedAt: row.last_observed_at === null ? null : Number(row.last_observed_at),
    };
  }

  close(): void {
    this.#database.close();
  }
}

export interface EpisodeObservationInput {
  candidateKey: string;
  cycle: number;
  observedAt: number;
  netBps: string | null;
  error: string | null;
}

export interface CandidateEpisode {
  startCycle: number;
  endCycle: number;
  observedCycles: number;
  startAt: number;
  endAt: number;
  durationMs: number;
  peakNetBps: string;
  meanNetBps: string;
  endReason: 'below_threshold' | 'cycle_gap' | 'end_of_run';
  reversionBps: string | null;
}

export interface CandidateEpisodeSummary {
  candidateKey: string;
  identityKey: string;
  base: string;
  buyVenueId: string;
  sellVenueId: string;
  observations: number;
  validObservations: number;
  errorObservations: number;
  opportunityCycles: number;
  opportunityRate: number;
  episodeCount: number;
  longestEpisodeMs: number;
  medianEpisodeDurationMs: number;
  medianPeakNetBps: string | null;
  latestNetBps: string | null;
  medianReversionBps: string | null;
  persistenceScore: number;
  reversionQualityScore: number;
  episodes: CandidateEpisode[];
}

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[middle]!;
  return (sorted[middle - 1]! + sorted[middle]!) / 2;
}

export function summarizeCandidateEpisodes(input: {
  entries: readonly CandidatePoolEntry[];
  observations: readonly EpisodeObservationInput[];
  thresholdBps: Decimal;
}): CandidateEpisodeSummary[] {
  const byCandidate = new Map<string, EpisodeObservationInput[]>();
  for (const observation of input.observations) {
    const group = byCandidate.get(observation.candidateKey) ?? [];
    group.push(observation);
    byCandidate.set(observation.candidateKey, group);
  }
  const summaries: CandidateEpisodeSummary[] = [];
  for (const entry of input.entries) {
    const observations = [...(byCandidate.get(entry.key) ?? [])].sort(
      (left, right) => left.cycle - right.cycle || left.observedAt - right.observedAt,
    );
    const episodes: CandidateEpisode[] = [];
    let current: Array<{ observation: EpisodeObservationInput; net: Decimal }> = [];
    let latestNet: Decimal | null = null;
    let validObservations = 0;
    let errorObservations = 0;

    const closeEpisode = (reason: CandidateEpisode['endReason'], nextNet: Decimal | null): void => {
      if (current.length === 0) return;
      const first = current[0]!;
      const last = current[current.length - 1]!;
      const peak = current.reduce(
        (best, item) => (item.net.gt(best) ? item.net : best),
        current[0]!.net,
      );
      const sum = current.reduce((total, item) => total.plus(item.net), new Decimal(0));
      episodes.push({
        startCycle: first.observation.cycle,
        endCycle: last.observation.cycle,
        observedCycles: current.length,
        startAt: first.observation.observedAt,
        endAt: last.observation.observedAt,
        durationMs: Math.max(0, last.observation.observedAt - first.observation.observedAt),
        peakNetBps: peak.toFixed(),
        meanNetBps: sum.div(current.length).toFixed(),
        endReason: reason,
        reversionBps: nextNet === null ? null : peak.minus(nextNet).toFixed(),
      });
      current = [];
    };

    for (const observation of observations) {
      if (observation.error !== null || observation.netBps === null) {
        errorObservations += 1;
        closeEpisode('below_threshold', null);
        continue;
      }
      const net = new Decimal(observation.netBps);
      validObservations += 1;
      latestNet = net;
      if (net.gte(input.thresholdBps)) {
        const last = current[current.length - 1];
        if (last && observation.cycle !== last.observation.cycle + 1) {
          closeEpisode('cycle_gap', null);
        }
        current.push({ observation, net });
      } else {
        closeEpisode('below_threshold', net);
      }
    }
    closeEpisode('end_of_run', null);

    const opportunityCycles = episodes.reduce(
      (total, episode) => total + episode.observedCycles,
      0,
    );
    const durations = episodes.map((episode) => episode.durationMs);
    const peaks = episodes.map((episode) => Number(episode.peakNetBps));
    const reversions = episodes
      .map((episode) => episode.reversionBps)
      .filter((value): value is string => value !== null)
      .map((value) => Number(value));
    const opportunityRate = validObservations > 0 ? opportunityCycles / validObservations : 0;
    const medianDuration = median(durations);
    summaries.push({
      candidateKey: entry.key,
      identityKey: entry.identityKey,
      base: entry.base,
      buyVenueId: entry.buyVenueId,
      sellVenueId: entry.sellVenueId,
      observations: observations.length,
      validObservations,
      errorObservations,
      opportunityCycles,
      opportunityRate,
      episodeCount: episodes.length,
      longestEpisodeMs: durations.length > 0 ? Math.max(...durations) : 0,
      medianEpisodeDurationMs: medianDuration,
      medianPeakNetBps: peaks.length > 0 ? median(peaks).toString() : null,
      latestNetBps: latestNet?.toFixed() ?? null,
      medianReversionBps: reversions.length > 0 ? median(reversions).toString() : null,
      persistenceScore:
        opportunityRate * Math.log1p(episodes.length) * (1 + medianDuration / 60_000),
      reversionQualityScore: opportunityRate * (reversions.length > 0 ? median(reversions) : 0),
      episodes,
    });
  }
  return summaries;
}
