# ExchangeArbitrageTools

Cost-aware CEX and BSC arbitrage research tools with a guarded live executor.

The repository currently focuses on S1 cross-venue spot arbitrage. S2 triangular
research is paper/read-only, while S3/S4 BSC strategies are quote and simulation
paths with no private-key signing or transaction broadcast.

> **Safety:** live trading is explicit, opt-in, and fail-closed. Do not start the
> rotation watchdog unless you have reconciled balances/orders and intend to run
> the configured live profile.

Current delivery and research status lives in
[`docs/current-status.md`](docs/current-status.md). Older dated documents are
evidence archives, not current status.

## Requirements

- Node.js 22.5 or newer
- npm 11 or newer
- PowerShell 7+ for the rotation/watchdog scripts
- Rust toolchain only when working on `rust/depth-rs`

## Setup

```bash
npm ci
npm run typecheck
npm test
```

Copy `.env.example` when you need local environment settings. Exchange keys belong
in the encrypted secret store, never in `.env`, TOML files, fixtures, or Git.

## Verification

```bash
npm run lint          # production build, test/script typecheck, Prettier
npm test              # Vitest unit/integration suite
npm run backtest      # deterministic paper backtest
npm run check         # lint + tests + backtest
```

Run `npm run coverage` for the coverage report. The Rust depth worker is separate;
it is not part of the npm workspace.

## Read-only workflows

```bash
npm run scanner
npm run api
npm run executor       # read-only unless --execute and all live gates are open
npm run probe:venues
npm run fees:fetch
```

Set `ARB_CONFIG` to choose a profile, for example `config/discovery.toml` or
`config/live-test.toml`.

### Completed-cycle backtest

`backtest:cycles` ranks coins by completed two-leg inventory cycles, not by raw spread
hits. It uses the next candle open, applies slippage/safety to both legs, charges fees
through a separate base/quote ledger on each venue, and does not discard spreads merely
because they exceed 200 bps.

```bash
ARB_SOCKS_PROXY=socks5://127.0.0.1:10808 npm run backtest:cycles -- \
  --venues gateio,bitget,weex \
  --bases ALIGN,RAVE,CHIP,PTB,GMT \
  --days 34 --timeframe 5m --sizing-mode balances --notional 0 \
  --buy-quote-balance-usd 100 --sell-base-balance 4000 \
  --thresholds-bps 50,100,150,200,300,500,800,1000 \
  --min-cycle-net-bps 100 \
  --min-history-coverage 0.5 \
  --out data/backtest-cycle-5m.json
```

`--buy-quote-balance-usd` and `--sell-base-balance` are the account's actual
free balances, not a fixed per-trade cap. The executor and scanner apply the
same balance-sized rule; a zero notional means "size from available balances
and depth", not "use 14 USDT".

Read `inventoryRecommendable` / `inventoryBest` and the inventory fields:
`completedCycles`, `completionRate`, `spreadCapturePnlUsd`,
`spreadReturnOnInventoryBps`, `accountPnlUsd`, `returnOnInventoryBps`,
`tradingFeesPaidUsd`, `withdrawalFeesPaidUsd`, `openEntries`, `expiredEntries`, and
`pairReports[].coverage`. `totalNetPnlUsd` in the legacy bps model is only a spread
frequency estimate, not account profit. An entry without inventory restoration is not
a completed cycle.

`--require-complete-coverage` now requires 100% exact candle coverage. Without it, the
pair must still meet `--min-history-coverage`; never treat a lower coverage window as
complete. Transfer-mode fees are used only when both base and quote routes publish the
required withdrawal information.

The current ALIGN 34-day / 5-minute run completes 7 Gate→Bitget inventory cycles, but
the account PnL is negative after base-price movement, and a 1-minute sensitivity run
leaves an unfilled recovery. `inventoryRecommendable` now also requires positive account
PnL, so this run produces no recommendation. The strategy is therefore a
paper/forward-test candidate, not a validated profitable or live-ready strategy. See
`docs/cycle-backtest-2026-11-20.md` for the ledger reconciliation, holdout results, and
remaining execution assumptions.

### Opportunity discovery

```bash
ARB_SOCKS_PROXY=socks5://127.0.0.1:10808 npx tsx scripts/discover-candidates.ts \
  --venues gateio,bitget,weex \
  --samples 10 \
  --min-net-bps 20
```

Discovery now requires a shared chain/contract identity by default. Routes whose
venues publish no usable contract address are treated as `unknown` and skipped.
Use `--allow-unknown-assets` only as an explicit research override.

`scripts/scan-longtail.ts` applies the same identity guard and accepts a request
timeout, which is required for slower WEEX public endpoints:

```bash
ARB_SOCKS_PROXY=socks5://127.0.0.1:10808 npx tsx scripts/scan-longtail.ts \
  --config config/longtail.toml \
  --venues gateio,bitget,weex \
  --timeout-ms 60000
```

## Live operation

The ordinary rotation command uses the non-live profile:

```bash
npm run rotation:start   # config/live-test.toml
```

The explicit live command uses `config/live-rotation.toml` and starts the watchdog
plus `--auto` executor path:

```bash
npm run rotation:start:live
```

Before using the live command, all of the following must be true:

- the encrypted credential store is available;
- startup recovery reports no open execution or unresolved order;
- no `PENDING`, `OPEN`, `RECOVERING`, `UNKNOWN`, or `EXPIRED` inventory cycle remains;
- balances are reconciled and unhedged inventory is zero;
- the persisted kill switch has been released through the reconciliation-aware CLI;
- the configured fee, transfer, and account-status assumptions are still current.

Release the kill switch only with:

```bash
npm run rotation:release -- --confirm RELEASE-KILL-SWITCH
```

The dashboard may engage the kill switch, but it cannot release it. This prevents a
local UI action from bypassing the reconciliation and loss-limit checks in the
release CLI.

## Repository layout

```text
apps/
  dashboard/        local Fastify dashboard and static UI
  executor/         live execution, reconciliation, inventory, hedge, supervision
  scanner/          market discovery, evaluation, persistence, replay/backtest
packages/
  core/             Decimal money, S1-S4, risk, depth, state machines
  storage/          SQLite schema, migrations, repositories
  venues/
    cex/            CCXT and custom CEX adapters
    bsc/            token registry, mapping, DEX quote adapters
config/             safe-by-default profiles and example configuration
docs/               design, acceptance, incidents, and operational runbooks
fixtures/           deterministic test/backtest inputs only
rust/depth-rs/      optional JSON-line depth worker
scripts/            read-only analysis and operational utilities
```

## Security and data handling

- Never commit API keys, passphrases, databases, logs, or account data.
- Use minimum-permission keys and verify IP whitelists where the venue supports it.
- Monetary calculations use `decimal.js`; never use binary floating point.
- Timestamps are UTC epoch milliseconds or ISO UTC.
- Unknown order outcomes stop execution and require reconciliation; they are never
  blindly retried.
- Unit tests must not call private trading or withdrawal endpoints.

## Documentation

Start with:

- `docs/system-architecture.md`
- `docs/strategy-cost-model.md`
- `docs/execution-risk-design.md`
- `docs/live-rollout-plan.md`
- `docs/s1-auto-rotation-runbook.md`
- `docs/ops-restart-and-recovery-2026-11-19.md`
