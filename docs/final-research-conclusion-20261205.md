# Final Research Conclusion — 2026-12-05

**Scope:** ExchangeArbitrageTools profit-seeking research across cross-venue arbitrage,
funding carry, basis mean-reversion, maker structures, and leverage sizing, at
$1,000-$50,000 notional. All measurements from public Gate/Bitget/KuCoin data unless
stated otherwise. Evidence chain: `.audit-tmp/plan-ledger/post-recovery-2026-12-03.md`
(E1-E49, 1038 lines, dated entries with exact numbers).

## Verdict

**No deployable profitable strategy exists for this project at $1k-$10k notional.**

The binding constraint is structural, not technical: venues with liquidity have no
edge, and venues with edge have no liquidity. Every path tested was killed by
measured costs, not by modelling limitations.

## Evidence chain (9 structures, 49 ledger entries)

| #   | Path                                                     | Verdict                      | Kill evidence                                                                                                                                                                                                                               | Ledger               |
| --- | -------------------------------------------------------- | ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------- |
| 1   | Cross-venue taker arbitrage                              | DEAD                         | live execution -13.81 bps; 9 corrected-fee replays, all net-negative                                                                                                                                                                        | E1, prior workstream |
| 2   | Triangle (ETH_BTC/ETH_USDT/BTC_USDT)                     | DEAD                         | 2h/40,004 ticks, 18.06% usable; 28,091 samples, exactly 1 clears the 9.90 bps/leg floor; ETH/BTC median spread 11.85 bps                                                                                                                    | E18                  |
| 3   | Maker spot (6 bases)                                     | DEAD                         | NO_MAKER_EDGE all 6; +9.08 bps was a look-ahead artifact, RETRACTED                                                                                                                                                                         | prior workstream     |
| 4   | Majors funding carry (BTC/ETH/BNB/XRP/LINK/DOGE/SOL/SUI) | DEAD                         | portfolio test PnL **-3.004** USDT (legacy, 8/8 selected) / **-2.250** (expanded, 4/8); `strictPass=false`, `researchPass=false` on both grids; majors' worst 30d carry (BTC 23.4 bps, BNB 15.2) cannot cover 44-60 bps RT cost at $1k-$10k | E2, E5, E43          |
| 5   | Tail funding carry (INX/ARIA/CYS/KOMA)                   | ONLY SURVIVOR: INX, marginal | 180d, 3600 rolling 30d windows: INX 100% positive but worst case only **+$0.09** (E33 close-entry model) / **-$5.02** (E43 complete model with basis); $5k-$10k median annualized 25.7%/19.8% with negative p5                              | E8, E26, E43         |
| 6   | INX at 2x-5x leverage                                    | DEAD                         | real intrabar OHLC: 2x liquidation 12.80% of 30d windows, worst -$5.27; 5x 20.33%, worst -$10.38. 1x is the only leverage with zero liquidations                                                                                            | E33, E35             |
| 7   | Maker entry/exit on INX                                  | DEAD                         | adverse-selection cost ≈ 61.9 bps/fill (median hourly range 123.8 bps) vs 8.5 bps perp rebate / 2 bps spot saving                                                                                                                           | E46                  |
| 8   | Cross-venue perp-perp funding differential               | DEAD                         | 771 common bases, absMeanDiff p50 0.21 bps, **max 5.08 bps (ERA)** vs 27 bps cross-venue RT fee floor; 0 bases >50 bps                                                                                                                      | E48                  |
| 9   | Same-venue basis mean-reversion (ARIA)                   | DEAD                         | +37.50 bps mean / 90% positive at close-entry; **0/21 signals survived to next-hour open** → -29.41 bps mean / 21.1% positive with 1-hour entry lag. Look-ahead artifact                                                                    | E47, E49             |

## What the fixes proved (code correctness, not profitability)

- **R2** (`2a01875`): production analysis silently counted OK-but-accounting-mismatched
  reserve-policy results. Now demoted to UNKNOWN (`accounting_mismatch`, fail-closed).
- **R3** (`2a01875`): seed inventory was fee-free, overstating PnL by +$0.049458 per
  seed at audited defaults. Fee-inclusive now.
- **Maintenance margin** (`8ef2dc8`): engine hardcoded 0.01; real Gate tier-1 rates are
  BTC 0.3% / INX 2% / ARIA 5% / CYS 4% / KOMA 8% (2-8x under-estimate). Now a
  per-dataset input wired through `selectFundingCarryParams`. End-to-end verified:
  the 8-base sweep with real rates is byte-identical to the pre-fix run at 1x (real
  rates never breach at 1x), and `selectedParams` records the true per-base rate.
- `npm run check` on the committed tree: **150 files / 1342 tests, exit 0.**

## Model corrections made during the research (documented to prevent recurrence)

1. **Close-entry bias** killed two apparent edges (maker +9.08 bps; ARIA basis +37.5
   bps). Any extremity-triggered entry MUST be re-tested with next-open execution.
2. **Single-snapshot depth** understated costs up to 3.44x (CYS 39.81 → 136.79 bps
   at $1000). Never cite one snapshot for a micro-cap.
3. **Funding P&L formula**: `rate × qty × perpPrice` (marks at settlement) is correct;
   `rate × notional` (constant) understated INX carry ~2x (E33 median 14.36 vs E43
   27.61).
4. **Basis term**: a "positive worst case" claim (+$0.09) disappeared once the
   spot/perp P&L term was included (-$5.02).
5. **Window selection bias**: INX's 64.44% APR sat on the best 90d window in 180d
   (prior 90d was 32.23%); the funding rise was market-wide, not tail-specific (E24,
   E28).
6. **"+1e-4 positive funding cap" is not universal**: 266 INX observations exceed it
   (E12); the majors' cap asymmetry does not generalize.

## What would change the verdict

| Change                                          | Would unlock                                                                                   |
| ----------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| Real account fee tier (VIP/rebate)              | fee floor 34.8 → <10 bps makes majors carry viable                                             |
| $25k+ capital                                   | INX at 8.1% median annualized (E43, weak but positive); majors become testable at tighter fees |
| New venues (Bybit/OKX/Hyperliquid)              | new fee differentials and depth profiles                                                       |
| Non-spot structures (options, calendar spreads) | outside current scope entirely                                                                 |

## Code assets retained (all tested, check-green)

- Funding-carry engine with per-dataset maintenance-margin input
- Candidate-pool capture + exit-quality analysis with reconciliation enforcement
- OHLC/funding collectors with proxy handling and paging-boundary fixes
- Basis-reversion and funding-differential screens
- Depth/VWAP walkers, multi-snapshot measurement harnesses

## Final state

- Branch `main` = `origin/main` (pushed). 37 commits total, all Conventional.
- Working tree clean. 24h candidate-pool capture (route item 1) running for archive
  completeness; its verdict is already known from the 8.82h pilot (11/11 REMOVE,
  0 two-way profitable samples) and will not change the conclusion above.

## Addendum (2026-12-05, same day): capture stopped early

The 24h candidate-pool capture (route item 1) was terminated at 9.19h / 12,144 rows
after the user correctly identified that it could not change the already-recorded
verdict. Its 8.82h pilot had already shown 11/11 candidates REMOVE with zero
two-way profitable samples; no further collection adds information. All capture
processes are stopped; the SQLite file is retained under `.audit-tmp/capture-24h/`.
