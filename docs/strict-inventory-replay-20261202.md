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
