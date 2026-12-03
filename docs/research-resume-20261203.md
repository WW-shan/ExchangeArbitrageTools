# Strict Replay Research Resume - 2026-12-03

## Decision

The objective remains **NO_STRICT_POSITIVE_RETURN**. This pass repaired replay
accounting and evidence gates. It did not establish a profitable candidate,
complete the locked 16-coin window, authorize live execution, or read account
credentials. `config/live-rotation.toml` was not changed and no live command was
run.

The latest fetched code is `f646274 research: checkpoint strict inventory
replay`; local `main` and `origin/main` both point to it. The user's earlier
manual-merge changes remain in the Git index and were not reset, overwritten or
deleted.

## Replay accounting repairs

- Initial inventory checks the buy venue's `minAmount` and `minNotional`, not
  only the sell venue's limits.
- Matched fills plan gross buy quantity on the buy venue's amount step and sold
  quantity on the sell venue's amount step.
- Ordinary spot fees use received-asset accounting: buy fees reduce received
  base, the cash debit is only gross buy quote, and sells use net base.
- Terminal liquidation uses only bid depth not already consumed by strategy
  fills. The same displayed bid can no longer fund both an arbitrage sale and a
  second complete liquidation. Buy-hold keeps its independent book.
- A portfolio regression now proves that unsellable step dust leaves PnL
  `UNKNOWN`; another proves a hand-calculated nonzero-fee fill can remain
  profitable only when every residual is legally liquidatable.
- DS-K's executable-pair planner was migrated to the shared ordinary-spot
  accounting and per-venue amount steps.
- DS-L reuses the shared seed/fill planner but remains a structural funnel, not
  a strict return proof.
- Legacy DS-H is explicitly `DIAGNOSTIC_ONLY`. Its superseded quote-fee ledger
  and unbound terminal depth cannot produce a strict-positive verdict.

## Evidence-chain repairs

- Cross-venue asset identity is now a hard strict gate. Every selected venue
  must have public chain/contract evidence, and normalized chain plus contract
  must agree across venues. Missing, duplicate, conflicting or incomplete
  identity evidence fails closed. Ticker equality alone is insufficient.
- `verified` in the fee model means only that the historical sampled fee-currency
  evidence supports buy-in-base/sell-in-quote. `strictEligible` additionally
  requires a portable, structured, hash-verified fee-evidence file whose venue
  samples, current nonzero rates, fee currencies and exclusions all match.
- Missing portable fee evidence is the default and makes `strictEligible`
  false. Historical `2.97/2 bps` values remain research assumptions, not fresh
  private account facts.
- The execution fingerprint (schema version 4) binds source book/trade
  snapshots, metadata hash, fee-currency policy, optional fee-evidence hash and
  the replay engine hash. `spot-fee-model.ts`, `precision.ts`, asset-identity
  helpers and `packages/core/src/asset-identity.ts` are engine sources.
- The pool master creates one content-addressed `VACUUM INTO` snapshot for
  books and one for public trades before market queries. Workers must match the
  run id and snapshot hashes; stale `summary.json` files are rejected.
- Frozen tests bind source snapshots and complete same-base history, reject
  overlapping test windows and fail closed when a reusable payload is missing.
- Standalone replay derives omitted snapshot bounds and cutoff from actual
  book coverage instead of converting empty CLI arguments to zero.

## Why a selected coin can still lose

The old cycle research already contains a clean accounting example. For A8 over
34 days on 5-minute candles, Bitget-to-Gate, 200 bps:

```text
completed cycles:      12
spread capture:        +4.1133 USDT
trading fees:          -0.3502 USDT
account PnL:           -0.7543 USDT
```

Spread capture was positive, but the account held base inventory while A8's
price fell; base price loss exceeded the spread. ALIGN shows the same effect
more explicitly:

```text
initial base mark P0:  0.004429
final base mark P1:    0.002927
spread capture:        +3.188196154 USDT
initial base price change: -4.750826000 USDT
account PnL:           -1.562629846 USDT
```

Other reasons a "picked coin" can lose are separate from this price beta:

- one-way inventory can remain open or expire before a reverse fill;
- 5-minute OHLCV fills assume 10 bps adverse slippage per leg; they are not L2
  depth fills;
- Bitget historical coverage was only 83.6% in the old 5-minute windows;
- selected coins and thresholds were often chosen after inspecting the same
  history, so in-sample positives are not blind evidence;
- fee currency and account fee rates were assumptions until the new portable
  evidence gate is satisfied;
- a positive mark-to-market on unsold or partially hedged base is not realized
  profit.

The current strict replay intentionally reports `UNKNOWN` instead of silently
turning incomplete liquidation, missing marks or unsellable step dust into
profit or loss. Therefore a negative PnL is only a valid conclusion when the
run is complete and unknown-free; otherwise the result is `UNKNOWN`, not a
proven negative.

## Verification

Fresh on the current worktree:

```text
npm run typecheck   PASS
npm run test:types  PASS
npm test            PASS: 137 files, 1240 tests
```

Focused checks include:

- `scripts/tests/cross-market-portfolio.test.ts`: 11/11
- `scripts/tests/spot-fee-model.test.ts`: 21/21
- `scripts/tests/replay-taker-inventory.test.ts`: 11/11
- `scripts/tests/new-candidate-pool.test.ts`: 21/21
- `scripts/tests/replay-new-candidate-pool-smoke.test.ts`: master/worker
  snapshot identity smoke
- `scripts/tests/replay-asset-identity.test.ts`: cross-venue identity gate
- `scripts/tests/ds-group-h-legacy.test.ts`: legacy strict verdict is disabled

`npm run check` PASS: typecheck, strict test/script types, Prettier, the full
137-file/1240-test suite, and the deterministic paper backtest. The older
135-file/1231-test result in this document's previous revision is superseded.
The backtest is a synthetic stage-2 paper fixture, not market evidence.

## Data availability and invalidation

The current checkout and the neighboring project directories contain no
`data/ticks/strict-l-capture/`, `data/ticks/strict-i/`, locked 16-coin SQLite
snapshot, or `data/backtests/ds-fee-currency-audit/report.json`. The original
locked window therefore has **not** been rerun.

Do not substitute a new window for the old one and do not describe the missing
window as a completed negative or positive result. Recover the exact snapshot,
or explicitly capture and register a new window with its hashes.

All older pool results that depend on previous fee, precision, seed-order,
terminal-liquidation or asset-identity behavior are invalidated by the current
engine fingerprint. DS-H outputs are diagnostic history only. DS-K reports are
not strict evidence unless they were regenerated by the migrated code with
portable asset and fee evidence.

## Open risks before any live authorization

1. Recover or capture a complete, explicitly registered public-data window and
   rerun the full pool against one immutable snapshot.
2. Quantify post-fee dust, one-way inventory accumulation and legal minimum
   order limits on real books. Select sizing only on train; never relax
   liquidation, bidirectional or buy-hold gates.
3. The same-price depth ledger still conservatively treats displayed liquidity
   as a high-water mark. This may undercount genuine replenishment and suppress
   diagnostics; it must not be relaxed without public-trade replenishment
   evidence.
4. Source-file engine hashing does not prove the runtime `dist` modules were
   built from those sources. Bind the executed build before accepting a final
   result.
5. Public-book replay does not establish queue priority, real fill quality,
   private FOK rejection behavior, fee receipts or transfer availability.
6. No account balances, API keys, account identifiers, private databases or
   production live settings were read or committed in this pass.

## Answer on live testing

No, the available context does not contain account credentials, balances or
permission to place orders. This pass is not live-authorized. The 14 USDT cap
must not be reintroduced as a strategy input: sizing should follow the actual
free balance on both venues and the smaller executable two-leg quantity. The
The checked-in live profile currently has `pair.max_notional = '0'` for the
WARD pair and `inventory.seed_notional_usd = '0'`, so the automatic seed path
uses available spendable quote after reserve rather than a fixed 14 USDT cap.
The separate `[auto_rotation.preparation] max_notional = '5'` belongs to the
disabled preparation feature (`enabled = false`), not to ordinary inventory
sizing. The cycle-study evidence has `--sizing-mode balances --notional 0`.
Current strict replay still reports incomplete inventory as `UNKNOWN` rather
than forcing liquidation; a live order path is not authorized by this pass.
