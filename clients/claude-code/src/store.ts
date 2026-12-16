// The versions each Claude Code session was already given by the recall (#124), kept on the
// computer: one file per session, named by a hash of its id, with only versions in it. cli.ts
// keeps it in ~/.zikaron/recall; hook.ts, which imports nothing, takes it as a Store.
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { MAX_EXCLUDE, type Store } from "./hook.ts";

const VERSION = /^[0-9a-f]{12}$/;
/** A session's file, or one left half written: the only names the sweep removes. */
const KEPT = /^[0-9a-f]{32}\.txt(\.[0-9a-f-]{36}\.tmp)?$/;
/** A file that no recall added to for this long is dropped. */
const EXPIRY_MS = 7 * 24 * 60 * 60 * 1_000;

/** The store in `dir`, created with mode 0700 on the first write. `now` is for the tests. */
export function fileStore(dir: string, now: () => number = Date.now): Store {
  const fileOf = (session: string) =>
    join(dir, `${createHash("sha256").update(session).digest("hex").slice(0, 32)}.txt`);
  const read = async (session: string) => {
    const text = await readFile(fileOf(session), "utf8").catch((error: unknown) => {
      if ((error as { code?: unknown }).code === "ENOENT") return "";
      throw error;
    });
    return text
      .split("\n")
      .filter((line) => VERSION.test(line))
      .slice(-MAX_EXCLUDE);
  };
  return {
    read,
    async add(session, versions) {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const added = new Set(versions);
      const kept = [...(await read(session)).filter((each) => !added.has(each)), ...added];
      const file = fileOf(session);
      const whole = `${file}.${randomUUID()}.tmp`;
      await writeFile(whole, kept.slice(-MAX_EXCLUDE).join("\n").concat("\n"), { mode: 0o600 });
      await rename(whole, file);
      await sweep(dir, now);
    },
    async reset(session) {
      await rm(fileOf(session), { force: true });
      await sweep(dir, now);
    },
  };
}

/** Removes the store's files older than the expiry. It never fails the write that called it. */
async function sweep(dir: string, now: () => number): Promise<void> {
  const names = await readdir(dir).catch(() => [] as string[]);
  for (const name of names) {
    if (!KEPT.test(name)) continue;
    const path = join(dir, name);
    try {
      if ((await stat(path)).mtimeMs < now() - EXPIRY_MS) await rm(path, { force: true });
    } catch {
      continue;
    }
  }
}
