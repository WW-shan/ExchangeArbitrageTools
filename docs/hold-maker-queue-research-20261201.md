# HOLD / HOLDSTATION Maker-Queue Research - 2026-12-01

## Scope and status

This is a public-data, read-only replay. It uses no private API, places no order, and does not claim an account fill. Maker fills are counterfactual queue estimates. The final status for every recorded run is `INSUFFICIENT_DATA`; `strictReady` remains `false`.

## Asset identity and Gate contamination

- Bitget `HOLD/USDT` and Gate `HOLDSTATION/USDT` both expose the same BSC contract `0xff583dc5ddc7c0bb3625fff39a587a2000e78888` in CCXT public currency metadata.
- Gate also lists a different `HOLD/USDT` market. Its price is around `1e-6`, while `HOLDSTATION/USDT` is around `0.102`; these are not the same asset.
- The metadata capture explicitly maps only `gateio:HOLDSTATION/USDT` to `HOLD/USDT`. The other Gate `HOLD/USDT` market is written to `excludedMarkets` and is removed from the replay snapshot. No symbol-name heuristic is allowed.
- The replay `tick_books` and `public_trades` therefore contain only `bitget HOLD/USDT` and `gateio HOLDSTATION/USDT` (both stored with unified symbol `HOLD/USDT`).

## Input snapshot

The two live SQLite files were copied with a SQLite backup transaction, not by copying a live WAL file. The snapshot was taken at `2026-12-01T15:37:59.951Z`.

| Input                       | Raw rows | Rows after exact-symbol filter | Coverage (local receive UTC)           |
| --------------------------- | -------: | -----------------------------: | -------------------------------------- |
| `hold-ws-ticks.sqlite`      |    3,627 |                          3,550 | 2026-12-01 14:46:31.556 - 15:37:51.472 |
| `hold-public-trades.sqlite` |      123 |                            120 | 2026-12-01 14:46:46.716 - 15:37:34.383 |

Filtered book rows:

| Venue   | Exchange symbol    | Unified symbol | Source      |  Rows |
| ------- | ------------------ | -------------- | ----------- | ----: |
| Bitget  | `HOLD/USDT`        | `HOLD/USDT`    | `websocket` | 2,660 |
| Gate.io | `HOLDSTATION/USDT` | `HOLD/USDT`    | `websocket` |   890 |

Filtered public trades: 120 on Bitget `HOLD/USDT`; **0 on Gate `HOLDSTATION/USDT`**.

Snapshot output:

- `data/backtests/hold-maker-queue-20261201/source/hold-ws-ticks.sqlite`
- `data/backtests/hold-maker-queue-20261201/source/hold-public-trades.sqlite`
- `data/backtests/hold-maker-queue-20261201/source/snapshot-summary.json`

The SQLite backup/filter sequence was:

```powershell
python.exe -c "import sqlite3; src=sqlite3.connect('file:data/ticks/hold-ws-ticks.sqlite?mode=ro', uri=True); dst=sqlite3.connect('data/backtests/hold-maker-queue-20261201/source/hold-ws-ticks.sqlite'); src.backup(dst); src.close(); dst.execute(\"delete from tick_books where (venue_id='gateio' and exchange_symbol!='HOLDSTATION/USDT') or (venue_id='bitget' and exchange_symbol!='HOLD/USDT')\"); dst.commit(); dst.close()"

python.exe -c "import sqlite3; src=sqlite3.connect('file:data/ticks/hold-public-trades.sqlite?mode=ro', uri=True); dst=sqlite3.connect('data/backtests/hold-maker-queue-20261201/source/hold-public-trades.sqlite'); src.backup(dst); src.close(); dst.execute(\"delete from public_trades where (venue_id='gateio' and exchange_symbol!='HOLDSTATION/USDT') or (venue_id='bitget' and exchange_symbol!='HOLD/USDT')\"); dst.commit(); dst.close()"
```

## Exact market metadata

The metadata was captured from real public CCXT `loadMarkets()` through `socks5://127.0.0.1:10808`:

```powershell
npx tsx scripts/capture-market-metadata.ts `
  --venues gateio,bitget `
  --symbols HOLD `
  --alias gateio:HOLDSTATION/USDT=HOLD/USDT `
  --maker-fees gateio=2.97,bitget=2 `
  --taker-fees gateio=2.97,bitget=2 `
  --proxy socks5://127.0.0.1:10808 `
  --out data/backtests/hold-maker-queue-20261201/hold-markets.json
```

Captured fields:

| Venue   | Exchange symbol    | Tick step | Lot step | Min amount | Min notional | Public maker/taker | Account maker/taker |
| ------- | ------------------ | --------: | -------: | ---------: | -----------: | -----------------: | ------------------: |
| Bitget  | `HOLD/USDT`        |   0.00001 |     0.01 |          0 |       1 USDT |        10 / 10 bps |           2 / 2 bps |
| Gate.io | `HOLDSTATION/USDT` |    0.0001 |     0.01 |       0.01 |       3 USDT |        20 / 20 bps |     2.97 / 2.97 bps |

`hold-markets.json` separates `publicFees`, `accountFees` and `effectiveFees`, and reports `validation.canBacktest=true`. The Gate `HOLD/USDT` row is excluded with reason `explicit_alias_controls_unified_symbol`.

## Replay commands

Both directions use 5 USDT, 30-second order interval, 30-second TTL, 5 bps minimum signal, 10 book levels, and the account fee overrides above:

```powershell
npx tsx scripts/backtest-maker-queue.ts `
  --ticks-db data/backtests/hold-maker-queue-20261201/source/hold-ws-ticks.sqlite `
  --trades-db data/backtests/hold-maker-queue-20261201/source/hold-public-trades.sqlite `
  --market-metadata data/backtests/hold-maker-queue-20261201/hold-markets.json `
  --symbols HOLD --maker-venue bitget --hedge-venue gateio `
  --train-fraction 0.7 --order-interval-ms 30000 --order-ttl-ms 30000 `
  --notional-usd 5 --min-signal-bps 5 --book-depth 10 `
  --maker-fees bitget=2,gateio=2.97 --taker-fees bitget=2,gateio=2.97 `
  --out data/backtests/hold-maker-queue-20261201/bitget-maker.json

npx tsx scripts/backtest-maker-queue.ts `
  --ticks-db data/backtests/hold-maker-queue-20261201/source/hold-ws-ticks.sqlite `
  --trades-db data/backtests/hold-maker-queue-20261201/source/hold-public-trades.sqlite `
  --market-metadata data/backtests/hold-maker-queue-20261201/hold-markets.json `
  --symbols HOLD --maker-venue gateio --hedge-venue bitget `
  --train-fraction 0.7 --order-interval-ms 30000 --order-ttl-ms 30000 `
  --notional-usd 5 --min-signal-bps 5 --book-depth 10 `
  --maker-fees bitget=2,gateio=2.97 --taker-fees bitget=2,gateio=2.97 `
  --out data/backtests/hold-maker-queue-20261201/gateio-maker.json
```

## Results

### Bitget maker -> Gate reference (default freshness)

Split: train `14:46:31.556 - 15:22:25.182`, test `15:22:25.183 - 15:37:48.165`.

| Model                        | Split | Orders | Fills | Expired | UNKNOWN |     Absolute net PnL |
| ---------------------------- | ----- | -----: | ----: | ------: | ------: | -------------------: |
| `touch_fill` / `event_taker` | train |     37 |     0 |      15 |      22 |                 null |
| `touch_fill` / `event_taker` | test  |     15 |     1 |       8 |       6 | +0.018395392756 USDT |
| `risk_averse`                | train |     37 |     0 |      15 |      22 |                 null |
| `risk_averse`                | test  |     15 |     0 |       9 |       6 |                 null |

All 22 train and 6 test UNKNOWN ledger reasons are `data_gap_before_fill`. The one test `touch_fill` order is a zero-queue upper bound, not evidence of a reproducible account fill.

Overall status: `INSUFFICIENT_DATA`. Reasons: `no_ws_aggressor_fills`, `order_sample_below_threshold`, `fill_sample_below_threshold`, `market_sample_below_threshold`, `split_duration_below_threshold`.

### Gate maker -> Bitget reference

Split: train `14:46:32.530 - 15:22:27.789`, test `15:22:27.790 - 15:37:51.472`.

| Model      | Split | Orders | Fills | Expired | UNKNOWN | Absolute net PnL |
| ---------- | ----- | -----: | ----: | ------: | ------: | ---------------: |
| all models | train |     39 |     0 |       7 |      32 |             null |
| all models | test  |     19 |     0 |       2 |      17 |             null |

Gate `HOLDSTATION/USDT` has **zero public trades** in this snapshot. Its displayed L2 is recorded as L2-only evidence; this does not assert that a taker order could never fill, but it cannot support a maker-fill claim or a realized PnL. The 32/17 UNKNOWN ledger reasons are `data_gap_before_fill`.

Overall status: `INSUFFICIENT_DATA` with the same threshold reasons.

### Sensitivity only: 10-second reference age

For diagnosis, not as a production threshold, the Bitget-maker run was repeated with `--max-reference-age-ms 10000 --max-cross-venue-gap-ms 10000 --max-event-gap-ms 60000`.

| Model                        | Split | Orders | Fills |  Known subtotal | Absolute net PnL |                             UNKNOWN |
| ---------------------------- | ----- | -----: | ----: | --------------: | ---------------: | ----------------------------------: |
| `touch_fill` / `event_taker` | train |     56 |     2 | +0.054597021343 |  +0.054597021343 |                                   0 |
| `touch_fill` / `event_taker` | test  |     24 |     2 | +0.037719817493 |             null | 1 missing synchronized reference L2 |
| `risk_averse`                | train |     56 |     1 |            null |             null | 1 missing synchronized reference L2 |
| `risk_averse`                | test  |     24 |     0 |            null |             null |                                   0 |

This sensitivity is not a positive strategy result: the test absolute net is UNKNOWN, the sample is far below the unchanged 500-order/50-fill gates, and `touch_fill` is an acknowledged zero-queue upper bound. No threshold was lowered for the headline results.

## UNKNOWN and fill semantics

- All replay decisions use local receive time (`received_at` / `local_received_at`). Exchange timestamps are audit fields only.
- A maker buy can only fill against a `sell`-aggressor public print at or through the order price; a maker sell only fills against a `buy`-aggressor print. Queue ahead is the displayed size at placement and is consumed by public volume before a fill.
- `data_gap_before_fill` means the feed had a gap larger than the configured event-gap limit before a provable fill; it is not converted into a fill, a cancellation, or a zero PnL.
- A missing synchronized reference L2 marks the hedge and its PnL `UNKNOWN`; it is never priced with a future book or zero.
- Gate `HOLDSTATION` has book snapshots but no public prints. It is therefore `L2-only`; no public-trade-based maker fill is invented. This is different from claiming taker execution is impossible.

## Reproducibility and limits

The queue CLI needed no source change for this run. The metadata capture CLI is the only new execution input. Outputs:

- `data/backtests/hold-maker-queue-20261201/hold-markets.json`
- `data/backtests/hold-maker-queue-20261201/bitget-maker.json`
- `data/backtests/hold-maker-queue-20261201/gateio-maker.json`
- `data/backtests/hold-maker-queue-20261201/bitget-maker-10s.json`

Limitations: the snapshot is about 51 minutes; the test split is about 15 minutes and does not meet the unchanged 30-minute/500-order/50-fill gates. Public tapes do not identify our order, queue position, hidden liquidity, cancellations, or native order latency. The result is research infrastructure evidence, not a claim of realized profit.
