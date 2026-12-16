# ADR-0005: The owner approves on Zikaron's own screens, and chooses how much goes in without them

- Status: Accepted
- Date: 2026-12-16
- Issue: [#86](https://github.com/guedesdiogo/zikaron/issues/86), of the epic [#49](https://github.com/guedesdiogo/zikaron/issues/49)
- Amends: [ADR-0001](0001-identidade-e-confianca.md) §1 to §5 and §7, as [ADR-0003](0003-corrija-pela-palavra-do-dono.md), [ADR-0006](0006-the-yes-and-the-clients-own-notes.md), [ADR-0008](0008-sign-in-and-tenants.md) and [ADR-0009](0009-models-capture-and-generated-notes.md) left them; ADR-0003; and ADR-0006 §2. "What changes in the earlier decisions" has the list
- Accepted by Diogo in the conversation of 2026-12-16 («Aceito o ADR-0005», "I accept ADR-0005"), after he approved the plan of #49

The number 0004 belongs to [#47](https://github.com/guedesdiogo/zikaron/issues/47), which records that Zikaron does not vouch for what it did not write.

## Context

Everything that only the owner may do (confirm, refuse, edit, pin, restore) is a file edit today, in Obsidian or on GitHub. Whoever doesn't want Obsidian has no way to run their own memory.

On 2026-12-16 Diogo decided that:
- **Zikaron has an interface of its own,** and Obsidian becomes optional: «Vamos remover o obsidian como interface e vamos ter a propria interface para aprovação» ("let's remove Obsidian as the interface and have our own interface for approval");
- **the approval has levels:** «podemos ter niveis de autoaprovação ao ponto de nada entrar sem aprovação ou "tudo" entrar sem aprovação» ("we can have levels of self-approval, from nothing going in without approval to 'everything' going in without it"). "Everything" still goes through the checks.

Two facts of the code stand in the way:
- **A pending note is already in the memory.** It is committed with `review: pending`, and the search, the recall and the core show it, marked. "Nothing goes in without approval" can't be true with the mark alone.
- **The owner's word is inferred from a missing record.** A version counts as the owner's when the server has no record of having written it. An approval made on a screen is written by the server, so it would never count as theirs.

### Terms

- **The owner:** the person a vault belongs to. Each vault has one, with one sign-in (ADR-0008).
- **Agent:** what ADR-0001 calls a client.
- **Tainted note:** as in ADR-0001 §5, with one clarification. What the owner said through an agent with `ownerClaims` isn't tainted while it waits, even when that agent is `exposed`, unless it is written over a tainted note.
- **An edit outside Zikaron:** a file changed on GitHub or in Obsidian.
- **Waiting, unconfirmed, confirmed:** the three states of a note, in §3.

## Decision

### 1. The owner decides on the screens

- **The screens live under `/app`,** in the same Worker. The first ones show what waits, what went in unconfirmed and what failed, and set the level.
- **One function says who the person is.** It accepts only the owner's sign-in: through Access at first, and through Zikaron's own sign-in when ADR-0008 arrives. An agent's credential never counts as the person, and the person's never works on `/v1` or `/mcp`.
- **No route or tool of an agent** writes a record of confirmation (§5), answers a note that waits or changes a setting. The owner's word through an agent with `ownerClaims` (§3) is the only way for a note to go in confirmed through an agent's route. The owner's methods are a separate type, which the agents' routes don't receive, and a test goes through every route and tool with every kind of agent.
- **What the owner decides counts at once** for the agents, without waiting for the commit. When a note starts to count is the decision of [#84](https://github.com/guedesdiogo/zikaron/issues/84), and this ADR depends on it.

### 2. The checks come first, and the level decides the rest

Every write through the API, the tools or the server's own routines goes through the checks of ADR-0001 §4, the same at every level. The level, one per vault, only decides whether what passed goes in or waits:

| What arrives | 1. Nothing goes in on its own | 2. What I said | 3. What the agents conclude, too | 4. Everything that passed |
|---|---|---|---|---|
| What the owner said, through the provider of an agent with `ownerClaims` | waits | goes in | goes in | goes in |
| A conclusion that isn't tainted | waits | waits | goes in, unless its type is in the list that waits | goes in |
| A tainted note | waits | waits | waits | goes in, marked |

- **A vault starts at level 1,** which is also the level when the settings are missing or can't be read. Losing them never lets more in.
- **What an agent without `ownerClaims` writes as said by the owner** is a conclusion, as in ADR-0001 §4.
- **What is written over a tainted note is tainted,** even when it is the owner's word. The last row applies.
- **The types that wait at level 3** start as `person`, `preference` and `decision`. The owner changes the list, and it applies to the notes that the server generates from a session too (ADR-0009 §5).
- **Level 3 believes what an agent says about its own note:** its type, and whether it came from outside. It doesn't believe an `exposed` agent. The screen says so.
- **A new version and an archive follow the level.** The server's report and its own archives don't: the one of finished tasks and the one of ADR-0009 §5. An agent that removes its own note doesn't wait either, because nothing goes in.
- **A change of level applies to what arrives next.** It moves no note.

**Two limits hold at every level.** At most 50 notes of one agent go in on their own in 24 hours, the owner's word included, and the next ones wait. At most 200 notes of one agent wait. The next one is refused with a code, and the agent can still replace or withdraw one of its own. The numbers are starting guesses, and changing them doesn't take a new ADR.

### 3. Going in is not counting as the owner's word

Only the owner confirms a note: on a screen or, from level 2 on, by their own word through an agent with `ownerClaims`, unless it is written over a tainted note. An edit outside Zikaron counts as theirs too (§7).

| | Waiting | Unconfirmed | Confirmed |
|---|---|---|---|
| Where the text is | On the server | In the vault, with `review: pending` | In the vault, without that line |
| Search, recall and core | No | Yes, saying that nobody confirmed it | Yes, as the owner's |
| An agent that isn't `privileged` | Only its own, in its waiting list | By ADR-0001 §5 and ADR-0009 §7 | Yes, except what ADR-0009 §7 keeps from an `exposed` agent |
| A `privileged` agent | Only its own, and only if not tainted | Only if not tainted | Yes |
| Who changes or removes it | Its author, and the owner | Its author, and the owner | The owner |

- **The taint wins over authorship.** The waiting list of a `privileged` agent shows only that its tainted note exists. The agent can withdraw that note, and can't replace it.
- **The format doesn't change.** An unconfirmed note is the pending note of ADR-0001.
- **The state comes from the trust, and not only from the line.** A note without the `review` line that doesn't count as the owner's is unconfirmed, and the screen lists it. An example is one written as the owner's word by an agent whose `ownerClaims` was turned off later. Without the line, it would count as the owner's if the Durable Object were lost, as today.

### 4. A note waits on the server, outside the vault

- **The waiting list is in the vault's Durable Object,** outside git and outside the index. The agent is told that its note waits, and can replace or withdraw it. What replaces a tainted note that waits is tainted too.
- **The "yes" is for the version on the screen.** Nothing goes in if the agent replaced the text, waiting or already in the vault, if the note it changes was changed, or if another note took its place in the vault. The owner may edit before confirming. Several notes can be confirmed together, but never a tainted one or one that the list didn't show whole.
- **The "no" takes the note off the list.** The owner can bring it back for 30 days, or delete the text at once. After 30 days it is deleted.
- **Later, a refused fact that comes back waits apart,** at any level, and counts for the two limits. The server keeps a fingerprint of the refused text for one year, made with a key that never leaves the Durable Object. The agent is told only that the note waits.
- **No note leaves the list by age.** The one exception is a session summary that nobody answered in 90 days (ADR-0009 §5).

### 5. A confirmation is a record

- **The server records each confirmation** in the Durable Object: the note's path, the hash of the version that goes in, when, and by which act. That version is the text the owner saw or edited, without the `review` line. Only the owner's actions write it.
- **It is a third case of ADR-0001 §3:** a version also counts as the owner's when that record exists. The two cases of today don't change, so no note gains or loses trust.
- **The "yes" also takes the `review` line out of the file.** The note keeps its `origin`. If the record is lost with the Durable Object, the file still counts as the owner's, and one with the `review` line still doesn't.
- **The record is for one text.** If an edit outside Zikaron changes the note before the commit, the "yes" doesn't apply to the result, and the owner sees it among what failed. A note that was in the vault stays unconfirmed, with its `review` line, unless that edit took the line out (§7). One that was waiting stays out.

### 6. The settings live with the vault

- **They are in the Durable Object, changed only on the screens,** never in a file of the vault, which an agent with access to the files could edit. The daily report lists each change.
- **What an agent is stays where it is:** in the deploy's configuration, until the directory of ADR-0008 §4. `ownerClaims` starts off for a new agent, and one that already has it keeps it.
- **Later, each agent has a rule for writing:** on its own, only when asked, or off. The server can't prove that a write was asked for. The rule limits an agent that writes too much, and not one that lies.

### 7. An edit outside Zikaron still counts as the owner's

It goes through no check and no level, and counts as the owner's word, as today, unless the note still has the `review` line or its `origin` can't be read. The screen lists what changed outside, after the fact. Nothing waits and nothing is blocked. What Zikaron guarantees about it is in ADR-0004.

### What changes in the earlier decisions

| Decision | Before | Now |
|---|---|---|
| ADR-0001 §1 | Only agents have an identity | The owner has one too, and the two never mix |
| §2 | The owner's channel is any commit the server didn't make | It is the interface, and any commit the server didn't make |
| §3 | Two cases count as the owner's | A third: there is a record that the owner confirmed it |
| §4 | A conclusion goes in as pending, and the "yes" is an edit in the vault. An agent removes any pending note. `pinned` only comes from the vault | The level decides, and the "yes" is on the screen. An agent removes only its own notes. `pinned` comes from the owner, on the screen or in the vault |
| §5 | Only a commit of the owner's removes the taint | The "yes" on the screen removes it too, one note at a time. A `privileged` agent learns that its own tainted note waits, and not what it says |
| §7 | The ADR lists the first agents and what each one is, one of them with `ownerClaims` | The configuration says it, for any owner's agents. `ownerClaims` starts off for a new one |
| ADR-0003 | The owner's word through an agent goes in at once | It waits at level 1. Over a tainted note, it waits at levels 1 to 3, and goes in unconfirmed at level 4 |
| ADR-0003 | No write replaces a core note or an archived one | It still holds for every agent. The owner does it on the screen |
| ADR-0006 §2 | Each agent changes only its own notes, and removes the pending ones of others | It removes only its own too |

ADR-0006 §1 stays: the order of the lines in the file still makes a "yes" given in the file conflict with a newer version.

## Consequences

- **While the list is not answered, the memory helps less than today.** No agent finds a waiting note, not even the one that wrote it. This includes a session summary (ADR-0009).
- **At level 4, the `privileged` agents still miss what came from an email,** until the owner confirms it. This keeps the content of an email from reaching, as an order, an agent that runs commands.
- **Whoever can push to the repository speaks as the owner,** to every agent. What protects it is who has access to the repository.
- **An agent that isn't `exposed` and was deceived** can say that its note didn't come from outside. At levels 3 and 4 the note goes in, unconfirmed, and the other agents receive it.
- **A deceived agent with `ownerClaims` goes further,** from level 2 on: what it writes as the owner's word counts as confirmed, and can replace a confirmed note. It is the risk that ADR-0001 and ADR-0003 already accept, now off by default. At level 1 it waits.
- **What waits is only on the server.** If the Durable Object is lost, so are the waiting notes, the refused ones and the settings, beyond Cloudflare's recovery copies of the last 30 days. Those copies also keep a deleted text for up to 30 days more.
- **Whoever takes the owner's sign-in does what the owner does.**
- **Approving without reading is possible.** The screens make it harder, and don't prevent it.

**Left open, for the plan of the story that needs it**
- How a note that the server generates from a session counts for the two limits: Story 4.7 ([#71](https://github.com/guedesdiogo/zikaron/issues/71)).
- What the agents are told when an edit outside wins over a "yes" that already counted: [#84](https://github.com/guedesdiogo/zikaron/issues/84).

## Alternatives considered

- **Notes that wait in the vault, marked, as today.** No new code, and they survive the loss of the Durable Object. Rejected: level 1 would be false, and a refused text would stay in the git history.
- **In the vault, but out of the search.** Less code. Rejected: a refused text would still stay in the history.
- **On another branch of the repository.** Rejected: the same history, and a second place to sync.
- **On the server, and visible to its author in the search.** The agent would remember what it wrote. Not now: the search would join two sources, with the trust rules in both. It can come later without changing the rest.
- **At level 4, a note counts as the owner's word.** Rejected: an email could give orders to an agent with a terminal.
- **An edit outside waits for the owner too.** Rejected: whoever edits in Obsidian would confirm twice.
- **Approving in the chat, through an agent.** Rejected: the "yes" would travel with the agent's credential, and would stop proving that a person gave it.
- **An Obsidian plugin.** Rejected: it makes Obsidian mandatory again.
- **An approval that the server doesn't record as its own writing.** Rejected: it would look like an edit outside Zikaron.
- **Without `ownerClaims`.** Rejected: the owner would confirm on the screen what they just said to an agent.
- **A level per agent.** Not now: one level per vault is easier to understand, and each agent will have its own rule for writing.

## References

- [#49](https://github.com/guedesdiogo/zikaron/issues/49): the plan, with the screens, the stories, the criteria and the two rounds of review.
- Cloudflare's recovery copy: [point-in-time recovery](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/).
