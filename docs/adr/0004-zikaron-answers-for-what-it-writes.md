# ADR-0004: Zikaron answers for what it writes, and a client is not a user

- Status: Accepted
- Date: 2026-12-16
- Issue: [#47](https://github.com/guedesdiogo/zikaron/issues/47), of the epic [#35](https://github.com/guedesdiogo/zikaron/issues/35)
- Amends: none. [ADR-0005](0005-owners-interface-and-levels.md) §7 and [ADR-0009](0009-models-capture-and-generated-notes.md) §1 point here for what Zikaron guarantees
- Accepted by delegation of the owner, with the plan of #47, in [the comment «Aprovado por delegação do dono»](https://github.com/guedesdiogo/zikaron/issues/47#issuecomment-7763728830) ("Approved by delegation of the owner")

## Context

Zikaron is the only automatic writer of a vault, a repository in git that the owner can also edit outside it: in Obsidian, on GitHub or with any git client. A commit that Zikaron did not make counts as the owner's ([ADR-0001](0001-identidade-e-confianca.md) §2), and ADR-0005 §7 keeps that.

On 2026-12-16 Diogo decided what Zikaron answers for: «não vamos garantir o que vem de fora do zikaron, podemos até alertar e avisar, mas não vamos nos responsabilizar do que não foi o zikaron quem gravou» ("we won't guarantee what comes from outside Zikaron; we may warn, but we won't be responsible for what Zikaron didn't write").

Three facts stand next to that decision:
- **An agent that pushes to the repository writes as the owner.** Zikaron cannot tell its commit from the owner's.
- **An agent that reads a clone bypasses the read rules.** ADR-0001 §5 applies them on Zikaron's routes, and a clone is a plain folder.
- **A client's name decides the trust of what it wrote.** The `origin` of a version names its client, and the trust is computed from that name and from the configuration of the day (ADR-0001 §3 and §5).

GitHub is the history and the versioning of the vault. Today a version counts once it is committed; [#84](https://github.com/guedesdiogo/zikaron/issues/84) makes the server, not GitHub, decide when a note starts to count.

### Terms

- **Zikaron's writing:** every version that Zikaron commits through its GitHub App. It covers what an agent writes through `/v1` or `/mcp`, what Zikaron's own routines write and, once they exist, what the owner does on Zikaron's screens (ADR-0005).
- **The operator:** whoever sets up a vault's server and its clients' configuration. Today, the owner.
- **An edit outside Zikaron:** a file changed in the repository by anyone but Zikaron, as in ADR-0005.
- **A clone:** a copy of the repository on a computer, such as the one Obsidian edits.
- **The Durable Object:** the vault's own store on the server, outside git. It holds the index, the record of the versions Zikaron wrote, and the writes that did not reach the repository.
- **The read rules and the fence:** what each client may receive, and how recalled text goes out marked as data (ADR-0001 §5 and §6).
- **Client** and **agent:** as in ADR-0001 and ADR-0005.

## Decision

### 1. Zikaron answers for what it writes

For each version of its writing, Zikaron guarantees:
- **Who wrote it:** the client of the credential, in the `origin`. Nothing in the request chooses it: no field of the body, the address, or any header but the credential (ADR-0001 §1, [ADR-0008](0008-sign-in-and-tenants.md) §3). The commit's `Zikaron-Client` line repeats it as a label; the proof is Zikaron's record, below. Once the owner's screens exist, what the owner does there is recorded as theirs (ADR-0005 §5).
- **Who wrote it, not who said it:** the `source` and the `evidence` are the agent's own claims, capped by the channel and by `ownerClaims` (ADR-0001 §3 and §7).
- **The checks:** what an agent writes through `/v1` or `/mcp` passes the write rules of ADR-0001 §4, as [ADR-0003](0003-corrija-pela-palavra-do-dono.md) and [ADR-0006](0006-the-yes-and-the-clients-own-notes.md) left them. The level of ADR-0005 §2 joins them when it is built.
- **The secret filter:** today it runs on the text fields an agent writes, before the commit: the title, the body, the abstract, the entities and the evidence. It finds known patterns: it lowers the risk, and does not prove that a text holds no secret. ADR-0009 §10 adds it before every model call, when those calls are built.
- **The history:** the version reaches the repository as a commit. Zikaron never forces a push and never rewrites the history. A write that does not reach it, because an edit outside won or GitHub refused it, is kept on the server. Once they exist, the status (Story 2.6) and the screen of what failed (ADR-0005, Story 5.7) show it.

What tells Zikaron's writing apart is its own record of the versions it wrote, in the Durable Object (ADR-0001 §2, ADR-0008 §4). The author and the message of a commit do not, because whoever pushes writes them. Without that record, Zikaron cannot tell its writing apart, and a note without the `review` line counts as the owner's (ADR-0005 §3). Restoring a vault has to bring the record back with it (#21).

Today a version counts once it is committed. #84 decides when it will start to count.

On reading, whoever wrote a note, Zikaron applies the read rules and the fence on every route.

### 2. It does not answer for what it did not write

An edit outside Zikaron goes through none of §1: no check, no level and no secret filter. It is already in git's history when Zikaron reads it.

- **It counts as the owner's word,** by ADR-0005 §7, unless the note still has the `review` line or its `origin` can't be read. Counting as theirs is not Zikaron vouching for it. Zikaron does not vouch:
  - for who made it;
  - that it is true;
  - that it holds no secret;
  - that none of it came from an outside source, the case ADR-0001 marks with taint.
- **Zikaron reads it** by the push webhook, or by the periodic sync. From then on, the read rules apply to it.
- **When it crosses a write of Zikaron's, the owner's edit wins, as today** ([ADR-0002](0002-extracao-do-kelpie.md): the three-way merge), and the write is kept as in §1. #84 decides what changes for a note that already counts, and what the agent is told.
- **At most, Zikaron warns.** Once Story 5.7 exists, the screen lists what changed outside, after the fact. A warning about a text that looks like a secret has no story yet ([#49](https://github.com/guedesdiogo/zikaron/issues/49), "For later").

### 3. Agents use a served vault only through Zikaron

- **An agent reaches the memory only through Zikaron's routes,** with its own credential.
- **An agent can never use a credential that pushes to the repository.** What it pushed would count as the owner's word, with no check.
- **An agent never reads a clone.** A clone exposes the notes that the read rules withhold.

Zikaron enforces two things: the identity comes from the credential, and the read rules apply on every route. Its design assumes that its App is the only automatic writer of a vault, and keeping it so is the operator's job (ADR-0001).

Two things are out of its reach, and are the duty of whoever keeps a clone or a credential that pushes on a computer where an agent runs: that no agent can use that credential, and that no agent reads the clone.

**Whoever keeps a clone where an agent runs** blocks the clone's files in that agent's permissions, and keeps the credential that pushes out of that agent's reach. [clients.md](../clients.md) has the settings for Claude Code.
- It is a barrier, not a guarantee: a permission rule covers the agent's own tools, not every program the agent can start.
- Zikaron cannot see a clone. Once Story 5.7 exists, its list of what changed outside shows the owner the edits outside that its sync finds.
- The strict option is to keep no clone where an agent runs. Obsidian is optional, and the screens of ADR-0005 make that possible.

### 4. A client is not a user

- **A client is an agent:** a program with a credential and the settings of ADR-0001 §1, never a person. The owner's sign-in (Epic 3) is not accepted on `/v1` or `/mcp`, and an agent's credential never counts as the person (ADR-0005 §1, ADR-0008 §3).
- **Each client belongs to one person:** today, the owner of its vault, who is the only one (ADR-0008). When a vault has several people ([#82](https://github.com/guedesdiogo/zikaron/issues/82)), each client will name its person, and a commit made outside Zikaron will need a person too. Nothing is built for it here.
- **An agent's word is never a person's.** The one exception is the owner's word through a client with `ownerClaims` (ADR-0001 §4, ADR-0005 §2 and §3).
- **A credential belongs to one agent.** It is never shared with another agent or handed to a person.

### 5. A client's name is never reused

- **A name stays with what its client wrote.** A version's `origin` names its client, and that version's trust comes from the name. A name given to another agent would give it the notes of the first: their trust would follow the new agent's settings, and it could change them (ADR-0006).
- **So a name that leaves a vault's configuration is retired.** It never goes to another agent or person in that vault. The same agent may come back under its own name. `zikaron` is the server's (ADR-0008 §7).
- **Until the directory of ADR-0008 §4 refuses a retired name** (Story 3.3), this is a convention, and nothing in Zikaron checks it. The operator keeps each vault's list of retired names in their password manager, outside the repository, and checks it before adding a client.
- **"Retired" has the meaning of ADR-0008 §7:** retiring an agent is not distrusting it. Today, taking a client out of the configuration also marks its notes (ADR-0001 §5); the directory separates the two.

## Consequences

- **A served vault can still be edited in Obsidian, on GitHub or with git.** Those edits count as the owner's, and Zikaron does not vouch for them.
- **Whoever can push to the repository speaks as the owner** (ADR-0005, ADR-0008). The owner chooses who can.
- **The secret filter runs only on Zikaron's writing.** A secret in an edit outside is not removed by Zikaron, and stays in git's history. Truly deleting it is the owner's job, by hand.
- **The block in an agent's permissions depends on that agent.** Zikaron cannot see a clone.
- **The record of what Zikaron wrote lives in the Durable Object** (ADR-0008 §4). Without it, a note without the `review` line counts as the owner's (ADR-0005 §3).
- **The list of retired names depends on the operator** until Story 3.3.

## Alternatives considered

- **Vouch for edits outside: run the checks and the filter on them at sync time.** Rejected: the text is already in git when Zikaron reads it, so the checks could only warn, and the owner's own edits would be treated as an agent's.
- **Count nothing written outside as the owner's until they confirm it on the screen.** Rejected in ADR-0005 (D3 of #49): whoever edits in Obsidian would confirm twice.
- **Let agents work on a clone, with a line in the commit that names them.** Rejected: anyone who pushes writes that line, so Zikaron could not tell the agent from the owner.
- **Give each agent its own key that pushes.** Rejected: whatever key it uses, what an agent pushes is an edit outside, with no check.
- **Let only Zikaron's App push to the main branch, and take the owner's edits on another branch.** Rejected: edits in Obsidian and on GitHub would stop counting until merged, which ADR-0005 rejected (D3 of #49), and whoever holds the owner's credential could still push to that branch.
- **Mark Zikaron's commits with GitHub's signature, as a second record.** Not now: it does not change what Zikaron answers for. Rebuilding the record from the history belongs with restoring a vault ([#21](https://github.com/guedesdiogo/zikaron/issues/21)).
- **Enforce the block on the server.** Impossible: the server never sees a clone.
- **The list of retired names in this repository's documentation.** Rejected: the names belong to whoever owns the agents, as the rest of the configuration does.
- **Refuse a retired name in code now, with a new field in the configuration.** Not now: the directory of Epic 3 replaces that configuration, and the check comes with it.

## References

- [#35](https://github.com/guedesdiogo/zikaron/issues/35): the epic, its D3 and its "Constraints for what comes next".
- [#84](https://github.com/guedesdiogo/zikaron/issues/84): when a note starts to count.
- Claude Code: [permissions](https://code.claude.com/docs/en/permissions) and [sandboxing](https://code.claude.com/docs/en/sandboxing).
