import { describe, expect, it } from "vitest";
import { MAX_ALIASES, readNote, sourceCount } from "../src/index.ts";

const KELPIE_NOTE = `---
id: 3f9a1c2b7d4e5f60
kind: person
scope: global
tier: semantic
level: explicit
confidence: 0.9
sources:
  - "[[2026-10-06-family-chat]]"
  - telegram:-100123/456
entities:
  - Ana Souza
  - " ana  souza "
  - Lisboa
valid_from: 2026-01-01
evergreen: true
abstract: Ana is the owner's sister; she lives in Lisbon.
relations:
  contradicts:
    - "[[memory/people/ana-old]]"
updated: 2026-10-06T12:00:00Z
---

# Ana Souza

Sister. Lives in [[Lisboa]].
`;

describe("readNote", () => {
  it("reads every field Kelpie writes", () => {
    const note = readNote("memory/people/ana-souza.md", KELPIE_NOTE);
    expect(note).toMatchObject({
      scope: "global",
      kind: "person",
      tier: "semantic",
      title: "Ana Souza",
      id: "3f9a1c2b7d4e5f60",
      level: "explicit",
      confidence: 0.9,
      sources: ["[[2026-10-06-family-chat]]", "telegram:-100123/456"],
      entities: [
        { name: "Ana Souza", key: "ana souza" },
        { name: "Lisboa", key: "lisboa" },
      ],
      validFrom: "2026-01-01",
      invalidAt: null,
      evergreen: true,
      pinned: false,
      abstract: "Ana is the owner's sister; she lives in Lisbon.",
      updated: "2026-10-06T12:00:00Z",
      // The frontmatter's links first.
      links: [
        { kind: "contradicts", by: "path", target: "memory/people/ana-old" },
        { kind: "source", by: "name", target: "2026-10-06-family-chat" },
        { kind: "link", by: "name", target: "lisboa" },
      ],
    });
    // The duplicate entity is reported; nothing else is.
    expect(note?.warnings).toEqual([
      "some `entities` were duplicates, invalid or over the limit; dropped",
    ]);
  });

  it("keeps YAML 1.2 types: dates stay strings, and `yes` isn't a boolean", () => {
    const note = readNote(
      "memory/notes/x.md",
      "---\nvalid_from: 2026-10-06\nevergreen: yes\npinned: true\n---\nbody",
    );
    expect(note?.validFrom).toBe("2026-10-06");
    expect(note?.evergreen).toBe(false);
    expect(note?.pinned).toBe(true);
    expect(note?.warnings).toEqual(["`evergreen` is invalid; ignored"]);
  });

  it("indexes the owner's free notes with defaults", () => {
    const note = readNote("knowledge/Receitas da avó.md", "# Bolo de fubá\n\nMilho, ovos.\n");
    expect(note).toMatchObject({
      scope: "global",
      kind: "note",
      tier: "semantic",
      title: "Bolo de fubá",
      id: null,
      level: null,
      confidence: null,
      frontmatter: {},
      warnings: [],
    });
    expect(readNote("knowledge/sem-titulo.md", "text")?.title).toBe("sem-titulo");
  });

  it("never drops a note for bad frontmatter", () => {
    const broken = readNote("memory/notes/x.md", "---\nkind: [unclosed\n---\n# Still here\n");
    expect(broken).toMatchObject({ title: "Still here", frontmatter: {} });
    expect(broken?.warnings).toEqual(["frontmatter isn't valid YAML; ignored"]);

    const duplicate = readNote("memory/notes/x.md", "---\nkind: note\nkind: event\n---\nx");
    expect(duplicate?.warnings).toEqual(["frontmatter isn't valid YAML; ignored"]);

    const aliased = readNote("memory/notes/x.md", "---\na: &x [1, 2]\nb: *x\n---\nx");
    expect(aliased?.warnings).toEqual(["frontmatter uses YAML aliases; ignored"]);

    const list = readNote("memory/notes/x.md", "---\n- a\n- b\n---\nx");
    expect(list?.warnings).toEqual(["frontmatter isn't a map of keys; ignored"]);
  });

  it("lets the folder win over the frontmatter, and says so", () => {
    const note = readNote(
      "areas/work/decisions/vendor.md",
      "---\nkind: person\nscope: global\n---\nx",
    );
    expect(note).toMatchObject({ kind: "decision", scope: "area/work" });
    expect(note?.warnings).toEqual([
      "`kind` says person but the folder says decision; the folder wins",
      "`scope` says global but the path says area/work; the path wins",
    ]);
    expect(readNote("knowledge/x.md", "---\nkind: procedure\n---\nx")?.kind).toBe("procedure");
  });

  it("ignores invalid values one by one", () => {
    const note = readNote(
      "memory/events/x.md",
      [
        "---",
        "confidence: 1.5",
        "level: certain",
        "tier: forever",
        "valid_from: 2026-10-06",
        "invalid_at: 2026-10-01",
        "updated: yesterday",
        "abstract: |",
        "  two",
        "  lines",
        "relations:",
        "  causes: ['[[x]]']",
        "---",
        "x",
      ].join("\n"),
    );
    expect(note).toMatchObject({
      confidence: null,
      level: null,
      tier: "episodic",
      validFrom: "2026-10-06",
      invalidAt: null,
      updated: null,
      abstract: null,
    });
    expect(note?.warnings).toEqual([
      "`invalid_at` isn't after `valid_from`; ignored",
      "`relations` is invalid; ignored",
      "`tier` is invalid; ignored",
      "`level` is invalid; ignored",
      "`confidence` is invalid; ignored",
      "`abstract` is invalid; ignored",
      "`updated` is invalid; ignored",
    ]);
  });

  it("reads where a merged note went (#112)", () => {
    const note = readNote(
      "memory/notes/cafe-2.md",
      [
        "---",
        "relations:",
        "  contradicts:",
        '    - "[[cha]]"',
        "  merged_into:",
        '    - "[[memory/notes/cafe]]"',
        "---",
        "# Café",
        "",
        "Merged into [[memory/notes/cafe]].",
      ].join("\n"),
    );
    expect(note?.links).toContainEqual({
      kind: "merged_into",
      by: "path",
      target: "memory/notes/cafe",
    });
    expect(note?.links).toContainEqual({ kind: "contradicts", by: "name", target: "cha" });
    expect(note?.warnings).toEqual([]);
    // By name, it merges nothing, and the note says so.
    const named = readNote(
      "memory/notes/cafe-3.md",
      '---\nrelations:\n  merged_into:\n    - "[[cafe]]"\n---\n# Café\n',
    );
    expect(named?.warnings).toEqual([
      "`relations.merged_into` names a note by name: name it by its path, or it merges nothing",
    ]);
  });

  it("returns null outside the index", () => {
    expect(readNote("agents/kelpie/SOUL.md", "# Persona")).toBeNull();
  });

  it("drops entities one by one, and rejects impossible dates", () => {
    const many = Array.from({ length: 60 }, (_, i) => `E${i}`);
    const note = readNote(
      "memory/notes/x.md",
      `---\nentities: [${[...many, "x".repeat(300)].join(", ")}]\nvalid_from: 2026-02-30\ninvalid_at: 2026-10-06T24:00:00Z\n---\nx`,
    );
    expect(note?.entities.map((entity) => entity.name)).toEqual(many.slice(0, 10));
    expect(note?.validFrom).toBeNull();
    expect(note?.invalidAt).toBeNull();
  });

  describe("aliases (#103)", () => {
    const read = (yaml: string) => readNote("memory/people/x.md", `---\n${yaml}\n---\n# X\n`);
    const DROPPED = "some `aliases` were duplicates, invalid or over the limit; dropped";
    const names = (yaml: string) => read(yaml)?.aliases.map((alias) => alias.name);

    it("reads a list, folding each name's key", () => {
      const note = read("aliases: [Celinha, Tia Célia]");
      expect(note?.aliases).toEqual([
        { name: "Celinha", key: "celinha" },
        { name: "Tia Célia", key: "tia celia" },
      ]);
      expect(note?.warnings).toEqual([]);
    });

    it("reads one string as a list of one", () => {
      expect(names("aliases: Celinha")).toEqual(["Celinha"]);
      expect(read("aliases: Celinha")?.warnings).toEqual([]);
    });

    it("reads an empty list, or no key, as no aliases, without a warning", () => {
      expect(read("aliases: []")).toMatchObject({ aliases: [], warnings: [] });
      expect(read("kind: person")).toMatchObject({ aliases: [], warnings: [] });
    });

    it("drops a name of 65 characters, with the warning", () => {
      const note = read(`aliases: [Ok, ${"x".repeat(65)}]`);
      expect(note?.aliases.map((alias) => alias.name)).toEqual(["Ok"]);
      expect(note?.warnings).toEqual([DROPPED]);
      expect(names(`aliases: [${"x".repeat(64)}]`)).toEqual(["x".repeat(64)]);
    });

    it("drops an empty name, or one of only spaces, with the warning", () => {
      const note = read('aliases: [Ok, "", "   "]');
      expect(note?.aliases.map((alias) => alias.name)).toEqual(["Ok"]);
      expect(note?.warnings).toEqual([DROPPED]);
      expect(read('aliases: ""')).toMatchObject({ aliases: [], warnings: [DROPPED] });
      expect(names("aliases: [Z]")).toEqual(["Z"]);
    });

    it("drops a name with a control character, with the warning", () => {
      const note = read('aliases: ["Ok", "Be\\u0007ll"]');
      expect(note?.aliases.map((alias) => alias.name)).toEqual(["Ok"]);
      expect(note?.warnings).toEqual([DROPPED]);
    });

    it("drops a duplicate by folded key, with the warning", () => {
      const note = read("aliases: [Célia, celia]");
      expect(note?.aliases.map((alias) => alias.name)).toEqual(["Célia"]);
      expect(note?.warnings).toEqual([DROPPED]);
    });

    it("drops an item that isn't a string, without a warning", () => {
      expect(read("aliases: [Celinha, 42, {a: 1}, null]")).toMatchObject({
        aliases: [{ name: "Celinha", key: "celinha" }],
        warnings: [],
      });
    });

    it("reads only the first 100 items, without a warning for the rest", () => {
      // The 100 copies of A give one name and the warning; B, the 101st, is never read.
      const note = read(
        `aliases: [${[...Array.from({ length: 100 }, () => "A"), "B"].join(", ")}]`,
      );
      expect(note?.aliases.map((alias) => alias.name)).toEqual(["A"]);
      expect(note?.warnings).toEqual([DROPPED]);
    });

    it(`keeps the first ${MAX_ALIASES} of 11 names, with the warning`, () => {
      const eleven = Array.from({ length: 11 }, (_, i) => `N${i}`);
      const note = read(`aliases: [${eleven.join(", ")}]`);
      expect(note?.aliases.map((alias) => alias.name)).toEqual(eleven.slice(0, 10));
      expect(note?.warnings).toEqual([DROPPED]);
    });

    it("ignores a number or a map, with the standard warning", () => {
      for (const yaml of ["aliases: 7", "aliases: {a: b}", "aliases: true"]) {
        expect(read(yaml)).toMatchObject({
          aliases: [],
          warnings: ["`aliases` is invalid; ignored"],
        });
      }
    });

    it("doesn't read the legacy key `alias`, nor warn about it", () => {
      expect(read("alias: Celinha")).toMatchObject({ aliases: [], warnings: [] });
    });

    it("never quotes a dropped name in a warning", () => {
      const note = read(
        `aliases: [Marker-Ok, Marker-Ok, "Marker-\\u0007", ${"Marker".repeat(11)}]`,
      );
      expect(note?.warnings).toEqual([DROPPED]);
      expect(note?.warnings.join("\n")).not.toContain("Marker");
    });
  });

  it("bounds what one note costs to index", () => {
    const long = readNote("memory/notes/x.md", `# Long\n\n${"palavra ".repeat(40_000)}`);
    expect(long?.body.length).toBe(262_144);
    expect(long?.warnings).toEqual([
      "the body is longer than 262,144 characters; only its start is indexed",
    ]);
    const links = Array.from({ length: 600 }, (_, i) => `[[n${i}]]`).join(" ");
    const linked = readNote("memory/notes/y.md", links);
    expect(linked?.links).toHaveLength(500);
    expect(linked?.warnings).toEqual(["more than 500 links; the rest are not indexed"]);
  });

  it("drops keys that could stand in for an object's prototype", () => {
    const note = readNote(
      "memory/notes/x.md",
      "---\n__proto__: {pinned: true}\nconstructor: x\nprototype: y\nkind: note\n---\nx",
    );
    expect(Object.keys(note?.frontmatter ?? {})).toEqual(["kind"]);
    expect(Object.getPrototypeOf(note?.frontmatter)).toBe(Object.prototype);
    expect(note?.warnings).toEqual([
      "`__proto__`, `constructor` and `prototype` are reserved; ignored",
    ]);
  });
});

describe("the sources a note keeps (#170)", () => {
  it("counts the list the note keeps when read, or 0 when the rule drops it", () => {
    const cases: [unknown, number][] = [
      [undefined, 0],
      [["a"], 1],
      [["a", "b"], 2],
      [["a", "a"], 2],
      [["", "x"], 0],
      [[" ", "x"], 0],
      [[1, 2], 0],
      ["a", 0],
      [Array.from({ length: 21 }, (_, i) => `s${i}`), 0],
      [["x".repeat(300)], 1],
      [["x".repeat(301)], 0],
    ];
    for (const [sources, count] of cases) expect(sourceCount(sources)).toBe(count);
  });
});
