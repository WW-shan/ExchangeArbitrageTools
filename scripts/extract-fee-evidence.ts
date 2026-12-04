import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import {
  buildPortableFeeEvidence,
  parseFeeEvidenceObservationsJsonl,
  readFeeEvidenceObservationsFromSqlite,
  type PortableFeeEvidenceSummary,
} from './lib/portable-fee-evidence.js';
import { ORDINARY_SPOT_FEE_SOURCE } from './lib/spot-fee-model.js';

function optionValue(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index < 0) return undefined;
  const value = args[index + 1];
  if (value === undefined || value.startsWith('--')) throw new Error(`${name} requires a value`);
  return value;
}

function optionValues(args: readonly string[], name: string): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] !== name) continue;
    const value = args[index + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`${name} requires a value`);
    values.push(value);
  }
  return values;
}

function hasFlag(args: readonly string[], name: string): boolean {
  return args.includes(name);
}

function parseVenues(raw: string): string[] {
  const venues = [...new Set(raw.split(',').map((value) => value.trim().toLowerCase()))].filter(
    Boolean,
  );
  if (venues.length === 0) throw new Error('--venues must not be empty');
  return venues.sort();
}

function parseVenueFees(
  values: readonly string[],
  venues: readonly string[],
): Record<string, string> {
  const parsed: Record<string, string> = {};
  for (const value of values.flatMap((entry) => entry.split(','))) {
    const [rawVenue, rawRate, ...extra] = value.split('=');
    if (!rawVenue || !rawRate || extra.length > 0) {
      throw new Error(`invalid taker fee entry: ${value}`);
    }
    const venueId = rawVenue.trim().toLowerCase();
    if (!venues.includes(venueId)) throw new Error(`taker fee venue not requested: ${venueId}`);
    parsed[venueId] = rawRate.trim();
  }
  for (const venueId of venues) {
    if (parsed[venueId] === undefined) throw new Error(`missing taker fee for venue ${venueId}`);
  }
  return parsed;
}

interface ParsedFeeAssetAliases {
  global: Record<string, string>;
  byVenue: Record<string, Record<string, string>>;
}

function parseFeeAssetAliases(
  values: readonly string[],
  venues: readonly string[],
): ParsedFeeAssetAliases {
  const aliases: ParsedFeeAssetAliases = { global: {}, byVenue: {} };
  for (const value of values.flatMap((entry) => entry.split(','))) {
    const [left, right, ...extra] = value.split('=');
    if (!left || !right || extra.length > 0) {
      throw new Error(`invalid fee asset alias: ${value}`);
    }
    const separator = left.indexOf(':');
    const venueId = separator < 0 ? null : left.slice(0, separator).trim().toLowerCase();
    const raw = (separator < 0 ? left : left.slice(separator + 1)).trim().toUpperCase();
    const canonical = right.trim().toUpperCase();
    if (venueId !== null && !venues.includes(venueId)) {
      throw new Error(`fee asset alias venue not requested: ${venueId}`);
    }
    const scoped = venueId === null ? aliases.global : (aliases.byVenue[venueId] ??= {});
    if (scoped[raw] !== undefined && scoped[raw] !== canonical) {
      throw new Error(`conflicting fee asset alias: ${raw}`);
    }
    scoped[raw] = canonical;
  }
  return aliases;
}

function parseList(raw: string): string[] {
  return [
    ...new Set(
      raw
        .split(',')
        .map((value) => value.trim().toUpperCase())
        .filter(Boolean),
    ),
  ];
}

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function writeJson(path: string, value: unknown, overwrite: boolean): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, {
    encoding: 'utf8',
    flag: overwrite ? 'w' : 'wx',
  });
}

function writeSummary(
  path: string | undefined,
  summary: PortableFeeEvidenceSummary,
  overwrite: boolean,
): void {
  if (path === undefined) return;
  writeJson(path, summary, overwrite);
}

function main(): void {
  const args = process.argv.slice(2);
  assertKnownOptions(args);
  const dbPathRaw = optionValue(args, '--db');
  const inputPathRaw = optionValue(args, '--input');
  if ((dbPathRaw === undefined) === (inputPathRaw === undefined)) {
    throw new Error('provide exactly one of --db or --input');
  }
  const venues = parseVenues(optionValue(args, '--venues') ?? 'gateio,bitget');
  const takerFeesBps = parseVenueFees(optionValues(args, '--taker-fees'), venues);
  const feeAssetAliases = parseFeeAssetAliases(optionValues(args, '--fee-asset-alias'), venues);
  const platformTokens = parseList(optionValue(args, '--platform-tokens') ?? 'GT,BGB');
  const generatedAt = optionValue(args, '--generated-at') ?? new Date().toISOString();
  const outputPath = resolve(optionValue(args, '--out') ?? ORDINARY_SPOT_FEE_SOURCE);
  const auditPathRaw = optionValue(args, '--audit-out');
  const auditPath = auditPathRaw === undefined ? undefined : resolve(auditPathRaw);
  const overwrite = hasFlag(args, '--overwrite');

  let observations;
  let source: string;
  let sourceSha256: string;
  if (dbPathRaw !== undefined) {
    const sourceFile = readFeeEvidenceObservationsFromSqlite(resolve(dbPathRaw));
    observations = sourceFile.observations;
    sourceSha256 = sourceFile.sourceSha256;
    source = 'sqlite_orders';
  } else {
    const inputPath = resolve(inputPathRaw!);
    const bytes = readFileSync(inputPath);
    observations = parseFeeEvidenceObservationsJsonl(bytes.toString('utf8'));
    sourceSha256 = sha256(bytes);
    source = 'jsonl_fee_observations';
  }

  const result = buildPortableFeeEvidence({
    observations,
    venues,
    takerFeesBps,
    generatedAt,
    source,
    sourceSha256,
    ...(Object.keys(feeAssetAliases.global).length === 0
      ? {}
      : { feeAssetAliases: feeAssetAliases.global }),
    ...(Object.keys(feeAssetAliases.byVenue).length === 0
      ? {}
      : { feeAssetAliasesByVenue: feeAssetAliases.byVenue }),
    platformTokens,
  });

  if (!result.ok) {
    writeSummary(auditPath, result.summary, overwrite);
    process.stdout.write(
      `${JSON.stringify(
        {
          status: result.summary.status,
          report: null,
          reportSha256: null,
          summary: result.summary,
        },
        null,
        2,
      )}\n`,
    );
    process.exitCode = 1;
    return;
  }

  writeJson(outputPath, result.report, overwrite);
  writeSummary(auditPath, result.summary, overwrite);
  process.stdout.write(
    `${JSON.stringify(
      {
        status: result.summary.status,
        report: outputPath,
        reportSha256: sha256(result.reportBytes),
        summary: result.summary,
      },
      null,
      2,
    )}\n`,
  );
}

const VALUE_OPTIONS = new Set([
  '--db',
  '--input',
  '--venues',
  '--taker-fees',
  '--fee-asset-alias',
  '--platform-tokens',
  '--generated-at',
  '--out',
  '--audit-out',
]);
const FLAG_OPTIONS = new Set(['--overwrite']);

function assertKnownOptions(args: readonly string[]): void {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (!arg.startsWith('--')) continue;
    if (FLAG_OPTIONS.has(arg)) continue;
    if (!VALUE_OPTIONS.has(arg)) throw new Error(`unknown option: ${arg}`);
    const value = args[index + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`${arg} requires a value`);
    index += 1;
  }
}

try {
  main();
} catch (error: unknown) {
  console.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
  process.exitCode = 1;
}
