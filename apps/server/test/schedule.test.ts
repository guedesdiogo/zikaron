import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { LIFECYCLE_REPORT_PATH } from "@zikaron/memory";
import { FakeVaultBackend } from "@zikaron/vault/fake";
import { describe, expect, it, vi } from "vitest";
import { replaceBackendForTesting } from "../src/index.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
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

async function stateOf(stub: Stub, key: string): Promise<string | undefined> {
  const found = (await rows(stub, "SELECT value FROM state WHERE key = ?", key)) as {
    value: string;
  }[];
  return found[0]?.value;
}

async function setState(stub: Stub, values: Record<string, string>) {
  for (const [key, value] of Object.entries(values)) {
    await rows(stub, "INSERT OR REPLACE INTO state (key, value) VALUES (?, ?)", key, value);
  }
}

const alarmAt = (stub: Stub) =>
  runInDurableObject(stub, (_instance, state) => state.storage.getAlarm());

/** Counts every call to the backend's GitHub methods from here on. */
function counted(backend: FakeVaultBackend): { calls: number } {
  const count = { calls: 0 };
  const defaultBranch = backend.defaultBranch.bind(backend);
  const branchHead = backend.branchHead.bind(backend);
  const snapshot = backend.snapshot.bind(backend);
  const tree = backend.tree.bind(backend);
  const read = backend.read.bind(backend);
  const diff = backend.diff.bind(backend);
  const commit = backend.commit.bind(backend);
  backend.defaultBranch = () => {
    count.calls += 1;
    return defaultBranch();
  };
  backend.branchHead = (branch) => {
    count.calls += 1;
    return branchHead(branch);
  };
  backend.snapshot = (at) => {
    count.calls += 1;
    return snapshot(at);
  };
  // The first sync's calls (#173).
  backend.tree = (at) => {
    count.calls += 1;
    return tree(at);
  };
  backend.read = (at, entries) => {
    count.calls += 1;
    return read(at, entries);
  };
  backend.diff = (from, to) => {
    count.calls += 1;
    return diff(from, to);
  };
  backend.commit = (request) => {
    count.calls += 1;
    return commit(request);
  };
  return count;
}

describe("the vault's own schedule (#109)", () => {
  it("S1. runs the daily routine at its own time while the retry waits", async () => {
    const backend = vaultWith();
    const stub = vault("schedule-routine");
    await stub.read("README.md");
    await stub.write("alfa", [{ path: "memory/notes/a.md", content: "# A" }], "x");
    const commit = backend.commit.bind(backend);
    backend.commit = async () => {
      throw new Error("GitHub commit answered 503");
    };
    // Six failures before this one: `retry_at` is the farthest, an hour away.
    const routineAt = Date.now() + 10 * MINUTE;
    await setState(stub, { failures: "6", lifecycle_after: `${routineAt}` });
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    await runDurableObjectAlarm(stub);
    quiet.mockRestore();
    expect(await stateOf(stub, "failures")).toBe("7");
    const retryAt = Number(await stateOf(stub, "retry_at"));
    expect(retryAt).toBeGreaterThan(Date.now() + 59 * MINUTE);
    // The alarm comes at the routine's time, sooner than `retry_at`.
    expect(await alarmAt(stub)).toBe(routineAt);

    // The routine's time came. A sync stop that ended after two rounds is a finding to list.
    await setState(stub, { lifecycle_after: "0" });
    await rows(
      stub,
      "INSERT INTO sync_stops (started_at, ended_at, rounds) VALUES (?, ?, 2)",
      Date.now() - 2 * HOUR,
      Date.now() - HOUR,
    );
    const github = counted(backend);
    await runDurableObjectAlarm(stub);
    expect(github.calls).toBe(0);
    expect(await stateOf(stub, "failures")).toBe("7");
    expect(await stateOf(stub, "retry_at")).toBe(`${retryAt}`);
    const after = Number(await stateOf(stub, "lifecycle_after"));
    expect(after).toBeGreaterThan(Date.now() + 23 * HOUR);
    expect(
      await rows(stub, "SELECT client FROM queue WHERE path = ?", LIFECYCLE_REPORT_PATH),
    ).toEqual([{ client: "zikaron" }]);
    expect(await alarmAt(stub)).toBe(retryAt);

    // GitHub's retry alarm: GitHub answers, and the write and the report go out together.
    backend.commit = commit;
    await runDurableObjectAlarm(stub);
    expect(await stateOf(stub, "failures")).toBe("0");
    expect(backend.files()["memory/notes/a.md"]).toBe("# A");
    expect(backend.files()[LIFECYCLE_REPORT_PATH]).toContain("# Memory report");
  });

  it("S2. tries a routine that can't run again 15 minutes later, keeping `retry_at`", async () => {
    const backend = vaultWith({
      "memory/notes/a.md": "# A\n\nUm.\n",
      "knowledge/a.md": "# A\n\nUm.\n",
    });
    const stub = vault("schedule-index-behind");
    await stub.read("README.md");
    const retryAt = Date.now() + HOUR;
    await setState(stub, { failures: "7", retry_at: `${retryAt}`, lifecycle_after: "0" });
    // As in lifecycle.test.ts: an index that can't reach the head.
    await rows(stub, "UPDATE state SET value = 'outro' WHERE key = 'index_commit'");
    await rows(stub, "DROP TABLE versions");
    const github = counted(backend);
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    await runDurableObjectAlarm(stub);
    quiet.mockRestore();
    expect(github.calls).toBe(0);
    expect(await stateOf(stub, "lifecycle_after")).toBe("0");
    expect(await stateOf(stub, "failures")).toBe("7");
    expect(await stateOf(stub, "retry_at")).toBe(`${retryAt}`);
    const at = (await alarmAt(stub)) ?? 0;
    expect(at).toBeGreaterThan(Date.now() + 14 * MINUTE);
    expect(at).toBeLessThanOrEqual(Date.now() + 15 * MINUTE);
  });

  it("S3. wake() makes the next alarm try GitHub, even when the routine is due", async () => {
    const backend = vaultWith();
    const stub = vault("schedule-wake");
    await stub.read("README.md");
    await stub.write("alfa", [{ path: "memory/notes/a.md", content: "# A" }], "x");
    await setState(stub, {
      failures: "3",
      retry_at: `${Date.now() + HOUR}`,
      lifecycle_after: "0",
    });
    await stub.wake();
    expect(await stateOf(stub, "retry_at")).toBe("0");
    // The runtime fires the alarm due now first, a second or five later, and `setup.ts` puts it an
    // hour later: the test waits for that, so that its own run is the one that counts.
    await vi.waitFor(async () => expect(await alarmAt(stub)).toBeGreaterThan(Date.now()), {
      timeout: 10_000,
    });
    // Without the line of `wake()` that clears `retry_at`, this alarm takes the local path, and
    // the write stays in the queue.
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(backend.files()["memory/notes/a.md"]).toBe("# A");
    expect(await stateOf(stub, "failures")).toBe("0");
  });

  it("S4. runs the daily routine on a failed round when it is due", async () => {
    const backend = vaultWith();
    const stub = vault("schedule-failed-round");
    await stub.read("README.md");
    await stub.write("alfa", [{ path: "memory/notes/a.md", content: "# A" }], "x");
    backend.commit = async () => {
      throw new Error("GitHub commit answered 503");
    };
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    await runDurableObjectAlarm(stub);
    quiet.mockRestore();
    expect(await stateOf(stub, "failures")).toBe("1");
    const after = Number(await stateOf(stub, "lifecycle_after"));
    expect(after).toBeGreaterThan(Date.now() + 23 * HOUR);
    expect(await alarmAt(stub)).toBe(Number(await stateOf(stub, "retry_at")));
  });
});
