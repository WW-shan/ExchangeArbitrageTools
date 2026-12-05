import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import type { ResearchRunEvidenceInput, ResearchVerdict } from './research-evidence.js';

const REPLAY_SCRIPT_SOURCES = [
  'scripts/replay-taker-inventory.ts',
  'scripts/lib/maker-queue.ts',
  'scripts/lib/replay-asset-identity.ts',
  'scripts/lib/replay-research-evidence.ts',
  'scripts/lib/research-evidence.ts',
  'scripts/lib/spot-fee-model.ts',
  'scripts/lib/taker-fill-budget.ts',
  'scripts/lib/taker-replay-audit.ts',
  'scripts/lib/tick-backtest.ts',
] as const;

function filesWithExtension(directory: string, extension: string): string[] {
  return readdirSync(directory)
    .filter((name) => name.endsWith(extension))
    .sort()
    .map((name) => resolve(directory, name));
}

export function defaultReplayEngineSourcePaths(rootDir: string): string[] {
  const root = resolve(rootDir);
  return [
    ...REPLAY_SCRIPT_SOURCES.map((path) => resolve(root, path)),
    ...filesWithExtension(resolve(root, 'packages/core/src'), '.ts'),
  ];
}

export function defaultReplayExecutedBuildArtifacts(rootDir: string): string[] {
  const root = resolve(rootDir);
  return [
    resolve(root, 'node_modules/tsx/dist/cli.mjs'),
    resolve(root, 'node_modules/tsx/package.json'),
    resolve(root, 'node_modules/decimal.js/decimal.mjs'),
    ...filesWithExtension(resolve(root, 'packages/core/dist'), '.js'),
  ];
}

function gitText(rootDir: string, args: readonly string[]): string {
  return execFileSync('git', args, {
    cwd: rootDir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

export function replayGitSourceState(rootDir: string): {
  gitHead: string;
  worktreeState: 'clean' | 'dirty';
  diffSha256: string | null;
} {
  const root = resolve(rootDir);
  const gitHead = gitText(root, ['rev-parse', 'HEAD']).trim();
  const status = gitText(root, ['status', '--porcelain=v1', '--untracked-files=all']);
  if (status.trim() === '') {
    return { gitHead, worktreeState: 'clean', diffSha256: null };
  }

  const diff = gitText(root, ['diff', '--binary', 'HEAD', '--']);
  const untracked = gitText(root, ['ls-files', '--others', '--exclude-standard', '-z'])
    .split('\0')
    .filter(Boolean)
    .sort();
  const digest = createHash('sha256').update(status).update('\0').update(diff);
  for (const path of untracked) {
    digest
      .update('\0')
      .update(path)
      .update('\0')
      .update(readFileSync(resolve(root, path)));
  }
  return { gitHead, worktreeState: 'dirty', diffSha256: digest.digest('hex') };
}

export function buildReplayEngineIdentity(input: {
  rootDir: string;
  sourcePaths: readonly string[];
  entrypointPath: string;
  artifactPaths: readonly string[];
  loaderVersion: string;
}): ResearchRunEvidenceInput['engine'] {
  return {
    ...replayGitSourceState(input.rootDir),
    sourcePaths: input.sourcePaths,
    executedBuild: {
      kind: 'tsx',
      entrypointPath: input.entrypointPath,
      artifactPaths: input.artifactPaths,
      runtime: {
        name: 'node',
        version: process.version,
        nodeVersion: process.version,
        loaderName: 'tsx',
        loaderVersion: input.loaderVersion,
      },
    },
  };
}

export function replayResearchVerdict(strict: unknown): ResearchVerdict {
  if (typeof strict !== 'object' || strict === null || Array.isArray(strict)) {
    return 'UNKNOWN_TECHNICAL';
  }
  const value = strict as Record<string, unknown>;
  const reasons = Array.isArray(value.reasons) ? value.reasons.map((reason) => String(reason)) : [];
  if (value.strictReady === true && value.strictPositiveReturn === true) return 'STRICT_PASS';

  const technicalReasons = new Set([
    'unknown_present',
    'replayer_defect_present',
    'negative_balance_present',
    'fee_currency_unverified',
    'asset_identity_unverified',
    'transferability_not_round_trip',
  ]);
  if (reasons.some((reason) => technicalReasons.has(reason))) return 'UNKNOWN_TECHNICAL';

  const sampleReasons = new Set([
    'trade_count_below_min_per_split',
    'two_way_direction_evidence_missing',
    'split_duration_below_min',
  ]);
  if (reasons.some((reason) => sampleReasons.has(reason))) return 'INSUFFICIENT_SAMPLE';

  if (value.strictReady === true) return 'NO_EDGE';
  if (reasons.length === 0) return 'UNKNOWN_TECHNICAL';

  // Only claim NO_EDGE when every surviving reason proves a computed loss or a
  // failure to beat buy-and-hold. Any unrecognised (including future) reason is
  // unproven rather than a no-edge finding, so it fails closed.
  const provenLossReasons = new Set([
    'train_not_positive_or_below_buyhold',
    'test_pnl_not_positive',
    'test_not_better_than_buyhold_liquidation',
    'continuous_not_positive_or_below_buyhold',
  ]);
  if (reasons.every((reason) => provenLossReasons.has(reason))) return 'NO_EDGE';
  return 'UNKNOWN_TECHNICAL';
}
