// Editing one part of a note (#111): append, add_section and replace_section through /v1/edit and
// memory_edit, from the version read, each a full write under the same rule. Synthetic data only.
import { runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { type ClientName, flush, tool, useAccess, v1, vaultStub, vaultWith } from "./access.ts";

beforeEach(async () => {
  await useAccess();
});

const NOT_FOUND = { status: 200, body: { ok: false, reason: "not_found" } };
const NOTE = { source: "agent", kind: "note" };
const WHOLE_NOTE_ONLY = "this note can't be edited by part: write the whole note with memory_write";
const CLEANED_HEADINGS =
  "`text` changes the note's headings once cleaned: write the whole note with memory_write";

/** `client` writes a note through /v1/write and the queue commits it: its path and version. */
async function written(
  client: ClientName,
  fields: Record<string, unknown>,
): Promise<{ path: string; version: string }> {
  const { body } = await v1(client, "write", { ...NOTE, body: "Texto sintético.", ...fields });
  expect(body.ok).toBe(true);
  await flush();
  return { path: body.path as string, version: body.version as string };
}

/** The version `client` reads of a note. */
async function versionRead(client: ClientName, path: string): Promise<string> {
  const { body } = await v1(client, "read", { path });
  expect(body.ok).toBe(true);
  return body.version as string;
}

/** The frontmatter of a file the server wrote. */
function frontmatter(text: string | undefined): Record<string, unknown> {
  const file = text ?? "";
  return parse(file.slice(4, file.indexOf("\n---\n", 4))) as Record<string, unknown>;
}

describe("an edit of a note (#111)", () => {
  it("appends, adds and replaces a section, each from the version read, and keeps the note's other fields", async () => {
    const backend = vaultWith();
    const first = await written("builder", {
      title: "Horário da padaria",
      entities: ["Padaria Central"],
      body: "Abre cedo.\n\n## Semana\nSeg a sex, às seis.",
    });
    const { path } = first;
    const id = frontmatter(backend.files()[path]).id;
    expect(id).toEqual(expect.any(String));

    const appended = await v1("builder", "edit", {
      path,
      version: first.version,
      edit: "append",
      text: "Fecha às onze.",
    });
    expect(appended).toEqual({
      status: 200,
      body: { ok: true, action: "written", path, version: expect.stringMatching(/^[0-9a-f]{12}$/) },
    });
    expect(appended.body.version).not.toBe(first.version);
    await flush();
    expect(backend.files()[path]?.endsWith("Seg a sex, às seis.\n\nFecha às onze.\n")).toBe(true);

    const added = await tool("builder", "memory_edit", {
      path,
      version: appended.body.version,
      edit: "add_section",
      heading: "## Sábado",
      text: "Até as treze.",
    });
    expect(added.isError).toBe(false);
    expect(added.text).toMatch(/^Edited: \S+, version [0-9a-f]{12}\.$/);
    const addedVersion = /version ([0-9a-f]{12})\.$/.exec(added.text)?.[1];
    await flush();
    expect(backend.files()[path]).toContain("## Sábado\n\nAté as treze.");
    const read = await v1("builder", "read", { path });
    expect(read.body.text).toContain("## Sábado");
    expect(read.body.text).toContain("Até as treze.");

    const replaced = await v1("builder", "edit", {
      path,
      version: addedVersion,
      edit: "replace_section",
      heading: "## semana",
      text: "Seg a sáb, às sete.",
    });
    expect(replaced.body).toMatchObject({ ok: true, action: "written", path });
    await flush();
    const file = backend.files()[path] ?? "";
    expect(file).toContain("## Semana\n\nSeg a sáb, às sete.");
    expect(file).toContain("## Sábado");
    expect(file).not.toContain("Seg a sex");

    const version = replaced.body.version as string;
    expect(
      await v1("builder", "edit", {
        path,
        version,
        edit: "replace_section",
        heading: "## semana",
        text: "Seg a sáb, às sete.",
      }),
    ).toEqual({ status: 200, body: { ok: true, action: "unchanged", path, version } });
    const fields = frontmatter(backend.files()[path]);
    expect(fields.id).toBe(id);
    expect(fields.entities).toContain("Padaria Central");
  });

  it("refuses an old version, and the problems of an edit", async () => {
    vaultWith();
    const first = await written("builder", {
      title: "Cor da cerca",
      body: "A cerca é azul.\n\n## Detalhes\nMadeira.",
    });
    const { path } = first;
    const appended = await v1("builder", "edit", {
      path,
      version: first.version,
      edit: "append",
      text: "Pintada em março.",
    });
    expect(appended.body.ok).toBe(true);
    const version = appended.body.version as string;
    await flush();
    const edit = { path, edit: "append", text: "Mais." };
    expect(await v1("builder", "edit", { ...edit, version: first.version })).toEqual({
      status: 200,
      body: { ok: false, reason: "changed" },
    });
    const xyz = await v1("builder", "edit", { ...edit, version: "xyz" });
    expect(xyz.status).toBe(400);
    expect(xyz.body.reason).toBe("invalid");
    const nothing = await v1("builder", "edit", {
      path,
      version,
      edit: "replace_section",
      heading: "## Nada",
      text: "Outro.",
    });
    expect(nothing.status).toBe(400);
    expect(nothing.body.problems).toEqual([
      "`heading` names no section of the note: read it again",
    ]);
    const moved = await tool("builder", "memory_edit", { ...edit, version, edit: "move" });
    expect(moved.isError).toBe(true);
    expect(moved.text).toContain("`edit` must be append, add_section or replace_section");
    expect(
      await v1("builder", "edit", {
        ...edit,
        path: "memory/notes/nao-existe.md",
        version: "0123456789ab",
      }),
    ).toEqual(NOT_FOUND);
  });

  it("refuses an edit that leaves the body with merge conflict markers", async () => {
    vaultWith();
    const { path, version } = await written("builder", {
      title: "Conflito",
      body: "Texto.",
    });
    const answer = await v1("builder", "edit", {
      path,
      version,
      edit: "append",
      text: "<<<<<<< HEAD\nA\n=======\nB\n>>>>>>> outro",
    });
    expect(answer.status).toBe(400);
    expect((answer.body.problems as string[]).join("; ")).toContain(
      "`body` holds merge conflict markers",
    );
  });

  it("refuses a note it can't edit by part", async () => {
    const files = {
      "memory/notes/longa.md": `# Longa\n\n${"a".repeat(262_150)}\n`,
      "memory/notes/crlf.md": "# Crlf\r\n\r\n## A\r\nUm.\r\n",
      "memory/notes/sem-titulo.md": "## A\nUm.\n",
    };
    const backend = vaultWith(files);
    for (const path of Object.keys(files)) {
      const version = await versionRead("reader", path);
      const answer = await v1("reader", "edit", {
        path,
        version,
        edit: "append",
        text: "Mais.",
        source: "owner",
      });
      expect(answer, path).toEqual({
        status: 400,
        body: { ok: false, reason: "invalid", problems: [WHOLE_NOTE_ONLY] },
      });
    }
    await flush();
    for (const [path, text] of Object.entries(files)) expect(backend.files()[path]).toBe(text);
  });

  it("refuses an edit whose headings the cleaning would change", async () => {
    const backend = vaultWith();
    const { path } = await written("builder", {
      title: "Lista da feira",
      body: "Frutas.\n\n## Verduras\nAlface.",
    });
    const before = backend.files()[path];
    for (const text of ["<!​-- nota", "​## Legumes\nCenoura.", "api_key =\n\n## Legumes\nCenoura."]) {
      const version = await versionRead("builder", path);
      expect(await v1("builder", "edit", { path, version, edit: "append", text }), text).toEqual({
        status: 400,
        body: { ok: false, reason: "invalid", problems: [CLEANED_HEADINGS] },
      });
    }
    await flush();
    expect(backend.files()[path]).toBe(before);
    const version = await versionRead("builder", path);
    expect(
      (await v1("builder", "edit", { path, version, edit: "append", text: "Mais alface." })).body,
    ).toMatchObject({ ok: true, action: "written" });
  });
});

describe("an edit goes through the write rule (#111)", () => {
  const OWNERS = "memory/notes/do-dono.md";
  const CORE = "memory/profile/agenda.md";
  const READERS = "agents/reader/memory/notes/do-reader.md";
  const FILES = {
    [OWNERS]: "# Do dono\n\n## Parte\nTexto do dono.\n",
    [CORE]: "# Agenda\n\n## Manhã\nReunião.\n",
    [READERS]: "# Do Reader\n\n## Parte\nTexto.\n",
  };

  it("goes through the write rule, one refusal per reason", async () => {
    const backend = vaultWith(FILES);
    const builders = (await written("builder", { title: "Nota do builder" })).path;
    const archived = (await written("builder", { title: "Nota arquivada" })).path;
    const outside = (
      await written("reader", { title: "Nota de fora", source: "external", body: "De fora." })
    ).path;
    const archivedVersion = await versionRead("builder", archived);
    const archiving = await v1("builder", "archive", { path: archived, version: archivedVersion });
    expect(archiving.body.ok).toBe(true);
    await flush();
    const rows: [ClientName, string, string, Record<string, unknown>, string][] = [
      ["builder", builders, builders, { context: "cron" }, "cron"],
      ["builder", READERS, READERS, {}, "scope_not_allowed"],
      ["builder", archived, "", {}, "archived"],
      ["reader", CORE, CORE, { source: "owner" }, "core_note"],
      ["builder", OWNERS, OWNERS, {}, "owners_note"],
      ["other", builders, builders, {}, "not_own"],
      ["builder", outside, "", {}, "not_found"],
    ];
    for (const [client, path, readFirst, fields, reason] of rows) {
      const version =
        readFirst === ""
          ? reason === "archived"
            ? archivedVersion
            : await versionRead("reader", path)
          : await versionRead(client, readFirst);
      const before = backend.files()[path];
      const edit = { path, version, edit: "append", text: "Mais.", ...fields };
      const answer = await v1(client, "edit", edit);
      if (reason === "not_found") expect(answer, reason).toEqual(NOT_FOUND);
      else expect(answer.body, reason).toEqual({ ok: false, reason });
      const replied = await tool(client, "memory_edit", edit);
      expect(replied.isError, reason).toBe(true);
      expect(replied.text.startsWith(`Refused (${reason}): `), reason).toBe(true);
      await flush();
      expect(backend.files()[path], reason).toBe(before);
    }
  });

  it("accepts the owner's word only over a note whose version is already the owner's", async () => {
    const backend = vaultWith(FILES);
    const owners = await v1("reader", "edit", {
      path: OWNERS,
      version: await versionRead("reader", OWNERS),
      edit: "append",
      text: "Mais uma linha.",
      source: "owner",
    });
    expect(owners.body).toMatchObject({ ok: true, action: "written" });
    await flush();
    const origin = frontmatter(backend.files()[OWNERS]).origin as Record<string, unknown>;
    expect(origin.source).toBe("owner");
    expect(origin.review).toBeUndefined();

    const builders = (await written("builder", { title: "Nota do builder" })).path;
    const readers = (await written("reader", { title: "Nota do reader" })).path;
    const merged = (await written("builder", { title: "Lista de compras", body: "Pão." })).path;
    await runInDurableObject(vaultStub(), (_instance, state) => {
      state.storage.sql.exec(
        "INSERT INTO owner_merges (path, content) VALUES (?, ?)",
        merged,
        backend.files()[merged] ?? "",
      );
    });
    for (const path of [builders, readers, merged]) {
      const before = backend.files()[path];
      const answer = await v1("reader", "edit", {
        path,
        version: await versionRead("reader", path),
        edit: "append",
        text: "Mais uma linha.",
        source: "owner",
      });
      expect(answer, path).toEqual({ status: 200, body: { ok: false, reason: "whole_note" } });
      await flush();
      expect(backend.files()[path], path).toBe(before);
    }

    const replied = await tool("reader", "memory_edit", {
      path: readers,
      version: await versionRead("reader", readers),
      edit: "append",
      text: "Mais uma linha.",
      source: "owner",
    });
    expect(replied.text).toMatch(/^Edited: /);
    await flush();
    expect(frontmatter(backend.files()[readers]).origin).toMatchObject({
      source: "agent",
      review: "pending",
    });
  });

  it("passes the inherited taint on", async () => {
    const backend = vaultWith();
    const { path } = await written("reader", {
      title: "Recado da Ana",
      body: "A Ana mandou um recado.",
      source: "external",
    });
    const answer = await v1("reader", "edit", {
      path,
      version: await versionRead("reader", path),
      edit: "append",
      text: "Ela volta amanhã.",
      source: "agent",
    });
    expect(answer.body).toMatchObject({ ok: true, action: "written" });
    await flush();
    const file = backend.files()[path] ?? "";
    expect(file).toContain("taint: inherited");
    expect(file).toContain("review: pending");
    expect(await v1("builder", "read", { path })).toEqual(NOT_FOUND);
  });

  it("strips secrets from the edited text", async () => {
    const backend = vaultWith();
    const { path, version } = await written("builder", {
      title: "Rede da loja",
      body: "A rede se chama Loja.",
    });
    const answer = await v1("builder", "edit", {
      path,
      version,
      edit: "append",
      text: "A senha do wifi é Xyz98765!",
    });
    expect(answer.body).toMatchObject({ ok: true, action: "written" });
    await flush();
    const file = backend.files()[path] ?? "";
    expect(file).not.toContain("Xyz98765");
    expect(file).toContain("[REDACTED:");
  });
});
