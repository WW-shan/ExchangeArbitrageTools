# Research Evidence Contract

Status: Phase 2 implementation contract

The contract lives in `scripts/lib/research-evidence.ts` and is exercised by
`scripts/tests/research-evidence.test.ts`. It creates one immutable run manifest,
one bound result report, and one append-only registry record.

## Required bindings

A run is accepted only when the manifest binds:

- SHA-256, byte length and relative path for the books, trades, metadata and
  optional capture manifest;
- snapshot start/end and contiguous train/test windows;
- venue-level chain and contract evidence for the same asset;
- strict-eligible ordinary-spot fee evidence and the exact fee rates used;
- all declared engine source files plus the Git head and dirty-diff digest;
- the executed entrypoint, runtime artifacts and runtime/loader versions;
- the frozen configuration file;
- the final result report and a report-level binding to the manifest digests.

Source-only hashing is rejected. The executed-build identity must include at
least one runtime or compiled artifact that is not part of the source file set.

## Verdicts

Only these research verdicts are valid:

- `STRICT_PASS`
- `NO_EDGE`
- `INSUFFICIENT_SAMPLE`
- `UNKNOWN_TECHNICAL`

A failed evidence check is not converted into `NO_EDGE` or a positive result. An
unavailable original snapshot remains `SNAPSHOT_LOST`; it cannot be represented by
a bound manifest until a new snapshot is captured and registered under a new run
ID.

## Registry and revalidation

`writeResearchRunEvidence` writes `report.json` and `manifest.json` with exclusive
create semantics, then appends one JSON line to the registry. Existing registry
bytes are never rewritten. A duplicate run ID is rejected.

`validateResearchRunEvidence` re-reads the manifest and all bound files. It rejects
manifests whose digest changed, snapshot bytes changed, report bytes changed,
registry metadata no longer matches, or report binding no longer matches the
manifest. It does not infer success from a report label alone.

## Report binding

The generated report receives a `researchRunBinding` object containing the run ID,
verdict, snapshot digest, window digest, identity digest, fee-evidence digest,
configuration digest, engine-source digest and executed-build digest. The manifest
contains the same binding plus the report digest, so a report cannot be silently
detached from the evidence that produced it.

## Replay CLI integration

`scripts/replay-taker-inventory.ts` can write the contract directly after a replay:

```bash
npx tsx scripts/replay-taker-inventory.ts \
  --db data/ticks/books.sqlite \
  --trades-db data/ticks/trades.sqlite \
  --market-metadata data/backtests/market-metadata.json \
  --identity-evidence data/research/identity-evidence.json \
  --fee-evidence data/backtests/ds-fee-currency-audit/report.json \
  --run-id 2026-12-04-wlfi-001 \
  --evidence-out data/research/2026-12-04-wlfi-001 \
  --registry data/research/registry.jsonl
```

Evidence mode requires `--run-id`, `--identity-evidence`, `--fee-evidence` and an
output directory whose `config.json`, `report.json` and `manifest.json` do not
already exist. `--evidence-root` defaults to the repository root; the books,
trades, metadata, identity, fee evidence and configuration paths must remain under
that root. The CLI writes a frozen `config.json`, binds the executed `tsx` loader and
compiled `@arb/core` artifacts, appends the registry record, and prints the evidence
paths and digests in its JSON summary.

The `--out` file is rewritten with the same bound report bytes when evidence mode is
enabled. The canonical bound report is `<evidence-out>/report.json`, and
`manifest.json` is the artifact that must be validated before any result is used.

The portable fee-evidence report used by `--fee-evidence` can be recovered from a
quiescent order database or a read-only JSONL fill export with
`scripts/extract-fee-evidence.ts`. Its provenance and fail-closed rules are
documented in `docs/portable-fee-evidence.md`.
