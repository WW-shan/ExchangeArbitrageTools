# Strict Inventory Replay Audit - 2026-12-02

## Decision

No accepted positive-return curve exists yet. `strictReady=false` and `strictPositiveReturn=false`. No live executor, whitelist, or order sizing was changed.

## Completed WLFI Replay

`scripts/replay-taker-inventory.ts` uses the complete independent Gate/Bitget sample: 41,934 valid websocket books and 2,916 public trades over 2.5 hours. Capture: `data/backtests/long-independent-20261202-2h/capture-session.json`.

- Uses only as-of books plus 250 ms execution delay; walks both legs through depth and charges taker fees.
- Assumes 5 USDT cash plus a 5 USDT taker-built base position per venue, paying initial-build fees without future marks.
- Maintains non-negative cash/base balances on a continuous, single-inventory full-sample path. Independent train/test reset PnLs are not presented as a continuous curve.
- Includes terminal liquidation and same-inventory buy-hold. Gate `2.97 bps` and Bitget `2 bps` remain assumptions, not newly verified current private fee evidence.

Reproduce:

```powershell
npx tsx scripts/replay-taker-inventory.ts --out data/backtests/long-independent-20261202-2h/taker-inventory-supervisor-v3.json
```

| Run        | Trades | Liquidation PnL (USDT) | Same-inventory buy-hold | Relative result |
| ---------- | -----: | ---------------------: | ----------------------: | --------------: |
| Train      |      1 |          -0.1132917989 |           -0.0899806431 |   -0.0233111558 |
| Test       |      1 |          +0.0126360845 |           +0.0326353009 |   -0.0199992164 |
| Continuous |      1 |          -0.0521004498 |           -0.0253932556 |   -0.0267071942 |

The isolated positive test number is not accepted: it loses to buy-hold and has one trade. JSON plus continuous/split CSV curves are saved under `data/backtests/long-independent-20261202-2h/`. The agent also saved `data/backtests/taker-inventory-wlfi-20261202-2h-v3.json`.

## Root Cause

| Direction             | Net-positive probes | Mean executable net bps |
| --------------------- | ------------------: | ----------------------: |
| Gate buy, Bitget sell |              40,508 |          +23.1816313367 |
| Bitget buy, Gate sell |                   0 |          -73.8170734955 |

The first 5 USDT trade exhausts Gate cash and Bitget base inventory. There is no positive reverse trade to restore either balance. A second DeepSeek agent independently recomputed this from SQLite. Repeated book observations are not independent arbitrage episodes.

Bitget WLFI deposits were recorded disabled and Gate withdrawal fee evidence is incomplete. Transfer recovery cannot be assumed. The agent's exploratory closed-loop diagnostic found no positive out-of-sample round trip; that is not itself a strategy validation. Current account fees must be checked before using discounted fee assumptions.

## Candidate Work In Progress

Fresh public scans: `data/backtests/strict-discovery-20261202-0700.json` and `data/backtests/strict-gate-bitget-discovery-20261202-0705.json`. They are single public-depth observations, not realized profits. Historical checks rejected BLUAI and HOLD as permanent dislocations without true reverse exits.

A bounded sample covers BABYSHARK and WARD on Gate/Bitget. ACN was excluded because Gate uses `ACN1/USDT` while the generic CLI requested `ACN/USDT`; no unverified symbol substitution was made.

```powershell
npx tsx scripts/capture-ws-ticks.ts --venues gateio,bitget --bases BABYSHARK,WARD --duration-ms 900000 --coalesce-ms 250 --depth 20 --rps 2 --db data/ticks/rotation-candidates-20261202/ws-long.sqlite --proxy socks5://127.0.0.1:10808
npx tsx scripts/capture-public-trades.ts --venues gateio,bitget --bases BABYSHARK,WARD --duration-ms 900000 --db data/ticks/rotation-candidates-20261202/trades-long.sqlite --proxy socks5://127.0.0.1:10808
```

The sample is not yet a validation set. Both candidates currently have negative reverse net edge. WARD's Bitget minimum withdrawal is 3858.024691 WARD and fee 77.160494 WARD, roughly 2.5 times the 5 USDT probe paper profit. BABYSHARK's 5 USDT amount is below the stated minimum withdrawal and its fee also exceeds probe profit. Reverse-route fee fields are UNKNOWN, not zero.

`transferable` means shared enabled chain flags only. It does not prove affordable fees, sufficient withdrawal size, credited settlement, account permission, or a profitable reverse spread.

## Acceptance Checklist

- [x] Synchronized delayed public-book execution without future books.
- [x] Both-leg depth and taker fees.
- [x] Non-negative cash/base balances in the inventory replay.
- [x] Continuous full-sample inventory path and terminal liquidation.
- [x] Same-inventory buy-hold comparison.
- [x] Explicit sample and UNKNOWN rejection.
- [ ] Sufficient non-overlapping two-way executions in train and test.
- [ ] Independently selected candidates with usable inventory recovery paths.
- [ ] Current account-specific fees for newly added venues.
- [ ] Strict positive out-of-sample liquidation return beating same-inventory buy-hold.
- [ ] Private fill evidence before treating simulated maker fills as realizable profit.

Shared-queue event-driven research now constrains cash and base, but its full equity and sample gates still fail. Its positive subtotals are excluded from accepted returns.

## Follow-up: Funded Shared Queue Ledger

Commits `c833f7c` and `1376c83` allow independent same-pair captures and prevent simulated queue fills from spending unavailable cash or base. Shared public-trade volume is allocated once, and same-timestamp allocations are deterministic. Inventory-reduced fills retain their residual position and UNKNOWN hedge evidence.

Validation: 107 test files / 938 tests passed; `npm run typecheck` passed. These are accounting checks, not evidence of a profitable strategy.

`data/backtests/long-independent-20261202-2h/event-driven-inventory-final.json` remains `INSUFFICIENT_DATA`, `strictReady=false`, `strictPositiveReturn=false`. Risk-averse train has three fills and net `-0.0017236131`; test has one fill and incomplete terminal valuation. KuCoin fees and some terminal marks are UNKNOWN. No borrowing is now allowed by the funded ledger.

The separate WLFI-only event replay is also not profitable: its train subtotal is positive (`0.0072461519`) but its full terminal NAV PnL is `-0.0246223970`, and test is UNKNOWN. Partial-order cash flows must not replace full portfolio equity. Four-market results divide 10 USDT among four venue-symbol inventories and are not aligned to a single-coin live account.

The generic two-CLI capture finished with 5,164 valid books and 70 public trades, zero book errors, zero unknown aggressors, and zero missing exchange timestamps. The native same-pair multi-asset capture is now running and writing independent per-asset databases. Mid-run inventory taker checks are not accepted results: BABYSHARK continuous PnL is `-0.1840083918` and WARD is `-0.0455364477`, both with one trade and worse than buy-hold. Final capture results must be recomputed after the complete window.

## Final Native Candidate Replays

The native 15-minute same-pair capture completed without book errors:

- BABYSHARK: 1,867 valid books and 76 public trades.
- WARD: 4,144 valid books and 13 public trades.
- Both asset contracts were independently verified on Gate and Bitget using `data/backtests/rotation-native-20261202/market-metadata.json`.

Final taker inventory results:

| Candidate | Continuous trades | Continuous PnL (USDT) |      Buy-hold |      Test PnL | Strict result |
| --------- | ----------------: | --------------------: | ------------: | ------------: | ------------- |
| BABYSHARK |                 1 |         -0.0699139560 | -0.0721875515 | -0.1990221124 | REJECT        |
| WARD      |                 1 |         -0.0687374645 | -0.0436748542 | -0.0727038594 | REJECT        |

Reports: `data/backtests/rotation-native-20261202/babyshark-final.json` and `data/backtests/rotation-native-20261202/ward-final.json`.

Both have only one direction with positive executable probes and no positive reverse execution. The first trade exhausts the cash/inventory needed for another same-direction trade. Both tests lose money and underperform same-inventory buy-hold; neither supplies sufficient duration or two-way sample evidence. They are rejected for a pure taker inventory-rotation strategy, not promoted to live trading.

Next research priority is candidate discovery and actual inventory recovery, not relaxing these thresholds. A high displayed spread is not enough: require a funded exit, affordable and available recovery, and repeatable out-of-sample equity growth.

## Multi-asset Enumeration And Correctness Recheck

The first 15-minute three-venue discovery sample contains 12 identities. Independent enumeration with chronological train selection and frozen test evaluation did not produce an accepted curve. The scan covered ENA, PEPE, TRUMP, IDOL, JCT, KII, USELESS, BTC, ETH, LINK, UNI and BTW. Repeated positive snapshots were not counted as independent episodes.

- `.audit-tmp/scan-all-two-way.json` records 40 directed pairs in each fee regime. Public CCXT fees produce zero positive 5 USDT direction samples. The account-fee assumption has 173 positive samples, but no qualified two-way candidate.
- TRUMP is `NOT_CLOSABLE_REVERSE_DELAY`: its isolated reverse quote disappeared within 384 ms. An executable decision quote is not a fill after the 250 ms execution delay.
- BTW has 119 positive forward observations and zero positive reverse observations in the sampled direction. Its final native replay loses `-0.0985553 USDT` and underperforms same-inventory buy-hold. Do not repeat its parameter grid.
- BTC/ETH taker and public-trade-driven conservative maker simulations have no training fills and negative terminal liquidation values. `.audit-tmp/enum-btc-eth.json` records 36 configuration/mode results and zero positive-after-all-cost configurations.
- Gate `2.97 bps` and Bitget `2 bps` remain historical account-fee assumptions. KuCoin `30 bps` is a public fallback assumption. Neither is current private fee evidence.

The independent replay audit found two correctness errors that invalidate parts of the earlier experimental reports: cash could become negative by a Decimal rounding ulp at high public fees, and some clipped trades were accepted using a signal/probe net rather than their actual delayed execution net. One unchanged book pair could also generate multiple simulated fills.

Commit `aea4098` adds fee-inclusive buy budgets, hard budget walking, actual post-fee execution-net validation, and content-aware duplicate rejection. An unchanged pair can only be revisited after changed book content or new relevant public-trade evidence; public trade amount is not treated as our fill volume.

| Corrected replay              | Test trades | Test PnL (USDT) | Same-inventory buy-hold | Continuous PnL | Decision                                           |
| ----------------------------- | ----------: | --------------: | ----------------------: | -------------: | -------------------------------------------------- |
| BTW, public fees              |           1 |   +0.0232257449 |           +0.0291198664 |  -0.0256026848 | REJECT                                             |
| TRUMP, account-fee assumption |           4 |   -0.0251388329 |           -0.0403459483 |  +0.1397930732 | REJECT: test negative, insufficient two-way sample |
| TRUMP, public fees            |           1 |   -0.0429294924 |           -0.0552033277 |  +0.1155426048 | REJECT: test negative, insufficient two-way sample |

The positive continuous TRUMP paths contain directional price exposure and do not pass the frozen-test, sample-duration, trade-count or two-way inventory requirements. They are not accepted arbitrage profits.

The three-venue path audit in `.audit-tmp/ds-group-g.json` also remains `NOT_STRICT_PASS`. No funded three-venue inventory cycle passed training. Transfer arrival times, some fees and withdrawal minima are UNKNOWN; no transfer or live order was submitted.

### Expanded Candidate Capture

An eight-venue public scan verified 663 contract groups but displayed extreme one-way dislocations. These are not accepted opportunities. WEEX TAI, for example, had a ticker timestamp 15 minutes older than its local capture time; contract equality alone does not prove a tradeable synchronized exit.

The stricter five-venue prescan (`data/backtests/multivenue-strict-prescreen-20261202-0850.json`) used fresh tickers, price ratio <=1.5, gross divergence <=500 bps and full L2 at 3/5 USDT. It identified ACE, SENSO, ART, RIZ, POLS, SQR, DTEC, MAT, KAIO and AIN for research only. Early probes remain predominantly one-way, including ACE and ANTFUN. A sustained positive quote without a reverse exit is not a cycle.

Public captures in progress:

- `data/backtests/two-way/new-candidates-2h-20261202.sqlite`: ACE, SENSO, ART, RIZ, POLS, SQR, DTEC, MAT, KAIO, AIN, SIREN, ANTFUN.
- `data/backtests/two-way/ds-group-l-2h.sqlite`: XCX, BLUAI, CUDIS, O, CHIP, SLC.

The original `discovery-2h-20261202.sqlite` is an interrupted sample, not a completed two-hour validation. Its integrity check is `ok`, but its session has no normal end marker. A high-frequency redirected logging failure stopped the process. The capture CLI now suppresses per-trade console output and logs 30-second aggregate health. A later 90-second run still recorded book-path `disk I/O error` events; those gaps remain visible and require root-cause validation before treating any new capture as continuous.

No live whitelist, order sizing, executor configuration or private account setting was changed by this research.

### Long-history Supplement And Dislocation Rejection

`.audit-tmp/ds-group-n.json` consolidates 72 corrected replays across AEON, IR, KAT, KNC, LIGHT and RLS. All have more than 30 minutes per split, zero replay errors and non-negative balances, but none has 50 qualifying fills in both splits and a positive test curve. LIGHT has 45 training fills and seven test fills with both directions, yet its test loses `-0.48613867 USDT`; this is not fixed by increasing trade count. IR has both directions but loses `-0.2031796465 USDT` on frozen test. See `data/backtests/ds-group-n/README.md`.

Some experimental grids include notionals below Gate's 3 USDT minimum, so they are diagnostics only. Current account fee evidence still needs to be refreshed before any candidate is promoted.

The MEXC/WEEX raw-data audit in `data/backtests/ds-group-j/summary.md` rejects the extreme TAI, PYR, ACE, SIREN and ANTFUN dislocations. They combine one-way pricing with closed deposits/withdrawals or stale public execution. MEXC currency/contract metadata requires authentication in this integration, so its identities remain UNKNOWN rather than symbol-matched.

Recent public X research was read with Agent Reach. `@zx_hey`'s recent posts discuss linked assets and avoiding losses but do not provide a validated cross-venue strategy. A recent `quant_arb` discussion supports researching maker on the illiquid leg, taker on the liquid hedge, and global inventory accounting. That is a hypothesis to test with real queue evidence, not proof of profit.

### Capture Resource Failure And Resolution

Windows resource-exhaustion events coincided with SQLite `errcode=266` (`SQLITE_IOERR_READ`) and redirected stdout failures. Several old `--duration-ms 0` capture processes and new replay processes were active together. This was a host virtual-memory failure, not evidence of a strategy or a corrupt schema. Old candidate captures and the newly stopped one-way pools retain their databases but are incomplete sessions.

The capture research path now records SQL/error/memory context, suppresses per-trade console spam, stops on a failed book write, and persists `COMPLETED` or `DEGRADED` session state. A final isolated 90-second Gate/Bitget run wrote 4,454 books and 168 public trades, returned `integrity_check=ok`, and completed normally with zero write failures. Verification: 26 related tests and production typecheck passed.

### Final Inventory Attribution And Bounded WEEX Sample

IR remains rejected after independent per-trade accounting (`.audit-tmp/ds-group-r.json`). Seven frozen-test trades contribute `+0.0158058165 USDT` cash flow, but the constant total base inventory loses `-0.2189854630 USDT` through terminal liquidation. Net test PnL is `-0.2031796465 USDT`. Every trade has identical base quantity on both legs; the loss is inventory beta, not an unmatched leg. It must not be presented as a profitable arbitrage curve.

The IR audit also identified a reuse loophole: a non-executable side change could refresh the previous whole-book pair key. Commit `5dd101d` changes replay identity to the actual buy-side asks and sell-side bids, with public-trade freshness evidence preserved. The real IR rerun rejects more stale reuse while preserving the reported terminal PnL; strict failure is unchanged.

Commit `5dd101d` also separates stale ticker metadata from live-book freshness. Explicit research bases may retain stale ticker metadata with warnings and `autoExecutionEligible=false`; default discovery and production execution do not inherit that relaxation. Per-observation book age, pair skew and exchange timestamps remain enforced.

The resulting honest 15-minute CTR/ARTX/COLLECT sample is `.audit-tmp/ds-group-q.json` and `data/backtests/two-way/ds-group-q.sqlite`: 7,040 books, `integrity_check=ok`, and a normally completed session. All three identities are one-way with zero direction crossings. WEEX public-trade evidence remains UNKNOWN for these markets. No candidate was promoted.

The conservative maker/taker run (`.audit-tmp/ds-group-o.json`) is also `NO_STRICT_PASS`. TRUMP's selected maker path has zero fills. A separate DTEC grid order had one partial queue fill, but its synchronized hedge and terminal valuation are UNKNOWN; its marked residual inventory is not realized profit. No maker curve is accepted.
