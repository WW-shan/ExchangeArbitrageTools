import { createHash } from 'node:crypto';
import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { Decimal, TEN_THOUSAND } from '@arb/core';
import {
  ORDINARY_SPOT_FEE_CURRENCY_POLICY,
  ORDINARY_SPOT_FEE_EXCLUSIONS,
  classifyObservedOrdinarySpotFeeAsset,
} from './spot-fee-model.js';

export const PORTABLE_FEE_EVIDENCE_SCHEMA_VERSION = 1 as const;
export const PORTABLE_FEE_EVIDENCE_EXTRACTOR_VERSION = 1 as const;

const REQUIRED_PORTABLE_EXCLUSIONS = [
  'coupon',
  'platform_token',
  'point_card',
  'account_rebate',
] as const;

const DEFAULT_PLATFORM_TOKENS = ['GT', 'BGB'] as const;

export interface ObservedOrdinarySpotFeeFill {
  venueId: string;
  symbol: string;
  side: string;
  type?: string | null;
  status?: string | null;
  product?: string | null;
  filledAmount: string | null;
  feeAmount: string | null;
  feeCurrency: string | null;
}

export interface PortableFeeEvidenceVenueReport {
  takerBps: string;
  orders: number;
  buyOrders: number;
  sellOrders: number;
  excludedAliasOrders: number;
  buyFeeCurrency: 'base';
  sellFeeCurrency: 'quote';
  exclusions: string[];
}

export interface PortableFeeEvidenceReport {
  schemaVersion: 1;
  product: 'ordinary_spot';
  feeCurrencyPolicy: 'received_asset';
  generatedAt: string;
  source: string;
  sourceSha256: string;
  venues: Record<string, PortableFeeEvidenceVenueReport>;
  evidenceSha256: string;
}

export interface PortableFeeEvidenceSummary {
  schemaVersion: 1;
  extractorVersion: 1;
  generatedAt: string;
  status: 'STRICT_ELIGIBLE' | 'UNKNOWN_TECHNICAL';
  source: string;
  sourceSha256: string;
  feeCurrencyPolicy: 'received_asset';
  feesBps: Record<string, string>;
  venues: Record<
    string,
    {
      orders: number;
      buyOrders: number;
      sellOrders: number;
      excludedAliasOrders: number;
    }
  >;
  reasons: string[];
}

export type PortableFeeEvidenceBuildResult =
  | {
      ok: true;
      report: PortableFeeEvidenceReport;
      reportBytes: Buffer;
      summary: PortableFeeEvidenceSummary;
    }
  | {
      ok: false;
      summary: PortableFeeEvidenceSummary;
      reasons: string[];
    };

export interface BuildPortableFeeEvidenceInput {
  observations: readonly ObservedOrdinarySpotFeeFill[];
  venues: readonly string[];
  takerFeesBps: Readonly<Record<string, string>>;
  generatedAt: string;
  source: string;
  sourceSha256: string;
  feeAssetAliases?: Readonly<Record<string, string>>;
  feeAssetAliasesByVenue?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  platformTokens?: readonly string[];
}

interface VenueCounters {
  orders: number;
  buyOrders: number;
  sellOrders: number;
  excludedAliasOrders: number;
}

interface ParsedSymbol {
  base: string;
  quote: string;
}

interface JsonRecord {
  [key: string]: unknown;
}

interface SqliteOrderRow {
  venue_id?: unknown;
  symbol?: unknown;
  side?: unknown;
  type?: unknown;
  status?: unknown;
  filled_amount?: unknown;
  fee?: unknown;
  fee_currency?: unknown;
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asText(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
}

function normalizeVenue(value: string): string {
  return value.trim().toLowerCase();
}

function normalizeVenues(values: readonly string[]): string[] {
  return [...new Set(values.map(normalizeVenue).filter(Boolean))].sort();
}

function normalizeAliasMap(
  aliases: Readonly<Record<string, string>> | undefined,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(aliases ?? {}).map(([raw, canonical]) => [
      raw.trim().toUpperCase(),
      canonical.trim().toUpperCase(),
    ]),
  );
}

function normalizeAliasMapByVenue(
  aliases: Readonly<Record<string, Readonly<Record<string, string>>>> | undefined,
): Record<string, Record<string, string>> {
  return Object.fromEntries(
    Object.entries(aliases ?? {}).map(([venueId, venueAliases]) => [
      normalizeVenue(venueId),
      normalizeAliasMap(venueAliases),
    ]),
  );
}

function parseSymbol(symbol: string): ParsedSymbol | null {
  const normalized = symbol.trim().toUpperCase();
  const separator = ['/', '-', '_'].find((candidate) => normalized.includes(candidate));
  if (separator === undefined) return null;
  const [base, quote] = normalized.split(separator, 2);
  if (!base || !quote) return null;
  return { base, quote };
}

function parseRate(raw: string | undefined, venueId: string, reasons: string[]): Decimal | null {
  if (raw === undefined) {
    reasons.push(`taker_fee_missing:${venueId}`);
    return null;
  }
  let rate: Decimal;
  try {
    rate = new Decimal(raw);
  } catch {
    reasons.push(`taker_fee_invalid:${venueId}`);
    return null;
  }
  if (!rate.isFinite() || rate.lt(0) || rate.gte(TEN_THOUSAND)) {
    reasons.push(`taker_fee_invalid:${venueId}`);
    return null;
  }
  if (rate.isZero()) reasons.push(`taker_fee_zero:${venueId}`);
  return rate;
}

function parsePositiveDecimal(
  raw: string | null,
  reason: string,
  reasons: string[],
): Decimal | null {
  if (raw === null || raw.trim() === '') {
    reasons.push(reason);
    return null;
  }
  let value: Decimal;
  try {
    value = new Decimal(raw);
  } catch {
    reasons.push(reason);
    return null;
  }
  if (!value.isFinite() || value.lte(0)) {
    reasons.push(reason);
    return null;
  }
  return value;
}

function parseNonNegativeDecimal(
  raw: string | null,
  reason: string,
  reasons: string[],
): Decimal | null {
  if (raw === null || raw.trim() === '') {
    reasons.push(reason);
    return null;
  }
  let value: Decimal;
  try {
    value = new Decimal(raw);
  } catch {
    reasons.push(reason);
    return null;
  }
  if (!value.isFinite() || value.lt(0)) {
    reasons.push(reason);
    return null;
  }
  return value;
}

function bumpReason(reasons: string[], reason: string): void {
  if (!reasons.includes(reason)) reasons.push(reason);
}

function countsFor(summary: PortableFeeEvidenceSummary, venueId: string): VenueCounters {
  return summary.venues[venueId]!;
}

function emptyCounters(): VenueCounters {
  return { orders: 0, buyOrders: 0, sellOrders: 0, excludedAliasOrders: 0 };
}

function createSummary(input: {
  generatedAt: string;
  source: string;
  sourceSha256: string;
  venues: readonly string[];
  feesBps: Record<string, string>;
  reasons: string[];
}): PortableFeeEvidenceSummary {
  return {
    schemaVersion: PORTABLE_FEE_EVIDENCE_SCHEMA_VERSION,
    extractorVersion: PORTABLE_FEE_EVIDENCE_EXTRACTOR_VERSION,
    generatedAt: input.generatedAt,
    status: input.reasons.length === 0 ? 'STRICT_ELIGIBLE' : 'UNKNOWN_TECHNICAL',
    source: input.source,
    sourceSha256: input.sourceSha256,
    feeCurrencyPolicy: ORDINARY_SPOT_FEE_CURRENCY_POLICY,
    feesBps: input.feesBps,
    venues: Object.fromEntries(input.venues.map((venueId) => [venueId, emptyCounters()])),
    reasons: [...new Set(input.reasons)],
  };
}

/**
 * Builds the portable fee-currency report from aggregate-safe observations.
 * The function never assumes a fee asset from a ticker substring: aliases must
 * be supplied explicitly, and platform-token deductions fail closed.
 */
export function buildPortableFeeEvidence(
  input: BuildPortableFeeEvidenceInput,
): PortableFeeEvidenceBuildResult {
  const venues = normalizeVenues(input.venues);
  const reasons: string[] = [];
  if (venues.length === 0) reasons.push('no_requested_venues');
  if (Number.isNaN(Date.parse(input.generatedAt))) reasons.push('generated_at_invalid');
  if (!/^[a-f0-9]{64}$/.test(input.sourceSha256)) reasons.push('source_sha256_invalid');
  if (input.source.trim() === '') reasons.push('source_missing');

  const feesBps: Record<string, string> = {};
  for (const venueId of venues) {
    const rate = parseRate(input.takerFeesBps[venueId], venueId, reasons);
    if (rate !== null) feesBps[venueId] = rate.toFixed();
  }

  const summary = createSummary({
    generatedAt: input.generatedAt,
    source: input.source,
    sourceSha256: input.sourceSha256,
    venues,
    feesBps,
    reasons,
  });
  const requested = new Set(venues);
  const aliases = normalizeAliasMap(input.feeAssetAliases);
  const aliasesByVenue = normalizeAliasMapByVenue(input.feeAssetAliasesByVenue);
  const platformTokens = [...(input.platformTokens ?? DEFAULT_PLATFORM_TOKENS)];

  for (const observation of input.observations) {
    const venueId = normalizeVenue(observation.venueId);
    if (!requested.has(venueId)) continue;
    const counters = countsFor(summary, venueId);

    if (
      observation.product !== undefined &&
      observation.product !== null &&
      !['spot', 'ordinary_spot'].includes(observation.product.trim().toLowerCase())
    ) {
      bumpReason(reasons, `non_spot_product_observed:${venueId}`);
      continue;
    }

    const symbol = parseSymbol(observation.symbol);
    if (symbol === null) {
      bumpReason(reasons, `invalid_symbol:${venueId}`);
      continue;
    }
    const filled = parseNonNegativeDecimal(
      observation.filledAmount,
      `invalid_filled_amount:${venueId}`,
      reasons,
    );
    if (filled === null) continue;
    if (filled.isZero()) continue;
    const fee = parsePositiveDecimal(
      observation.feeAmount,
      `non_positive_fee_observed:${venueId}`,
      reasons,
    );
    if (fee === null) continue;

    const side = observation.side.trim().toLowerCase();
    if (side !== 'buy' && side !== 'sell') {
      bumpReason(reasons, `unsupported_side:${venueId}`);
      continue;
    }
    const venueAliases = aliasesByVenue[venueId];
    const effectiveAliases = venueAliases === undefined ? aliases : { ...aliases, ...venueAliases };
    const classified = classifyObservedOrdinarySpotFeeAsset({
      feeAsset: observation.feeCurrency,
      canonicalBase: symbol.base,
      canonicalQuote: symbol.quote,
      platformTokens,
      canonicalAliases: effectiveAliases,
    });
    if (classified.classification === 'unknown_alias') {
      counters.excludedAliasOrders += 1;
      continue;
    }
    if (classified.classification === 'unknown') {
      bumpReason(reasons, `fee_currency_missing:${venueId}`);
      continue;
    }
    if (classified.classification === 'platform_token') {
      bumpReason(
        reasons,
        `platform_token_deduction_observed:${venueId}:${classified.canonicalAsset ?? 'UNKNOWN'}`,
      );
      continue;
    }
    if (side === 'buy' && classified.classification !== 'base') {
      bumpReason(reasons, `buy_fee_currency_not_base:${venueId}`);
      continue;
    }
    if (side === 'sell' && classified.classification !== 'quote') {
      bumpReason(reasons, `sell_fee_currency_not_quote:${venueId}`);
      continue;
    }
    counters.orders += 1;
    if (side === 'buy') counters.buyOrders += 1;
    else counters.sellOrders += 1;
  }

  for (const venueId of venues) {
    const counters = countsFor(summary, venueId);
    if (counters.buyOrders === 0) reasons.push(`no_buy_fee_observations:${venueId}`);
    if (counters.sellOrders === 0) reasons.push(`no_sell_fee_observations:${venueId}`);
  }

  summary.reasons = [...new Set(reasons)];
  summary.status = summary.reasons.length === 0 ? 'STRICT_ELIGIBLE' : 'UNKNOWN_TECHNICAL';
  if (summary.reasons.length > 0) {
    return { ok: false, summary, reasons: summary.reasons };
  }

  const reportBody: Omit<PortableFeeEvidenceReport, 'evidenceSha256'> = {
    schemaVersion: PORTABLE_FEE_EVIDENCE_SCHEMA_VERSION,
    product: 'ordinary_spot',
    feeCurrencyPolicy: ORDINARY_SPOT_FEE_CURRENCY_POLICY,
    generatedAt: input.generatedAt,
    source: input.source,
    sourceSha256: input.sourceSha256,
    venues: Object.fromEntries(
      venues.map((venueId) => {
        const counters = countsFor(summary, venueId);
        return [
          venueId,
          {
            takerBps: feesBps[venueId]!,
            orders: counters.orders,
            buyOrders: counters.buyOrders,
            sellOrders: counters.sellOrders,
            excludedAliasOrders: counters.excludedAliasOrders,
            buyFeeCurrency: 'base',
            sellFeeCurrency: 'quote',
            exclusions: [...REQUIRED_PORTABLE_EXCLUSIONS],
          },
        ];
      }),
    ),
  };
  const evidenceSha256 = createHash('sha256').update(JSON.stringify(reportBody)).digest('hex');
  const report: PortableFeeEvidenceReport = { ...reportBody, evidenceSha256 };
  return {
    ok: true,
    report,
    reportBytes: Buffer.from(`${JSON.stringify(report, null, 2)}\n`, 'utf8'),
    summary,
  };
}

function parseJsonlRecord(line: string, lineNumber: number): ObservedOrdinarySpotFeeFill {
  let raw: unknown;
  try {
    raw = JSON.parse(line) as unknown;
  } catch {
    throw new Error(`invalid JSONL at line ${lineNumber}`);
  }
  if (!isRecord(raw)) throw new Error(`JSONL line ${lineNumber} is not an object`);
  const fee = isRecord(raw.fee) ? raw.fee : null;
  const venueId = asText(raw.venueId ?? raw.venue_id);
  const symbol = asText(raw.symbol);
  const side = asText(raw.side);
  if (venueId === null || venueId.trim() === '') {
    throw new Error(`JSONL line ${lineNumber} is missing venueId`);
  }
  if (symbol === null || symbol.trim() === '') {
    throw new Error(`JSONL line ${lineNumber} is missing symbol`);
  }
  if (side === null || side.trim() === '') {
    throw new Error(`JSONL line ${lineNumber} is missing side`);
  }
  const type = asText(raw.type);
  const status = asText(raw.status);
  const product = asText(raw.product);
  return {
    venueId,
    symbol,
    side,
    ...(type === null ? {} : { type }),
    ...(status === null ? {} : { status }),
    ...(product === null ? {} : { product }),
    filledAmount: asText(raw.filledAmount ?? raw.filled_amount ?? raw.amount),
    feeAmount: asText(raw.feeAmount ?? raw.fee_amount ?? fee?.cost),
    feeCurrency: asText(raw.feeCurrency ?? raw.fee_currency ?? fee?.currency),
  };
}

export function parseFeeEvidenceObservationsJsonl(text: string): ObservedOrdinarySpotFeeFill[] {
  const observations: ObservedOrdinarySpotFeeFill[] = [];
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!.trim();
    if (line === '') continue;
    observations.push(parseJsonlRecord(line, index + 1));
  }
  return observations;
}

function hashFileSha256(path: string): string {
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  const descriptor = openSync(path, 'r');
  try {
    let bytesRead = 0;
    do {
      bytesRead = readSync(descriptor, buffer, 0, buffer.length, null);
      if (bytesRead > 0) hash.update(buffer.subarray(0, bytesRead));
    } while (bytesRead > 0);
  } finally {
    closeSync(descriptor);
  }
  return hash.digest('hex');
}

export function readFeeEvidenceObservationsFromSqlite(path: string): {
  observations: ObservedOrdinarySpotFeeFill[];
  sourceSha256: string;
} {
  const walPath = `${path}-wal`;
  if (existsSync(walPath) && statSync(walPath).size > 0) {
    throw new Error(
      'SQLite WAL is non-empty; use a quiescent database snapshot or export fills to JSONL',
    );
  }
  const sourceSha256 = hashFileSha256(path);
  const database = new DatabaseSync(path, { readOnly: true, timeout: 5_000 });
  let observations: ObservedOrdinarySpotFeeFill[];
  try {
    const table = database
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'orders'")
      .get() as { name?: unknown } | undefined;
    if (table === undefined) throw new Error('SQLite source has no orders table');
    const rows = database
      .prepare(
        `SELECT venue_id, symbol, side, type, status, filled_amount, fee, fee_currency
         FROM orders
         ORDER BY id`,
      )
      .all() as unknown as SqliteOrderRow[];
    observations = rows.map((row) => ({
      venueId: asText(row.venue_id) ?? '',
      symbol: asText(row.symbol) ?? '',
      side: asText(row.side) ?? '',
      type: asText(row.type),
      status: asText(row.status),
      filledAmount: asText(row.filled_amount),
      feeAmount: asText(row.fee),
      feeCurrency: asText(row.fee_currency),
    }));
  } finally {
    database.close();
  }
  if (hashFileSha256(path) !== sourceSha256) {
    throw new Error('SQLite source changed during fee-evidence extraction');
  }
  return { sourceSha256, observations };
}

export const PORTABLE_FEE_EVIDENCE_REQUIRED_EXCLUSIONS = REQUIRED_PORTABLE_EXCLUSIONS;
export const PORTABLE_FEE_EVIDENCE_SOURCE_EXCLUSIONS = ORDINARY_SPOT_FEE_EXCLUSIONS;
