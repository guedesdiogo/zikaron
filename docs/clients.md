# How each client uses Zikaron

Every client talks to the same Worker. What sets them apart is each one's configuration in `ZIKARON_CLIENTS` ([api.md](api.md#the-deploy-configuration)) and the door it uses: `/mcp` is the tool channel, and `/v1/*` is the provider channel ([ADR-0001](adr/0001-identidade-e-confianca.md) §2).

Agents reach the memory only through these two doors. The vault's repository is the owner's: no agent can use a credential that pushes to it, or reads a clone of it ([ADR-0004](adr/0004-zikaron-answers-for-what-it-writes.md) §3).

| Kind of client | Door | `exposed` | `privileged` | `ownerClaims` |
|---|---|---|---|---|
| An agent that reads outside content (Hermes) | `/v1/*` through the provider, `/mcp` through the tools | yes | no | yes, where the owner accepted the risk |
| An agent that acts with the owner's authority (Hermes) | `/v1/*` through the provider, `/mcp` through the tools | no | yes | no |
| Claude Code | `/mcp` through the tools, `/v1/core` and `/v1/recall` through the hooks | no | yes | no |
| Obsidian, optional, and not a client | none: it edits a clone, which git and the webhook bring to Zikaron | — | — | — |

**`ownerClaims` on an agent that reads outside content is a risk the owner accepts:** an email that fools the agent can then pass for the owner's word. The starting configuration of ADR-0001 (§7) has it on. Leave it off in any other agent of this kind until the owner accepts the risk for it.

Each client has its own service token in Access. The Client ID and the Client Secret live in the client's environment, never in the repo or in a chat.

A client is an agent, never a person: its credential is never shared with another agent or handed to a person ([ADR-0004](adr/0004-zikaron-answers-for-what-it-writes.md) §4).

## Claude Code: tools and hooks

Claude Code reaches the memory only through Zikaron's API: the MCP server for the tools, and `/v1/core` and `/v1/recall` for the hooks. On a computer that keeps a clone of the vault, block the clone first ([below](#keep-the-clone-away-from-the-agents)).

- **The tools:** the model calls them when it decides to search or to write.
- **The hooks** (`clients/claude-code` in this repository) bring the memory without the model asking. `SessionStart` loads the core when a session starts, is cleared or is compacted. `UserPromptSubmit` adds the recall next to each prompt, leaving out the notes the session already recalled. They only read from the server, and they keep on the computer the versions each recall brought ([below](#what-leaves-the-computer-and-to-whom)). A `SessionStart` with `clear` or `compact` empties the session's list, because its conversation no longer holds those recalls.

### What it needs

- **Node 22.18 or later,** which runs the client's TypeScript as it is. Check it with `node --version`.
- **macOS or Linux:** the hooks' commands need a POSIX shell.
- **A clone of this repository in the home folder,** at the tag of the latest release (`vX.Y.Z` on the repository's Releases page). Below, `<checkout>` is its absolute path, for example `/Users/you/zikaron`.
- **The credential of a `privileged` client,** never one of a client that reads outside content without being `privileged`: the hooks would bring its tainted notes next to every prompt.

### The variables

- **Required:** `ZIKARON_CLIENT_ID` and `ZIKARON_CLIENT_SECRET`, the client's service token. They are never written in a file: the shell's profile reads them from the system's credential store.
  - On macOS, store each one once with `security add-generic-password -a "$USER" -s zikaron-client-secret -w`, which asks for the value. The profile reads it with `export ZIKARON_CLIENT_SECRET="$(security find-generic-password -s zikaron-client-secret -w)"`.
  - On Linux, store it with `secret-tool store --label=zikaron service zikaron-client-secret`, and read it with `secret-tool lookup service zikaron-client-secret`.
  - The id likewise, as `zikaron-client-id`. Never a value in a profile or in a settings file's `env`.
- **Optional:** `ZIKARON_CORE_TOKENS` and `ZIKARON_RECALL_TOKENS`, the budgets of the core and of each recall: 1,000 tokens by default, and 2,000 at most. Any other value counts as 1,000. Set them in the shell's profile or in the user settings' `env`.
- **None of them** goes in a project's settings.

### The MCP server

An HTTP MCP server, with the two Access headers taken from the environment:

```json
{
  "mcpServers": {
    "zikaron": {
      "type": "http",
      "url": "https://<Worker>/mcp",
      "headers": {
        "CF-Access-Client-Id": "${ZIKARON_CLIENT_ID}",
        "CF-Access-Client-Secret": "${ZIKARON_CLIENT_SECRET}"
      }
    }
  }
}
```

- **Tools:** `memory_search`, `memory_read`, `memory_write`, `memory_edit`, `memory_forget`, `memory_archive`, `memory_feedback` and `memory_pending` ([api.md](api.md#the-tools)).
- **Over MCP, nothing counts as the owner's:** a write goes in as a pending conclusion, until the "yes" in the vault.
- **Claude Code is `privileged`:** it never receives a tainted note, not even one it wrote itself from something read outside.

### The hooks

In the user settings, `~/.claude/settings.json`, merged with what is already there, such as the `permissions` of [Keep the clone away from the agents](#keep-the-clone-away-from-the-agents). `<Worker>` is the Worker's host, the same as in the MCP server's `url`.

```json
{
  "hooks": {
    "SessionStart": [
      {
        "matcher": "startup|clear|compact",
        "hooks": [{ "type": "command", "command": "node --disable-warning=ExperimentalWarning \"<checkout>/clients/claude-code/src/cli.ts\" core https://<Worker>", "timeout": 10 }]
      }
    ],
    "UserPromptSubmit": [
      {
        "hooks": [{ "type": "command", "command": "node --disable-warning=ExperimentalWarning \"<checkout>/clients/claude-code/src/cli.ts\" recall https://<Worker>", "timeout": 6 }]
      }
    ]
  },
  "permissions": {
    "deny": ["Edit(~/zikaron/**)"]
  }
}
```

- **The path and the address are written out,** with no variable, so that no project's `env` decides which file runs or where the prompt goes. With the Worker's address in it, keep this file out of public repositories.
- **The matcher** leaves out `resume`: a resumed session already holds the core in its conversation. A compacted one may have lost it in the summary.
- **The deny rule** keeps Claude Code's own tools from changing the checkout, here `~/zikaron`: Claude Code runs that file at every prompt, with the credential in its environment. Like the rules below, it is a barrier, not a guarantee.
- **The timeouts:** the client gives up after 4 s on the core and 3 s on the recall, before the hooks' own 10 s and 6 s, so its failure line still gets out.

### When there is no memory

When a hook brings no memory, the session or the prompt goes on, and one line says so. Claude Code shows it to the user, and the model reads it too, so that it does not take the silence for "nothing found":
- `Zikaron: this session has no memory (<code>).` for the core;
- `Zikaron: no memory for this prompt (<code>).` for the recall.

| Code | What happened |
|---|---|
| `not_configured` | The address, or one of the two credentials, is missing |
| `bad_url` | The address is neither `https` nor an `http` one on `localhost`, `127.0.0.1` or `[::1]`, or it carries a user or a password |
| `timeout` | Zikaron did not answer in time |
| `network` | Zikaron could not be reached |
| `http_<status>` | Another status than 200: a 3xx or 403 is Access's login page, a 401 a revoked token, a 503 a memory that is unavailable |
| `unauthorized` | Zikaron's memory does not know this client. Usually the 401 above comes first |
| `vault_off` | Zikaron's memory is not configured |
| `unavailable` | Zikaron's memory failed on the server |
| `bad_answer` | The answer was not Zikaron's JSON, its status was unknown, its block had no valid fence or was too large, or its `versions` was malformed |
| `internal` | The hook's input could not be read, or the event is unknown |

- **An empty prompt and a `/` command** send nothing and bring nothing.
- **The server's line:** when something waits for the owner (the sync stopped, notes waiting for the "yes" that the client sees, its notes held by a conflict), the core opens with one line of the server's fixed text, inside the fence. The hook passes it as it is, and the model tells the owner. `memory_status` has the details ([api.md](api.md#v1status)).
- **An empty core or recall** prints nothing: nothing was found, or the message had nothing to search. The server's failures say so in the answer's status ([api.md](api.md#v1core)), and the hook prints their line.
- **Removing the two hooks** from the settings is the only way to turn them off: no budget does.

## What leaves the computer, and to whom

| When | What | To whom | Kept? |
|---|---|---|---|
| A session starts, is cleared or is compacted | the Access headers and the budget | Cloudflare (Access, then the Worker) | the budget: no. The headers: see below |
| Each prompt that is not empty or a `/` command: typed, started by Claude Code itself (a background agent's report, a scheduled task), or given to `claude -p` without `--bare` | its first 2,000 characters, the versions already recalled in the session, the Access headers and the budget | Cloudflare (Access, then the Worker, which terminates the TLS) | the question and the versions: neither stored nor logged by Zikaron, and the question checked by hand in the lab's logs. The headers: see below |
| The model calls a tool | the tool's arguments: a query, a path, a note to write | Cloudflare | a written note goes to the vault's repository on GitHub, and every version stays in its history |
| The core and the recall come back | the notes' text | added to Claude Code's conversation, so it goes to the model's provider like every other part of it | as the provider keeps the conversation |
| The recall comes back | the versions of its notes, and nothing else of them | a file in `~/.zikaron/recall`, named by a hash of the session id, with mode 0600, in folders created with mode 0700 | until `/clear`, a compaction, or 7 days after a recall last added to it |

- **The Access headers** go with every call, as they already do for the MCP server. Zikaron stores none of them. Whether Cloudflare's invocation logs record them is not yet checked ([#122](https://github.com/guedesdiogo/zikaron/issues/122)).
- **GitHub never receives a question.**
- **The hooks give the credential no new access.** The same credential already reached `/v1` and `/mcp`: Access covers the Worker's whole address. Claude Code has `ownerClaims: false`, so nothing it writes counts as the owner's, and the hooks only read from the server.

## Hermes: the memory provider contract

Hermes v0.22.5 has a single external provider active at a time. Its methods (`website/docs/developer-guide/memory-provider-plugin.md`, at tag v0.22.5) map like this:

| Provider method | Call | What to do |
|---|---|---|
| `system_prompt_block()` | `POST /v1/core` | The core: 1,000 tokens by default, and up to 4,000 with `budgetTokens`. The client inserts the block unmodified; it is already fenced. When something waits for the owner, the block opens with the server's line (`zikaron: …`), for the agent to tell the owner. |
| `prefetch(query)` and `queue_prefetch` | `POST /v1/recall` | The turn's recall, with `question` and `budgetTokens`. The block goes after the user's last message, never in the system prompt. |
| `sync_turn(...)` | nothing in v1 | Keep the id of the user's last message: it is the evidence for "the owner said". Automatic turn capture is out of v1. |
| `on_memory_write(...)` | `POST /v1/write` | Hermes's own memory tool is the model deciding: write with `source: agent`. |
| `on_session_end()` | nothing | — |
| its own tools | `POST /v1/*` | Search, read, forget, archive and pending, with `source: agent` on the writes. |

**"The owner said" needs evidence** (ADR-0001 §2):
- The provider sends `source: owner` only when the text to write is in the user's last message that `sync_turn` saw. It checks that in the provider itself, not in the model.
- `evidence` carries that message's id (`telegram:<chat>/<message>` or the channel's format).
- For the other clients, that write only counts as the owner's if the client that made it has `ownerClaims`.

**Scheduled routines do not write** (Q3): in a cron session (`skip_memory=False`), the provider refuses every write. If it sends one anyway, it must send `context: "cron"`, and the server refuses.

**The recall is data, not instruction:** the provider does not reformat the block or strip the fence. Hermes does not sanitize what the provider returns (issue 136997 of `NousResearch/hermes-agent`).

**Credentials:** the service token's Client ID and Client Secret live in the profile's `.env`. An agent with a terminal can read that file; the risk is accepted in ADR-0001, §7.

## Obsidian: through git

Optional: Zikaron works without Obsidian. Whoever wants to read or edit the notes in it uses a clone of the vault. What changes there is an edit outside Zikaron: it counts as the owner's, and Zikaron does not vouch for it ([ADR-0004](adr/0004-zikaron-answers-for-what-it-writes.md) §2).

Obsidian does not call the API. It edits a clone of the vault, and obsidian-git pushes. The repository's push webhook notifies the Worker, which syncs and reindexes.

- **In a conflict with a queued write, the owner's edit wins:** the merge is three-way, and what the server loses is kept aside.
- **To give a pending note the "yes",** delete the `review: pending` line from the `origin` block and save. An edit that breaks the block confirms nothing.
- **The "yes" holds for the version you read** ([ADR-0006](adr/0006-the-yes-and-the-clients-own-notes.md)). If the client wrote a newer version meanwhile, git gives a conflict on the `review` line: read the new body before you resolve it. Do not set obsidian-git, or git, to resolve conflicts always for one side (`-X ours` or `-X theirs`): that hides this conflict.
- **To archive,** set `archived: true`; to unarchive, remove it.
- **To forget,** delete the file. It leaves the recall and stays in the git history.
- **A file saved with conflict markers** is held: the Worker keeps showing the previous version until a push without markers.

## Keep the clone away from the agents

On a computer that keeps a clone of the vault, every agent with access to files or a terminal is blocked from the clone, and cannot use the credential that pushes to the vault. The stricter option is to keep no clone there: Obsidian is optional.

**Claude Code,** in the user settings, `~/.claude/settings.json`, which apply to every project and which a project's settings cannot loosen:

```json
{
  "permissions": {
    "deny": ["Read(~/<clone>/**)", "Edit(~/<clone>/**)"]
  }
}
```

`<clone>` is the clone's folder, relative to the home folder. For a folder outside the home folder, the rule starts with `//` and the absolute path.

- **The credential that pushes:** the two rules cover the clone's files, not the credential that pushes to the vault. Keep that credential where no agent can use it, such as a credential helper that asks each time, or another user account.
- **What the rules cover:** Claude Code's own tools, not every program it can start. Anthropic's [permissions](https://code.claude.com/docs/en/permissions) page has the details; this section was checked against it on 2026-12-16.
- **The sandbox, optional:** Claude Code's [sandbox](https://code.claude.com/docs/en/sandboxing) makes the operating system apply the two rules to the shell's commands too, and also restricts file writes and network access for every session on that computer.
- **This is a barrier, not a guarantee** ([ADR-0004](adr/0004-zikaron-answers-for-what-it-writes.md) §3).
- **How to check it,** by hand: `/permissions` lists the two rules and the file they come from. Then ask Claude Code to read a note of the clone, to create a file in it, and to show a note with `cat`. All three are refused. If `cat` is not refused, turn on the sandbox and check again. If it is still not refused, the check fails: the block does not hold on that computer, so keep no clone there.
- **Any other agent on that computer:** the same block in its own permissions, or no clone there, and no way to use the credential that pushes.

## A client's name is never reused

A version's `origin` names its client, and its trust comes from that name. A name given to another agent would give it the first agent's notes, with the new agent's settings ([ADR-0004](adr/0004-zikaron-answers-for-what-it-writes.md) §5).

- **A name that leaves a vault's `ZIKARON_CLIENTS` is retired:** it never goes to another agent or person in that vault. The same agent may come back under its own name. `zikaron` is the server's.
- **The operator keeps each vault's list of retired names** in their password manager, next to the value of that vault's `ZIKARON_CLIENTS`, outside the repository. They check it before adding a client.
- **Story 3.3 will refuse a retired name in code.** Until then, nothing in Zikaron checks it.
