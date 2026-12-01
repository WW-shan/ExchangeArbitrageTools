# Realtime Multi-Venue WebSocket Candidate Discovery (2026-12-01)

Status: research infrastructure and candidate telemetry. This process does not place orders,
does not use exchange credentials, and does not claim that an observed L2 spread is achievable
profit.

## What it does

`scripts/discover-realtime-candidates.ts` loads public spot markets once per venue, selects a
bounded set of thin USDT assets with shared on-chain identity, subscribes to their WebSocket L2
books with `watchOrderBook`, and persists fixed-notional candidate events.

The WebSocket allowlist is explicit:

- `gateio`
- `bitget`
- `kucoin`

Any other requested venue, including `htx` and `mexc`, is written as a `ws_unsupported` status
record. It is never given a synthetic book and never enters a WS-to-WS candidate pair.

Adapters are constructed as required by the task:

```ts
createCexAdapter(venueId, createPublicRuntime(rps), { readOnly: true, proxyUrl });
```

`loadMarkets()` and `fetchCurrencies()` are called once at startup. REST `fetchTickers()` only
chooses subscriptions; order books come only from `watchOrderBook`. Subscriptions are reselected
every 60 seconds by default.

## Selection Math

The selector intentionally looks for thin shared-identity assets rather than BTC/ETH liquidity.

1. Keep active spot markets quoted in USDT.
2. Resolve currency metadata with `identitiesForSymbol` and normalise identity as
   `chain:address`.
3. Group markets by **identity only**, not by ticker. Gate `HOLDSTATION/USDT` and Bitget
   `HOLD/USDT` therefore join the same BSC contract group
   `bsc:0xff583d...8888`.
4. The group display base prefers SPA/DRV/HOLD names (`HOLDSTATION` is aliased to `HOLD` for
   prioritisation). Per-market aliases are normalised before calling
   `matchAssetAcrossVenues` and `assessTransferability`.
5. Apply volume bounds. Defaults are `1,000 USDT` minimum and `20,000,000 USDT` maximum quote
   volume. SPA/DRV/HOLD candidates are exempt from the minimum because thin priority assets can
   have almost no taker turnover, but they still must satisfy the shared-identity rule.
6. Rank each venue by priority first, then **ascending** quote volume (smallest first), so the
   bounded slots are not consumed by BTC/ETH.
7. Take `--top-per-venue` (default 15), cap total subscriptions at `--max-total` (default 60),
   then prune markets that are not members of a selected group with at least two venues.
8. Rebuild groups every 60 seconds and safely abort removed watchers before deleting their books.

The 30-second v3 selection produced five unique pair-covered subscriptions in three groups:

| Venue   | Symbol           | Base        | Quote volume USD | Group    |
| ------- | ---------------- | ----------- | ---------------: | -------- |
| Gate.io | HOLDSTATION/USDT | HOLDSTATION |         27.82677 | HOLD BSC |
| Gate.io | SPA/USDT         | SPA         |    2,134.5274215 | SPA      |
| Bitget  | HOLD/USDT        | HOLD        |        36,812.78 | HOLD BSC |
| KuCoin  | HOLD/USDT        | HOLD        |     5,779.068564 | HOLD BSC |
| KuCoin  | SPA/USDT         | SPA         | 1,861.7311571836 | SPA      |

The SPA token has both Ethereum and Arbitrum identities, which creates two identity groups for
the same Gate/KuCoin symbol pair. Evaluation is de-duplicated by venue+symbol pair, so one book
pair is simulated only once per one-second evaluation cycle.

## Freshness Rules

Freshness uses local `receivedAt`, never `fetchedAt` and never the exchange timestamp.

- `buyBookAgeMs = detectedAt - buyBook.receivedAt`
- `sellBookAgeMs = detectedAt - sellBook.receivedAt`
- `pairSkewMs = abs(buyBook.receivedAt - sellBook.receivedAt)`
- Both ages must be within `--max-book-age-ms` (default 5,000 ms).
- Pair skew must be within `--max-pair-skew-ms` (default 1,500 ms).
- Books from non-WebSocket sources are rejected before evaluation.
- A pair outside these bounds is recorded as a rejection counter, not as an event.

Do not loosen these thresholds to manufacture events. Sparse venue updates are a market-data
limitation.

## One Fixed 5 USDT L2 Event

Every event requests exactly **5.0 USDT** on the buy venue and reports the executable notional,
which is capped at 5.0. The calculation uses `walkBuyAsks`, `walkSellBids`, and
`simulateWalkTrade` from `scripts/lib/tick-backtest.ts`:

1. Walk the buy ask levels with 5 USDT.
2. Walk the sell bid levels with the acquired base amount.
3. Charge both taker fees. Use the public market fee when available, otherwise 10 bps per side.
   Optional `--taker-fee-bps gateio=2.97,bitget=2,...` overrides are applied per venue.
4. Report gross bps, fee bps, net bps, and PnL in USDT for that L2 snapshot.

The 20-level book is retained for audit, but execution walks only until 5 USDT is filled. Far
levels cannot increase `executableNotionalUsd` beyond 5.

Events are deduplicated by unique executable book state, not by timer alone. The fingerprint is:

`buy VWAP at 5U | sell VWAP at 5U | netBps rounded to 4 dp | executableNotionalUsd`

If both legs refresh but those executable economics are unchanged, the event is suppressed
regardless of elapsed time. A changed fingerprint is still subject to the short time cooldown
(default 3,000 ms) to avoid intra-second churn. The event contains:

`eventId`, `detectedAt`, `base`, `identityKey`, `buyVenueId`, `buySymbol`, `sellVenueId`,
`sellSymbol`, `buyReceivedAt`, `sellReceivedAt`, `buyBookAgeMs`, `sellBookAgeMs`, `pairSkewMs`,
`requestedNotionalUsd`, `executableNotionalUsd`, `buyVwap`, `sellVwap`, `grossBps`, `feeBps`, `netBps`, `pnlUsd`,
`identityMatch`, `transferVerdict`, `inventoryMode`, raw `buyBids`/`buyAsks`/`sellBids`/
`sellAsks`, and `dataSource: 'websocket_l2'`.

`inventoryMode` follows the transfer verdict:

- `transferable` -> `transfer_or_inventory`
- `one-way` or `blocked` -> `inventory_only`

Unknown transfer metadata is not promoted to a transfer claim.

## Persistence

The tool writes two independent artifacts by default:

- SQLite: `data/ticks/realtime-candidates.sqlite`
- JSONL: `data/ticks/realtime-candidates.jsonl`

This is separate from `data/ticks/ws-ticks.sqlite`. SQLite stores full event rows and status rows;
JSONL stores one JSON object per line (`candidate_event` or `status`). `ws_unsupported` status is
written to both. No API keys, account identifiers, signatures, or order endpoints are used.

## CLI

```powershell
npx tsx scripts/discover-realtime-candidates.ts `
  --venues gateio,bitget,kucoin,htx `
  --top-per-venue 10 `
  --max-total 30 `
  --min-volume-usd 1000 `
  --max-volume-usd 20000000 `
  --reselect-ms 60000 `
  --eval-ms 1000 `
  --max-pair-skew-ms 1500 `
  --max-book-age-ms 5000 `
  --cooldown-ms 3000 `
  --min-net-bps 0 `
  --taker-fee-bps gateio=2.97,bitget=2 `
  --depth 20 `
  --duration-ms 0 `
  --proxy socks5://127.0.0.1:10808
```

`--duration-ms 0` means run until SIGINT/SIGTERM. Defaults match the command except the smoke
runs below use finite durations and smaller subscription caps.

## Actual Smoke Evidence

### Long-run event count

The user-confirmed long-running captures persisted **108 real HOLD event rows**. These are raw
book-state observations, not 108 independent opportunities: the 5-minute subset contained only two
distinct executable economics. Never sum PnL across repeated snapshots or treat row count as an
opportunity count.

### Authoritative 30-second result

Command shape: Gate/Bitget/KuCoin plus one unsupported venue, top 5 per venue, max 15, 30 seconds,
proxy `socks5://127.0.0.1:10808`.

Observed result:

- subscriptions: **15**
- selected groups: **3**
- valid books: **1,814**
- evaluations: **208**
- events: **0**
- rejections: `book_unavailable=58`, `pair_skew=40`, `stale_buy=34`, `stale_sell=30`,
  `identity_mismatch=18`

No thresholds were changed to turn those zeros into events.

The low group count is expected from independent per-venue thin selection: the smallest eligible
symbols on Gate, Bitget, and KuCoin do not overlap much. The subsequent pair-pruning build reduced
the same setup to five unique pair-covered subscriptions across the HOLD and SPA groups.

### 60-second per-symbol update evidence

Observed subscriptions and book counts:

| Venue   | Symbol           | Books in 60s |
| ------- | ---------------- | -----------: |
| Gate.io | HOLDSTATION/USDT |            2 |
| Gate.io | SPA/USDT         |            6 |
| Gate.io | DRV/USDT         |          109 |
| Bitget  | HOLD/USDT        |           41 |

Totals: **158 valid books**, **2 stream errors**. Gate HOLD updates were extremely sparse, roughly
one snapshot every 54 seconds in this window, so most HOLD pairing attempts failed freshness or skew
checks. That is a venue update-cadence limitation, not evidence that the threshold is too strict.

Bitget reported `market_not_found` for SPA and DRV in this run. DRV is present only on Gate among
the three allowed WS venues; HTX/MEXC cannot provide the other side. A WS-to-WS DRV candidate is
therefore structurally unavailable in this allowlist.

### Longer HOLD event evidence

A 5-minute run produced real persisted HOLD events. Two representative events used:

- buy: `bitget HOLD/USDT`
- sell: `gateio HOLDSTATION/USDT`
- identity: same BSC contract (`0xff583d...8888`)
- `requestedNotionalUsd`: `5`
- `executableNotionalUsd`: `5`
- `grossBps`: `39.801366764995083579154375614552605704`
- `feeBps`: `30.0796027335299901671583087512291052114`
- `netBps`: `9.7217640314650934119960668633235004926`
- `pnlUsd`: `0.0048608820157325467059980334316617502463`
- `pairSkewMs`: `1120` and `1397` in the reported events
- `transferVerdict`: `transferable`
- `inventoryMode`: `transfer_or_inventory`
- `dataSource`: `websocket_l2`

The 5-minute subset wrote **20 HOLD event rows but only two distinct executable economics**; the
complete long-running captures totalled **108 HOLD event rows**. The remaining rows were repeated
observations with identical buy VWAP, sell VWAP, rounded net bps, and executable notional. They
are not independent opportunities, and their PnL must never be summed. The current fingerprinting
build emits only when one of those executable inputs changes.

Account-fee example: in the focused HOLD fixture, `--taker-fee-bps gateio=2.97,bitget=2` produces
fee bps near `4.97`, net bps near `4.76`, and PnL near `0.00238 USDT` for the fixed 5 USDT
snapshot. These are still research estimates, not realized PnL.

### Account-fee smoke (90 seconds)

Command used `--taker-fee-bps gateio=2.97,bitget=2`. Observed:

- subscriptions: **5**
- groups: **3**
- valid books: **3,533**
- evaluations: **680**
- events: **1**
- route: buy `bitget HOLD/USDT` -> sell `gateio HOLDSTATION/USDT`
- `grossBps`: `28.9544317846969846`
- `feeBps`: `4.9785994662400550` (replacing the public-fee example near `30.08` bps)
- `netBps`: `23.9758323184569296`
- `pnlUsd`: `0.0119879161592285`
- `pairSkewMs`: `109`

This confirms that per-venue account fee overrides flow through the fixed 5 USDT L2 calculation.
It remains a research snapshot, not realized PnL.

## WebSocket Limits

- `watchOrderBook` update cadence is venue-specific. Requesting depth 20 does not guarantee that
  every depth change is delivered, and it does not mean updates are BBO-only. Snapshot counts above
  measure callback cadence, not market liquidity or executable depth.
- Gate HOLD was observed at roughly 54-second gaps in one 60-second window; stale/skew rejection is
  expected. Do not lower freshness limits to compensate.
- The completed 10-minute HOLD trade sync recorded **23 public trades, all on Bitget HOLD, and 0**
  on Gate HOLDSTATION for the full 10 minutes. The HOLD candidate is therefore L2-only evidence:
  displayed Gate bid depth does not imply fills or even prints on that leg.
- DRV has only one WS-capable venue in the allowlist. SPA/DRV/HOLD coverage outside Gate/Bitget/
  KuCoin remains an explicit unsupported-venue limitation.
- This tool has no queue-position model, no latency-to-fill model, no maker fill proof, no
  inventory ledger, and no exchange order submission. It does not prove that a displayed L2 book
  would fill at the simulated size.
- Transfer verdicts depend on public currency metadata and may be stale. They are labels, not
  operational transfer instructions.

## Validation

Focused test command:

```powershell
npx vitest run scripts/tests/realtime-candidate-discovery.test.ts --reporter=verbose
```

Result: **7 tests passed**. Coverage includes HOLD/HOLDSTATION identity aliasing, thin-volume
ordering and bounds, per-venue account-fee overrides, receivedAt-based skew rejection, fixed
5 USDT event math, executable-state de-duplication, and explicit unsupported persistence.

The new module, CLI, and focused test pass strict direct TypeScript checking and Prettier.
`npm run typecheck` passes. The repository-wide `npm run test:types` still reports numerous
pre-existing errors in unrelated executor, storage, and analysis scripts; those files are outside
this change's allowed write scope.

## Files

- `scripts/discover-realtime-candidates.ts` - runnable CLI
- `scripts/lib/realtime-candidate-discovery.ts` - selector, evaluator, runner, and persistence
- `scripts/tests/realtime-candidate-discovery.test.ts` - focused tests
- `docs/realtime-candidate-discovery-20261201.md` - this evidence and design record
