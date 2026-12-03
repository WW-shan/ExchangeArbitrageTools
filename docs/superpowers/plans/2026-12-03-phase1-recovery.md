# Phase 1 Recovery Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** restore ExchangeArbitrageTools to a clean, reproducible, fail-closed delivery baseline by preserving the current dirty state, splitting it into focused branches, and making CI, dependency security, and live-config validation pass.

**Architecture:** preserve the current index and working tree in immutable backup refs, then build each branch in its own Git worktree from `origin/main`. Safety and hedge fixes are implemented directly with TDD. The two inventory-cycle subsystems are separated because one is read-only research and the other changes executor state. Dependency upgrades and CI form one dedicated delivery branch. Live-config capital limits are added to the existing executor config boundary, not to strategy code.

**Tech Stack:** TypeScript, Node.js 22.5+, npm workspaces, Vitest, Fastify, SQLite, CCXT, PowerShell, GitHub Actions.

**Spec:** `docs/superpowers/specs/2026-12-03-phase1-recovery-design.md`

## Global Constraints

- Base every branch on `origin/main` at `f646274`; do not branch from the dirty index.
- Never run `npm run rotation:start:live`, any executor live path, or any command that reads account credentials.
- Never release the kill switch during Phase 1.
- All money values use `Decimal`/`decimal.js`; never binary floating point.
- Do not add `@ts-nocheck` or weaken shared TypeScript settings.
- Keep exchange-specific parsing and I/O inside `packages/venues/` or `apps/<app>/src/`.
- Use Conventional Commits and keep formatting-only changes out of behavioral commits.
- A code fix requires a failing regression test, a verified red run, a minimal implementation, and a verified green run.
- `data/` is ignored; backup files may live there. Backup refs are local only and must never be pushed.
- No account identifiers, API keys, balances, databases, or secrets may appear in code, tests, logs, fixtures, or diffs.
- The repository is on `main` at `f646274`; `origin/main` points to the same commit when this plan starts.

---

### Task 1: Preserve the current index, worktree, and untracked files

**Files:**

- Create (ignored): `data/phase1-recovery-backup/status-before.txt`
- Create (ignored): `data/phase1-recovery-backup/index.patch`
- Create (ignored): `data/phase1-recovery-backup/worktree.patch`
- Create (ignored): `data/phase1-recovery-backup/untracked.tgz`
- Create (ignored): `data/phase1-recovery-backup/refs.txt`
- Git ref: `refs/backup/phase1-index-20261203`
- Git ref: `refs/backup/phase1-worktree-20261203`

**Interfaces:**

- Consumes: current `main`, current index, current working tree.
- Produces: immutable local commits that later tasks can read with `git checkout <ref> -- <path>`.

- [ ] **Step 1: Record the exact starting status and patches**

```bash
cd /Users/ww/Project/ExchangeArbitrageTools
mkdir -p data/phase1-recovery-backup
git status --porcelain=v2 > data/phase1-recovery-backup/status-before.txt
git diff --cached --binary > data/phase1-recovery-backup/index.patch
git diff --binary > data/phase1-recovery-backup/worktree.patch
git ls-files --others --exclude-standard -z \
  | tar --null -T - -czf data/phase1-recovery-backup/untracked.tgz
```

Expected: `status-before.txt` records 114 staged paths, 16 unstaged paths, and the 6 pre-existing untracked paths plus this plan/spec pair. `data/` remains untracked and ignored.

- [ ] **Step 2: Create an immutable commit for the exact index tree**

```bash
index_tree=$(git write-tree)
index_snapshot=$(git commit-tree "$index_tree" -p HEAD -m "chore: backup phase1 staged index")
git update-ref refs/backup/phase1-index-20261203 "$index_snapshot"
```

Expected: `git show --stat refs/backup/phase1-index-20261203` shows the staged snapshot and `git diff --cached --stat refs/backup/phase1-index-20261203` is empty.

- [ ] **Step 3: Create an immutable commit for the full working tree including untracked files**

```bash
snapshot_index=$(mktemp)
GIT_INDEX_FILE="$snapshot_index" git read-tree HEAD
GIT_INDEX_FILE="$snapshot_index" git add -A
snapshot_tree=$(GIT_INDEX_FILE="$snapshot_index" git write-tree)
worktree_snapshot=$(git commit-tree "$snapshot_tree" -p HEAD -m "chore: backup phase1 worktree")
git update-ref refs/backup/phase1-worktree-20261203 "$worktree_snapshot"
git rev-parse refs/backup/phase1-index-20261203 refs/backup/phase1-worktree-20261203 \
  > data/phase1-recovery-backup/refs.txt
```

Expected: `refs.txt` contains two 40-character commit ids. The real index and working tree are unchanged.

- [ ] **Step 4: Prove the real checkout was not disturbed**

```bash
git status --porcelain=v2 > /tmp/phase1-status-after.txt
diff -u data/phase1-recovery-backup/status-before.txt /tmp/phase1-status-after.txt
```

Expected: `diff` exits 0. If it does not, stop and inspect before creating any worktree.

- [ ] **Step 5: Do not commit anything on the dirty main checkout**

Do not run `git commit` on `main` while the 114-path index is staged; any commit would include the entire mixed index. Leave the plan and spec as untracked files in the main checkout until Task 8 creates the clean docs worktree and copies them from the backup snapshot.

Expected: `git log -1 --oneline` is still `f646274`.

---

### Task 2: Fix the residual-hedge batch-id race with TDD

**Branch:** `fix/hedge-batch-id-race`
**Worktree:** `/Users/ww/Project/ExchangeArbitrageTools-phase1-hedge`

**Files:**

- Modify: `apps/executor/src/residual-hedge.ts`
- Modify: `apps/executor/tests/auto-residual-hedge.test.ts`

**Interfaces:**

- Consumes: `executeResidualHedge(input)` with optional `now: number`.
- Produces: `createHedgeBatchId(batchId: string, now: number): string`, used by every hedge submission attempt.

- [ ] **Step 1: Create the branch worktree**

```bash
cd /Users/ww/Project/ExchangeArbitrageTools
git worktree add ../ExchangeArbitrageTools-phase1-hedge \
  -b fix/hedge-batch-id-race origin/main
cd ../ExchangeArbitrageTools-phase1-hedge
```

- [ ] **Step 2: Write the failing regression test**

Replace the existing `stops retrying after the configured attempt budget` test with:

```ts
it('stops retrying after the configured attempt budget without reusing a hedge batch id', async () => {
  const { repository, adapters, config, bitget } = setup({ rejectFirst: 99 });
  const result = await attemptAutomaticResidualHedge({
    repository,
    config,
    adapters,
    batchId,
    now: 1_700_000_000_000,
  });
  expect(result.status).toBe('BLOCKED');
  expect(result.reasons).toContain('hedge_fok_not_filled');
  expect(bitget.requests).toHaveLength(3);
  expect(repository.openUnhedgedInventory()).toHaveLength(1);
  const hedges = repository.db
    .prepare("SELECT batch_id FROM executions WHERE strategy = 'HEDGE' ORDER BY id ASC")
    .all() as Array<{ batch_id: string }>;
  expect(hedges).toHaveLength(3);
  expect(new Set(hedges.map((row) => row.batch_id)).size).toBe(3);
});
```

- [ ] **Step 3: Run the regression test and verify RED**

```bash
npx vitest run apps/executor/tests/auto-residual-hedge.test.ts \
  -t 'stops retrying after the configured attempt budget'
```

Expected: FAIL with `UNIQUE constraint failed: executions.batch_id`. If the test passes, the fixed `now` injection is not reaching `executeResidualHedge`; fix the test before proceeding.

- [ ] **Step 4: Add a direct helper test**

Add `createHedgeBatchId` to the import from `../src/residual-hedge.js`, then add:

```ts
describe('hedge batch identifiers', () => {
  it('produces a distinct batch id for the same batch and millisecond', () => {
    const first = createHedgeBatchId('S1-SAFE-1', 1_700_000_000_000);
    const second = createHedgeBatchId('S1-SAFE-1', 1_700_000_000_000);
    expect(first).not.toBe(second);
  });
});
```

- [ ] **Step 5: Implement the minimal fix**

Add this exported helper next to `hedgeClientOrderId` in `apps/executor/src/residual-hedge.ts`:

```ts
export function createHedgeBatchId(batchId: string, now: number): string {
  return `HEDGE-${batchId}-${now}-${randomUUID().replace(/-/g, '').slice(0, 8)}`;
}
```

Replace:

```ts
const hedgeBatchId = `HEDGE-${batchId}-${now}`;
```

with:

```ts
const hedgeBatchId = createHedgeBatchId(batchId, now);
```

- [ ] **Step 6: Run the focused test files and verify GREEN**

```bash
npx vitest run apps/executor/tests/auto-residual-hedge.test.ts \
  apps/executor/tests/residual-hedge.test.ts
```

Expected: all tests pass, including three distinct persisted hedge batch ids in the retry-budget test.

- [ ] **Step 7: Run strict typecheck for the executor workspace**

```bash
npm run typecheck
npm run test:types
```

Expected: both pass.

- [ ] **Step 8: Commit**

```bash
git add apps/executor/src/residual-hedge.ts \
  apps/executor/tests/auto-residual-hedge.test.ts
git commit -m "fix: make residual hedge batch ids unique per attempt"
```

---

### Task 3: Restore fail-closed safety defaults and live capital bounds

**Branch:** `fix/safety-defaults`
**Worktree:** `/Users/ww/Project/ExchangeArbitrageTools-phase1-safety`

**Files:**

- Modify: `apps/dashboard/src/server.ts`
- Modify: `apps/dashboard/tests/server.test.ts`
- Modify: `apps/dashboard/public/app.js`
- Modify: `apps/dashboard/public/index.html`
- Modify: `package.json`
- Modify: `scripts/start-rotation.ps1`
- Modify: `scripts/watch-rotation.ps1`
- Modify: `scripts/install-rotation-task.ps1`
- Modify: `scripts/install-rotation-autostart.ps1`
- Create: `apps/executor/tests/operational-defaults.test.ts`
- Modify: `apps/executor/src/config.ts`
- Modify: `apps/executor/tests/config.test.ts`
- Modify: `config/live-rotation.toml`

**Interfaces:**

- Consumes: existing `ArbitrageRepository`, `ExecutorConfig`, `loadExecutorConfig`.
- Produces: `validateLiveCapitalBounds(input: { liveEnabled: boolean; dedicatedCapitalUsd: Decimal | null; dailyMaxLossUsd: Decimal; maxRebalanceLossUsd: Decimal }): void`.
- Produces: `ExecutorConfig.dedicatedCapitalUsd: Decimal | null`.

- [ ] **Step 1: Create the branch worktree and copy only safety files from the backup**

```bash
cd /Users/ww/Project/ExchangeArbitrageTools
SNAP=$(git rev-parse refs/backup/phase1-worktree-20261203)
git worktree add ../ExchangeArbitrageTools-phase1-safety \
  -b fix/safety-defaults origin/main
cd ../ExchangeArbitrageTools-phase1-safety
git checkout "$SNAP" -- \
  apps/dashboard/public/app.js \
  apps/dashboard/public/index.html \
  apps/dashboard/src/server.ts \
  apps/dashboard/tests/server.test.ts \
  apps/executor/tests/operational-defaults.test.ts \
  scripts/start-rotation.ps1 \
  scripts/watch-rotation.ps1 \
  scripts/install-rotation-task.ps1 \
  scripts/install-rotation-autostart.ps1
```

- [ ] **Step 2: Apply only the rotation-script portion of `package.json`**

Run:

```bash
git checkout origin/main -- package.json
node - <<'NODE'
const fs = require('node:fs');
const path = 'package.json';
const pkg = JSON.parse(fs.readFileSync(path, 'utf8'));
pkg.scripts['rotation:start'] =
  'powershell -NoProfile -ExecutionPolicy Bypass -File scripts/start-rotation.ps1 -Config config/live-test.toml';
pkg.scripts['rotation:start:live'] =
  'powershell -NoProfile -ExecutionPolicy Bypass -File scripts/start-rotation.ps1 -Config config/live-rotation.toml';
fs.writeFileSync(path, `${JSON.stringify(pkg, null, 2)}\n`);
NODE
```

Expected: `git diff -- package.json` shows only the two rotation script changes.

- [ ] **Step 3: Add the frontend engage-only regression test**

Append to `apps/executor/tests/operational-defaults.test.ts` inside the existing describe block:

```ts
it('keeps the dashboard kill switch engage-only', () => {
  const source = text('apps/dashboard/public/app.js');
  expect(source).toContain('body: JSON.stringify({ active: true, reason })');
  expect(source).not.toContain('active: !current');
});
```

- [ ] **Step 4: Verify the dashboard API test already asserts 409 release**

Run:

```bash
npx vitest run apps/dashboard/tests/server.test.ts \
  apps/executor/tests/operational-defaults.test.ts
```

Expected before the `config.ts` changes: PASS. The copied `server.ts` returns 409 for `active:false`, and the copied `app.js` submits only `active:true`.

- [ ] **Step 5: Add failing live-capital tests**

At the top of `apps/executor/tests/config.test.ts`, import `validateLiveCapitalBounds`:

```ts
import { loadExecutorConfig, validateLiveCapitalBounds } from '../src/config.js';
```

Add this describe block at the end of the file:

```ts
describe('live capital bounds', () => {
  it('requires dedicated capital for live execution', () => {
    expect(() =>
      validateLiveCapitalBounds({
        liveEnabled: true,
        dedicatedCapitalUsd: null,
        dailyMaxLossUsd: new Decimal('5'),
        maxRebalanceLossUsd: new Decimal('0.25'),
      }),
    ).toThrow('dedicated_capital_usd');
  });

  it('rejects daily loss above two percent of dedicated capital', () => {
    expect(() =>
      validateLiveCapitalBounds({
        liveEnabled: true,
        dedicatedCapitalUsd: new Decimal('100'),
        dailyMaxLossUsd: new Decimal('3'),
        maxRebalanceLossUsd: new Decimal('0.25'),
      }),
    ).toThrow('2%');
  });

  it('rejects rebalance loss above one percent of dedicated capital', () => {
    expect(() =>
      validateLiveCapitalBounds({
        liveEnabled: true,
        dedicatedCapitalUsd: new Decimal('100'),
        dailyMaxLossUsd: new Decimal('2'),
        maxRebalanceLossUsd: new Decimal('1.01'),
      }),
    ).toThrow('1%');
  });

  it('does not impose capital bounds on a non-live profile', () => {
    expect(() =>
      validateLiveCapitalBounds({
        liveEnabled: false,
        dedicatedCapitalUsd: null,
        dailyMaxLossUsd: new Decimal('20'),
        maxRebalanceLossUsd: new Decimal('5'),
      }),
    ).not.toThrow();
  });
});
```

- [ ] **Step 6: Run the new tests and verify RED**

```bash
npx vitest run apps/executor/tests/config.test.ts -t 'live capital bounds'
```

Expected: FAIL because `validateLiveCapitalBounds` is not exported.

- [ ] **Step 7: Implement the validator and config field**

In `apps/executor/src/config.ts`, add to `ExecutorConfig`:

```ts
dedicatedCapitalUsd: Decimal | null;
```

Add this exported function before `validateSafetyBounds`:

```ts
export function validateLiveCapitalBounds(input: {
  liveEnabled: boolean;
  dedicatedCapitalUsd: Decimal | null;
  dailyMaxLossUsd: Decimal;
  maxRebalanceLossUsd: Decimal;
}): void {
  if (!input.liveEnabled) return;
  const capital = input.dedicatedCapitalUsd;
  if (capital === null || !capital.isFinite() || capital.lte(0)) {
    throw new Error('execution.dedicated_capital_usd is required when live_enabled=true');
  }
  if (input.dailyMaxLossUsd.gt(capital.mul('0.02'))) {
    throw new Error('execution.daily_max_loss_usd must be <= 2% of dedicated_capital_usd');
  }
  if (input.maxRebalanceLossUsd.gt(capital.mul('0.01'))) {
    throw new Error(
      'auto_rotation.inventory.max_rebalance_loss_usd must be <= 1% of dedicated_capital_usd',
    );
  }
}
```

In `loadExecutorConfig`, parse:

```ts
const dedicatedCapitalUsd =
  execution.dedicated_capital_usd === undefined
    ? null
    : decimalValue(execution, 'dedicated_capital_usd', '0');
```

Add it to the returned `config` object after `manualConfirmation`.

Inside `validateSafetyBounds`, after the existing daily-loss hard cap check, call:

```ts
validateLiveCapitalBounds({
  liveEnabled: config.liveEnabled,
  dedicatedCapitalUsd: config.dedicatedCapitalUsd,
  dailyMaxLossUsd: config.riskLimits.dailyMaxLoss,
  maxRebalanceLossUsd: config.autoRotation.inventory.maxRebalanceLossUsd,
});
```

- [ ] **Step 8: Update the existing live-flag test**

Change the test to include a declared capital:

```ts
it('allows an explicitly configured live flag but still requires manual confirmation and one batch', () => {
  const path = configWith([
    ['live_enabled = false', 'live_enabled = true'],
    ['daily_max_loss_usd = "20"', 'daily_max_loss_usd = "20"\ndedicated_capital_usd = "1000"'],
  ]);
  const config = loadExecutorConfig(path, { ARB_SECRET_STORE_PATH: 'custom/secrets.json' });
  expect(config.liveEnabled).toBe(true);
  expect(config.dedicatedCapitalUsd?.toFixed()).toBe('1000');
  expect(config.secretStorePath).toBe('custom/secrets.json');
  expect(config.manualConfirmation).toBe(true);
  expect(config.maxOpenBatches).toBe(1);
});
```

If `configWith` does not accept an array of replacements, change it to accept `Replacements`:

```ts
type Replacements = ReadonlyArray<readonly [string, string]>;

function configWith(replacements: Replacements): string {
  const directory = mkdtempSync(join(tmpdir(), 'arb-executor-config-'));
  directories.push(directory);
  let source = readFileSync(resolve('config/default.toml'), 'utf8');
  for (const [from, to] of replacements) source = source.replace(from, to);
  const path = join(directory, 'config.toml');
  writeFileSync(path, source);
  return path;
}
```

Update every existing `configWith([from, to])` call to `configWith([[from, to]])`.

- [ ] **Step 9: Revert the staged live-risk increases**

In `config/live-rotation.toml` set:

```toml
daily_max_loss_usd = "5"
```

and:

```toml
max_rebalance_loss_usd = '0.25'
```

Do not add a fabricated `dedicated_capital_usd`. The live profile will fail closed until the operator records the real dedicated capital.

- [ ] **Step 10: Run the safety and config tests and verify GREEN**

```bash
npx vitest run \
  apps/dashboard/tests/server.test.ts \
  apps/executor/tests/operational-defaults.test.ts \
  apps/executor/tests/config.test.ts
npm run typecheck
npm run test:types
```

Expected: all pass.

- [ ] **Step 11: Commit**

```bash
git add apps/dashboard apps/executor/src/config.ts apps/executor/tests/config.test.ts \
  apps/executor/tests/operational-defaults.test.ts package.json scripts config/live-rotation.toml
git commit -m "fix: fail closed dashboard and live config defaults"
```

---

### Task 4: Extract the read-only inventory-cycle backtest feature

**Branch:** `feat/inventory-cycle-backtest`
**Worktree:** `/Users/ww/Project/ExchangeArbitrageTools-phase1-cycle-backtest`

**Files:**

- Create: `apps/scanner/src/cycle-backtest.ts`
- Create: `apps/scanner/src/inventory-cycle-backtest.ts`
- Create: `apps/scanner/tests/cycle-backtest.test.ts`
- Create: `apps/scanner/tests/inventory-cycle-backtest.test.ts`
- Modify: `apps/scanner/tests/config.test.ts`
- Create: `config/align-spread.toml`
- Create: `scripts/backtest-cycle.ts`
- Create: `docs/cycle-backtest-2026-11-20.md`
- Modify: `package.json` to add `"backtest:cycles": "tsx scripts/backtest-cycle.ts"`

**Interfaces:**

- Consumes: `Decimal`, `OhlcvCandle`, `MarketMetadata`, `matchAssetAcrossVenues`, `applyFeeOverride`, `mergeAccountFeeFile`, `loadConfig`, `loadExecutorConfig`.
- Produces: `analyzeCyclePair`, `rankCyclePairs`, `rankCyclePairsByProfit`, `analyzeInventoryCycle`, `isInventoryCycleRecommendable`.

- [ ] **Step 1: Create the branch worktree and copy the feature files**

```bash
cd /Users/ww/Project/ExchangeArbitrageTools
SNAP=$(git rev-parse refs/backup/phase1-worktree-20261203)
git worktree add ../ExchangeArbitrageTools-phase1-cycle-backtest \
  -b feat/inventory-cycle-backtest origin/main
cd ../ExchangeArbitrageTools-phase1-cycle-backtest
git checkout "$SNAP" -- \
  apps/scanner/src/cycle-backtest.ts \
  apps/scanner/src/inventory-cycle-backtest.ts \
  apps/scanner/tests/cycle-backtest.test.ts \
  apps/scanner/tests/inventory-cycle-backtest.test.ts \
  apps/scanner/tests/config.test.ts \
  config/align-spread.toml \
  scripts/backtest-cycle.ts \
  docs/cycle-backtest-2026-11-20.md
```

- [ ] **Step 2: Add the npm script without copying unrelated package changes**

```bash
node - <<'NODE'
const fs = require('node:fs');
const path = 'package.json';
const pkg = JSON.parse(fs.readFileSync(path, 'utf8'));
pkg.scripts['backtest:cycles'] = 'tsx scripts/backtest-cycle.ts';
fs.writeFileSync(path, `${JSON.stringify(pkg, null, 2)}\n`);
NODE
```

- [ ] **Step 3: Run the focused tests**

```bash
npx vitest run \
  apps/scanner/tests/cycle-backtest.test.ts \
  apps/scanner/tests/inventory-cycle-backtest.test.ts \
  apps/scanner/tests/config.test.ts
```

Expected: all pass.

- [ ] **Step 4: Run typecheck and test typecheck**

```bash
npm run typecheck
npm run test:types
```

Expected: both pass. If a missing core helper is reported, move that helper into this branch only when it is read-only and does not change executor state; otherwise move the whole dependent feature to `feat/inventory-cycle-recovery`.

- [ ] **Step 5: Commit**

```bash
git add apps/scanner config/align-spread.toml scripts/backtest-cycle.ts \
  docs/cycle-backtest-2026-11-20.md package.json
git commit -m "feat: add read-only inventory cycle backtest"
```

---

### Task 5: Extract the inventory-cycle state machine and executor recovery

**Branch:** `feat/inventory-cycle-recovery`
**Worktree:** `/Users/ww/Project/ExchangeArbitrageTools-phase1-cycle-recovery`

**Files:**

- Modify: `packages/core/src/risk.ts`
- Modify: `packages/core/src/s1.ts`
- Modify: `packages/core/src/types.ts`
- Modify: `packages/core/tests/risk.test.ts`
- Modify: `packages/core/tests/s1.test.ts`
- Modify: `packages/storage/src/schema.ts`
- Modify: `packages/storage/src/repository.ts`
- Modify: `packages/storage/tests/repository.test.ts`
- Modify: `apps/executor/src/auto-inventory.ts`
- Modify: `apps/executor/src/auto-supervisor.ts`
- Modify: `apps/executor/src/config.ts`
- Modify: `apps/executor/src/coordinator.ts`
- Modify: `apps/executor/src/release-cli.ts`
- Modify: `apps/executor/tests/auto-inventory.test.ts`
- Modify: `apps/executor/tests/auto-supervisor.test.ts`
- Modify: `apps/executor/tests/config.test.ts`
- Modify: `apps/executor/tests/coordinator.test.ts`
- Modify: `apps/executor/tests/release-cli.test.ts`

**Interfaces:**

- Consumes: `RiskLimits`, `BatchPreflight`, `evaluateS1InventoryRecovery`, `ArbitrageRepository`.
- Produces: `InventoryCycleRecord`, `InventoryCycleStatus`, `createInventoryCycle`, `activateInventoryCycle`, `claimInventoryCycle`, `releaseInventoryCycle`, `failInventoryCycle`, `expireInventoryCycles`, `completeInventoryCycle`, `inventoryCyclesByStatus`.
- Produces: `validateLiveCapitalBounds` is already provided by Task 3; this branch does not duplicate it.

- [ ] **Step 1: Create the branch worktree and copy the recovery subsystem**

```bash
cd /Users/ww/Project/ExchangeArbitrageTools
SNAP=$(git rev-parse refs/backup/phase1-worktree-20261203)
git worktree add ../ExchangeArbitrageTools-phase1-cycle-recovery \
  -b feat/inventory-cycle-recovery origin/main
cd ../ExchangeArbitrageTools-phase1-cycle-recovery
git checkout "$SNAP" -- \
  packages/core/src/risk.ts \
  packages/core/src/s1.ts \
  packages/core/src/types.ts \
  packages/core/tests/risk.test.ts \
  packages/core/tests/s1.test.ts \
  packages/storage/src/schema.ts \
  packages/storage/src/repository.ts \
  packages/storage/tests/repository.test.ts \
  apps/executor/src/auto-inventory.ts \
  apps/executor/src/auto-supervisor.ts \
  apps/executor/src/config.ts \
  apps/executor/src/coordinator.ts \
  apps/executor/src/release-cli.ts \
  apps/executor/tests/auto-inventory.test.ts \
  apps/executor/tests/auto-supervisor.test.ts \
  apps/executor/tests/config.test.ts \
  apps/executor/tests/coordinator.test.ts \
  apps/executor/tests/release-cli.test.ts
```

- [ ] **Step 2: Resolve the expected config overlap with Task 3**

The copied `apps/executor/src/config.ts` from the backup includes the cycle-recovery fields. It does not include `dedicatedCapitalUsd` or `validateLiveCapitalBounds`. Keep the cycle-recovery fields and add the Task 3 capital validator after rebasing this branch onto `fix/safety-defaults`:

```bash
git rebase fix/safety-defaults
```

If the rebase conflicts only in `apps/executor/src/config.ts`, keep both the cycle-recovery section and the capital validator. Run `npm run typecheck` before continuing.

- [ ] **Step 3: Run the focused core and storage tests**

```bash
npx vitest run \
  packages/core/tests/risk.test.ts \
  packages/core/tests/s1.test.ts \
  packages/storage/tests/repository.test.ts
```

Expected: all pass.

- [ ] **Step 4: Run the focused executor recovery tests**

```bash
npx vitest run \
  apps/executor/tests/auto-inventory.test.ts \
  apps/executor/tests/auto-supervisor.test.ts \
  apps/executor/tests/config.test.ts \
  apps/executor/tests/coordinator.test.ts \
  apps/executor/tests/release-cli.test.ts
```

Expected: all pass. The release CLI tests must refuse release for `PENDING`, `OPEN`, `RECOVERING`, `UNKNOWN`, and `EXPIRED` cycles.

- [ ] **Step 5: Run a full typecheck**

```bash
npm run typecheck
npm run test:types
```

Expected: both pass.

- [ ] **Step 6: Commit**

```bash
git add packages/core packages/storage apps/executor
git commit -m "feat: add inventory cycle recovery state machine"
```

---

### Task 6: Extract research-engine hardening and replay evidence

**Branch:** `feat/research-engine-hardening`
**Worktree:** `/Users/ww/Project/ExchangeArbitrageTools-phase1-research`

**Files:**

- Modify: `packages/core/src/asset-identity.ts`
- Modify: `packages/core/src/dislocation.ts`
- Modify: `packages/core/src/index.ts`
- Modify: `packages/core/src/transferability.ts`
- Modify: `packages/core/tests/asset-identity.test.ts`
- Modify: `packages/core/tests/dislocation-opportunity.test.ts`
- Modify: `packages/core/tests/dislocation.test.ts`
- Modify: `packages/core/tests/market-activity.test.ts`
- Modify: `packages/core/tests/transferability.test.ts`
- Modify: `packages/venues/cex/src/adapter-factory.ts`
- Modify: `packages/venues/cex/src/ccxt-adapter.ts`
- Modify: `packages/venues/cex/tests/ccxt-adapter.test.ts`
- Create: `apps/scanner/src/discovery-assets.ts`
- Create: `apps/scanner/tests/discovery-assets.test.ts`
- Modify: `scripts/analyze-dislocation-history.ts`
- Modify: `scripts/analyze-slippage-attribution.ts`
- Modify: `scripts/analyze-spread-half-life.ts`
- Modify: `scripts/backtest-strict-join.ts`
- Modify: `scripts/backtest-ward-persistence.ts`
- Modify: `scripts/discover-candidates.ts`
- Modify: `scripts/ds-group-g-enumerate.ts`
- Modify: `scripts/ds-group-g-lib.ts`
- Modify: `scripts/ds-group-h-enumerate.ts`
- Modify: `scripts/ds-group-j-audit.mjs`
- Modify: `scripts/ds-group-o-lib.ts`
- Modify: `scripts/ds-group-o-replay.ts`
- Modify: `scripts/ds-k-historical-scan.ts`
- Modify: `scripts/ds-l-signal-funnel.ts`
- Modify: `scripts/lib/active-candidate-selection.ts`
- Modify: `scripts/lib/bard-training.ts`
- Modify: `scripts/lib/cross-market-portfolio.ts`
- Modify: `scripts/lib/market-metadata-capture.ts`
- Modify: `scripts/lib/realtime-candidate-discovery.ts`
- Modify: `scripts/lib/spot-fee-model.ts`
- Modify: `scripts/measure-liveness-rules.ts`
- Modify: `scripts/measure-transfer-mode.ts`
- Modify: `scripts/measure-ward-spikes.ts`
- Modify: `scripts/probe-fok-fill.ts`
- Modify: `scripts/probe-fok-loop.ts`
- Modify: `scripts/probe-symbol-books.ts`
- Modify: `scripts/probe-venues.ts`
- Modify: `scripts/rank-persistent-spreads.ts`
- Modify: `scripts/rank-tradeable-spreads.ts`
- Modify: `scripts/replay-new-candidate-pool.ts`
- Modify: `scripts/replay-taker-inventory.ts`
- Modify: `scripts/scan-dislocation.ts`
- Modify: `scripts/scan-longtail.ts`
- Modify: `scripts/simulate-fixes.ts`
- Modify: `scripts/strict-a-lib.ts`
- Modify: `scripts/strict-b-inventory.ts`
- Modify: `scripts/strict-c-strategy.ts`
- Modify: `scripts/verify-book-persistence.ts`
- Modify: `scripts/tests/active-candidate-selection.test.ts`
- Modify: `scripts/tests/cross-market-portfolio.test.ts`
- Modify: `scripts/tests/ds-k-historical-scan.test.ts`
- Modify: `scripts/tests/ds-l-signal-funnel.test.ts`
- Modify: `scripts/tests/new-candidate-pool.test.ts`
- Modify: `scripts/tests/realtime-trade-stream.test.ts`
- Modify: `scripts/tests/replay-taker-inventory.test.ts`
- Modify: `scripts/tests/spot-fee-model.test.ts`
- Modify: `scripts/tests/taker-replay-audit.test.ts`
- Create: `scripts/lib/replay-asset-identity.ts`
- Create: `scripts/tests/ds-group-h-legacy.test.ts`
- Create: `scripts/tests/replay-asset-identity.test.ts`
- Create: `scripts/tests/replay-new-candidate-pool-smoke.test.ts`
- Create: `scripts/tests/replay-terminal-depth.test.ts`
- Modify: `rust/README.md`
- Modify: `rust/bench-depth.mjs`
- Modify: `rust/diff-depth.mjs`
- Modify: `apps/scanner/src/dislocation-config.ts`

**Interfaces:**

- Consumes: `applyFeeOverride`, `mergeAccountFeeFile`, `matchAssetAcrossVenues`, `ArbitrageRepository`.
- Produces: portable fee-evidence validation, snapshot identity checks, replay engine fingerprint bindings, and strict `UNKNOWN` handling.
- Produces: `assessDiscoveryAsset` and replay helper modules used by scripts and tests.

- [ ] **Step 1: Create the branch worktree**

```bash
cd /Users/ww/Project/ExchangeArbitrageTools
SNAP=$(git rev-parse refs/backup/phase1-worktree-20261203)
git worktree add ../ExchangeArbitrageTools-phase1-research \
  -b feat/research-engine-hardening origin/main
cd ../ExchangeArbitrageTools-phase1-research
```

- [ ] **Step 2: Copy the tracked research files from the snapshot in one command**

```bash
git checkout "$SNAP" -- \
  packages/core/src/asset-identity.ts \
  packages/core/src/dislocation.ts \
  packages/core/src/index.ts \
  packages/core/src/transferability.ts \
  packages/core/tests/asset-identity.test.ts \
  packages/core/tests/dislocation-opportunity.test.ts \
  packages/core/tests/dislocation.test.ts \
  packages/core/tests/market-activity.test.ts \
  packages/core/tests/transferability.test.ts \
  packages/venues/cex/src/adapter-factory.ts \
  packages/venues/cex/src/ccxt-adapter.ts \
  packages/venues/cex/tests/ccxt-adapter.test.ts \
  apps/scanner/src/discovery-assets.ts \
  apps/scanner/tests/discovery-assets.test.ts \
  apps/scanner/src/dislocation-config.ts \
  scripts/analyze-dislocation-history.ts \
  scripts/analyze-slippage-attribution.ts \
  scripts/analyze-spread-half-life.ts \
  scripts/backtest-strict-join.ts \
  scripts/backtest-ward-persistence.ts \
  scripts/discover-candidates.ts \
  scripts/ds-group-g-enumerate.ts \
  scripts/ds-group-g-lib.ts \
  scripts/ds-group-h-enumerate.ts \
  scripts/ds-group-j-audit.mjs \
  scripts/ds-group-o-lib.ts \
  scripts/ds-group-o-replay.ts \
  scripts/ds-k-historical-scan.ts \
  scripts/ds-l-signal-funnel.ts \
  scripts/lib/active-candidate-selection.ts \
  scripts/lib/bard-training.ts \
  scripts/lib/cross-market-portfolio.ts \
  scripts/lib/market-metadata-capture.ts \
  scripts/lib/realtime-candidate-discovery.ts \
  scripts/lib/spot-fee-model.ts \
  scripts/measure-liveness-rules.ts \
  scripts/measure-transfer-mode.ts \
  scripts/measure-ward-spikes.ts \
  scripts/probe-fok-fill.ts \
  scripts/probe-fok-loop.ts \
  scripts/probe-symbol-books.ts \
  scripts/probe-venues.ts \
  scripts/rank-persistent-spreads.ts \
  scripts/rank-tradeable-spreads.ts \
  scripts/replay-new-candidate-pool.ts \
  scripts/replay-taker-inventory.ts \
  scripts/scan-dislocation.ts \
  scripts/scan-longtail.ts \
  scripts/simulate-fixes.ts \
  scripts/strict-a-lib.ts \
  scripts/strict-b-inventory.ts \
  scripts/strict-c-strategy.ts \
  scripts/verify-book-persistence.ts \
  scripts/tests/active-candidate-selection.test.ts \
  scripts/tests/cross-market-portfolio.test.ts \
  scripts/tests/ds-k-historical-scan.test.ts \
  scripts/tests/ds-l-signal-funnel.test.ts \
  scripts/tests/new-candidate-pool.test.ts \
  scripts/tests/realtime-trade-stream.test.ts \
  scripts/tests/replay-taker-inventory.test.ts \
  scripts/tests/spot-fee-model.test.ts \
  scripts/tests/taker-replay-audit.test.ts \
  rust/README.md \
  rust/bench-depth.mjs \
  rust/diff-depth.mjs
```

- [ ] **Step 3: Copy the untracked research files from the backup**

```bash
git checkout "$SNAP" -- \
  scripts/lib/replay-asset-identity.ts \
  scripts/tests/ds-group-h-legacy.test.ts \
  scripts/tests/replay-asset-identity.test.ts \
  scripts/tests/replay-new-candidate-pool-smoke.test.ts \
  scripts/tests/replay-terminal-depth.test.ts
```

- [ ] **Step 4: Run the focused research test set**

```bash
npx vitest run \
  scripts/tests/spot-fee-model.test.ts \
  scripts/tests/cross-market-portfolio.test.ts \
  scripts/tests/replay-taker-inventory.test.ts \
  scripts/tests/new-candidate-pool.test.ts \
  scripts/tests/replay-asset-identity.test.ts \
  scripts/tests/replay-terminal-depth.test.ts \
  scripts/tests/ds-group-h-legacy.test.ts \
  scripts/tests/replay-new-candidate-pool-smoke.test.ts
```

Expected: all pass.

- [ ] **Step 5: Run strict typecheck**

```bash
npm run typecheck
npm run test:types
```

Expected: both pass. Fix any strict-mode errors without adding `@ts-nocheck` or weakening `tsconfig`.

- [ ] **Step 6: Commit in two focused commits**

```bash
git add packages/core packages/venues apps/scanner/src/discovery-assets.ts \
  apps/scanner/tests/discovery-assets.test.ts
git commit -m "feat: bind cross-venue identity and request timeouts"

git add scripts rust
git commit -m "feat: harden replay evidence and fee accounting"
```

Expected: two commits, both independently reviewable, neither containing `config/live-rotation.toml`.

---

### Task 7: Add CI and remove production high/critical audit findings

**Branch:** `chore/ci-security-baseline`
**Worktree:** `/Users/ww/Project/ExchangeArbitrageTools-phase1-ci`

**Files:**

- Create: `.github/workflows/ci.yml`
- Modify: `apps/dashboard/package.json`
- Modify: `packages/venues/cex/package.json`
- Modify: `package.json`
- Modify: `package-lock.json`

**Interfaces:**

- Consumes: npm workspaces, GitHub Actions, `npm audit`.
- Produces: required `verify` and `audit` CI jobs; pinned `ws` override; zero production high/critical vulnerabilities.

- [ ] **Step 1: Create the branch worktree**

```bash
cd /Users/ww/Project/ExchangeArbitrageTools
git worktree add ../ExchangeArbitrageTools-phase1-ci \
  -b chore/ci-security-baseline origin/main
cd ../ExchangeArbitrageTools-phase1-ci
```

- [ ] **Step 2: Upgrade vulnerable production dependencies**

```bash
npm install --workspace apps/dashboard @fastify/static@^11.0.0
npm install --workspace packages/venues/cex ccxt@^4.5.95 ws@^8.23.1
npm pkg set overrides.ws=8.23.1
npm install
```

Expected: `package-lock.json` resolves `@fastify/static` 11.x, `ccxt` 4.5.95 or newer, `undici` 7.30.1 or newer, and every `ws` instance to 8.23.1 or newer.

- [ ] **Step 3: Add the CI workflow**

Create `.github/workflows/ci.yml`:

```yaml
name: CI

on:
  push:
    branches: [main]
  pull_request:

permissions:
  contents: read

concurrency:
  group: ci-${{ github.ref }}
  cancel-in-progress: true

jobs:
  verify:
    runs-on: ubuntu-latest
    timeout-minutes: 30

    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22.x
          cache: npm
      - run: npm ci
      - run: npm run typecheck
      - run: npm run test:types
      - run: npm run format:check
      - run: npm test
      - run: npm run backtest

  audit:
    runs-on: ubuntu-latest
    timeout-minutes: 10

    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22.x
          cache: npm
      - run: npm ci
      - run: npm audit --omit=dev --registry=https://registry.npmjs.org
```

- [ ] **Step 4: Run the dependency-sensitive suites**

```bash
npx vitest run \
  apps/dashboard/tests/server.test.ts \
  packages/venues/cex/tests/ccxt-adapter.test.ts \
  packages/storage/tests/repository.test.ts
```

Expected: all pass.

- [ ] **Step 5: Run the production audit and require zero high/critical**

```bash
npm audit --omit=dev --registry=https://registry.npmjs.org
```

Expected: exit 0 and no high or critical findings. If `ethers` or `ccxt` still reports `ws`, confirm the root `overrides.ws` entry resolves every nested copy with:

```bash
npm ls ws --all
```

- [ ] **Step 6: Run the full check**

```bash
npm run check
```

Expected: `lint`, full tests, and deterministic backtest all pass.

- [ ] **Step 7: Commit**

```bash
git add .github/workflows/ci.yml package.json package-lock.json \
  apps/dashboard/package.json packages/venues/cex/package.json
git commit -m "chore: add CI and fix production dependency audit"
```

---

### Task 8: Consolidate current status and archive stale status pointers

**Branch:** `docs/phase1-status`
**Worktree:** `/Users/ww/Project/ExchangeArbitrageTools-phase1-docs`

**Files:**

- Create: `docs/current-status.md`
- Modify: `README.md`
- Modify: `AGENTS.md`
- Modify: `docs/system-architecture.md`
- Modify: `docs/live-status-and-remaining-2026-11-19.md`
- Modify: `docs/s1-what-remains-2026-11-19.md`
- Modify: `docs/ops-restart-and-recovery-2026-11-19.md`
- Create: `docs/research-resume-20261203.md` (copy from backup if not already tracked)

**Interfaces:**

- Consumes: final Phase 1 verification results and branch/PR list.
- Produces: single current-status document with a stable structure.

- [ ] **Step 1: Create the branch worktree and copy the plan/spec from the backup**

```bash
cd /Users/ww/Project/ExchangeArbitrageTools
SNAP=$(git rev-parse refs/backup/phase1-worktree-20261203)
git worktree add ../ExchangeArbitrageTools-phase1-docs \
  -b docs/phase1-status origin/main
cd ../ExchangeArbitrageTools-phase1-docs
git checkout "$SNAP" -- \
  docs/superpowers/specs/2026-12-03-phase1-recovery-design.md \
  docs/superpowers/plans/2026-12-03-phase1-recovery.md
```

- [ ] **Step 2: Create `docs/current-status.md`**

Use this exact structure:

```markdown
# Current Status

Updated: 2026-12-03

## Verdict

Phase 1 recovery is complete when every acceptance check in
`docs/superpowers/specs/2026-12-03-phase1-recovery-design.md` passes.

Until then, the verdict is `PHASE1_IN_PROGRESS`.

## Current Phase

Phase 1: deliverable engineering baseline.

## Evidence

- CI workflow: `.github/workflows/ci.yml`
- Full test runs: three consecutive fresh runs, recorded in the final handoff
- Production audit: zero high and zero critical findings
- Safety defaults: `rotation:start` uses `config/live-test.toml`
- Dashboard: kill-switch release returns 409
- Hedge race: same-millisecond retry regression test passes

## Invalidated Conclusions

Older pool and strategy results that depend on pre-fingerprint accounting,
missing fee evidence, or ticker-only identity remain invalidated. Treat them
as diagnostic history, not strict evidence.

## Blockers

- No live account credentials or balances were read in Phase 1.
- The locked 16-coin window remains missing unless a separately registered
  snapshot is captured.

## Next Single Action

Merge the next reviewed Phase 1 branch; do not start Phase 2 research until
the Phase 1 exit checks pass.
```

- [ ] **Step 3: Add archive banners to stale docs**

At the top of each modified status document, add:

```markdown
> Historical evidence only. Current repository status is in
> [`docs/current-status.md`](./current-status.md).
```

- [ ] **Step 4: Update README and AGENTS pointers**

Add to `README.md`:

```markdown
Current delivery and research status lives in
[`docs/current-status.md`](docs/current-status.md). Older dated documents are
evidence archives, not current status.
```

Add the same sentence to the `Project Structure & Module Organization` section
of `AGENTS.md`.

- [ ] **Step 5: Copy the research resume document from backup if it is still absent**

```bash
SNAP=$(cd /Users/ww/Project/ExchangeArbitrageTools && \
  git rev-parse refs/backup/phase1-worktree-20261203)
git checkout "$SNAP" -- docs/research-resume-20261203.md
```

- [ ] **Step 6: Run formatting and the docs-sensitive checks**

```bash
npx prettier --check README.md AGENTS.md docs/current-status.md \
  docs/system-architecture.md docs/research-resume-20261203.md
npm run test:types
```

Expected: both pass.

- [ ] **Step 7: Commit**

```bash
git add README.md AGENTS.md docs
git commit -m "docs: consolidate phase 1 current status"
```

---

### Task 9: Final integration, clean main, and Phase 1 acceptance

**Worktree:** the original `/Users/ww/Project/ExchangeArbitrageTools`

**Files:**

- Modify: `docs/current-status.md` only to replace `PHASE1_IN_PROGRESS` with the verified result.
- No production code changes.

**Interfaces:**

- Consumes: all merged branches from Tasks 2-8.
- Produces: final acceptance evidence and a clean `main` checkout.

- [ ] **Step 1: Verify every branch has its own commits**

```bash
cd /Users/ww/Project/ExchangeArbitrageTools
for branch in \
  fix/safety-defaults \
  fix/hedge-batch-id-race \
  feat/inventory-cycle-backtest \
  feat/inventory-cycle-recovery \
  feat/research-engine-hardening \
  chore/ci-security-baseline \
  docs/phase1-status; do
  echo "=== $branch ==="
  git log --oneline origin/main.."$branch"
done
```

Expected: every branch has at least one commit and no branch contains the whole 114-path index.

- [ ] **Step 2: Merge or open one PR per branch**

Merge order:

```text
fix/safety-defaults
fix/hedge-batch-id-race
feat/inventory-cycle-backtest
feat/inventory-cycle-recovery
feat/research-engine-hardening
chore/ci-security-baseline
docs/phase1-status
```

Each PR must list its verification commands and confirm no secrets or account data are in the diff.

- [ ] **Step 3: Retire the original dirty index only after written approval**

Do not run this step without explicit user approval. Once approved:

```bash
git stash push --include-untracked -m "phase1-retired-dirty-state-20261203"
git fetch origin
git merge --ff-only origin/main
```

Expected: `git status --porcelain` is empty on `main`.

- [ ] **Step 4: Run a clean install and three consecutive full test runs**

```bash
npm ci
npm run typecheck
npm run test:types
npm run format:check
for run in 1 2 3; do
  echo "=== full test run $run ==="
  npm test
done
npm run backtest
```

Expected: every command exits 0 in all three runs.

- [ ] **Step 5: Run the final production audit**

```bash
npm audit --omit=dev --registry=https://registry.npmjs.org
```

Expected: exit 0, zero high and zero critical findings.

- [ ] **Step 6: Verify the safety invariants**

```bash
node -e "const p=require('./package.json'); if(!p.scripts['rotation:start'].includes('config/live-test.toml')) process.exit(1); if(p.scripts['rotation:start'].includes('config/live-rotation.toml')) process.exit(1); if(!p.scripts['rotation:start:live'].includes('config/live-rotation.toml')) process.exit(1);"
grep -R "active: false" apps/dashboard/src apps/dashboard/public || true
grep -R "active: true" apps/dashboard/public/app.js
git status --porcelain
```

Expected: the Node check exits 0; dashboard source contains no `active:false` submission path; `git status` is empty.

- [ ] **Step 7: Record the final result in `docs/current-status.md` and commit**

Replace `PHASE1_IN_PROGRESS` with `PHASE1_COMPLETE` and list the exact commands and results. Then:

```bash
git add docs/current-status.md
git commit -m "docs: record phase 1 acceptance"
```

- [ ] **Step 8: Remove temporary worktrees**

```bash
git worktree remove ../ExchangeArbitrageTools-phase1-safety
git worktree remove ../ExchangeArbitrageTools-phase1-hedge
git worktree remove ../ExchangeArbitrageTools-phase1-cycle-backtest
git worktree remove ../ExchangeArbitrageTools-phase1-cycle-recovery
git worktree remove ../ExchangeArbitrageTools-phase1-research
git worktree remove ../ExchangeArbitrageTools-phase1-ci
git worktree remove ../ExchangeArbitrageTools-phase1-docs
```

Expected: `git worktree list` shows only the main checkout. Keep the backup refs and `data/phase1-recovery-backup/` until the operator confirms Phase 1 is accepted.

---

## Self-Review

- **Spec coverage:** The plan covers every Phase 1 acceptance item: backup and clean worktree, safety defaults, dashboard release guard, hedge race, inventory cycle split, research engine hardening, CI, audit, live capital bounds, and three full test runs.
- **Placeholder scan:** No `TBD`, `TODO`, "implement later", or unspecified test steps remain. Every code change has a concrete file path and test command.
- **Type consistency:** `createHedgeBatchId`, `validateLiveCapitalBounds`, `dedicatedCapitalUsd`, `InventoryCycleRecord`, and the branch names are consistent across tasks.
