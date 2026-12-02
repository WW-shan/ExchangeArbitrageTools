# Strict Opportunity Expansion - 2026-12-02

## Outcome

No strategy has produced an accepted positive-return curve under the strict
conditions. `strictPass=false` for all completed experiments. No live order,
executor parameter, whitelist, account transfer or private endpoint was used.

This is a research-only continuation, not evidence that a profitable strategy
exists. Positive cash flow, a temporary spread, or unrealized inventory marked
at mid price is not accepted as realized net profit.

## New Evidence

| Path                     | Data and constraints                                                                                                                     | Frozen test result                                                                            | Decision                                                                                     |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| EGL1 Gate/Bitget taker   | 34,422 historical WS books, 250 ms execution delay, actual execution-side depth dedupe, public 20/10 bps, 5 USDT per-venue cash and base | Continuous 11 trades, `-0.1856543368 USDT`; test 1 trade, `-0.2602426464 USDT`                | Reject: negative terminal net and insufficient two-way test fills                            |
| CUDIS Gate/Bitget taker  | 18,251 historical WS books, same strict taker mechanics                                                                                  | Continuous 15 trades, `-2.8160097396 USDT`; test `-0.2750489292 USDT`                         | Reject: positive cash-flow observations did not survive terminal inventory valuation         |
| WLFI/JCT/HOLD maker      | Public-trade-driven conservative queue, actual hedging latency, non-negative inventory                                                   | No qualifying two-way sample; HOLD had `UNKNOWN` buy-hold and incomplete liquidation          | Reject; never use mid-marked residual profit as a return curve                               |
| Same-venue funding carry | 40 Gate/Bitget datasets, real funding settlements, hourly spot/mark candles, public taker fees and explicit slippage                     | 7 train-selected symbols, 15 test trades, `-31.5628041207 bps`, 4 model liquidations          | Reject: funding revenue `+1.5624128995 USDT` did not cover fees and basis/liquidation losses |
| Broader funding grid     | Same 40 datasets; trailing funding only; chronological training selection                                                                | 10 selected symbols, test `-1.9324750458 USDT`; some positive subsets have model liquidations | Reject; no test-set selection or promotion of isolated positive curves                       |
| Same-venue triangles     | 10 actual Gate spot symbols, three-leg depth and sequential 250 ms delay, real precision/minimum constraints                             | No positive signal at 20 bps/leg; zero-fee diagnostic also negative                           | Reject current sample; do not fabricate cross-quote books                                    |

Data and curves remain in ignored `data/backtests/` and `data/ticks/` paths.
They are not committed as trading evidence or account records.

## Acceptance Still Required

- [x] Historical books are actually present; no synthetic cross pair.
- [x] Taker execution uses as-of books after the fixed 250 ms delay.
- [x] Taker execution-side liquidity is not repeatedly reused without new
      relevant activity.
- [x] Terminal liquidation and same-inventory buy-hold remain mandatory.
- [x] Missing evidence remains `UNKNOWN`, never zero.
- [x] Funding uses actual historical settlement records, not an annualized
      snapshot treated as guaranteed profit.
- [ ] At least 50 valid two-leg fills in both training and test.
- [ ] Both execution directions observed in training and test.
- [ ] Test absolute positive net return and positive excess over buy-hold.
- [ ] No unknown inventory valuation or execution result.
- [ ] Current private fees and real order constraints proven before live use.
- [ ] Forward-only validation of any selected strategy on newly captured data.

## New Research Data Collection

Three read-only WebSocket collectors are running with independent databases:

- `data/ticks/strict-e/`: EGL1/CUDIS Gate and Bitget order books plus public
  trades, two-hour target window.
- `data/ticks/strict-f/cross-quote.sqlite`: Gate ETH/BTC plus selected
  KLV/RBC/CSPR/GT cross-quote triangles, with all three real legs.
- `data/ticks/strict-g/basis.sqlite`: Gate AKE and ARIA spot/perpetual books.
  CCXT Pro is used directly here because the generic adapter normalizes both
  instruments to the same `/USDT` key. The collector preserves the full CCXT
  symbol and market type separately.

These are forward-looking samples, not additional evidence for the historical
curves above. Empty public-trade streams remain evidence of insufficient
observable activity, not a reason to assume fills.

## Reproducibility Fixes

- `loadMakerQueueData` accepts historical book-only databases while leaving
  public-trade provenance empty. This permits taker inventory research but
  cannot make a maker fill eligible.
- Funding reports use the latest common dataset end rather than `Date.now()`
  for the test split. A separate report directory is supported. Two repeated
  runs produced identical hashes for the curve, symbol results and trades.
- The funding collector clamps Gate requests to the 180-day exchange limit
  and preserves partial coverage warnings.
- The multi-quote inventory scanner reads ordered timestamps once and uses
  in-memory binary search rather than issuing a new SQL query per time bucket.

## Reproduce

```powershell
npx tsx scripts/replay-taker-inventory.ts --db data/ticks/egl1-ws-ticks.sqlite --venues gateio,bitget --symbol EGL1/USDT --fees gateio=20,bitget=10 --initial-usdt 5 --initial-base-usd 5 --trade-notional-usd 5 --out data/backtests/strict-e/egl1-public-taker-5.json
npx tsx scripts/strict-c-backtest.ts --data-dir data/backtests/strict-c-expanded --report-dir data/backtests/strict-c-expanded --venues gateio,bitget
npx tsx scripts/strict-c-funding-variants.ts --data-dir data/backtests/strict-c-expanded --out data/backtests/strict-c-expanded/variants.json
npx tsx scripts/strict-b-inventory.ts --out .audit-tmp/strict-b.json
npx tsx scripts/backtest-triangle-ws.ts --db data/ticks/strict-f/cross-quote.sqlite --metadata data/backtests/dislocation-markets.json --notional-usd 10 --out data/backtests/strict-f/triangle-discovery.json
```

The triangle tool is discovery-only until it has terminal-inventory accounting
and partial-leg failure treatment. The funding tool is hourly-candle research
only until synchronized executable books, current private fees, margin rules,
and sufficient forward samples are available.
