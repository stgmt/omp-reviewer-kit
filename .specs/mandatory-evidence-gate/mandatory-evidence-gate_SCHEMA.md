# Mandatory evidence gate schema

Status: DRAFT

## Valid evidence manifest

```json
{
  "schema": "review-evidence@1",
  "scope": ["src/a.mjs", "src/**"],
  "records": "records.md",
  "sha256": "<sha256 of records.md>",
  "source": "human",
  "provider": "probe"
}
```

## Owner waiver

A waiver is part of the same manifest and is valid only from the base revision:

```json
{
  "schema": "review-evidence@1",
  "scope": ["**"],
  "source": "owner-waived",
  "waiver": {
    "owner": "stgmt",
    "reason": "repository has no measured probes yet",
    "expires": "2027-01-31"
  }
}
```

A waiver manifest has no `records` and no `sha256`; `source` must be `owner-waived`; `waiver.owner`, `waiver.reason` and `waiver.expires` are required. The waiver covers the declared `scope`; the review records it in the report and the journal. A staged waiver is rejected.

## States

- `valid`: the manifest and hash-pinned records are read from the base revision.
- `waived`: the owner waiver is read from the base revision.
- `missing`: no manifest and no waiver; the review refuses before the model with `EVIDENCE_REQUIRED`.
- `failed`: malformed JSON, foreign schema, unsafe records path, missing/empty records, hash mismatch; the review refuses as `not_proven`.
