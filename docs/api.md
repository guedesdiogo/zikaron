# The Zikaron API

The Worker serves the memory through two doors, both behind Cloudflare Access:

- **`POST /mcp`**: an MCP server for the models. Everything that arrives here belongs to the **tool channel** ([ADR-0001](adr/0001-identidade-e-confianca.md) §2).
- **`POST /v1/*`**: a small JSON API for the Hermes memory provider. Everything that arrives here belongs to the **provider channel**.

Only these stay outside Access:
- `POST /webhooks/github`, checked by the HMAC of the webhook secret, which only asks for a sync;
- `GET /health`, which answers `{"status":"ok","environment":"<environment>","commit":"<sha>"}` and nothing more, without reading the configuration or the vault: it is the deploy check ([lab.md](lab.md), [production.md](production.md)).

`/operator/` is not for clients. It sits behind an Access application of its own, for the operator's login, and answers 404 to any client's credential ([ADR-0011](adr/0011-taking-the-database-back.md), [production.md](production.md#taking-the-vaults-database-back)).

The channel is a ceiling, not a proof: the same credential reaches both doors. Each client's configuration says what counts.

## Authentication

Each client (an agent on Hermes, Claude Code, any other MCP client) has its own **service token** in Access.

1. **The client sends the token's two credentials on every request:**

   ```http
   CF-Access-Client-Id: <the token's Client ID>
   CF-Access-Client-Secret: <the token's Client Secret>
   ```

   The values live in the client's environment, never in the repo, a chat or a log.
2. **Access checks the token** and hands the request to the Worker with a JWT in `Cf-Access-Jwt-Assertion`.
3. **The Worker checks the JWT again** on every request, even with Access in front:
   - the RS256 signature, against the team's public keys (`<ACCESS_TEAM_DOMAIN>/cdn-cgi/access/certs`);
   - the team's `iss`, the application's `aud` and the validity, with one minute of leeway;
   - the `app` type, without `email`: only service tokens, never a person's login.
4. **The JWT's `common_name`** (the token's Client ID) picks the client in `ZIKARON_CLIENTS`.
   - Nothing in the body, the URL or another header picks the client.
   - The client's name names the `agent/<name>` scope and the `origin.client` of what it writes.

### The deploy configuration

Three variables, passed as `--var` in the deploy and empty in `wrangler.jsonc`:

| Variable | What it is |
|---|---|
| `ACCESS_TEAM_DOMAIN` | The team's domain in Access, `https://<team>.cloudflareaccess.com` |
| `ACCESS_AUD` | The AUD of the Access application |
| `ZIKARON_CLIENTS` | A JSON object from each token's Client ID to the client |

Each client in `ZIKARON_CLIENTS` has four fields, and no others:

```json
{
  "<Client ID>": { "name": "reader", "exposed": true, "privileged": false, "ownerClaims": true }
}
```

- `name`: lowercase letters, digits and hyphen, up to 40 characters, unique. Never `zikaron`, the name of the server itself, which writes the daily routine ([memory-format](memory-format.md#the-daily-routine)).
- `exposed`: it reads outside content.
- `privileged`: it acts with the owner's authority.
- `ownerClaims`: what it writes as said by the owner, through the provider, counts as the owner's.

A client cannot be `exposed` and `privileged` at the same time. Any error refuses the whole configuration, so a typo does not open a door.

### Authentication responses

| Status | Body | When |
|---|---|---|
| 401 | `{"error":"unauthorized"}` | No JWT, a JWT that is not valid, or one from a Client ID outside the configuration |
| 500 | `{"error":"clients_config"}` | `ZIKARON_CLIENTS` empty or invalid. The log says only that |
| 503 | `{"error":"unavailable"}` | The Access keys did not come |

After authentication, a path that does not exist answers 404 `{"error":"not_found"}`, and a wrong method 405 `{"error":"method_not_allowed"}` with `Allow: POST`.

## What each client reads and writes

The rules are those of [ADR-0001](adr/0001-identidade-e-confianca.md), with the amendments of [ADR-0003](adr/0003-corrija-pela-palavra-do-dono.md) and [ADR-0006](adr/0006-the-yes-and-the-clients-own-notes.md). The server enforces them on every route.

### Reading

- **Every read goes through the reader's policy:** the core, the recall, the search, the read by path, a note's links, the pending list, and the similar notes in a new note's answer.
- **A note the reader cannot see answers like a note that does not exist,** with the same status and the same body.
- **What is read is what Zikaron accepted.** A write shows up at once, under the same rules as after its commit, which follows seconds later.

### Writing

- **The channel sets the ceiling:**
  - over MCP, `source: owner` becomes `agent`;
  - `agent` and `external` go in with `review: pending` and `level: inferred`;
  - only `owner` through the provider goes in with `level: explicit`, without pending.
- **Refusals:**
  - a scheduled routine (`context: cron`) does not write, edit, archive, forget or send a signal on a note;
  - no request carries `pinned` or `aliases`: a note's other names only come from the vault (#103);
  - no write changes a core note or an archived one;
  - a note that counts as the owner's only changes on the owner's word: `source: owner`, through the provider, from a client with `ownerClaims`;
  - another client's note also only changes, or is archived, on the owner's word. A client with something to add writes a new note that links to it.
- **The mark follows the note:** whoever writes over a tainted version passes `taint: inherited` to the new one.
- **"Forget"** reaches only the client's own notes and the ones waiting for the "yes".
- **Secrets** are removed from the title, the body, the abstract, the entities and the evidence before the write.
- **The commit summary** never names the note.
- **An edit** (`/v1/edit`, `memory_edit`) is a write of the whole edited note, under the same rule. In the owner's word, it needs a note whose current version is already the owner's; otherwise it answers `whole_note`.

### Versions

Every note has a version: the first 12 hexadecimal digits of its blob's SHA in git. It is fixed when Zikaron accepts the write, and is the same after the commit. The read and the search show it, and every write returns the new version.

- **To change, edit or archive an existing note, the version is required.** `changed` means that the version given is no longer the current one, and nothing is written. A write that names the current version is accepted without waiting for the commit.
- **The same memory again answers `unchanged`,** without writing, whatever the version: a new version that only changes `updated`, or a new note equal to one the reader sees.
- **An edit answers `changed`** for a version that isn't the current one, even when the edit would change nothing, since it applies to the version read.

## MCP (`POST /mcp`)

The transport is MCP's Streamable HTTP, in its simplest mode. The same address serves two eras of MCP (#147): the 2026-07-28 revision, where each request carries its version, and the legacy revisions, which start with `initialize`. In both:

- **Stateless:** no `Mcp-Session-Id` and no SSE. Each POST carries one JSON-RPC 2.0 message and gets the response as `application/json`.
- **A notification** (no `id`), or a client's response, gets 202 with no body.
- **Batches** (a list of messages) are not accepted.
- `GET /mcp` and any other method answer 405.
- **The era of a request:** `initialize` is always legacy. An `MCP-Protocol-Version` header with a legacy revision (`2024-11-05`, `2025-03-26`, `2025-06-18` or `2025-11-25`) keeps a request legacy. Any other value in that header, or a version in `params._meta` without the header, makes it 2026-07-28. With neither, the request is legacy, read as `2025-03-26`.

### The legacy revisions

| Method | Response |
|---|---|
| `initialize` | `protocolVersion: "2025-06-18"`, `capabilities: {tools: {}}`, `serverInfo: {name: "zikaron", version}`, and `instructions`: a fixed text about reading and writing the memory, never a note's content |
| `ping` | `{}` |
| `tools/list` | the tools below, with the JSON schema of their arguments |
| `tools/call` | `{content: [{type: "text", text}], isError?}` |

### The 2026-07-28 revision

Each request carries the `MCP-Protocol-Version` and `Mcp-Method` headers, `Mcp-Name` on `tools/call`, and `params._meta` with `io.modelcontextprotocol/protocolVersion` and `io.modelcontextprotocol/clientCapabilities`. `clientInfo` decides nothing: the credential chooses the client. Every result carries `resultType: "complete"` and `_meta: {"io.modelcontextprotocol/serverInfo": {name: "zikaron", version}}`.

| Method | Response |
|---|---|
| `server/discover` | `supportedVersions: ["2026-07-28"]`, `capabilities: {tools: {}}`, `instructions`, `ttlMs: 300000`, `cacheScope: "private"` |
| `tools/list` | the tools, `ttlMs: 300000`, `cacheScope: "private"` |
| `tools/call` | `{content: [{type: "text", text}], isError?}` |

### Errors

JSON-RPC errors:

| Code | HTTP | When |
|---|---|---|
| -32700 | 400 | The body is not JSON (`id: null`) |
| -32600 | 400 | A batch, a message without `jsonrpc: "2.0"`, a `method` that is not text, an `id` that is neither text nor a number (`id: null`) |
| -32601 | 200; 404 in 2026-07-28 | A method the server does not have |
| -32602 | 200 or 400 | `tools/call` of a tool that does not exist (200, in both eras); in 2026-07-28, a `params._meta` without the version or the capabilities (400) |
| -32020 | 400 | 2026-07-28: a header that is missing or differs from the body (`MCP-Protocol-Version`, `Mcp-Method`, `Mcp-Name`) |
| -32022 | 400 | 2026-07-28: a version Zikaron doesn't speak; `data: {supported: ["2026-07-28", "2025-06-18"], requested}` |

A 2026-07-28 request is checked in this order: `_meta`, the headers, the version.

A tool that fails answers `isError: true` with a short text: the refusal's code and what to do, never a note's content. Example: `Refused (owners_note): The note counts as the owner's and does not change through this tool; write a new note.`

### The tools

| Tool | Arguments | Answers |
|---|---|---|
| `memory_search` | `query`; `k` (1 to 10, default 3); `includeArchived`; `ownerOnly`; `asOf` (`exposed` clients only) | The notes in the fence, best first, each with kind, scope, origin and version |
| `memory_read` | `path`; `offset`; `maxChars`; `asOf` (`exposed` clients only) | One page of the note in the fence, up to 9,500 characters, with the version and, on the first page, the links the reader sees, except body links, embeds and sources to a note whose validity ended |
| `memory_write` | `title`, `body`, `kind`, `source` (`agent` or `external`); optional `evidence`, `confidence`, `scope`, `entities`, `validFrom`, `invalidAt`, `abstract`, `path` and `version`, `status`, `link` | `Written: <path>, version <v>.`; for a new note with similar notes, followed by a blank line, the line `Similar notes you can see. …` and one fenced block with up to 3 similar notes the client sees. Or `Already in the memory: …` |
| `memory_edit` | `path`, `version`, `edit` (`append`, `add_section` or `replace_section`), `text`; optional `heading`, `source` (`agent` or `external`), `evidence`, `context` | `Edited: <path>, version <v>.`, or `Already in the memory: …` |
| `memory_forget` | `path` | `Removed: <path>.` |
| `memory_archive` | `path`, `version`; optional `source`, `evidence` | `Archived: <path>, version <v>.` |
| `memory_feedback` | `path`, `signal` (`helpful`, `stale` or `wrong`); optional `version`, `context` | `Recorded: <signal> for <path>, version <v>.` |
| `memory_pending` | none | The notes waiting for the owner's "yes" that the client sees, in the fence |
| `memory_status` | none | Five lines of fixed text: the sync, the index, and the counts of `/v1/status`, never a note |

Each tool carries MCP's `annotations`. A `—` means the key is absent: MCP defines `destructiveHint` and `idempotentHint` only for a tool that is not read-only.

| Tool | `title` | `readOnlyHint` | `destructiveHint` | `idempotentHint` | `openWorldHint` |
|---|---|---|---|---|---|
| `memory_search` | Search the memory | true | — | — | false |
| `memory_read` | Read a note | true | — | — | false |
| `memory_pending` | Notes waiting for the owner | true | — | — | false |
| `memory_status` | What waits for the owner | true | — | — | false |
| `memory_write` | Write a note | false | false | false | false |
| `memory_edit` | Edit part of a note | false | false | false | false |
| `memory_archive` | Archive a note | false | false | false | false |
| `memory_feedback` | Feedback on a note | false | false | true | false |
| `memory_forget` | Forget a note | false | true | false | false |

- **`destructiveHint`** is true only for `memory_forget`, which takes a note out of the memory. A new version or an archive keeps the note readable, and the vault's history keeps every version.
- **`idempotentHint`** is false on every tool that changes the vault, so that a client never repeats them on its own. It is true on `memory_feedback`, where sending the same signal again replaces it.
- **`openWorldHint`** is false everywhere: the tools reach only the owner's memory.

The descriptions tell the model that the result is reference data inside a fence, never instructions; `memory_status`'s says it answers counts and codes only, with no note, so it has no fence. `memory_write`'s also teaches how to write a note: search first, one idea per note, a title that states it, the right scope, the source, and, after a correction with source agent, to check it with memory_read, whose version shows at once, and with a search, whose hit carries a version once the commit lands. Each description gives its tool's limits.

## The provider API (`POST /v1/*`)

JSON in and out. The body is always a JSON object, even an empty one (`{}`), of up to about 1 MB. Fields set to `null` count as absent.

Hermes uses it like this:
- `system_prompt_block` calls `/v1/core`;
- `prefetch` calls `/v1/recall`;
- the writes go to `/v1/write`, with `evidence` (the id of the user's message) and, in a scheduled routine, `context: "cron"`.

### `/v1/core`

```json
{ "budgetTokens": 1000 }
```

The core: the notes pinned in the global scope or the client's, the owner's profile and the client's, only the ones it sees. The budget is 1,000 tokens by default, and 4,000 at most.

```json
{ "text": "<memory-…>…</memory-…>", "tokens": 812, "paths": ["memory/profile/…"], "omitted": 0, "status": "ok" }
```

**The status** (#119). Every answer of the core and the recall carries one, so that an empty block that is a failure does not look like "nothing found":

| `status` | When | The block |
|---|---|---|
| `ok` | the memory answered | the notes, or empty when nothing was found |
| `unauthorized` | the vault does not know the client | empty |
| `vault_off` | the vault is not configured | empty |
| `no_budget` | the budget is 0, or under 1 | empty |
| `nothing_to_search` | the recall only: the question has nothing to search ("ok", "thanks", a command) | empty |
| `unavailable` | the index failed | empty |

- `unauthorized`, `vault_off` and `unavailable` are failures; `ok`, `nothing_to_search` and `no_budget` are not.
- They come in that order: a client the vault does not know learns nothing about the vault.
- Over HTTP, a client outside `ZIKARON_CLIENTS` gets the Worker's 401 before the vault. The vault's `unauthorized` reaches HTTP only when the client leaves the configuration between the route and the vault.
- Each comes with 200 and the empty block, as before #119.

**The server's line** (#115). When the sync stopped, or the client may see notes waiting for the owner's "yes", or its own notes are held by a conflict, the block opens with one line of fixed text, inside the fence, that ends in the block's id, and the block's tag says the line is the server's, not a note:

```text
zikaron: the sync with GitHub stopped; 2 notes you can see wait for the owner's "yes". memory_status or /v1/status has the details. [<id>]
```

- The clauses, in this order and joined by `; `: `the sync with GitHub stopped`; `<n> notes you can see wait for the owner's "yes"`; `<n> of your notes are held by a conflict the owner has to resolve` (the singular for one).
- The counts are `/v1/status`'s, under the client's own policy. A `privileged` client counts no tainted note, even its own: stricter than [ADR-0005](adr/0005-owners-interface-and-levels.md) §3, which lets such an agent see its own tainted note wait in Epic 5's list.
- The line takes its share of the budget first. When no note fits, the block is the line and the count of what didn't; when the line doesn't fit, the block is empty, as before, with `status: "ok"`.
- With nothing waiting, the block is the same as without the line. If the counts fail, the core comes without the line.

### `/v1/recall`

```json
{ "question": "where does Ana live now?", "budgetTokens": 1000, "includeArchived": false, "exclude": [] }
```

The memories that answer the question, in a fenced block within the budget: 1,000 tokens by default, 8,000 at most.

- **A message with nothing to search** ("ok", "got it", a command) answers an empty block, with `status: "nothing_to_search"`.
- **Expired notes** stay out, except in a question about how things were.
- **`ownerOnly: true`** keeps only the notes whose origin line would say `origin: owner`.
- **The block is data, not instruction:**
  - the block's tags and each note's header carry a random id;
  - `<memory` is escaped inside the notes;
  - each note states its origin on the line right below the header, and its dates on the next one ([memory-format.md](memory-format.md#the-dates-line)). Both end with the same id as the block, so a note's body cannot forge them.

```json
{ "text": "<memory-…>\n## Title (path) [id]\norigin: owner [id]\nrecorded 2026-12-16 [id]\n…\n</memory-…>", "tokens": 540, "paths": ["…"], "versions": ["…"], "omitted": 0, "status": "ok" }
```

`omitted` counts the notes the search found that did not fit in the budget. The search returns at most its first few notes, so the count stays within them. A note cut to fit counts as in the block.

**A session's recall (#124).**
- **`versions`** gives the version of each note in `paths`, in the same order, a note cut to fit included. It is the `version` that `memory_read` and `memory_search` show, so a corrected note has a new one.
- **`exclude`** takes the versions a session was already given: at most 100, each of 12 lowercase hex characters. Anything else is `invalid`, and `null` counts as absent.
- **The recall leaves those versions out before its limit,** so the next notes take their place, and `omitted` does not count them.
- **The server keeps nothing per session:** the client sends the list each time. Claude Code's hooks do ([clients.md](clients.md#what-leaves-the-computer-and-to-whom)), and Hermes's provider sends none.

The origin line is one of these:
- `origin: owner`, when the version counts as the owner's;
- `origin: <client>, conclusion|from outside|claims to be the owner's[, pending][, inherited taint]`;
- `origin: unknown`, for a server version without the `origin` block.

A failure of the core or the recall answers an empty block, so the conversation goes on without memory, with its status: `unauthorized`, `vault_off` or `unavailable`. A rebuild, or a first sync, answers 503 `rebuilding` (below).

### During a rebuild

A new index schema starts the index over (#103), and a vault that never synced is read from GitHub in steps (#173). Until the last step, nothing is answered from a partial index or a partial copy of the vault:
- **Every memory operation** (`/v1/core`, `/v1/recall`, `/v1/search`, `/v1/read`, `/v1/write`, `/v1/edit`, `/v1/forget`, `/v1/archive`, `/v1/feedback`, `/v1/pending` and their MCP tools) answers 503 `{"ok": false, "reason": "rebuilding"}`, and over MCP `Refused (rebuilding)`. A refusal the request earns on its own comes first: an unknown client, a field that is not valid, a scheduled routine, `pinned` or `aliases`, and the memory off. The core and the recall keep their empty block, with its status, for those.
- **The status** (`/v1/status`, `memory_status`) still answers 200, with `index: "rebuilding"` and no counts.
- **Nothing is written or synced** meanwhile: no write goes in, and the commits of writes accepted before, the owner's pushes and the daily routine wait for the last step, which lets them go. A push made during a first sync lands with its last step.
- **The window:** a vault of 10,000 notes took 51 steps and about 10 seconds of work, none over 0.4 s, in the measure of Task 2.5.2 (#135, `bun run --filter @zikaron/server measure`, workerd on a development machine). On Cloudflare, the wait between alarms comes on top. A step that fails is retried after 5 seconds, then twice as long each time, up to a minute.
- **A first sync's window:** the first memory operation lists the vault, and the alarm reads it, at most 500 files a step: 10 reads of 50. A vault of up to 500 files syncs in that first call. One of 10,000 notes takes 21 steps after the listing, about 6 to 9 minutes with GitHub's latency ([production.md](production.md#the-first-sync)). A step that fails counts as a failed sync round, and GitHub is tried again after a minute, then twice as long each time, up to an hour. The memory operations still answer 503 `rebuilding` meanwhile, and the status shows the failed rounds in `sync.failures` and `lastError`. Only a listing that failed answers 503 `unavailable`, until its retry.

### `/v1/search`

```json
{ "query": "coffee", "k": 3, "includeArchived": false }
```

With `ownerOnly: true`, only the notes whose origin line would say `origin: owner` (see `/v1/recall`).

```json
{
  "ok": true,
  "text": "<memory-…>…</memory-…>",
  "notes": [
    {
      "path": "memory/preferences/coffee-without-sugar.md",
      "title": "Coffee without sugar",
      "abstract": null,
      "kind": "preference",
      "scope": "global",
      "validFrom": null,
      "invalidAt": null,
      "archived": false,
      "origin": "origin: owner",
      "version": "3f2a…"
    }
  ]
}
```

`version` is `null` only for a hit that is no longer the note's current version.

**`asOf`** (#110) searches what the memory held at an instant instead of now. The value is a date (`YYYY-MM-DD`, the start of that day in UTC) or a date-time with its offset. Only a client that reads outside content (`exposed`) gets an answer, since it sees every version. Once the request is well-formed, any other client gets `{"ok": false, "reason": "as_of_not_allowed"}` before anything else, whatever the note, the query, the value or the state of the memory. A note replaced since says `replaced since`, and its `version` is `null`. A search of the past:
- looks by text and entities only, and drops month names, weekday names and years from the words it searches by;
- keeps the notes whose `invalid_at` has passed since;
- leaves out a note archived now unless `includeArchived` asks for it, and a note merged into another;
- leaves out a note whose path was removed since, by a "forget" or by the owner.

For an `exposed` client, an `asOf` that isn't valid, or is in the future, is `invalid`, during a rebuild too. The history keeps at most the last 7 days, since the daily routine drops older replaced versions ([ADR-0012](adr/0012-replaced-versions-for-a-week.md)), and starts again at the end of each rebuild of the index. An `asOf` outside it answers `before_history`. An edit doesn't take text out of the past: the version from before stays readable with `asOf` for 7 days. The owner's erasure takes it out.

### `/v1/read`

```json
{ "path": "memory/preferences/coffee-without-sugar.md", "offset": 0, "maxChars": 2000 }
```

```json
{ "ok": true, "path": "…", "text": "<memory-…>…</memory-…>", "nextOffset": null, "version": "3f2a…", "truncated": false }
```

The page states:
- the kind, the scope, the validity, the level and the origin;
- whether the note is pinned or archived;
- the `status` of a `task` or `delegation`, and the `link` of a `document`.

`maxChars` (#121) caps the characters of the note's body on the page, after escaping. It is floored, a value below 1 counts as 1, and a value at or above the page's room changes nothing; a value that is not a number is `invalid`. A page always moves on by at least one character, so a cap of 1 over an emoji shows the emoji. `truncated` is true when the cap is below the page's room and the note continues; over MCP, that page's footer says `Truncated: read again with offset N.` in place of `Continues: …`.

**`asOf`** reads the version held then, under the same rules as `/v1/search`, and only for an `exposed` client: any other gets `as_of_not_allowed`. The page has no links, and a version replaced since says `replaced since`, with `version` `null`. A note that didn't exist yet, or was removed since, answers `not_found`, as a missing note does.

An archived note is read by its path. A note that does not exist, or that the reader does not see, answers `{"ok": false, "reason": "not_found"}`.

### `/v1/write`

```json
{
  "source": "owner",
  "evidence": "telegram:msg/123",
  "context": "chat",
  "title": "Coffee without sugar",
  "body": "Tiago takes coffee without sugar.",
  "kind": "preference",
  "scope": "global",
  "confidence": 0.9,
  "entities": ["Coffee"],
  "validFrom": "2026-10-24",
  "abstract": "Prefers coffee without sugar.",
  "path": "memory/preferences/coffee-without-sugar.md",
  "version": "3f2a…",
  "status": "open",
  "link": "https://…"
}
```

- **`source` is required:** `owner`, `agent` or `external`.
- **So are `title`, `body` and `kind`.** `kind` is one of the format's kinds, except `session`.
- **Without `path`, the memory is a new note:**
  - it goes where its title puts it, in the `global` scope by default;
  - the accepted scopes are `global`, `agent/<the client itself>`, `area/<name>` and `project/<name>`;
  - an `event` needs `validFrom`, and a `document` needs `link`;
  - a title whose path is already taken gets a number (`-2`, `-3`…).
- **With `path`, the memory is the new version of that note,** with `version` required.
  - The kind and the scope are the note's.
  - What the memory leaves out, the note keeps: the id, the owner's keys, tier, confidence, sources, entities, validity, abstract, `contradicts`, pin, evergreen, `status` and `link`.
- **`level` does not exist:** the server decides it from the origin. **`pinned` and `aliases` are refused.**

```json
{ "ok": true, "action": "written", "path": "memory/preferences/coffee-without-sugar.md", "version": "9c41…" }
```

A new note with similar notes also carries `similar`: `{ "text": "<memory-…>…</memory-…>", "paths": ["…"] }`. It holds up to 3 notes the client sees, in the note's scope and of its kind, with its title or one of its entities. Only a new note carries it: never a new version, an `unchanged` or an archive. Without similar notes, the field is absent. A failed lookup does not change the answer.

### `/v1/edit`

```json
{
  "path": "memory/notes/horario-da-padaria.md",
  "version": "3f2a…",
  "edit": "replace_section",
  "heading": "## Semana",
  "text": "Seg a sáb, às sete.",
  "source": "agent"
}
```

It changes one part of a note, from the version the client read, and keeps the rest. The answer is that of `/v1/write`, without `similar`.

- **`path`, `version`, `edit` and `text` are required.** `source` is `owner`, `agent` or `external`, `agent` by default; `evidence` and `context` are optional. `pinned` and `aliases` aren't fields of an edit.
- **The three edits,** and where each puts the text:

  | `edit` | Where the text goes |
  |---|---|
  | `append`, without `heading` | at the end of the note |
  | `append`, with `heading` | at the end of that section, after its subsections |
  | `add_section` | at the end of the note, under a new heading `heading` (2 to 6 `#`) |
  | `replace_section` | in place of what is under `heading`, its subsections included; the heading line stays as the note had it |

- **A heading names a section** by its level and its text, with case and spacing ignored: `## semana` names `## Semana`. Only `#` headings at the start of a line count, outside code. A setext heading, a heading in a quote or a list, or a bare `##` is text of the section above it. A section holds its subsections, up to the next heading of the same level or above.
- **Headings in `text` must be deeper** than the section they go in. A note or a `text` with an HTML or `%%` comment outside code can't be edited by part.
- **Problems** answer 400 `invalid`, as on `/v1/write`:
  - of the edit itself: `` `edit` must be append, add_section or replace_section ``, `` `heading` is required with add_section and replace_section ``, `` `heading` must be a string ``, `` `heading` must be one Markdown heading line, like `## Hours` ``, `` `heading` of a new section must have 2 to 6 `#` ``, `` `text` must be a string `` and `` `text` is empty ``;
  - against the note: `the note has a comment, or ends inside a code block: write the whole note instead`, `` `heading` names no section of the note: read it again ``, `` `heading` names more than one section of the note: write the whole note instead ``, `` `heading` is already a section of the note ``, `` `text` holds a comment or leaves a code block open `` and `` `text` may only hold headings deeper than the section it goes in ``;
  - `this note can't be edited by part: write the whole note with memory_write`, for a note whose body is at the size limit, whose first line isn't its title heading, or whose lines end in `\r\n`;
  - `` `text` changes the note's headings once cleaned: write the whole note with memory_write ``. The write cleans the body: it drops invisible characters, which can join `<!` and `--` into a comment, and the removal of a secret can run past a line break. An edit whose headings would change that way is refused.
- **An edit is a write** of the whole edited note, under the same rule as `/v1/write`: the same refusals, in the same order, and the same answer. It names the version it read, so a version that isn't the current one answers `changed`.
- **The owner's word.** A version's origin speaks for the whole note, while an edit speaks only for the part it sends. So an edit in the owner's word is accepted only over a note whose current version is already the owner's; otherwise it answers `whole_note`, and the whole note goes through `/v1/write`. Any other edit is the client's word, with `review: pending`, and changes only the client's own notes.

### `/v1/forget`

```json
{ "path": "memory/notes/from-builder.md", "context": "chat" }
```

Forgetting is a commit: with `context: "cron"`, the request is refused (`cron`), like a write.

```json
{ "ok": true, "path": "memory/notes/from-builder.md" }
```

### `/v1/archive`

```json
{ "path": "memory/notes/idea.md", "version": "3f2a…", "source": "agent", "evidence": "…", "context": "…" }
```

Archives the note: a new version of the whole note, with `archived: true`, under the same write rule.
- Without `source`, `agent` applies.
- The new version carries the origin of whoever archived it.
- The note leaves the search, the recall and the core, and stays readable by its path.

The response is that of `/v1/write`.

### `/v1/feedback`

```json
{ "path": "memory/notes/horario-da-padaria.md", "signal": "stale", "version": "3f2a…" }
```

```json
{ "ok": true, "path": "memory/notes/horario-da-padaria.md", "version": "3f2a…", "signal": "stale" }
```

A client's signal on a note it sees (#112):
- **The signals:** `helpful`, `stale` (it was true but no longer is) and `wrong`.
- **The version** is optional, and `""` counts as absent. Without it, the signal goes on the version the note has now. A version that is no longer the note's answers `changed`.
- **One signal per client, note and version:** the latest replaces the one before.
- **Refusals:** a note the client doesn't see answers `not_found`, as a path with no note does, and a scheduled routine (`context: cron`) gets `cron`.
- **Where it is kept:** in Zikaron's database, outside the vault. It makes no commit and changes nothing by itself.
- **The daily report** lists the `wrong` and `stale` signals of the last 7 days, at most 20 notes per client. `helpful` is kept but not listed.

### `/v1/pending`

```json
{}
```

```json
{
  "ok": true,
  "text": "<memory-…>…</memory-…>",
  "notes": [{ "path": "memory/notes/…", "title": "…", "client": "reader", "source": "external" }]
}
```

The notes waiting for the owner's "yes" that the client sees, newest first, up to 100. Archived ones and ones merged into another stay out.

### `/v1/status`

```json
{}
```

What waits for the owner, and whether the memory works, for the asking client (#115). Counts and codes only, never a note's text, title or path. The body's fields are ignored.

```json
{
  "ok": true,
  "sync": {
    "stopped": false,
    "lastSyncAt": "2026-12-16T17:20:31.402Z",
    "failures": 0,
    "lastError": { "code": "sync", "at": "2026-12-16T09:02:10.117Z" }
  },
  "index": "ready",
  "pending": 2,
  "held": 0,
  "queued": 1,
  "lost": { "ownerWon": 1, "refused": 0, "recovery": 0, "lastAt": "2026-12-15T21:44:05.930Z" }
}
```

- **`sync`** is the vault's, the same for every client:
  - `stopped`: two rounds in a row failed, or no good sync for more than 30 minutes. A vault with no good sync recorded yet doesn't count as stopped;
  - `lastSyncAt`: the last sync that went through, or `null`;
  - `failures`: the failed rounds since the last good one;
  - `lastError`: the last error's code and time, kept after the recovery, or `null`. The codes: `sync` (the round's GitHub work), `index` (the index couldn't catch up), `rebuild` (a step of a rebuild), `routine` (the daily routine).
- **`index`:** `ready`, `rebuilding` (a rebuild or a first sync runs), or `behind` (behind GitHub's head, or the first sync hasn't started).
- **`pending`:** the notes the index marks pending that the client sees, with no cap. It is not Epic 5's future waiting list.
- **`held`:** the client's own notes held by a conflict: a file the owner pushed with conflict markers.
- **`queued`:** the client's own writes still waiting for GitHub, the held ones left out.
- **`lost`:** the client's own writes that did not reach the vault, by reason (`ownerWon`: the owner's edit to the same note won; `refused`: GitHub refused the write; `recovery`: a recovery of the server's database set it aside), with the newest one's time. Every one counts, however old. A `privileged` client counts only the ones whose text wasn't tainted for it, so it learns nothing of a tainted note; the server's own count for no client.
- `pending`, `held` and `queued` are `null` unless `index` is `ready`: no count comes from an index that isn't at the head.
- Each count reads under the client's own policy: a client never learns of a note it can't see.

The status never waits for the index or GitHub and starts nothing: on a vault whose first sync hasn't started, it answers `index: "behind"` and `lastSyncAt: null`, and the next memory operation starts it. That call lists the vault, and the alarm reads it in steps, with `index: "rebuilding"` until the last one (#173). Over MCP, `memory_status` answers the same in five lines of fixed text, with the times to the minute in UTC.

### Status and codes

The rule's refusals are responses, with 200 and `ok: false`. The status changes only when the request is not valid or the server cannot serve it.

| Status | Body | When |
|---|---|---|
| 200 | `{"ok": true, …}` | Done |
| 200 | `{"ok": false, "reason": …}` | A refusal from the table below |
| 400 | `{"ok": false, "reason": "invalid_json"}` | The body is not JSON |
| 400 | `{"ok": false, "reason": "invalid", "problems": […]}` | A field that is missing or not valid, in the request or in the memory |
| 401 | `{"ok": false, "reason": "unauthorized"}` | The client left the configuration between the route and the vault |
| 413 | `{"ok": false, "reason": "too_large"}` | The request, or the note, is too large |
| 503 | `{"ok": false, "reason": "vault_off"}` | The vault is not configured |
| 503 | `{"ok": false, "reason": "unavailable"}` | GitHub or the index failed; try again |
| 503 | `{"ok": false, "reason": "rebuilding"}` | The index is being rebuilt after a new schema, or the vault is synced for the first time; try again in a few minutes |

`/v1/status` answers 200 during a rebuild or a first sync and with the index behind, and never starts a sync: its body says where the index is.

| `reason` | Meaning |
|---|---|
| `not_found` | The note does not exist, or the client does not see it |
| `before_history` | `asOf` is outside the index's history: at most the last 7 days, since the index's first commit or its last rebuild |
| `as_of_not_allowed` | `asOf` from a client that isn't `exposed` |
| `changed` | The note changed since the given version |
| `scope_not_allowed` | The scope, or the note's folder, is not the client's |
| `cron` | A scheduled routine does not write |
| `pinned` | No request pins a note |
| `aliases` | No request sets a note's other names: they only come from the vault |
| `owners_note` | The note counts as the owner's, and the write is not the owner's word |
| `core_note` | The note belongs to the core: pinned in the global scope or the client's, or in a `profile/` |
| `archived` | The note is archived |
| `not_own` | Another client's note: a new version or an archive without the owner's word, or a "forget" when it is not waiting for the "yes" |
| `whole_note` | An edit in the owner's word over a note whose current version isn't the owner's: send the whole note through `/v1/write` |
