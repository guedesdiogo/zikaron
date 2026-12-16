# ADR-0008: Zikaron signs people in itself, and one server holds many isolated vaults

- Status: Accepted
- Date: 2026-12-16
- Issue: [#44](https://github.com/guedesdiogo/zikaron/issues/44), of the epic [#42](https://github.com/guedesdiogo/zikaron/issues/42)
- Amends: [ADR-0001](0001-identidade-e-confianca.md) §1, where it puts Cloudflare Access and the deploy configuration behind the identity. ADR-0001 §2 to §6 stay as they are, now per tenant. Until Story 3.7 of #42, Access and the deploy configuration go on working for the first tenant (§8)
- Accepted by Diogo in the conversation of 2026-12-16 («Sim, aprovo», "Yes, I approve"; the record is in #42). The review of PR #45 came after it, and added what the decisions leave open or don't cover, in §3, §5, §7 and §8. No decision changed

The numbers 0004 and 0005 are reserved ([#35](https://github.com/guedesdiogo/zikaron/issues/35), and the interface and the approval of notes, in Epic 5), 0006 belongs to [#37](https://github.com/guedesdiogo/zikaron/issues/37), and 0007 to [#32](https://github.com/guedesdiogo/zikaron/issues/32).

## Context

Zikaron serves one person. Cloudflare Access signs the clients in, and the vault, the GitHub App and the list of clients are variables of the deploy.

Diogo wants customers on it (2026-12-16). In his words: «não quero precisar que o meu cliente precise obrigatoriamente ter uma conta na cloudflare, precisamos deixar isso transparente» ("I don't want my customer to need a Cloudflare account; it has to be transparent"). He also asked for the GitHub repositories to be configured per tenant, and for the setup to be as simple as possible, at worst a script the customer's AI follows.

What stands in the way today:
- **Access is our own administration panel.** The customer would not need a Cloudflare account, but the operator would create each login and each service token by hand. The free plan stops at [50 users](https://www.cloudflare.com/plans/zero-trust-services/).
- **One vault per deploy.** A second vault means a second Worker, with its own App, key, webhook and secrets.
- **Setting up a vault takes about a dozen manual steps** ([production.md](../production.md)).

ADR-0001 rejected MCP's OAuth for two reasons. The clients supported it unevenly: today, [Claude Code](https://code.claude.com/docs/en/mcp) and [Claude's custom connectors](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp) sign in with it. And an agent has nobody to sign in for it: that still holds, and §2 answers it.

It also rejected a token per client, stored hashed, because a request without one would reach the Worker, and because Access gives rotation and expiry. §2 reverses that: without Access there is no edge layer to keep, and the Consequences say what it costs. The owner rotates a key by creating another and revoking the old one.

### Terms

- **Tenant:** one vault, with its owner, its agents and its settings.
- **Owner:** the person whose word the vault holds. Each tenant has exactly one, with one sign-in, and in this version each person has one tenant.
- **Agent:** what ADR-0001 calls a client in the configuration. The OAuth "client" is a different thing: the program that asks for access.
- **Operator:** who runs the server and invites people.
- **First tenant:** the vault served before the customers. Its owner is also the operator, and what is particular to it is configuration, not part of the product.

## Decision

### 1. Zikaron is its own authorization server

- The Worker signs people in with OAuth 2.1, through Cloudflare's [`workers-oauth-provider`](https://github.com/cloudflare/workers-oauth-provider).
- **People sign in with GitHub,** through the user authorization of Zikaron's GitHub App. The vault needs a GitHub account anyway. Zikaron keeps the numeric GitHub user id. GitHub's own token is used for the check at hand and discarded; a later check asks GitHub again.
- **Only invited people get in.** An invitation is stored by numeric user id, because a GitHub name can change hands.
- **Programs that sign in by themselves,** like claude.ai, come after the first customers (Story 3.8 of #42). Until then, agents use the keys of §2.
- **The program that asks for access is not trusted.** It registers through Client ID Metadata Documents, or through dynamic registration when it doesn't support them. Its name is shown as unverified, next to the address that will receive the access. Registrations are limited and expire, and the Worker only fetches metadata from public addresses.
- An access token lasts one hour. An authorization ends after 30 days without use.

### 2. An agent without a browser uses a key

- The owner creates the key in Zikaron's interface, for one agent. It is shown once, stored as a hash, and can be revoked.
- The key is issued by Zikaron for Zikaron alone, so it works on `/v1` and on `/mcp`. The [MCP specification](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization) asks for that: a server accepts only tokens meant for itself. No key or token from another service is accepted, and none that Zikaron receives is passed on.
- One agent can have several credentials, and revoking one leaves the others.

### 3. The tenant and the agent come from the credential

- **No field, header, path or query of a request picks the tenant or the agent.** This is ADR-0001's rule for the client, extended to the tenant. There is no default tenant. The two exceptions are the signed webhook, where the ids in the body pick the tenant (§5), and the `workers.dev` address, which only leads to the first one (§8).
- One function turns a credential into a tenant and an agent. It checks the agent in the directory (§4) on every request, so a revocation takes effect at once, even while the token store still has the token.
- **Who the person is comes from one function too.** Every screen of Zikaron's interface asks it. An agent's token or key never counts as the person, and neither does an Access service token.
- A missing, unknown or revoked credential gets the same 401. A good credential of a suspended tenant gets a 403 that says so, because its owner has to know.

### 4. One Worker, one Durable Object per tenant

| Where | What it holds |
|---|---|
| **The tenant's Durable Object** (SQLite) | the memory: files, queue, index, the record of what the server wrote, and the vault's settings |
| **The directory** (D1) | who may get in, and where: invitations, tenants (owner's id, installation id, repository id, Durable Object's name, state, whether models are allowed), agents (name, what each one is, state) and the hashes of their keys. No note, title or path |
| **The token store** (KV, kept by the library) | registered programs, authorizations and tokens, the secrets only as hashes |

- **No query on notes can reach another tenant,** because each tenant's notes are in another database. The directory is read in one module.
- **The vault asks that module too,** before any work it starts on its own, like the periodic sync, and gets only its own row. So a suspension or a distrusted agent holds there as well. If the directory doesn't answer, requests are refused and that work waits.
- A Durable Object's name is a random identifier. The exception is the first tenant, which keeps the name `vault`. That matters: the record of which files the server wrote exists only there, and without it an agent's text could pass as the owner's.
- A request never creates a Durable Object for a tenant the directory doesn't have.

### 5. One GitHub App, and proof of whose vault it is

- All tenants of an environment share one GitHub App, with *Contents: Read and write* and *Metadata: Read-only*. The customer installs it on the vault's repository only.
- **GitHub also lets a person install it on all their repositories.** Zikaron only asks for tokens of the vault's repository, but whoever had the App's key could ask for the others. The plan of Story 3.4 takes to Diogo whether such an installation is refused.
- **The App belongs to the operator's account and is public,** because GitHub [only lets the owner's account install a private one](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/making-a-github-app-public-or-private). Anyone can install it. Without an invitation and the checks below, that leads to no vault, and Zikaron reads nothing from the repository.
- **Being able to see an installation does not prove ownership.** [GitHub's list](https://docs.github.com/en/rest/apps/installations) includes the installations a mere collaborator can read, and the `installation_id` in the return address [can be forged](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/about-the-setup-url). A repository becomes a vault only when, asked with the person's own GitHub token:
  - it belongs to **the person's own account**, not to an organization;
  - the installation covers it;
  - it is private;
  - no other tenant uses it. Two would be two automatic writers, which ADR-0001 forbids;
  - it was never the vault of a deleted account. The record of §4 is gone with the account, so an agent's old text would pass as the owner's. For this check alone, the directory keeps the repository's id after a deletion.
- **The directory keeps numeric ids,** never the name: a freed name can be taken by a stranger. A renamed repository keeps working. Today the server asks GitHub by name, and Story 3.2 changes that.
- **GitHub confirms it again at every token.** An installation token lasts an hour, and is asked for one repository id. If the repository was transferred or the App removed, GitHub refuses the next one. So even with the webhook lost, the vault stops within the hour. For a transferred repository, this comes from how installations work and was not tested: Story 3.2 proves it before any customer, or adds the owner to the periodic check below.
- **A repository that became public is different:** GitHub goes on giving tokens. So the periodic sync, every 15 minutes, also asks whether it is still private, and suspends the tenant if not.
- **One webhook,** the App's, with one secret. After the signature, the ids in the body pick the tenant. It can only ask for a sync or suspend: nothing it says turns a tenant on.
- **Suspended** means that the credentials stop working and that the vault's own alarms neither read from GitHub nor write to it. It happens when the App is removed, when the repository is transferred or becomes public, or by the operator's hand. The owner comes back by repeating the checks above.

### 6. The App's key stays in the Worker while there are only invited people

The App's private key can write to every vault. Today it is a secret of the Worker, and it stays there for the first, invited customers. **Before sign-up opens to anyone,** it moves to a Worker of its own, with no public address, that only hands out tokens for one repository.

### 7. The owner says what each agent is

Creating an agent, by sign-in or by key, asks for a name and one question, with no answer selected:

| "What does this agent do?" | Sets |
|---|---|
| Acts for me: it has a terminal, or uses my accounts | `privileged` |
| Reads what other people write: email, messages, web pages | `exposed` |
| Neither | neither |

- **If it does both, the answer is the first,** and the screen says why: an agent that acts must not receive what came from outside without a "yes". This is how ADR-0001 §7 already treats Claude Code. The next item says where this falls short.
- **What that answer does not cover:** such an agent is not `exposed`, so what it concludes from an email is tainted only if it says that the source is external. The note still waits for the "yes", but the owner's other `privileged` agents receive it. The plan of Story 3.3 takes this to Diogo before any customer.
- **The agents the first tenant already has keep their settings** (ADR-0001 §7) and are not asked again. One of them is `exposed` although it has a terminal, and it stays so.
- `ownerClaims` starts off. The owner turns it on in the agent's screen, with the warning of ADR-0001.
- **Signing in again picks an agent that exists, or creates one.** A name is never reused for another agent, and `zikaron` is the server's.
- **Retiring an agent is not distrusting it.** A retired agent loses its credentials and its notes keep their trust. A distrusted one also has its notes tainted, which is what removing a client from the configuration does today.

### 8. Access and the new sign-in live at different addresses

- **At the new address,** only Zikaron's own credentials work, and an Access token is not read. `/health` and the signed webhook take neither.
- **At the `workers.dev` address,** Access stays in front, as today. Only an Access token works there, a key of Zikaron's is not read, and it only ever leads to the first tenant. `/health` and the signed webhook stay outside Access, as today, until they move to the new address.
- Nothing changes for the first tenant until it moves: its owner signs in to the interface through Access, and so do its agents, each with its token. Then the `workers.dev` address is turned off, and the Access code goes away.

## Consequences

- **The trust rules of ADR-0001 don't change.** The channels, the provenance, the taint and the fence work inside a tenant.
- **Zikaron answers for its own door.** Today, a request without a credential never reaches the Worker. At the new address it does, so the screens, the keys and the limits on attempts are ours to test.
- **One mistake reaches everyone:** a bad release, or a hole in the function of §3. D1 is also a single point of failure for signing in. Every route has a test with two tenants.
- **"A commit the server did not make is the owner's" still holds,** with one owner per tenant and a repository in their own account. A collaborator the owner adds to the repository speaks as the owner, and the guide says so.
- **Companies and teams wait.** A vault in an organization has many people who can push, each with their own voice. That is the multiplayer, with an ADR of its own and several sign-ins per tenant. Diogo decided to leave it for later (2026-12-16). Nothing here prevents it: the owner is a row of the directory, not part of the Durable Object's name or of a key. Nothing is built for it now.
- **The customer keeps the data.** The vault is a repository in their account. The server holds a working copy, the index, and the record of §4.
- **Zikaron becomes a processor of other people's personal data** under the LGPD (the Brazilian data protection law). Before the first invitation: terms and deletion.
- **Whoever has no GitHub account is left out** for now.

## Alternatives considered

- **Keep Access and add the customers to it.** No new door to build. Rejected: each customer depends on the operator's manual work, and the price grows per user.
- **Access as the OAuth server** ([Managed OAuth](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/managed-oauth/)). It solves the sign-in of MCP clients. Rejected: the customers would still be users of the operator's organization, and there would be nowhere to ask what each agent is.
- **One Worker per customer** in the operator's account ([Workers for Platforms](https://developers.cloudflare.com/cloudflare-for-platforms/workers-for-platforms/platform/pricing/), US$ 25 a month with 1,000 scripts). It also isolates the code. Rejected: every release and every secret is multiplied by the number of customers. It can come back for a customer who pays for a dedicated server.
- **One Worker in the customer's account.** Rejected: it requires the Cloudflare account Diogo wants to avoid.
- **One database for all notes, with a tenant column.** Rejected: one forgotten filter in one query leaks a vault.
- **The agents inside each Durable Object.** One more wall between tenants. Rejected: the credential has to be looked up before knowing which object to open, and deleting an account would have one more place to clean.
- **A GitHub App per customer.** It limits what one key reaches. Rejected: it brings the key, the ids and the webhook back to the customer's setup.
- **Any repository the person administers,** organizations included. Rejected for now: it needs to know who can push, and to notice when the person stops being an administrator.
- **A Worker for the App's key from the first customer.** Rejected for now: a compromised main Worker could still ask it for tokens, and with a few invited people the gain doesn't pay for a second deploy.
- **A screen for the operator.** Rejected for now: with a few invited people, a script on the operator's machine does the same, without a public page that can open everything.
- **Sign-in by email.** It serves people without GitHub. Rejected for now: the vault is on GitHub.

## References

- `workers-oauth-provider`: [v1](https://developers.cloudflare.com/changelog/post/2026-10-01-workers-oauth-provider-1x/), [storage and registration](https://github.com/cloudflare/workers-oauth-provider/blob/main/docs/authorization-server.md), [token lifetimes and external tokens](https://github.com/cloudflare/workers-oauth-provider/blob/main/docs/advanced-configuration.md).
- [Durable Objects limits](https://developers.cloudflare.com/durable-objects/platform/limits/): 10 GB per object on the paid plan.
