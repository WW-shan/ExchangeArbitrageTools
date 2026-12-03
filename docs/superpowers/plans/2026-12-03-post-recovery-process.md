# Post-Recovery Process Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Restore a safe, reproducible engineering and research baseline, then gate forward validation and any live execution on evidence.

**Architecture:** Preserve current user changes in an audited snapshot. Review and integrate existing safety/research units before adding CI and the research evidence contract. Runtime gates remain fail-closed; no live command is executed by implementation agents.

**Tech Stack:** TypeScript, Node.js 22.5+, npm workspaces, Vitest, SQLite, GitHub Actions, Prettier.

**Spec:** docs/superpowers/specs/2026-12-03-post-recovery-process-design.md

## Global Constraints

- Preserve all user work and unrelated files; no reset, clean, checkout-overwrite, or force-push.
- No live orders, withdrawals, signing, credential reads, or live-profile launches.
- Do not relax existing strict research or execution gates.
- Test-first for behavior changes, with red and green evidence.
- Verify every agent result using actual files and fresh commands.

## Task 1: Preserve and audit the current worktree

**Files:**

- Create: `.audit-tmp/plan-ledger/post-recovery-2026-12-03.md` (ignored local ledger)
- Inspect: staged, unstaged and untracked changes; stash metadata; existing tests.

- [ ] Record `git status`, diff stats, stash hashes and a complete patch for every
      staged, unstaged and untracked source file without exposing account data.
- [ ] Verify patch application against the current base in an isolated temporary
      directory, without changing the working tree.
- [ ] Classify changes into safety, inventory-cycle, research-hardening and
      documentation units; record conflicting hunks and dependencies.
- [ ] Never reset the index or delete any user file.

## Task 2: Integrate and verify safety defaults

**Files:**

- Modify: `apps/dashboard/src/server.ts`, dashboard tests/UI as already staged.
- Modify: `package.json`, `scripts/start-rotation.ps1`, watchdog/install scripts.
- Inspect: `config/live-test.toml`, `config/live-rotation.toml`.

- [ ] Preserve existing dashboard kill-switch release rejection tests.
- [ ] Verify default `rotation:start` selects only `config/live-test.toml`.
- [ ] Verify watchdog launches `--auto` only with the explicitly selected profile;
      default live flags remain off in live-test.
- [ ] Do not widen live risk limits; preserve existing values unless user-approved.
- [ ] Run dashboard and operational-default tests and full typecheck.

## Task 3: Repair hedge execution identity retries

**Files:**

- Modify: `apps/executor/src/residual-hedge.ts`.
- Test: `apps/executor/tests/auto-residual-hedge.test.ts` and residual-hedge tests.

- [ ] Add a deterministic test with two definitive no-fill retries at the same
      timestamp and prove unique HEDGE execution batch IDs.
- [ ] Confirm current implementation fails with UNIQUE executions.batch_id.
- [ ] Introduce monotonic attempt-qualified identity (preserve parent linkage and
      idempotent recovery); never rely on wall-clock uniqueness.
- [ ] Run focused tests, full suite, and repeat full suite three times.

## Task 4: CI and dependency security

**Files:**

- Create: `.github/workflows/ci.yml`.
- Modify: workspace package manifests and lockfile only for required security updates.

- [ ] Add CI for `npm ci`, production/test typecheck, full tests, backtest,
      formatting, and official-registry `npm audit --omit=dev`.
- [ ] Update vulnerable `@fastify/static`, CCXT/undici/ws and cross-spawn dependency
      paths with compatible versions; do not force unrelated breaking changes.
- [ ] Run affected dashboard, venue, storage and full tests.
- [ ] Require zero high/critical production vulnerabilities.

## Task 5: Review and integrate research changes

**Files:**

- Review: staged scanner inventory-cycle and discovery-identity changes.
- Review: staged/unstaged fee, asset-identity, snapshot and replay changes.
- Test: corresponding scanner, core and scripts tests.

- [ ] Preserve current evidence gates and UNKNOWN semantics.
- [ ] Validate existing regression coverage before changing any research code.
- [ ] Bind executed build identity in addition to source hashing before FINAL use.
- [ ] Keep missing snapshots explicitly SNAPSHOT_LOST; do not substitute a window.
- [ ] Run focused and full tests and record invalidated historical reports.

## Task 6: Current status and research evidence contract

**Files:**

- Create: `docs/current-status.md`.
- Create: focused manifest/registry modules and tests under `scripts/lib/` and `scripts/tests/`.
- Modify: research replay CLI only after tests define its contract.

- [ ] Write failing tests for manifest validation, immutable snapshot hash binding,
      fee/identity failure, stale reports, append-only registry and verdict separation.
- [ ] Implement a manifest binding snapshot, fee evidence, identity, engine and
      executed build, windows, configuration and result hashes.
- [ ] Append `run_id` records to a data registry; never mutate prior records.
- [ ] Mark original unavailable locked window SNAPSHOT_LOST; register any new
      capture explicitly without claiming equivalence.
- [ ] Document current Phase 1 status and NO_STRICT_POSITIVE_RETURN.

## Task 7: Research and forward/live gates

**Files:**

- Modify: research and operator documentation only until Phase 3 evidence exists.

- [ ] Do not begin new strategy parameter grids before Tasks 1-6 exit.
- [ ] Require Phase 3 STRICT_PASS for forward paper.
- [ ] Require at least 14 days frozen forward paper and evidence gates before L0.
- [ ] Require explicit operator authorization for every live stage; implementation
      agents may never execute live stages.

## Verification

Run `npm run lint`, three consecutive `npm test`, `npm run backtest`, and
`npm audit --omit=dev --registry=https://registry.npmjs.org`. Record exact results.
Verify no live process was launched and no account or credential data was read.
