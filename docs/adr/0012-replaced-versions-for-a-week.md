# ADR-0012: The index keeps a replaced version for a week

- Status: Accepted
- Date: 2026-12-16
- Issue: [#106](https://github.com/guedesdiogo/zikaron/issues/106)
- Amends: [ADR-0010](0010-a-note-counts-when-accepted.md) §6
- Amended by: [ADR-0013](0013-the-routine-runs-while-github-fails.md), the routine runs at its own time while GitHub fails, which amends "The routine runs only after a flush and a sync that succeeded in the same alarm."
- Accepted by delegation of the owner, with the plan of #106, in [the comment «Aprovado pelo agente»](https://github.com/guedesdiogo/zikaron/issues/106#issuecomment-7787048831)

## Context

Since Story 2.8 ([#84](https://github.com/guedesdiogo/zikaron/issues/84)), each write that Zikaron accepts leaves a version in the index's history, where before only each commit did. A version that a later write replaced stays in `versions`, with its full-text row and its rows in `entities`, `aliases` and `links`, until a rebuild or an erasure. Nothing bounded it: a client that rewrites one note in a loop grows the index by one version per write.

Two readers in the server read a version that is not current:
- **The daily report.** `MemoryIndex.ownerClaimsSince(since)` lists what a client with `ownerClaims` wrote as the owner's word, among the versions recorded at or after `since`, current or not. The report passes `since = now - REPORT_WINDOW_MS`, 7 days. [ADR-0010](0010-a-note-counts-when-accepted.md) §7 requires it to list a claim that a later write replaced before its commit.
- **The flush and the sync.** `Vault.#ownerVersion` reads the trust of the committed file's blob, or of a held file's previous version.

The index's history was already not a full record: the erasure's rebuild keeps only the synced and the visible versions. Git is the history (ADR-0010).

## Decision

1. **The rule.** Once a day, right after the report, the daily routine (`Vault.#lifecycle`) drops from the index every version that meets all three conditions:
   - it is replaced (`is_current = 0`);
   - it was replaced before `now - REPORT_WINDOW_MS`, with the same `now` the report used;
   - it is not at a kept path.
2. **Its rows go with it:** those in `entities`, `aliases` and `links`, and its full-text row through the existing `versions_fts_ad` trigger. Then the embeddings that no version holds go, as after a rebuild. The rows of `commits` stay.
3. **The kept paths** are every path with a row in `queue` or in `held`. None of their versions goes, whatever its age.
4. **The rule covers every replaced version,** the ones that reached git and the ones that never did. The index can't tell them apart, since its steps are named `<head>#<seq>`. Git keeps the ones that reached it.
5. **The log** has one line, with the count only: `Vault: the daily routine dropped replaced versions`, `{ versions: n }`. It never names a path, a title or any text.

The rule can't drop what the report lists:
- `ownerClaimsSince(since)` reads only versions recorded at or after `since`;
- a version is replaced after it was recorded, so one replaced before `since` was recorded before it too;
- the routine uses one `now` for both, and every later report starts later.

It can't drop what the flush or the sync reads either:
- **a path with a queued write or a held file** is kept;
- **at any other path,** the committed file is the index's current version, which never goes.

The routine runs only after a flush and a sync that succeeded in the same alarm.

## Consequences

- **The search's ranking moves a little,** because bm25 counts every row and fewer rows stay. The corpus floor of #100 builds its own index, with no replaced versions, so it doesn't move.
- **`history`, `versionAt` and `asOf` see at most a week of replaced versions.** No caller in the server uses them today. A route that exposes them ([#110](https://github.com/guedesdiogo/zikaron/issues/110)) inherits this bound.
- **Dangling references in the history.** A surviving version's `supersedes` and `replacedBy` can name a step whose version was dropped, and a note removed more than a week ago that is written again starts a new chain. Only `history` shows either.
- **A dropped row comes back only through a full rebuild from git** (the rebuild that a new schema asks for), which brings back the replaced versions that reached git. The next routine drops them again.
- **The first run** drops what has piled up since #84 merged on 2026-12-16, in one transaction.
- **The drop shares the routine's `try` with the report.** A day whose report fails drops nothing, and the next day does both. A failure of the drop itself rolls the drop back whole, logs the error's name, and waits for the next day.
- **`authored_blobs` keeps the blobs of the dropped versions:** it is the record of what the server wrote (ADR-0010 §2).

## Alternatives considered

- **Keep the old rule, with no bound.** Rejected: one client rewriting a note in a loop grows the index without end, and a rebuild is the only way back.
- **Drop at the commit,** #84's other option: when the commit of a path lands, the flush drops that path's replaced versions that never reached git. Rejected: the report would no longer list a claim that a later write replaced before its commit, which ADR-0010 §7 requires.
- **Drop only what never reached git,** after the window. Rejected: the flush, the set-aside and the merge would have to record the blobs that git never got. That is three new write points for a distinction nothing reads.
- **A limit by count or size,** per path or for the whole index. Rejected: it needs a number nobody measured, and it still needs the report's rule.
- **A rebuild of the index every week.** Rejected: it drops the week the report reads, and recomputes every current note.

## References

- [#84](https://github.com/guedesdiogo/zikaron/issues/84), Story 2.8, and its decision D2.
- [ADR-0010](0010-a-note-counts-when-accepted.md), §6 and §7.
- [#106](https://github.com/guedesdiogo/zikaron/issues/106), this decision's issue and plan.
