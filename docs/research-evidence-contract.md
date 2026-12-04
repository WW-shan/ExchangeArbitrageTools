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
