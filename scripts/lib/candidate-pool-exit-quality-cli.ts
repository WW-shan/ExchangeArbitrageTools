import { Decimal } from '@arb/core';
import type { ExitObservation } from './candidate-pool-exit-quality.js';

const DEFAULT_OUT = 'data/backtests/candidate-pool-exit-quality-20261201';
function D(value: string | number | Decimal): Decimal {
  return value instanceof Decimal ? new Decimal(value) : new Decimal(String(value));
}
interface CliOptions {
  dbPaths: string[];
  outDir: string;
  trainFraction: number;
  reserveFractions: number[];
  horizonsMs: number[];
  participationRates: number[];
  minNetBps: Decimal;
  targetNotionalUsd: Decimal;
  capitalPerIdentityUsd: Decimal;
  initialInventoryPct: Decimal;
  episodeGapMs: number;
}
function parseNumberList(raw: string, label: string): number[] {
  const values = raw
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
    .map(Number);
  if (values.length === 0) throw new Error(`${label} must contain at least one number`);
  for (const value of values)
    if (!Number.isFinite(value) || value <= 0)
      throw new Error(`${label} must contain positive numbers`);
  return [...new Set(values)];
}
function parseFractionList(raw: string, label: string): number[] {
  const values = parseNumberList(raw, label);
  for (const value of values)
    if (value >= 1) throw new Error(`${label} values must be between 0 and 1`);
  return values;
}
function parseIntegerList(raw: string, label: string): number[] {
  const values = parseNumberList(raw, label);
  for (const value of values)
    if (!Number.isInteger(value)) throw new Error(`${label} must contain integers`);
  return values;
}
function option(args: readonly string[], name: string, fallback?: string): string | undefined {
  const index = args.indexOf(name);
  if (index < 0) return fallback;
  const value = args[index + 1];
  if (value === undefined || value.startsWith('--')) throw new Error(`${name} requires a value`);
  return value;
}
function multiOption(args: readonly string[], name: string): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] !== name) continue;
    const value = args[index + 1];
    if (!value || value.startsWith('--')) throw new Error(`${name} requires a value`);
    values.push(value);
  }
  return values;
}
export function parseCliArgs(args: readonly string[]): CliOptions {
  const dbPaths = multiOption(args, '--db');
  if (dbPaths.length === 0) throw new Error('at least one --db <path> is required');
  const trainFraction = Number(option(args, '--train-fraction', '0.7'));
  if (!Number.isFinite(trainFraction) || trainFraction <= 0 || trainFraction >= 1)
    throw new Error('--train-fraction must be between 0 and 1');
  const initialInventoryPct = Number(option(args, '--initial-inventory-pct', '0.5'));
  if (!Number.isFinite(initialInventoryPct) || initialInventoryPct < 0 || initialInventoryPct > 1)
    throw new Error('--initial-inventory-pct must be between 0 and 1');
  return {
    dbPaths,
    outDir: option(args, '--out', DEFAULT_OUT)!,
    trainFraction,
    reserveFractions: parseFractionList(
      option(args, '--reserve-fractions', '0.2,0.3,0.4')!,
      '--reserve-fractions',
    ),
    horizonsMs: parseIntegerList(
      option(args, '--horizons-ms', '30000,60000,300000')!,
      '--horizons-ms',
    ),
    participationRates: parseFractionList(
      option(args, '--participation-rates', '0.1,0.25,0.5')!,
      '--participation-rates',
    ),
    minNetBps: D(option(args, '--min-net-bps', '5')!),
    targetNotionalUsd: D(option(args, '--target-notional-usd', '20')!),
    capitalPerIdentityUsd: D(option(args, '--capital-per-identity-usd', '100')!),
    initialInventoryPct: D(initialInventoryPct),
    episodeGapMs: Number(option(args, '--episode-gap-ms', '60000')!),
  };
}
function observationKey(observation: ExitObservation): string {
  return `${observation.identityKey}|${observation.base}|${observation.buyVenueId}|${observation.sellVenueId}|${Math.floor(observation.observedAt / 1000)}`;
}
export interface DedupedObservations {
  observations: ExitObservation[];
  rawRows: number;
  duplicateRows: number;
  duplicateGroups: number;
}
export function dedupeObservations(observations: readonly ExitObservation[]): DedupedObservations {
  const sorted = [...observations].sort(
    (left, right) => left.observedAt - right.observedAt || left.rowId - right.rowId,
  );
  const byKey = new Map<string, ExitObservation>();
  let duplicateRows = 0;
  let duplicateGroups = 0;
  for (const observation of sorted) {
    const key = observationKey(observation);
    const existing = byKey.get(key);
    if (existing) {
      duplicateRows += 1;
      duplicateGroups += 1;
      if (observation.rowId >= existing.rowId) byKey.set(key, observation);
    } else byKey.set(key, observation);
  }
  return {
    observations: [...byKey.values()].sort(
      (left, right) => left.observedAt - right.observedAt || left.rowId - right.rowId,
    ),
    rawRows: observations.length,
    duplicateRows,
    duplicateGroups,
  };
}
