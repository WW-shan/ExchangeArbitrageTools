# Current Status

Updated: 2026-12-04

## Verdict

Phase 1 recovery is `PHASE1_COMPLETE`; Phase 2 evidence contract is
`PHASE2_COMPLETE`. Phase 1 passed on 2026-12-03; the evidence contract and replay
integration passed on 2026-12-04 in commit `e91123b`.

## Current Phase

Phase 3: historical strict screening, pending immutable snapshot evidence.

## Evidence

- CI workflow: `.github/workflows/ci.yml` defines `verify` and `audit` jobs.
- `npm ci`: pass from the clean integration worktree.
- `npm run typecheck`: pass.
- `npm run test:types`: pass with strict test/script settings.
- `npm run format:check`: pass.
- `npm test`: 137 files and 1,246 tests passed in each of three consecutive runs.
- `npm run backtest`: pass; 20 paper trades closed with zero failed or simulated rows.
- `npm audit --omit=dev --registry=https://registry.npmjs.org`: 0 vulnerabilities.
- Safety defaults: `rotation:start` uses `config/live-test.toml`; `rotation:start:live`
  is the only script selecting `config/live-rotation.toml`.
- Research evidence: manifest validation, immutable snapshot hashes, identity/fee
  bindings, executed-build identity, stale-report rejection and append-only registry.
- Replay CLI evidence integration: 3 focused files / 24 tests passed; full suite
  139 files / 1,259 tests passed before merge.
- Portable fee-evidence extraction is implemented by
  `scripts/extract-fee-evidence.ts` with hash-bound aggregate reports and
  fail-closed alias/platform-token checks. The local order database and its
  backups contain zero filled orders, so no portable fee report was generated.
- Portable fee-evidence tests: 2 files / 13 tests passed. Full suite after the
  change: 141 files / 1,272 tests passed.
- Production audit after evidence integration: 0 vulnerabilities.
- Dashboard: the only submitted kill-switch state is `active: true`; release returns
  409 and is routed to the reconciliation-aware CLI.
- Executor supervisor: a confirmed residual hedge stops with the kill switch latched;
  only the reconciliation-aware CLI can clear it.
- Hedge race: the same-batch and same-millisecond retry regression test passes.
- Capture retry circuit: permanent authentication, permission, symbol, and unsupported
  errors stop immediately; transient failures stop after five consecutive attempts.
  Both limits are recorded as terminal capture failures, and `--max-reconnect-attempts`
  overrides the ceiling (`0` keeps retrying). Tests cover both WebSocket book and public
  trade capture paths.

## Invalidated Conclusions

Older pool and strategy results that depend on pre-fingerprint accounting,
missing fee evidence, or ticker-only identity remain invalidated. Treat them
as diagnostic history, not strict evidence. The strategy verdict remains
`NO_STRICT_POSITIVE_RETURN`; the original locked research window remains
`SNAPSHOT_LOST` unless recovered with its original hashes.

## Blockers

- No live account credentials or balances were read in Phase 1.
- The locked 16-coin window remains missing unless a separately registered
  snapshot is captured.
- `data/backtests/ds-fee-currency-audit/report.json` is still missing. The
  2026-12-04 recovery attempt ended `UNKNOWN_TECHNICAL`; no evidence was
  fabricated from the historical code fixture.

## Next Single Action

Generate portable fee evidence from a real read-only order/fill export, then run
Phase 3 historical strict screening only against a registered immutable snapshot.
The original locked window remains `SNAPSHOT_LOST`; do not substitute a different
window. If no fee source or eligible snapshot exists, record `UNKNOWN_TECHNICAL`
and stop.
