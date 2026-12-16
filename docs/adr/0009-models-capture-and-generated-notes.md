# ADR-0009: The server may call models, capture sessions and write what a model concluded, within the trust rules

- Status: Accepted
- Date: 2026-12-16
- Issue: [#64](https://github.com/guedesdiogo/zikaron/issues/64), of [#43](https://github.com/guedesdiogo/zikaron/issues/43)
- Amends: [ADR-0001](0001-identidade-e-confianca.md) §3 (the `session:` prefix of `evidence`), §4 (the server's own routine) and §5 (what each client receives), as [ADR-0003](0003-corrija-pela-palavra-do-dono.md) and [ADR-0006](0006-the-yes-and-the-clients-own-notes.md) left them; [ADR-0002](0002-extracao-do-kelpie.md), only for the vectors, the judge, the session summaries and the proposed facts
- Accepted by Diogo in the conversation of 2026-12-16 («Aceito o ADR-0009», "I accept ADR-0009"), after he approved the plan of #43

The numbers 0004 and 0005 are reserved ([#47](https://github.com/guedesdiogo/zikaron/issues/47) and [#49](https://github.com/guedesdiogo/zikaron/issues/49)), 0007 belongs to [#32](https://github.com/guedesdiogo/zikaron/issues/32) and 0008 to [#44](https://github.com/guedesdiogo/zikaron/issues/44).

## Context

Nothing in Zikaron calls a model. ADR-0002 brought Kelpie's code for vectors, judge and summaries switched off, and says that a model only comes back by Diogo's decision, as a paid option. ADR-0001 §4 says that the server's own routine writes no new content, after Diogo's answer Q3: what an agent deduced waits for the owner's "yes", and scheduled routines never write.

On 2026-12-16 he asked for five things in the v1: search by meaning, a judge that reorders the results, capture of sessions, session summaries and automatic improvement. He also asked to configure what spends money: the keys, their order and the limits. On whether the server may write, on its own, what a model concluded, he answered «Sim, como pendente» ("Yes, as pending").

This brings four new risks:
- **Outside text gets a new way into the memory.** A page read in a session could become a note that an agent with a terminal obeys.
- **Private text leaves for a model provider.**
- **The server holds keys that spend the owner's money.**
- **The server keeps conversations,** which are more personal than notes.

### Terms

- **Vectors:** a numeric form of each note, to find notes by meaning.
- **The judge:** a model that reads the best results of a search and puts them in order.
- **Raw text:** the messages of a session, as the client sent them.
- **Generated note:** a session summary, or a fact the server proposes from a session.
- **Connection:** a provider, a model and, when the provider asks for one, a key, with its own limits.

## Decision

### 1. Every model call goes through one gate, and every function starts off

- **One module calls models, the gate.** Before each call it checks that the function is on, that the text is in a scope models may read and that the limits have room. Then it runs the secret filter. It guarantees only what Zikaron itself records, through the API, MCP or its own routines. For any other text there is at most a warning (ADR-0004, #47).
- **Notes and messages go to the model as data,** marked as such, and code checks the format of the answer.
- **The owner turns the functions on one by one,** and one switch stops all of them. With them off, the server behaves as it does without this ADR.
- **No agent changes these settings,** by any route or tool, or through the files of the vault. The deploy may set a ceiling, which the owner's value does not pass.
- **A failure never holds the memory.** With the model failing, slow or over a limit, writes and sync go on, and the search answers in the order it has without models.

### 2. What leaves Cloudflare, and to whom

| Text | Goes to | When |
|---|---|---|
| Notes and questions, for the vectors and the judge | Workers AI, inside Cloudflare | the search with models is on |
| The raw text of one session, for the summary and the proposals | the first connection in the owner's order. Claude Haiku 5.5, at Anthropic, comes first | the session memory is on |

- **A scope can be left out of models.** Its notes never go to one, and its sessions are not captured.
- **The screen says who receives what** before the owner turns a connection on.
- **The providers come from a closed list in the code:** Workers AI and Anthropic at first.
- **The text moves to the next connection** when the one before reached its own limit, ran out of credit, had its key refused, or was down or too slow. When a provider asks to slow down, only a connection of another provider takes over.
- **It does not move** when the answer comes out of format, when the model declines, when the general limit ended or when the scope is left out of models. The same text would go to one more company for nothing.

### 3. Keys and subscriptions

- **The owner pastes a key on a screen, and it is stored encrypted in the vault's Durable Object.** The encryption key is a secret of the Worker, with one derived key per vault, so a copy of the database alone opens nothing. Changing it encrypts the stored keys again.
- **A stored key is never shown again,** and never goes to git, a log, an agent or a conversation.
- **The server never takes the login of a subscription,** from any provider. A subscription helps through the API credits of its plan, with a normal API key.
- **A paid connection needs a limit of money.** A limit without a value means the deploy's ceiling, never "no limit".

### 4. Capture stores messages, outside git, for a short time

- **The capture route only stores.** It writes no note and accepts no claim about who said what. The session belongs to the client of the credential.
- **It receives** the prompts, the final answers and the names of the tools used, never what a tool read or returned.
- **The raw text stays in the Durable Object, never in git,** for 7 days. The owner may choose from 0 to 30. With 0, it is deleted as soon as the session is summarized, and waits for the summary for one day at most. Cloudflare's recovery copy keeps it for up to 30 days more.
- **It starts with one client,** a single Claude Code. Any other client, even another Claude Code, is refused until a decision of its own.

### 5. The server writes generated notes (amends ADR-0001 §4)

Q3 has two halves: what an agent deduced waits for the "yes", and routines never write. Both change, for the server's own work only. Without any client's request, it may:
- write generated notes, which wait as the rules below say;
- archive a summary nobody answered, besides the closed tasks it already archives.

The rules:
- **Clients are still refused** when they write from a scheduled routine, or when they write the kind `session`. Generated notes use a function that no route reaches.
- **A generated note is a conclusion, not the owner's word.** Its `origin` has the session's client, `channel: tool` and `source: agent` or `external`. Until the owner confirms it, it does not count as the owner's, not even from a client with `ownerClaims`. After that it does, as any note the owner confirmed (ADR-0001 §3).
- **It waits for the "yes", like any conclusion.** Epic 5 (#49) proposes levels of approval, in ADR-0005. When they exist, a generated note follows the level the owner chose for what agents conclude: at levels 1 and 2 it waits, at level 3 it goes in if it is not marked as outside, and at level 4 it goes in with its marks. Until the levels exist, it is always pending.
- **Its `evidence` is `session:<id>`.** The server refuses that prefix from a client, also in another case, with spaces or with look-alike letters. It keeps its own list of the notes each session generated, so a rewrite by the client does not lose the trace.
- **The model reads the raw text of one session and no note,** so a tainted note cannot come out clean through it.
- **No routine changes** a note of the owner's, a core note or an archived one, and a generated note never lowers another in the search.
- **A summary nobody answered in 90 days,** counted from its last version, does not wait forever. One that is in the vault without the owner's confirmation is archived. One that waits outside the vault, as Epic 5 proposes, never went in, and is erased from the server.

### 6. Beyond local files, a session counts as outside

A session that used anything besides the tools that only read and edit local files generates notes with `source: external`, which are tainted. A terminal command, a web page and a connector all count. So does a session that sends no list of tools, and every session of an `exposed` client. The server keeps the list of the tools that count as inside.

The taint follows the note at any level of approval, and only the owner removes it.

### 7. Who receives generated notes (amends ADR-0001 §5)

One rule is added to the table of ADR-0001 §5: **an `exposed` client never receives a note generated from another client's session,** on any path. It is the client most open to injection, and without this rule the work of every coding session would reach it.

The rest does not change: a `privileged` client never receives a tainted note, not even one from its own sessions.

### 8. The owner can delete a session

It is the owner's act, on a screen, and not a routine, so it does not go against Q5 (old notes are archived, never deleted).

| What | What happens |
|---|---|
| The raw text | Erased at once |
| A generated note that waits | Erased from the server, if it waits outside the vault, as Epic 5 proposes. Until then it is a file in the vault, and the next line applies |
| One that went in and the owner did not confirm, rewritten by the client or not | Leaves the vault, with its earlier versions out of the index and of the vectors, also after a rebuild |
| One that the owner confirmed or edited | Stays, because it is the owner's, who may remove it too |
| What was already committed to git | Stays in the history until the owner rewrites it |

### 9. The search with models (amends ADR-0002)

- **The vectors never work without the judge.** In Kelpie's measurement, with 10,000 notes and 150 questions, the right note was in the top 5 in 77.3% of them without models, 79.3% with vectors alone and 89.3% with both. Vectors alone were worse on people who share a first name: 50.0%, against 64.7%. With the judge, an outdated note came first in 2 of 11 questions, because it does not see dates. If the vectors turn out too slow here, the judge alone is the second choice.
- **The policy of the reader stays in the query.** For a client, a model only sees what that client may read.
- **Code has the last word on time:** a replaced or expired version goes below the current one, whatever the judge says.
- **The evaluation comes back,** with synthetic data and run by hand. The search with models is only turned on if, on 10,000 synthetic notes, it gets at least 15 more of the 150 questions right in the top 5, no fewer of the 34 about shared first names, and puts no outdated note first.
- **The rest of Kelpie's models stays off:** the write decision, the resolution of conflicts, Dream, the merge of duplicates and the one-line abstracts. Each needs a decision of its own.

### 10. What no setting turns off

1. The identity comes from the credential.
2. The taint follows the note, and only the owner removes it.
3. What a model writes does not count as the owner's word until the owner confirms it.
4. No routine changes a note of the owner's, a core note or an archived one, and a generated note never lowers another in the search.
5. The secret filter runs before Zikaron stores a text and before any model call, for every connection.
6. A note of the vault is archived, never deleted by age. The raw text, and a summary that never went in, are not notes of the vault.
7. The recall goes out inside the fence, generated notes included, and logs and the record of use carry no text.

## Consequences

- **Most summaries will wait for the owner.** Almost every coding session runs a command, so by §6 its notes reach Claude Code only after the owner's "yes", at any level. If that is too much to answer, §6 is the choice to review.
- **The mark of outside content is not a proof.** The client reports its own tools, and a person can paste an outside text in a prompt. A client that lies gets nothing it cannot get today by writing a note directly.
- **A session can be lost.** If its summary waits for a limit longer than its raw text lasts, there is nothing left to summarize. The status counts these.
- **A text sent to a provider does not come back.** Its retention is the provider's.
- **The encryption of the keys is ours to get right.** Whoever takes over the Worker, with its secret, can read them. Then every key is revoked at its provider.
- **The estimated cost is about US$ 10 a month,** with a starting limit of US$ 15. The estimate is ours, and the invoice is the provider's.
- **"Deleted" has two limits:** Cloudflare's recovery copy and the git history. The documentation says both.
- **A vault of another owner keeps models off** until a decision of its own (Epic 3, [#42](https://github.com/guedesdiogo/zikaron/issues/42)).
- **Three texts that came from Kelpie cite "ADR-0009", which is Kelpie's own.** They now say so.

## Alternatives considered

- **Keep every model off.** It was the plan of #35. Rejected by Diogo.
- **Synthesized answers in the search.** Rejected: the agent that asks already writes the answer.
- **Claude Code summarizes its own session,** and the server keeps no raw text. Rejected: the hook runs while the person closes the program, each client would need its own version, and the limits and the record of use would not see it.
- **The raw text in the vault.** Rejected: git keeps it forever, so nobody could delete a session.
- **Each key as a secret of the Worker,** which [the plan's reviewers preferred](https://github.com/guedesdiogo/zikaron/issues/43#issuecomment-7760477425). It has less code of ours, and nothing to encrypt. Rejected: each key would be a new version of the server, added in Cloudflare's dashboard, and Diogo asked to add, order and limit several of them.
- **Cloudflare Secrets Store, or AI Gateway,** for the keys. Rejected: both are filled through Cloudflare's dashboard or API, which a customer of Epic 3 does not have, and AI Gateway's documentation shows no limit by running time.
- **The login of a subscription in the server.** Rejected: no provider's page read for #43 clearly allows it, and Google's forbids it.
- **Terminal commands counted as inside.** More summaries would arrive alone. Rejected: a page read by a command would pass unmarked.
- **Generated notes that always wait, whatever the level.** Rejected: an owner who lets in what agents conclude would still have to answer each one.
- **Vectorize, Queues and Workflows.** Not now: the vectors fit in the vault's database, where the reader's policy is part of the query.

## References

- [#43](https://github.com/guedesdiogo/zikaron/issues/43): the plan, with the criteria, the costs and the pages read on subscriptions.
- Kelpie's measurement: [memory-eval.md](https://github.com/guedesdiogo/kelpie/blob/f033cf3/docs/spikes/memory-eval.md).
- The models: [`@cf/baai/bge-m3`](https://developers.cloudflare.com/workers-ai/models/bge-m3/) and [`@cf/cloudflare/clef`](https://developers.cloudflare.com/workers-ai/models/clef/).
- Cloudflare's recovery copy: [point-in-time recovery](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/).
