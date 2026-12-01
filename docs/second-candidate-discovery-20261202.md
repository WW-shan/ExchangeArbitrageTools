# Gate/Bitget Second Active Candidate: Discovery, Identity Fix, and Negative Acceptance

Date: 2026-12-02 (Asia/Singapore)

Status: **STOPPED — second candidate rejected as unproven; combined WLFI/OPEN analysis remains `INSUFFICIENT_DATA`.**

## Scope and ownership

This work was limited to public market data, research selection, metadata identity validation, and replay analysis. No private API, balance read, order placement, transfer, or live-process change was made.

The identity fix in this delivery is confined to:

- `scripts/lib/market-metadata-capture.ts`
- `scripts/capture-market-metadata.ts`

The ledger agent must not modify those two files while this change is pending. The following files are also part of this research delivery:

- `scripts/lib/active-candidate-selection.ts`
- `scripts/select-active-candidates.ts`
- `scripts/tests/active-candidate-selection.test.ts`
- `scripts/tests/market-metadata-capture.test.ts`
- `docs/second-candidate-discovery-20261202.md`

Other modified files in the worktree, including `scripts/analyze-active-replay.ts`, `scripts/backtest-maker-queue.ts`, `scripts/lib/maker-queue.ts`, and `scripts/tests/maker-queue.test.ts`, belong to the separate ledger-agent scope and were not edited here.

## Identity defect found and fixed

The first generated `market-metadata.json` was invalid for WLFI:

- Gate WLFI was attached to BSC `0x4747...` instead of Ethereum `0xda5e...`.
- Bitget WLFI had no contract evidence.
- `assetIdentities` was empty while `canBacktest` was still `true`.

That would have mixed WLFI BSC and ETH in the same research ledger. It is now rejected by construction.

`capture-market-metadata.ts` now accepts explicit identity requests:

```text
--identity WLFI/USDT=ethereum:0xda5e1988097297dcdc1f90d4dfe7909e847cbef6
--identity OPEN/USDT=bsc:0xa227cc36938f0c9e09ce0e64dfab226cad739447
```

`buildMarketMetadataCapture` now:

- matches exactly the requested normalized chain and contract;
- requires evidence on every requested venue;
- records all matching venue evidence in `assetIdentities`;
- fails closed with `asset_identity_request_missing`, `identity_venue_evidence_missing`, or `identity_evidence_mismatch` instead of treating an empty identity list as valid.

The regenerated `data/backtests/second-candidate-20261202/market-metadata.json` contains:

- WLFI: `ethereum:0xda5e1988097297dcdc1f90d4dfe7909e847cbef6`, evidence from Gate ERC20 and Bitget ERC20, `VERIFIED`.
- OPEN: `bsc:0xa227cc36938f0c9e09ce0e64dfab226cad739447`, evidence from Gate BEP20 and Bitget BEP20, `VERIFIED`.
- `assetIdentities` has two entries and `validation.canBacktest=true` only because both identities have two-venue evidence.

The active-replay metadata independently re-verified both identities; no BSC contract is attached to WLFI.

## Discovery and candidate selection

Command used a fresh Gate/Bitget-only public WS discovery database for about five minutes:

```powershell
npx tsx scripts/discover-realtime-candidates.ts `
  --venues gateio,bitget --top-per-venue 30 --max-total 60 `
  --priority-bases '' --reselect-ms 30000 --eval-ms 1000 `
  --taker-fee-bps gateio=2.97,bitget=2 `
  --activity-pin-count 4 --activity-window-ms 180000 `
  --activity-pin-ttl-ms 240000 --activity-short-episode-ms 30000 `
  --duration-ms 300000 `
  --db data/ticks/gate-bitget-discovery-20261202.sqlite `
  --jsonl data/ticks/gate-bitget-discovery-20261202.jsonl `
  --proxy socks5://127.0.0.1:10808
```

Observed discovery facts:

- 5 selection rounds, 146 candidate events, 44 episodes (39 transient, 5 persistent).
- 908 real public WS trades inserted; Gate 489 and Bitget 419.
- 124 events had `BOTH_SIDES` trade evidence.
- `reverseExecutableEpisodes = 0`.

The selector considers real public aggressor trades on both venues, valid dual-book L2 events, identity verification, transient episodes, and recency. Spread magnitude is deliberately **not** part of the ranking score.

Selection results:

- 136 Gate/Bitget identity groups evaluated.
- 3 eligible identity rows; because both OPEN ETH and OPEN BSC share the same symbol/address variant, only two distinct bases were selected.
- Selected WLFI `ethereum:0xda5e...` and OPEN `bsc:0xa227...` for capture.
- The separate OPEN `ethereum:0xa227...` identity row was disclosed in the selector report but **not re-captured**; OPEN was captured once as BSC only. There is no second OPEN ledger and no mixed-chain OPEN book.

Discovery-window evidence:

| Base |           Contract |   Gate trades | Bitget trades | Valid L2 events | BOTH_SIDES events | Transient episodes | Warning                                   |
| ---- | -----------------: | ------------: | ------------: | --------------: | ----------------: | -----------------: | ----------------------------------------- |
| WLFI | ethereum:0xda5e... |           117 |            48 |             101 |                98 |                 23 | multiple contracts share Gate WLFI market |
| OPEN |      bsc:0xa227... | 11 (all sell) |            82 |              13 |                13 |                  2 | Gate trade activity one-sided             |

OPEN was retained only for a truthful replay test. It was never considered proven or profitable.

## Capture

`capture-active-replay.ts` rejects two groups with the same venue pair, so it could not directly capture two Gate/Bitget groups. Without modifying that tool, the capture used its existing public primitives:

- `capture-ws-ticks.ts` for Gate/Bitget L2 books for WLFI and OPEN.
- `capture-public-trades.ts` for Gate/Bitget public trades for the same bases.

Both wrote to a combined research DB, then the DB was split into independent per-contract replay databases with separate `active_replay_sessions` rows. No WLFI ETH and WLFI BSC ledger is shared.

Capture duration: 811 seconds (13 min 31 s), including the required valuation tail. Results:

- 4,450 valid L2 book rows, 0 book errors.
- 319 public trades, 0 unknown aggressors, 0 missing exchange timestamps.
- WLFI: Gate 2,822 books / 214 trades; Bitget 1,258 books / 76 trades.
- OPEN: Gate 165 books / **0 trades**; Bitget 205 books / 29 trades.

The OPEN Gate leg produced no public trade for the entire capture. The Gate book also had a 101,422 ms maximum book gap. This is a real negative observation, not a data gap to be filled by assumption.

## Replay setup

The analysis used the fixed research strategy:

- 30-second order interval and TTL;
- 5 USDT order notional;
- 5 bps minimum net signal;
- 2 s maximum reference-book age;
- 1 s maximum cross-venue gap;
- 10 USDT shared portfolio cap across the two independent databases;
- 90 s valuation tail;
- `risk_averse` and `touch_fill` queue models;
- 70/30 chronological train/test split.

The split windows were train 480.5 s and test 205.9 s. The fixed research gate requires at least 30 minutes per split, so the result is necessarily `INSUFFICIENT_DATA` even where simulated fills exist.

Metadata and fee checks:

- WLFI: Gate `ethereum:0xda5e...`, Bitget `ethereum:0xda5e...`; fees Gate 2.97 bps, Bitget 2 bps.
- OPEN: Gate `bsc:0xa227...`, Bitget `bsc:0xa227...`; same account-fee layers.
- `active-replay-markets.json` has `strictReady=true`, no fee fallback, and no identity failures.

## Results

### WLFI — real queue activity, still not a strict result

WLFI had healthy data on both venues. Simulated queue results (known net is **not** a complete net when unknown PnL is nonzero):

| Direction      | Model       | Split | Orders | Fills | Full / Partial | Known net USD | Known vs hold USD | Unknown PnL orders |
| -------------- | ----------- | ----- | -----: | ----: | -------------: | ------------: | ----------------: | -----------------: |
| Gate -> Bitget | risk_averse | train |     15 |    11 |         11 / 0 | 0.08800958754 |     0.12036458754 |                  1 |
| Gate -> Bitget | risk_averse | test  |      6 |     3 |          2 / 1 | 0.00465184195 |     0.01812684195 |                  1 |
| Gate -> Bitget | touch_fill  | train |     15 |    13 |         13 / 0 | 0.09918740703 |     0.13664740703 |                  2 |
| Gate -> Bitget | touch_fill  | test  |      6 |     4 |          4 / 0 |  0.0166312671 |      0.0217362671 |                  1 |
| Bitget -> Gate | risk_averse | train |     15 |     0 |          0 / 0 |             — |                 — |                  0 |
| Bitget -> Gate | risk_averse | test  |      6 |     1 |          0 / 1 | 0.00357029934 |     0.00217624934 |                  0 |
| Bitget -> Gate | touch_fill  | train |     15 |     7 |          7 / 0 | 0.05768274082 |     0.08903515526 |                  0 |
| Bitget -> Gate | touch_fill  | test  |      6 |     4 |          4 / 0 | 0.01413747299 |     0.01910152669 |                  0 |

Interpretation: WLFI has genuine two-way public activity and simulated queue fills in both directions, but forward fills still contain unknown hedge PnL and both splits are far below the 30-minute gate. It is a research lead, not a strict positive result.

### OPEN — rejected as second candidate

OPEN had zero fills in every direction and model:

| Direction      | Model       | Train orders / fills | Test orders / fills | Result                |
| -------------- | ----------- | -------------------: | ------------------: | --------------------- |
| Gate -> Bitget | risk_averse |                6 / 0 |               1 / 0 | no WS aggressor fills |
| Gate -> Bitget | touch_fill  |                6 / 0 |               1 / 0 | no WS aggressor fills |
| Bitget -> Gate | risk_averse |                6 / 0 |               2 / 0 | no WS aggressor fills |
| Bitget -> Gate | touch_fill  |                6 / 0 |               2 / 0 | no WS aggressor fills |

OPEN health was `DEGRADED` with `no_trades:gateio` and `one_sided_trade_activity:gateio`. The second candidate is therefore **not valid** and must not be presented as a second market or as a source of return.

### Combined portfolio

Both `risk_averse` and `touch_fill` are `INSUFFICIENT_DATA`, with `split_thresholds_not_met`. There is no strict positive curve, no proven second market, and no claim that the combined WLFI/OPEN portfolio is profitable.

Transfer feasibility is also negative/unknown:

- WLFI Gate -> Bitget: target deposit disabled.
- WLFI Bitget -> Gate: withdrawal fee is about 1,414 bps of a 5 USDT order.
- OPEN Gate -> Bitget: source withdraw disabled.
- OPEN Bitget -> Gate: withdrawal fee is about 297.7 bps of a 5 USDT order.

## Artifacts

- Discovery DB: `data/ticks/gate-bitget-discovery-20261202.sqlite`
- Discovery JSONL/log: `data/ticks/gate-bitget-discovery-20261202.jsonl`, `data/ticks/gate-bitget-discovery-20261202.log`
- Candidate report: `data/backtests/second-candidate-20261202/candidate-report.json`
- Active selection: `data/backtests/second-candidate-20261202/selection.json`
- Corrected metadata: `data/backtests/second-candidate-20261202/market-metadata.json`
- Capture DB: `data/ticks/second-candidate-20261202/combined.sqlite`
- Split replay DBs: `data/ticks/second-candidate-20261202/replay/active-replay-wlfi-20261202.sqlite`, `data/ticks/second-candidate-20261202/replay/active-replay-open-20261202.sqlite`
- Replay markets: `data/backtests/second-candidate-20261202/active-replay-markets.json`
- Full analysis: `data/backtests/second-candidate-20261202/analysis-report.json`
- Per-market table: `data/backtests/second-candidate-20261202/per-market-summary.csv`

## Verification

- `npx vitest run scripts/tests/market-metadata-capture.test.ts scripts/tests/active-candidate-selection.test.ts --reporter=dot`: 10/10 passed.
- `npm run typecheck`: passed.
- Prettier check/write: passed for the identity and selector files.
- No private API, no order placement, no live balance read, no commit, no push.
