# Production

The production `zikaron` writes to the real vault, `guedesdiogo/kelpie-vault`. It is published only by a GitHub release, on the order of the server's operator, whose account is in `PRUMO_DONOS` (`.github/workflows/producao.yml`, which calls the same `deploy.yml` as the lab). Nothing is published from a machine.

## First of all: a single writer

ADR-0001 allows one automatic writer per vault. Kelpie's context-store still writes to `kelpie-vault`, and its commits would count as the owner's. So, in this order:

1. The operator stops Kelpie's context-store, on Cloudflare.
2. The operator checks that no new commit from Kelpie's bot shows up in `kelpie-vault`.
3. Only then is the production GitHub App, `zikaron`, installed on `kelpie-vault`.

Without the installation, the production Worker can exist, but with the vault off.

## What has to exist

No value below goes into the repo or through a chat. The Actions log shows the variables unmasked to anyone who can read the repo. So everything that identifies the account, Access, the clients, the App or the Worker's address is a **secret** of the `prod` environment, as in the lab. Only the vault's name is a variable.

| Where | Name | What it is |
|---|---|---|
| Secret of the `prod` environment | `CLOUDFLARE_API_TOKEN` | A token of production's own, `zikaron-deploy`, with the same permissions as the lab's token ([lab.md](lab.md)) |
| Secret | `CLOUDFLARE_ACCOUNT_ID` | Zikaron's account |
| Secret | `ZIKARON_GITHUB_APP_ID`, `ZIKARON_GITHUB_INSTALLATION_ID` | The `zikaron` App and its installation on `kelpie-vault` |
| Secret | `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD` | The Access team and application of `zikaron` |
| Secret | `ACCESS_OPERATOR_AUD`, `ZIKARON_OPERATOR` | The AUD of the `zikaron-operator` application and the operator's login ([Taking the vault's database back](#taking-the-vaults-database-back)). Without them, `/operator/` answers 404 |
| Secret | `ZIKARON_CLIENTS` | The JSON of the real clients, with the flags of [ADR-0001](adr/0001-identidade-e-confianca.md) §7 ([api.md](api.md#the-deploy-configuration)). Before adding a client, check that its name is not on the vault's list of retired names ([clients.md](clients.md#a-clients-name-is-never-reused)). |
| Secret | `WORKER_URL` | `https://zikaron.<subdomain>.workers.dev`, exactly as wrangler prints it, with no trailing slash (details below) |
| Variable of the `prod` environment | `VAULT_REPOSITORY` | `guedesdiogo/kelpie-vault` |
| Repo variables | `PRUMO_DONOS`, `PRUMO_MENTOR` | Who requests production and who gives the «Aceite». Both already exist |
| Secret of the `zikaron` Worker | `GITHUB_APP_PRIVATE_KEY` | The key of the `zikaron` App, in PKCS#8 |
| Worker secret | `GITHUB_WEBHOOK_SECRET` | The secret of `kelpie-vault`'s push webhook |

**`WORKER_URL`** has to exist before the first release. Without it, the deploy fails before publishing, so the address does not go out unmasked in the log.

**The CI token** is valid for the whole account. The lab's token, in the same account, also reaches this Worker: it is the accepted risk in [lab.md](lab.md).

**The `prod` environment** accepts deploys only from `main` and the `v*` tags.

**The environment secrets** go in through `prumo-secrets aplicar`. It reads the names from `segredos.json`, with each one's `ambiente`, and asks for each value in a hidden prompt. An empty Enter skips a name.

## Step by step

1. **A single writer.** The operator stops Kelpie's context-store and checks `kelpie-vault`, as in the section above.
2. **Token, account and address.** `prumo-secrets aplicar` writes `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` and `WORKER_URL` of the `prod` environment.
   - The account's `workers.dev` subdomain shows up under *Workers & Pages*, in the dashboard.
   - The vault variable: `gh variable set VAULT_REPOSITORY --env prod --body guedesdiogo/kelpie-vault`.
3. **Production GitHub App.** Create a **separate** App, `zikaron`, with the same permissions as the lab's (no webhook, *Contents: Read and write*, *Metadata: Read-only*), and install it **only** on `kelpie-vault`, only after step 1. Write the App ID and the installation ID as secrets (`prumo-secrets aplicar`).
   - **Never install `lab-zikaron`, the lab's App, on `kelpie-vault`.** The lab publishes on every merge, with no `critico` warning and no «Aceite», and holds that App's key: with it installed on the real vault, the lab would become a second writer to it, which ADR-0001 forbids.
4. **First release:** `v0.1.0`, on the operator's order (below).
   - It publishes the Worker and checks `/health`.
   - Without the App's key, the vault stays off.
   - The vault's place is chosen on the first call that reaches it, with South America as the hint (`apps/server/src/index.ts`), and does not change later. `/health` does not reach the vault.
   - Without Access and the clients, every route besides `/health` and the webhook is refused: 401, or 500 without the clients' configuration.
5. **The App's key in the Worker.** In a terminal, in the repo's directory:

   ```bash
   openssl pkcs8 -topk8 -nocrypt -in <.pem file> | (cd apps/server && npx wrangler secret put GITHUB_APP_PRIVATE_KEY --env prod)
   ```

   Then delete the `.pem`. From here on the vault is on, and the first sync indexes `kelpie-vault`.
6. **Access:**
   - create one service token per real client, with the client's name;
   - create the application `zikaron`, for the Worker's `workers.dev` address, with a *Service Auth* policy that includes those tokens;
   - create the application `zikaron-open`, with a *bypass* for the paths `/health` and `/webhooks/github`. Without the one for `/health`, the deploy publishes, but its check fails and the run goes red;
   - write `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD` and `ZIKARON_CLIENTS` as secrets (`prumo-secrets aplicar`);
     - Before adding a client, check that its name is not on the vault's list of retired names ([clients.md](clients.md#a-clients-name-is-never-reused)).
   - hand each token's Client ID and Client Secret to its client, outside the repo and the chat.
7. **Publish the same tag again.** The vars only go in with a deploy. So, on the operator's order: `gh workflow run producao.yml --ref main -f tag=v0.1.0`. The `critico` warning's range comes out empty, and nothing is warned.
8. **Push webhook from `kelpie-vault` to `zikaron`.** The design is that of `scripts/webhook-lab.sh`: the secret is generated and written on both sides, without printing it. Today's script writes only to `lab-zikaron`; the production version is step 4 of Story 1.9 (#21).

## The first sync

The first call that reaches a vault that never synced reads the whole vault from GitHub, in that same call (`#ready()` in `apps/server/src/vault.ts`). One REST call lists the tree, then GraphQL reads the files in batches of 50, one batch after another. A failure anywhere starts it over on the next call, and every other call waits behind it (#169).

**The measure.** `bun run --filter @zikaron/server measure` runs `apps/server/test/measure/first-sync.measure.ts`. It syncs synthetic vaults through the real GitHub backend, over a fake GitHub that answers at once. These numbers are wall time in workerd, on the dev machine, on 17/12/2026:

| Notes | The first call (`W0`) | Calls | Snapshot |
|---|---|---|---|
| 1,000 | 1,071 ms | 25: token 1, repository 1, ref 1, tree 1, GraphQL 21 | 2.3 MB |
| 10,000 | 7,697 ms | 205: token 1, repository 1, ref 1, tree 1, GraphQL 201 | 23.2 MB |

**GitHub's latency** for one GraphQL batch of 50 files, from the dev machine on 17/12/2026, over 21 calls that read this repository's own files: a median of 1,659 ms, and 2,598 ms for the slowest. The command needs bash 4 or later, GNU `date`, `gh` and `jq`. Save it as a file and run it with `bash <file>` from the repository's root: pasted into a terminal, its `set -e` would close the terminal on a failed call.

```bash
set -euo pipefail
git fetch origin
sha=$(git rev-parse origin/main)
mapfile -t files < <(git ls-tree -r --name-only "$sha" | grep -E '\.(md|ts|mjs|json|jsonc|yml)$' \
  | grep -v -E '(^|/)\.' | grep -v -E '["\\]' | head -150)
[ "${#files[@]}" -eq 150 ]
samples=$(mktemp)
trap 'rm -f "$samples"' EXIT
for round in 1 2 3 4 5 6 7; do
  for start in 0 50 100; do
    q='query { repository(owner: "guedesdiogo", name: "zikaron") {'
    for i in $(seq 0 49); do
      q+=" f$i: object(expression: \"$sha:${files[$((start + i))]}\") { ... on Blob { text isTruncated byteSize } }"
    done
    q+=' } }'
    t0=$(date +%s%N)
    out=$(gh api graphql -f query="$q")
    t1=$(date +%s%N)
    [ "$(printf '%s' "$out" | jq '[.data.repository[] | select(. != null)] | length')" -eq 50 ]
    echo $(( (t1 - t0) / 1000000 )) >> "$samples"
  done
done
sort -n "$samples" | awk '{ a[NR] = $1 } END { print "calls", NR, "median", a[int(NR / 2) + 1], "slowest", a[NR] }'
```

After #54 moves the repository to the organization, the query's `owner` is the organization's name.

**The estimate.** For 10,000 notes, `W = W0 + G × L + 4 × 3,000 ms`, where:
- `G` is the GraphQL calls;
- `L` is the slowest call;
- the four REST calls take an assumed 3 seconds each.

So `W` = 7,697 + 201 × 2,598 + 12,000 ≈ 541,900 ms, about 9 minutes. With the median in place of the slowest call, it is still about 5.9 minutes.

**The verdict: it doesn't fit.** `W0` (7.7 s, under 15 s) and the calls (205, under 1,000) pass, but `W` is past Epic 2's 5-minute bound. #173 makes the first sync resume where it stopped, and it comes before the cutover (#21).

The Worker's memory wasn't measured. A Worker has 128 MB, and a 10,000-note snapshot holds all its text at once: 23 MB in UTF-8, which JavaScript keeps as UTF-16, so roughly twice that, besides GraphQL's answers. The snapshot's UTF-8 size is the only figure measured here.

## How a release goes out

Only on the operator's order. The agent, with that order in the turn:

```bash
.github/scripts/producao.sh release v0.1.0              # preview: the tag and the notes, nothing is created
.github/scripts/producao.sh release v0.1.0 --publicar   # creates the published release, which triggers production
```

- **After the first one:** `patch`, `minor` or `major` instead of the version.
- **The default target** is the last `main` commit with green CI on a push.
- **`--rascunho`** creates the release as a draft, which publishes nothing until the operator publishes it.
- **A pre-release** never publishes.
- **The operator** can also publish the release directly on GitHub.

`producao.yml` checks everything before publishing, and fails instead of skipping, so a refused request never looks like a deploy:

1. **The requester is an owner:** whoever published the release or clicked *Run workflow* is in `PRUMO_DONOS`. A *Run workflow* only counts from `main`.
2. **The release:**
   - the tag is `vX.Y.Z` of a published release, neither a draft nor a pre-release;
   - its commit is on `main`;
   - that commit's CI passed on a push to `main`.
3. **The `critico` warning** (below), which does not stop the deploy (prumo D56).
4. **The deploy** (`deploy.yml`, environment `prod`):
   - checks the owner and the tag's commit again, because a *Re-run failed jobs* runs the deploy without the gate;
   - publishes with `wrangler deploy --env prod`, with the environment secrets as `--var` and `WORKER_URL` masked;
   - waits for `/health` to answer `{"status":"ok","environment":"prod","commit":"<tag sha>"}`.

One production run goes out at a time, and the one running always finishes.

**Without the token and the account in the environment,** the run ends green with a warning and publishes nothing. Even so, it counts as «Produção vX.Y.Z» for the next `critico` warning.

**The check is CI's only.** Here the lab is another workflow (`lab.yml`), which publishes after each green CI on `main`. `producao.yml` checks that the commit's CI passed, not that the lab received it.

## The «Aceite» warning

An issue with the `critico` label asks for the mentor's «Aceite» (`PRUMO_MENTOR`, default `guedesdiogo`). Since prumo D56 the «Aceite» is optional: the release and the deploy do not wait for it. The «Aceite» is a comment of the mentor's on the issue that starts with `**Aceite** ·` or `**Acceptance** ·`, for example `**Aceite** · produção · <link>`.

**Difference from the prumo example:** there, an issue closed by a PR the mentor opened counts as accepted. Here every PR comes from the mentor's account, including the ones an agent opens, so that exception was removed: only the comment counts. For the same reason, an agent never writes the «Aceite», even with access to the account: it is the mentor's own act, after checking on the lab.

**Recommended:** a *required reviewer* (the operator) on the `prod` environment, under Settings › Environments. It puts a human click before every production deploy, and also stops a `v*` tag created on a commit that did not go through review: on a release, the workflow runs the files of the tag's own commit.

- **The range** goes from the tag that is in production (the name of the last green run, «Produção vX.Y.Z») to the new tag's commit. A run whose deploy did not turn green does not count as production: its issues are warned again with the following releases.
- **The issues that count** are the ones the PRs in the range close. Only the mentor's comment counts, as above.
- **Without the «Aceite»,** the "Critico warning" job prints a `::warning::`, the run summary lists the issues, and the deploy goes on. `release --publicar` warns the same on stderr and creates the release. A failed GitHub read still fails the job.
- **Forcing** is no longer needed to publish. It publishes the tag like any other run, so it is a production deploy, and it also records that the release went without the «Aceite». It is an owner's call, with the reason:

  ```bash
  gh workflow run producao.yml --ref main -f tag=vX.Y.Z -f forcar=true -f motivo="<why>"
  ```

  Each issue gets the «Aceite forçado» comment. The mentor gets the issue «Revisão retroativa · vX.Y.Z · aceite forçado».

## Rolling back

On the operator's order, the same workflow with an older tag:

```bash
gh workflow run producao.yml --ref main -f tag=<older tag>
```

- **The gate is the same:** the published release, on `main`, with green CI.
- **No `critico` warning:** the range of a tag older than production's comes out empty.
- **The result:** the deploy publishes the old tag's commit, and `/health` shows the commit.
- **The vault does not change:** it is the truth, and rolling the code back undoes no commit in it.
- **The migrations:** today the Durable Object has only `v1`. A release that brings another one has to say how to roll it back.

To take Zikaron off `kelpie-vault` for good:
- uninstall the App from `kelpie-vault`;
- delete the webhook.

Nothing of Zikaron stays in the vault besides the commits it made and the report.

## Taking the vault's database back

Cloudflare can take the vault's database back to any moment of the last 30 days. The operator does it, never an agent, when a client's writes damaged the memory: [ADR-0011](adr/0011-taking-the-database-back.md) has the decision, and the lab rehearses these steps ([lab.md](lab.md#rehearsing-a-recovery)). The vault itself does not go back: it gets one commit, to `.zikaron/recovery`, which changes no note.

`<address>` is the environment's Worker address, which its `WORKER_URL` secret holds. The operator keeps it in their own notes.

Once per environment:
1. **The application.** In Access, create `zikaron-operator` as a self-hosted application, on the Worker's address, with the path `operator`. Give it:
   - one Allow policy that includes only the operator's login;
   - Access's second factor at the application, with a security key or biometrics only;
   - a 15-minute session.
2. **The two values.** Store the application's AUD as `ACCESS_OPERATOR_AUD` and the operator's login as `ZIKARON_OPERATOR`, as secrets of the environment (`prumo-secrets aplicar`). Deploy again, because the values reach the Worker only with a deploy:
   - in the lab, re-run the last `lab.yml` run;
   - in production, run `gh workflow run producao.yml --ref main -f tag=<the tag in production>`.
3. **The tool.** Install `cloudflared` on the operator's device.

Each time:
4. **Pick the moment:** a few minutes before the damage, in UTC (`YYYY-MM-DDTHH:MM:SSZ`), within 30 days. The later the moment, the fewer notes lose the owner's trust.
5. **Sign in:** `cloudflared access login https://<address>/operator/recovery`. If Access did not ask for the security key or the biometrics, stop and fix the policy first.
6. **Go back:**

   ```bash
   cloudflared access curl https://<address>/operator/recovery -X POST -H 'content-type: application/json' --data '{"to":"<moment>"}'
   ```

   From here until the sync of step 9, clients' writes are refused or set aside.
7. **Save `undo` and `recovery` at once.** `undo` goes in 1Password, in your own vault, as `zikaron <environment> recovery <date>`. Never paste it anywhere else.
8. **Read the answer:**
   - a 200 means the restore is armed and the object restarted;
   - `409 erased_after` means the moment is at or before the floor, at `after`, for the reason in `cause`: pick a later moment;
   - `503 unavailable` means GitHub failed and nothing changed: try again after 5 minutes, at most three times, then stop;
   - `409 recovery_armed` means an earlier call's answer was lost and its restore is armed: go on to step 9, which restarts the object.
9. **Sync:** the same call with `--data '{"sync":true}'`. The answer's `recovery` must equal step 7's. If it does not, or the answer is a 503, send it again after a minute, at most five times, then stop. If step 7's answer was lost, a `recovery` different from the one before step 6 is the new one.
10. **Undo, if needed:** step 6 with `{"bookmark":"<undo>"}`, then steps 7 to 9. Undo before any erasure: after one, the undo is refused. The writes waiting at step 6 come back set aside.
11. **Read the vault's git log for the window.** The daily report does not list the window's changes, because the records it reads went back with the database. Do not edit the folder `.zikaron/`.

The other answers: `400 invalid_input` for a body other than one of the three above, or one sent without `content-type: application/json`, `400 invalid_moment` for a moment in the future, older than 30 days or that Cloudflare refuses, `409 recovery_armed` when a recovery is already armed, and `422 restore_refused` when Cloudflare refuses the restore (the marker commit stays and changes nothing).
