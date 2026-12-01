# Active Replay Research 2026-12-02

Research-only replay. No private API, order submission, executor/scanner change, Git commit, or live trading was performed. Maker fills are unobservable counterfactuals and are not evidence of realized income.

## A. Old pre-smoke processes and DB retention

- The first 12-second smoke collector was PID 7152. Its DBs remain in `data/ticks/active-replay-smoke/`: WLFI 5 valid books / 0 trades and JCT 1 valid book / 0 trades. It is retained only as an audit artifact.
- The early overlapping pre-smoke collectors were PIDs 18852 and 20396. Both were stopped and neither was used for the final replay.
- Their root-level DBs were preserved, not deleted or overwritten:
  - `data/ticks/active-replay-wlfi-20261202.sqlite`: 2407 valid books / 116 trades, with two session IDs in the audit trail.
  - `data/ticks/active-replay-jct-20261202.sqlite`: 2187 valid books / 146 trades, with two session IDs in the audit trail.
- Early logs remain under `data/ticks/active-replay-20261202.*.log` and `data/backtests/active-replay-20261202/active-replay-capture-20261202.*.log`.

## B. 60-second smoke verification

- Collector PID 20036, session `3a551e9e-85eb-437a-820b-6090bfc01ada`.
- Manifest: `data/backtests/active-replay-20261202/capture-smoke60.json`.
- Requested 60000 ms. Actual elapsed was 61076 ms for WLFI and 61024 ms for JCT.
- WLFI: 333 valid books, 15 trades, 0 book errors. JCT: 356 valid books, 29 trades, 0 book errors.
- Health audit: `data/backtests/active-replay-20261202/smoke60-health.json`.
- End-to-end replay smoke: `data/backtests/active-replay-20261202/smoke60-replay.json`. It emitted all four maker/hedge permutations:
  - WLFI: Gate maker / Bitget hedge and Bitget maker / Gate hedge.
  - JCT: Bitget maker / KuCoin hedge and KuCoin maker / Bitget hedge.
- The reverse-direction metadata bug was fixed and re-tested: `twoLegMissingMarketDefinition` is 0 for all four smoke reports.
- The smoke is intentionally `INSUFFICIENT_DATA`: 60 seconds cannot satisfy the 1800-second split threshold or the 90-second post-fill tail. It produced no selected-ledger fills.

## C. Final 32-minute public capture and book-only tail

- Formal collector PID 4212, session `7d95297c-bc8b-44fe-bf26-caa13589e3c1`.
- Process started 2026-12-02 01:17:32 Asia/Singapore. Capture preparation completed at 01:17:44; requested window 1,920,000 ms; actual elapsed 1,921,054 ms (WLFI) and 1,921,046 ms (JCT); finished 01:49:45.
- Manifest: `data/backtests/active-replay-20261202/capture-session-final.json`.
- DBs:
  - `data/ticks/active-replay-final-20261202/active-replay-wlfi-20261202.sqlite`
  - `data/ticks/active-replay-final-20261202/active-replay-jct-20261202.sqlite`
- Logs: `data/ticks/active-replay-final-20261202.out.log` and `.err.log`. The stderr file contains only Node experimental warnings.
- Book-only tail PID 17644 ran 01:51:18-01:54:18 for 180 seconds, wrote only `tick_books`, and did not alter historical trades. Tail logs: `data/ticks/book-tail-20261202.out.log` and `.err.log`.
- Tail attachment increased books from WLFI 11140 to 12221 (+1081) and JCT 8955 to 9991 (+1036). Trade counts were unchanged at WLFI 912 / JCT 333.

### C.1 Identity and metadata

| Identity      | Venue  | Contract evidence     | Price step | Amount step | Min amount | Min notional | Public maker/taker bps | Account maker/taker bps |
| ------------- | ------ | --------------------- | ---------: | ----------: | ---------: | -----------: | ---------------------: | ----------------------: |
| WLFI Ethereum | Gate   | ERC20 `0xda5e...bef6` |    0.00001 |           1 |          1 |            3 |                20 / 20 |             2.97 / 2.97 |
| WLFI Ethereum | Bitget | ERC20 `0xda5e...bef6` |    0.00001 |        0.01 |          0 |            1 |                10 / 10 |                   2 / 2 |
| JCT BSC       | Bitget | BEP20 `0xea37...7707` |   0.000001 |         0.1 |          0 |            1 |                10 / 10 |                   2 / 2 |
| JCT BSC       | KuCoin | BEP20 `0xea37...7707` |   0.000001 |           1 |        100 |          0.1 |                30 / 30 |                 UNKNOWN |

- All four venue/contract checks were `VERIFIED`.
- KuCoin has no account-fee evidence. Its row is explicitly `public_fallback_account_fee_unknown`; 30 bps is a conservative public fallback, not a claimed account fee.
- Metadata validation: `canBacktest=true`, `strictReady=false`, `strictFeeEvidenceComplete=false`, fallback venues `[kucoin]`.

### C.2 Raw coverage and gaps

| Identity / venue | Valid books | Trades (buy/sell) | Unknown aggressor | Missing trade timestamp | Max book gap |
| ---------------- | ----------: | ----------------: | ----------------: | ----------------------: | -----------: |
| WLFI / Gate      |        7864 |     617 (351/266) |                 0 |                       0 |    101765 ms |
| WLFI / Bitget    |        4357 |     295 (112/183) |                 0 |                       0 |    102902 ms |
| JCT / Bitget     |        4531 |     245 (100/145) |                 0 |                       0 |    102639 ms |
| JCT / KuCoin     |        5460 |        88 (35/53) |                 0 |                       0 |    101645 ms |
| **Total**        |   **22212** |          **1245** |             **0** |                   **0** |            - |

- The maximum gaps are the seam between the original 32-minute capture and the later book-only tail. Exact seam intervals are:
  - WLFI Gate: 2026-12-02 01:49:43.863 -> 01:51:25.628 (+08:00), 101765 ms.
  - WLFI Bitget: 01:49:43.587 -> 01:51:26.489, 102902 ms.
  - JCT Bitget: 01:49:42.520 -> 01:51:25.159, 102639 ms.
  - JCT KuCoin: 01:49:44.089 -> 01:51:25.734, 101645 ms.
- Apart from that seam, the largest same-stream gaps were 8284 ms (WLFI Bitget), 9730 ms (JCT Bitget), 5711 ms (JCT KuCoin), and 1176 ms (WLFI Gate).
- No book parse errors or trade stream errors were recorded.
- Last trade versus last book: WLFI +279767 ms, JCT +287442 ms. These are diagnostics only; the valuation gate uses the last actual selected-ledger fill.

### C.3 Transfer feasibility versus a 5 USDT / 5 bps strategy

| Direction            | Deposit/withdraw gate         | Withdraw fee                    | Fee as bps of 5 USDT |  Min withdraw | Result                            |
| -------------------- | ----------------------------- | ------------------------------- | -------------------: | ------------: | --------------------------------- |
| WLFI Gate -> Bitget  | Bitget ERC20 deposit disabled | n/a                             |                  n/a |           n/a | `DEPOSIT_DISABLED_TARGET`         |
| WLFI Bitget -> Gate  | both enabled                  | 48.691419 WLFI = 0.716007 USDT  |          1432.01 bps | 4.475046 USDT | Economically infeasible for 5 bps |
| JCT Bitget -> KuCoin | both enabled                  | 86.45533142 JCT = 0.138545 USDT |           277.09 bps | 4.618156 USDT | Economically infeasible for 5 bps |
| JCT KuCoin -> Bitget | both enabled                  | 300 JCT = 0.480750 USDT         |           961.50 bps | 0.961500 USDT | Economically infeasible for 5 bps |

All transfer directions are either impossible or economically incompatible with the fixed 5 bps threshold. The replay therefore must not assume free cross-venue inventory restoration.

## D. Fixed-strategy replay and results

### D.1 Fixed configuration and unified clock

- 30-second order interval, 30-second TTL, 5 USDT order notional, 5 bps minimum signal, real/public-backed fees, depth 10.
- Models: `risk_averse` and `touch_fill`; both are reported. No parameter tuning was performed.
- Shared capital: 10 USDT total, one active order per identity, and at most 5 USDT order notional. Forward and reverse directions share the same identity-level occupancy guard, preventing the same token from consuming queue depth twice.
- Unified replay windows:
  - Train: 24.5669 minutes (1,474,014 ms).
  - Test: 10.5287 minutes (631,720 ms).
  - The final 90 seconds of book coverage are outside the replay windows for post-fill valuation.
- Both splits are below the 30-minute threshold, so the final status cannot be promoted regardless of positive subtotals.

### D.2 Coverage by direction

| Identity | Direction                    | Split | Maker books | Maker trades | Reference books |
| -------- | ---------------------------- | ----- | ----------: | -----------: | --------------: |
| WLFI     | Gate maker -> Bitget hedge   | train |        5553 |          472 |            3077 |
| WLFI     | Gate maker -> Bitget hedge   | test  |        1954 |          144 |            1022 |
| WLFI     | Bitget maker -> Gate hedge   | train |        3077 |          236 |            5553 |
| WLFI     | Bitget maker -> Gate hedge   | test  |        1022 |           59 |            1954 |
| JCT      | Bitget maker -> KuCoin hedge | train |        3192 |          167 |            3872 |
| JCT      | Bitget maker -> KuCoin hedge | test  |        1078 |           78 |            1319 |
| JCT      | KuCoin maker -> Bitget hedge | train |        3872 |           72 |            3192 |
| JCT      | KuCoin maker -> Bitget hedge | test  |        1319 |           16 |            1078 |

### D.3 Per-market directional results

| Identity / maker direction    | Model                    | Split | Orders / fills | Net or known-net USDT | Inventory markout USDT | Unknown PnL orders |
| ----------------------------- | ------------------------ | ----- | -------------: | --------------------: | ---------------------: | -----------------: |
| WLFI Gate maker (buy side)    | risk_averse              | train |        48 / 30 |       known +0.284351 |              +0.049630 |                  2 |
| WLFI Gate maker (buy side)    | risk_averse              | test  |        17 / 11 |             +0.073537 |                      0 |                  0 |
| WLFI Gate maker (buy side)    | touch_fill               | train |        48 / 34 |       known +0.300091 |                UNKNOWN |                  4 |
| WLFI Gate maker (buy side)    | touch_fill               | test  |        17 / 11 |             +0.092898 |                      0 |                  0 |
| WLFI Bitget maker (sell side) | risk_averse              | train |         48 / 8 |       known +0.048720 |                UNKNOWN |                  1 |
| WLFI Bitget maker (sell side) | risk_averse              | test  |         17 / 2 |             +0.001665 |              -0.000053 |                  0 |
| WLFI Bitget maker (sell side) | touch_fill               | train |        48 / 20 |       known +0.080857 |                UNKNOWN |                  1 |
| WLFI Bitget maker (sell side) | touch_fill               | test  |         17 / 6 |             +0.031771 |              +0.000022 |                  0 |
| JCT Bitget maker              | risk_averse / touch_fill | train |          1 / 0 |                   n/a |                    n/a |                  0 |
| JCT Bitget maker              | risk_averse / touch_fill | test  |          0 / 0 |                   n/a |                    n/a |                  0 |
| JCT KuCoin maker              | risk_averse / touch_fill | train |          1 / 0 |                   n/a |                    n/a |                  0 |
| JCT KuCoin maker              | risk_averse / touch_fill | test  |          0 / 0 |                   n/a |                    n/a |                  0 |

- WLFI forward emitted buy-side maker orders only; reverse emitted sell-side maker orders only. Both economic directions were run independently.
- JCT emitted no two-leg fills in either direction at the 5 bps threshold. Its signal rejection counts were 7303 (Bitget maker) and 8857 (KuCoin maker).
- Aggregate buyhold is `UNKNOWN` in both test variants. Known test `net - buyhold` subtotals are +0.065086 USDT (`risk_averse`) and +0.065087 USDT (`touch_fill`).

### D.4 Shared-capital portfolio

| Model       | Split | Orders / fills | Net or known-net USDT | Inventory markout USDT | Buyhold USDT | Selected / rejected | Peak concurrent USDT |
| ----------- | ----- | -------------- | --------------------: | ---------------------: | -----------: | ------------------: | -------------------: |
| risk_averse | train | 50 / 30        |       known +0.284351 |              +0.049630 |    -0.033145 |             50 / 48 |             9.999494 |
| risk_averse | test  | 17 / 8         |             +0.063582 |                      0 |      UNKNOWN |             17 / 17 |             4.999980 |
| touch_fill  | train | 50 / 34        |       known +0.300091 |                UNKNOWN |    -0.053910 |             50 / 48 |             9.999494 |
| touch_fill  | test  | 17 / 9         |             +0.071132 |              +0.000053 |      UNKNOWN |             17 / 17 |             4.999980 |

- All rejected orders were rejected by the same-identity overlap guard; there were no capital-limit rejections.
- The selected ledger contains both buy and sell directions in test: risk_averse buy 11/7 and sell 6/1; touch_fill buy 11/7 and sell 6/2.
- The positive test net is small and cannot be promoted: both splits fail duration, order-count, fill-count, and test market-diversity requirements.
- **`buyHoldPnlUsd = null` is not zero and is not a loss.** It means at least one fill in the complete fills set lacks a synchronized reference mark at the required horizon, so the complete buy-hold counterfactual cannot be computed. It must remain UNKNOWN.
- **`knownNetVsBuyHoldSubtotalUsd` is not a substitute for `netVsBuyHoldUsd`.** The known subtotal is only the sum over fills where both net PnL and the buy-hold mark are known. The incomplete test subtotals (+0.065086 for risk_averse and +0.065087 for touch_fill) cannot be used to claim that the strategy beat buy-hold.

### D.5 Last-fill valuation tail audit

- Final status for both models: `OK`.
- Last selected-ledger fill: 2026-12-02 01:48:59.663 Asia/Singapore, WLFI forward, `two_leg:test:gateio:WLFI-USDT:buy:1796147336839`.
- Last reference book: 2026-12-02 01:54:23.328; `referenceAfterFillMs = 323665`, above the required 60000 ms.
- Conservative capture end (earliest final book across venues): 2026-12-02 01:54:22.963; `captureTailAfterFillMs = 323300`, above the required 90000 ms.
- Valuation uses latest book at or before each fill horizon; no future book is used to price the fill. The book-only tail is used only after the fill.

### D.6 Final assessment

**`INSUFFICIENT_DATA`**

Reasons:

- Train and test durations are below the 30-minute split threshold.
- Order and fill samples are far below the 500-order / 50-two-leg-fill thresholds.
- Test market diversity is 1 because JCT contributed no fills.
- KuCoin lacks account-fee evidence; fee-strict status is false. Even if sample thresholds later pass, public-fee fallback can only be `UNKNOWN`, never `CANDIDATE_POSITIVE`.

## E. UNKNOWN and non-claims

- **KuCoin account fee:** UNKNOWN. The report uses public 30/30 bps as a conservative fallback and marks it `public_fallback_account_fee_unknown`. Strict account-fee readiness is false.
- **Buyhold aggregate:** `buyHoldPnlUsd=null` in both test variants. This is UNKNOWN, not zero and not a loss. Known test `net - buyhold` subtotals are positive but incomplete.
- **Known-subtotal semantics:** `knownNetVsBuyHoldSubtotalUsd` only sums the subset with complete marks. It is not the full `netVsBuyHoldUsd` and does not demonstrate outperformance of buy-hold.
- **Train PnL:** `risk_averse` has 2 unknown PnL orders; `touch_fill` has 4. Reason: `hedge_unknown:missing_synchronized_reference_l2`. Known-net subtotals are +0.284351 and +0.300091 USDT respectively.
- **Inventory:** `touch_fill` training inventory is UNKNOWN because unknown hedge orders overlap that subtotal. Selected test inventory is known.
- **JCT:** no fills in either direction. Do not infer an edge from its quote history.
- **Transferability:** WLFI Gate -> Bitget transfer is impossible because Bitget ERC20 deposit is disabled. Other transfer directions are possible mechanically but their withdrawal fees are 277-1432 bps of a 5 USDT transfer, far above the 5 bps strategy threshold.
- **Book-only tail:** the seam gap is 101.6-102.9 seconds and is reported explicitly. Trades were not synthesized in the tail. The valuation audit is based on the last actual selected-ledger fill, not the last public trade.
- **No live claim:** no private API, order placement, account reconciliation, or realized fill was used. Positive holdout subtotals are research replay outputs only.

## Verification

- `npx tsx scripts/analyze-active-replay.ts ... --out data/backtests/active-replay-20261202/analysis-report-final.json`: exit 0.
- `npx vitest run scripts/tests/active-replay-capture.test.ts`: 8/8 tests passed.
- `npm run typecheck`: passed.
- Focused `tsc -p tsconfig.tests.json` diagnostics contain no errors in the new active-replay files; the repository-wide test-type target still reports pre-existing errors in unrelated files.
- Prettier check passed for the new analyzer, test, and this document.
- Final artifacts:
  - `data/backtests/active-replay-20261202/analysis-report-final.json`
  - `data/backtests/active-replay-20261202/active-replay-markets-final-20261202.json`
  - `data/backtests/active-replay-20261202/analysis-final.out.log`
  - `data/backtests/active-replay-20261202/analysis-final.err.log`
