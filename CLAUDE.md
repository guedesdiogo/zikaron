# Zikaron: instructions for coding agents

Zikaron is Diogo's shared memory server: a Worker on Cloudflare, the single writer of a Markdown vault in a private GitHub repo, served over MCP and a small HTTP API to several clients (Hermes, Diogo's Mac, later Kelpie). Obsidian reaches it through git and the push webhook, with no API. The v1 plan is [Epic 1](https://github.com/guedesdiogo/zikaron/issues/1).

Project: `guedesdiogo/5`

- Profile: dev
- Autonomy: autônomo
  - ajuste `fila: nao` · 2026-12-16 · «podemos avançar»
- EGM artifact directory: .egm

## Language

Language: en (owner's decision of 2026-10-25: public repos under `guedesdiogo` are written in English unless Diogo asks otherwise).

- All prose in English: docs, ADRs, issues, PRs, commits and code comments. Identifiers in English.
- The prumo protocol markers stay as the tooling reads them: the «**Review**» comment with `Result:` and `Pending:`, «**Acceptance** ·», and the `run-name` «Produção vX.Y.Z» of `producao.yml`. The tooling also reads the Portuguese forms: «**Revisão**», `Resultado:`, `Pendentes:` and «**Aceite** ·».
- Test fixtures may hold Portuguese text: the search, merge and summary tests exercise it.

## Flow

The prumo standard applies, with these particulars:

- **Record:** the [Zikaron Project](https://github.com/users/guedesdiogo/projects/5). Titles `[Epic N]`, `[Story N.M]`, `[Task N.M.K]`, `[Follow-up N.M]`; labels `tipo:*`, `epic:N`, `seguranca`, `critico`, `merge:manual`.
- **Plan in the issue,** in the eight sections (Problem, Goals and non-goals, Proposed architecture, Alternatives considered, Risks and rollback, Acceptance criteria, Implementation plan, Expected verification).
- **PR:** one `Closes #N` line per issue and the «Verification» section (residuals first, what ran with numbers, what did not run and why, risk, how to undo). The same Verification is commented on the issue.
- **Commits** conventional, citing `issue #N` without a keyword.
- **Merge** squash, under the prumo conditions, after the review (`/prumo:review`) is approved on the issue. With the repo variable `PRUMO_AUTOMERGE` at `ligado`, the gate does this merge itself (prumo D59). A session merges by hand the PR that touches a protected path or has `merge:manual`.
- **Decisions** in `docs/adr/`. Changing an accepted decision takes a new ADR.

## Gates

They run in CI (`.github/workflows/ci.yml`, job `CI passed`) and locally:

```bash
bun install --frozen-lockfile
bun run lint
bun run typecheck
bun run test:coverage
npm ci --prefix .github/catraca --ignore-scripts  # once per checkout
node .github/scripts/catraca.mjs sessao
```

- Each workspace keeps at least 80% of statements, branches, functions and lines (the limit comes from Kelpie). The ratchet also holds each one at its floor, in `.prumo/qualidade/coverage-floor.json`, with 0.5 points of slack. A floor goes up in a normal PR; lowering one takes an ADR and Diogo's order. A new workspace brings its floor.
- The `Cobertura` job also refuses a new product file that the coverage report does not list, and takes no exception for it. That happens to a file outside `src/`, and to one with only types or re-exports, which has nothing to measure. Put the types next to the code that uses them.
- The ratchet refuses a new `any`, lint suppression, empty `catch`, skipped or removed test, and a looser config. A false alarm takes a line in `.prumo/qualidade/excecoes`, with the reason and an expiry of at most 90 days. CI accepts the line of the PR itself, so the Review checks the reason.
- The tests run in workerd (`@cloudflare/vitest-plugin`), so the index uses the real SQLite and FTS5.
- Every trust rule (identity, write, read, taint, fence) has a test.

## Limits

- **CI runs only on GitHub runners.** No self-hosted runner, no `pull_request_target`, minimal `permissions` and actions pinned by SHA: a PR's code never runs on a machine of ours or next to a secret. The one exception is the prumo gate, `.github/workflows/portao.yml` (prumo S2b): it runs on `pull_request_target`, on a Review comment and when CI ends, with the CI app key from the `prumo-ci` environment, which only `main` can use, and it runs the `main` version of the workflow without checking out or running the PR's code.
- **The `kelpie-vault` is touched only in Story 1.9,** after Diogo stops Kelpie's context-store. Until then, only the test vault.
- **Only synthetic data outside production:** tests, fixtures, the test vault, issues and PRs. No personal data in logs, issues, PRs or commits.
- **Logs carry only counts and codes,** never a note's text, title or path.
- **Secrets never go through the chat** or the agent's context. A machine-generated one goes through a pipeline (`openssl rand -base64 32 | wrangler secret put NAME`); a third-party one (the GitHub App key, the Cloudflare token) through `prumo-secrets`.
- **No infrastructure identifier in the repo:** IPs, instance ids, accounts, zones, bot handles.
- **Deploy only through CI.** The lab is published on every merge, and its resources take the prefix `lab-`; production's take none. Production only by release, on Diogo's order.
- **The server never force-pushes** and never rewrites the vault's history. Truly deleting is Diogo's job, by hand.

## Where things are

- `docs/adr/`: decisions. [ADR-0001](docs/adr/0001-identidade-e-confianca.md) is the trust model; [ADR-0002](docs/adr/0002-extracao-do-kelpie.md) says what came from Kelpie.
- `packages/memory`: format, index and search (from Kelpie).
- `packages/vault`: the GitHub backend (from Kelpie).
- `apps/server`: the Worker and the single-writer Durable Object.

## Reference projects

- [Kelpie](https://github.com/guedesdiogo/kelpie) at `f033cf3`: the origin of the code. Its `docs/memory-format.md` and ADRs 0005, 0016, 0020 and 0021 explain the design.
- [ai-memory](https://github.com/akitaonrails/ai-memory) (MIT): the model for the format and the search. Files translated from it carry the notice.
- [Hermes Agent](https://github.com/NousResearch/hermes-agent): the main client; the memory provider contract is in `website/docs/developer-guide/memory-provider-plugin.md`.
