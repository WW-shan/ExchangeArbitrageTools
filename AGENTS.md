# Repository Guidelines

ExchangeArbitrageTools is a TypeScript npm-workspace monorepo with an optional Rust
depth worker. The checkout has Git history, source, tests, configuration, fixtures,
and operational scripts.

## Project Structure & Module Organization

Current delivery and research status lives in
[`docs/current-status.md`](docs/current-status.md). Older dated documents are
evidence archives, not current status.

- `apps/scanner/`: read-only discovery, evaluation, persistence, replay, and backtest.
- `apps/executor/`: live execution, preflight, reconciliation, inventory, hedge, and
  supervision.
- `apps/dashboard/`: local Fastify API and static dashboard.
- `packages/core/`: Decimal money, S1-S4, order books, depth, risk, and state machines.
- `packages/storage/`: SQLite schema, migrations, repositories, and audit data.
- `packages/venues/cex/`: CCXT and custom CEX adapters.
- `packages/venues/bsc/`: BSC token identity, mapping, registry, and quote providers.
- `config/`: runtime profiles. `config/live-rotation.toml` is a real live profile;
  `config/live-test.toml` is non-live.
- `fixtures/`: deterministic test and backtest inputs only.
- `scripts/`: read-only analysis tools and PowerShell operational utilities.
- `rust/depth-rs/`: optional Rust JSON-line depth worker.

Keep exchange-specific parsing and I/O inside `packages/venues/` or
`apps/<app>/src/`; keep shared arbitrage calculations in `packages/core/`.

## Build, Test, and Development Commands

- `npm ci` - install the locked workspace dependencies.
- `npm run build` - build every TypeScript workspace project.
- `npm run typecheck` - production TypeScript build/typecheck.
- `npm run test:types` - strict typecheck of tests and `scripts/**/*.ts`.
- `npm test` - run the complete Vitest suite.
- `npm run backtest` - run the deterministic paper backtest.
- `npm run lint` - production build, strict test/script typecheck, and Prettier check.
- `npm run check` - lint, full tests, and backtest.
- `npm run format` - apply the committed Prettier configuration.
- `npm run scanner` - start the scanner using `ARB_CONFIG` or `config/default.toml`.
- `npm run api` - start the local dashboard API.
- `npm run executor` - read-only executor handoff unless explicit live flags are used.

Runtime requirement is Node.js 22.5+ (see `package.json`). PowerShell is required for
rotation/watchdog scripts.

## Coding Style & Naming Conventions

- Preserve strict TypeScript settings; do not add `@ts-nocheck` or weaken the shared
  compiler options to make a check pass.
- Use the committed Prettier formatter. Avoid unrelated formatting churn.
- Use lowercase `snake_case` for exchange identifiers and `UPPER_SNAKE_CASE` for
  environment variables.
- Prefer small, typed functions with explicit return types at module boundaries.
- Use `Decimal`/`decimal.js` for monetary values. Never use binary floating point for
  prices, balances, fees, or profit.
- Store timestamps as UTC epoch milliseconds or ISO UTC strings.
- Keep unknown outcomes explicit; do not convert uncertainty into success.

## Testing Guidelines

- Vitest is the test framework. Tests live in each workspace's `tests/` directory.
- Name tests for observable behavior, e.g. `rejects stale sell book`.
- Mirror the production module path where practical.
- Unit-test fees, precision, spread, depth, inventory, and risk calculations.
- Mock exchange APIs in integration tests. Never call private trading or withdrawal
  endpoints from tests.
- Safety and execution changes must use TDD: add a failing regression test, confirm the
  failure, implement the minimal fix, then run the focused and full suites.
- Keep deterministic fixtures in `fixtures/`; never commit live account data.

## Live Safety Rules

- Default profiles are fail-closed: live execution disabled and kill switch engaged.
- `npm run rotation:start` is the non-live profile.
- `npm run rotation:start:live` is the explicit live command; do not run it casually.
- The dashboard may engage the kill switch but must not release it. Release goes through
  `npm run rotation:release -- --confirm RELEASE-KILL-SWITCH` after reconciliation.
- Never bypass open-execution, unresolved-order, balance, daily-loss, or unhedged-inventory
  checks.
- Cross-venue discovery must verify shared chain/contract identity. A ticker match alone
  is not an asset match. Use `--allow-unknown-assets` only for explicit research.
- Never log or commit API keys, secrets, passphrases, account identifiers, databases, or
  account data.

## Commit & Pull Request Guidelines

- Use Conventional Commits: `feat: add ...`, `fix: ...`, `docs: ...`, `test: ...`.
- Keep commits focused and avoid mixing strategy changes with formatting-only changes.
- Pull requests should explain the change, list verification commands, note configuration
  or migration impact, and link issues.
- Include screenshots only for visible dashboard changes.
- Confirm secrets and account data are absent from code, logs, fixtures, and diffs.
- Push to `origin/main` automatically after every commit batch passes `npm run check`.
  Do not wait for an explicit push request; the user has standing approval for pushes
  (2026-12-05).
