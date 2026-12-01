# Candidate-Pool Exit Quality Analysis (2026-12-01)

## Verdict

**Strictly negative out of sample. No candidate passed the exit-quality gate.**

The train-selected policy (reserve 40%, participation 25%) loses **-56.68 USD** on train versus a hold baseline of **-47.26 USD**, and loses **-54.93 USD** on the frozen test segment versus hold **-43.20 USD**. Test delta versus hold is **-11.73 USD**. There were **0 profitable two-way samples** and **0 true reversals** in the entire sample. All 17 signal-bearing candidates are permanent dislocations; DRV has no forward signal.

## Data Snapshot

- Database: `data/ticks/candidate-pool-research.sqlite`
- Main-file sha256: `37cd93dd2fceed5e57064e26d76a1e7ebf3237ff968d603b41f558948f3bc0db`
- File bytes at hash time: 37,941,248
- Rows read / valid / error / parse error: **4680 / 4680 / 0 / 0**
- Identities / candidates: **18 / 18**
- Observation range (UTC): **2026-12-01T14:01:49.395Z to 2026-12-01T15:28:18.576Z** (86.5 minutes)
- Chronological 70/30 split cutoff (UTC): **2026-12-01T15:02:21.821Z**; train rows 3276, test rows 1404
- Analysis generated at (UTC): **2026-12-01T15:28:35.223Z**

The sampler was still appending at the time of the run. The row count above is the SQLite snapshot read by this analysis; the main-file hash is the loader's file hash at open time and the WAL may contain rows appended after that hash.

## Baseline Reference

The supplied negative baseline (same 2026-12-01 research family) was: train net **-17.7493 USD** vs hold **-14.8096 USD**; test net **-21.1815 USD** vs hold **-15.4714 USD**; 30 filled batches; realized **+43.7 USD** vs unrealized **-82.6 USD**; `insufficient_inventory` **1,302** rejections. The analysis below uses a different normalized inventory scale (100.00 USD per identity, 50% inventory), so absolute USD is not directly comparable; the sign and structural conclusion are the same.

## Method

### Direction, depth and balance statistics

Every observation is expanded into both directions:

- forward: buy at the stored low venue ask, sell at the stored high venue bid;
- reverse: buy at the stored high venue ask, sell at the stored low venue bid.

For each `identity + buyVenue -> sellVenue` group we report sample count, observable episodes (contiguous signals separated by more than 60000 ms), full-size participation (executed base value / target notional), sell-venue bid depth in base and USD, buy-leg USDT need, sell-leg base need, sellable price (best bid), buyback price (same venue best ask), reverse sell price (other venue best bid), and all-bid-depth versus buyback-cash-need.

### Reserve policy

Each identity is simulated independently with **100.00 USD capital**, **50% initial inventory**, split 50/50 between the two venues and **50% USDT**. Initial base is bought at the first visible ask; final base is marked at the executable bid after fees. A forward sale may never take the selling venue's base below `reserveFraction × initial base`. The same reserve floor applies to the reverse direction. Each entry also uses `participationRate × 20.00 USD` as its quote cap. Net PnL is final equity minus initial capital; it includes the mark-to-market change of all remaining inventory, not only realized spread. `signalSpreadPnlUsd` is the sum of buy-leg-cost-based spread estimates and is deliberately reported separately from `ledgerRealizedPnlUsd` (proceeds minus the actual inventory cost basis).

The accounting check is `final equity = initial capital + ledger realized PnL + inventory unrealized PnL`. Each venue maintains quantity and weighted remaining-inventory cost. A buy adds the complete quote spent to the receiving venue's cost basis; a sale removes cost in proportion to base quantity sold. Realized PnL is net sale proceeds minus the removed cost basis. Unrealized PnL is final executable liquidation value minus the weighted cost basis of the remaining quantity. This preserves base-denominated buy fees and residual quantities without assigning latest-trade proceeds to unsold inventory. The pure `reconcileReservePolicyResult` helper validates the identity and rejects UNKNOWN rather than treating missing values as zero.

### Forward reversal

For every forward episode, 30s/60s/300s reversals use the latest observation after the entry and at or before the horizon (minimum 50% of the horizon). The reversal fields are:

- `reversionBps`: entry mid-price gap minus horizon mid-price gap (positive = gap narrowed);
- `reverseRoundTripBps`: entry cash flow plus exit sell proceeds minus buyback cash cost, where buyback walks the sell-venue ask book **by base quantity**; true reversal is true only when this round trip is non-negative;
- status `UNKNOWN` when the horizon is beyond the split end, no future snapshot exists, or the future book is stale/missing. UNKNOWN is never treated as zero return.

### Train/test and no future data

The split is chronological by the full observation time range. Reserve and participation are selected only on train net PnL; the test segment is evaluated once with the frozen policy. Episodes are built per split, and a reversal horizon that crosses the split end is UNKNOWN. No future observation is used to select a candidate, threshold, reserve or participation rate.

## Train/Test Results

Selected policy: **reserve 40%**, **participation 25%**.

| Split | Net PnL USD | Hold PnL USD | Delta vs hold USD | Signal-spread PnL USD | Ledger realized USD | Forward trades | Reverse trades | Unknown candidates |
| ----- | ----------: | -----------: | ----------------: | --------------------: | ------------------: | -------------: | -------------: | -----------------: |
| Train |      -56.68 |       -47.26 |             -9.42 |                 55.01 |              -11.10 |             42 |              0 |                  0 |
| Test  |      -54.93 |       -43.20 |            -11.73 |                 52.44 |              -11.53 |             43 |              0 |                  0 |

Policy grid (all reserve/participation combinations; train selection uses only the train rows):

| Split | Reserve | Participation | Net PnL USD | Hold PnL USD | Delta vs hold USD | Signal-spread PnL USD | Ledger realized USD | Forward trades | Reverse trades |
| ----- | ------: | ------------: | ----------: | -----------: | ----------------: | --------------------: | ------------------: | -------------: | -------------: |
| train |     40% |           25% |      -56.68 |       -47.26 |             -9.42 |                 55.01 |              -11.10 |             42 |              0 |
| train |     40% |           50% |      -56.73 |       -47.26 |             -9.47 |                 54.96 |              -11.22 |             28 |              0 |
| train |     30% |           25% |      -58.46 |       -47.26 |            -11.20 |                 64.20 |              -12.95 |             55 |              0 |
| train |     30% |           50% |      -58.71 |       -47.26 |            -11.45 |                 63.95 |              -13.24 |             30 |              0 |
| train |     40% |           10% |      -59.28 |       -47.26 |            -12.03 |                 56.34 |              -10.96 |            109 |              0 |
| train |     20% |           25% |      -60.18 |       -47.26 |            -12.93 |                 73.44 |              -14.76 |             58 |              0 |
| train |     20% |           50% |      -60.69 |       -47.26 |            -13.43 |                 72.94 |              -15.26 |             32 |              0 |
| train |     30% |           10% |      -61.53 |       -47.26 |            -14.27 |                 65.72 |              -12.78 |            126 |              0 |
| train |     20% |           10% |      -63.77 |       -47.26 |            -16.51 |                 75.10 |              -14.59 |            145 |              0 |
| test  |     40% |           25% |      -54.93 |       -43.20 |            -11.73 |                 52.44 |              -11.53 |             43 |              0 |
| test  |     40% |           50% |      -54.96 |       -43.20 |            -11.76 |                 52.41 |              -11.57 |             29 |              0 |
| test  |     30% |           25% |      -57.11 |       -43.20 |            -13.92 |                 61.15 |              -13.48 |             56 |              0 |
| test  |     30% |           50% |      -57.20 |       -43.20 |            -14.01 |                 61.06 |              -13.57 |             30 |              0 |
| test  |     40% |           10% |      -57.36 |       -43.20 |            -14.17 |                 53.59 |              -11.47 |            112 |              0 |
| test  |     20% |           25% |      -59.29 |       -43.20 |            -16.09 |                 69.87 |              -15.41 |             57 |              0 |
| test  |     20% |           50% |      -59.45 |       -43.20 |            -16.25 |                 69.71 |              -15.57 |             30 |              0 |
| test  |     30% |           10% |      -59.91 |       -43.20 |            -16.71 |                 62.54 |              -13.35 |            127 |              0 |
| test  |     20% |           10% |      -62.45 |       -43.20 |            -19.25 |                 71.49 |              -15.22 |            147 |              0 |

The signal-spread estimate remains large and positive (55.01 train, 52.44 test), but actual ledger-realized PnL is negative (-11.10 train, -11.53 test) and final equity includes the unpriced/residual inventory mark-to-market. The difference is the accounting illusion that produced the baseline's +43.7 USD realized / -82.6 USD unrealized split.

## Actual Ranking

Ranking is ordered by frozen-policy test net PnL. "Test 2-way depth / profitable" counts observations where both directions have executable depth at the reference notional / both directions have positive net edge. "True reversals" counts episodes with a non-negative forward+reverse round trip at any horizon.

| Rank | Candidate | Direction | Transfer | Test fwd episodes | Test 2-way depth / profitable | Test fwd / rev trades | True reversals | Test net USD | Test hold USD | Test delta vs hold | Max inventory offset USD | Unhedged exposure USD | Verdict / action |
| ---: | --------- | --------- | -------- | ----------------: | ----------------------------: | --------------------: | -------------: | -----------: | ------------: | -----------------: | -----------------------: | --------------------: | ---------------- |
|    1 | KOR       | kucoin    | gateio   |    kucoin->gateio |                       blocked |                     1 |         78 / 0 |        3 / 0 |           0/1 |              -0.01 |                    -0.26 |                  0.25 | 25.65            | 25.65 | PERMANENT_DISLOCATION / REMOVE |
|    2 | RAVE      | kucoin    | gateio   |    kucoin->gateio |                       one-way |                     1 |         78 / 0 |        3 / 0 |           0/1 |              -0.42 |                    -0.57 |                  0.15 | 28.57            | 28.57 | PERMANENT_DISLOCATION / REMOVE |
|    3 | DIAM      | kucoin    | gateio   |    kucoin->gateio |                       blocked |                     1 |         78 / 0 |        3 / 0 |           0/1 |              -0.48 |                    -0.31 |                 -0.17 | 29.38            | 29.38 | PERMANENT_DISLOCATION / REMOVE |
|    4 | SIREN     | gateio    | kucoin   |    gateio->kucoin |                       blocked |                     1 |         78 / 0 |        3 / 0 |           0/1 |              -0.62 |                    -0.48 |                 -0.13 | 27.47            | 27.47 | PERMANENT_DISLOCATION / REMOVE |
|    5 | ZKL       | bitget    | gateio   |    bitget->gateio |                       blocked |                     1 |         78 / 0 |        3 / 0 |           0/1 |              -0.68 |                    -0.54 |                 -0.14 | 28.40            | 28.40 | PERMANENT_DISLOCATION / REMOVE |
|    6 | BLUAI     | bitget    | gateio   |    bitget->gateio |                       one-way |                     1 |         78 / 0 |        2 / 0 |           0/1 |              -0.87 |                    -0.68 |                 -0.19 | 24.82            | 24.82 | PERMANENT_DISLOCATION / REMOVE |
|    7 | ACE       | kucoin    | bitget   |    kucoin->bitget |                       blocked |                     2 |         78 / 0 |        3 / 0 |           0/2 |              -0.91 |                    -1.32 |                  0.42 | 28.94            | 28.94 | PERMANENT_DISLOCATION / REMOVE |
|    8 | HOLD      | bitget    | gateio   |    bitget->gateio |                  transferable |                     3 |         78 / 0 |        3 / 0 |           0/3 |              -0.95 |                    -0.87 |                 -0.09 | 29.24            | 29.24 | PERMANENT_DISLOCATION / REMOVE |
|    9 | DIN       | kucoin    | gateio   |    kucoin->gateio |                       one-way |                     1 |         78 / 0 |        2 / 0 |           0/1 |              -1.19 |                    -1.36 |                  0.17 | 20.87            | 20.87 | PERMANENT_DISLOCATION / REMOVE |
|   10 | UNION     | gateio    | kucoin   |    gateio->kucoin |                       blocked |                     1 |         78 / 0 |        1 / 0 |           0/1 |              -1.21 |                    -1.13 |                 -0.08 | 19.58            | 19.58 | PERMANENT_DISLOCATION / REMOVE |
|   11 | KYO       | kucoin    | gateio   |    kucoin->gateio |                       blocked |                     1 |         78 / 0 |        1 / 0 |           0/1 |              -1.53 |                    -1.72 |                  0.19 | 19.01            | 19.01 | PERMANENT_DISLOCATION / REMOVE |
|   12 | LIT       | htx       | gateio   |       htx->gateio |                       one-way |                     1 |         78 / 0 |        3 / 0 |           0/1 |              -1.85 |                    -1.28 |                 -0.57 | 28.47            | 28.47 | PERMANENT_DISLOCATION / REMOVE |
|   13 | TRVL      | gateio    | kucoin   |    gateio->kucoin |                       blocked |                     1 |         78 / 0 |        3 / 0 |           0/1 |              -4.15 |                    -4.05 |                 -0.10 | 23.84            | 23.81 | PERMANENT_DISLOCATION / REMOVE |
|   14 | OP        | htx       | kucoin   |       htx->kucoin |                       blocked |                     7 |         78 / 0 |        3 / 0 |           0/7 |              -4.16 |                    -2.10 |                 -2.06 | 29.26            | 29.26 | PERMANENT_DISLOCATION / REMOVE |
|   15 | DRV       | htx       | gateio   |       htx->gateio |                  transferable |                     0 |         78 / 0 |        0 / 0 |           0/0 |              -4.96 |                    -4.96 |                  0.00 | 0.00             | 0.00  | NO_SIGNAL / REMOVE             |
|   16 | SPA       | htx       | gateio   |       htx->gateio |                  transferable |                     1 |         78 / 0 |        3 / 0 |           0/1 |              -5.10 |                    -3.34 |                 -1.76 | 28.04            | 28.04 | PERMANENT_DISLOCATION / REMOVE |
|   17 | MLN       | gateio    | htx      |       gateio->htx |                       one-way |                     1 |         78 / 0 |        1 / 0 |           0/1 |              -8.17 |                    -8.04 |                 -0.13 | 17.35            | 17.35 | PERMANENT_DISLOCATION / REMOVE |
|   18 | 4STOCK    | htx       | gateio   |       htx->gateio |                       blocked |                     1 |         78 / 0 |        3 / 0 |           0/1 |             -17.67 |                   -10.18 |                 -7.49 | 26.57            | 26.57 | PERMANENT_DISLOCATION / REMOVE |

Only **KOR** and **DRV** have a test delta versus hold that is not negative in this snapshot; neither has a profitable two-way sample or a true reversal. KOR is still a permanent dislocation; DRV has no forward signal.

## Why Inventory Becomes One-Sided

- Across all 18 candidate pairs there were **4,100 forward executable samples but 0 reverse executable samples**. Depth existed on both sides (4,680 two-way-depth samples), but there were **0 profitable two-way samples**.
- Median reverse net edge ranges from **-7,252.6 bps** to **-463.7 bps** across candidates. The high venue's ask is far above the bid at which inventory was sold, so buying back at the same venue is deeply negative even when its bid depth is large.
- Median all-bid depth / buyback cash need averages **411.9x** across candidates. Depth is therefore not the binding constraint; the binding constraint is the permanent price gap. Visible bid liquidity cannot fund a buyback at a better price.
- Example LIT (HTX -> Gate.io): 30s forward+reverse round trip is about **-285 bps (~-0.57 USD on a $20 reference order)** in train and **-401 bps (~-0.80 USD)** in test; the 60s values are approximately **-399 bps** and **-353 bps**. It never reaches a non-negative round trip.
- Example MLN (Gate.io -> HTX): both train and test show approximately **-20,200 bps** round trip, about **-40.4 USD on a $20 reference order** (about -20.2 USD on a $10 order). The apparent multi-thousand-bps forward "edge" is exactly the permanent dislocation that cannot be exited.
- Consequently repeated forward executions drain the high venue's base inventory into its reserve floor while the low venue accumulates base that cannot be sold back at a profit. Reserve policy changes the speed of the drain and the size of the residual mark, but cannot create a two-way exit when reverse net edge is negative at every observation.

## UNKNOWN Statistics

Row-level Unknowns:

- Missing book: 0; empty side: 0; stale: 0; missing identity: 0; missing transfer evidence: 0; missing buy/sell venue: 0/0.

Forward reversal status:

- Train: 30 episodes; 30s observed 30, 60s observed 30, 300s observed 28; UNKNOWN 0/0/2 at 30/60/300s.
- Test: 26 episodes; 30s observed 26, 60s observed 26, 300s observed 25; UNKNOWN 0/0/1 at 30/60/300s (all `beyond_split_end`).
- True reversal episodes: **0 train / 0 test**.

## Next-Round Candidate Pool and Parameters

- **ADD: none.** No candidate has profitable two-way execution or a true reversal in train.
- **WATCH: none.**
- **REMOVE: all 18 candidates:** KOR|kucoin|gateio, RAVE|kucoin|gateio, DIAM|kucoin|gateio, SIREN|gateio|kucoin, ZKL|bitget|gateio, BLUAI|bitget|gateio, ACE|kucoin|bitget, HOLD|bitget|gateio, DIN|kucoin|gateio, UNION|gateio|kucoin, KYO|kucoin|gateio, LIT|htx|gateio, TRVL|gateio|kucoin, OP|htx|kucoin, DRV|htx|gateio, SPA|htx|gateio, MLN|gateio|htx, 4STOCK|htx|gateio.
- **Parameters if the research pipeline must continue observing the current universe:** reserve **40%**, participation **25%**, capital 100.00 USD per identity, initial inventory 50%. These parameters are not a deployment recommendation; they are only the least-negative train policy among the tested grid, and the frozen test result is still negative.

## Limitations

- Public top-10 L2 snapshots only; no private order/fill evidence, no queue position, no partial-FOK observation, and no atomic two-leg confirmation.
- One observation per roughly 20-second cycle; intra-cycle fills and slippage are unobservable. Horizon reversals therefore use the closest snapshot at or before the horizon (minimum 50% of the horizon).
- No transfer or withdrawal is assumed. The identity evidence is the stored candidate row, not an independent on-chain verification. Transfer verdicts include blocked, one-way and transferable rows, but none is credited with a transfer.
- Initial inventory is a normalized paper acquisition at the first visible ask; final inventory is marked at the executable bid. If final bid depth cannot liquidate a position, the result is marked UNKNOWN with `unpriced_final_inventory` rather than silently marked at zero.
- The analysis does not apply exchange amount steps or minimum notional filters; the reference order is a fixed 20.00 USD quote cap. This makes the direction and depth statistics comparable but not exchange-order-ready.
- The sample covers one session of about 86.5 minutes and 18 candidate pairs. It cannot establish persistence across sessions, market regimes or withdrawal-route changes.

## Reproduction

```powershell
npx tsx scripts/analyze-candidate-pool-exit-quality.ts --db data/ticks/candidate-pool-research.sqlite --out data/backtests/candidate-pool-exit-quality-20261201 --train-fraction 0.7 --reserve-fractions 0.2,0.3,0.4 --horizons-ms 30000,60000,300000
npx vitest run scripts/tests/candidate-pool-exit-quality.test.ts --reporter=dot
npm run typecheck
npx prettier --check scripts/analyze-candidate-pool-exit-quality.ts scripts/tests/candidate-pool-exit-quality.test.ts docs/candidate-exit-quality-20261201.md
```

Outputs: `exit-quality-analysis.json`, `direction-stats.csv`, `pair-stats.csv`, `episodes.csv`, `policy-grid.csv`, `candidate-policy.csv`, `ranking.csv` in `data/backtests/candidate-pool-exit-quality-20261201/`.
