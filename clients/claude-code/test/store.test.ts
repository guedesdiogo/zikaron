// The file that keeps, per session, the versions the recall already brought (#124): only versions,
// in a file named by a hash of the session, in folders and a file only the user can read.
import { mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { fileStore } from "../src/store.ts";

const SESSION = "sessao-sintetica";
const DAY = 24 * 60 * 60 * 1_000;
const version = (n: number) => n.toString(16).padStart(12, "0");

let root = "";

/** A folder for the store that does not exist yet, under a fresh temporary one. */
async function folder(): Promise<string> {
  root = await mkdtemp(join(tmpdir(), "zikaron-"));
  return join(root, "a", "recall");
}

afterEach(async () => {
  if (root !== "") await rm(root, { recursive: true, force: true });
  root = "";
});

describe("fileStore", () => {
  it("keeps the versions of a session, in order", async () => {
    const store = fileStore(await folder());
    expect(await store.read(SESSION)).toEqual([]);
    await store.add(SESSION, [version(1), version(2)]);
    await store.add(SESSION, [version(3)]);
    expect(await store.read(SESSION)).toEqual([version(1), version(2), version(3)]);
    expect(await store.read("outra-sessao")).toEqual([]);
  });

  it("keeps the last 100, without repeats, a version added again at the end", async () => {
    const store = fileStore(await folder());
    await store.add(
      SESSION,
      Array.from({ length: 150 }, (_, n) => version(n)),
    );
    expect(await store.read(SESSION)).toEqual(
      Array.from({ length: 100 }, (_, n) => version(n + 50)),
    );
    await store.add(SESSION, [version(60), version(60)]);
    const kept = await store.read(SESSION);
    expect(kept).toHaveLength(100);
    expect(kept.at(-1)).toBe(version(60));
    expect(kept.filter((each) => each === version(60))).toHaveLength(1);
  });

  it("names the file by a hash of the session, with folders and a file only the user reads", async () => {
    const dir = await folder();
    await fileStore(dir).add(SESSION, [version(1)]);
    const names = await readdir(dir);
    expect(names).toHaveLength(1);
    expect(names[0]).toMatch(/^[0-9a-f]{32}\.txt$/);
    expect(names[0]).not.toContain(SESSION);
    expect((await stat(dir)).mode & 0o777).toBe(0o700);
    expect((await stat(dirname(dir))).mode & 0o777).toBe(0o700);
    expect((await stat(join(dir, names[0] ?? ""))).mode & 0o777).toBe(0o600);
    expect(await readFile(join(dir, names[0] ?? ""), "utf8")).toBe(`${version(1)}\n`);
  });

  it("starts a session over, and resets a session it never kept", async () => {
    const dir = await folder();
    const store = fileStore(dir);
    await store.add(SESSION, [version(1)]);
    await store.reset(SESSION);
    expect(await store.read(SESSION)).toEqual([]);
    expect(await readdir(dir)).toEqual([]);
    await expect(store.reset("nunca-guardada")).resolves.toBeUndefined();
  });

  it("drops the files and leftovers not written for 7 days, and keeps the fresh ones", async () => {
    const dir = await folder();
    const now = Date.now();
    await fileStore(dir).add(SESSION, [version(1)]);
    const [old] = await readdir(dir);
    const leftover = `${old}.00000000-0000-4000-8000-000000000000.tmp`;
    await writeFile(join(dir, leftover), version(2));
    const aged = new Date(now - 8 * DAY);
    await utimes(join(dir, old ?? ""), aged, aged);
    await utimes(join(dir, leftover), aged, aged);
    await writeFile(join(dir, "notas.md"), "não é da store");
    await utimes(join(dir, "notas.md"), aged, aged);
    await fileStore(dir, () => now).add("outra-sessao", [version(3)]);
    expect(await fileStore(dir).read(SESSION)).toEqual([]);
    expect(await fileStore(dir).read("outra-sessao")).toEqual([version(3)]);
    expect((await readdir(dir)).sort()).toEqual(
      ["notas.md", expect.stringMatching(/\.txt$/)].sort(),
    );
  });

  it("resets and reads in a folder that does not exist yet", async () => {
    const store = fileStore(await folder());
    await expect(store.reset(SESSION)).resolves.toBeUndefined();
    expect(await store.read(SESSION)).toEqual([]);
  });

  it("reads only the lines that are versions", async () => {
    const dir = await folder();
    const store = fileStore(dir);
    await store.add(SESSION, [version(1)]);
    const [name] = await readdir(dir);
    await writeFile(
      join(dir, name ?? ""),
      `${version(1)}\nnão é versão\n0123456789AB\n\n${version(2)}\n`,
    );
    expect(await store.read(SESSION)).toEqual([version(1), version(2)]);
  });

  it("rejects an add or a read it cannot do", async () => {
    const dir = await folder();
    await fileStore(dirname(dir)).add(SESSION, [version(1)]);
    await writeFile(dir, "um arquivo, não uma pasta");
    await expect(fileStore(dir).add(SESSION, [version(1)])).rejects.toThrow();
    await expect(fileStore(dir).read(SESSION)).rejects.toThrow();
  });
});
