# Realtime Discovery v3: public trade stream + episode lifecycle

Date: 2026-12-02 (Asia/Singapore)
Status: research telemetry only. No private API, balance, order, or production/collector process was used.

## COMPLETED

### 1. Bounded group selection and one-round smoke hold

The v2 group-first selector is retained:

- identity is `chain + contract address`, never symbol-only;
- one complete contract group is selected with all observed venues;
- default priority bases are empty;
- rotation is bounded by `topPerVenue` and `maxTotalSubscriptions`;
- deferred groups and estimated full-rotation time are reported.

Formal smoke deliberately used `--reselect-ms 240000` so the first selected set stayed subscribed for the full 180-second run. The database proves exactly one selection round:

- `trade_stream_synced`: `startedMarkets=59`, `stoppedMarkets=0`, `unchangedMarkets=0`, `groups=24`;
- `public_trade_stream_events.watch_started = 59`;
- `public_trade_stream_events.watch_stopped_by_selection = 0`;
- no second `subscriptions_selected` status.

A separate focused test covers the non-formal rotation path: retaining unchanged markets does not call `unWatchTrades`, while a market that actually leaves selection is unsubscribed.

### 2. Real public `watchTrades`

`scripts/lib/realtime-trade-stream.ts` is an independent CCXT Pro public trade-stream manager. It:

- uses only public `watchTrades`;
- aliases `gateio -> gate`, `bitget -> bitget`, `kucoin -> kucoin`;
- uses the same SOCKS proxy fields as `capture-public-trades.ts`;
- subscribes the complete set of selected contract-group markets;
- aborts and unsubscribes markets that leave selection;
- applies bounded first-batch timeout, reconnect, and exponential backoff;
- records explicit stream lifecycle statuses;
- persists through the existing `PublicTradeStore` and `normalizePublicTrade` provenance/dedupe path;
- stores Gate `HOLDSTATION` as unified `HOLD/USDT` without merging contracts.

No REST trade endpoint is used as a WS substitute.

Stream state semantics:

| State          | Meaning                                                                                         |
| -------------- | ----------------------------------------------------------------------------------------------- |
| `ACTIVE`       | Real WS trade batches were received                                                             |
| `ACTIVE_QUIET` | Socket is connected but no trade print was observed; also expressed as `MISSING_TRADE_EVIDENCE` |
| `UNKNOWN`      | Connection could not be verified at first-batch timeout                                         |
| `UNSUPPORTED`  | CCXT Pro or venue does not expose public `watchTrades`                                          |
| `STOPPED`      | Market actually left the bounded selection                                                      |

`first_batch_timeout_quiet` and `first_batch_timeout_unverified` are separate statuses. A quiet market is not counted as `UNSUPPORTED` or inherently untradeable.

### 3. Episode lifecycle

`SpreadEpisodeTracker` records one ordered direction per identity:

- states only: `OPEN`, `CLOSED`, `UNKNOWN_DUE_TO_GAP`, `ROTATED_OUT`;
- short gaps remain `OPEN`;
- gaps beyond `--episode-gap-ms` become `UNKNOWN_DUE_TO_GAP`;
- rotation closes prior pairs as `ROTATED_OUT`;
- program end does not fabricate `CLOSED`;
- a valid synchronized L2 observation below min-net closes as `CLOSED/BELOW_MIN_NET`;
- a valid reverse executable state closes the old direction as `CLOSED/REVERSE_EXECUTABLE`;
- reverse net is computed from the opposite synchronized book walk with actual amount depth and per-venue fees;
- missing reverse books leave `reverseNetBps = NULL`, not an assertion of non-executability;
- `unique_economics_fingerprint_count` and `counted_pnl_usd` are stored per episode;
- duplicate fingerprints contribute `accountingPnlUsd = 0`.

`transient` is `durationMs < episodePersistentMs`; it is a within-window classification, not proof of a permanent dislocation.

### 4. Candidate evidence enrichment

Candidate event payloads contain:

- `tradeEvidence`: `BOTH_SIDES`, `ONE_SIDE`, `NONE`, or `UNKNOWN`;
- `buySameSecondTradeCount`, `sellSameSecondTradeCount`;
- `buyNearbyTradeCount`, `sellNearbyTradeCount` using the explicit `--trade-nearby-window-ms` (2,000 ms in the smoke);
- `researchPriorityClass`, based on real trade evidence and episode transience, never on spread magnitude alone.

Trade context is research context only. It is **not our fill**, not queue proof, and not evidence that a market order would execute.

### 5. Raw SQLite evidence from the formal 180-second run

Artifacts:

- DB: `data/ticks/realtime-discovery-v3-20261202-0020.sqlite`
- JSONL: `data/ticks/realtime-discovery-v3-20261202-0020.jsonl`
- raw process log: `data/ticks/realtime-discovery-v3-20261202-0020-smoke.log`

Command:

```powershell
npx tsx scripts/discover-realtime-candidates.ts `
  --venues gateio,bitget,kucoin `
  --top-per-venue 30 --max-total 60 `
  --min-volume-usd 10 --max-volume-usd 20000000 `
  --priority-bases '' --rotation-start 0 `
  --reselect-ms 240000 --eval-ms 1000 `
  --max-pair-skew-ms 1500 --max-book-age-ms 5000 `
  --min-net-bps 0 `
  --taker-fee-bps gateio=2.97,bitget=2,kucoin=10 `
  --depth 20 --rps 4 --duration-ms 180000 --market-timeout-ms 60000 `
  --trade-first-batch-timeout-ms 20000 `
  --db data/ticks/realtime-discovery-v3-20261202-0020.sqlite `
  --jsonl data/ticks/realtime-discovery-v3-20261202-0020.jsonl `
  --proxy socks5://127.0.0.1:10808
```

Run result: `elapsedMs = 182939`, `selections = 1`, `verifiedGroupCount = 4782`, `subscribableGroupCount = 666`, selected `24` groups and `59` markets, deferred `642` groups, estimated full rotation `6,720,000 ms` (112 minutes at the 240-second reselect interval).

#### `public_trades` by venue

| Venue     |    Rows | Venue-symbol streams | First local receive | Last local receive |
| --------- | ------: | -------------------: | ------------------: | -----------------: |
| bitget    |      57 |                    4 |       1796141997610 |      1796142169545 |
| gateio    |     137 |                    8 |       1796141996947 |      1796142172351 |
| kucoin    |      87 |                    7 |       1796142009757 |      1796142172436 |
| **Total** | **281** |               **19** |                     |                    |

All rows have `local_received_at`, venue trade id, aggressor side, price, amount, exchange timestamp/datetime, taker/maker, type, and raw JSON through `PublicTradeStore`. `duplicates=0`, `rejected=0`, `missingExchangeTimestamp=0`.

#### Public trade stream event counts

| Event                            | Count |
| -------------------------------- | ----: |
| `watch_started`                  |    59 |
| `first_batch`                    |     5 |
| `first_batch_after_timeout`      |    14 |
| `first_batch_timeout_quiet`      |    54 |
| `first_batch_timeout_unverified` |     0 |
| `watch_stopped_by_selection`     |     0 |
| `ws_unsupported`                 |     0 |
| `stream_error`                   |     0 |

The final stream report had `subscriptionsStarted=59`, `activeSubscriptions=59`, `supportedSubscriptions=59`, `unsupportedSubscriptions=0`, `streamErrors=0`, `tradesSeen=277`, `tradesInserted=277`, `duplicates=0`, `rejected=0`.

#### Trade-supported groups

- 12 of 24 selected groups had at least one real public trade print;
- 5 had `BOTH_SIDES` trade evidence: WLFI, EUL, ANTFUN, MSTRX, NATIX;
- 19 were L2-only (`ONE_SIDE` or `NONE`);
- 0 groups were `UNKNOWN`/`UNSUPPORTED` stream groups in this run.

The 12 trade-observed groups were WLFI, EUL, ANTFUN, RAVE, MSTRX, NATIX, CASHCAT, CFG, ALICE, PAAL, AMZNX, KAITO.

#### Episodes

| State                |  Count |
| -------------------- | -----: |
| `OPEN`               |      2 |
| `CLOSED`             |     30 |
| `UNKNOWN_DUE_TO_GAP` |     20 |
| `ROTATED_OUT`        |      0 |
| **Total**            | **52** |

Additional raw episode counts:

- transient: 50;
- persistent (within-window threshold >=30s): 2;
- episodes with genuine reverse-executable evidence: **0**;
- episode trade evidence: `BOTH_SIDES=23`, `ONE_SIDE=15`, `NONE=11`, `UNKNOWN=3`.

Reverse `reverseNetBps` was populated where synchronized reverse books existed (typically deeply negative for the RAVE distortion), but no reverse direction passed min-net. It is not reported as executable.

#### Candidate events

- `realtime_candidate_events = 124`;
- evidence classes: `BOTH_SIDES=63`, `ONE_SIDE=21`, `NONE=30`, `UNKNOWN=10`;
- priority classes: `TRADE_CONFIRMED_SHORT_EPISODE=63`, `ONE_SIDE_TRADE_EVIDENCE=21`, `L2_ONLY_NO_TRADE_EVIDENCE=30`, `UNKNOWN_TRADE_EVIDENCE=10`;
- model `accountingPnlUsd` sum: `15.511479262303805`;
- distinct episode ids represented in events: 52.

This PnL number is **model PnL from fixed-notional L2 snapshots, not realized fill PnL**. Many events are RAVE/other large static distortions; their displayed spread may reflect stale books, structural mismatch, or untradeable conditions. It must not be interpreted as bankroll return.

#### Discovery status rows

`run_started=1`, `run_stopped=1`, `subscriptions_selected=1`, `tickers_loaded=3`, `trade_stream_synced=1`. No `trade_stream_unsupported`, `trade_stream_sync_failed`, or stream-failure status was recorded.

## NOT COMPLETED / UNKNOWN

- No maker fill, queue-position, exchange-latency-to-fill, or cancel/replace proof exists.
- Nearby public trades are context, not our fill and not proof that a maker order would execute.
- `ACTIVE_QUIET` means no public print observed, not that taker execution is impossible.
- No reverse-executable episode was evidenced in this 3-minute sample.
- Two episodes remain `OPEN` because the run ended; program end was intentionally not treated as episode closure.
- The single-round smoke does not execute the full rotation. The 112-minute estimate is only a bounded-coverage schedule.
- Public trade stream evidence depends on venue WS availability and the bounded first-batch timeout; a quiet connected socket and a genuinely broken socket are separate statuses but both remain research limitations.
- No private API, balance, order path, live whitelist, inventory state, or production collector was touched.

## Verification

Focused commands and results are recorded in the delivery report. The implementation uses only the six files allowed by the v3 specification plus the required v3 data artifacts.
