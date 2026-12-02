# Commit review context — Acceptance criteria

## AC-1.1 — Proactive path
Covers: FR-1
On real Git, prepare a request for the staged tree, submit a response, and commit. The first attempt reaches the existing runtime without CONTEXT_REQUIRED. In a repository with no previous commit the base is the empty tree; a corrupt or dangling branch must not be mistaken for an empty history.

## AC-2.1 — Requested path
Covers: FR-2
On real Git, commit only a modified tracked path while a different path is staged. Before Bun, receive a local request and unchanged HEAD. Show its frozen diff, which excludes the unrelated staged path. Submit by ID and repeat the same command; it reaches normal review. Follow the printed recovery command in a source checkout with an older installed plugin and confirm that it opens the request just created by the hook. When the launcher starts from a subdirectory with a relative alternate index, admission checks the same effective tree, not the default index.

## AC-3.1 — Fresh binding and reuse
Covers: FR-3
Change the staged tree or HEAD and get a new request. An unchanged retry can use the attached response. Changing the response alone must miss the journal. If the attachment, HEAD, or effective index changes while the final audit files are being prepared, the host exits nonzero with `CONTEXT_CHANGED` and publishes no passing report or run record, including on journal reuse.

## AC-4.1 — Scope and evidence
Covers: FR-4
Reject invalid author fields and unknown intent without a reason. A supported or contradicted advisory task check needs an independent verifier citation to an existing line of regular text in the frozen Git tree. Prose alone, worktree-only content, generated review inputs and nonexistent lines stay unproven. A valid location is not proof that the verifier interpreted it correctly. Unknown intent does not skip existing review, and advisory task observations, including missing or malformed observations, do not invalidate otherwise valid code-review evidence or change its verdict.
