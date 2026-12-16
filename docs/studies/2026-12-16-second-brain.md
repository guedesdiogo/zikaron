# What the second-brain literature says about Zikaron

Study of 2026-12-16. It compares Zikaron with the ideas about second brains in a set of study notes. It decides nothing: decisions are in [`docs/adr/`](../adr/) and in the epics.

## Summary

- The sources confirm the design: provenance, inference marked as such, content read as data, archiving instead of deleting, correcting at the source.
- The cheapest gain is to index a note's `aliases`.
- The biggest risk is the queue of notes waiting for the owner's "yes". A queue that only grows makes people give up on the system.
- For the multiplayer, the sources ask for one repository per audience, a person responsible for each role, and human review of what is sensitive.

**How far it goes.** The study read 53 notes out of an estimated 400 on the subject. They are summaries of other people's material, mostly written by AI, and the originals were not read. Take it as a list of ideas to weigh, not as evidence that they work.

## Concepts and verdicts

"Already here" means that the design had it before the study.

| Concept | What it says | In Zikaron | Verdict |
|---|---|---|---|
| Raw data and inference | The raw data never changes; the inference is dated and can be redone | `origin.source`, `level` and `evidence`. The evidence is an id that lives in the client and may disappear | **Adapt:** keep notes distilled, and accept that limit |
| Content read is data, not an order | An outside source never becomes an instruction | The fence with a random id, and the taint | **Already here** |
| Source note | Keep who said it, where and in what format. The AI proposes, the person decides | `sources`, `evidence` and `review: pending` | **Already here** |
| Correct at the source | The correction goes to the source, and the next search confirms it | A correction creates a new version | **Bring,** as guidance to the client: correct the note, then search again |
| Human review of what is sensitive | A named person decides before a sensitive passage is shared | Only secrets are filtered | **Leave for the multiplayer** |
| The queue to process | Everything pending is a debt: if the queue doesn't empty, the person gives up | A pending note waits for an edit in its file | **Bring:** the age and the count in the report, and a cheaper "yes" |
| The graveyard of notes | Storing without understanding or linking ends in abandonment | Agents' notes can pile up | **Adapt:** avoid duplicates, and measure what is never recalled |
| Orphan notes, and a reason for each link | An orphan is a question, not an error. Similar is not the same as related | Neighbors by link, `contradicts` and `merged_into`. The report lists neither orphans nor broken links | **Bring** the check; **leave out** the mandatory reason |
| Atomic notes (Zettelkasten) | One idea per note, complete on its own | A recall shows the abstract or the first 400 characters, so a short note gives more | **Adapt:** guidance when writing, not a rule of the server |
| Properties and metadata | Structured fields make the search precise | A closed and validated frontmatter | **Already here** |
| Search instead of folders, and PARA | Find by searching; folders only for the system | Folders already come from the scope and the kind | **Leave PARA out** |
| Maps of content | One note that leads to the others | No generated map | **Adapt later:** a map per scope, written by the daily routine |
| RAG and chunks | Small pieces lose context; with little volume, the whole text wins | The unit is the note, with no vectors | **Keep as it is** |
| Retention | The owner sets the time limits; archive instead of deleting | `archived`, and the answer Q5 of #1 | **Already here** |
| Restore test | A backup that was never restored is not proven | The index rebuild has tests. The study found no test of restoring the vault | **Bring,** in the cutover |
| The index only reads | Adding and removing happen at the source. A revocation is proven by the refusal | The vault is the truth, and the index derives from it | **Bring** the revocation test; the rest is already here |
| One repository per audience | Each role has a person responsible, and the audience a note is for determines where it goes | One vault, one owner | **Leave for the multiplayer** |
| Levels of context | About the person, the agent's work and the company. The agent says the kind and the destination before writing | `kind` and `scope` | **Adapt:** the tool's description asks for the right scope |
| Context files for the AI | A file that guides the agent | Persona and rules belong to the client | **Leave out** |
| The line between person and AI | Say, at each step, where the person decides | The channels, and the answer Q3 of #1 | **Already here** |
| Privacy | Keys stay out of the conversation; sensitive text stays out of untrusted tools | Secrets filtered, logs without text | **Already here** |
| Note-taking habits | Fast capture, timed reviews, motivation, the visual graph | Agents do the capturing | **Leave out** |
| Automatic capture of conversations | Keep the raw text and let a routine digest it | v1 captures nothing, and a routine writes no conclusions | **Leave out of v1.** [Epic 4](https://github.com/guedesdiogo/zikaron/issues/43) took it up later |

## Where the sources disagree

- **Folders:** PARA as a starting point, no subject folders at all, or folders by area with a map.
- **Raw or distilled:** one side says that the full text is worth more than the summary, the other that what goes in without being understood becomes a deposit. For Zikaron: distilled in the vault, raw at the origin, and the evidence linking the two.
- **The size of a note:** one or two sentences, or a long text put together from pieces.
- **Links:** by hand and with a reason, or automatic by similarity.
- **Automation:** routines that capture and digest, or "the AI proposes and I decide". The second one also protects against planted memories.

## What serves a person, not an agent

- Writing in your own words in order to learn.
- Habit protocols, timed reviews and levels of skill.
- The visual graph. It helps the owner in Obsidian and says nothing to the agent.

Two of these ideas are worth something to an agent in another form. Picking up where you stopped is a handoff. The weekly review is the owner going through the notes that wait for a "yes".

The notes also show that **the exact word fails.** The same thing is written in several ways, above all in text that came from speech. That is the case for `aliases`.

## Recommendations

By value over cost. "Tracked" is the state on 2026-12-16; the issues are the source of truth.

| # | Recommendation | Cost | Tracked |
|---|---|---|---|
| 1 | Index `aliases` in the text search and as entity names. It helps with synonyms without vectors | S | [Epic 2](https://github.com/guedesdiogo/zikaron/issues/35), Story 2.5 |
| 2 | Teach how to write a note in the tool descriptions: search first, one idea per note, a title that states it, the right scope | S | Epic 2, Story 2.4 |
| 3 | In the same descriptions: after a correction, search again to confirm it | S | [#126](https://github.com/guedesdiogo/zikaron/issues/126) |
| 4 | Pending notes by age in the daily report | S | Epic 2, Story 2.6 |
| 5 | A "yes" that is cheaper than editing the file | M | [Epic 5](https://github.com/guedesdiogo/zikaron/issues/49) |
| 6 | Before production: restore the vault from a copy, rebuild the index, and prove that a revoked token gets 401 | S | [Story 1.9](https://github.com/guedesdiogo/zikaron/issues/21) |
| 7 | Broken links and notes with no link in the daily report, as a question and not as an error | S | Epic 2, "For later" |
| 8 | A generated map per scope | M | Epic 2, "For later" |
| 9 | Count how often each note is recalled, to find what nobody uses | M | Epic 2, "For later" |
| 10 | For the multiplayer: one repository per audience, a person responsible for each role, revocation on the same day, human review of what is sensitive | L | Not tracked: the multiplayer has no epic yet |

**Left out:** PARA as the structure, a mandatory reason for each link, automatic links by similarity, and habit rituals.
