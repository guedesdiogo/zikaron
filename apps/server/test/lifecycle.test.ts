// The vault's daily routine (#17): archiving closed tasks and the memory report, with synthetic
// data. Each test runs the alarms by hand; "a day later" means zeroing `lifecycle_after`.
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { LIFECYCLE_REPORT_PATH } from "@zikaron/memory";
import { FakeVaultBackend } from "@zikaron/vault/fake";
import { describe, expect, it, vi } from "vitest";
import { replaceBackendForTesting } from "../src/index.ts";
import type { MemoryWriteInput, NoteClaim } from "../src/notes.ts";
import { recoveryTables, TABLE_KINDS } from "../src/recovery.ts";

const DAY = 86_400_000;
const vault = (name: string) => env.VAULT.getByName(name);
type Stub = ReturnType<typeof vault>;

function vaultWith(files: Record<string, string> = {}): FakeVaultBackend {
  const backend = new FakeVaultBackend({ "README.md": "# Vault", ...files });
  replaceBackendForTesting(backend);
  return backend;
}

async function rows(stub: Stub, sql: string, ...bindings: unknown[]) {
  return runInDurableObject(stub, (_instance, state) =>
    state.storage.sql.exec(sql, ...bindings).toArray(),
  );
}

/** The next routine is put off (`later`) or is due now, as a day later. */
async function dueIn(stub: Stub, later: boolean) {
  await runInDurableObject(stub, (_instance, state) => {
    state.storage.sql.exec(
      "INSERT OR REPLACE INTO state (key, value) VALUES ('lifecycle_after', ?)",
      later ? `${Date.now() + 10 * DAY}` : "0",
    );
  });
}

/** Two alarms: the one that runs the routine and queues, and the one that commits. */
async function twice(stub: Stub) {
  await runDurableObjectAlarm(stub);
  await runDurableObjectAlarm(stub);
}

const report = (backend: FakeVaultBackend) => backend.files()[LIFECYCLE_REPORT_PATH] ?? "";
const daysAgo = (days: number) => new Date(Date.now() - days * DAY).toISOString().slice(0, 10);

const TOOL_EXTERNAL: NoteClaim = { channel: "tool", source: "external", evidence: "gmail:msg/1" };
const TOOL_AGENT: NoteClaim = { channel: "tool", source: "agent" };
const PROVIDER_OWNER: NoteClaim = {
  channel: "provider",
  source: "owner",
  evidence: "telegram:msg/7",
};

async function written(
  stub: Stub,
  client: string,
  claim: NoteClaim,
  input: MemoryWriteInput,
): Promise<string> {
  const result = await stub.writeNote(client, claim, input);
  if (!result.ok) throw new Error(`not written: ${result.reason}`);
  return result.path;
}

/** The file without `updated` or `archived`: what archiving must carry over. */
const carried = (text: string) =>
  text.replace(/^updated: .*\n/m, "").replace(/^archived: true\n/m, "");

describe("the task archive", () => {
  it("archives the done task and the one past 90 days, with everything else and the origin as it was", async () => {
    const backend = vaultWith();
    const stub = vault("ciclo-arquiva");
    await dueIn(stub, true);
    const done = await written(stub, "reader", TOOL_EXTERNAL, {
      title: "Pagar a conta de luz",
      body: "Pagar a conta de luz pelo app do banco.",
      kind: "task",
      status: "done",
      entities: ["Conta de luz"],
      abstract: "A conta de luz de outubro.",
    });
    const old = await written(stub, "other", TOOL_AGENT, {
      title: "Trocar o filtro da água",
      body: "Pedir ao zelador que troque o filtro.",
      kind: "delegation",
      status: "open",
      validFrom: daysAgo(120),
    });
    const fresh = await written(stub, "other", TOOL_AGENT, {
      title: "Comprar pilhas",
      body: "Pilhas para o controle remoto.",
      kind: "task",
      status: "open",
      validFrom: daysAgo(10),
    });
    const undated = await written(stub, "other", TOOL_AGENT, {
      title: "Ligar para o seguro",
      body: "Perguntar sobre a renovação.",
      kind: "task",
      status: "open",
    });
    await runDurableObjectAlarm(stub);
    const before = backend.files();
    // Without a date, the task counts from the day it was written, never after the commit.
    await rows(
      stub,
      "UPDATE versions SET recorded_at = ? WHERE path = ? AND is_current = 1",
      Date.now() - 100 * DAY,
      undated,
    );

    await dueIn(stub, false);
    await twice(stub);
    const after = backend.files();
    for (const path of [done, old, undated]) {
      expect(after[path], path).toContain("archived: true");
      expect(carried(after[path] ?? ""), path).toBe(carried(before[path] ?? ""));
    }
    expect(after[fresh]).toBe(before[fresh]);
    // The origin is the note's: `reader`'s, from outside, pending; nothing was deleted.
    expect(after[done]).toContain(
      "origin:\n  client: reader\n  channel: tool\n  source: external\n  evidence: gmail:msg/1\n  review: pending\n",
    );
    expect(Object.keys(after).sort()).toEqual(
      [...Object.keys(before), LIFECYCLE_REPORT_PATH].sort(),
    );
    expect(backend.commitRequests.flatMap((request) => request.deletions)).toEqual([]);
    const archive = backend.commitRequests.at(-1);
    expect(archive?.headline).toBe("Archive closed tasks");
    expect(archive?.body).toBe("Zikaron-Client: zikaron");
    expect(archive?.writes.map((write) => write.path).sort()).toEqual(
      [done, old, undated, LIFECYCLE_REPORT_PATH].sort(),
    );

    // Trust doesn't change: `builder` still can't see the outside note; `reader` sees it as it was.
    expect(await stub.readNote("builder", done)).toEqual({ ok: false, reason: "not_found" });
    const page = await stub.readNote("reader", done);
    expect(page.ok && page.text).toContain("origin: reader, from outside, pending");
    expect(page.ok && page.text).toContain(" · archived · ");
    // Out of search, readable by path.
    const found = await stub.search("reader", "conta de luz", { k: 10 });
    expect(found.ok && found.notes.map((note) => note.path)).not.toContain(done);

    const page2 = report(backend);
    expect(page2).toContain("## Archived tasks");
    for (const path of [done, old, undated]) {
      expect(page2).toContain(`[[${path.slice(0, -3)}|`);
    }
    // Once archived, they no longer wait for the "yes" in the report; the one left still does.
    const waiting = page2.slice(
      page2.indexOf('## Waiting for the "yes"'),
      page2.indexOf("## Archived tasks"),
    );
    expect(waiting).toContain(fresh.slice(0, -3));
    for (const path of [done, old, undated]) expect(waiting).not.toContain(path.slice(0, -3));

    // The next day, with the archive committed, the same findings: no commit.
    const commits = backend.commitRequests.length;
    await dueIn(stub, false);
    await twice(stub);
    expect(backend.commitRequests).toHaveLength(commits);
  });

  it("doesn't change the owner's task, nor one said by the owner, nor one the core carries", async () => {
    const owners = "memory/tasks/renovar-o-passaporte.md";
    const edited = "memory/tasks/consertar-a-pia.md";
    const backend = vaultWith({
      [owners]: "---\nstatus: done\n---\n\n# Renovar o passaporte\n\nFeito em outubro.\n",
      // The owner edited a pending task and didn't remove the `review`: it's still the owner's.
      [edited]:
        "---\nstatus: done\norigin:\n  client: reader\n  channel: tool\n  source: agent\n  review: pending\n---\n\n# Consertar a pia\n\nO encanador veio.\n",
    });
    const stub = vault("ciclo-nao-arquiva");
    await dueIn(stub, true);
    const claimed = await written(stub, "reader", PROVIDER_OWNER, {
      title: "Marcar o dentista",
      body: "O Tiago marcou o dentista para terça.",
      kind: "task",
      status: "done",
    });
    const pending =
      "origin:\n  client: reader\n  channel: tool\n  source: agent\n  review: pending\n";
    const pinned = "agents/reader/memory/tasks/lembrete-fixo.md";
    const profile = "memory/profile/agenda-da-semana.md";
    await stub.write(
      "reader",
      [
        {
          path: pinned,
          content: `---\nkind: task\nstatus: done\npinned: true\n${pending}---\n\n# Lembrete fixo\n\nSempre à vista.\n`,
        },
        {
          path: profile,
          content: `---\nkind: task\nstatus: done\n${pending}---\n\n# Agenda da semana\n\nDo perfil.\n`,
        },
      ],
      "x",
    );
    await runDurableObjectAlarm(stub);
    const before = backend.files();
    const commits = backend.commitRequests.length;

    await dueIn(stub, false);
    await twice(stub);
    const after = backend.files();
    for (const path of [owners, edited, claimed, pinned, profile]) {
      expect(after[path], path).toBe(before[path]);
    }
    // Only the report was written, with its summary.
    expect(backend.commitRequests.slice(commits).map((request) => request.headline)).toEqual([
      "Update the memory report",
    ]);
    const page = report(backend);
    expect(page).toContain("## The owner's tasks to archive");
    const listed = page
      .slice(page.indexOf("## The owner's tasks to archive"))
      .split("\n\n")[2]
      ?.trim();
    expect(listed).toBe(
      [
        `- [[${edited.slice(0, -3)}|Consertar a pia]]`,
        `- [[${claimed.slice(0, -3)}|Marcar o dentista]]`,
        `- [[${owners.slice(0, -3)}|Renovar o passaporte]]`,
      ].join("\n"),
    );
    expect(page).not.toContain("## Archived tasks");
  });

  it('archiving a task "said by the owner" doesn\'t count as a new write by the client', async () => {
    const backend = vaultWith();
    const stub = vault("ciclo-arquivo-nao-e-claim");
    await dueIn(stub, true);
    // `builder` has no `ownerClaims`: the task isn't owner-grade, and the routine archives it.
    const done = await written(stub, "builder", PROVIDER_OWNER, {
      title: "Enviar o relatório do condomínio",
      body: "Enviar até sexta.",
      kind: "task",
      status: "done",
    });
    await runDurableObjectAlarm(stub);
    // `builder`'s write is from more than a week ago.
    await rows(
      stub,
      "UPDATE versions SET recorded_at = ? WHERE path = ? AND is_current = 1",
      Date.now() - 10 * DAY,
      done,
    );
    await dueIn(stub, false);
    await twice(stub);
    expect(backend.files()[done]).toContain("archived: true");
    expect(backend.files()[done]).toContain(
      "origin:\n  client: builder\n  channel: provider\n  source: owner\n",
    );
    // And the next day, with the archive already in the index, the report stays the same.
    const page = report(backend);
    await dueIn(stub, false);
    await twice(stub);
    expect(report(backend)).toBe(page);
    expect(page).toContain("## Archived tasks");
    expect(page).not.toContain("## Said by the owner, through the provider");
  });

  it("a note that can't be rewritten stays as it is, and the others go on", async () => {
    const backend = vaultWith();
    const stub = vault("ciclo-falha-nota");
    await dueIn(stub, true);
    const empty = "memory/tasks/vazia.md";
    await stub.write(
      "other",
      [
        {
          path: empty,
          content:
            "---\nkind: task\nstatus: done\norigin:\n  client: other\n  channel: tool\n  source: agent\n  review: pending\n---\n\n# Vazia\n",
        },
      ],
      "x",
    );
    const done = await written(stub, "other", TOOL_AGENT, {
      title: "Devolver o livro",
      body: "Devolver o livro à biblioteca.",
      kind: "task",
      status: "done",
    });
    await runDurableObjectAlarm(stub);
    const logged = vi.spyOn(console, "log");
    await dueIn(stub, false);
    await twice(stub);
    expect(backend.files()[empty]).not.toContain("archived");
    expect(backend.files()[done]).toContain("archived: true");
    expect(logged).toHaveBeenCalledWith("Vault: the daily routine looked at the tasks", {
      archived: 1,
      owners: 0,
      failed: 1,
    });
    logged.mockRestore();
  });

  it("the owner's edit while the archive waits in the queue wins whole, with no conflict", async () => {
    const backend = vaultWith();
    const stub = vault("ciclo-corrida");
    await dueIn(stub, true);
    const done = await written(stub, "other", TOOL_AGENT, {
      title: "Lavar o carro",
      body: "Lavar o carro no sábado.",
      kind: "task",
      status: "done",
    });
    await runDurableObjectAlarm(stub);
    await dueIn(stub, false);
    await runDurableObjectAlarm(stub);
    expect(await rows(stub, "SELECT path FROM archived_tasks")).toEqual([{ path: done }]);
    const edit = (backend.files()[done] ?? "").replace("no sábado", "no domingo");
    backend.push({ [done]: edit });
    await runDurableObjectAlarm(stub);
    expect(backend.files()[done]).toBe(edit);
    expect(await rows(stub, "SELECT count(*) AS n FROM conflicts")).toEqual([{ n: 0 }]);
    // The archive's row stays, so the report doesn't list it as a new owner's word (#84).
    expect(await rows(stub, "SELECT count(*) AS n FROM archived_tasks")).toEqual([{ n: 1 }]);
    expect(await rows(stub, "SELECT count(*) AS n FROM queue")).toEqual([{ n: 0 }]);
  });
});

describe("the task archive: what the PR #18 review asked for", () => {
  it("a task whose version is a merge with the owner's edit isn't archived", async () => {
    const backend = vaultWith();
    const stub = vault("ciclo-merge-dono");
    await dueIn(stub, true);
    const path = await written(stub, "other", TOOL_AGENT, {
      title: "Trocar o filtro",
      body: "Trocar o filtro da água.\n\nComprar o filtro novo.",
      kind: "task",
      status: "open",
    });
    await runDurableObjectAlarm(stub);
    const version = ((await stub.readNote("other", path, {})) as { version: string }).version;
    // `other` closes the task while the owner, in Obsidian, adds a line at the end.
    const closed = await stub.writeNote("other", TOOL_AGENT, {
      title: "Trocar o filtro",
      body: "Trocar o filtro da água.\n\nComprar o filtro novo.",
      kind: "task",
      status: "done",
      path,
      version,
    });
    expect(closed).toMatchObject({ ok: true });
    backend.push({ [path]: `${backend.files()[path] ?? ""}\nO filtro é o de 10 polegadas.\n` });
    await runDurableObjectAlarm(stub);
    await runDurableObjectAlarm(stub);
    expect(await rows(stub, "SELECT count(*) AS n FROM owner_merges")).toEqual([{ n: 1 }]);
    const merged = backend.files()[path] ?? "";
    expect(merged).toContain("status: done");
    expect(merged).toContain("10 polegadas");
    await dueIn(stub, false);
    await twice(stub);
    expect(backend.files()[path]).toBe(merged);
    expect(await rows(stub, "SELECT count(*) AS n FROM archived_tasks")).toEqual([{ n: 0 }]);
    expect(report(backend)).toContain("The owner's tasks to archive");
  });

  it("archiving carries the level over, also the explicit one of a client that lost ownerClaims", async () => {
    const backend = vaultWith();
    const stub = vault("ciclo-level");
    await dueIn(stub, true);
    const path = await written(stub, "reader", PROVIDER_OWNER, {
      title: "Pagar a conta de luz",
      body: "Pagar a conta de luz.",
      kind: "task",
      status: "done",
    });
    await runDurableObjectAlarm(stub);
    expect(backend.files()[path]).toContain("level: explicit");
    const original = env.ZIKARON_CLIENTS;
    const revoked = JSON.stringify(
      Object.fromEntries(
        Object.entries(JSON.parse(original) as Record<string, Record<string, unknown>>).map(
          ([id, client]) => [
            id,
            client.name === "reader" ? { ...client, ownerClaims: false } : client,
          ],
        ),
      ),
    );
    try {
      await runInDurableObject(stub, (instance) => {
        (instance as unknown as { env: { ZIKARON_CLIENTS: string } }).env.ZIKARON_CLIENTS = revoked;
      });
      await dueIn(stub, false);
      await twice(stub);
      const archived = backend.files()[path] ?? "";
      expect(archived).toContain("archived: true");
      expect(archived).toContain("level: explicit");
      expect(archived).toContain("source: owner");
    } finally {
      await runInDurableObject(stub, (instance) => {
        (instance as unknown as { env: { ZIKARON_CLIENTS: string } }).env.ZIKARON_CLIENTS =
          original;
      });
    }
  });
});

describe("the report", () => {
  it("lists what the plan says, only with links, and nothing from a note in the logs", async () => {
    const ana = "memory/people/ana.md";
    const velho = "memory/notes/velho.md";
    const proprio = "memory/notes/proprio.md";
    const backend = vaultWith({
      [ana]: "# Ana\n\nMora em Lisboa.\n",
      [velho]: "# Velho\n\nApagar.\n",
      "memory/notes/receita.md": "# Receita de bolo\n\nTrês ovos.\n",
      "knowledge/cozinha/receita.md": "# Receita de bolo\n\nTrês ovos.\n",
      "memory/sessions/2020/2020-01-05-conversa.md": "# Conversa antiga\n\nSobre o bolo.\n",
      // The owner's edit to the report itself isn't a changed owner's note.
      [LIFECYCLE_REPORT_PATH]: "# Relatório\n\nEditado à mão.\n",
    });
    const stub = vault("ciclo-relatorio");
    await dueIn(stub, true);
    const logs = (["log", "warn", "error"] as const).map((level) => vi.spyOn(console, level));
    await stub.write("other", [{ path: proprio, content: "# Próprio\n\nUm. Ver [[ana]].\n" }], "x");
    await runDurableObjectAlarm(stub);
    // The "fix it" through the conversation (ADR-0003): `reader` replaces the owner's note.
    const version = (await stub.readNote("reader", ana)) as { version: string };
    await written(stub, "reader", PROVIDER_OWNER, {
      path: ana,
      version: version.version,
      title: "Ana",
      body: "Mora no Porto.",
      kind: "person",
    });
    const cafe = await written(stub, "reader", PROVIDER_OWNER, {
      title: "Café sem açúcar",
      body: "O Tiago toma café sem açúcar.",
      kind: "preference",
    });
    const recado = await written(stub, "reader", TOOL_EXTERNAL, {
      title: "Recado [[da]] | Ana",
      body: "Um recado lido num e-mail.",
      kind: "note",
    });
    const conclusao = await written(stub, "builder", TOOL_AGENT, {
      title: "A Ana prefere chá",
      body: "Ela pediu chá duas vezes.",
      kind: "preference",
    });
    // A removal of an owner's note, and a new version of a note by the server itself.
    await stub.write("other", [{ path: velho, content: null }], "x");
    await stub.write(
      "other",
      [{ path: proprio, content: "# Próprio\n\nDois. Ver [[ana]].\n" }],
      "x",
    );
    // A change from more than a week ago leaves the report and the table.
    await rows(
      stub,
      "INSERT INTO owner_changes (path, at, removed, client) VALUES ('memory/notes/antiga.md', 1, 0, 'reader')",
    );
    await dueIn(stub, false);
    await twice(stub);

    const page = report(backend);
    const today = new Date().toISOString().slice(0, 10);
    expect(page).toContain("# Memory report");
    expect(page).toContain(
      `## The owner's notes a client changed\n\nNotes that counted as the owner's and that a client's write replaced or removed in the last week. Newest first, with the last day and who changed them. Git keeps every previous version.\n\n`,
    );
    expect(page).toContain(`- [[memory/people/ana|Ana]]: changed by reader on ${today}`);
    expect(page).toContain(`- \`${velho}\`: removed by other on ${today}`);
    expect(page).not.toContain("notes/antiga");
    expect(page).not.toContain(proprio.slice(0, -3));
    expect(page).toContain(
      `## Said by the owner, through the provider\n\nWhat each client wrote in the last week as said by the owner, through the provider, with the day. The evidence stays in the note. Turning off a client's \`ownerClaims\` takes effect at once.\n\n### reader\n\n- [[memory/people/ana|Ana]]: ${today}\n- [[${cafe.slice(0, -3)}|Café sem açúcar]]: ${today}`,
    );
    // The evidence, free text, never goes in.
    expect(page).not.toContain("telegram:msg/7");
    expect(page).not.toContain("gmail:msg/1");
    expect(page).toContain(
      `### builder\n\n- [[${conclusao.slice(0, -3)}|A Ana prefere chá]]: written on ${today}, with no source\n\n### reader\n\n- [[${recado.slice(0, -3)}|Recado da Ana]]: written on ${today}, with no source`,
    );
    expect(page).toContain(
      "## Cold notes\n\nEpisodic notes, such as sessions, events and tasks, that time has cooled. They stay where they are.\n\n- [[memory/sessions/2020/2020-01-05-conversa|Conversa antiga]]: written on 2020-01-05",
    );
    expect(page).toContain(
      "## Duplicates\n\n- Same content: [[knowledge/cozinha/receita|Receita de bolo]], [[memory/notes/receita|Receita de bolo]]",
    );
    expect(
      await rows(stub, "SELECT path, removed, client FROM owner_changes ORDER BY path"),
    ).toEqual([
      { path: velho, removed: 1, client: "other" },
      { path: ana, removed: 0, client: "reader" },
    ]);
    // The report isn't memory: no read reaches it.
    expect(await stub.readNote("reader", LIFECYCLE_REPORT_PATH)).toEqual({
      ok: false,
      reason: "not_found",
    });

    // The logs only have counts and codes.
    const lines = JSON.stringify(logs.flatMap((spy) => spy.mock.calls));
    for (const secret of ["Ana", "ana.md", "Café", "Recado", "Velho", "velho", "receita", "bolo"]) {
      expect(lines).not.toContain(secret);
    }
    for (const spy of logs) spy.mockRestore();
  });

  it("the same findings give the same page, with no commit, and the page goes away without findings", async () => {
    const backend = vaultWith({
      "memory/notes/receita.md": "# Receita de bolo\n\nTrês ovos.\n",
      "knowledge/cozinha/receita.md": "# Receita de bolo\n\nTrês ovos.\n",
      // Links both ways for memory/notes/receita.md (#170); the other recipe stays under «Notes with
      // no link» until it is removed.
      "memory/notes/indice.md": "# Índice\n\nVer [[receita]].\n",
    });
    const stub = vault("ciclo-idempotente");
    await stub.read("README.md");
    await twice(stub);
    const page = report(backend);
    expect(page).toContain("## Duplicates");
    expect(backend.commitRequests.at(-1)?.headline).toBe("Update the memory report");
    const commits = backend.commitRequests.length;

    // The same day, the routine doesn't run again; a day later, the same findings change nothing.
    await twice(stub);
    await dueIn(stub, false);
    await twice(stub);
    expect(backend.commitRequests).toHaveLength(commits);
    expect(report(backend)).toBe(page);

    backend.push({ "knowledge/cozinha/receita.md": null });
    await twice(stub);
    // It isn't the next day yet: the page stays.
    expect(backend.files()).toHaveProperty(LIFECYCLE_REPORT_PATH);
    await dueIn(stub, false);
    await twice(stub);
    expect(backend.files()).not.toHaveProperty(LIFECYCLE_REPORT_PATH);
    expect(backend.commitRequests.at(-1)?.deletions).toEqual([LIFECYCLE_REPORT_PATH]);
  });

  it("runs at most once a day", async () => {
    const backend = vaultWith();
    const stub = vault("ciclo-uma-vez");
    await stub.read("README.md");
    await twice(stub);
    const after = Number(
      (
        (await rows(stub, "SELECT value FROM state WHERE key = 'lifecycle_after'"))[0] as {
          value: string;
        }
      ).value,
    );
    expect(after).toBeGreaterThan(Date.now() + DAY - 60_000);
    const done = await written(stub, "other", TOOL_AGENT, {
      title: "Regar as plantas",
      body: "Regar as plantas da varanda.",
      kind: "task",
      status: "done",
    });
    await twice(stub);
    expect(backend.files()[done]).not.toContain("archived");
    await dueIn(stub, false);
    await twice(stub);
    expect(backend.files()[done]).toContain("archived: true");
  });
});

describe("the routine fails in isolation", () => {
  it("a failure leaves only the error's name in the log, waits for the next day and doesn't hold up writes", async () => {
    const backend = vaultWith();
    const stub = vault("ciclo-falha");
    await dueIn(stub, true);
    const done = await written(stub, "other", TOOL_AGENT, {
      title: "Pagar o condomínio",
      body: "Pagar o condomínio de outubro.",
      kind: "task",
      status: "done",
    });
    await runDurableObjectAlarm(stub);
    // The report can't write down what it archived.
    await rows(stub, "DROP TABLE archived_tasks");
    const errors = vi.spyOn(console, "error");
    const write = await written(stub, "builder", TOOL_AGENT, {
      title: "Comprar café",
      body: "Café em grão.",
      kind: "task",
    });
    await dueIn(stub, false);
    await runDurableObjectAlarm(stub);
    // The client's write went out in the same alarm, before the routine.
    expect(backend.files()).toHaveProperty(write);
    const failed = errors.mock.calls.find(([line]) => line === "Vault: the daily routine failed");
    expect(failed).toHaveLength(2);
    expect(failed?.[1]).toMatch(/^\w+$/);
    expect(JSON.stringify(errors.mock.calls)).not.toContain("condom");
    errors.mockRestore();
    // The next try is tomorrow, and the alarm stays set.
    const after = (
      await rows(stub, "SELECT value FROM state WHERE key = 'lifecycle_after'")
    )[0] as {
      value: string;
    };
    expect(Number(after.value)).toBeGreaterThan(Date.now() + DAY - 60_000);
    expect(
      await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm()),
    ).not.toBeNull();
    expect(backend.files()[done]).not.toContain("archived");
  });

  it("without the client configuration, nothing is archived, and the report goes out anyway", async () => {
    const backend = vaultWith();
    const stub = vault("ciclo-sem-configuracao");
    await dueIn(stub, true);
    const done = await written(stub, "other", TOOL_AGENT, {
      title: "Buscar a encomenda",
      body: "Buscar a encomenda na portaria.",
      kind: "task",
      status: "done",
    });
    await runDurableObjectAlarm(stub);
    // The configuration is the isolate's, shared by the later tests: it comes back at the end.
    const original = env.ZIKARON_CLIENTS;
    const configure = (clients: string) =>
      runInDurableObject(stub, (instance) => {
        (instance as unknown as { env: { ZIKARON_CLIENTS: string } }).env.ZIKARON_CLIENTS = clients;
      });
    const errors = vi.spyOn(console, "error");
    try {
      await configure("{");
      await dueIn(stub, false);
      await twice(stub);
    } finally {
      await configure(original);
    }
    expect(errors).toHaveBeenCalledWith(
      "Vault: the daily routine can't read the clients; it archives nothing",
    );
    errors.mockRestore();
    expect(backend.files()[done]).not.toContain("archived");
    expect(report(backend)).toContain(`[[${done.slice(0, -3)}|Buscar a encomenda]]`);
  });

  it("waits for an index that doesn't reach the head, and tries again on the next alarm", async () => {
    vaultWith({ "memory/notes/a.md": "# A\n\nUm.\n", "knowledge/a.md": "# A\n\nUm.\n" });
    const stub = vault("ciclo-indice");
    await dueIn(stub, true);
    await stub.read("README.md");
    const errors = vi.spyOn(console, "error");
    await rows(stub, "UPDATE state SET value = 'outro' WHERE key = 'index_commit'");
    await rows(stub, "DROP TABLE versions");
    await dueIn(stub, false);
    await runDurableObjectAlarm(stub);
    expect(errors).toHaveBeenCalledWith(
      "Vault: the daily routine waits for the index",
      expect.any(String),
    );
    errors.mockRestore();
    expect(await rows(stub, "SELECT value FROM state WHERE key = 'lifecycle_after'")).toEqual([
      { value: "0" },
    ]);
  });
});

describe("the changes to the owner's notes", () => {
  it("count a commit whose answer was lost, when the sync finds it", async () => {
    const cha = "memory/notes/cha.md";
    const velho = "memory/notes/velho.md";
    const pao = "memory/notes/pao.md";
    const backend = vaultWith({ [cha]: "# Chá\n\nVerde.\n", [velho]: "# Velho\n\nApagar.\n" });
    const stub = vault("ciclo-resposta-perdida");
    await dueIn(stub, true);
    const commit = backend.commit.bind(backend);
    let lose = false;
    backend.commit = async (request) => {
      const outcome = await commit(request);
      if (lose) {
        lose = false;
        throw new Error("GitHub commit answered 502");
      }
      return outcome;
    };
    await stub.write("other", [{ path: pao, content: "# Pão\n\nIntegral.\n" }], "x");
    await runDurableObjectAlarm(stub);
    lose = true;
    await stub.write(
      "other",
      [
        { path: cha, content: "# Chá\n\nPreto.\n" },
        { path: velho, content: null },
        // The server's own note: replacing its version isn't an owner's change.
        { path: pao, content: "# Pão\n\nCom sal.\n" },
      ],
      "x",
    );
    await runDurableObjectAlarm(stub);
    await runDurableObjectAlarm(stub);
    expect(backend.files()[cha]).toBe("# Chá\n\nPreto.\n");
    expect(backend.files()[velho]).toBeUndefined();
    expect(
      await rows(stub, "SELECT path, removed, client FROM owner_changes ORDER BY path"),
    ).toEqual([
      { path: cha, removed: 0, client: "other" },
      { path: velho, removed: 1, client: "other" },
    ]);
  });

  it('the owner\'s "forget" takes the report out of the queue and makes the routine run again', async () => {
    const backend = vaultWith({ "memory/notes/a.md": "# A\n\nUm.\n" });
    const stub = vault("ciclo-esqueca");
    await dueIn(stub, true);
    await stub.read("README.md");
    await rows(
      stub,
      "INSERT INTO queue (client, path, content, summary, queued_at) VALUES ('zikaron', ?, '[[memory/notes/a|A]]', 'x', 1)",
      LIFECYCLE_REPORT_PATH,
    );
    await rows(
      stub,
      "INSERT INTO conflicts (client, path, content, reason, at) VALUES ('zikaron', ?, '[[memory/notes/a|A]]', 'owner_won', 1)",
      LIFECYCLE_REPORT_PATH,
    );
    await rows(
      stub,
      "INSERT INTO owner_changes (path, at, removed, client) VALUES ('memory/notes/a.md', ?, 0, 'reader')",
      Date.now(),
    );
    backend.forcePush({ "README.md": "# Vault" });
    expect(await stub.forget(["memory/notes/a.md"])).toMatchObject({ ok: true });
    expect(
      await rows(
        stub,
        `SELECT (SELECT count(*) FROM queue WHERE path = ?1) + (SELECT count(*) FROM conflicts WHERE path = ?1)
           + (SELECT count(*) FROM owner_changes) AS n`,
        LIFECYCLE_REPORT_PATH,
      ),
    ).toEqual([{ n: 0 }]);
    expect(await rows(stub, "SELECT value FROM state WHERE key = 'lifecycle_after'")).toEqual([
      { value: "0" },
    ]);
  });
});

describe("what waited for the owner, in the report (#115)", () => {
  const LINES = "Linha A.\n\nLinha B.\n\nLinha C.\n\nLinha D.\n\nLinha E.";

  it("lists the sync's stop, the lost write and the held file, with no word of their text", async () => {
    const backend = vaultWith();
    const stub = vault("ciclo-espera");
    await dueIn(stub, true);
    // other's write loses to the owner's overlapping edit.
    const path = await written(stub, "other", TOOL_AGENT, {
      title: "Plano da viagem",
      body: LINES,
      kind: "note",
    });
    await runDurableObjectAlarm(stub);
    const committed = backend.files()[path] ?? "";
    const read = await stub.readNote("other", path);
    if (!read.ok) throw new Error("not read");
    await written(stub, "other", TOOL_AGENT, {
      title: "Plano da viagem",
      body: LINES.replace("Linha E.", "Linha E, Zqperdido."),
      kind: "note",
      path,
      version: read.version,
    });
    const commit = backend.commit;
    backend.commit = async () => {
      throw new Error("GitHub commit answered 502");
    };
    backend.push({
      [path]: committed
        .replace(/^updated: .*$/m, "updated: 2026-12-01T00:00:00.000Z")
        .replace("Linha E.", "Linha E, do dono."),
      // The owner pushes another file with markers: it is held.
      "memory/notes/retida.md":
        "# Retida\n\n<<<<<<< HEAD\nZqretido um.\n=======\nZqretido outro.\n>>>>>>> x\n",
    });
    await runDurableObjectAlarm(stub);
    backend.commit = commit;
    // Three rounds fail, then GitHub answers.
    const branchHead = backend.branchHead;
    backend.branchHead = async () => {
      throw new Error("GitHub answered 503");
    };
    for (let round = 0; round < 3; round += 1) await runDurableObjectAlarm(stub);
    backend.branchHead = branchHead;
    const now = Date.now();
    // A stop from 23:30 to 00:30 UTC, two days ago: it crosses midnight whatever the hour of the run.
    const lateStop = now - 2 * DAY - (now % DAY) + 23 * 3_600_000 + 1_800_000;
    await runInDurableObject(stub, (_instance, state) => {
      const sql = state.storage.sql;
      sql.exec("UPDATE sync_stops SET started_at = ? WHERE ended_at IS NULL", now - DAY);
      sql.exec(
        `INSERT INTO sync_stops (started_at, ended_at, rounds) VALUES
           (?, ?, 1), (?, ?, 1), (?, ?, 0), (?, ?, 2)`,
        now - 3_600_000,
        now - 1_800_000,
        // One failed round, then no alarm for 40 minutes: a stop all the same.
        now - 4 * DAY,
        now - 4 * DAY + 2_400_000,
        lateStop,
        lateStop + 3_600_000,
        now - 9 * DAY,
        now - 8 * DAY,
      );
      // A refused report is the server's own page: never listed.
      sql.exec(
        "INSERT INTO conflicts (client, path, content, reason, at, untainted) VALUES ('zikaron', ?, NULL, 'refused', ?, 1)",
        LIFECYCLE_REPORT_PATH,
        now,
      );
      // `retry_at` has passed: GitHub's retry alarm runs GitHub's round before the routine (#109).
      sql.exec("UPDATE state SET value = '0' WHERE key = 'retry_at'");
    });
    await dueIn(stub, false);
    await twice(stub);
    const page = report(backend);
    const dayOf = (at: number) => new Date(at).toISOString().slice(0, 10);
    expect(page).toContain(`- from ${dayOf(now - DAY)} to ${daysAgo(0)}: 3 failed rounds`);
    expect(dayOf(lateStop)).not.toBe(dayOf(lateStop + 3_600_000));
    expect(page).toContain(
      `- from ${dayOf(lateStop)} to ${dayOf(lateStop + 3_600_000)}: no good sync, with no failed round`,
    );
    expect(page).toContain(
      `- from ${dayOf(now - 4 * DAY)} to ${dayOf(now - 4 * DAY + 2_400_000)}: 1 failed round\n`,
    );
    expect(page.match(/: 1 failed round/g)).toHaveLength(1);
    expect(page).toContain(`: other, the owner's edit won, on ${daysAgo(0)}`);
    expect(page).toContain(`- \`memory/notes/retida.md\`: pushed with markers on ${daysAgo(0)}`);
    for (const word of ["Zqperdido", "Zqretido", "_lint/report"]) {
      expect(page).not.toContain(word);
    }
    expect(
      await rows(stub, "SELECT count(*) AS n FROM sync_stops WHERE ended_at < ?", now - 7 * DAY),
    ).toEqual([{ n: 0 }]);
    // The next day, with nothing new, the same page: no commit.
    const commits = backend.commitRequests.length;
    await dueIn(stub, false);
    await twice(stub);
    expect(report(backend)).toBe(page);
    expect(backend.commitRequests).toHaveLength(commits);
  });
});

describe("replaced versions (#106)", () => {
  async function writtenWithVersion(
    stub: Stub,
    client: string,
    claim: NoteClaim,
    input: MemoryWriteInput,
  ): Promise<{ path: string; version: string }> {
    const result = await stub.writeNote(client, claim, input);
    if (!result.ok) throw new Error(`not written: ${result.reason}`);
    return { path: result.path, version: result.version };
  }

  /** Moves back the replacing time of the path's replaced versions whose body holds `text`. */
  async function age(stub: Stub, path: string, text: string, days: number) {
    await rows(
      stub,
      "UPDATE versions SET replaced_at = replaced_at - ? WHERE path = ? AND is_current = 0 AND body LIKE ?",
      days * DAY,
      path,
      `%${text}%`,
    );
  }

  function marked(mine: string, theirs: string): string {
    return [
      "# Ana",
      "",
      "<<<<<<< HEAD",
      mine,
      "=======",
      theirs,
      ">>>>>>> origin/main",
      "",
      "Gosta de café.",
      "",
    ].join("\n");
  }

  const matches = async (stub: Stub, word: string) =>
    (await rows(stub, "SELECT count(*) AS n FROM versions_fts WHERE versions_fts MATCH ?", word))[0]
      ?.n;
  const ANA = "memory/people/ana.md";
  const countAna = async (stub: Stub) =>
    (await rows(stub, "SELECT count(*) AS n FROM versions WHERE path = ?", ANA))[0]?.n;
  const cafe = async (stub: Stub) =>
    rows(
      stub,
      "SELECT is_current FROM versions WHERE path = ? AND body LIKE '%Gosta de café.%'",
      ANA,
    );

  /** Ages the held path's replaced versions, runs the routine, and checks that it ran and kept them. */
  async function keptAfterRoutine(stub: Stub) {
    await rows(
      stub,
      "UPDATE versions SET replaced_at = replaced_at - ? WHERE path = ? AND is_current = 0",
      8 * DAY,
      ANA,
    );
    const before = await countAna(stub);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await dueIn(stub, false);
      await twice(stub);
      const after = await rows(stub, "SELECT value FROM state WHERE key = 'lifecycle_after'");
      expect(Number(after[0]?.value)).toBeGreaterThan(Date.now());
      expect(error.mock.calls.some((call) => call[0] === "Vault: the daily routine failed")).toBe(
        false,
      );
    } finally {
      error.mockRestore();
    }
    expect(await countAna(stub)).toBe(before);
    expect(await cafe(stub)).toHaveLength(1);
  }

  it("drops a version replaced more than a week before, keeps a recent one, and logs only the count", async () => {
    vaultWith();
    const stub = vault("poda-idade");
    await dueIn(stub, true);
    const input = { title: "Nota podada", kind: "note" } as const;
    const first = await writtenWithVersion(stub, "other", TOOL_AGENT, {
      ...input,
      body: "Palavra alfa.",
    });
    await runDurableObjectAlarm(stub);
    const second = await writtenWithVersion(stub, "other", TOOL_AGENT, {
      ...input,
      body: "Palavra beta.",
      path: first.path,
      version: first.version,
    });
    await runDurableObjectAlarm(stub);
    await writtenWithVersion(stub, "other", TOOL_AGENT, {
      ...input,
      body: "Palavra gama.",
      path: second.path,
      version: second.version,
    });
    await runDurableObjectAlarm(stub);
    await age(stub, first.path, "alfa", 8);
    expect(await matches(stub, "alfa")).toBe(1);

    const spies = (["log", "warn", "error"] as const).map((name) =>
      vi.spyOn(console, name).mockImplementation(() => {}),
    );
    try {
      await dueIn(stub, false);
      await twice(stub);
      expect(
        await rows(
          stub,
          "SELECT body, is_current FROM versions WHERE path = ? ORDER BY commit_seq",
          first.path,
        ),
      ).toEqual([
        { body: expect.stringContaining("Palavra beta."), is_current: 0 },
        { body: expect.stringContaining("Palavra gama."), is_current: 1 },
      ]);
      expect(await matches(stub, "alfa")).toBe(0);
      expect(await matches(stub, "gama")).toBe(1);
      expect(spies[0]?.mock.calls).toContainEqual([
        "Vault: the daily routine dropped replaced versions",
        { versions: 1 },
      ]);
      const logged = JSON.stringify(spies.map((spy) => spy.mock.calls));
      for (const secret of [first.path, "Nota podada", "Palavra"]) {
        expect(logged).not.toContain(secret);
      }
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });

  it("keeps the versions of a path the routine queued", async () => {
    vaultWith();
    const stub = vault("poda-fila");
    await dueIn(stub, true);
    const first = await writtenWithVersion(stub, "other", TOOL_AGENT, {
      title: "Comprar pilhas",
      body: "Pilhas para o controle remoto.",
      kind: "task",
      status: "open",
    });
    await runDurableObjectAlarm(stub);
    await writtenWithVersion(stub, "other", TOOL_AGENT, {
      title: "Comprar pilhas",
      body: "Pilhas compradas.",
      kind: "task",
      status: "done",
      path: first.path,
      version: first.version,
    });
    await runDurableObjectAlarm(stub);
    await age(stub, first.path, "controle remoto", 8);
    await dueIn(stub, false);
    // This alarm's routine archives the done task, which queues its archived version, then drops.
    await runDurableObjectAlarm(stub);
    expect(await rows(stub, "SELECT path FROM queue WHERE path = ?", first.path)).toHaveLength(1);
    expect(
      await rows(
        stub,
        "SELECT rowid FROM versions WHERE path = ? AND body LIKE '%Pilhas para o controle remoto.%'",
        first.path,
      ),
    ).toHaveLength(1);
  });

  it("keeps the versions of a held file", async () => {
    const base = "# Ana\n\nMora em Lisboa.\n\nGosta de café.\n";
    const backend = vaultWith({ "memory/people/ana.md": base });
    const stub = vault("poda-presa");
    await stub.read("README.md");
    await dueIn(stub, true);
    const server = base.replace("café", "chá");
    await stub.write("alfa", [{ path: "memory/people/ana.md", content: server }], "x");
    const pushed = marked("Mora no Porto.", "Mora em Braga.");
    // A line of equals signs under text is a Markdown heading, not a conflict.
    const heading = "Planos\n=======\n\nViajar em maio.\n";
    backend.push({ "memory/people/ana.md": pushed, "memory/notes/planos.md": heading });
    // A later write to another file commits, and leaves the held file's write queued.
    await stub.write("alfa", [{ path: "memory/notes/outra.md", content: "# Outra\n" }], "y");

    await runDurableObjectAlarm(stub);
    expect(await rows(stub, "SELECT path, content, previous FROM held")).toEqual([
      { path: ANA, content: pushed, previous: base },
    ]);
    expect(await rows(stub, "SELECT path, content FROM queue")).toEqual([
      { path: ANA, content: server },
    ]);
    // The server's write went into the index at once (#84): there is a replaced version to keep.
    expect(await cafe(stub)).toEqual([{ is_current: 0 }]);
    await keptAfterRoutine(stub);
  });

  it("keeps the versions of a held path with no queued write", async () => {
    const base = "# Ana\n\nMora em Lisboa.\n\nGosta de café.\n";
    const backend = vaultWith({ [ANA]: base });
    const stub = vault("poda-so-presa");
    await stub.read("README.md");
    await dueIn(stub, true);
    await stub.write("alfa", [{ path: ANA, content: base.replace("café", "chá") }], "x");
    await runDurableObjectAlarm(stub);
    expect(await rows(stub, "SELECT path FROM queue")).toEqual([]);
    expect(await cafe(stub)).toEqual([{ is_current: 0 }]);
    backend.push({ [ANA]: marked("Mora no Porto.", "Mora em Braga.") });
    await runDurableObjectAlarm(stub);
    expect(await rows(stub, "SELECT path FROM held")).toEqual([{ path: ANA }]);
    expect(await rows(stub, "SELECT path FROM queue")).toEqual([]);
    await keptAfterRoutine(stub);
  });
});

describe("feedback on notes, in the report (#112)", () => {
  it("lists the wrong and stale signals on each note's current version (#112)", async () => {
    const backend = vaultWith();
    const stub = vault("ciclo-retorno");
    await dueIn(stub, true);
    const a = await stub.writeNote("builder", TOOL_AGENT, {
      title: "A",
      body: "Texto A.",
      kind: "note",
    });
    const b = await stub.writeNote("builder", TOOL_AGENT, {
      title: "B",
      body: "Texto B.",
      kind: "note",
    });
    if (!a.ok || !b.ok) throw new Error("not written");
    expect((await stub.noteFeedback("builder", a.path, "wrong")).ok).toBe(true);
    expect((await stub.noteFeedback("reader", a.path, "stale")).ok).toBe(true);
    expect((await stub.noteFeedback("other", a.path, "helpful")).ok).toBe(true);
    expect((await stub.noteFeedback("builder", b.path, "wrong")).ok).toBe(true);
    // A row older than the report's window.
    await rows(
      stub,
      "INSERT INTO feedback (client, path, version, signal, at) VALUES ('claude-code', ?, ?, 'wrong', ?)",
      a.path,
      a.version,
      Date.now() - 8 * DAY,
    );
    // A new version of B: its signal was on the old one.
    expect(
      (
        await stub.writeNote("builder", TOOL_AGENT, {
          path: b.path,
          version: b.version,
          title: "B",
          body: "Texto B, novo.",
          kind: "note",
        })
      ).ok,
    ).toBe(true);
    await dueIn(stub, false);
    await twice(stub);
    const page = report(backend);
    expect(page).toContain("## Feedback on notes");
    const lines = page.split("\n").filter((line) => line.includes("wrong by"));
    expect(lines).toHaveLength(1);
    expect(lines[0]?.endsWith("wrong by builder; stale by reader")).toBe(true);
    expect(page).not.toContain("helpful by");
    expect(page).not.toContain("claude-code");
    expect(await rows(stub, "SELECT client FROM feedback WHERE client = 'claude-code'")).toEqual(
      [],
    );
  });
});

describe("the planner's statistics (#171)", () => {
  it("the routine keeps the planner's statistics and the recovery's tables (#171)", async () => {
    vaultWith({
      "memory/notes/um.md": "# Um\n\nTexto.\n",
      "memory/notes/dois.md": "# Dois\n\nVer [[um]].\n",
    });
    const stub = vault("ciclo-estatisticas");
    // The first sync, before any routine.
    await stub.read("README.md");
    expect(
      await rows(stub, "SELECT name FROM sqlite_master WHERE name LIKE 'sqlite_stat%'"),
    ).toEqual([]);
    await twice(stub);
    const [stats] = (await rows(
      stub,
      "SELECT count(*) AS n FROM sqlite_stat1 WHERE tbl = 'versions'",
    )) as { n: number }[];
    expect(stats?.n).toBeGreaterThanOrEqual(1);
    // SQLite's own table is not one of the recovery's: each of those still has its kind.
    const tables = await runInDurableObject(stub, (_instance, state) =>
      recoveryTables(state.storage.sql),
    );
    expect(tables.filter((name) => name.startsWith("sqlite_"))).toEqual([]);
    expect(tables.filter((name) => !(name in TABLE_KINDS))).toEqual([]);
  });
});

describe("links in the routine's report (#170)", () => {
  it("lists the links that lead nowhere, to notes that ended, and the notes with no link", async () => {
    const backend = vaultWith({
      "memory/notes/fato-a.md": "# Fato A\n\nVer [[nota-que-nao-existe-x7]].\n",
      "memory/notes/fato-b.md": "# Fato B\n\nVer [[fato-velho]].\n",
      "memory/notes/fato-velho.md":
        "---\nvalid_from: 2020-01-01\ninvalid_at: 2020-06-01\n---\n\n# Fato velho\n\nJá não vale.\n",
      "memory/notes/fato-solto.md": "# Fato solto\n\nSozinho.\n",
    });
    const stub = vault("ciclo-links");
    await stub.read("README.md");
    await twice(stub);
    const page = report(backend);
    expect(page).toContain(
      "## Links that lead nowhere\n\nNotes with links that match no note in the memory.",
    );
    expect(page).toContain("- [[memory/notes/fato-a|Fato A]]: 1 link leads nowhere");
    expect(page).toContain("## Links to notes that ended\n\n");
    expect(page).toContain(
      "- [[memory/notes/fato-b|Fato B]] links to [[memory/notes/fato-velho|Fato velho]]",
    );
    expect(page).toContain("## Notes with no link\n\n");
    expect(page).toContain("- [[memory/notes/fato-solto|Fato solto]]");
    // The link's own text never goes in.
    expect(page).not.toContain("nota-que-nao-existe-x7");

    const commits = backend.commitRequests.length;
    await dueIn(stub, false);
    await twice(stub);
    expect(backend.commitRequests).toHaveLength(commits);
  });
});

describe("the recall counts in the routine (#172)", () => {
  it("a recalled episode isn't cold, and the report stays the owner's (#172)", async () => {
    const session = (title: string) =>
      `---\nkind: session\nupdated: ${daysAgo(200)}\n---\n\n# ${title}\n\nUma visita.\n`;
    const backend = vaultWith({
      "memory/sessions/visita-a.md": session("Visita A"),
      "memory/sessions/visita-b.md": session("Visita B"),
    });
    const stub = vault("ciclo-recordacoes");
    await stub.read("README.md");
    await rows(
      stub,
      "INSERT INTO recalls (path, count, last_at) VALUES (?, 3, ?)",
      "memory/sessions/visita-a.md",
      Date.now() - DAY,
    );
    await twice(stub);
    const cold = report(backend)
      .split("\n\n## ")
      .find((part) => part.startsWith("Cold notes"));
    expect(cold).toContain("[[memory/sessions/visita-b|Visita B]]");
    expect(cold).not.toContain("visita-a");
    // The page that now depends on the counts is outside the index: no client reads it.
    expect(await stub.readNote("reader", LIFECYCLE_REPORT_PATH)).toEqual({
      ok: false,
      reason: "not_found",
    });
  });

  it("the routine forgets counts after 90 days (#172)", async () => {
    vaultWith();
    const stub = vault("ciclo-recordacoes-idade");
    await stub.read("README.md");
    for (const [path, lastAt] of [
      ["memory/sessions/velha.md", Date.now() - 91 * DAY],
      ["memory/sessions/limite.md", Date.now() - 90 * DAY + 60_000],
      ["memory/sessions/recente.md", Date.now() - DAY],
    ] as const) {
      await rows(stub, "INSERT INTO recalls (path, count, last_at) VALUES (?, 1, ?)", path, lastAt);
    }
    await dueIn(stub, false);
    await twice(stub);
    expect(await rows(stub, "SELECT path FROM recalls ORDER BY path")).toEqual([
      { path: "memory/sessions/limite.md" },
      { path: "memory/sessions/recente.md" },
    ]);
  });
});
