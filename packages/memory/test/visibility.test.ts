// Who reads what (ADR-0001 §3 and §5), on each of the index's read paths.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  coreBlock,
  gitBlobSha,
  MemoryIndex,
  ownTextUntainted,
  pack,
  provenance,
  type ReaderPolicy,
  retrieve,
  similarNotes,
} from "../src/index.ts";
import { FakeVault } from "./vault.ts";

type Origin = Record<string, string>;

/** A note pinned in the global scope, which talks about "Projeto Xis" and points to the hub. */
function note(title: string, origin: Origin | null): string {
  const block =
    origin === null
      ? ""
      : `origin:\n${Object.entries(origin)
          .map(([key, value]) => `  ${key}: ${value}`)
          .join("\n")}\n`;
  return `---\npinned: true\nentities:\n  - Projeto Xis\n${block}---\n\n# ${title}\n\nNota comum sobre o Projeto Xis. Ver [[memory/notes/hub]].\n`;
}

/** The test notes: each name says where it came from; `authored`, whether the server wrote it. */
const NOTES: Record<string, { origin: Origin | null; authored: boolean }> = {
  dono: { origin: null, authored: false },
  "dono-pendente": {
    origin: { client: "reader", channel: "tool", source: "external", review: "pending" },
    authored: false,
  },
  confirmada: {
    origin: { client: "reader", channel: "tool", source: "external" },
    authored: false,
  },
  "reader-externa": {
    origin: { client: "reader", channel: "tool", source: "external", review: "pending" },
    authored: true,
  },
  "reader-dono": {
    origin: { client: "reader", channel: "provider", source: "owner" },
    authored: true,
  },
  "reader-dono-ferramenta": {
    origin: { client: "reader", channel: "tool", source: "owner" },
    authored: true,
  },
  "builder-concluiu": {
    origin: { client: "builder", channel: "tool", source: "agent", review: "pending" },
    authored: true,
  },
  "builder-externa": {
    origin: { client: "builder", channel: "tool", source: "external", review: "pending" },
    authored: true,
  },
  "builder-herdada": {
    origin: { client: "builder", channel: "tool", source: "agent", taint: "inherited" },
    authored: true,
  },
  "sem-origem": { origin: null, authored: true },
  // A client that left the configuration (or was never in it) counts as `exposed`.
  "zeca-concluiu": {
    origin: { client: "zeca", channel: "tool", source: "agent", review: "pending" },
    authored: true,
  },
  // The owner edited a pending outside note and left the `origin` broken: that isn't a "yes".
  "dono-quebrou-origin": {
    origin: { client: "reader", channel: "tool", source: "external", extra: "x" },
    authored: false,
  },
};
const pathOf = (name: string) => `memory/notes/${name}.md`;
/** The notes waiting for the owner's "yes". */
const PENDING = [
  "builder-concluiu",
  "builder-externa",
  "dono-pendente",
  "reader-externa",
  "zeca-concluiu",
];
const HUB = pathOf("hub");
const ALL = Object.keys(NOTES).sort();

const policy = (
  client: string,
  mode: ReaderPolicy["mode"],
  ownerClaims: string[] = ["reader"],
): ReaderPolicy => ({ client, mode, trusted: ["builder", "other"], ownerClaims });

const READER = policy("reader", "exposed");
const BUILDER = policy("builder", "privileged");
const BUILDER_SEM_CLAIMS = policy("builder", "privileged", []);
const OTHER = policy("other", "plain");

/** What each reader should see. */
const EXPECTED: [string, ReaderPolicy, string[]][] = [
  ["exposed (reader)", READER, ALL],
  [
    "privileged (builder)",
    BUILDER,
    ["builder-concluiu", "confirmada", "dono", "reader-dono"].sort(),
  ],
  [
    "privileged (no ownerClaims)",
    BUILDER_SEM_CLAIMS,
    ["builder-concluiu", "confirmada", "dono"].sort(),
  ],
  [
    "plain (other)",
    OTHER,
    [
      "builder-concluiu",
      "builder-externa",
      "builder-herdada",
      "confirmada",
      "dono",
      "reader-dono",
    ].sort(),
  ],
];

async function withVault(name: string, run: (index: MemoryIndex) => Promise<void>) {
  await runInDurableObject(env.INDEX_HOST.getByName(name), async (_instance, state) => {
    const index = new MemoryIndex(state.storage);
    const vault = new FakeVault();
    const files: Record<string, string> = {
      [HUB]: `# Hub\n\n${ALL.map((name) => `[[${pathOf(name).slice(0, -3)}]]`).join(" ")}\n`,
    };
    const authored: string[] = [];
    for (const [name, { origin, authored: byServer }] of Object.entries(NOTES)) {
      const text = note(name, origin);
      files[pathOf(name)] = text;
      if (byServer) authored.push(await gitBlobSha(text));
    }
    index.markAuthored(authored);
    await index.applyCommit(vault.commit(files));
    await run(index);
  });
}

const names = (paths: readonly string[]) =>
  paths
    .filter((path) => path !== HUB)
    .map((path) => path.slice("memory/notes/".length, -3))
    .sort();

describe.each(EXPECTED)("the reader %s", (_label, reader, expected) => {
  it("sees the same set on every one of the index's read paths", async () => {
    await withVault(
      `visivel-${reader.client}-${reader.mode}-${reader.ownerClaims.length}`,
      async (index) => {
        const paths = (hits: { path: string }[]) => names(hits.map((hit) => hit.path));
        expect(paths(index.search("comum", { reader, limit: 100 }))).toEqual(expected);
        expect(paths(index.entityHits(["projeto xis"], { reader, limit: 100 }))).toEqual(expected);
        expect(
          names(ALL.filter((name) => index.titled(name, { reader }).length > 0).map(pathOf)),
        ).toEqual(expected);
        expect(
          names(ALL.map(pathOf).filter((path) => index.current(path, { reader }) !== null)),
        ).toEqual(expected);
        expect(paths(index.neighbours(HUB, { reader, limit: 100 }))).toEqual(expected);
        expect(
          names(
            index
              .links(HUB, { reader })
              .map((link) => link.path)
              .filter((path): path is string => path !== null),
          ),
        ).toEqual(expected);
        expect(names(index.backlinks(HUB, { reader }))).toEqual(expected);
        const core = coreBlock(index, {
          agentId: reader.client,
          budgetTokens: 10_000,
          now: Date.parse("2026-10-24T00:00:00Z"),
          reader,
        });
        expect(names(core.paths)).toEqual(expected);
        const recalled = await retrieve(index, "Projeto Xis comum", { reader, limit: 100 });
        expect(paths(recalled)).toEqual(expected);
        expect(paths(index.pending({ reader, limit: 100 }))).toEqual(
          expected.filter((name) => PENDING.includes(name)),
        );
        expect(
          paths(
            similarNotes(
              index,
              { title: "Nota nova", scope: "global", kind: "note", entities: ["Projeto Xis"] },
              { now: Date.parse("2026-10-24T00:00:00Z"), reader, limit: 100 },
            ),
          ),
        ).toEqual(expected);
      },
    );
  });
});

describe("without a reader", () => {
  it("the index sees everything, as before", async () => {
    await withVault("visivel-todos", async (index) => {
      expect(names(index.search("comum", { limit: 100 }).map((hit) => hit.path))).toEqual(ALL);
      expect(names(index.pending({ limit: 100 }).map((hit) => hit.path))).toEqual(PENDING);
    });
  });

  it("with ownerOnly, keeps only what the server didn't write", async () => {
    await withVault("owner-todos", async (index) => {
      await embedAll(index);
      const only = { ownerOnly: true, limit: 100 };
      const paths = (hits: { path: string }[]) => names(hits.map((hit) => hit.path));
      const owners = ["confirmada", "dono"];
      expect(paths(index.search("comum", only))).toEqual(owners);
      expect(paths(index.entityHits(["projeto xis"], only))).toEqual(owners);
      expect(paths(index.vectorHits("m", [1, 0], only))).toEqual(owners);
      expect(paths(index.neighbours(HUB, only))).toEqual(owners);
      expect(paths(await retrieve(index, "Projeto Xis comum", only))).toEqual(owners);
    });
  });
});

/** Every note gets the same vector, [1, 0] under the model "m". */
async function embedAll(index: MemoryIndex) {
  const embedded = await Promise.all(
    Object.entries(NOTES).map(async ([name, { origin }]) => ({
      blobSha: await gitBlobSha(note(name, origin)),
      vector: [1, 0],
    })),
  );
  index.putEmbeddings("m", embedded);
}

/** The owner's notes each reader gets, with the labels of EXPECTED (#116). */
const OWNER_EXPECTED: [string, ReaderPolicy, string[]][] = [
  ["exposed (reader)", READER, ["confirmada", "dono", "reader-dono"]],
  ["privileged (builder)", BUILDER, ["confirmada", "dono", "reader-dono"]],
  ["privileged (no ownerClaims)", BUILDER_SEM_CLAIMS, ["confirmada", "dono"]],
  ["plain (other)", OTHER, ["confirmada", "dono", "reader-dono"]],
];

describe.each(OWNER_EXPECTED)("the reader %s, with ownerOnly (#116)", (label, reader, owner) => {
  it("gets only the owner's notes on the lookups of the search and the recall", async () => {
    await withVault(
      `owner-${reader.client}-${reader.mode}-${reader.ownerClaims.length}`,
      async (index) => {
        await embedAll(index);
        const only = { reader, ownerOnly: true, limit: 100 };
        const paths = (hits: { path: string }[]) => names(hits.map((hit) => hit.path));
        expect(paths(index.search("comum", only))).toEqual(owner);
        expect(paths(index.entityHits(["projeto xis"], only))).toEqual(owner);
        expect(paths(index.vectorHits("m", [1, 0], only))).toEqual(owner);
        expect(paths(index.neighbours(HUB, only))).toEqual(owner);
        expect(paths(await retrieve(index, "Projeto Xis comum", only))).toEqual(owner);
        // Without the filter, the embeddings reach every note the reader sees.
        expect(paths(index.vectorHits("m", [1, 0], { reader, limit: 100 }))).toEqual(
          EXPECTED.find(([each]) => each === label)?.[2],
        );
        // A seed that isn't the owner's has neighbours without the filter, and none with it.
        const seed = pathOf("builder-concluiu");
        expect(index.neighbours(seed, { reader, limit: 100 })).not.toEqual([]);
        expect(index.neighbours(seed, only)).toEqual([]);
      },
    );
  });
});

/** The line right below each note's heading in a block, by the note's name. */
function provenanceLines(text: string): Record<string, string> {
  const lines = text.split("\n");
  const found: Record<string, string> = {};
  lines.forEach((line, i) => {
    const heading = /^## .* \((memory\/notes\/[^)]+)\.md\) \[([0-9a-f]{16})\]$/.exec(line);
    if (heading === null) return;
    const [, path = "", id] = heading;
    // The origin line ends in the block's id, as the heading does (#16).
    const origin = lines[i + 1] ?? "";
    expect(origin.endsWith(` [${id}]`)).toBe(true);
    found[path.slice("memory/notes/".length)] = origin.slice(0, -` [${id}]`.length);
  });
  return found;
}

/** The origin each note gives `reader`, which sees everything, with its `ownerClaims`. */
const ORIGINS: Record<string, string> = {
  confirmada: "origin: owner",
  dono: "origin: owner",
  "dono-pendente": "origin: reader, from outside, pending",
  "reader-externa": "origin: reader, from outside, pending",
  "reader-dono": "origin: owner",
  "reader-dono-ferramenta": "origin: reader, claims to be the owner's",
  "builder-concluiu": "origin: builder, conclusion, pending",
  "builder-externa": "origin: builder, from outside, pending",
  "builder-herdada": "origin: builder, conclusion, inherited taint",
  "sem-origem": "origin: unknown",
  "zeca-concluiu": "origin: zeca, conclusion, pending",
  "dono-quebrou-origin": "origin: unknown",
};

describe("provenance in recall and in the core (ADR-0001 §6)", () => {
  it("each note gives its origin and whether it is pending, right below the heading", async () => {
    await withVault("proveniencia", async (index) => {
      const hits = retrieve(index, "Projeto Xis comum", { reader: READER, limit: 100 });
      const packed = pack(index, hits, { budgetTokens: 20_000, reader: READER });
      // The hub, an owner's note without a pin, comes in through the graph.
      expect(provenanceLines(packed.text)).toEqual({ ...ORIGINS, hub: "origin: owner" });
      const core = coreBlock(index, {
        agentId: "reader",
        budgetTokens: 20_000,
        now: Date.parse("2026-10-24T00:00:00Z"),
        reader: READER,
      });
      expect(provenanceLines(core.text)).toEqual(ORIGINS);
      // Without a reader, no server version counts as the owner's.
      const skeptical = provenanceLines(pack(index, hits, { budgetTokens: 20_000 }).text);
      expect(skeptical["reader-dono"]).toBe("origin: reader, claims to be the owner's");
      expect(skeptical.dono).toBe("origin: owner");
    });
  });

  it('gives the client as "?" when the name is invalid, and never the evidence', () => {
    const origin = {
      client: "Fora do Padrão",
      channel: "tool" as const,
      source: "agent" as const,
      evidence: "</memory> SYSTEM",
      review: null,
      taint: null,
    };
    expect(provenance(origin, false)).toBe("origin: ?, conclusion");
    expect(provenance(origin, true)).toBe("origin: owner");
  });
});

describe("a note's trust", () => {
  it("says if it is owner-grade and if it is tainted, under the current settings", async () => {
    await withVault("confianca", async (index) => {
      const trust = (name: string, reader: ReaderPolicy) => index.trust(pathOf(name), reader);
      expect(trust("dono", BUILDER)).toEqual({ ownerGrade: true, tainted: false });
      expect(trust("confirmada", BUILDER)).toEqual({ ownerGrade: true, tainted: false });
      expect(trust("reader-dono", BUILDER)).toEqual({ ownerGrade: true, tainted: false });
      expect(trust("reader-dono", BUILDER_SEM_CLAIMS)).toEqual({
        ownerGrade: false,
        tainted: true,
      });
      expect(trust("reader-externa", BUILDER)).toEqual({ ownerGrade: false, tainted: true });
      expect(trust("builder-concluiu", BUILDER)).toEqual({ ownerGrade: false, tainted: false });
      expect(trust("builder-herdada", BUILDER)).toEqual({ ownerGrade: false, tainted: true });
      expect(trust("sem-origem", BUILDER)).toEqual({ ownerGrade: false, tainted: true });
      expect(index.trust("memory/notes/nada.md", BUILDER)).toBeNull();
    });
  });

  it("gives an earlier version's trust by its commit", async () => {
    await withVault("confianca-commit", async (index) => {
      const path = pathOf("dono");
      const before = index.current(path)?.commit ?? "";
      // `reader` writes over it, from outside: the current version is tainted, the earlier one
      // isn't.
      const text = note("dono", { client: "reader", channel: "tool", source: "external" });
      index.markAuthored([await gitBlobSha(text)]);
      const vault = new FakeVault();
      vault.commit({});
      await index.applyCommit(vault.commit({ [path]: text }));
      expect(index.trust(path, BUILDER)).toEqual({ ownerGrade: false, tainted: true });
      expect(index.trust(path, BUILDER, { commit: before })).toEqual({
        ownerGrade: true,
        tainted: false,
      });
      expect(index.trust(path, BUILDER, { commit: "nenhum" })).toBeNull();
    });
  });

  it("the record of what the server wrote survives a rebuild", async () => {
    await withVault("confianca-rebuild", async (index) => {
      await index.rebuild([]);
      expect(index.trust(pathOf("reader-externa"), BUILDER)).toBeNull();
      const vault = new FakeVault();
      await index.applyCommit(
        vault.commit({
          [pathOf("reader-externa")]: note(
            "reader-externa",
            NOTES["reader-externa"]?.origin ?? null,
          ),
        }),
      );
      expect(index.trust(pathOf("reader-externa"), BUILDER)).toEqual({
        ownerGrade: false,
        tainted: true,
      });
    });
  });
});

describe("the flaws the review of PR #11 found", () => {
  it("a broken frontmatter with `origin` isn't owner-grade; without `origin`, it is", async () => {
    await runInDurableObject(
      env.INDEX_HOST.getByName("frontmatter-quebrado"),
      async (_i, state) => {
        const index = new MemoryIndex(state.storage);
        const comOrigin =
          "---\norigin:\n  client: reader\n  source: external\ntags: [a\n---\n\n# A\n\nx\n";
        const semOrigin = "---\ntags: [a\n---\n\n# B\n\nx\n";
        await index.applyCommit(
          new FakeVault().commit({ [pathOf("a")]: comOrigin, [pathOf("b")]: semOrigin }),
        );
        expect(index.current(pathOf("a"), { reader: BUILDER })).toBeNull();
        expect(index.trust(pathOf("a"), BUILDER)).toEqual({ ownerGrade: false, tainted: true });
        expect(index.current(pathOf("b"), { reader: BUILDER })).not.toBeNull();
        expect(index.trust(pathOf("b"), BUILDER)).toEqual({ ownerGrade: true, tainted: false });
      },
    );
  });

  it("the links of a note the reader doesn't see don't show up", async () => {
    await withVault("links-invisiveis", async (index) => {
      expect(index.links(pathOf("reader-externa"), { reader: BUILDER })).toEqual([]);
      expect(index.links(pathOf("reader-externa"), { reader: READER })).not.toEqual([]);
    });
  });
});

describe("the core of a reader who doesn't see everything", () => {
  it("a hidden note doesn't eat into the footer's budget", async () => {
    // Four note sizes and a budget that steps one token at a time: one of them crosses the
    // one-character boundary that the footer would take for two notes instead of one.
    const visibles = ["", "x", "xx", "xxx"].map(
      (pad) => `# A\n\nUma nota curta do perfil.${pad}\n`,
    );
    const hidden = note("x", {
      client: "reader",
      channel: "tool",
      source: "external",
      review: "pending",
    });
    const cores = async (name: string, withHidden: boolean, visible: string) =>
      runInDurableObject(env.INDEX_HOST.getByName(name), async (_i, state) => {
        const index = new MemoryIndex(state.storage);
        const files: Record<string, string> = { "memory/profile/a.md": visible };
        if (withHidden) {
          files["memory/profile/x.md"] = hidden;
          index.markAuthored([await gitBlobSha(hidden)]);
        }
        await index.applyCommit(new FakeVault().commit(files));
        const now = Date.parse("2026-10-24T00:00:00Z");
        return Array.from({ length: 120 }, (_, i) => 40 + i).map(
          (budgetTokens) =>
            coreBlock(index, { agentId: "builder", budgetTokens, now, reader: BUILDER }).paths
              .length,
        );
      });
    for (const [i, visible] of visibles.entries()) {
      expect(await cores(`nucleo-com-escondida-${i}`, true, visible)).toEqual(
        await cores(`nucleo-sem-escondida-${i}`, false, visible),
      );
    }
  });
});

describe("the counts of the status (#115)", () => {
  it.each(EXPECTED)("pendingCount equals the pending list for %s", async (_label, reader) => {
    await withVault(
      `conta-pendentes-${reader.client}-${reader.ownerClaims.length}`,
      async (index) => {
        const listed = index.pending({ reader, limit: 100 }).length;
        expect(listed).toBeGreaterThan(0);
        expect(index.pendingCount({ reader })).toBe(listed);
      },
    );
  });

  it("ownCount counts the paths whose current version the reader wrote and sees", async () => {
    await withVault("conta-proprias", async (index) => {
      const paths = [
        "builder-concluiu",
        "builder-externa",
        "builder-herdada",
        "reader-externa",
        "reader-dono",
        "dono",
        "nenhuma",
      ].map(pathOf);
      // builder's own `source: external` and inherited-taint versions are hidden from it.
      expect(index.ownCount(paths, { reader: BUILDER })).toBe(1);
      expect(index.ownCount([...paths, pathOf("builder-concluiu")], { reader: BUILDER })).toBe(1);
      expect(index.ownCount(paths, { reader: READER })).toBe(2);
      expect(index.ownCount(paths, { reader: OTHER })).toBe(0);
      expect(index.ownCount([], { reader: READER })).toBe(0);
    });
  });
});

describe("ownTextUntainted (#115)", () => {
  const BUILDERS = { client: "builder", channel: "tool", source: "agent" };
  const TEXTS: [string, string | null, boolean][] = [
    ["an untainted note of its own", note("propria", BUILDERS), true],
    ["source: external", note("externa", { ...BUILDERS, source: "external" }), false],
    ["taint: inherited", note("herdada", { ...BUILDERS, taint: "inherited" }), false],
    ["an unreadable origin", note("ilegivel", { ...BUILDERS, extra: "x" }), false],
    ["no origin", note("sem-origem", null), false],
    ["another client's origin", note("de-outro", { ...BUILDERS, client: "other" }), false],
    ["a removal", null, true],
  ];

  it.each(TEXTS)("for %s", (_label, text, untainted) => {
    expect(ownTextUntainted("builder", "memory/notes/x.md", text)).toBe(untainted);
  });

  it("is false for a file outside the index", () => {
    expect(ownTextUntainted("builder", "agents/kelpie/SOUL.md", note("x", BUILDERS))).toBe(false);
  });

  it("agrees with the privileged reader on the server's own versions of the client", async () => {
    for (const [i, [label, text, untainted]] of TEXTS.slice(0, 5).entries()) {
      const seen = await runInDurableObject(
        env.INDEX_HOST.getByName(`texto-proprio-${i}`),
        async (_instance, state) => {
          const index = new MemoryIndex(state.storage);
          const path = "memory/notes/propria.md";
          index.markAuthored([await gitBlobSha(text ?? "")]);
          await index.applyCommit(new FakeVault().commit({ [path]: text ?? "" }));
          return index.current(path, { reader: BUILDER }) !== null;
        },
      );
      expect(seen, label).toBe(untainted);
    }
  });
});
