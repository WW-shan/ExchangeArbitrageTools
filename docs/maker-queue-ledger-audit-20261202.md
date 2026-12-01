# Maker Queue Ledger Audit - 2026-12-02

Research-only audit of the fixed active-replay input. No private API, no order placement, no new capture, and no threshold changes. The overall status remains `INSUFFICIENT_DATA`; `strictReady=false`. Nothing in this document is a strict-positive or live-trading claim.

## Fixed inputs

- Baseline report: `data/backtests/active-replay-20261202/analysis-report-verified.json`
- Post-fix report: `data/backtests/active-replay-20261202/analysis-report-ledger-audit.json`
- Audit comparison: `data/backtests/active-replay-20261202/ledger-audit-report.json`
- Market metadata: `data/backtests/active-replay-20261202/active-replay-markets-ledger-audit.json`
- Ticks: `data/ticks/active-replay-final-20261202/active-replay-wlfi-20261202.sqlite` and `active-replay-jct-20261202.sqlite`
- Strategy: 30s order interval, 30s TTL, 5 USDT notional, 5 bps minimum signal, risk-averse queue model plus touch-fill diagnostic model, shared 10 USDT portfolio capital.
- Windows: train `1796145467228..1796146941242`; test `1796146941243..1796147572963`.

## Root cause of the two risk_averse UNKNOWNs

Both orders are WLFI forward orders: Gate maker buy, Bitget reference hedge. Both fills are in the middle of the train window, not at a split boundary.

| Order                                              |     Placed at |     Filled at | Last Bitget reference at/before fill | Age at fill | Next Bitget reference   | Delta after fill |
| -------------------------------------------------- | ------------: | ------------: | ------------------------------------ | ----------: | ----------------------- | ---------------: |
| `two_leg:train:gateio:WLFI-USDT:buy:1796145619992` | 1796145619992 | 1796145626441 | id 946 @ 1796145623648               |     2793 ms | id 958 @ 1796145626451  |           +10 ms |
| `two_leg:train:gateio:WLFI-USDT:buy:1796145711822` | 1796145711822 | 1796145734359 | id 1590 @ 1796145732071              |     2288 ms | id 1599 @ 1796145734457 |           +98 ms |

`maxReferenceAgeMs` is 2000 ms. At each fill the most recent synchronized Bitget L2 book was already older than 2 seconds, so the hedge could not be priced causally. The next book arrives 10 ms and 98 ms after the fill.

- The first fill is 159.213 seconds after train start and 21.9 minutes before train end.
- The second fill is 267.131 seconds after train start and 20.1 minutes before train end.
- This is not a train/test boundary cut and not an event-gap filter artifact. It is a real reference-stream L2 gap at the fill instant.
- Using the next book would require a post-fill future book under the current zero-latency hedge model. The audit therefore keeps both orders `UNKNOWN` with reason `hedge_unknown:missing_synchronized_reference_l2`.
- A separate future experiment could model explicit hedge latency (for example, hedge at `fillAt + N ms` using only books received by then), but that would be a new execution model, not a repair of this result.

## Buy-hold definition

The split benchmark is now a **same-ending-inventory split-end liquidation** benchmark, not a sum of per-order 60-second markouts.

1. Inventory starts flat at zero for every split. No base is borrowed and no base is assumed to be pre-held.
2. For every fill, signed net base change is `maker fill quantity - hedge filled quantity` for a maker buy, and `hedge filled quantity - maker fill quantity` for a maker sell.
3. Cost basis is weighted-average and includes the actual maker and hedge fees.
4. `cashDeltaUsd` tracks the actual maker and hedge cash flows and fees. `cashBalanceUsd = initialCapitalUsd + cashDeltaUsd`.
5. At split end, each non-zero position is marked with the latest **as-of** book at or before split end, with a maximum book age of 2000 ms. A long position uses the best bid; a short position uses the best ask.
6. `buyHoldPnlUsd = sum(inventory market value at split end - inventory cost basis)`. It measures the unrealized PnL of holding the same ending inventory to split end.
7. `terminalNetPnlUsd = realizedPnlUsd + unrealizedPnlUsd`, where `realizedPnlUsd = cashDeltaUsd + inventoryCostBasisUsd`.
8. Reconciliation: `finalEquityUsd = initialCapitalUsd + terminalNetPnlUsd = cashBalanceUsd + inventoryValueUsd`.
9. Per-order 60-second markouts remain diagnostic. A missing per-order 60-second mark no longer forces the split buy-hold benchmark to `null`.
10. No borrowing and no future data: negative base inventory becomes `negative_inventory_requires_borrow`; negative cash becomes `negative_cash_requires_borrow`; a missing split-end as-of book becomes `missing_end_asof_book_for_inventory`.

## Before/after: risk_averse (primary)

| Split | Orders | Fills |         Net PnL | Buy-hold before (per-order 60s diagnostic) | Buy-hold after (same ending inventory) |     Net vs hold | UNKNOWN |
| ----- | -----: | ----: | --------------: | -----------------------------------------: | -------------------------------------: | --------------: | ------: |
| train |     50 |    30 |          `null` |                                `-0.033145` |                            `-0.098940` |          `null` |  2 -> 2 |
| test  |     17 |     8 | `0.06358245905` |                                     `null` |                                    `0` | `0.06358245905` |  0 -> 0 |

The train buy-hold change is a definition change, not a market result: the old number was a known per-order 60-second sum, while the new number values the 660 WLFI residual inventory at the train-end Gate bid. The two `UNKNOWN` orders are unchanged. Orders and fills are unchanged, so net PnL is unchanged.

Train reconciliation (complete cash plus inventory view):

- Initial capital: `10`
- Cash delta: `-9.70435445517`
- Cash balance: `0.29564554483`
- Inventory: `660 WLFI`, cost basis `9.98574`, train-end Gate bid `0.01498`, value `9.8868`
- Realized PnL: `0.28138554483`
- Unrealized PnL: `-0.09894`
- Terminal net PnL: `0.18244554483`
- Final equity: `10.18244554483`
- `reconciles: true`

`netPnlUsd` remains `null` because the two hedge legs are genuinely missing. `terminalNetPnlUsd=0.18244554483` is a complete cash-plus-residual-inventory equity view to split end; it is not a substitute for the unknown hedge execution PnL and must not be reported as the strategy's realized hedge result.

Test has no ending inventory, so same-inventory buy-hold is `0` and `netVsBuyHoldUsd=0.06358245905`. This remains a research-only observed value: the train/test durations are below the 30-minute thresholds and the fill samples are below the configured minimums.

## Shared capital check

`applySharedCapitalConstraints` is called once per model/split over the combined forward and reverse directional ledgers, using a single `portfolioCapitalUsd=10`. The report records `capital.capitalUsd=10` for every split and model. Peak concurrent notional is `9.9994944 USDT` in train and `4.99998 USDT` in test, so directions are not given independent capital and no per-direction capital inflation occurs.

## Before/after: touch_fill (secondary, honesty check)

| Split | Orders | Fills |         Net PnL | Buy-hold before |                                Buy-hold after | UNKNOWN |
| ----- | -----: | ----: | --------------: | --------------: | --------------------------------------------: | ------: |
| train |     50 |    34 |          `null` |      `-0.05391` |      `null` (`negative_cash_requires_borrow`) |  4 -> 4 |
| test  |     17 |     9 | `0.07113152501` |          `null` | `null` (`negative_inventory_requires_borrow`) |  0 -> 0 |

Touch-fill train accumulates four unhedged WLFI buys: `1319` base at cost `19.97945 USDT` against `10 USDT` initial capital. The pre-check cash balance would be `-9.68529288971 USDT`; assuming financing would violate the no-borrowing rule. The benchmark is therefore `UNKNOWN`, not a positive equity number.

Touch-fill test leaves a `-0.88 WLFI` position on Bitget (`minimumBaseQuantity=-0.88`, average entry `0.01502`). A sell-first short requires pre-held inventory; without it the position cannot be executed, so the benchmark is `UNKNOWN` with `negative_inventory_requires_borrow`.

## Invariants checked

- `finalEquityUsd = initialCapitalUsd + realizedPnlUsd + unrealizedPnlUsd`.
- `cashBalanceUsd = initialCapitalUsd + cashDeltaUsd`.
- `finalEquityUsd = cashBalanceUsd + inventoryValueUsd` when the benchmark is `OK`.
- Split-end marks use only books with `availableAt <= split end`; no future book is used.
- Missing hedge books are never filled with zero or with a post-fill book.
- Negative base inventory and negative cash are `UNKNOWN`, never silently financed.
- Per-order 60-second markout gaps no longer null the complete split benchmark.

## Commands and validation

```powershell
npx tsx scripts/analyze-active-replay.ts `
  --selection data/backtests/active-replay-20261202/selection.json `
  --db-dir data/ticks/active-replay-final-20261202 `
  --capture-manifest data/backtests/active-replay-20261202/capture-session-final.json `
  --account-fee-evidence data/backtests/wlfi-maker-queue-20261202/wlfi-markets.json `
  --metadata-out data/backtests/active-replay-20261202/active-replay-markets-ledger-audit.json `
  --out data/backtests/active-replay-20261202/analysis-report-ledger-audit.json `
  --proxy socks5://127.0.0.1:10808
```

- `npx vitest run scripts/tests/maker-queue.test.ts --reporter=dot`: 17/17 passed.
- `npm run typecheck`: passed.
- Prettier: passed.
- Analyzer exit code: 0.

## Conclusion

The two risk_averse train UNKNOWNs are real mid-window Bitget reference L2 gaps and remain UNKNOWN. The risk_averse buy-hold is now defined and reconciled for both splits: train `-0.098940` with `660 WLFI` residual inventory, test `0` with zero ending inventory. Orders, fills and net PnL are unchanged by the fix. The result is still `INSUFFICIENT_DATA` and research-only; the test value `+0.06358245905` is not a strict-positive or live-trading conclusion.
