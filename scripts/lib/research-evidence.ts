import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { Decimal, isUsableAddress, normalizeAddress, normalizeChain } from '@arb/core';
import { verifyOrdinarySpotReceivedAssetFeeModel } from './spot-fee-model.js';

export const RESEARCH_MANIFEST_SCHEMA_VERSION = 1 as const;
export const RESEARCH_VERDICTS = [
  'STRICT_PASS',
  'NO_EDGE',
  'INSUFFICIENT_SAMPLE',
  'UNKNOWN_TECHNICAL',
] as const;

export type ResearchVerdict = (typeof RESEARCH_VERDICTS)[number];

export interface ResearchFileRecord {
  path: string;
  bytes: number;
  sha256: string;
}

export interface ResearchAssetIdentityVenue {
  venueId: string;
  exchangeSymbol: string;
  chain: string;
  contract: string;
  source: string;
  observedAt: number;
}

export interface ResearchRunBinding {
  schemaVersion: 1;
  runId: string;
  verdict: ResearchVerdict;
  snapshotSha256: string;
  windowSha256: string;
  assetIdentitySha256: string;
  feeEvidenceSha256: string;
  configSha256: string;
  engineSourceSha256: string;
  engineExecutedBuildSha256: string;
}

export interface BoundResearchReport extends Record<string, unknown> {
  researchRunBinding: ResearchRunBinding;
}

export interface ResearchRunManifest {
  schemaVersion: 1;
  runId: string;
  createdAt: string;
  verdict: ResearchVerdict;
  snapshot: {
    status: 'HASH_BOUND';
    startAt: number;
    endAt: number;
    files: {
      books: ResearchFileRecord;
      trades: ResearchFileRecord;
      metadata: ResearchFileRecord;
      captureManifest?: ResearchFileRecord;
    };
    sha256: string;
  };
  window: {
    snapshotStartAt: number;
    snapshotEndAt: number;
    train: { startAt: number; endAt: number };
    test: { startAt: number; endAt: number };
    cutoffAt: number;
    sha256: string;
  };
  assetIdentity: {
    evidence: ResearchFileRecord;
    base: string;
    quote: string;
    chain: string;
    contract: string;
    venues: ResearchAssetIdentityVenue[];
    sha256: string;
  };
  feeEvidence: {
    source: ResearchFileRecord;
    strictEligible: true;
    feesBps: Record<string, string>;
    sha256: string;
  };
  configuration: ResearchFileRecord;
  engine: {
    source: {
      gitHead: string;
      worktreeState: 'clean' | 'dirty';
      diffSha256: string | null;
      files: ResearchFileRecord[];
      sha256: string;
    };
    executedBuild: {
      kind: 'tsx' | 'compiled';
      entrypoint: ResearchFileRecord;
      artifacts: ResearchFileRecord[];
      runtime: {
        name: string;
        version: string;
        nodeVersion: string;
        loaderName?: string;
        loaderVersion?: string;
      };
      sha256: string;
    };
  };
  result: {
    report: ResearchFileRecord;
  };
  binding: ResearchRunBinding;
  manifestSha256: string;
}

export interface ResearchRunEvidenceInput {
  rootDir: string;
  outputDir: string;
  registryPath: string;
  runId: string;
  createdAt?: string;
  snapshot: {
    booksPath: string;
    tradesPath: string;
    metadataPath: string;
    captureManifestPath?: string;
    startAt: number;
    endAt: number;
  };
  window: {
    trainStartAt: number;
    trainEndAt: number;
    testStartAt: number;
    testEndAt: number;
  };
  identityEvidencePath: string;
  feeEvidencePath: string;
  feeRatesBps: Readonly<Record<string, string>>;
  engine: {
    gitHead: string;
    worktreeState: 'clean' | 'dirty';
    diffSha256: string | null;
    sourcePaths: readonly string[];
    executedBuild: {
      kind: 'tsx' | 'compiled';
      entrypointPath: string;
      artifactPaths: readonly string[];
      runtime: {
        name: string;
        version: string;
        nodeVersion: string;
        loaderName?: string;
        loaderVersion?: string;
      };
    };
  };
  configPath: string;
  result: {
    verdict: ResearchVerdict;
    reportFileName?: string;
    report: Record<string, unknown>;
  };
}

export type ResearchEvidenceBuildResult =
  | {
      ok: true;
      manifest: ResearchRunManifest;
      report: BoundResearchReport;
      reportBytes: Buffer;
      manifestBytes: Buffer;
    }
  | { ok: false; reasons: string[] };

export interface ResearchRegistryEntry {
  schemaVersion: 1;
  runId: string;
  createdAt: string;
  verdict: ResearchVerdict;
  manifest: {
    path: string;
    sha256: string;
  };
}

export interface ResearchEvidenceWriteResult {
  manifest: ResearchRunManifest;
  report: BoundResearchReport;
  reportBytes: Buffer;
  manifestBytes: Buffer;
  manifestPath: string;
  reportPath: string;
  registryPath: string;
}

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (isRecord(value)) {
    return `{${Object.keys(value)
      .sort()
      .filter((key) => value[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

export function researchEvidenceSha256(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex');
}

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function prettyJsonBytes(value: unknown): Buffer {
  return Buffer.from(`${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function relativeToRoot(rootDir: string, path: string): string {
  const root = resolve(rootDir);
  const absolute = resolve(root, path);
  const portable = relative(root, absolute);
  if (
    portable === '' ||
    portable.startsWith(`..${sep}`) ||
    portable === '..' ||
    isAbsolute(portable)
  ) {
    throw new Error(`evidence_path_outside_root:${path}`);
  }
  return portable.split(sep).join('/');
}

function absoluteFromRoot(rootDir: string, path: string): string {
  return resolve(rootDir, path);
}

function fileRecord(rootDir: string, path: string): ResearchFileRecord {
  const absolute = resolve(rootDir, path);
  const bytes = readFileSync(absolute);
  return {
    path: relativeToRoot(rootDir, absolute),
    bytes: bytes.length,
    sha256: sha256(bytes),
  };
}

function normalizeContract(raw: unknown, chain: string): string | null {
  if (!isUsableAddress(typeof raw === 'string' ? raw : undefined)) return null;
  return normalizeAddress(String(raw), chain);
}

function parseIsoUtc(value: string | undefined, reasons: string[]): string {
  if (value === undefined) return new Date().toISOString();
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed) || new Date(parsed).toISOString() !== value) {
    reasons.push('created_at_not_iso_utc');
    return value;
  }
  return value;
}

function validateWindow(
  snapshot: ResearchRunEvidenceInput['snapshot'],
  window: ResearchRunEvidenceInput['window'],
  reasons: string[],
): void {
  const values = [
    snapshot.startAt,
    snapshot.endAt,
    window.trainStartAt,
    window.trainEndAt,
    window.testStartAt,
    window.testEndAt,
  ];
  if (values.some((value) => !Number.isSafeInteger(value))) reasons.push('window_not_integer_ms');
  if (window.trainStartAt >= window.trainEndAt) reasons.push('train_window_not_ordered');
  if (window.testStartAt >= window.testEndAt) reasons.push('test_window_not_ordered');
  if (window.trainEndAt !== window.testStartAt) reasons.push('train_test_windows_not_contiguous');
  if (window.trainStartAt !== snapshot.startAt || window.testEndAt !== snapshot.endAt) {
    reasons.push('snapshot_window_mismatch');
  }
}

function parseIdentity(
  rootDir: string,
  path: string,
  reasons: string[],
): {
  source: ResearchFileRecord;
  base: string;
  quote: string;
  chain: string;
  contract: string;
  venues: ResearchAssetIdentityVenue[];
  sha256: string;
} | null {
  const source = fileRecord(rootDir, path);
  const raw = JSON.parse(
    readFileSync(resolve(rootDir, path), 'utf8').replace(/^\uFEFF/, ''),
  ) as unknown;
  if (!isRecord(raw) || raw.schemaVersion !== 1) {
    reasons.push('identity_evidence_schema_invalid');
    return null;
  }
  const base = typeof raw.base === 'string' ? raw.base.trim().toUpperCase() : '';
  const quote = typeof raw.quote === 'string' ? raw.quote.trim().toUpperCase() : '';
  const chain = typeof raw.chain === 'string' ? normalizeChain(raw.chain) : '';
  const contract = normalizeContract(raw.contract, chain);
  if (base === '' || quote === '' || chain === '' || contract === null) {
    reasons.push('identity_evidence_asset_invalid');
    return null;
  }
  if (!Array.isArray(raw.venues) || raw.venues.length < 2) {
    reasons.push('identity_evidence_requires_two_venues');
    return null;
  }
  const venues: ResearchAssetIdentityVenue[] = [];
  const seen = new Set<string>();
  for (const row of raw.venues) {
    if (!isRecord(row)) {
      reasons.push('identity_evidence_venue_invalid');
      continue;
    }
    const venueId = typeof row.venueId === 'string' ? row.venueId.trim().toLowerCase() : '';
    const exchangeSymbol =
      typeof row.exchangeSymbol === 'string' ? row.exchangeSymbol.trim().toUpperCase() : '';
    const rowChain = typeof row.chain === 'string' ? normalizeChain(row.chain) : '';
    const rowContract = normalizeContract(row.contract, rowChain);
    const rowSource = typeof row.source === 'string' ? row.source.trim() : '';
    const observedAt = row.observedAt;
    if (venueId === '' || exchangeSymbol === '' || rowSource === '') {
      reasons.push('identity_evidence_venue_invalid');
      continue;
    }
    if (!Number.isSafeInteger(observedAt) || Number(observedAt) <= 0) {
      reasons.push(`identity_evidence_timestamp_invalid:${venueId}`);
    }
    if (seen.has(venueId)) reasons.push(`identity_evidence_duplicate_venue:${venueId}`);
    seen.add(venueId);
    if (rowChain !== chain || rowContract === null || rowContract !== contract) {
      reasons.push(`identity_evidence_mismatch:${venueId}`);
      continue;
    }
    venues.push({
      venueId,
      exchangeSymbol,
      chain: rowChain,
      contract: rowContract,
      source: rowSource,
      observedAt: Number(observedAt),
    });
  }
  const normalized = { schemaVersion: 1, base, quote, chain, contract, venues };
  return {
    source,
    base,
    quote,
    chain,
    contract,
    venues,
    sha256: researchEvidenceSha256({ sourceSha256: source.sha256, identity: normalized }),
  };
}

function parseFeeEvidence(
  rootDir: string,
  path: string,
  venues: readonly string[],
  rates: Readonly<Record<string, string>>,
  reasons: string[],
): {
  source: ResearchFileRecord;
  feesBps: Record<string, string>;
  sha256: string;
} | null {
  const source = fileRecord(rootDir, path);
  const feeDecimals: Record<string, Decimal> = {};
  const feesBps: Record<string, string> = {};
  for (const venueId of venues) {
    const raw = rates[venueId];
    if (raw === undefined) {
      reasons.push(`fee_rate_missing:${venueId}`);
      continue;
    }
    try {
      const rate = new Decimal(raw);
      if (!rate.isFinite() || rate.lt(0) || rate.gte(10_000)) {
        reasons.push(`fee_rate_invalid:${venueId}`);
        continue;
      }
      feeDecimals[venueId] = rate;
      feesBps[venueId] = rate.toFixed();
    } catch {
      reasons.push(`fee_rate_invalid:${venueId}`);
    }
  }
  if (reasons.length > 0) return null;
  const verification = verifyOrdinarySpotReceivedAssetFeeModel({
    venues,
    feesBps: feeDecimals,
    evidencePath: resolve(rootDir, path),
  });
  if (!verification.strictEligible) {
    reasons.push('fee_evidence_not_strict_eligible', ...verification.reasons);
    return null;
  }
  return {
    source,
    feesBps,
    sha256: researchEvidenceSha256({ sourceSha256: source.sha256, feesBps }),
  };
}

function parseEngine(
  rootDir: string,
  input: ResearchRunEvidenceInput['engine'],
  reasons: string[],
): {
  source: ResearchRunManifest['engine']['source'];
  executedBuild: ResearchRunManifest['engine']['executedBuild'];
} | null {
  if (!/^[a-f0-9]{40}$/.test(input.gitHead)) reasons.push('engine_git_head_invalid');
  if (input.worktreeState === 'dirty') {
    if (input.diffSha256 === null || !/^[a-f0-9]{64}$/.test(input.diffSha256)) {
      reasons.push('engine_dirty_diff_hash_invalid');
    }
  } else if (input.diffSha256 !== null) {
    reasons.push('engine_clean_diff_hash_must_be_null');
  }
  if (input.sourcePaths.length === 0) reasons.push('engine_source_paths_empty');
  if (input.executedBuild.artifactPaths.length === 0)
    reasons.push('executed_build_artifacts_empty');
  if (
    input.executedBuild.runtime.name.trim() === '' ||
    input.executedBuild.runtime.version.trim() === ''
  ) {
    reasons.push('executed_build_runtime_invalid');
  }
  if (input.executedBuild.runtime.nodeVersion.trim() === '') {
    reasons.push('executed_build_node_version_missing');
  }
  if (reasons.length > 0) return null;

  const sourceFiles = [...new Set(input.sourcePaths)].map((path) => fileRecord(rootDir, path));
  const sourcePathSet = new Set(sourceFiles.map((file) => file.path));
  const artifacts = input.executedBuild.artifactPaths.map((path) => fileRecord(rootDir, path));
  if (!artifacts.some((artifact) => !sourcePathSet.has(artifact.path))) {
    reasons.push('executed_build_identity_source_only');
    return null;
  }
  const entrypoint = fileRecord(rootDir, input.executedBuild.entrypointPath);
  const runtime = {
    name: input.executedBuild.runtime.name,
    version: input.executedBuild.runtime.version,
    nodeVersion: input.executedBuild.runtime.nodeVersion,
    ...(input.executedBuild.runtime.loaderName === undefined
      ? {}
      : { loaderName: input.executedBuild.runtime.loaderName }),
    ...(input.executedBuild.runtime.loaderVersion === undefined
      ? {}
      : { loaderVersion: input.executedBuild.runtime.loaderVersion }),
  };
  const source = {
    gitHead: input.gitHead,
    worktreeState: input.worktreeState,
    diffSha256: input.diffSha256,
    files: sourceFiles,
    sha256: researchEvidenceSha256({
      gitHead: input.gitHead,
      worktreeState: input.worktreeState,
      diffSha256: input.diffSha256,
      files: sourceFiles,
    }),
  };
  const executedBuild = {
    kind: input.executedBuild.kind,
    entrypoint,
    artifacts,
    runtime,
    sha256: researchEvidenceSha256({
      kind: input.executedBuild.kind,
      entrypoint,
      artifacts,
      runtime,
    }),
  };
  return { source, executedBuild };
}

export function createResearchRunEvidence(
  input: ResearchRunEvidenceInput,
): ResearchEvidenceBuildResult {
  const reasons: string[] = [];
  if (!RESEARCH_VERDICTS.includes(input.result.verdict)) reasons.push('verdict_invalid');
  if (!/^[a-z0-9][a-z0-9._-]{0,127}$/.test(input.runId)) reasons.push('run_id_invalid');
  const createdAt = parseIsoUtc(input.createdAt, reasons);
  validateWindow(input.snapshot, input.window, reasons);
  if (reasons.length > 0) return { ok: false, reasons };

  try {
    const snapshotFiles = {
      books: fileRecord(input.rootDir, input.snapshot.booksPath),
      trades: fileRecord(input.rootDir, input.snapshot.tradesPath),
      metadata: fileRecord(input.rootDir, input.snapshot.metadataPath),
      ...(input.snapshot.captureManifestPath === undefined
        ? {}
        : { captureManifest: fileRecord(input.rootDir, input.snapshot.captureManifestPath) }),
    };
    const snapshotBody = {
      status: 'HASH_BOUND' as const,
      startAt: input.snapshot.startAt,
      endAt: input.snapshot.endAt,
      files: snapshotFiles,
    };
    const snapshot = {
      ...snapshotBody,
      sha256: researchEvidenceSha256(snapshotBody),
    };
    const windowBody = {
      snapshotStartAt: input.snapshot.startAt,
      snapshotEndAt: input.snapshot.endAt,
      train: { startAt: input.window.trainStartAt, endAt: input.window.trainEndAt },
      test: { startAt: input.window.testStartAt, endAt: input.window.testEndAt },
      cutoffAt: input.window.trainEndAt,
    };
    const window = {
      ...windowBody,
      sha256: researchEvidenceSha256(windowBody),
    };
    const identity = parseIdentity(input.rootDir, input.identityEvidencePath, reasons);
    if (identity === null) return { ok: false, reasons };
    const feeEvidence = parseFeeEvidence(
      input.rootDir,
      input.feeEvidencePath,
      identity.venues.map((venue) => venue.venueId),
      input.feeRatesBps,
      reasons,
    );
    if (feeEvidence === null) return { ok: false, reasons: [...new Set(reasons)] };
    const engine = parseEngine(input.rootDir, input.engine, reasons);
    if (engine === null) return { ok: false, reasons };
    const configuration = fileRecord(input.rootDir, input.configPath);

    const bindingBody = {
      schemaVersion: RESEARCH_MANIFEST_SCHEMA_VERSION,
      runId: input.runId,
      verdict: input.result.verdict,
      snapshotSha256: snapshot.sha256,
      windowSha256: window.sha256,
      assetIdentitySha256: identity.sha256,
      feeEvidenceSha256: feeEvidence.sha256,
      configSha256: configuration.sha256,
      engineSourceSha256: engine.source.sha256,
      engineExecutedBuildSha256: engine.executedBuild.sha256,
    } satisfies Omit<ResearchRunBinding, 'schemaVersion'> & { schemaVersion: 1 };
    const binding: ResearchRunBinding = bindingBody;

    if (Object.hasOwn(input.result.report, 'researchRunBinding')) {
      return { ok: false, reasons: ['report_binding_field_reserved'] };
    }
    const report: BoundResearchReport = {
      ...input.result.report,
      researchRunBinding: binding,
    };
    const reportBytes = prettyJsonBytes(report);
    const reportFileName = input.result.reportFileName ?? 'report.json';
    if (basename(reportFileName) !== reportFileName) {
      return { ok: false, reasons: ['report_file_name_invalid'] };
    }
    const reportPath = resolve(input.outputDir, reportFileName);
    const reportRecord: ResearchFileRecord = {
      path: relativeToRoot(input.rootDir, reportPath),
      bytes: reportBytes.length,
      sha256: sha256(reportBytes),
    };

    const manifestBody = {
      schemaVersion: RESEARCH_MANIFEST_SCHEMA_VERSION,
      runId: input.runId,
      createdAt,
      verdict: input.result.verdict,
      snapshot,
      window,
      assetIdentity: {
        evidence: identity.source,
        base: identity.base,
        quote: identity.quote,
        chain: identity.chain,
        contract: identity.contract,
        venues: identity.venues,
        sha256: identity.sha256,
      },
      feeEvidence: { ...feeEvidence, strictEligible: true as const },
      configuration,
      engine,
      result: { report: reportRecord },
      binding,
    } satisfies Omit<ResearchRunManifest, 'manifestSha256'>;
    const manifest: ResearchRunManifest = {
      ...manifestBody,
      manifestSha256: researchEvidenceSha256(manifestBody),
    };
    return {
      ok: true,
      manifest,
      report,
      reportBytes,
      manifestBytes: prettyJsonBytes(manifest),
    };
  } catch (error) {
    return {
      ok: false,
      reasons: [`evidence_read_failed:${error instanceof Error ? error.message : String(error)}`],
    };
  }
}

export interface ResearchEvidenceValidationInput {
  rootDir: string;
  manifestPath: string;
  registryPath: string;
}

export interface ResearchEvidenceValidationResult {
  ok: boolean;
  reasons: string[];
}

function validateFileRecord(
  rootDir: string,
  record: ResearchFileRecord,
  label: string,
  reasons: string[],
): Buffer | null {
  try {
    const bytes = readFileSync(absoluteFromRoot(rootDir, record.path));
    if (bytes.length !== record.bytes) reasons.push(`${label}_size_mismatch`);
    if (sha256(bytes) !== record.sha256) reasons.push(`${label}_hash_mismatch`);
    return bytes;
  } catch {
    reasons.push(`${label}_missing`);
    return null;
  }
}

function categoryBody<T extends { sha256: string }>(value: T): Omit<T, 'sha256'> {
  const { sha256: _sha256, ...body } = value;
  return body;
}

function validateManifestDigest(manifest: ResearchRunManifest, reasons: string[]): void {
  if (!/^[a-f0-9]{64}$/.test(manifest.manifestSha256)) {
    reasons.push('manifest_digest_invalid');
    return;
  }
  const body = Object.fromEntries(
    Object.entries(manifest).filter(([key]) => key !== 'manifestSha256'),
  );
  if (researchEvidenceSha256(body) !== manifest.manifestSha256) {
    reasons.push('manifest_digest_mismatch');
  }
}

function validateRegistryEntry(
  rootDir: string,
  registryPath: string,
  manifestPath: string,
  manifest: ResearchRunManifest,
  reasons: string[],
): void {
  try {
    const entries = readResearchRegistry(registryPath);
    const matches = entries.filter((entry) => entry.runId === manifest.runId);
    if (matches.length === 0) {
      reasons.push('registry_entry_missing');
      return;
    }
    if (matches.length > 1) reasons.push('registry_run_id_duplicated');
    const entry = matches[0];
    if (entry?.manifest.sha256 !== manifest.manifestSha256) {
      reasons.push('registry_manifest_hash_mismatch');
    }
    if (entry?.verdict !== manifest.verdict) reasons.push('registry_verdict_mismatch');
    if (entry?.createdAt !== manifest.createdAt) reasons.push('registry_created_at_mismatch');
    if (entry?.manifest.path !== relativeToRoot(rootDir, manifestPath)) {
      reasons.push('registry_manifest_path_mismatch');
    }
  } catch (error) {
    reasons.push(`registry_invalid:${error instanceof Error ? error.message : String(error)}`);
  }
}

export function readResearchRegistry(path: string): ResearchRegistryEntry[] {
  if (!existsSync(path)) return [];
  const raw = readFileSync(path, 'utf8');
  return raw
    .split(/\r?\n/)
    .filter((line) => line.trim() !== '')
    .map((line, index) => {
      const parsed = JSON.parse(line) as unknown;
      if (
        !isRecord(parsed) ||
        parsed.schemaVersion !== RESEARCH_MANIFEST_SCHEMA_VERSION ||
        typeof parsed.runId !== 'string' ||
        typeof parsed.createdAt !== 'string' ||
        !RESEARCH_VERDICTS.includes(parsed.verdict as ResearchVerdict) ||
        !isRecord(parsed.manifest) ||
        typeof parsed.manifest.path !== 'string' ||
        typeof parsed.manifest.sha256 !== 'string' ||
        !/^[a-f0-9]{64}$/.test(parsed.manifest.sha256)
      ) {
        throw new Error(`registry_record_invalid:${index + 1}`);
      }
      return parsed as unknown as ResearchRegistryEntry;
    });
}

function validateSnapshotFile(
  rootDir: string,
  record: ResearchFileRecord,
  name: 'books' | 'trades' | 'metadata' | 'capture_manifest',
  reasons: string[],
): void {
  const previous = reasons.length;
  validateFileRecord(rootDir, record, `snapshot_${name}`, reasons);
  if (reasons.length > previous) reasons.push(`snapshot_file_changed:${name}`);
}

export function validateResearchRunEvidence(
  input: ResearchEvidenceValidationInput,
): ResearchEvidenceValidationResult {
  const reasons: string[] = [];
  let manifest: ResearchRunManifest;
  try {
    const parsed = JSON.parse(readFileSync(input.manifestPath, 'utf8')) as unknown;
    if (!isRecord(parsed)) return { ok: false, reasons: ['manifest_not_object'] };
    manifest = parsed as unknown as ResearchRunManifest;
  } catch (error) {
    return {
      ok: false,
      reasons: [`manifest_read_failed:${error instanceof Error ? error.message : String(error)}`],
    };
  }

  if (manifest.schemaVersion !== RESEARCH_MANIFEST_SCHEMA_VERSION) {
    reasons.push('manifest_schema_unsupported');
  }
  if (!RESEARCH_VERDICTS.includes(manifest.verdict)) reasons.push('verdict_invalid');
  validateManifestDigest(manifest, reasons);
  validateRegistryEntry(input.rootDir, input.registryPath, input.manifestPath, manifest, reasons);

  validateSnapshotFile(input.rootDir, manifest.snapshot.files.books, 'books', reasons);
  validateSnapshotFile(input.rootDir, manifest.snapshot.files.trades, 'trades', reasons);
  validateSnapshotFile(input.rootDir, manifest.snapshot.files.metadata, 'metadata', reasons);
  if (manifest.snapshot.files.captureManifest !== undefined) {
    validateSnapshotFile(
      input.rootDir,
      manifest.snapshot.files.captureManifest,
      'capture_manifest',
      reasons,
    );
  }
  validateFileRecord(input.rootDir, manifest.assetIdentity.evidence, 'identity_evidence', reasons);
  validateFileRecord(input.rootDir, manifest.feeEvidence.source, 'fee_evidence', reasons);
  validateFileRecord(input.rootDir, manifest.configuration, 'config', reasons);
  for (const file of manifest.engine.source.files) {
    validateFileRecord(input.rootDir, file, 'engine_source', reasons);
  }
  validateFileRecord(
    input.rootDir,
    manifest.engine.executedBuild.entrypoint,
    'executed_entrypoint',
    reasons,
  );
  for (const file of manifest.engine.executedBuild.artifacts) {
    validateFileRecord(input.rootDir, file, 'executed_artifact', reasons);
  }
  const reportBytes = validateFileRecord(input.rootDir, manifest.result.report, 'report', reasons);
  if (reportBytes !== null && manifest.result.report.sha256 !== sha256(reportBytes)) {
    reasons.push('stale_report');
  }

  const snapshotBody = categoryBody(manifest.snapshot);
  if (researchEvidenceSha256(snapshotBody) !== manifest.snapshot.sha256) {
    reasons.push('snapshot_digest_mismatch');
  }
  const windowBody = categoryBody(manifest.window);
  if (researchEvidenceSha256(windowBody) !== manifest.window.sha256) {
    reasons.push('window_digest_mismatch');
  }
  const identityBody = {
    sourceSha256: manifest.assetIdentity.evidence.sha256,
    identity: {
      schemaVersion: RESEARCH_MANIFEST_SCHEMA_VERSION,
      base: manifest.assetIdentity.base,
      quote: manifest.assetIdentity.quote,
      chain: manifest.assetIdentity.chain,
      contract: manifest.assetIdentity.contract,
      venues: manifest.assetIdentity.venues,
    },
  };
  if (researchEvidenceSha256(identityBody) !== manifest.assetIdentity.sha256) {
    reasons.push('identity_digest_mismatch');
  }
  const feeBody = {
    sourceSha256: manifest.feeEvidence.source.sha256,
    feesBps: manifest.feeEvidence.feesBps,
  };
  if (researchEvidenceSha256(feeBody) !== manifest.feeEvidence.sha256) {
    reasons.push('fee_evidence_digest_mismatch');
  }
  const sourceBody = {
    gitHead: manifest.engine.source.gitHead,
    worktreeState: manifest.engine.source.worktreeState,
    diffSha256: manifest.engine.source.diffSha256,
    files: manifest.engine.source.files,
  };
  if (researchEvidenceSha256(sourceBody) !== manifest.engine.source.sha256) {
    reasons.push('engine_source_digest_mismatch');
  }
  const executedBody = {
    kind: manifest.engine.executedBuild.kind,
    entrypoint: manifest.engine.executedBuild.entrypoint,
    artifacts: manifest.engine.executedBuild.artifacts,
    runtime: manifest.engine.executedBuild.runtime,
  };
  if (researchEvidenceSha256(executedBody) !== manifest.engine.executedBuild.sha256) {
    reasons.push('executed_build_digest_mismatch');
  }

  const bindingChecks: Array<[string, string, string]> = [
    ['snapshot', manifest.binding.snapshotSha256, manifest.snapshot.sha256],
    ['window', manifest.binding.windowSha256, manifest.window.sha256],
    ['identity', manifest.binding.assetIdentitySha256, manifest.assetIdentity.sha256],
    ['fee', manifest.binding.feeEvidenceSha256, manifest.feeEvidence.sha256],
    ['config', manifest.binding.configSha256, manifest.configuration.sha256],
    ['engine_source', manifest.binding.engineSourceSha256, manifest.engine.source.sha256],
    [
      'engine_executed_build',
      manifest.binding.engineExecutedBuildSha256,
      manifest.engine.executedBuild.sha256,
    ],
  ];
  for (const [label, left, right] of bindingChecks) {
    if (left !== right) reasons.push(`binding_mismatch:${label}`);
  }

  try {
    const report = JSON.parse(
      readFileSync(absoluteFromRoot(input.rootDir, manifest.result.report.path), 'utf8'),
    ) as unknown;
    if (!isRecord(report) || !isRecord(report.researchRunBinding)) {
      reasons.push('report_binding_missing', 'stale_report');
    } else if (
      researchEvidenceSha256(report.researchRunBinding) !== researchEvidenceSha256(manifest.binding)
    ) {
      reasons.push('report_binding_mismatch', 'stale_report');
    }
  } catch {
    reasons.push('report_json_invalid', 'stale_report');
  }

  const uniqueReasons = [...new Set(reasons)];
  return { ok: uniqueReasons.length === 0, reasons: uniqueReasons };
}

export function writeResearchRunEvidence(
  input: ResearchRunEvidenceInput,
): ResearchEvidenceWriteResult {
  const reportPath = resolve(input.outputDir, input.result.reportFileName ?? 'report.json');
  const manifestPath = resolve(input.outputDir, 'manifest.json');
  if (existsSync(manifestPath)) throw new Error(`research_manifest_exists:${manifestPath}`);
  if (existsSync(reportPath)) throw new Error(`research_report_exists:${reportPath}`);
  if (readResearchRegistry(input.registryPath).some((entry) => entry.runId === input.runId)) {
    throw new Error(`research_run_id_exists:${input.runId}`);
  }

  const built = createResearchRunEvidence(input);
  if (!built.ok) {
    throw new Error(`research_evidence_invalid:${built.reasons.join(',')}`);
  }

  mkdirSync(dirname(reportPath), { recursive: true });
  writeFileSync(reportPath, built.reportBytes, { flag: 'wx' });
  writeFileSync(manifestPath, built.manifestBytes, { flag: 'wx' });
  const registryEntry: ResearchRegistryEntry = {
    schemaVersion: RESEARCH_MANIFEST_SCHEMA_VERSION,
    runId: built.manifest.runId,
    createdAt: built.manifest.createdAt,
    verdict: built.manifest.verdict,
    manifest: {
      path: relativeToRoot(input.rootDir, manifestPath),
      sha256: built.manifest.manifestSha256,
    },
  };
  mkdirSync(dirname(input.registryPath), { recursive: true });
  appendFileSync(input.registryPath, `${JSON.stringify(registryEntry)}\n`, 'utf8');
  return {
    manifest: built.manifest,
    report: built.report,
    reportBytes: built.reportBytes,
    manifestBytes: built.manifestBytes,
    manifestPath,
    reportPath,
    registryPath: input.registryPath,
  };
}

export function manifestPathFromRecord(rootDir: string, record: ResearchFileRecord): string {
  return absoluteFromRoot(rootDir, record.path);
}
