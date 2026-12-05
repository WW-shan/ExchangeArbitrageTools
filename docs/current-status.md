# Current Status

Updated: 2026-12-04

## Verdict

Phase 1 recovery is `PHASE1_COMPLETE`; Phase 2 evidence contract is
`PHASE2_COMPLETE`. Phase 1 passed on 2026-12-03; the evidence contract and replay
integration passed on 2026-12-04 in commit `e91123b`.

**Strategy verdict remains `NO_STRICT_POSITIVE_RETURN`.** As of 2026-12-05 the
full research programme is CLOSED: nine structures were tested to a measured
kill criterion and none produced a deployable positive-expectancy strategy at
$1k-$10k notional. The complete evidence chain is
[`docs/final-research-conclusion-20261205.md`](final-research-conclusion-20261205.md)
(summarising ledger entries E1-E49). The two independent 2026-12-04 investigations
that established the original verdict:

1. **Corrected-fee replay** (`.audit-tmp/fee-rerun/`). The Phase 3 run had used a
   wrong Gate taker rate of 20 bps; the real rate is 9.9 bps gross
   (`config/live-rotation.toml:393-398`) and 2.97 bps after the 70% rebate. Re-running
   all three fee scenarios (30 / 19.91 / 4.97 bps round trip) over BGSC, TCOM and WAI
   produced **no `probeNetMeanBps > 0` in any of the 9 runs**. Correcting the fee floor
   does not by itself create profitability.
2. **446-base Gate+Bitget VWAP census** (`.audit-tmp/fee-floor-census/`). Of 150
   depth-checked directional rows, **0 are net-positive at any fee floor** once
   identity-suspect bases are excluded. The best clean row is HYPE at +4.35 bps gross,
   i.e. -0.62 bps even at the 4.97 bps rebate floor.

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

## 2026-12-04 Research Findings

### Fee-floor error in Phase 3 (corrected, non-rescuing)

`data/research/phase3-20261204-6base/readiness/fee-evidence-recovery.json` supplied
`feesBps = {gateio: 20, bitget: 10}` **while reporting `orders: 0` for both venues** —
it proved nothing about rates, yet its values were consumed by
`market-metadata.json`, `preregistration.json` and `capture-readiness.json`.
Measured rates from the real execution #144 fill are Gate 9.90 bps and Bitget
10.01 bps (19.91 bps round trip); rebate-adjusted they are 2.97 and 2.0 (4.97 bps).
`scripts/replay-taker-inventory.ts` already defaults to the rebate-adjusted pair;
`scripts/backtest-maker-lifecycle.ts:233` still hardcodes the wrong
`gateio=20,bitget=10`.

### Gross-vs-net gap is spread-crossing cost, not fees

`grossSignalMeanBps` is a **top-of-book** number, while the probe uses a **VWAP walk**
at depth. The two are not comparable; the gap is mostly spread-crossing cost. This is
the same top-of-book artifact that produced the false WARD +62 bps reading.

### EVAA: a real 4600 bps dislocation that is NOT capturable

The only net-positive row in the whole census was EVAA at +5383 bps gross. It is
genuine, not a ticker collision — the BSC contract `0xaa036928c9c0df07d525b55ea8ee690bb5a628c1`
matches on both venues — and it persisted across 12 independent live samples
(4209-5136 bps, 24/24 fillable at 50 USDT). It is nonetheless **unexploitable**:

- Both venues have withdrawals **disabled** (Gate BSC `withdraw_disabled=true`,
  Bitget BEP20 `withdrawable=false`), so the spot-to-spot gap cannot be settled.
- The hedge would be a short perpetual, but Gate's EVAA funding rate is **-0.02**,
  meaning shorts _pay_ roughly 2% of notional per interval.
- Perp book depth is only about $1.2k bid / $2k ask at the top 10 levels.
- The asset fell 60% in 24h with a 326% range, so the gap is crash stratification.

### Replayer fill-planner defect (fixed)

`planOrdinarySpotMatchedFill` in `scripts/lib/spot-fee-model.ts` decremented the sell
quantity by the **sell** venue's amount step while the gross buy quantity snaps to the
**buy** venue's step. When the buy step is coarser (Gate = 1 whole token, Bitget =
0.01), the 4-attempt loop could never cross a whole-token boundary and returned
`buy_rounding_exceeded` (counted as `matched_zero`). This is why TCOM at the 4.97 bps
floor showed 1626 probe-positive moments but only 5 executed trades. Fixed with a
regression test in `scripts/tests/spot-fee-model.test.ts`; 572/572 script tests and
`npm run typecheck` pass. The module is research/replay-only — `apps/` and `packages/`
contain no reference to it — so live execution is unaffected.

### Universe-selection defect

4 of the 6 Phase 3 bases were never validly tested: WAI, XTER, 10SET and RWA have Gate
book update intervals of 25-35s against a 5000 ms staleness limit, so they were rejected
on `stale_reference_book` 79-84% of the time. Only BGSC and TCOM have valid capture, and
both are genuinely negative. Gate WAI 24h volume is about $2,962 versus Bitget $67,555,
so there was no liquidity or update-rate screen on the universe.

### Live-evidence retractions

`config/live-rotation.toml` and `docs/live-status-and-remaining-2026-11-19.md` claimed
24-batch averages of +126 bps (parallel_fok) and +41 bps (serial). Those counted
`RECONCILED` as success and are superseded by the 52-batch figures: parallel_fok n=34
net=+1.5907 (per batch +0.0468), serial n=18 net=-1.2840 (per batch -0.0713), combined
n=52 net=+0.3067 USDT (per batch +0.0059). Execution #144 was recomputed from its own
reported fees as **-0.01191785 USDT (-13.81 bps)**, not +0.0010 USDT; a correction
banner now sits at the top of that document.

### Transferability gate is dead code

`requiresRoundTrip` in `packages/core/src/transferability.ts:173` has zero callers, and
`apps/executor/src/` contains no transferability reference at all, so live auto-rotation
has no pair-level transfer gate. Transfer rebalancing costs 100-150 bps per round trip
against a 30-70 bps edge, so it is viable only for pre-positioning, never for chasing a
spread. Full report: `.audit-tmp/transfer-gate-audit/report.md`.

## 2026-12-04 Maker dimension: first execution, NO_MAKER_EDGE

`scripts/backtest-maker-lifecycle.ts` ran the real queue engine
(`scripts/lib/maker-queue.ts` + `scripts/lib/maker-lifecycle.ts`) against all six
Phase 3 bases for the first time. Settings: `--fees gateio=2.97,bitget=2`,
`--max-book-age-ms 30000`, `--initial-capital-usd 200 --initial-base-usd 100`,
`--notional-usd 10`. All six verdicts are **`NO_MAKER_EDGE`**: `strictPass` and
`trainSelectionValid` are false everywhere. These are observations recorded in
`.audit-tmp/maker-final/REPORT.md`, not inferences.

| base  | train orders | train fills | test orders | test fills | netPnlUsd (train) | strictPass |
| ----- | -----------: | ----------: | ----------: | ---------: | ----------------: | :--------- |
| RWA   |           27 |           0 |          41 |          0 |  -3.5689264041287 | false      |
| TCOM  |         2272 |           1 |         745 |          0 |   -1.027653416901 | false      |
| BGSC  |         3516 |           0 |        1971 |          1 |  -0.7340054176246 | false      |
| 10SET |           66 |           0 |          28 |          0 |   -7.323803325569 | false      |
| WAI   |           35 |           0 |          17 |          0 |   -2.061001232578 | false      |
| XTER  |           37 |           0 |          11 |          0 |   -2.933556487481 | false      |

### Three defects found before the verdict was accepted

1. **Capital seeding starved the buy side (fatal).** The default
   `--initial-capital-usd 100 --initial-base-usd 100` converted 100% of venue capital to
   base: maker cash was `$0.000039830107` on Gate and `$0.0000064744948` on Bitget, so no
   buy order could be placed. Rejection counters recorded `buy.placements 0`,
   `buy.rejectedSignals 752` and `buy.rejectedInventory 197`; 752 + 197 = 949, every
   train maker book event. Re-running with `--initial-capital-usd 200` and
   `--initial-base-usd 100` drops `rejectedInventory` to zero on every base. Without this
   fix the run would have been misread as "no edge" for a harness reason.
2. **The staleness hypothesis was tested and rejected.** Four-way rejection counters were
   added to `scripts/lib/maker-lifecycle.ts` with byte-identical behaviour outside the
   counters. At 30 s staleness, `gapExceeded` is zero on RWA, TCOM and BGSC; `refMissing`
   is 1, 9 and 0; `priceUnavailable` is zero. Rejections are almost entirely
   `signalBelowFloor`: RWA 531 buy + 307 sell, TCOM 5819 + 9371, BGSC 13288 + 7041. Zero
   fills is not a harness artifact and staleness is not the cause.
3. **The 4.97 bps fee floor is confirmed, but the metadata is still polluted.**
   `data/research/phase3-20261204-6base/readiness/market-metadata.json` still carries
   `feeOverrides.takerBps = {bitget: "10", gateio: "20"}`, and
   `data/research/phase3-20261204-6base/preregistration.json` carries the same `feesBps`.
   Without `--fees`, `venueFeesFromMetadata` resolves 20/10, so the signal floor becomes
   30 bps, six times too high. `scripts/backtest-maker-lifecycle.ts:233` was corrected
   this turn from `gateio=20,bitget=10` to `gateio=2.97,bitget=2`, superseding the note in
   "Fee-floor error in Phase 3"; the two JSON files themselves still need correction.

### Root cause: universe selection, not strategy design

Order lifetime against the Gate trade-arrival interval:

| base | order lifetime median | Gate trade interval median | ratio |
| ---- | --------------------: | -------------------------: | ----: |
| TCOM |                 0.38s |                      47.5s | 0.008 |
| BGSC |                 0.60s |                       3.3s |  0.18 |
| XTER |                 30.8s |                     584.4s |  0.05 |
| WAI  |                 54.0s |                     388.1s |  0.14 |
| RWA  |                 39.6s |                      23.3s |  1.70 |

On TCOM and BGSC the quote is cancelled by `reprice` after 0.4-0.6 s while the next Gate
trade is 3-47 s away. Gate top-of-book is also structurally too small to trade:

| base  | Gate books | distinct best bid | bid notional median | ask notional median | spread median |
| ----- | ---------: | ----------------: | ------------------: | ------------------: | ------------: |
| 10set |        423 |                10 |               $4.62 |              $34.53 |     357.6 bps |
| bgsc  |      22128 |               101 |               $4.48 |               $4.85 |      21.0 bps |
| rwa   |       1590 |                14 |              $15.88 |              $12.52 |      29.2 bps |
| tcom  |      15356 |                93 |              $15.43 |              $29.64 |      22.4 bps |
| wai   |        308 |                 8 |              $12.46 |              $12.37 |      53.9 bps |
| xter  |        416 |                 3 |               $5.11 |              $12.54 |      64.5 bps |

`data/research/phase3-20261204-6base/capture/selection.json` records no liquidity field
at all — only `base`, `chain`, `contract` and `venues`. The six bases were selected on
on-chain contract identity alone, from the hardcoded `STRICT_SETS['strict-l-capture']`
array at `scripts/ds-k-next-pool.ts:97-112`. The only liquidity floor applied to that
selection was `--min-volume`, defaulting to 1000 of 24h quote volume (about $0.69 per
minute). This is the same root cause as findings B (`stale_reference_book` 79-84%) and C
(universe selection).

Observed realised Gate quote volume was $74-$1,353 per hour across these six bases
(derived: about $1,800-$32,500 per day), and every Gate best bid or ask in the table above
is below $35. A per-venue screen of the kind this turn adds to
`scripts/ds-k-next-pool.ts` — `--min-venue-volume-usd 50000`,
`--min-venue-trades-per-minute 1`, `--min-top-of-book-notional-usd 50` — rejects that
profile on every one of the three traits.

Consequence: on this data every additional dimension — triangle, basis, maker — fails for
the same reason. Universe selection has to be fixed before any further dimension is
tested.

### Retraction

A previously reported maker reading of **+9.08 bps** was a look-ahead artifact. It is
retracted and must not be cited again.

## Next Single Action

Generate portable fee evidence from a real read-only order/fill export, then run
Phase 3 historical strict screening only against a registered immutable snapshot.
The original locked window remains `SNAPSHOT_LOST`; do not substitute a different
window. If no fee source or eligible snapshot exists, record `UNKNOWN_TECHNICAL`
and stop.
