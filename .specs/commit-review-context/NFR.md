# Commit review context — Non-functional requirements

## NFR-RELIABILITY-1 — Fail before review
No file, a stale/corrupt attachment, or a context-store error must not grant approval or spend a model call before admission.

## NFR-PRIVACY-1 — Local bounded data
Store only the submitted task summary (at most 16 KiB UTF-8), not transcripts. Keep requests and responses outside Git.
