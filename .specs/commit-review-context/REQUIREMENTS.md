# Commit review context — Requirements

The owner approved conditional pre-commit context: do not ask again for a valid current attachment. Support both proactive attachment and recovery from an unanswered Git attempt. The caller collects decision sources or declares intent unknown. Bind context to the effective staged tree, base commit and worktree; changing the answer invalidates verdict reuse. A valid attachment never authorizes a commit or narrows review.

Acceptance uses real Git for both flows and a partial-commit recovery with unrelated staged files.
