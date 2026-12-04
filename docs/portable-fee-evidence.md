# Portable Ordinary-Spot Fee Evidence

Status: read-only recovery tooling. It does not change the strict fee gate.

`data/backtests/ds-fee-currency-audit/report.json` is still absent. The current
checkout and its local application database contain no filled order history from
which the report can be recovered. On 2026-12-04 the recovery attempt therefore
ended `UNKNOWN_TECHNICAL`; no report or substitute window was fabricated.
Phase 3 remains blocked until a real order/fill source is supplied.

## What the report proves

The portable report is aggregate evidence for the fee-currency policy, not a
claim that the caller's fee rate is current:

- a filled buy charged its fee in the base asset;
- a filled sell charged its fee in the quote asset;
- platform-token, point-card, coupon and immediate-rebate deductions were not
  observed in the accepted sample;
- the report bytes are bound by `evidenceSha256`.

The exact taker rate remains a separate input. It must come from a current
non-zero public schedule or a read-only account fee response. The extractor
binds the supplied rate into the report, but it does not invent or independently
prove that rate.

## Sources

Use exactly one read-only source:

- An application SQLite database with the `orders` table. The extractor reads
  `venue_id`, `symbol`, `side`, `filled_amount`, `fee` and `fee_currency`, and
  intentionally does not copy order IDs, account IDs, symbols or raw rows into
  its output.
- A normalized JSON Lines file. It accepts either the explicit
  `venueId`/`symbol`/`side`/`filledAmount`/`feeAmount`/`feeCurrency` form or
  CCXT-style trade rows with `amount` and `fee: { currency, cost }`.

The extractor ignores zero-filled rows and fails closed on malformed amounts,
missing fee currency, non-positive fees, platform-token fees, wrong-side fee
currencies and missing buy or sell observations. Unknown fee-asset aliases are
excluded only when the alias is explicitly supplied; substring matching is not
used. A `venue:ASSET=CANONICAL` alias applies only to fills from that venue.

## Command

From the repository root:

```bash
npm run fees:evidence -- \
  --db data/arbitrage.sqlite \
  --venues gateio,bitget \
  --taker-fees gateio=20,bitget=10 \
  --out data/backtests/ds-fee-currency-audit/report.json \
  --audit-out data/research/phase3-20261204-6base/readiness/fee-evidence-recovery.json
```

For a private, ignored JSONL export:

```bash
npm run fees:evidence -- \
  --input data/private/account-fills.jsonl \
  --venues gateio,bitget \
  --taker-fees gateio=20,bitget=10 \
  --fee-asset-alias bitget:USDT_ERC20=USDT \
  --out data/backtests/ds-fee-currency-audit/report.json
```

`--out` uses exclusive-create semantics. Use `--overwrite` only for a draft;
evidence used by a research manifest must be immutable and registered by hash.
`--audit-out` receives the aggregate summary even when extraction fails. An
`UNKNOWN_TECHNICAL` summary is not fee evidence and must not be passed to a
research run.

## Verification

```bash
npx vitest run \
  scripts/tests/portable-fee-evidence.test.ts \
  scripts/tests/extract-fee-evidence.test.ts \
  scripts/tests/spot-fee-model.test.ts
```

After a successful extraction, the existing verifier must still pass with the
same venue rates before Phase 3 readiness can change:

```bash
npx tsx -e "import { Decimal } from '@arb/core'; import { verifyOrdinarySpotReceivedAssetFeeModel } from './scripts/lib/spot-fee-model.ts'; console.log(verifyOrdinarySpotReceivedAssetFeeModel({ venues: ['gateio', 'bitget'], feesBps: { gateio: new Decimal('20'), bitget: new Decimal('10') }, evidencePath: 'data/backtests/ds-fee-currency-audit/report.json' }).strictEligible)"
```
