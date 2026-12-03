# Phase 1 Recovery Design

**Status:** Ready for implementation planning

**Date:** 2026-12-03

**Goal:** Restore ExchangeArbitrageTools to a deliverable engineering baseline where a fresh checkout can build, test, review, and merge changes safely without carrying a mixed staged index or undeclared live-risk changes.

## 1. Context

The repository is on `main` at `f646274` (`origin/main` is identical). The worktree is not deliverable:

- 114 paths are staged in one mixed index;
- 16 paths have unstaged modifications;
- 6 pre-existing paths are untracked (the planning spec and plan add two more untracked files);
- `stash@{0}` contains an older 88-path work line based on `ad99add`;
- the staged index combines that older work line with later research repairs and unrelated formatting churn;
- there is no `.github/` directory and no CI workflow;
- `npm audit --omit=dev --registry=https://registry.npmjs.org` reports 1 critical, 5 high, and 2 moderate production vulnerabilities;
- `config/live-rotation.toml` staged changes raise `daily_max_loss_usd` from `5` to `20` and `max_rebalance_loss_usd` from `0.25` to `5` without documented dedicated capital.

The previous research checkpoint is therefore not a delivery baseline. Phase 1 must preserve all existing work before splitting it into focused branches. No live command may be run during this phase.

## 2. Goal and non-goals

### Goal

Make the default branch clean, reproducible, auditable, and safe to hand to another engineer:

1. preserve every current staged, unstaged, and untracked change in recoverable backup refs and patches;
2. reconstruct focused branches from `origin/main`;
3. make dashboard kill-switch release impossible outside the reconciliation-aware CLI;
4. make `rotation:start` and watchdog defaults select `config/live-test.toml` only;
5. add a deterministic regression test and fix for the residual-hedge batch-id collision;
6. add CI that runs install, typecheck, strict test typecheck, formatting, tests, backtest, and production audit;
7. remove all production high and critical audit findings;
8. add live-config capital and loss-bound validation;
9. leave `main` clean and verify three consecutive full test runs.

### Non-goals

- No strategy search, parameter tuning, new backtest window, or live authorization.
- No release of the kill switch.
- No edits to API keys, account data, live databases, or live positions.
- No rewriting historical research documents to look better in hindsight.
- No weakening of strict TypeScript or safety checks to make CI green.

## 3. Branch decomposition

The original four-branch proposal is insufficient. The staged index contains a fifth coherent subsystem: inventory-cycle lifecycle recovery in storage, core risk evaluation, executor supervision, and release gating. Splitting it from the scanner backtest is required because one is a read-only research feature and the other changes live execution state.

Create these branches from `origin/main` (`f646274`):

| Branch                           | Responsibility                                                                                                      | Merge order |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------- | ----------: |
| `fix/safety-defaults`            | Dashboard engage-only kill switch; non-live default launch commands; launch-default regression tests                |           1 |
| `fix/hedge-batch-id-race`        | Unique hedge batch identifier per submission attempt; deterministic same-millisecond regression test                |           2 |
| `feat/inventory-cycle-backtest`  | Read-only cycle and inventory-cycle backtest modules, CLI, ALIGN profile, tests, documentation                      |           3 |
| `feat/inventory-cycle-recovery`  | Inventory-cycle storage state machine, core recovery budget, executor supervision/coordinator/release gating, tests |           4 |
| `feat/research-engine-hardening` | Fee evidence, asset identity, replay snapshots/fingerprints, strict replay repairs, research-script updates         |           5 |
| `chore/ci-security-baseline`     | GitHub Actions, dependency upgrades, npm overrides, audit gate                                                      |           6 |
| `docs/phase1-status`             | Single current-status document and cleanup of stale status pointers                                                 |           7 |

Dependencies:

- `fix/hedge-batch-id-race` is independent of every other branch.
- `fix/safety-defaults` is independent.
- `feat/inventory-cycle-backtest` depends only on APIs already in `origin/main`.
- `feat/inventory-cycle-recovery` must carry its core, storage, and executor changes in one branch because the interfaces change together.
- `feat/research-engine-hardening` must carry its untracked replay tests and helpers together with the script changes.
- `chore/ci-security-baseline` must land after package upgrades so the audit job is green on its first run.
- `docs/phase1-status` lands last and records the verified result.

## 4. Working rules

- Base every branch on `origin/main`; do not branch from the dirty index.
- Use separate Git worktrees so the main checkout remains untouched until all branches are committed and reviewed.
- Copy files from the immutable worktree snapshot by exact path; never copy the whole index into a branch.
- For code changes, use TDD: failing regression test, verified red run, minimal implementation, verified green run.
- Keep exchange-specific parsing and I/O inside `packages/venues/` or `apps/<app>/src/`.
- Use `Decimal` for every monetary value.
- Keep unknown outcomes explicit; do not convert uncertainty into success.
- Commit with Conventional Commits and keep formatting-only churn out of behavioral commits.
- Never run `npm run rotation:start:live`, any executor live path, or any command that reads credentials.

## 5. Backup and recovery contract

Before any branch extraction, create two immutable refs and three file backups:

- `refs/backup/phase1-index-20261203`: the exact current index tree;
- `refs/backup/phase1-worktree-20261203`: a synthetic commit containing the full working tree including untracked files;
- `data/phase1-recovery-backup/index.patch`: binary-safe staged patch;
- `data/phase1-recovery-backup/worktree.patch`: binary-safe unstaged patch;
- `data/phase1-recovery-backup/untracked.tgz`: every untracked file.

`data/` is ignored by Git. Backup refs are local only and must not be pushed.

The backup is successful only when `git status --porcelain=v2` is byte-identical before and after the backup commands and both refs resolve to commits.

## 6. Live configuration policy

Add `execution.dedicated_capital_usd` as the declared, non-secret risk capital for the profile.

When `execution.live_enabled = true`:

1. `dedicated_capital_usd` must be present, finite, and greater than zero;
2. `execution.daily_max_loss_usd <= dedicated_capital_usd * 0.02`;
3. `auto_rotation.inventory.max_rebalance_loss_usd <= dedicated_capital_usd * 0.01`;
4. the existing manual-confirmation and one-open-batch constraints remain mandatory;
5. release remains exclusive to `npm run rotation:release -- --confirm RELEASE-KILL-SWITCH` after reconciliation.

Do not invent a capital value. If `config/live-rotation.toml` has no documented capital, leave it unset so the live profile fails closed with a clear configuration error until an operator supplies the real figure. Revert the staged `daily_max_loss_usd = "20"` and `max_rebalance_loss_usd = '5'` changes in the recovery branch; they are unrelated to Phase 1 and exceed the evidence available for this account.

## 7. Acceptance criteria

Phase 1 is complete only when all of the following are true:

- main checkout has an empty `git status --porcelain`;
- backup refs and backup files exist and resolve;
- all seven branches are committed and independently reviewable;
- `npm ci` succeeds from a clean checkout;
- `npm run typecheck` passes;
- `npm run test:types` passes;
- `npm run format:check` passes;
- `npm test` passes three consecutive fresh runs;
- `npm run backtest` passes;
- `npm audit --omit=dev --registry=https://registry.npmjs.org` reports zero high and zero critical vulnerabilities;
- `rotation:start` contains `config/live-test.toml` and no live-profile path;
- `rotation:start:live` is the only npm script naming `config/live-rotation.toml`;
- `POST /api/kill-switch {active:false}` returns 409 and leaves the persisted switch engaged;
- the residual-hedge same-millisecond retry test fails before the fix and passes after it;
- the live config validator rejects live profiles without dedicated capital or with excessive loss limits;
- no live command, credential read, order, or kill-switch release is performed.

## 8. Risks and mitigations

| Risk                                                                      | Mitigation                                                                                                                                                                                 |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Splitting the index loses a change                                        | Backup refs plus binary patches before any worktree operation; compare backup tree hash to index tree hash.                                                                                |
| A branch does not compile because a prerequisite stayed in another branch | Run `npm run typecheck` and focused tests inside each worktree; add the minimal prerequisite file only if it is in the same subsystem; otherwise move the whole subsystem into one branch. |
| Dependency upgrade breaks Fastify or CCXT behavior                        | Dedicated branch; run dashboard, CCXT, storage, and full suites; keep overrides explicit and pinned.                                                                                       |
| The audit gate blocks CI before upgrades land                             | Merge `chore/ci-security-baseline` only after its upgrade commit; keep audit as a required job.                                                                                            |
| The hedge race is timing-dependent                                        | Inject a fixed `now` in the regression test so every retry gets the same millisecond; assert distinct persisted batch ids.                                                                 |
| Live profile becomes unloadable before capital is documented              | That is the intended fail-closed behavior; document the required key and error message in the runbook.                                                                                     |
| Historical docs conflict with the new status                              | Add `docs/current-status.md` as the single status source; treat older docs as evidence archive.                                                                                            |

## 9. Rollback

If a branch review is rejected, delete that branch and its worktree; the original staged index remains intact until all branches have been reviewed and merged. If a merge causes a regression, revert the merge commit; backup refs remain available. Only after Phase 1 acceptance may the original dirty index be retired, and only with explicit operator confirmation.
