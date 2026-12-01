# Maker-Queue Replay Research — 2026-12-01

## Scope and safety

This is a public-data, read-only research replay. It never calls private endpoints and never
places orders. Maker fills are counterfactual: the public tape does not identify our order, so
every fill model is an estimate rather than an observed account fill.

The implementation is limited to:

- `scripts/lib/maker-queue.ts`
- `scripts/backtest-maker-queue.ts`
- `scripts/tests/maker-queue.test.ts`
- `docs/maker-queue-research-20261201.md`

## Inputs inspected

Live capture files at the time of the recorded run:

- `data/ticks/candidate-pool-ws-ticks.sqlite`
  - `tick_books`: `(id, tick_id, venue_id, exchange_symbol, unified_symbol, base, quote, fetched_at, received_at, exchange_timestamp, sequence, bids_json, asks_json, source, latency_ms, error, created_at)`.
  - Only `source = 'websocket'` rows are eligible. REST and source-less rows are counted as excluded; they are never promoted to WebSocket history.
- `data/ticks/candidate-public-trades.sqlite`
  - `public_trades`: `(id, trade_key, venue_id, exchange_symbol, unified_symbol, base, quote, venue_trade_id, exchange_timestamp, exchange_datetime, local_received_at, latency_ms, price, amount, cost, aggressor_side, taker_or_maker, trade_type, raw_json, created_at)`.
  - `public_trade_stream_events`: capture-session audit trail. A trade market is treated as WS-sourced only when a matching `watch_started` event exists. Missing provenance is UNKNOWN.
  - `taker_or_maker` is null in this capture; aggressor side is taken from `aggressor_side` (CCXT `side`).

### Initial DB snapshot

- `public_trades`: 731 rows; 2 venues (`bitget` 613, `gateio` 118); 5 symbols; 9 venue-market pairs.
  - Exchange time: 2026-12-01T13:13:43.098Z → 14:02:27.064Z.
  - Local receive time: 13:13:43.394Z → 14:02:28.100Z.
  - Aggressor: buy 360 / sell 371; unknown 0.
- `tick_books`: 39,449 rows at the first consistent snapshot; 2 venues; 5 symbols; 10 venue-market pairs.
  - Exchange time: 12:57:04.812Z → 14:02:47.639Z.
  - Receive time: 12:57:08.647Z → 14:02:48.709Z.
  - Source: 39,462 WebSocket rows in the later source query plus 10 error rows. No REST rows were observed.

### Recorded RAVE run snapshot

The live DBs continued growing while this work was performed. The command below used the
following snapshot, which is the source of the result table:

- `tick_books` rows read: 11,530; eligible WebSocket rows: 11,528; error rows: 2.
- `public_trades` rows read: 230; usable WS-provenance rows: 251. Missing aggressor/timestamp/WS provenance: 0.
- Book coverage: 2026-12-01T12:57:08.689Z → 14:54:52.614Z.
- Trade coverage: 2026-12-01T13:13:43.394Z → 14:54:29.860Z.
- Chronological split: train 12:57:08.689Z → 14:19:33.436Z; test 14:19:33.437Z → 14:54:52.614Z.
- Two-leg maker venue: `bitget`; reference/hedge venue: `gateio`.

Exact counts are not a fixed historical dataset: collection was still active and WAL growth changes
row counts between runs. Use the JSON `rowCounts` and `coverage` fields as the authoritative
snapshot for any run.

## Reproducible command

PowerShell, from `D:\Code\ExchangeArbitrageTools`:

```powershell
$out = Join-Path $env:TEMP 'maker-queue-rave-20261201.json'
npx tsx scripts/backtest-maker-queue.ts `
  --ticks-db data/ticks/candidate-pool-ws-ticks.sqlite `
  --trades-db data/ticks/candidate-public-trades.sqlite `
  --market-metadata data/backtests/dislocation-markets.json `
  --symbols RAVE `
  --maker-venue bitget `
  --hedge-venue gateio `
  --train-fraction 0.7 `
  --order-interval-ms 30000 `
  --order-ttl-ms 30000 `
  --notional-usd 10 `
  --min-signal-bps 5 `
  --maker-fees bitget=2,gateio=2.97 `
  --taker-fees bitget=2,gateio=2.97 `
  --book-depth 10 `
  --out $out
```

Tests and type checking:

```powershell
npx prettier --write scripts/lib/maker-queue.ts scripts/backtest-maker-queue.ts scripts/tests/maker-queue.test.ts docs/maker-queue-research-20261201.md
npx tsc -p tsconfig.tests.json --pretty false --noEmit
npx vitest run scripts/tests/maker-queue.test.ts --reporter=verbose
```

`npx tsc -p tsconfig.tests.json` currently reports unrelated pre-existing errors elsewhere in the
repository. The focused files have no reported TypeScript errors.

## Replay rules

1. **Clock.** All simulation decisions use local receipt time (`tick_books.received_at` and
   `public_trades.local_received_at`) as the earliest knowledge time. Exchange timestamps are kept
   for audit, not used to move fills into the past.
2. **Aggressor side.** A passive buy fills only on `sell`-aggressor trades; a passive sell fills
   only on `buy`-aggressor trades. A trade must also print at or through the order price.
3. **Queue.** `queue_ahead` starts as the visible size at the order's price at placement. Trade
   volume consumes queue ahead before it can fill our quantity. Partial fills are retained as
   multiple fill events. Touch alone is not a fill in `risk_averse`, `power_prob`, or `log_prob`.
4. **Models.**
   - `touch_fill`: explicit upper bound; first opposing aggressor print at/through price fills the
     entire remaining order, ignoring visible queue and observed trade size.
   - `event_taker`: zero-queue, volume-limited upper bound; observed aggressor quantity fills the
     order one trade at a time.
   - `risk_averse`: only opposing aggressor trades advance the queue; no cancellation credit.
   - `power_prob`: trade-driven queue plus probabilistic cancellation credit from unexplained
     visible-size shrink. Per-update probability is
     `clamp(powerScale * (queueAhead / visible)^powerExponent * dtSeconds, 0, maxCancelProbability)`.
   - `log_prob`: same mechanism with
     `clamp(logScale * (ln(queueAhead / visible) + 1) * (queueAhead / visible) * dtSeconds, 0, maxCancelProbability)`.
   - The probabilistic models use a seeded RNG; defaults are documented in `maker-queue.ts`.
5. **Hedge.** Each maker fill is hedged on the reference venue using the latest WS L2 snapshot at
   or before the fill receipt time. If that snapshot is missing or older than
   `--max-reference-age-ms`, the hedge is UNKNOWN. Future snapshots are never used for execution.
6. **Fees and steps.** Maker and taker fees are explicit effective bps inputs. Price/amount steps,
   minimum amount, and minimum notional come from `data/backtests/dislocation-markets.json`.
   Hedge quantity is floored to the reference lot step; the unhedgeable remainder is inventory.
7. **Markouts.** 1s/10s/60s markouts use the latest maker-venue WS mid at or before the horizon.
   They are evaluation marks only; they never influence a fill or hedge decision. Residual
   inventory is marked with the reference-venue WS mid at fill+60s. Missing reference marks remain
   UNKNOWN rather than being replaced with zero or a future price.
8. **Buy-and-hold.** Per filled order, the ledger reports the same-base long benchmark from the
   maker fill mid to the 60s maker mid. `netVsBuyHoldUsd` is only emitted when both strategy net
   and that benchmark are fully known.

## Strict status thresholds

The code does not provide a flag to lower these thresholds:

- At least 500 orders per split.
- At least 100 filled orders per split for calibration; 50 for two-leg.
- At least 2 distinct markets.
- At least 30 minutes in each split.

Current data fails these gates. `INSUFFICIENT_DATA` is intentional. `UNKNOWN` is used when WS
provenance or synchronized reference marks are missing. No threshold was relaxed to force a
positive result.

## Recorded results

All recorded run statuses were `INSUFFICIENT_DATA`. No model is marked strict-ready or positive.

| model         | calibration fills train/test | two-leg fills train/test | two-leg net PnL train/test |
| ------------- | ---------------------------: | -----------------------: | -------------------------- |
| `touch_fill`  |                      30 / 27 |                   12 / 9 | null / null                |
| `risk_averse` |                      15 / 17 |                    7 / 7 | null / null                |
| `power_prob`  |                      15 / 17 |                    7 / 7 | null / null                |
| `log_prob`    |                      15 / 17 |                    7 / 7 | null / null                |
| `event_taker` |                      30 / 27 |                   12 / 9 | null / null                |

For `risk_averse` two-leg:

- Train: 117 orders, 7 filled, net `null`; known net subtotal `0.3053803452` across known orders.
  Unknown reasons: 4 `hedge_unknown:missing_synchronized_reference_l2`, 1
  `inventory_markout_unknown:missing_synchronized_reference_mark`, 1
  `hedge_unknown:below_hedge_amount_step`.
- Test: 58 orders, 7 filled, net `null`; known net subtotal `0.211629` across known orders.
  Unknown reasons: 4 `inventory_markout_unknown:missing_synchronized_reference_mark`, 2
  `hedge_unknown:missing_synchronized_reference_l2`.

The `null` is deliberate: a partial-known subtotal is kept under
`knownNetPnlSubtotalUsd`/`knownInventoryMarkoutSubtotalUsd`, but the headline net becomes `null`
when any filled order lacks a known net. In the risk-averse test ledger one known order had net
`0.211629`; the other six included two missing-hedge cases and four missing 60s inventory marks,
including a partial `0.03` lot residual. This is exactly why the headline net is not reported as
`0.211629`.

For `touch_fill` two-leg, the known net subtotals were:

- Train: `2.67747781561`, with 9/12 filled orders unknown.
- Test: `2.70383879518`, with 7/10 filled orders unknown.

Again, those subtotals are not reported as net PnL because at least one filled order has unknown
net. `netVsBuyHoldUsd` is also `null`.

Calibration output is fill statistics only; it has no executable two-leg PnL.

## Limitations

- Public trades do not identify our order. All fills are counterfactual queue estimates.
- The capture is short, one venue pair, five symbols, and still live-growing. Current split samples
  are far below strict thresholds.
- `tick_books` is a coalesced WS snapshot stream, not a venue sequence-perfect reconstruction.
  Gaps or missing snapshots produce UNKNOWN; they are not extrapolated.
- Queue position, hidden liquidity, queue priority changes, and native order IDs are unobserved.
- The cancellation models are priors, not calibrated venue-specific parameters.
- Depth was capped at 10 levels per side for the recorded run to keep Node memory bounded while
  reading the live DB. Hedge walks use only those visible levels.
- The metadata file is a public `loadMarkets` export from 2026-12-01. Rebate-adjusted effective fees
  are explicit CLI assumptions (`bitget=2`, `gateio=2.97` bps), not account-verified in this run.
- Markout and buy-and-hold values are per-order research diagnostics, not portfolio-account PnL.
- No fee tier, funding, borrow, transfer, or capital-constraint modeling is included.

## Test status

Focused queue tests: **12 passed**. They cover aggressor-side filtering, queue consumption,
partial fills, upper-bound models, probabilistic queue advance with a seeded RNG, no-future
execution, missing-reference UNKNOWN, tick/lot rounding, and sparse-data `INSUFFICIENT_DATA`.
