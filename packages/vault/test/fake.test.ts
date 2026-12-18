import { describe, expect, it, vi } from "vitest";
import { FakeVaultBackend } from "../src/fake.ts";
import { gitBlobSha, MARKER_PATH, READ_LIMIT } from "../src/index.ts";

async function headOf(fake: FakeVaultBackend): Promise<string> {
  const head = await fake.branchHead("main");
  if (head === null) throw new Error("the fake has a main branch");
  return head;
}

describe("FakeVaultBackend: listing and reading (#173)", () => {
  it("lists and reads only the vault's text, with the marker apart, as a snapshot does", async () => {
    const fake = new FakeVaultBackend({
      "a.md": "# A",
      "b/c.md": "# C",
      ".obsidian/x.md": "hidden",
      "photo.png": "bytes",
      [MARKER_PATH]: "marker",
    });
    const head = await headOf(fake);
    const tree = await fake.tree(head);
    expect(tree).toEqual({
      commit: head,
      entries: [
        { path: "a.md", blobSha: await gitBlobSha("# A") },
        { path: "b/c.md", blobSha: await gitBlobSha("# C") },
      ],
      marker: await gitBlobSha("marker"),
    });
    const files = [
      { path: "a.md", content: "# A", blobSha: await gitBlobSha("# A") },
      { path: "b/c.md", content: "# C", blobSha: await gitBlobSha("# C") },
    ];
    expect(await fake.read(head, tree.entries)).toEqual(files);
    expect(await fake.snapshot(head)).toEqual({ commit: head, files, marker: tree.marker });
    const plain = new FakeVaultBackend({ "a.md": "# A" });
    expect(await plain.tree(await headOf(plain))).not.toHaveProperty("marker");
  });

  it("snapshots in reads of READ_LIMIT", async () => {
    const fake = new FakeVaultBackend(
      Object.fromEntries(
        Array.from({ length: 2 * READ_LIMIT + 1 }, (_, i) => [`n${i}.md`, `${i}`]),
      ),
    );
    const read = vi.spyOn(fake, "read");
    const snapshot = await fake.snapshot(await headOf(fake));
    expect(snapshot.files).toHaveLength(2 * READ_LIMIT + 1);
    expect(read.mock.calls.map(([, entries]) => entries.length)).toEqual([
      READ_LIMIT,
      READ_LIMIT,
      1,
    ]);
  });

  it("refuses more than READ_LIMIT entries, a commit it doesn't have and a path the commit lacks", async () => {
    const fake = new FakeVaultBackend({ "a.md": "# A" });
    const head = await headOf(fake);
    const many = Array.from({ length: READ_LIMIT + 1 }, () => ({ path: "a.md", blobSha: "x" }));
    await expect(fake.read(head, many)).rejects.toThrow(
      `a read takes at most ${READ_LIMIT} entries`,
    );
    await expect(fake.read("f".repeat(40), [{ path: "a.md", blobSha: "x" }])).rejects.toThrow(
      "no commit",
    );
    await expect(fake.read(head, [{ path: "b.md", blobSha: "x" }])).rejects.toThrow("no file");
  });
});

describe("FakeVaultBackend: pruning (#173)", () => {
  it("drops a commit no branch reaches, as GitHub's garbage collection does", async () => {
    const fake = new FakeVaultBackend({ "a.md": "# A" });
    const first = await headOf(fake);
    const second = fake.push({ "a.md": "# A2" });
    expect(() => fake.prune(second)).toThrow("is a branch's head");
    expect(() => fake.prune(first)).toThrow("is another commit's parent");
    const rewritten = fake.forcePush({ "a.md": "# A3" });
    fake.prune(second);
    await expect(fake.read(second, [{ path: "a.md", blobSha: "x" }])).rejects.toThrow("no commit");
    expect(await fake.diff(second, rewritten)).toBe("rewritten");
    // Its parent is no other commit's now, so it goes too.
    fake.prune(first);
    expect(() => fake.prune(first)).toThrow("no commit");
  });
});
