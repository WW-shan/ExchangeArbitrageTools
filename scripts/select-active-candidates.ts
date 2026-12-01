import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { Decimal } from '@arb/core';
import {
  buildActiveCandidateReport,
  buildActiveReplaySelectionFile,
  openDiscoveryDatabase,
  parseDiscoverySelectionJsonl,
} from './lib/active-candidate-selection.js';

function arg(name: string, fallback: string): string {
  const index = process.argv.indexOf(name);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1]! : fallback;
}

function positiveIntegerArg(name: string, fallback: number): number {
  const value = Number(arg(name, String(fallback)));
  if (!Number.isInteger(value) || value <= 0) throw new Error(`${name} must be a positive integer`);
  return value;
}

function nonNegativeIntegerArg(name: string, fallback: number): number {
  const value = Number(arg(name, String(fallback)));
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`${name} must be a non-negative integer`);
  }
  return value;
}

function ratioArg(name: string, fallback: number): number {
  const value = Number(arg(name, String(fallback)));
  if (!Number.isFinite(value) || value < 0 || value > 1) {
    throw new Error(`${name} must be within 0..1`);
  }
  return value;
}

function decimalArg(name: string, fallback: string): Decimal {
  const value = new Decimal(arg(name, fallback));
  if (!value.isFinite() || value.lt(0)) throw new Error(`${name} must be a non-negative decimal`);
  return value;
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function main(): void {
  const databasePath = resolve(arg('--db', 'data/ticks/gate-bitget-discovery-20261202.sqlite'));
  const jsonlPath = resolve(arg('--jsonl', 'data/ticks/gate-bitget-discovery-20261202.jsonl'));
  const reportPath = resolve(
    arg('--out', 'data/backtests/second-candidate-20261202/candidate-report.json'),
  );
  const selectionPath = resolve(
    arg('--selection-out', 'data/backtests/second-candidate-20261202/selection.json'),
  );
  const limit = positiveIntegerArg('--limit', 2);
  const database = openDiscoveryDatabase(databasePath);
  try {
    const jsonl = parseDiscoverySelectionJsonl(jsonlPath);
    const report = buildActiveCandidateReport({
      database,
      discoveryDbPath: databasePath,
      discoveryJsonlPath: jsonlPath,
      jsonl,
      options: {
        lookbackMs: positiveIntegerArg('--window-ms', 300_000),
        minTradesPerVenue: positiveIntegerArg('--min-trades-per-venue', 5),
        minKnownAggressorRatio: ratioArg('--min-known-aggressor-ratio', 0.95),
        minValidL2Events: positiveIntegerArg('--min-valid-l2-events', 2),
        minBothSidesEvents: positiveIntegerArg('--min-both-sides-events', 1),
        minTransientEpisodes: positiveIntegerArg('--min-transient-episodes', 1),
        minReverseExecutableEpisodes: nonNegativeIntegerArg('--min-reverse-episodes', 0),
        maxBookAgeMs: positiveIntegerArg('--max-book-age-ms', 5_000),
        maxPairSkewMs: positiveIntegerArg('--max-pair-skew-ms', 1_500),
        maxActivityAgeMs: positiveIntegerArg('--max-activity-age-ms', 180_000),
        minExecutableUsd: decimalArg('--min-executable-usd', '5'),
      },
    });
    const selection = buildActiveReplaySelectionFile({ report, limit });
    writeJson(reportPath, report);
    writeJson(selectionPath, selection);
    console.log(
      JSON.stringify({
        event: 'active_candidates_selected',
        report: reportPath,
        selection: selectionPath,
        groupCount: report.groupCount,
        eligibleGroupCount: report.eligibleGroupCount,
        selected: selection.groups.map((group) => ({
          rank: (group.activity as Record<string, unknown> | undefined)?.rank,
          base: group.base,
          chain: group.chain,
          contract: group.contract,
          venues: group.venues,
        })),
        ranked: report.groups.slice(0, 10).map((group) => ({
          rank: group.rank,
          base: group.base,
          identityKey: group.identityKey,
          eligible: group.eligible,
          score: group.score,
          failures: group.failures,
          warnings: group.warnings,
        })),
      }),
    );
    if (selection.groups.length < limit) {
      throw new Error(
        `only ${selection.groups.length} eligible distinct-contract groups available; ${limit} requested`,
      );
    }
  } finally {
    database.close();
  }
}

try {
  main();
} catch (error) {
  console.error(
    JSON.stringify({
      event: 'active_candidate_selection_failed',
      error: error instanceof Error ? error.message : String(error),
    }),
  );
  process.exitCode = 1;
}
