# ADR-0013: The daily routine runs at its own time while GitHub fails

- Status: Accepted
- Date: 2026-12-16
- Issue: [#109](https://github.com/guedesdiogo/zikaron/issues/109)
- Amends: [ADR-0012](0012-replaced-versions-for-a-week.md), the sentence "The routine runs only after a flush and a sync that succeeded in the same alarm."
- Accepted by delegation of the owner, with the plan of #109, in [the comment «Aprovado pelo agente»](https://github.com/guedesdiogo/zikaron/issues/109#issuecomment-7790494278)

## Context

The vault's Durable Object has one alarm. Until #109, a round whose flush or sync failed returned before the daily routine, so the routine waited for GitHub, though it calls GitHub nowhere. ADR-0012 stated that order. Epic 4 (#43) asks that background work keep its own retries, apart from GitHub's.

## Decision

1. While the retry waits (`retry_at` is later than now), an alarm that finds the daily routine due runs only the routine, and calls GitHub nowhere.
2. A round whose flush or sync failed sets GitHub's retry alarm, then runs the routine if it is due.
3. What the routine writes goes through the queue, as before, and waits for GitHub's next good round.
4. While the retry waits, the alarm is the sooner of `retry_at` and the routine's due time. A due time already past tries again 15 minutes later.

ADR-0012's drop stays safe without the old order:
- the routine drops nothing until `#catchUp()` has brought the index to the working copy's head, and it returns when it can't;
- so, at a path with no queued write and no held file, the working copy's file is the index's current version, which never goes, whether or not the last sync succeeded;
- a path with a queued write or a held file is kept, as ADR-0012 §3 says.

## Consequences

- The routine may run on an older head during an outage. Its archive is for the version it read, and an owner's later edit wins whole.
- The status's `lastError` may show `routine` or `index` during an outage: the last error wins.
- After the rebuild's last step and after a `forget`, the alarm still waits for `retry_at`, at most an hour.
- Epic 4's background work joins through `Vault.#localDueAt()`.

## Alternatives considered

- **Keep the old order.** Rejected: the routine, and later the model work, would wait for GitHub.
- **Run the routine but not the drop while GitHub fails.** Rejected: the drop's safety comes from the catch-up, not from GitHub.

## References

- [#109](https://github.com/guedesdiogo/zikaron/issues/109), this decision's issue and plan.
- [ADR-0012](0012-replaced-versions-for-a-week.md), the section "Decision".
