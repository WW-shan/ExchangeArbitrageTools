# Post-Recovery Process Design

Date: 2026-12-03
Status: Approved design; execution in progress.

## Objective

Restore a reviewable, reproducible engineering baseline before further strategy
research or live authorization. Strategy evidence, not engineering activity,
determines advancement. Current strategy verdict remains NO_STRICT_POSITIVE_RETURN.

## Decisions and constraints

- No live order, withdrawal, signing, credential read, or live-process launch is
  authorized by this design.
- Default operational profiles remain non-live and fail closed.
- Preserve all user changes. Never reset or discard unrelated work.
- Preserve staged research and safety changes as independent reviewable units;
  do not commit a mixed 114-file change.
- Existing strict verdict, UNKNOWN semantics, fee, identity, depth, inventory,
  terminal liquidation, and out-of-sample gates must not be relaxed.
- The unavailable original locked window must be marked SNAPSHOT_LOST unless
  recovered; never silently replace it with a different window.
- A production audit must use the official npm registry, not npmmirror.
- No actual live risk limit is widened without verified capital and explicit
  authorization. Keep new research profiles fail closed.

## Phases and exit gates

### Phase 0: Objective, capital and time

Record the project goal, dedicated risk capital and weekly research budget.
Capital figures must come from user confirmation; never infer from historical
balances. This phase does not authorize live execution.

### Phase 1: Recover the engineering baseline

Separate safety defaults, hedge identity retry, inventory-cycle research,
fee/identity/snapshot research, and documentation into reviewable change units.
Add CI for typecheck, strict test types, tests, backtest, formatting and official
registry audit. Repair deterministic hedge batch ID collision. Establish one
current-status document. Preserve existing staged research changes during review.

Exit requires a clean reproducible checkout for each committed unit, CI green,
no high/critical production audit findings, three fresh full test runs with no
failures, safe default rotation and no dashboard kill-switch release.

### Phase 2: Reproducible research contract

Create run manifests binding immutable snapshot hashes, windows, asset identity,
fee evidence, engine source and executed-build identity, configuration, train/test
boundaries and result hashes. Append manifests to a registry. Separate
STRICT_PASS, NO_EDGE, INSUFFICIENT_SAMPLE and UNKNOWN_TECHNICAL. Do not accept
source-only hashing as proof of executed build identity.

Exit requires end-to-end manifest generation, immutable snapshot validation,
registry append, identity/fee failures and stale-report rejection tests.

### Phase 3: Historical strict screening

Select parameters on training data only. Freeze rules before test evaluation.
Require completed two-leg fills in both directions, terminal liquidation,
unknown-free balances and PnL, positive absolute return, excess over identical
inventory buy-hold, bounded drawdown, sufficient independent episodes and stress
scenarios. One parameter-selection round per snapshot; do not tune on test data.
A pool without evidence is NO_EDGE or INSUFFICIENT_SAMPLE, never an optimization
success. Each cycle is time-boxed to two weeks.

### Phase 4: Forward paper verification

Capture only candidates that pass Phase 3, with frozen parameters for at least 14
calendar days. Compare actual public-book and trade observations with replay,
including signal age, submit-to-fill latency, slippage, inventory, drawdown,
unknowns and one-leg failures. Failure requires halt and diagnosis, not parameter
adjustment. Live eligibility requires positive forward return, buy-hold excess,
adequate samples, and no unexplained execution or balance state.

### Phase 5: Live authorization

L0 read-only preflight: credentials, permissions, clock, fees, FOK behavior,
network, health, alerting and kill switch. No orders. Manual operator approval.

L1 manual micro-batches: at most 5% dedicated capital per batch, 1% daily loss,
five batches/day, one concurrent batch, ten batches with >=90% clean closure.

L2 supervised automation: at most 10% dedicated capital per batch, 2% daily loss,
twenty batches/day, one concurrent batch, fifty batches, <0.5% unknown rate, five
positive days and no unexplained balance mismatch.

L3 controlled unattended execution only after L2 exit, alerting, heartbeat,
automatic halt and reconciliation are proven. No automatic risk increase.

### Phase 6: Expansion or stop

Change only one of capital, venue, asset or strategy at a time. Stop after
negative rolling 30-day realized performance, unexplained incidents, persistent
model mismatch, or inadequate capital for minimum legal execution.

## Documentation

`docs/current-status.md` is the only current status source. Historical documents
are evidence archives. Every research conclusion references a run_id and manifest.

## Agent execution and review

Use fresh implementation agents for bounded tasks, followed by independent task
review and scoped re-review. Verify agent claims using repository state and fresh
commands. Record decisions in an execution ledger. No commit/push of a mixed staged
snapshot, no deletion of user work, and no live side effects without approval.
