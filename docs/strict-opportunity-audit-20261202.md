# Strict Opportunity Audit - 2026-12-02

## Decision

There is still **no accepted positive-return curve** under the strict
conditions. No new live order, account transfer, production whitelist change or
executor setting was made during this research pass.

The correct current verdict is `NO_STRICT_POSITIVE_RETURN`, not optimization
complete. A positive one-leg cash flow, an unchanged one-way dislocation, an
unclosed inventory gain, or a maker public-trade counterfactual is not profit.

## Completed Checks

| Research path                | Independent evidence                                                                                                     | Verdict                                                                                                                                            |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Historical shared-coin sweep | 37 WS databases, 955,035 valid Gate/Bitget books, 45 replay runs; train-only selection and frozen test                   | No candidate met the 50-trade, two-way, positive-liquidation and buy-hold gates                                                                    |
| EGL1/CUDIS taker             | Two completed hours: 22,694 books and 1,260 public trades; 250 ms delayed books, actual constraints and liquidation      | EGL1 has unliquidatable residual inventory; CUDIS has zero eligible two-leg trades and a seed/liquidation loss                                     |
| EGL1/CUDIS maker             | Four maker/hedge combinations, queue-before-fill, delayed cancel and hedge, shared snapshot liquidity                    | Zero simulated own fills in all four; insufficient public fill evidence, no strategy return                                                        |
| Gate triangles               | More than 108,000 actual cross-quote books, ten directions, real depth, fees and order precision                         | No positive signal above the three-leg fee floor. Best GT_BTC gross was 30.43 bps versus 59.88 bps fee floor                                       |
| Gate AKE/ARIA spot/perp      | Actual spot and contract-unit-corrected perpetual books; four-leg cash/base ledger, 250 ms execution and real exit rules | AKE had one losing round trip; ARIA had zero round trips. Inventory-only positive marks are rejected                                               |
| Funding carry                | 40 datasets, actual settlement timestamps and contract units; chronological train/test                                   | Default grid: 15 train selections, test `-132.0329538626 USDT`, max drawdown `881.62 bps`; legacy grid: 25 selections, test `-155.5834259242 USDT` |
| New dislocated coins         | BLUAI, KOR, LIT, AIN, BABYSHARK real WS books, common quantity steps and terminal liquidation                            | No accepted candidate. Persistent one-way dislocations depleted one side; LIT's small positive inventory mark was not a repeatable strategy        |

The exact JSON and curve outputs are retained locally in ignored `data/` paths.
They are research evidence, not live-trading authorization.

## Fixed Research Defects

- `replay-taker-inventory.ts` now requires real amount steps and minimum
  notionals, uses a common executable quantity for both venues, accounts for
  canonical base multipliers, values both inventories on current as-of books,
  and exports event-level liquidation-aware equity and drawdown curves.
- Maker replay keeps queue evidence separate from actual private fills, delays
  cancellation and hedging, prevents snapshot liquidity reuse, and reports
  continuous balances, terminal liquidation, drawdown and buy-hold.
- Basis replay converts Gate perpetual contracts to base quantity before depth
  and cash calculations. It uses independent exit books, convergence/stop/max
  holding exits, and never relies on a fixed 500 ms reverse exit.
- Funding timestamps are normalized to actual settlement minutes; missing
  candle depth remains `UNKNOWN`. Historical candles are not executable L2.
- Shared-candidate discovery requires a matching verified contract identity,
  actual both-venue depth and executable notional; it excludes already running
  capture targets.
- Research WebSocket collectors now bound adapter close waits so an expired
  capture can close its database instead of waiting indefinitely.

## Current Forward Collection

- `strict-h`: BLUAI, KOR, LIT, AIN, BABYSHARK and contract-verified ACN alias
  books. Initial replays do not pass.
- `strict-i`: BTW, XAUT, TRUMP, ENA, PEPE, DGAI, LINK, ONDO, IDOL, UNI, LIGHT,
  PUMP, O, PAXG, ASTER and AAVE. All 32 markets subscribed.
- `strict-j`: BARD, COAI, LAB, MYX, NES, FET, UAI, FARTCOIN, CT, SKYAI, QNT,
  ICNT, TRUST, PONS, NIL and ETHFI. All 32 markets subscribed. BARD had one
  positive public-fee depth snapshot, but no accepted forward curve yet.

These collections are read-only. A future accepted result must use frozen
training parameters on unseen data, at least 30 minutes and 50 valid two-leg
fills per split, both directions, complete terminal liquidation, positive
absolute test profit and positive excess over the same-inventory buy-hold.

## Reproduce

```powershell
npx tsx scripts/research-historical-sweep.ts --out data/backtests/strict-h/historical-sweep.json
npx tsx scripts/backtest-maker-lifecycle.ts --ticks-db data/ticks/strict-e/ws-ticks.sqlite --trades-db data/ticks/strict-e/public-trades.sqlite --maker-venue gateio --hedge-venue bitget --symbol EGL1/USDT --fees gateio=2.97,bitget=2
npx tsx scripts/backtest-triangle-lifecycle.ts --db data/ticks/strict-f/cross-quote.sqlite --metadata data/backtests/dislocation-markets.json --out data/backtests/strict-f/triangle-lifecycle-final.json
npx tsx scripts/backtest-basis-ws.ts --db data/ticks/strict-g/basis.sqlite --bases AKE,ARIA --notional-usd 20 --min-round-trips 50 --out data/backtests/strict-g/basis-lifecycle-final.json
npx tsx scripts/backtest-funding-carry.ts --out-dir data/backtests/strict-h/funding-carry-main-mid --basis-db data/ticks/strict-g/basis.sqlite --basis-bases AKE,ARIA
npx tsx scripts/research-shared-spot-candidates.ts --out data/backtests/strict-h/shared-candidates.json
```

Gate `2.97 bps` and Bitget `2 bps` are historical account-fee assumptions,
not freshly proven private fee receipts. They must not be treated as current
account proof for a live order.

## Executable Replay Corrections - 14:40 UTC+8

The audit found three issues in the taker research replay before accepting any
new coin. These are correctness fixes, not strategy loosening:

- A terminal order below the venue minimum notional was incorrectly booked as
  a fill. For example, one Gate BARD offered at `0.08315 USDT` must remain an
  unsold BARD when the minimum order is `3 USDT`. It may not become cash.
  Strategy and same-inventory buy-hold now share one Decimal liquidation
  ledger; rejected orders do not mutate balances, partial book fills record
  only executed quantity, and every residual makes the result incomplete.
- Reusing an unchanged two-book pair now requires new public buy-aggressor
  trades at the buy venue and sell-aggressor trades at the sell venue. Their
  cumulative base volume must cover the previous simulated consumption on each
  side. One unrelated small trade no longer unlocks both sides.
- Direct replay supports a separate `--trades-db`. A tick-only database does
  not silently supply fictitious cross-symbol public-trade evidence. The pool
  runner creates per-symbol work databases containing only that symbol's books
  and public trades.

Training selection now requires 50 complete two-leg fills, at least 30 minutes,
both directions, non-negative per-venue balances, complete strategy and
buy-hold liquidation, positive strategy liquidation PnL and positive excess
over buy-hold. No selection means no test-set evaluation or parameter retuning.

### Completed fixed-window results

| Evidence                                                                                             | Strict result                                                                                                                                                                                                                                 |
| ---------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `strict-i/ds-forward-strict-70m`: 16 coins, 35-minute training plus 35-minute frozen test boundaries | All 16 rejected during training. No candidate reached 50 fills with two-way positive liquidation. DGAI's highest observed grid count was 9, with an unsold residual; the separate training guard completed 8 fills but is still insufficient. |
| `strict-j/ds-forward-strict-70m`: COAI, CT, ICNT, SKYAI, TRUST and UAI, fixed 70-minute boundaries   | All six rejected during training. The highest observed grid count was ICNT at 5. TRUST had an incomplete liquidation, not a realizable profit.                                                                                                |
| BARD immutable training, 181 sizing combinations with volume-aware duplicate suppression             | 55 combinations had small positive complete-liquidation PnL but all had only 3 fills. None qualified. Best diagnostic was `+0.02753726612 USDT` versus buy-hold `-0.02483299747 USDT`, maximum drawdown `401.2 bps`.                          |
| BARD shared fixed-window replay, `minNet=1 bps`, `clip=5 USDT`, 250 ms                               | Train 15 fills and `-0.0315559564 USDT`; test 15 fills and `-0.4124883992 USDT`. Both durations exceeded 30 minutes and liquidation was complete. This rejects extrapolating the small early positive sample.                                 |

The small positive diagnostic numbers are not accepted return curves. There is
still no qualifying positive frozen-test curve. No live executor, production
allowlist, account balance or transfer was changed.

### Current collection

`strict-k` records RAVE, DTEC, BTC, ETH, ARIA, VELVET, FHE, SKY, JUP, RE, SOPH,
PROMPT, ZBCN, IRYS, FLOCK and BR on Gate and Bitget, using WebSocket books and
public trades. It follows a new public scan of 247 contract-verified shared
markets with a reduced `1,000 USDT` volume floor. RAVE and DTEC showed positive
instantaneous depth estimates, but a one-way dislocation is not a completed
arbitrage. Their train/test boundaries will be fixed only after at least 70
minutes of collection; neither is authorized for live orders.

Reproduce the focused studies:

```powershell
npx tsx scripts/research-dgai-training.ts --min-training-trades 50
npx tsx scripts/research-bard-training.ts --ticks-db data/ticks/strict-j/ws-ticks.sqlite --trades-db data/ticks/strict-j/public-trades.sqlite --out-dir data/backtests/strict-j/bard-training-volume-guard
npx tsx scripts/replay-taker-inventory.ts --db data/ticks/strict-j/ws-ticks.sqlite --trades-db data/ticks/strict-j/public-trades.sqlite --symbol BARD/USDT --market-metadata data/backtests/strict-h/market-metadata.json --train-fraction 0.5 --trade-notional-usd 5 --min-executable-net-bps 1 --out data/backtests/strict-j/bard-shared-fixed-63m.json
```

## Shared Cash And Fixed-Window Corrections - 16:10 UTC+8

Commit `92c3106` adds an auditable multi-symbol portfolio replay and corrects
the single-symbol replay before any new return claim:

- Initial `--initial-base-usd` purchases each venue/symbol inventory from its
  fresh start book. It deducts actual depth-weighted cost and taker fees from
  shared venue cash; insufficient cash, depth, minimum size or start/end book
  freshness fails the segment instead of manufacturing inventory.
- Signals wait `250 ms`, then walk only the real books received by execution
  time. Portfolio cash is shared per venue, base inventory is tracked per
  symbol, and one event can execute at most one two-leg fill. Train, test and
  continuous lifecycle use the same frozen sizing and edge parameters.
- Buy-hold starts from the same post-entry cash and base quantities. Terminal
  liquidation uses the latest book received by `endAt`; residuals remain
  visible and make the result UNKNOWN. Decimal quantities are no longer
  rounded to zero in reports.
- Cash conservation now starts from actual cash after initial purchases and
  equals `initial cash + complete fill cash flows + liquidation proceeds -
liquidation fees`. DGAI's fixed-window train, test and continuous ledgers
  each reconcile to exactly zero difference.
- Explicit snapshot boundaries are passed to the replay engine. Training uses
  `[start, cutoff)` and test uses `[cutoff, end]`. A training-only sub-database
  may use its final in-window book for terminal valuation without generating a
  test signal. Complete sample counts require explicit `partial: false` and
  actual executions in both directions.

Validation after commit `92c3106`: production `npm run typecheck` passed;
`npm test` passed 123 files and 1094 tests. Subsequent fixed-window and
complete-fill checks have targeted tests and strict standalone TypeScript
checks before their final full-suite run.

### Fixed DGAI/BTW technical replay

`cross-market/corrected-dgai-btw-v2.json` uses a common complete-book start at
Unix ms `1796187362000`, 70 minutes, 5 USDT entry budget per venue/symbol,
250 ms and Gate/Bitget `2.97/2 bps`. It has 6 train, 3 test and 7 continuous
fills. Cash conservation is exact, but 0.08 BTW remains below Bitget's minimum
sale notional; all PnL values are therefore UNKNOWN and no test is promoted.

The separate fixed DGAI replay has 9 train and 3 test fills with residuals,
and an 11-fill continuous loss of about `0.035697287 USDT`. It is rejected on
sample count, complete liquidation and continuous return.

### Strict-K completed window

`strict-k/final-fixed-70m-v8/replay-new-candidate-pool.json` evaluates RAVE,
DTEC, BTC, ETH, ARIA, VELVET, FHE, SKY, JUP, RE, SOPH, PROMPT, ZBCN, IRYS,
FLOCK and BR over the pre-registered Unix-ms window
`1796193531772..1796197731772`, split in half. Every coin is rejected in
training; no test is used for selection.

The highest observed train fill counts are only 3 for IRYS and VELVET. JUP has
a one-fill `+0.0519119716 USDT` diagnostic, but it is one-way and far below
50 complete fills. RAVE has a one-fill approximately `858 bps` executable
signal, also one-way and incomplete. Neither is a positive return curve.

### Next real-data enumeration

The DeepSeek public scan examined 261 contract-verified Gate/Bitget groups,
excluding 105 unknown identities, 19 identity conflicts and 216 ambiguous
pairs. It ranks public trade activity, recent minute-gap reversals, executable
20 USDT two-way depth and long-tail volume, rather than just top volume.

The first 16-coin collection is fixed at 10SET, XTER, GWEI, TCOM, GAME2, 2Z,
PROPS, KAIO, AWE, WAI, BGSC, RWA, ERA, POWER, CGN and HTX. It writes separate
`strict-l-capture` WebSocket books and public trades, using 250 ms coalescing
and 20 levels. Both venue subscriptions started without missing markets or
WebSocket errors. A full 70-minute pre-registered replay is required before
claiming any result; public minute gaps are only discovery evidence.

There is still no qualifying positive frozen-test or continuous return curve.

## DeepSeek Research Tooling Review And Strict-L Boundary Lock - 17:20 UTC+8

### Tooling and safety review

The three DeepSeek research CLIs were reviewed as public-data research tools:

- `scripts/ds-k-historical-scan.ts` discovers captured SQLite sources, selects a
  fixed chronological window, walks delayed L2 depth, and emits replay commands.
- `scripts/ds-k-next-pool.ts` enumerates contract-verified Gate/Bitget groups and
  ranks public activity, public trades, depth and long-tail volume for a future
  capture.
- `scripts/ds-l-signal-funnel.ts` replays public L2 books and public trades
  through a delayed two-leg depth, inventory, deduplication and terminal
  liquidation funnel.

None of the three tools places an order, loads private credentials, changes an
executor setting, or authorizes a production allowlist. Public order books,
public trades and public metadata are the only inputs. `ds-k-next-pool` uses
read-only public adapters for discovery, and its generated capture commands are
public-data collectors followed by simulation replay, not live trading.

The review fixed three reproducibility defects:

- Historical discovery now skips databases whose WAL/journal/shared-memory
  sidecars were modified within the active-write window, and records every
  skipped path in the manifest. A source that changes during a read fails
  instead of silently mixing samples.
- `ds-k-next-pool` and `ds-l-signal-funnel` now use SQLite `VACUUM INTO` to
  freeze a singleton snapshot before reading activity/replay data. Concurrent
  capture writes cannot create cross-query sampling drift because all analysis
  queries run against the frozen copy, whose SHA-256 is recorded.
- `ds-l-signal-funnel` accepts `--snapshot-start` and `--snapshot-end`. A
  requested window is rejected unless both venue coverages fully contain it;
  the tool no longer silently substitutes a later or shorter observed window.

Minute-level public price gaps remain discovery evidence only. They are not
private fills, are not executable L2 events, and are never counted as completed
two-leg fills. A fill still requires a delayed executable book, common quantity
constraints, sufficient inventory/cash, both sides, and terminal liquidation.

### DeepSeek historical scan result

The latest timestamped output is
`data/backtests/ds-k-historical/replay-summary.json` and its sibling coverage,
screening and replay files, generated at `2026-12-02T08:53:08.889Z`. This run
covered 35 source pairs, 209 market/venue coverage rows, 2,326,510 valid
WebSocket books and 150,891 usable public-trade rows. It scanned 71 markets.

Four markets passed the training-only screening stage:

| Symbol         | Source              | Accepted probes | Bidirectional ceiling |
| -------------- | ------------------- | --------------: | --------------------: |
| BARD/USDT      | `strict-j/ws-ticks` |             824 |                   431 |
| DGAI/USDT      | `strict-i/ws-ticks` |             278 |                   233 |
| BABYSHARK/USDT | `strict-h/ws-ticks` |             446 |                    97 |
| EGL1/USDT      | `strict-e/ws-ticks` |             142 |                    61 |

All four replay attempts returned `strictPositive=false` with status `UNKNOWN`:

| Symbol         | Train / test / continuous fills | Diagnostic                                                  | Rejection basis                                                          |
| -------------- | ------------------------------: | ----------------------------------------------------------- | ------------------------------------------------------------------------ |
| BARD/USDT      |                    27 / 11 / 39 | complete-liquidation PnL unavailable                        | incomplete liquidation, below 50 fills per split, does not beat buy-hold |
| DGAI/USDT      |                    11 / 13 / 23 | train `-0.0434649793 USDT`; continuous `+0.0645091837 USDT` | incomplete liquidation, test PnL unavailable, below 50 fills per split   |
| BABYSHARK/USDT |                      5 / 7 / 11 | train `+0.1519299044 USDT`; test unavailable                | incomplete liquidation, test/buy-hold unknown, below 50 fills per split  |
| EGL1/USDT      |                       3 / 1 / 3 | test `0` complete directions                                | one-way-only, incomplete liquidation, below 50 fills per split           |

These are diagnostics, not a positive-return curve. The BABYSHARK train number is
an inventory/liquidation diagnostic without a complete test and cannot be
promoted. DGAI's small continuous number is paired with incomplete liquidation
and is not an accepted strategy return.

This historical run is also **not final evidence**: its coverage includes the
then-active `strict-l-capture` source (32 coverage rows and 46,417 WebSocket
books). The old discovery behaviour could therefore sample a database while it
was still being written. The result remains a historical fact, but it must be
rerun with the new active-writer exclusion or the singleton `VACUUM INTO`
snapshot before being used for selection.

### Fixed-window boundary semantics

All timestamps are Unix milliseconds. The outer snapshot bounds are inclusive at
the source-data filter: rows at `startAt` and `endAt` are admitted. With a
positive `trainFraction < 1`:

```text
cutoffAt = startAt + floor((endAt - startAt) * trainFraction)
train    = [startAt, cutoffAt)
test     = [cutoffAt, endAt]
```

The default fraction is `0.5`. The training trigger filter is strict at the
cutoff (`fetchedAt < cutoffAt`); the first test-eligible timestamp is exactly
`cutoffAt`. Terminal liquidation uses the latest book received by `endAt`.
Boundaries are frozen before test evaluation and may not be shifted after seeing
test results.

For a 70-minute split, the inferred half is `cutoffAt = startAt + 2,100,000 ms`.
The exact integer used in a report is the recorded `cutoffAt`, not a rounded
minute mark.

### Strict-K completed window

`data/backtests/strict-k/final-fixed-70m-v8/replay-new-candidate-pool.json`
evaluates ARIA, BR, BTC, DTEC, ETH, FHE, FLOCK, IRYS, JUP, PROMPT, RAVE, RE, SKY,
SOPH, VELVET and ZBCN over the pre-registered window
`1796193531772..1796197731772` (70 minutes), with train-only selection and no
test-set retuning.

All 16 markets are rejected in training. The aggregate is `16 FAIL`, `0
STRICT_POSITIVE_CANDIDATE`, `0 UNKNOWN`, verdict
`NO_STRICT_POSITIVE_RETURN`. Every row reports `NO_ELIGIBLE_TRAIN_RUN`; no frozen
test is used for selection.

The highest observed train fill count is only 3, for IRYS and VELVET. JUP has a
one-fill `+0.0519119716 USDT` diagnostic, but it is one-way and far below 50
complete fills. RAVE has one one-way 5-USDT probe at approximately `857.98 bps`,
but its training PnL is `null` because final Gate books/marks are missing; its
test has no eligible run. None is a return curve.

### Strict-L locked capture

The running `strict-l-capture` collection is locked to 16 quote-currency bases
and 32 Gate/Bitget markets: 10SET, XTER, GWEI, TCOM, GAME2, 2Z, PROPS, KAIO, AWE,
WAI, BGSC, RWA, ERA, POWER, CGN and HTX. The capture command started at
`16:03:06 UTC+8`, runs for `10,800,000 ms` (three hours), uses `250 ms`
coalescing, 20 book levels and two requests per second. Both venue loads report
16 subscriptions with no missing markets, and the current capture log reports
zero WebSocket errors.

The locked 70-minute audit window is:

```text
startAt  = 1796198594109  # 2026-12-02T16:03:14.109+08:00
cutoffAt = 1796200694109  # 2026-12-02T16:38:14.109+08:00
endAt    = 1796202794109  # 2026-12-02T17:13:14.109+08:00
train    = [1796198594109, 1796200694109)
test     = [1796200694109, 1796202794109]
```

The start is anchored to the first frozen early-diagnostic snapshot, not chosen
after observing replay results. At 17:18 UTC+8 the 70-minute wall-clock interval
was complete, but the three-hour capture was still writing (last observed book
`1796203107660`). Therefore the live database must not be read directly for
this audit: use the snapshot path produced by `ds-l-signal-funnel`, or wait
until the writer closes. No strict-l replay or positive-return claim has been
made from this window.

The `16:10 UTC+8` early diagnostic covered only about 6.6 minutes and marked all
16 coins `FAIL`/diagnostic-only. It is useful as a provenance anchor for the
start bound, never as the full-window result.

### Number reconciliation and old-engine status

Historical numbers are retained rather than erased, with their basis or
supersession noted:

- The older `247 contract-verified` scan mentioned in `### Current collection`
  is superseded by the later next-pool enumeration: 261 contract-verified
  groups, 105 unknown identities, 19 identity conflicts and 216 ambiguous pairs.
  Basis: `data/backtests/strict-k-next-pool/next-pool.json`, generated
  `2026-12-02T15:58:03 UTC+8`.
- That enumeration produced 24 recommended bases and 8 reserves. The first 16
  recommended bases are the `strict-l-capture` target set above; TNSR, DBR, CYS,
  ZK, IN, SWELL, TWT and WIN remain reserve and are not part of the locked
  capture window.
- The `37 WS databases / 955,035 books / 45 replay runs` row in `## Completed
Checks` is a separate earlier shared-coin sweep. It is preserved as history,
  not merged with the new 35-source / 2,326,510-book / 71-market DS-K run.
  The scopes and engine revisions differ, so the numbers must not be compared as
  if they came from one dataset.
- The strict-k v8 result above is the current fixed-window evidence. The older
  `final-fixed-70m` and earlier grid outputs remain historical and must not
  override v8.

All replays created before the current cash-conservation, common-quantity,
fixed-boundary and complete-liquidation engine need rechecking with the current
engine. This includes historical rows in `## Completed Checks`, the earlier
BARD/DGAI/BTW diagnostics and any one-leg cash-flow or inventory-mark number.
Those old results are not erased; they are downgraded to historical evidence
until rerun under the current engine. A positive one-leg cash flow, an
unliquidated inventory mark or a public minute-gap reversal is not profit.

### Audit key risks

- Active-writer sampling: replaying a WAL database while capture continues can
  change coverage, terminal books and trade availability between queries. Use a
  singleton snapshot and record its hash.
- Discovery versus execution: minute price gaps, public trade counts and BBO
  snapshots are ranking evidence. They are not fills; only delayed executable
  L2 depth with constraints, inventory and liquidation can count.
- One-way dislocation: a large executable probe on one side is not a completed
  round trip. Residual inventory can invalidate otherwise positive marks.
- Public-data limits: there is no private fill, queue position, latency
  distribution or exchange FOK response in these studies.
- Fee provenance: Gate `2.97 bps` and Bitget `2 bps` are research assumptions,
  not fresh private fee receipts. Precision and minimum notionals come from
  public metadata.
- Identity and coverage: unresolved contracts, missing aliases, stale metadata
  and partial capture windows fail closed; they are not silently repaired.
- Pre-registration: boundaries and selection rules must be frozen before test
  inspection. Post-hoc window shrinking or grid retuning invalidates the test.
- Status semantics: `STRUCTURAL_PASS`, `SCREEN_PASS` and other funnel-stage
  labels, plus diagnostic PnL, are not positive-return claims. The current claim
  remains `NO_STRICT_POSITIVE_RETURN`.

### Reproduce the corrected checks

```powershell
npx vitest run scripts/tests/ds-k-historical-scan.test.ts scripts/tests/ds-k-next-pool.test.ts scripts/tests/ds-l-signal-funnel.test.ts
npx tsx scripts/ds-l-signal-funnel.ts --datasets strict-l-capture --snapshot-start 1796198594109 --snapshot-end 1796202794109 --out data/backtests/strict-l-capture/fixed-70m-v1
```

The DS-L command above is the corrected fixed-window invocation pattern. It
creates a `VACUUM INTO` snapshot under the configured snapshot directory and
will not count minute gaps as fills. It is not a claim that the command has
already produced a qualifying result.
