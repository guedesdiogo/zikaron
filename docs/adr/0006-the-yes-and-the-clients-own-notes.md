# ADR-0006: The "yes" holds for the version read, and each client changes only its own notes

- Status: Accepted
- Date: 2026-12-16
- Issue: [#37](https://github.com/guedesdiogo/zikaron/issues/37)
- Amends: [ADR-0001](0001-identidade-e-confianca.md) §4
- Amended by: [ADR-0005](0005-owners-interface-and-levels.md), "forget" reaches only the client's own notes (§2), as the stories of [#49](https://github.com/guedesdiogo/zikaron/issues/49) arrive
- Asked for by Diogo in the conversation of 2026-12-16 («Sim, os dois», "Yes, both")

The numbers 0004 and 0005 are reserved by the stories of [#35](https://github.com/guedesdiogo/zikaron/issues/35).

## Context

Two gaps in the write rule let a text nobody approved end up with more trust than it should have.

**The "yes" could land on a body the owner did not read.** The "yes" is removing the `review: pending` line. While the owner reads a pending note, its client may write a new version of it. Two merges can then join the two changes:
- git's, on the owner's device, when the new version is pulled. With `taint: inherited` between `review` and `updated`, the two changes touched separate lines, and git joined them with no conflict: the new body, without `review: pending`, in a blob of the owner's;
- the server's, when the new version was still in the queue. It joins line by line, and the new body lost its `review: pending`. That blob is the server's, so it did not count as the owner's, but it left the pending list without anyone having read it.

**A client could rewrite another client's pending note.** The rule protected the owner's notes, not each client's. With the path and the version, any client that saw a pending note could change its body or archive it. The review of PR #16 recorded this as allowed by ADR-0001.

## Decision

### 1. The "yes" holds for the version read

- **`review` is the last key of `origin`, and `updated` comes right below it,** at the end of the frontmatter, in every version that waits for the "yes". `updated` changes on every write, so removing `review: pending` overlaps with any later version, and git gives a conflict. The server already holds a file pushed with conflict markers.
- **In the server's queue, the "yes" wins whole.** When the common version was pending, the owner's edit is not and the queued one still is, nothing is merged: the owner's file stays as it is, and the queued write goes to `conflicts` as `owner_won`.
- **The vocabulary of `origin` does not change.** Only the order does, and the reader does not depend on it.

### 2. Each client changes only its own notes

- **A new version, or an archive, of another client's note is refused with `not_own`.** The client is the one in the current version's `origin`. A version whose `origin` does not say who wrote it belongs to no client.
- **The owner's word still changes any of them:** `source: owner`, through the provider, from a client with `ownerClaims` ([ADR-0003](0003-corrija-pela-palavra-do-dono.md)).
- **A client with something to add writes a new note** that links to the other one.

**Unchanged:** the reading rules; "forget", which still reaches the client's own notes and the pending ones; and the server's daily routine, which archives closed tasks and carries their origin.

## Consequences

- **Two clients may leave two pending notes about the same fact.** The owner, or a later merge of notes, joins them.
- **A client no longer closes another's task or delegation.** Setting `status: done` is a new version, so it is up to the client that wrote the note, or to the owner's word.
- **A strategy that always favors one side hides the conflict.** With `-X ours` or `-X theirs`, git can still join the "yes" with a body that was not read. [clients.md](../clients.md#obsidian-through-git) says not to use it.
- **A pending note written before this decision keeps its order** until its next version.

## Alternatives considered

- **A mark of the version in the `review` line,** such as a hash of the body. It also gives the conflict, but it opens the closed vocabulary of `origin`, and every reader has to accept both forms.
- **Check the body against the last version the server wrote, at sync time.** The owner may edit the body and give the "yes" in the same save, which is legitimate, and the server cannot tell the two cases apart.
- **Let a client rewrite another's note and keep both names.** The note would need a list of authors, and the taint of each would have to be computed from all of them.
