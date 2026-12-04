import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  RESEARCH_VERDICTS,
  createResearchRunEvidence,
  readResearchRegistry,
  validateResearchRunEvidence,
  writeResearchRunEvidence,
  type ResearchRunEvidenceInput,
} from '../lib/research-evidence.js';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const BASE = 'WLFI';
const QUOTE = 'USDT';
const CHAIN = 'ethereum';
const CONTRACT = '0xda5e1988097297dcdc1f90d4dfe7909e847cbef6';

function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function writeText(path: string, value: string): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, value, 'utf8');
}

function feeEvidence(): Record<string, unknown> {
  const body = {
    schemaVersion: 1,
    product: 'ordinary_spot',
    venues: {
      gateio: {
        takerBps: '2.97',
        orders: 106,
        buyOrders: 57,
        sellOrders: 49,
        buyFeeCurrency: 'base',
        sellFeeCurrency: 'quote',
        exclusions: ['coupon', 'platform_token', 'point_card', 'account_rebate'],
      },
      bitget: {
        takerBps: '2',
        orders: 45,
        buyOrders: 28,
        sellOrders: 17,
        buyFeeCurrency: 'base',
        sellFeeCurrency: 'quote',
        exclusions: ['coupon', 'platform_token', 'point_card', 'account_rebate'],
      },
    },
  };
  return { ...body, evidenceSha256: sha256(JSON.stringify(body)) };
}

function identityEvidence(): Record<string, unknown> {
  return {
    schemaVersion: 1,
    base: BASE,
    quote: QUOTE,
    chain: CHAIN,
    contract: CONTRACT,
    venues: [
      {
        venueId: 'gateio',
        exchangeSymbol: 'WLFI_USDT',
        chain: CHAIN,
        contract: CONTRACT,
        source: 'ccxt market contract evidence',
        observedAt: 1_796_300_000_000,
      },
      {
        venueId: 'bitget',
        exchangeSymbol: 'WLFIUSDT',
        chain: CHAIN,
        contract: CONTRACT,
        source: 'ccxt market contract evidence',
        observedAt: 1_796_300_000_000,
      },
    ],
  };
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'research-evidence-'));
  roots.push(root);
  const data = join(root, 'data');
  const output = join(data, 'research', 'run-1');
  const registry = join(data, 'research', 'registry.jsonl');
  const books = join(data, 'snapshot', 'books.sqlite');
  const trades = join(data, 'snapshot', 'trades.sqlite');
  const metadata = join(data, 'snapshot', 'metadata.json');
  const identity = join(data, 'snapshot', 'identity.json');
  const fees = join(data, 'snapshot', 'fees.json');
  const config = join(root, 'config', 'research.json');
  const source = join(root, 'scripts', 'research.ts');
  const artifact = join(root, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  writeText(books, 'books snapshot\n');
  writeText(trades, 'trades snapshot\n');
  writeJson(metadata, { markets: ['gateio', 'bitget'] });
  writeJson(identity, identityEvidence());
  writeJson(fees, feeEvidence());
  writeJson(config, { strategy: 'frozen', minNetBps: '4' });
  writeText(source, 'export const strategy = "frozen";\n');
  writeText(artifact, 'export const loader = "tsx";\n');

  return {
    root,
    output,
    registry,
    books,
    trades,
    metadata,
    identity,
    fees,
    config,
    source,
    artifact,
  };
}

function evidenceInput(
  files: ReturnType<typeof fixture>,
  runId: string,
  outputDir = join(files.root, 'data', 'research', runId),
): ResearchRunEvidenceInput {
  return {
    rootDir: files.root,
    outputDir,
    registryPath: files.registry,
    runId,
    createdAt: '2026-12-04T01:30:00.000Z',
    snapshot: {
      booksPath: files.books,
      tradesPath: files.trades,
      metadataPath: files.metadata,
      startAt: 1_000,
      endAt: 10_000,
    },
    window: {
      trainStartAt: 1_000,
      trainEndAt: 7_000,
      testStartAt: 7_000,
      testEndAt: 10_000,
    },
    identityEvidencePath: files.identity,
    feeEvidencePath: files.fees,
    feeRatesBps: { gateio: '2.97', bitget: '2' },
    engine: {
      gitHead: 'a'.repeat(40),
      worktreeState: 'clean',
      diffSha256: null,
      sourcePaths: [files.source],
      executedBuild: {
        kind: 'tsx',
        entrypointPath: files.source,
        artifactPaths: [files.artifact],
        runtime: {
          name: 'node',
          version: process.version,
          nodeVersion: process.version,
          loaderName: 'tsx',
          loaderVersion: '4.20.6',
        },
      },
    },
    configPath: files.config,
    result: {
      verdict: 'INSUFFICIENT_SAMPLE',
      report: { metrics: { closedBatches: 3, netPnlUsd: '1.23' } },
    },
  };
}

describe('research run evidence', () => {
  it('binds the snapshot, window, identity, fees, config, engine and result as one manifest', () => {
    const files = fixture();
    const outcome = createResearchRunEvidence({
      rootDir: files.root,
      outputDir: files.output,
      registryPath: files.registry,
      runId: 'run-1',
      createdAt: '2026-12-04T01:30:00.000Z',
      snapshot: {
        booksPath: files.books,
        tradesPath: files.trades,
        metadataPath: files.metadata,
        startAt: 1_000,
        endAt: 10_000,
      },
      window: {
        trainStartAt: 1_000,
        trainEndAt: 7_000,
        testStartAt: 7_000,
        testEndAt: 10_000,
      },
      identityEvidencePath: files.identity,
      feeEvidencePath: files.fees,
      feeRatesBps: { gateio: '2.97', bitget: '2' },
      engine: {
        gitHead: 'a'.repeat(40),
        worktreeState: 'clean',
        diffSha256: null,
        sourcePaths: [files.source],
        executedBuild: {
          kind: 'tsx',
          entrypointPath: files.source,
          artifactPaths: [files.artifact],
          runtime: {
            name: 'node',
            version: process.version,
            nodeVersion: process.version,
            loaderName: 'tsx',
            loaderVersion: '4.20.6',
          },
        },
      },
      configPath: files.config,
      result: {
        verdict: 'INSUFFICIENT_SAMPLE',
        report: { metrics: { closedBatches: 3, netPnlUsd: '1.23' } },
      },
    });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) {
      expect(outcome.reasons).toEqual([]);
      return;
    }

    const manifest = outcome.manifest;
    expect(manifest.runId).toBe('run-1');
    expect(manifest.verdict).toBe('INSUFFICIENT_SAMPLE');
    expect(manifest.snapshot.files.books.sha256).toBe(sha256(readFileSync(files.books)));
    expect(manifest.snapshot.files.trades.sha256).toBe(sha256(readFileSync(files.trades)));
    expect(manifest.snapshot.files.metadata.sha256).toBe(sha256(readFileSync(files.metadata)));
    expect(manifest.window.train).toEqual({ startAt: 1_000, endAt: 7_000 });
    expect(manifest.window.test).toEqual({ startAt: 7_000, endAt: 10_000 });
    expect(manifest.assetIdentity.contract).toBe(CONTRACT);
    expect(manifest.feeEvidence.strictEligible).toBe(true);
    expect(manifest.configuration.sha256).toBe(sha256(readFileSync(files.config)));
    expect(manifest.engine.source.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(manifest.engine.executedBuild.artifacts[0]?.sha256).toBe(
      sha256(readFileSync(files.artifact)),
    );
    expect(manifest.result.report.sha256).toBe(sha256(outcome.reportBytes));
    expect(outcome.report.researchRunBinding).toEqual(manifest.binding);
    expect(manifest.manifestSha256).toMatch(/^[a-f0-9]{64}$/);
  });

  it('writes the report and manifest, then appends a registry record without rewriting history', () => {
    const files = fixture();
    const first = writeResearchRunEvidence(evidenceInput(files, 'run-1'));
    const registryBeforeSecondRun = readFileSync(files.registry, 'utf8');

    const second = writeResearchRunEvidence(evidenceInput(files, 'run-2'));

    expect(existsSync(first.reportPath)).toBe(true);
    expect(existsSync(first.manifestPath)).toBe(true);
    expect(JSON.parse(readFileSync(first.manifestPath, 'utf8'))).toEqual(first.manifest);
    expect(JSON.parse(readFileSync(first.reportPath, 'utf8'))).toEqual(first.report);
    expect(readFileSync(files.registry, 'utf8').startsWith(registryBeforeSecondRun)).toBe(true);
    expect(readResearchRegistry(files.registry)).toEqual([
      {
        schemaVersion: 1,
        runId: 'run-1',
        createdAt: '2026-12-04T01:30:00.000Z',
        verdict: 'INSUFFICIENT_SAMPLE',
        manifest: {
          path: 'data/research/run-1/manifest.json',
          sha256: first.manifest.manifestSha256,
        },
      },
      {
        schemaVersion: 1,
        runId: 'run-2',
        createdAt: '2026-12-04T01:30:00.000Z',
        verdict: 'INSUFFICIENT_SAMPLE',
        manifest: {
          path: 'data/research/run-2/manifest.json',
          sha256: second.manifest.manifestSha256,
        },
      },
    ]);
  });

  it('rejects a stale report whose bytes no longer match the manifest', () => {
    const files = fixture();
    const written = writeResearchRunEvidence(evidenceInput(files, 'run-1'));

    expect(
      validateResearchRunEvidence({
        rootDir: files.root,
        manifestPath: written.manifestPath,
        registryPath: files.registry,
      }),
    ).toEqual({ ok: true, reasons: [] });

    writeFileSync(
      written.reportPath,
      JSON.stringify({ ...written.report, metrics: { closedBatches: 999 } }),
      'utf8',
    );

    const stale = validateResearchRunEvidence({
      rootDir: files.root,
      manifestPath: written.manifestPath,
      registryPath: files.registry,
    });
    expect(stale.ok).toBe(false);
    expect(stale.reasons).toEqual(expect.arrayContaining(['report_hash_mismatch', 'stale_report']));
  });

  it('rejects a snapshot whose immutable file bytes changed after manifest creation', () => {
    const files = fixture();
    const written = writeResearchRunEvidence(evidenceInput(files, 'run-1'));
    writeText(files.books, 'mutated books snapshot\n');

    const validation = validateResearchRunEvidence({
      rootDir: files.root,
      manifestPath: written.manifestPath,
      registryPath: files.registry,
    });

    expect(validation.ok).toBe(false);
    expect(validation.reasons).toContain('snapshot_file_changed:books');
  });

  it('rejects asset identity evidence when venues disagree on chain or contract', () => {
    const files = fixture();
    const identity = identityEvidence();
    const venues = identity.venues as Array<Record<string, unknown>>;
    venues[1] = {
      ...venues[1],
      chain: 'bsc',
      contract: '0x0000000000000000000000000000000000000001',
    };
    writeJson(files.identity, identity);

    const outcome = createResearchRunEvidence(evidenceInput(files, 'run-1'));

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.reasons).toContain('identity_evidence_mismatch:bitget');
  });

  it('rejects fee evidence that is not strict eligible for the run venues', () => {
    const files = fixture();
    writeJson(files.fees, { orders: [] });

    const outcome = createResearchRunEvidence(evidenceInput(files, 'run-1'));

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.reasons).toContain('fee_evidence_not_strict_eligible');
  });

  it('rejects source-only engine identity without an executed runtime artifact', () => {
    const files = fixture();
    const input = evidenceInput(files, 'run-1');
    input.engine.executedBuild.artifactPaths = [];

    const outcome = createResearchRunEvidence(input);

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.reasons).toContain('executed_build_artifacts_empty');
  });

  it('keeps every strict research verdict distinct and rejects invented success labels', () => {
    const files = fixture();
    const input = evidenceInput(files, 'run-1');

    for (const verdict of RESEARCH_VERDICTS) {
      const outcome = createResearchRunEvidence({
        ...input,
        result: { ...input.result, verdict },
      });
      expect(outcome.ok).toBe(true);
      if (outcome.ok) expect(outcome.manifest.verdict).toBe(verdict);
    }

    const invalid = createResearchRunEvidence({
      ...input,
      result: { ...input.result, verdict: 'STRICT_OUTCOME' as never },
    });
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) expect(invalid.reasons).toContain('verdict_invalid');
  });

  it('refuses to append or overwrite a second manifest with the same run id', () => {
    const files = fixture();
    const first = writeResearchRunEvidence(evidenceInput(files, 'run-1'));
    const registryBytes = readFileSync(files.registry);

    expect(() =>
      writeResearchRunEvidence(
        evidenceInput(files, 'run-1', join(files.root, 'data', 'research', 'duplicate')),
      ),
    ).toThrow(/research_run_id_exists:run-1/);
    expect(readFileSync(files.registry)).toEqual(registryBytes);
    expect(existsSync(first.manifestPath)).toBe(true);
  });
});
