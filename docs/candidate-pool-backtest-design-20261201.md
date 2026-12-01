# Candidate-Pool Cross-Venue Inventory Backtest (2026-12-01)

## Verdict

**`SAMPLE_INSUFFICIENT`**, with a negative economic result.

The current quality-gated run has 23 train and 19 test independent episodes, below the configured minimum of 30. The test has **zero selected directions and zero batches**, so its strategy value equals the buy-and-hold value. Public L2 depth is still only an **`OBSERVED_UPPER_BOUND`** evidence source: there is no private fill or atomic two-leg confirmation.

## Inputs and Schema

Current run input:

- `data/ticks/candidate-pool-research.sqlite`
- First 3,168 chronological observations were used because the capture database is still append-only/live.
- 3,168 rows/events, 18 stored identities, 18 candidate bases.
- SHA-256 and exact available-row count are recorded in the JSON `data.databases` evidence.
- Tables inspected: `candidate_pool_runs`, `candidate_pool_cycles`, `candidate_pool_observations`.

The loader checks required observation columns with `PRAGMA table_info` before reading. Identity comes exclusively from the stored `identity_key`; symbols and composite/union keys are never used to infer identity.

Public exchange metadata was read only through `socks5://127.0.0.1:10808` using public `loadMarkets()`. No private endpoint, credential, order, withdrawal, or transfer was used.

## Account and Execution Rules

- One shared account starts with 1,000 USDT, split into independent venue ledgers of 250 USDT: Gate.io, Bitget, KuCoin, and HTX.
- Initial inventory uses 30% of capital, allocated once across the 18 identities and their pairs. No fixed 5/10/20 USDT per symbol or snapshot and no repeated capital injection.
- Seed inventory is acquired from the first observed venue book using actual amount steps, minimum amount/notional, depth, and buy fee in base.
- At most one global batch can be active. A decision arriving before execution is rejected as `batch_in_progress`.
- Every candidate event evaluates both stored directions. Direction readiness requires both venue ledgers to hold the required USDT and base.
- Event dedupe uses stored identity, unordered venue pair, base, and a 1-second price window.
- Execution uses decision time plus 1,000 ms latency and only books with `received_at <= execution_time`. Future books are excluded.
- No-fill reasons include stale, missing, one-sided, price-step mismatch, cross-venue gap, and insufficient depth.
- Transfers are never assumed. Blocked rows cannot move coins; transferable/one-way rows are still treated with inventory only.

### Fee and PnL Formulas

`gross_base = floor_to_step(executable base at max batch size, buy_amount_step)`

`buy_fee_base = ceil_to_step(gross_base * buy_fee_bps / 10000, buy_amount_step)`

`net_base = gross_base - buy_fee_base`

`sell_gross = executable bid depth for net_base`

`sell_net = sell_gross - sell_gross * sell_fee_bps / 10000`

`sell_cost_basis_removed = sell_venue_cost_basis * sold_base / sell_venue_quantity_before`

`sell_remaining_cost_basis = sell_venue_cost_basis * remaining_base / quantity_before`

`realized_batch_pnl = sell_net - sell_cost_basis_removed`

The last two formulas are the corrected proportional cost-basis removal. The old code removed the A-leg quote cost, which left inflated cost basis on small residuals.

## Mark-to-Market and Hold Baseline

`inventory_mark = sum(executable bid quantity * bid price) * (1 - venue_sell_fee_rate)`

Each venue/base is marked independently. Mid, discovery price, and cross-venue netting are not used. A position with no fresh book within 60 seconds is marked to zero as unpriced. If bid depth cannot liquidate the full position, only the executable base is valued; depth shortfall is marked to zero.

Equity is cash plus inventory mark. Realized PnL comes from executed sells; unrealized PnL is inventory mark minus remaining cost basis. Drawdown is measured from the initial 1,000 USDT funding peak.

The buy-and-hold baseline uses exactly the same initial cash, seeded inventory, fee schedule, timestamps, stale/missing-book treatment, executable-bid liquidation method, and mark-to-zero rules. It never trades or transfers.

## Train/Test and Frozen Selection

The split is chronological 70/30. Train-only quality metrics are used to freeze directions for test:

- positive realized train batch;
- `minTwoWayExitCapacityRatio >= 1`;
- `positiveEpisodeCount >= 1`;
- `negativeEpisodeCount >= 1`;
- `spreadReversionCount >= 2`.

Two-way exit capacity is measured as **filled base / requested base** at the planned notional per venue, not bid notional divided by notional. This avoids the impossible target caused by bids being below asks. Sign crossings count changes between the forward-positive regime (`sellVenue bid > buyVenue ask`) and reverse-positive regime (`buyVenue bid > sellVenue ask`) in either direction.

## Current 3,168-Row Run

Exact command:

```powershell
npx tsx scripts/backtest-candidate-pool.ts --db data/ticks/candidate-pool-research.sqlite --max-observations 3168 --live-public-metadata --proxy socks5://127.0.0.1:10808 --execution-latency-ms 1000 --max-gap-ms 2000 --max-book-age-ms 5000 --min-net-bps 5 --initial-capital-usd 1000 --initial-inventory-pct 0.30 --max-batch-fraction 0.02 --train-fraction 0.7 --min-independent-episodes 30 --out data/backtests
```

Results:

| Split                | Events | Independent episodes | Selected directions | Batches |    Net PnL USD |   Hold PnL USD | Delta vs hold USD |
| -------------------- | -----: | -------------------: | ------------------: | ------: | -------------: | -------------: | ----------------: |
| Train, unfiltered    |  2,197 |                   23 |                 n/a |      15 | -20.2938634374 | -15.3660699268 |     -4.9277935106 |
| Test, quality-frozen |    954 |                   19 |                   0 |       0 | -16.1661025442 | -16.1661025442 |                 0 |

Outputs:

- `data/backtests/candidate-pool-backtest-2026-12-01T15-08-00-251Z.json`
- `data/backtests/candidate-pool-equity-2026-12-01T15-08-00-251Z.csv`
- `data/backtests/candidate-pool-batches-2026-12-01T15-08-00-251Z.csv`
- `data/backtests/candidate-pool-failures-2026-12-01T15-08-00-251Z.csv`
- `data/backtests/candidate-pool-attribution-2026-12-01T15-08-00-251Z.csv`
- `data/backtests/candidate-pool-quality-2026-12-01T15-08-00-251Z.csv`

### Per-Base Attribution

The JSON contains `attribution.train` and `attribution.test`; the attribution CSV contains the same machine-readable rows. Each row includes initial cost, final attributable cash, final inventory mark, executable exit value, final cost basis, unpriced base/value, depth shortfall base/value, batch count, realized batch PnL, hold-final inventory mark, final equity contribution, delta versus hold, independent episodes, and transfer verdict.

The corrected proportional cost-basis rule prevents a 1-unit residual from retaining nearly the whole legacy lot cost. For the current snapshot, train attribution shows e.g. KYO final cost basis `10.8926723290` against executable exit value `10.5964769140`, versus the earlier pathological inflated-residual case (5.76 cost against 0.006 mark). No residual was marked above its executable exit value by the old A-leg removal.

### Train-Only Quality and Two-Way Finding

All 18 bases have:

- `reversePositiveObservations = 0`
- `negativeEpisodeCount = 0`
- `spreadReversionCount = 0`

Some have multiple forward episodes (ACE 4, HOLD 6, OP 12) but no reverse-positive episode. Therefore no direction qualifies under the frozen two-way quality gate. This is the key finding: the observed spreads are persistent one-way inventory-depletion patterns, not two-way mean-reverting opportunities. Nominal spread alone is not a ranking signal; for example DRV has median nominal spread about `+883.8` bps but median executable net edge about `-1119.4` bps after executable depth/fees.

Quality CSV: `data/backtests/candidate-pool-quality-2026-12-01T15-08-00-251Z.csv`.

## User-Confirmed Earlier 1,692-Row Unfiltered Run

Before the quality gate was added, the user-confirmed 1,692-row run produced:

| Split |    Net PnL USD |   Hold PnL USD | Delta vs hold USD |
| ----- | -------------: | -------------: | ----------------: |
| Train | -17.7492590501 | -14.8096064104 |     -2.9396526397 |
| Test  | -21.1814689235 | -15.4713713800 |     -5.7100975435 |

This earlier run is kept for comparison only. It shows the same economic conclusion: both train and test lost money absolutely and versus buy-and-hold. The current quality-gated test refuses to trade because no basis passes the two-way/reversion requirements.

## Why the Verdict Is Earned

- Current test has zero selected directions, so test net equals hold and delta is zero.
- The unfiltered train and the earlier unfiltered test are negative versus hold.
- Only 19 test independent episodes and 23 train independent episodes exist, below 30.
- Public top-10 L2 snapshots cannot prove FOK fills, atomic two-leg execution, or transfer feasibility.

The result is therefore honestly **`SAMPLE_INSUFFICIENT`** with an **`OBSERVED_UPPER_BOUND`** evidence class, not strict positive.

## Data Limitations and Next Requirements

- Top-10 L2 only; no order-level fills, queue position, or partial fill simulation.
- Approximately 20-second candidate snapshot cadence; 1-second latency uses the latest already-known book.
- Stored identity is row evidence, not independent on-chain verification.
- The capture DB is append-only/live and grows during analysis; runs should pin `--max-observations` or use an immutable snapshot.
- Next requirement: higher-frequency synchronized books, public trade prints at decision/execution timestamps, observed two-leg fills, and a longer multi-session sample with genuine forward/reverse regime crossings.

## Validation

Focused tests include the proportional cost-basis regression and base-coverage exit capacity. No private APIs, orders, or scanner modifications were made.
