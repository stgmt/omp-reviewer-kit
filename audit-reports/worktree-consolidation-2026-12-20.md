# Worktree consolidation — 2026-12-20

## Canonical place

- Worktree: `E:\repos\omp-reviewer-kit`
- Branch: `release/reviewer-050` at `bf3dd24` (0.49.0 fix + selector recalibration on top of `ebb00fe`).
- `main` branch was fast-forwarded to `bf3dd24` (same commit, no WIP on `main`). Working WIP lives on the checked-out release branch.
- `origin/main` was not pushed (still `2975391`); push/release is a separate decision.

## State preserved

- The working tree is the former `E:\repos\omp-reviewer-kit-050` WIP, transferred byte-for-byte:
  - `git write-tree` index hash matched `2af357f31542b6ebc9cb453479a7398ff67109b5` after transfer.
  - SHA-256 manifest of 477 files (excluding `.git`) matched with 0 mismatches.
  - Extra doc `HANDOFF-review-gate-bugs-2026-12-18.md` copied from old `main` untracked area to `audit-reports/HANDOFF-review-gate-bugs-2026-12-18.md`.
- `git status --short`: 117 entries = 65 unstaged modified, 16 staged (14 M + 2 A), 36 untracked.
- Package version in this WIP is `0.50.0`. No commits or pushes were made during consolidation.

## Removed duplicate worktrees

Backed up first, then removed:

- `E:\repos\omp-reviewer-kit-049-ship` (branch `release/reviewer-049`, staged T0 copy; older duplicate)
- `E:\repos\omp-reviewer-kit-050` (branch `release/reviewer-050`; canon moved into main worktree, then branch checked out here)
- `E:\repos\omp-reviewer-kit-104fix` (branch `fix/dispute-settlement`; older staged 0.50-era copy)
- `E:\repos\omp-reviewer-kit-clean` (branch `fix/review-gate-bugs`; clean at `bf3dd24`)
- `C:\Users\stigm\.codex\worktrees\evidence-unchanged-tests\omp-reviewer-kit` (clean old branch worktree)
- `E:\repos\omp-reviewer-kit-findings-fix` (old dirty Nov worktree, archived before removal)
- `E:/tmp/rk-compat` (prunable stale metadata, pruned)

Deleted merged local branches: `release/reviewer-049`, `fix/dispute-settlement`, `fix/review-gate-bugs`. Old branch refs (`codex/...`, other historical branches) were left as refs, without worktrees.

## Backup

Location: `E:\repos\_omp-reviewer-kit-consolidation-backup-2026-12-20`

- `all-refs.bundle` (verified with `git bundle verify`, complete history)
- per worktree (`main`, `049ship`, `050`, `104fix`, `findings-fix`): `status.txt`, `tracked-all.patch`, `staged.patch`, `unstaged.patch`, `untracked-list.txt`, `untracked/` copied files
- `050-file-hashes.tsv` and `050-index-tree.txt` (pre-transfer manifest and index hash)

Do not delete this backup until `0.50.0` is committed/released and verified.

## Verification recorded before writing

- Full suite in the former 050 worktree: `npm test` -> 1890 tests, 1875 pass, 2 fail, 13 skipped. Both failures are release checks (`mutation-catalog`, `release-preflight-cli`) reporting stale mutation selectors, matching `audit-reports/redesign-acceptance.md`; logic tests passed.
- After transfer in the main worktree: `npm run check` -> layout ok: 150 files verified.
- Do not calibrate selectors until the release diff is frozen and the review/release protocol allows it (per `redesign-acceptance.md` and AGENTS.md).

## Notes

- `.githooks/pre-merge-commit` is supported by the 0.50.0 WIP installer (kept; do not treat as foreign anymore).
- Only one Git worktree remains (`E:/repos/omp-reviewer-kit`).
- Next work: review the dirty 0.50.0 candidate, freeze it, resolve the 2 selector/release checks per protocol, commit on `release/reviewer-050`, then fast-forward `main`/push and deliver.
