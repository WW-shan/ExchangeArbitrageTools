# Research Pause Checkpoint - 2026-12-02

## Decision

The strict positive-return objective is **not complete**. No accepted frozen
test or continuous-lifecycle positive-return curve exists. No live order,
transfer, credential, account or production execution setting was changed by
this research pass. All local replay and public-data capture processes were
stopped before this checkpoint.

## Completed in this pass

- Added an auditable shared-cash, per-symbol-inventory portfolio replay. Each
  event permits at most one two-leg execution; it uses as-of received public
  books after a fixed 250 ms delay and consumes displayed depth without reusing
  the same snapshot liquidity.
- Added explicit train/test boundaries and a separate continuous lifecycle.
  Train-only selection gates frozen-test evaluation. Both splits require at
  least 30 minutes, 50 complete two-leg fills and both directions.
- Verified ordinary Gate and Bitget spot fee currencies against current public
  API/SDK references and locally saved response evidence: buy fees reduce
  received base; sell fees reduce received USDT. Base buy fees are not deducted
  from cash a second time. Platform-token, coupon and account-rebate behavior
  is not assumed. The configured `2.97/2 bps` remain historical account fee
  assumptions, not newly retrieved private fee receipts.
- Planned initial inventory using gross purchases and net received base. The
  post-fee balance must support a legal sale; insufficient depth or budget
  remains UNKNOWN. Actual seed expenditure, remaining cash and buy-hold use
  the same initial NAV. Dust remains in inventory and can accumulate into a
  later legal sale; terminal residuals never disappear from accounting.
- Checked actual buy and sell gross notionals separately against each venue's
  minimum notional. Cash conservation, non-negative balances, terminal
  liquidation and buy-hold comparison remain strict gates.
- Added research CLIs for captured-source enumeration, candidate-pool
  discovery and a delayed signal/inventory/liquidation funnel. The funnel
  examined 64 coin-dataset observations: none met both the 30-minute and
  50-complete-fill sample requirements. This is discovery, not a profitable
  strategy.

## Evidence and invalidation

- TCOM's real public-book smoke constructs both inventories and records three
  fills in train/continuous. Cash conservation is exact. It still has positive
  terminal residuals and too few fills, so PnL is UNKNOWN and it is not
  accepted. Smoke output remains in local temporary storage.
- The older `strict-l-capture/final-received-asset-70m` run is technically
  UNKNOWN: all 64 candidates failed to construct liquidatable initial
  inventory. The seed-planning fix supersedes it. It cannot prove either
  market failure or strategy profit.
- A fresh `strict-l-capture/final-seed-consistency-70m` FINAL run was started
  with the original locked window `1796198594109..1796202794109`, unchanged
  fees, latency, depth, clips and thresholds. At pause, ten coins had four
  completed training outputs each, POWER and PROPS were partial, and RWA,
  TCOM, WAI and XTER had no final pool result. No aggregate report or accepted
  frozen test was written. This is not a completed 16-coin result.
- Prior fixed-window research has no qualifying candidate. A single positive
  cash flow, one-way dislocation, positive inventory mark or incomplete
  liquidation is not a valid positive-return curve.

## Verification at checkpoint

- DeepSeek reported the focused fee/inventory/pool/liquidation suite at
  52/52 passing, strict standalone checking of the touched files passing, and
  production `npm run typecheck` passing.
- Earlier full-suite verification passed 128 files and 1,149 tests. The full
  suite was not rerun after the final seed-consistency patch.
- `npm run test:types` remains red from pre-existing unrelated repository type
  errors; this is not claimed as a full type-check pass.

## Resume priorities

1. Freeze a consistent SQLite snapshot and rerun the complete locked 16-coin
   window with new output, source hashes and no reuse of invalidated
   fingerprints or selections. Classify technical UNKNOWN separately from
   insufficient samples and known negative results.
2. Solve inventory circulation rather than relaxing gates: quantify persistent
   one-way dislocations, post-fee step-size residuals and minimum legal order
   sizes. Preserve dust and terminal UNKNOWN semantics.
3. Use training data only to select inventory and sizing parameters. Evaluate
   one frozen test and a continuous lifecycle; require positive absolute return
   and performance above identical-inventory buy-hold.
4. Expand real public-data discovery beyond this candidate pool. The attempted
   MEXC/WEEX DeepSeek research task failed at the upstream model service and
   produced no venue integration, capture or candidate evidence. Do not claim
   additional venue coverage.
5. Do not infer execution quality from public-book replay. Real private fill,
   queue, rejection and fee responses are still required before any live
   authorization.

Large raw databases, reports, logs, browser output and audit scratch files
remain local and ignored. Credentials and account data are not committed.
