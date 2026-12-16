# ADR-0011: The operator takes the vault's database back, and a marker in the vault tells the sync

- Status: Accepted
- Date: 2026-12-16
- Issue: [#98](https://github.com/guedesdiogo/zikaron/issues/98)
- Amends: [ADR-0001](0001-identidade-e-confianca.md) §1 and §2
- Accepted with the plan of #98, [approved by delegation of the owner](https://github.com/guedesdiogo/zikaron/issues/98#issuecomment-7781159853)

## Context

Cloudflare can take a Durable Object's SQLite database back to any moment of the last 30 days ([point-in-time recovery](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/)). The vault's database keeps what git does not:
- which versions the server wrote (`authored`, `authored_blobs`), which trust reads ([ADR-0001](0001-identidade-e-confianca.md) §2);
- the writes not committed yet (`queue`) and the writes set aside (`conflicts`);
- the merge marks and the daily routine's records.

Before this decision nothing started a recovery, and nobody received the bookmark that undoes it. After one, the next sync would have counted the server's versions in the window as the owner's, sent writes that had already gone out, and brought back what the owner had erased.

## Decision

1. **Only the operator starts it,** on `POST /operator/recovery`. The route sits outside the clients' application, on an Access application of its own (`zikaron-operator`, and `lab-zikaron-operator` in the lab). That application admits only the operator's login and requires Access's second factor, with a security key or biometrics.
   - The Worker checks the JWT again, against the application's AUD (`ACCESS_OPERATOR_AUD`), and requires an `email` equal to `ZIKARON_OPERATOR` with no `common_name`.
   - Anything else gets 404, and an empty value closes the route.
   - No `/mcp` tool, `/v1` route or client field reaches it.
2. **The call** closes the vault's gate for writes. It syncs, then checks the moment against the floor of what was erased. It commits a new marker to `.zikaron/recovery` in the vault and checks the floor again. Then it arms the restore and restarts the object. It answers the marker, the bookmark that undoes it (`undo`) and the count of the writes that were waiting (`left`). Reads go on throughout.
3. **The marker tells the sync** that the database went back. A sync that finds a marker other than the one the database knows is *behind*:
   - every file that changed counts as the server's (C2, the conservative option);
   - the waiting writes whose text landed are done;
   - the others are set aside with the reason `recovery`;
   - the daily routine's own waiting writes are dropped.
4. **The floor of what was erased:** after each first sync, each `forget` and each rewritten history, the vault records the current bookmark. A recovery to a moment at or before it is refused (`erased_after`), the undo included. While the floor can't be read, every moment is refused.
5. **The way back** is the same route with `{"bookmark": "<undo>"}`. The writes waiting at the undo come back set aside, never sent.
6. **The log** carries only codes and counts.

This amends ADR-0001 in two places:
- **§1:** a route outside the clients' application, for the operator, with a login of its own;
- **§2:** after a recovery, every version that changed in the window counts as the server's.

A recovery adds one commit to the vault, which changes no note.

## Consequences

- **A recovery loses** what only the database had after the moment: the writes waiting at the call, those set aside in the window, the merge marks and the daily report's records. The undo brings back all of it, except the waiting writes, which come back set aside.
- **The owner's trust in the window's versions.** A note the owner wrote or confirmed in the window is tainted until they save it again. The later the moment, the fewer notes pay this cost.
- **The second factor depends on the Access policy,** which the Worker cannot see. The steps in [production.md](../production.md) check it before every recovery.
- **The marker file** stays in the vault, outside the working copy. Nobody edits `.zikaron/`.
- **Each later migration** must also run on an older database, because the constructor's migrations run at every start.
- **Rolling the code back** leaves `conflicts` with its new `CHECK` and any `recovery` rows, which the previous code does not read.

## Alternatives considered

- **Reading the server's own commits from git on every sync:** a GitHub call per push, growing with the window, and blind to a window with only a lost answer.
- **A ref as the marker:** one more read at every start, and a force-push to move it across a rewritten history.
- **A mark inside the database, or a copy outside it** (another Durable Object, KV or R2): the recovery replaces the whole database, and another store would need to be kept in step.
- **Flushing the queue before going back:** it would publish what may be the damage into git, which the undo does not reach.
- **Gating reads, or rebuilding the index after a recovery:** a read changes nothing, and the floor already keeps erased versions out.
- **Starting it from a workflow:** the undo bookmark would land in a public Actions log, and a run does not show that a person was at the device.
- **Only the blobs of the server's own commits count as the server's (C2's other option):** a follow-up, which reads one GitHub commit per commit of the window.
- **A tool, a route or a field for the clients:** a client's credential would reach a recovery, which ADR-0001 §1 forbids.

## References

- [#98](https://github.com/guedesdiogo/zikaron/issues/98): the plan, its review and the approval.
- [#21](https://github.com/guedesdiogo/zikaron/issues/21): the rehearsal on the lab before the real vault.
- [production.md](../production.md#taking-the-vaults-database-back): the steps.
- Cloudflare's [point-in-time recovery](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/).
