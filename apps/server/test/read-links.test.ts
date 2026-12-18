// A read's links (#171): a body link, an embed or a source to a note whose validity ended is left
// out, as recall and search leave the note out; a `contradicts` stays, and the note still reads by
// its path.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tool, useAccess, v1, vaultWith } from "./access.ts";

const ENDED = (title: string, body: string) =>
  `---\nkind: note\nvalid_from: 2030-01-01\ninvalid_at: 2030-01-09\n---\n\n# ${title}\n\n${body}\n`;

beforeEach(async () => {
  await useAccess();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.parse("2030-01-10T12:00:00Z"));
  vaultWith({
    "memory/notes/a.md":
      '---\nkind: note\nsources: ["[[e]]"]\nrelations:\n  contradicts: ["[[f]]"]\n---\n\n# A\n\nSee [[b]], [[c]] and [[d]].\n',
    "memory/notes/b.md": "---\nkind: note\n---\n\n# B\n\nStill true.\n",
    "memory/notes/c.md": ENDED("C", "No longer true."),
    "memory/notes/d.md":
      "---\nkind: note\nvalid_from: 2030-01-01\ninvalid_at: 2030-01-11\n---\n\n# D\n\nTrue until tomorrow.\n",
    "memory/notes/e.md": ENDED("E", "An ended source."),
    "memory/notes/f.md": ENDED("F", "An ended contradiction."),
  });
});

afterEach(() => {
  vi.useRealTimers();
});

/** The paths of the page's `Links:` block, in order. */
function listed(text: string): string[] {
  const block = text.split("Links:\n")[1]?.split("\n\n")[0] ?? "";
  return [...block.matchAll(/\((memory\/notes\/[a-f]\.md)\)/g)].map((match) => match[1] as string);
}

describe("a read's links (#171)", () => {
  it("a read leaves out body links and sources to notes that ended", async () => {
    const read = await v1("reader", "read", { path: "memory/notes/a.md" });
    expect(read.body.ok).toBe(true);
    // The index's order: the `contradicts` to f, then the body links to b and d.
    expect(listed(read.body.text as string)).toEqual([
      "memory/notes/f.md",
      "memory/notes/b.md",
      "memory/notes/d.md",
    ]);
    const tooled = await tool("reader", "memory_read", { path: "memory/notes/a.md" });
    expect(listed(tooled.text)).toEqual([
      "memory/notes/f.md",
      "memory/notes/b.md",
      "memory/notes/d.md",
    ]);
    // The instant d ends, it goes too.
    vi.setSystemTime(Date.parse("2030-01-11T00:00:00Z"));
    const later = await v1("reader", "read", { path: "memory/notes/a.md" });
    expect(listed(later.body.text as string)).toEqual(["memory/notes/f.md", "memory/notes/b.md"]);
  });

  it("an ended note still reads by its path", async () => {
    const read = await v1("reader", "read", { path: "memory/notes/c.md" });
    expect(read.body.ok).toBe(true);
    expect(read.body.text).toContain("No longer true.");
  });
});
