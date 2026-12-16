# ADR-0007: The gate merges the PR that meets the merge conditions

- Status: Accepted
- Date: 2026-12-16
- Issue: [#32](https://github.com/guedesdiogo/zikaron/issues/32)
- Accepted by Diogo, with the plan of #32

The numbers 0004 and 0005 are reserved by the stories of [#35](https://github.com/guedesdiogo/zikaron/issues/35).

## Context

A PR with green CI and an approved Review waited for an open session, because only a session could merge it. The gate, the workflow that publishes the required check `prumo/portao`, already read every open PR, but it could not merge.

## Decision

**The gate squash-merges a PR that meets the merge conditions** (prumo D59). The repo variable `PRUMO_AUTOMERGE` at `ligado` turns this on. The conditions are:
- an approved **Review** on every issue the PR closes, posted by an account in the repo variable `PRUMO_DONOS`, that covers the lines the PR changes now;
- `CI passed` and the other checks of the last commit green;
- every conversation resolved, and no review asking for changes;
- the branch up to date with `main`. The gate updates it when it is behind.

**What the gate does not merge.** An agent session merges these by hand, under the same conditions:

| The PR | Can the gate still merge it? |
|---|---|
| touches `.github/workflows/**` or the root `CLAUDE.md` | never |
| has the `merge:manual` label, on it or on its issue | never |
| is a draft, or comes from a fork or from Dependabot | never |
| touches another protected path | only with the `ordem-do-owner` label, added after the last push |
| had the `critico`, `seguranca` or `merge:manual` label taken off | only with the `ordem-do-owner` label, added after that |

- The protected paths are the prumo's list and the ones in `.prumo/qualidade/portao.json`.
- A PR that changes only files directly in `.prumo/qualidade/`, and only makes the rules stricter, counts as a normal PR.

## Consequences

- **The gate merges `critico` and `seguranca` PRs too,** when the Review approves them. Diogo's control over them is the plan: no code starts before he approves it.
- **The Review is not independent.** Every session acts as Diogo's account, so the gate cannot tell who wrote the comment, only that it came from that account. The same goes for the `ordem-do-owner` label: what keeps a session from adding it alone is the git-guard, on Diogo's machines, and not GitHub.
- **A PR can bring its own exception to the ratchet.** CI accepts it. It is seen in two places: the file is a protected path, so a session merges that PR, and the Review checks the reason.
- **A merge reaches staging with no end-to-end test after it,** until [#12](https://github.com/guedesdiogo/zikaron/issues/12). The deploy checks only `/health`. A merge goes no further than staging: production goes out only by a release that Diogo orders.

**To turn it off,** on Diogo's order:
- `gh variable delete PRUMO_AUTOMERGE --repo guedesdiogo/zikaron` goes back to the merge by a session;
- `gh variable set PRUMO_AUTOMERGE --repo guedesdiogo/zikaron --body pausado` holds every PR, the ones a session merges too.

## Alternatives considered

- **Leave the switch off.** Rejected: a green PR waits for the next session.
- **GitHub's native auto-merge.** Rejected: it does not read the Review.
- **A gate that merges only a list of allowed paths, or never a `critico` or `seguranca` PR.** Rejected: the manual merge is done by an agent, with the same account and the same Review, so it adds a wait and not a second reader. `merge:manual` holds the issues Diogo wants to see.
