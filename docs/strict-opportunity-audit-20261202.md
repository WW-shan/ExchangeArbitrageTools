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
