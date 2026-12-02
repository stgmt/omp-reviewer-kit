# Commit review context — Research

- Source: owner-approved design and acceptance examples in the implementation conversation.
- Git exports the effective index into the hook and can roll it back when a partial commit stops. Save the tree object, not the temporary index path. See [Git hook execution](https://github.com/git/git/blob/master/commit.c#L1980-L1990) and [abort cleanup](https://github.com/git/git/blob/master/builtin/commit.c#L1835-L1845).
- Reuse the staged snapshot, atomic JSON writer, and verdict journal. Attachment is author input, not a trusted approval.
