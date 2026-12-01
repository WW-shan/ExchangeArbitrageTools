# WLFI Maker-Queue Research 鈥?2026-12-02

## Scope and safety

This is a public-data, read-only research replay. It does not call private APIs, does not read
account balances, does not sign orders, and does not place or cancel orders. Maker fills are
counterfactual queue estimates; the public tape cannot identify our order. No result in this
document is a live execution or a claim of profitability.

Fill evidence classification: the 808 public trades are real venue prints. The queue "fills" in the
tables below are **zero private fill evidence**; they are simulated fills inferred from those
public prints and a queue model. There are no account order ids, no private fill ids and no live
execution records in this research.

## Question

Can the WLFI Gate/Bitget dislocation observed on 2026-12-01 be replayed with the real event-time
L2 books and real public trades, under explicit 30-second TTL, 5 bps signal threshold, 5 USDT
notional, account fee overrides, and a frozen train/test split?

The answer for the current data is **no strict answer yet**:

- event-time export: `OBSERVED_EVENT_SUBSET`, not continuous recording;
- continuous capture: 12 minutes, one market, far below the strict sample thresholds;
- all queue runs: `INSUFFICIENT_DATA`, `strictReady = false`;
- no model may be described as profitable under the repository's strict acceptance rules.

## Inputs and provenance

### Event-subset source

- Source database: `data/ticks/realtime-discovery-v3-20261202-0020.sqlite`
- Source session: `0f29623a-f853-4f6e-9496-ca59a7c6f1eb`
- Source SHA-256: `72baa71f3484ebb503d38242af58eb5c59ea07ac09bfbd1443868393b4604cad`
- Events: 58 WLFI rows, all `websocket_l2`, all Gate `WLFI/USDT` buy side to Bitget
  `WLFI/USDT` sell side in the recorded snapshot.
- Distinct event keys / episodes: 24 / 24. Repeated observations within one episode are retained
  as raw snapshots but are not treated as 58 independent episodes or additive PnL.
- Accepted / excluded: 58 / 0 after chain+address and venue+exchange-symbol validation.
- Export: 116 `tick_books` rows (two legs per event), 110 same-session public trades, 5 public
  stream events. No synthetic trades and no interpolated books.
- Coverage: 2026-12-01T16:20:02.665Z to 16:22:48.469Z.
- Identity: `ethereum:0xda5e1988097297dcdc1f90d4dfe7909e847cbef6`, `same-asset`, normalized
  Ethereum address.

The export deliberately writes `source = 'websocket'` only for rows that came from the captured
WebSocket L2 payload, and separately writes `replay_tick_provenance` with the source event id,
session id, episode id, leg, venue, symbol, receive times and identity. The manifest records
`dataMode = OBSERVED_EVENT_SUBSET` and `continuousRecording = false`. The queue loader reads that
metadata and the backtest never upgrades an event-subset run beyond `INSUFFICIENT_DATA`; a genuine
`UNKNOWN` stays `UNKNOWN`. It cannot report a strict positive result even if an individual model
happens to show a positive subtotal.

The event rows are **not** a continuous full-market recording. Books exist only at candidate-event
timestamps. Missing intervals remain missing; no level is copied backward from a later event and
no zero-volume trade is inserted.

### Continuous capture

To obtain a true continuous sample independent of the candidate-event JSON, the existing public
capture scripts were started without modifying them:

```powershell
npx tsx scripts/capture-ws-ticks.ts `
  --config config/live-rotation.toml --venues gateio,bitget --bases WLFI --quote USDT `
  --duration-ms 720000 --coalesce-ms 250 --depth 20 --rps 2 `
  --proxy socks5://127.0.0.1:10808 --db data/ticks/wlfi-ws-ticks.sqlite

npx tsx scripts/capture-public-trades.ts `
  --venues gateio,bitget --bases WLFI --quote USDT --duration-ms 720000 `
  --proxy socks5://127.0.0.1:10808 --db data/ticks/wlfi-public-trades.sqlite
```

Actual result after 12 minutes:

- 5,351 valid WebSocket books, 0 errors: Gate 2,831 / Bitget 2,520.
- 808 public trades, 0 missing aggressor, 0 missing timestamp: Gate 399 / Bitget 409.
- Coverage: 2026-12-01T16:38:30.477Z to 16:50:29.029Z (books), 16:38:32.492Z to 16:50:26.609Z
  (trades).
- Public trade session: `e4c9e75f-0a1a-4840-94c8-a69ca8219979`.
- Consistent snapshots: `data/backtests/wlfi-maker-queue-20261202/continuous/ticks.sqlite`
  (SHA-256 `8A5EE46939FCAF41EA3CAF7EC0E5A50F4E0AA43EBA91ED1F83177929E405A1CE`) and
  `.../continuous/trades.sqlite` (SHA-256 `6945A342FF073FDCEF78FF462439C156EF528D3A91AFD2B13ABC12A63AF5884F`), created with SQLite `VACUUM INTO`.

### Market metadata and fees

Captured with public `loadMarkets()` through the configured HTTP/SOCKS proxy:

```powershell
npx tsx scripts/capture-market-metadata.ts `
  --venues gateio,bitget --symbols WLFI/USDT `
  --maker-fees gateio=2.97,bitget=2 --taker-fees gateio=2.97,bitget=2 `
  --out data/backtests/wlfi-maker-queue-20261202/wlfi-markets.json `
  --proxy socks5://127.0.0.1:10808
```

| venue   | public maker/taker bps | account override bps | price step | amount step | min notional |
| ------- | ---------------------: | -------------------: | ---------: | ----------: | -----------: |
| Gate.io |                20 / 20 |          2.97 / 2.97 |    0.00001 |           1 |       3 USDT |
| Bitget  |                10 / 10 |                2 / 2 |    0.00001 |        0.01 |       1 USDT |

The fee overrides are explicit account assumptions supplied for this research run, not a substitute
for a private fee-verification call. The metadata bundle preserves `publicFees`, `accountFees` and
`effectiveFees` separately.

## Replay implementation

### Export tool

- `scripts/export-replay-market.ts` 鈥?CLI.
- `scripts/lib/replay-market-export.ts` 鈥?validation, event extraction, SQLite materialization,
  provenance tables and manifest.
- `scripts/tests/replay-market-export.test.ts` 鈥?export/provenance/identity/no-synthetic-trade
  tests.

Command used for the event subset:

```powershell
npx tsx scripts/export-replay-market.ts `
  --source-db data/ticks/realtime-discovery-v3-20261202-0020.sqlite `
  --out-dir data/backtests/wlfi-maker-queue-20261202/source `
  --base WLFI --quote USDT --venues gateio,bitget --force
```

The exporter rejects, per event: non-`same-asset` identity, inconsistent row/payload core fields,
venue outside the requested set, exchange symbol mismatch, buy/sell venue equality, pair skew above
the configured maximum, empty/invalid/unsorted books, and inconsistent receive-time skew. Rejected
events are listed in `manifest.json`; they are not replaced by synthetic books.

### Queue model

`scripts/backtest-maker-queue.ts` and `scripts/lib/maker-queue.ts` were extended only to surface
replay provenance and preserve the event-subset status in the assessment. Existing queue rules were
not relaxed:

- passive fill requires the correct aggressor side and a trade at or through the order price;
- queue ahead is consumed by real public trade volume;
- 1s/10s/60s markouts use the latest book at or before the horizon, never a future book;
- missing synchronized reference L2 or missing inventory mark stays `UNKNOWN`;
- buy-and-hold uses the same as-of book lookup and stays `null` when the ending mark is missing;
- strict thresholds remain 500 orders/split, 100 calibration fills/split, 50 two-leg fills/split,
  2 distinct markets and 30 minutes per split.

## Commands and results

All runs used:

- `--order-ttl-ms 30000`
- `--order-interval-ms 30000` for the primary results below (one order attempt per 30-second
  window, avoiding repeated same-episode orders)
- `--min-signal-bps 5`
- `--notional-usd 5`
- `--maker-fees gateio=2.97,bitget=2`
- `--taker-fees gateio=2.97,bitget=2`

### Event subset

```powershell
npx tsx scripts/backtest-maker-queue.ts `
  --ticks-db data/backtests/wlfi-maker-queue-20261202/source/tick_books.sqlite `
  --trades-db data/backtests/wlfi-maker-queue-20261202/source/public_trades.sqlite `
  --market-metadata data/backtests/wlfi-maker-queue-20261202/wlfi-markets.json `
  --maker-venue gateio --hedge-venue bitget --symbols WLFI/USDT `
  --order-interval-ms 30000 --order-ttl-ms 30000 --notional-usd 5 --min-signal-bps 5 `
  --maker-fees gateio=2.97,bitget=2 --taker-fees gateio=2.97,bitget=2 `
  --out data/backtests/wlfi-maker-queue-20261202/event-subset-gate-maker-30s.json
```

The reverse direction uses the same command with `--maker-venue bitget --hedge-venue gateio` and
`event-subset-bitget-maker-30s.json`.

Primary event-subset outcomes:

| direction                 | model         | train orders / fills | test orders / fills |    test net USD | status              |
| ------------------------- | ------------- | -------------------: | ------------------: | --------------: | ------------------- |
| Gate maker / Bitget hedge | `touch_fill`  |                3 / 2 |               1 / 1 | `0.01271307328` | `INSUFFICIENT_DATA` |
| Gate maker / Bitget hedge | `risk_averse` |                3 / 2 |               1 / 1 | `0.01271307328` | `INSUFFICIENT_DATA` |
| Bitget maker / Gate hedge | `touch_fill`  |                2 / 1 |               1 / 0 |          `null` | `INSUFFICIENT_DATA` |
| Bitget maker / Gate hedge | `risk_averse` |                2 / 0 |               1 / 0 |          `null` | `INSUFFICIENT_DATA` |

The small positive test subtotal is not an accepted result: it has one fill, one market, a test
window of about 50 seconds, and a missing buy-and-hold comparison. The event subset is explicitly
`OBSERVED_EVENT_SUBSET`; it cannot be used to claim a continuous net equity curve.

An exploratory 5-second order-interval run produced the same `INSUFFICIENT_DATA` status and is kept
as `event-subset-*.json`; it is not used as the primary result because it can place multiple orders
inside one short episode.

### Continuous capture

```powershell
npx tsx scripts/backtest-maker-queue.ts `
  --ticks-db data/backtests/wlfi-maker-queue-20261202/continuous/ticks.sqlite `
  --trades-db data/backtests/wlfi-maker-queue-20261202/continuous/trades.sqlite `
  --market-metadata data/backtests/wlfi-maker-queue-20261202/wlfi-markets.json `
  --maker-venue gateio --hedge-venue bitget --symbols WLFI/USDT `
  --order-interval-ms 30000 --order-ttl-ms 30000 --notional-usd 5 --min-signal-bps 5 `
  --maker-fees gateio=2.97,bitget=2 --taker-fees gateio=2.97,bitget=2 `
  --out data/backtests/wlfi-maker-queue-20261202/continuous-gate-maker.json
```

Reverse direction: `--maker-venue bitget --hedge-venue gateio`, output
`continuous-bitget-maker.json`.

Actual split coverage:

- Gate maker: train 2026-12-01T16:38:30.728Z to 16:46:53.538Z (8m 23s); test 16:46:53.539Z to
  16:50:29.029Z (3m 35s).
- Bitget maker: train 16:38:30.477Z to 16:46:53.454Z (8m 23s); test 16:46:53.455Z to
  16:50:29.017Z (3m 35s).

Gate maker / Bitget hedge:

| model                       |    train fills |   train net USD | train buy-hold USD |   test fills |    test net USD | test buy-hold USD | status              |
| --------------------------- | -------------: | --------------: | -----------------: | -----------: | --------------: | ----------------: | ------------------- |
| `touch_fill`                | 10 / 16 orders | `0.03394996418` |        `-0.124485` | 6 / 7 orders | `0.06936634099` |            `null` | `INSUFFICIENT_DATA` |
| `risk_averse`               |         9 / 16 | `0.03301509154` |         `-0.21104` |        6 / 7 | `0.01677686099` |            `null` | `INSUFFICIENT_DATA` |
| `event_taker` (upper bound) |        10 / 16 | `0.03400995218` |        `-0.119405` |        6 / 7 | `0.06215778299` |            `null` | `INSUFFICIENT_DATA` |

The test buy-and-hold mark is missing because the ending 60-second mark is not available for the
last trades in the short capture. `knownNetVsBuyHoldSubtotalUsd` exists for some known subsets but
is not a complete benchmark and is not reported as `netVsBuyHoldUsd`.

Bitget maker / Gate hedge:

| model                       | train fills / orders |                     train net USD | test fills / orders |                       test net USD | status              |
| --------------------------- | -------------------: | --------------------------------: | ------------------: | ---------------------------------: | ------------------- |
| `touch_fill`                |              12 / 16 | `null` (1 unknown inventory mark) |               5 / 7 | `null` (2 unknown inventory marks) | `INSUFFICIENT_DATA` |
| `risk_averse`               |               4 / 16 |                   `0.01819804764` |               4 / 7 | `null` (2 unknown inventory marks) | `INSUFFICIENT_DATA` |
| `event_taker` (upper bound) |              12 / 16 | `null` (1 unknown inventory mark) |               5 / 7 | `null` (2 unknown inventory marks) | `INSUFFICIENT_DATA` |

The unknown inventory marks are genuine missing synchronized reference-book observations at the
required 60-second horizon. They are not filled with zero or with a future price.

## What is proven

- WLFI Gate/Bitget identity is `same-asset` on Ethereum contract
  `0xda5e1988097297dcdc1f90d4dfe7909e847cbef6` in the captured session.
- The event payload contains genuinely synchronized two-leg L2 books at the event timestamps; 58
  rows passed strict identity, venue, symbol, skew and book validation.
- The continuous public capture produced real Gate and Bitget L2 and real aggressor-side public
  trades with no missing timestamps or aggressors in this run.
- Under a 5 USDT notional and the supplied account fee assumptions, the Gate-maker replay shows a
  small positive known test subtotal. This is a **research subtotal only**, not a strict net
  equity curve.

## What is not proven

- No continuous sample of at least 30 minutes per split.
- No 2 distinct markets; WLFI is one market pair.
- No 500 orders per split and no 50 two-leg fills per split.
- No observed queue position, hidden liquidity or our own order ids; every maker fill is a
  counterfactual estimate.
- No complete buy-and-hold comparison for the ending test fills.
- No claim that the positive event-subset or Gate-maker subtotal survives fees, latency, queue
  priority, inventory risk and out-of-sample capacity in a larger run.
- No claim of profitability or readiness for live trading.

## Reproducibility and verification

```powershell
npx vitest run scripts/tests/replay-market-export.test.ts scripts/tests/maker-queue.test.ts --reporter=dot
npm run typecheck
npx prettier --check scripts/export-replay-market.ts scripts/lib/replay-market-export.ts scripts/lib/maker-queue.ts scripts/backtest-maker-queue.ts scripts/tests/replay-market-export.test.ts docs/wlfi-maker-queue-research-20261202.md
```

Output files are under `data/backtests/wlfi-maker-queue-20261202/`:

- `source/manifest.json`, `source/tick_books.sqlite`, `source/public_trades.sqlite`;
- `wlfi-markets.json`;
- `event-subset-gate-maker-30s.json`, `event-subset-bitget-maker-30s.json`;
- `continuous/ticks.sqlite`, `continuous/trades.sqlite`;
- `continuous-gate-maker.json`, `continuous-bitget-maker.json`.
