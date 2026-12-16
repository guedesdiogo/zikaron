# ADR-0010: A note counts when Zikaron accepts it, and git is the history

- Status: Accepted
- Date: 2026-12-16
- Issue: [#84](https://github.com/guedesdiogo/zikaron/issues/84)
- Amends: [ADR-0001](0001-identidade-e-confianca.md) §2
- Amended by: [ADR-0012](0012-replaced-versions-for-a-week.md), the daily routine drops a version replaced more than a week before (§6)
- Accepted with the plan of #84, [approved by delegation of the owner](https://github.com/guedesdiogo/zikaron/issues/84#issuecomment-7772500088)

## Context

Diogo's request of 2026-12-16: «não queremos garantir sincronicidade ao vivo com github, apenas queremos garantir que exista esse versionamento e sincronia caso ocorra alterações por fora, porém não precisa ser instantaneo» ("we don't want to guarantee live synchronization with GitHub; we only want to guarantee that the versioning exists, and the sync when something changes from outside, but it doesn't need to be instant").

GitHub is the history and the way in for outside edits. It should not decide when a memory starts to count. Until this decision:
- **A write was accepted before its commit.** It went into the queue, the client got its answer and its version, and an alarm committed it about 5 seconds later. While GitHub failed, the alarm retried, from one minute up to one hour apart.
- **Reads saw only the index, and the index followed the commits.** A note written now was invisible until its commit and, with GitHub down, until GitHub was back. The reason: a reader might not be allowed to see the queued version, and the rules of who sees what are SQL over the index's rows.
- **A second write over a queued version answered `changed`,** and the search gave no version for that note.

[ADR-0005](0005-owners-interface-and-levels.md) §1 depends on when a note counts, and left one point open: what the agents are told when an outside edit wins over a "yes" that already counted.

## Decision

### 1. The index shows what the clients see

**Every SQLite transaction that changes a visible version also writes that change to the index.** There are four: a write is accepted; GitHub refuses a write on its own and it is set aside; a sync settles a push; and the index starts over (the catch-up after a new schema or a crash, and the rebuild after the owner's erasure).

- **A commit changes nothing the clients see:** the file catches up with a version they already read. The flush writes no version to the index; it only moves the head the index follows.
- **No read path changes.** A queued version is a row of the index like any other, so the trust rules apply to it inside each query, for every reader. A version counts with exactly the trust it will have after its commit.
- **A sync's index step** runs in a transaction of its own, right after the sync's, with nothing awaited between. An index failure leaves the sync in, so the owner's edits keep coming; every read and write catches up first, and answers `unavailable` until it can.
- **A write, a set-aside and an erasure** roll back whole when their index step fails.

### 2. The server's versions are marked with their rows

This amends ADR-0001 §2: **the server's record of the blobs it wrote starts when it accepts the write, not when it commits.** The index marks the server's blobs before any row, in the same transaction, so an agent's text never counts as the owner's, not even for a moment. A queued text equal to the synced file is not marked, because the flush commits nothing for it, and the owner's version stays the owner's.

A blob marked this way stays marked when its version never reaches git. If the owner later pushes the same text, it counts as the server's. The mistake can only lower trust, never raise it.

### 3. The version is fixed at acceptance

The index keys each version by its git blob SHA, computed by a synchronous SHA-1 (FIPS 180-4) in plain TypeScript, because a transaction can't wait for `crypto.subtle`. Its test compares it with `crypto.subtle` on every length from 0 to 300 bytes, on 100 seeded texts and on 1 MiB.

- A write returns the version that every read shows, before and after the commit: the same value git gives at the commit.
- A write over a queued version is accepted when it names that version. `changed` only means that the version named is no longer the visible one. The check runs inside the transaction that queues.
- `unchanged` follows the index as the reader sees it, so a note the reader can't see is never revealed.

### 4. An outside edit that crosses a queued version

The owner's edit wins, as before (ADR-0005 §7, ADR-0006 §1). Readers see the outcome from the sync on, and saw the queued version before it.

- **Merged** where the lines don't overlap: the result goes back in the queue, marked as a merge, and counts as the owner's.
- **Lost** where they overlap, when there is no common version, when either side removed the file, or when the owner's edit is a "yes" given in the file to an older version: the owner's lines win, and every queued write of the path goes to `conflicts` as `owner_won`.
- **The daily routine's write** is dropped with no record, because the server writes it again on its next run. Its `archived_tasks` row stays, so the report doesn't take the archive for a new owner's word.
- **A held file's** queued writes count at once, and wait to be committed until the owner pushes it without markers.

After this, every version a client may have read is in git, inside a merge, in `conflicts`, or was replaced by a later accepted write of the same path; the one exception is the daily routine's write.

### 5. D1: nothing is sent when a version read never reaches git

From the sync, or the set-aside, on, every read shows the note as it is, with that version's trust. The client that wrote the lost version gets `changed` on its next write over it; Story 2.6 shows it among its lost writes, and the daily report lists it. A "yes" that already counted and loses to an outside edit follows the same rule: the agents see the note as the edit left it, and the owner sees the "yes" in "What failed" (ADR-0005 §5). This settles the point ADR-0005 left open.

### 6. D2: the queue and the index's history

Each accepted write leaves a version in the index's history, where before only each commit did. No new rule on the trust path: the error line of a failed GitHub call gains how many writes wait for GitHub (`queued`) and the age of the oldest (`oldestSeconds`), a held file's rows left out. [#106](https://github.com/guedesdiogo/zikaron/issues/106) decides how long the index keeps a replaced version that never reached git.

### 7. The daily report

The report lists, from the index, what a client with `ownerClaims` wrote as the owner's word. It sees every accepted version, including one that a later write replaced, or that an outside edit beat, before its commit, because the agents read it as the owner's word. The routine's own archive carries the previous `origin` forward and is not listed.

## Consequences

- **A version that was read can disappear** when an outside edit wins or GitHub refuses it (D1).
- **A note is visible seconds earlier,** at acceptance and not at the commit. The taint, the fence and the visibility rules are the same.
- **Each write does more work:** one index step, bounded by the write limits (50 changes, 1 MiB per file, 2 MB per write). The index's history grows by one version per write, until a rebuild or an erasure (D2).
- **An index bug stops writes as well as reads.** A sync goes on.
- **The first call after the deploy** catches the whole index up, once: the previous code didn't write the marker that says the queued versions are in it.
- **Losing the Durable Object** loses what was accepted and not committed, as before; what changes is that agents may have read it.
- **Rollback:** revert once the queue has drained. Nothing changes a schema, and the previous code ignores the new marker.

## Alternatives considered

- **Read the queue beside the index,** with the trust of a queued version computed in TypeScript. Rejected: the trust rules would live in two places.
- **Commit before answering.** Rejected: it is the live sync Diogo doesn't want, and a write would fail while GitHub is down.
- **A shorter delay before the commit.** Rejected: it narrows the window and leaves the outage as it is.
- **Show the writer only its own queued notes.** Rejected: the note has to count for every client that may see it.
- **Mark a queued version by a new column of the index.** Rejected: it changes the index schema, which Story 2.5 owns.
- **Hash before the transaction.** Rejected: some texts exist only inside a transaction, such as a sync's merge.
- **A SHA-1 package, or `node:crypto`.** Rejected: a new dependency, or Node typings and a runtime flag, for a function a test checks against `crypto.subtle`.
- **Report only the owner's words that reached git.** Rejected: a version the agents read as the owner's word would never reach the owner.
- **One commit per version of a note.** Rejected: GitHub's limits on content-creating requests would let one client hold up the queue for hours.
- **The sync's index step inside the sync's transaction.** Rejected: an index failure would stop the owner's edits from coming in.
- **Commit the versions an outside edit crossed, on top of it.** Rejected: the history would undo the owner's edit for a moment.
- **Tell the agents when a version they read is lost.** Rejected for now (D1): Zikaron would have to remember who read what, and an agent can't undo what it did with the version.

## References

- [#84](https://github.com/guedesdiogo/zikaron/issues/84): the plan, the two rounds of its review and the approval.
- [ADR-0001](0001-identidade-e-confianca.md), [ADR-0005](0005-owners-interface-and-levels.md), [ADR-0006](0006-the-yes-and-the-clients-own-notes.md).
- `apps/server/test/accepted.test.ts`: the cases of the plan.
