import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  foldKey,
  gitBlobSha,
  gitBlobShaSync,
  type IndexDump,
  MemoryIndex,
  type MemoryInput,
  memoryPath,
  REBUILD_STEP_BYTES,
  REBUILD_STEP_FILES,
  type ReaderPolicy,
  rebuildBatch,
  SCHEMA_VERSION,
  writeMemory,
} from "../src/index.ts";
import { FakeVault } from "./vault.ts";

const PRIVILEGED: ReaderPolicy = {
  client: "builder",
  mode: "privileged",
  trusted: ["builder", "other"],
  ownerClaims: [],
};
const EXPOSED: ReaderPolicy = {
  client: "reader",
  mode: "exposed",
  trusted: ["builder", "other"],
  ownerClaims: [],
};

/** Runs a test against a fresh index in its own Durable Object. */
async function withIndex(
  name: string,
  run: (index: MemoryIndex, storage: DurableObjectStorage) => Promise<void>,
) {
  await runInDurableObject(env.INDEX_HOST.getByName(name), async (_instance, state) => {
    await run(new MemoryIndex(state.storage), state.storage);
  });
}

const ANA: MemoryInput = {
  scope: "global",
  kind: "person",
  title: "Ana Souza",
  body: "Irmã do owner. Mora em [[Lisboa]], trabalha com design.",
  level: "explicit",
  confidence: 0.9,
  entities: ["Ana Souza", "Lisboa"],
};
const ANA_PATH = memoryPath("global", "person", "Ana Souza");

describe("schema", () => {
  it("is created once, and an index from another schema version starts over", async () => {
    await withIndex("schema", async (_index, storage) => {
      const tables = storage.sql
        .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
        .toArray()
        .map((row) => row.name);
      expect(tables).toEqual(
        expect.arrayContaining([
          "commits",
          "embeddings",
          "entities",
          "links",
          "meta",
          "versions",
          "versions_fts",
        ]),
      );
      // Opening it again keeps what is there.
      storage.sql.exec(
        "INSERT INTO commits (sha, seq, committed_at, recorded_at) VALUES ('x', 1, 0, 0)",
      );
      storage.sql.exec("INSERT INTO embeddings VALUES ('b', 'm', 1, ?)", new ArrayBuffer(4));
      expect(new MemoryIndex(storage).lastCommit()).toEqual({ sha: "x", committedAt: 0 });
      // Another schema: the derived rows go, so the caller replays the vault from the start.
      storage.sql.exec("UPDATE meta SET value = '0' WHERE key = 'schema_version'");
      expect(new MemoryIndex(storage).lastCommit()).toBeNull();
      expect(
        storage.sql
          .exec<{ value: string }>("SELECT value FROM meta WHERE key = 'schema_version'")
          .one().value,
      ).toBe(`${SCHEMA_VERSION}`);
      expect(storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM embeddings").one().n).toBe(
        1,
      );
    });
  });
});

describe("versions", () => {
  it("a superseding version keeps only the current text in the file and the old one in the index", async () => {
    await withIndex("supersede", async (index) => {
      const vault = new FakeVault();
      const v1 = await writeMemory(ANA, { at: "2026-10-01T01:00:00Z" });
      const c1 = vault.commit({ [ANA_PATH]: v1.text });
      await index.applyCommit(c1);
      const v2 = await writeMemory(
        {
          ...ANA,
          body: "Irmã do owner. Mudou-se para o [[Porto]] em outubro.",
          entities: ["Ana Souza", "Porto"],
        },
        { at: "2026-10-01T02:00:00Z", existing: v1.text },
      );
      const c2 = vault.commit({ [ANA_PATH]: v2.text });
      await index.applyCommit(c2);

      // The file holds the current version only.
      expect(vault.files.get(ANA_PATH)).toBe(v2.text);
      expect(vault.files.get(ANA_PATH)).not.toContain("Lisboa");

      // The index holds both, chained, each with its commit.
      const [old, current] = index.history(ANA_PATH);
      expect(old).toMatchObject({
        commit: c1.sha,
        current: false,
        supersedes: null,
        recordedAt: c1.committedAt,
        replacedAt: c2.committedAt,
        replacedBy: c2.sha,
        id: v1.id,
      });
      expect(old?.body).toContain("Lisboa");
      expect(current).toMatchObject({
        commit: c2.sha,
        current: true,
        supersedes: c1.sha,
        replacedAt: null,
        id: v1.id,
      });
      expect(index.current(ANA_PATH)?.commit).toBe(c2.sha);

      // "Current only" by default; "as of" reaches the superseded version.
      expect(index.search("Lisboa")).toEqual([]);
      expect(index.search("Lisboa", { asOf: c1.committedAt + 1 })).toEqual([
        {
          path: ANA_PATH,
          commit: c1.sha,
          title: "Ana Souza",
          abstract: null,
          current: false,
          kind: "person",
          tier: "semantic",
          pinned: false,
        },
      ]);
      expect(index.search("Porto").map((hit) => hit.commit)).toEqual([c2.sha]);
      expect(index.versionAt(ANA_PATH, c1.committedAt)?.commit).toBe(c1.sha);
      expect(index.versionAt(ANA_PATH, c2.committedAt)?.commit).toBe(c2.sha);
      expect(index.versionAt(ANA_PATH, c1.committedAt - 1)).toBeNull();
    });
  });

  it("removing a file ends its chain; writing it again continues the chain", async () => {
    await withIndex("remove", async (index) => {
      const vault = new FakeVault();
      const c1 = vault.commit({ "knowledge/ideia.md": "# Ideia\n\nPrimeira." });
      const c2 = vault.commit({ "knowledge/ideia.md": null });
      const c3 = vault.commit({ "knowledge/ideia.md": "# Ideia\n\nDe volta." });
      await index.applyCommit(c1);
      expect(await index.applyCommit(c2)).toEqual({
        applied: true,
        written: [],
        removed: ["knowledge/ideia.md"],
      });
      expect(index.current("knowledge/ideia.md")).toBeNull();
      expect(index.search("Primeira")).toEqual([]);
      await index.applyCommit(c3);
      expect(
        index
          .history("knowledge/ideia.md")
          .map((v) => [v.commit, v.supersedes, v.replacedBy, v.current]),
      ).toEqual([
        [c1.sha, null, c2.sha, false],
        [c3.sha, c1.sha, null, true],
      ]);
    });
  });

  it("skips replays, unchanged content and files outside the index", async () => {
    await withIndex("idempotent", async (index) => {
      const vault = new FakeVault();
      const c1 = vault.commit({ "memory/notes/a.md": "# A\n\nx" });
      expect((await index.applyCommit(c1)).written).toEqual(["memory/notes/a.md"]);
      expect(await index.applyCommit(c1)).toEqual({ applied: false, written: [], removed: [] });
      const c2 = vault.commit({
        "memory/notes/a.md": "# A\n\nx",
        "agents/kelpie/SOUL.md": "# Persona",
        "skills/x/SKILL.md": "# Skill",
        "memory/notes/photo.png": "binary",
      });
      expect(await index.applyCommit(c2)).toEqual({ applied: true, written: [], removed: [] });
      expect(index.history("memory/notes/a.md")).toHaveLength(1);
      expect(index.dump().versions.map((v) => v.path)).toEqual(["memory/notes/a.md"]);
      expect(index.lastCommit()).toEqual({ sha: c2.sha, committedAt: c2.committedAt });
    });
  });

  it("indexes what the note says: fields, entities and warnings", async () => {
    await withIndex("fields", async (index) => {
      const vault = new FakeVault();
      const written = await writeMemory(
        {
          ...ANA,
          validFrom: "2026-01-01",
          invalidAt: "2026-10-15",
          pinned: true,
          abstract: "A irmã.",
        },
        { at: "2026-10-01T01:00:00Z" },
      );
      await index.applyCommit(vault.commit({ [ANA_PATH]: written.text }));
      expect(index.current(ANA_PATH)).toMatchObject({
        id: written.id,
        scope: "global",
        kind: "person",
        tier: "semantic",
        level: "explicit",
        confidence: 0.9,
        evergreen: false,
        pinned: true,
        validFrom: Date.parse("2026-01-01T00:00:00Z"),
        invalidAt: Date.parse("2026-10-15T00:00:00Z"),
        title: "Ana Souza",
        abstract: "A irmã.",
        warnings: [],
      });
      expect(index.dump().entities).toEqual([
        {
          path: ANA_PATH,
          commit: index.current(ANA_PATH)?.commit,
          key: "ana souza",
          name: "Ana Souza",
        },
        { path: ANA_PATH, commit: index.current(ANA_PATH)?.commit, key: "lisboa", name: "Lisboa" },
      ]);
    });
  });
});

describe("ordering", () => {
  it("applies concurrent commits one at a time, in call order", async () => {
    await withIndex("concurrent", async (index) => {
      const vault = new FakeVault();
      const c1 = vault.commit({ "memory/notes/p.md": "# P\n\none" });
      const c2 = vault.commit({ "memory/notes/p.md": "# P\n\ntwo" });
      const c3 = vault.commit({ "memory/notes/p.md": null });
      await index.applyCommit(c1);
      // c3 has nothing to hash, so without serialization it would overtake c2.
      await Promise.all([index.applyCommit(c2), index.applyCommit(c3)]);
      expect(index.current("memory/notes/p.md")).toBeNull();
      expect(index.dump().commits.map((c) => c.sha)).toEqual([c1.sha, c2.sha, c3.sha]);
    });
  });

  it("finishes a rebuild before a commit that arrives during it", async () => {
    await withIndex("rebuild-race", async (index) => {
      const vault = new FakeVault();
      const c1 = vault.commit({ "memory/notes/a.md": "# A" });
      const c2 = vault.commit({ "memory/notes/b.md": "# B" });
      const c3 = vault.commit({ "memory/notes/a.md": null });
      await Promise.all([index.rebuild([c1, c2]), index.applyCommit(c3)]);
      expect(index.dump().commits.map((c) => c.sha)).toEqual([c1.sha, c2.sha, c3.sha]);
      expect(index.current("memory/notes/a.md")).toBeNull();
      expect(index.lastCommit()?.sha).toBe(c3.sha);
    });
  });

  it("keeps ingestion time moving forward when commit times don't", async () => {
    await withIndex("clock", async (index) => {
      const at = (sha: string, committedAt: number, changes: Record<string, string | null>) =>
        index.applyCommit({
          sha,
          committedAt,
          changes: Object.entries(changes).map(([path, content]) => ({ path, content })),
        });
      await at("c1", 10_000, { "memory/notes/p.md": "# P\n\nalpha" });
      await at("c2", 30_000, { "memory/notes/p.md": null });
      await at("c3", 20_000, { "memory/notes/p.md": "# P\n\nalpha again" });
      expect(index.current("memory/notes/p.md")?.recordedAt).toBe(30_001);
      expect(index.versionAt("memory/notes/p.md", 25_000)?.commit).toBe("c1");
      // p.md was removed at c2: its version from before stays out of the past (#110).
      expect(index.search("alpha", { asOf: 25_000 })).toEqual([]);
      // Two commits in the same millisecond: the first stays visible at its own time.
      await at("c4", 40_000, { "memory/notes/q.md": "# Q\n\nbeta" });
      await at("c5", 40_000, { "memory/notes/q.md": "# Q\n\ngamma" });
      expect(index.versionAt("memory/notes/q.md", 40_000)?.commit).toBe("c4");
      expect(index.versionAt("memory/notes/q.md", 40_001)?.commit).toBe("c5");
    });
  });

  it("leaves a path removed since out of the past, reads the version held then, and starts the history at the first commit and at each rebuild (#110)", async () => {
    await withIndex("past", async (index, storage) => {
      const at = (sha: string, committedAt: number, changes: Record<string, string | null>) =>
        index.applyCommit({
          sha,
          committedAt,
          changes: Object.entries(changes).map(([path, content]) => ({ path, content })),
        });
      expect(index.historyFrom()).toBeNull();
      await at("c1", 10_000, {
        "memory/notes/a.md": "# A\n\nalpha one",
        "memory/notes/b.md": "# B\n\nalpha bee",
      });
      await at("c2", 20_000, { "memory/notes/a.md": "# A\n\nalpha two" });
      await at("c3", 30_000, { "memory/notes/b.md": null });
      await at("c4", 40_000, { "memory/notes/b.md": "# B\n\nalpha again" });
      expect(index.historyFrom()).toBe(10_000);
      expect(index.search("alpha", { asOf: 15_000 }).map((hit) => [hit.path, hit.commit])).toEqual([
        ["memory/notes/a.md", "c1"],
      ]);
      expect(index.heldAt("memory/notes/a.md", 15_000)?.commit).toBe("c1");
      expect(index.heldAt("memory/notes/a.md", 25_000)?.commit).toBe("c2");
      expect(index.heldAt("memory/notes/a.md", 5_000)).toBeNull();
      // b.md was removed at c3: its version from before stays out, though a new one took the path.
      expect(index.versionAt("memory/notes/b.md", 15_000)?.commit).toBe("c1");
      expect(index.heldAt("memory/notes/b.md", 15_000)).toBeNull();
      expect(index.heldAt("memory/notes/b.md", 45_000)?.commit).toBe("c4");
      expect(
        index
          .search("alpha", { asOf: 45_000 })
          .map((hit) => hit.commit)
          .sort(),
      ).toEqual(["c2", "c4"]);
      // An index from before #110 has no row: its next commit starts the history.
      storage.sql.exec("DELETE FROM meta WHERE key = 'history_from'");
      await at("c5", 50_000, { "memory/notes/c.md": "# C\n\nalpha cee" });
      expect(index.historyFrom()).toBe(50_000);
      // The steps stand in for the server's, which carry Date.now(): the history starts at the rebuild's end.
      await index.rebuild([
        {
          sha: "r1",
          committedAt: 60_000,
          changes: [{ path: "memory/notes/a.md", content: "# A\n\nalpha" }],
        },
        {
          sha: "r2",
          committedAt: 70_000,
          changes: [{ path: "memory/notes/b.md", content: "# B\n\nalpha" }],
        },
      ]);
      expect(index.historyFrom()).toBe(70_000);
      await index.rebuild([]);
      expect(index.historyFrom()).toBeNull();
    });
  });

  it("reads a merged note by its path in the past, and leaves it out of a past search, as now (#110)", async () => {
    await withIndex("past-merged", async (index) => {
      const at = (sha: string, committedAt: number, changes: Record<string, string | null>) =>
        index.applyCommit({
          sha,
          committedAt,
          changes: Object.entries(changes).map(([path, content]) => ({ path, content })),
        });
      await at("c1", 10_000, {
        "memory/notes/nova.md": "# Nova\n\nalpha nova",
        "memory/notes/velha.md":
          "---\nrelations:\n  merged_into:\n    - '[[memory/notes/nova]]'\n---\n\n# Velha\n\nalpha velha\n",
      });
      await at("c2", 20_000, { "memory/notes/nova.md": "# Nova\n\nalpha nova dois" });
      expect(index.heldAt("memory/notes/velha.md", 15_000)?.commit).toBe("c1");
      expect(index.search("alpha", { asOf: 15_000 }).map((hit) => hit.path)).toEqual([
        "memory/notes/nova.md",
      ]);
    });
  });

  it("with ownerOnly, a lookup of the past reads the origin of the version held then (#110)", async () => {
    await withIndex("past-owner-only", async (index) => {
      const at = (sha: string, committedAt: number, changes: Record<string, string | null>) =>
        index.applyCommit({
          sha,
          committedAt,
          changes: Object.entries(changes).map(([path, content]) => ({ path, content })),
        });
      const server =
        "---\norigin:\n  client: builder\n  channel: tool\n  source: agent\n  review: pending\n---\n\n# P\n\nalpha server\n";
      index.markAuthored([await gitBlobSha(server)]);
      await at("c1", 10_000, { "memory/notes/p.md": "# P\n\nalpha owner" });
      await at("c2", 20_000, { "memory/notes/p.md": server });
      await at("c3", 30_000, { "memory/notes/p.md": "# P\n\nalpha owner again" });
      const only = (asOf: number) =>
        index.search("alpha", { ownerOnly: true, asOf }).map((hit) => hit.commit);
      expect(only(15_000)).toEqual(["c1"]);
      // The server wrote c2, so it isn't the owner's, though c1 and c3 are.
      expect(only(25_000)).toEqual([]);
      expect(only(35_000)).toEqual(["c3"]);
      expect(index.search("alpha", { asOf: 25_000 }).map((hit) => hit.commit)).toEqual(["c2"]);
    });
  });

  it("with a reader, a lookup of the past leaves out a path whose current version the reader doesn't see (#110, rule 2)", async () => {
    await withIndex("past-rule-two", async (index) => {
      const at = (sha: string, committedAt: number, changes: Record<string, string | null>) =>
        index.applyCommit({
          sha,
          committedAt,
          changes: Object.entries(changes).map(([path, content]) => ({ path, content })),
        });
      const outside =
        "---\norigin:\n  client: reader\n  channel: tool\n  source: external\n  review: pending\n---\n\n# P\n\nalpha outside\n";
      index.markAuthored([await gitBlobSha(outside)]);
      await at("c1", 10_000, { "memory/notes/p.md": "# P\n\nalpha owner" });
      await at("c2", 20_000, { "memory/notes/p.md": outside });
      expect(index.heldAt("memory/notes/p.md", 15_000, { reader: PRIVILEGED })).toBeNull();
      expect(index.search("alpha", { asOf: 15_000, reader: PRIVILEGED })).toEqual([]);
      expect(index.heldAt("memory/notes/p.md", 15_000, { reader: EXPOSED })?.commit).toBe("c1");
    });
  });

  it("with a reader, a lookup of the past leaves out a version the reader doesn't see (#110, the per-version reader rule)", async () => {
    await withIndex("past-reader-rule", async (index) => {
      const at = (sha: string, committedAt: number, changes: Record<string, string | null>) =>
        index.applyCommit({
          sha,
          committedAt,
          changes: Object.entries(changes).map(([path, content]) => ({ path, content })),
        });
      const outside =
        "---\norigin:\n  client: reader\n  channel: tool\n  source: external\n  review: pending\n---\n\n# P\n\nalpha outside\n";
      index.markAuthored([await gitBlobSha(outside)]);
      await at("c1", 10_000, { "memory/notes/p.md": outside });
      await at("c2", 20_000, { "memory/notes/p.md": "# P\n\nalpha owner" });
      expect(index.heldAt("memory/notes/p.md", 15_000, { reader: PRIVILEGED })).toBeNull();
      expect(index.search("alpha", { asOf: 15_000, reader: PRIVILEGED })).toEqual([]);
      expect(index.heldAt("memory/notes/p.md", 15_000, { reader: EXPOSED })?.commit).toBe("c1");
    });
  });

  it("takes the blob SHA from the caller when it has git's", async () => {
    await withIndex("blob-sha", async (index) => {
      const content = "\u{FEFF}# BOM\n";
      await index.applyCommit({
        sha: "c1",
        committedAt: 1,
        changes: [{ path: "memory/notes/bom.md", content, blobSha: "a".repeat(40) }],
      });
      expect(index.current("memory/notes/bom.md")?.blobSha).toBe("a".repeat(40));
      await index.applyCommit({
        sha: "c2",
        committedAt: 2,
        changes: [{ path: "memory/notes/plain.md", content: "# Plain\n" }],
      });
      // `git hash-object` of "# Plain\n".
      expect(index.current("memory/notes/plain.md")?.blobSha).toBe(
        "adf3919bcec218dd4aabbca517159195c3d04d3f",
      );
    });
  });
});

describe("search", () => {
  it("matches Portuguese with or without accents, and the path's words", async () => {
    await withIndex("search", async (index) => {
      const vault = new FakeVault();
      await index.applyCommit(
        vault.commit({
          "memory/preferences/cafe.md": "# Café\n\nPrefere café sem açúcar, de manhã.",
          "memory/places/sao-joao-del-rei.md": "# Cidade natal\n\nOnde a família passa o Natal.",
          "memory/notes/outra.md": "# Outra\n\nNada a ver.",
        }),
      );
      expect(index.search("acucar").map((hit) => hit.path)).toEqual(["memory/preferences/cafe.md"]);
      expect(index.search("Açúcar no CAFÉ?").map((hit) => hit.path)).toEqual([
        "memory/preferences/cafe.md",
      ]);
      expect(index.search("joão").map((hit) => hit.path)).toEqual([
        "memory/places/sao-joao-del-rei.md",
      ]);
      expect(index.search('" OR * NEAR(').length).toBe(0);
      expect(index.search("")).toEqual([]);
      expect(index.search("natal café", { limit: 1 })).toHaveLength(1);
      expect(index.search("natal café", { limit: -1 })).toHaveLength(1);
      // The path's words are searchable, its extension isn't.
      expect(index.search("md")).toEqual([]);
    });
  });

  it("filters by world time when asked", async () => {
    await withIndex("valid-at", async (index) => {
      const vault = new FakeVault();
      await index.applyCommit(
        vault.commit({
          "memory/commitments/viagem.md":
            "---\nvalid_from: 2026-11-01\ninvalid_at: 2026-11-10\n---\n# Viagem a Lisboa",
          "memory/commitments/consulta.md": "# Consulta em Lisboa",
        }),
      );
      const at = (date: string) =>
        index
          .search("Lisboa", { validAt: Date.parse(date) })
          .map((hit) => hit.path)
          .sort();
      expect(at("2026-10-31T23:59:59Z")).toEqual(["memory/commitments/consulta.md"]);
      expect(at("2026-11-05T00:00:00Z")).toEqual([
        "memory/commitments/consulta.md",
        "memory/commitments/viagem.md",
      ]);
      expect(at("2026-11-10T00:00:00Z")).toEqual(["memory/commitments/consulta.md"]);
    });
  });
});

describe("merged notes (#112)", () => {
  it("are left out of every lookup, and a link to one leads where it went", async () => {
    await withIndex("merged", async (index) => {
      const vault = new FakeVault();
      const ana = await writeMemory(ANA, { at: "2026-10-01T01:00:00Z" });
      const stub = "memory/notes/ana-souza.md";
      const linking = "memory/notes/familia.md";
      await index.applyCommit(
        vault.commit({
          [ANA_PATH]: ana.text,
          [stub]: [
            "---",
            "entities:",
            "  - Ana Souza",
            "relations:",
            "  merged_into:",
            `    - "[[${ANA_PATH.slice(0, -3)}]]"`,
            "---",
            "# Ana Souza",
            "",
            `Merged into [[${ANA_PATH.slice(0, -3)}]]. Ana desenha capas de livros.`,
          ].join("\n"),
          [linking]: "# Família\n\nVer [[memory/notes/ana-souza]].",
          // Outside the scopes below, its mark has no say there.
          "areas/health/notes/terapia.md":
            '---\nrelations:\n  merged_into:\n    - "[[areas/health/notes/sessoes]]"\n---\n# Terapia\n',
          "areas/health/notes/sessoes.md": "# Sessões\n",
          "memory/notes/visita.md": "---\nentities:\n  - Terapia\n---\n# Visita\n",
          // A mark that leads nowhere, to the note itself, to another scope, or by name, hides
          // nothing.
          "memory/notes/sem-destino.md":
            '---\nrelations:\n  merged_into:\n    - "[[memory/notes/nenhum]]"\n---\n# Sem destino\n\nNinguém sabe.\n',
          "memory/notes/eu-mesmo.md":
            '---\nrelations:\n  merged_into:\n    - "[[memory/notes/eu-mesmo]]"\n---\n# Eu mesmo\n\nSó eu.\n',
          "memory/notes/alem.md":
            '---\nrelations:\n  merged_into:\n    - "[[areas/health/notes/sessoes]]"\n---\n# Além\n',
          // Its own name, which namesakes share, in another scope and in its own.
          "memory/notes/sessoes.md":
            '---\nrelations:\n  merged_into:\n    - "[[sessoes]]"\n---\n# Sessões aqui\n',
          "memory/people/sessoes.md": "# Sessões, a pessoa\n",
          // The first mark leads nowhere; the second counts.
          "memory/notes/gama.md": `---\nrelations:\n  merged_into:\n    - "[[memory/notes/aaa]]"\n    - "[[${ANA_PATH.slice(0, -3)}]]"\n---\n# Gama\n`,
          "memory/notes/liga-gama.md": "# Liga\n\nVer [[memory/notes/gama]].",
          // Past the link cap, the mark still counts.
          "memory/notes/muitos-links.md": `---\nrelations:\n  merged_into:\n    - "[[${ANA_PATH.slice(0, -3)}]]"\n---\n# Muitos links\n\n${Array.from({ length: 520 }, (_, i) => `[[n${i}]]`).join(" ")}\n`,
        }),
      );
      const paths = (hits: readonly { path: string }[]) => hits.map((hit) => hit.path);
      expect(paths(index.search("capas de livros"))).toEqual([]);
      expect(paths(index.titled("Ana Souza"))).toEqual([ANA_PATH]);
      expect(paths(index.entityHits(["ana souza"]))).toEqual([ANA_PATH]);
      expect(paths(index.lifecycleNotes())).not.toContain(stub);
      const blob = index.current(stub)?.blobSha ?? "";
      expect(index.embeddingTexts("m").map((item) => item.blobSha)).not.toContain(blob);
      index.putEmbeddings("m", [
        { blobSha: blob, vector: [1, 0] },
        { blobSha: index.current(ANA_PATH)?.blobSha ?? "", vector: [1, 0] },
      ]);
      expect(paths(index.vectorHits("m", [1, 0]))).toEqual([ANA_PATH]);
      expect(index.mergedInto(stub)).toBe(ANA_PATH);
      for (const path of [
        "memory/notes/sem-destino.md",
        "memory/notes/eu-mesmo.md",
        "memory/notes/alem.md",
        "memory/notes/sessoes.md",
      ]) {
        expect(index.mergedInto(path)).toBeNull();
        expect(paths(index.lifecycleNotes())).toContain(path);
      }
      expect(paths(index.search("Ninguém sabe"))).toEqual(["memory/notes/sem-destino.md"]);
      expect(paths(index.titled("Muitos links"))).toEqual([]);
      // A note to read by its path still, and one step away it's the note it went into.
      expect(index.current(stub)?.title).toBe("Ana Souza");
      expect(paths(index.neighbours(linking))).toEqual([ANA_PATH]);
      expect(index.neighbours(stub)).toEqual([]);
      expect(index.mergedInto("memory/notes/gama.md")).toBe(ANA_PATH);
      // The other way: the notes whose mark counts and leads to a note.
      expect(index.mergedFrom(ANA_PATH)).toEqual([
        stub,
        "memory/notes/gama.md",
        "memory/notes/muitos-links.md",
      ]);
      expect(index.mergedFrom("areas/health/notes/sessoes.md")).toEqual([
        "areas/health/notes/terapia.md",
      ]);
      expect(index.mergedFrom("memory/notes/eu-mesmo.md")).toEqual([]);
      expect(paths(index.neighbours("memory/notes/liga-gama.md"))).toEqual([ANA_PATH]);
      expect(paths(index.neighbours("memory/notes/visita.md"))).toEqual([
        "areas/health/notes/sessoes.md",
      ]);
      expect(index.neighbours("memory/notes/visita.md", { scopes: ["global"] })).toEqual([]);
    });
  });
});

describe("links", () => {
  it("resolve as Obsidian does, and backlinks follow them", async () => {
    await withIndex("links", async (index) => {
      const vault = new FakeVault();
      await index.applyCommit(
        vault.commit({
          "memory/people/ana.md":
            "# Ana\n\nMora em [[Lisboa]]; ver [[memory/places/Porto]] e [[Ninguém]].",
          "memory/places/lisboa.md": "# Lisboa",
          "knowledge/viagens/lisboa.md": "# Lisboa (notas)\n\nCom [[ana]] e [[Lisboa]].",
          "memory/places/porto.md": "---\nsources: ['[[ana]]']\n---\n# Porto",
        }),
      );
      expect(index.links("memory/people/ana.md")).toEqual([
        { kind: "link", by: "name", target: "lisboa", path: "memory/places/lisboa.md" },
        { kind: "link", by: "name", target: "ninguém", path: null },
        { kind: "link", by: "path", target: "memory/places/porto", path: "memory/places/porto.md" },
      ]);
      // Two notes are named lisboa: each note's own folder wins, then the shorter path.
      expect(index.resolve("knowledge/viagens/lisboa.md", "name", "lisboa")).toBe(
        "knowledge/viagens/lisboa.md",
      );
      expect(index.resolve("memory/people/ana.md", "name", "lisboa")).toBe(
        "memory/places/lisboa.md",
      );
      expect(index.backlinks("memory/people/ana.md")).toEqual([
        "knowledge/viagens/lisboa.md",
        "memory/places/porto.md",
      ]);
      expect(index.backlinks("memory/places/lisboa.md")).toEqual(["memory/people/ana.md"]);
      expect(index.backlinks("knowledge/viagens/lisboa.md")).toEqual([
        "knowledge/viagens/lisboa.md",
      ]);
    });
  });
});

describe("rebuild", () => {
  /** A vault's life: Kelpie's writes, the owner's edits in Obsidian, removals and a replay. */
  async function live(index: MemoryIndex): Promise<FakeVault> {
    const vault = new FakeVault();
    const apply = async (changes: Record<string, string | null>) =>
      index.applyCommit(vault.commit(changes));
    const v1 = await writeMemory(ANA, { at: "2026-10-01T01:00:00Z" });
    await apply({
      [ANA_PATH]: v1.text,
      "memory/places/lisboa.md":
        "---\naliases: [Lisbon, Olisipo] # the owner's\n---\n# Lisboa\n\nCidade da [[Ana Souza]].",
      "knowledge/receitas.md": "# Receitas\n\nBolo de fubá.",
      "agents/kelpie/SOUL.md": "# Persona",
    });
    const v2 = await writeMemory(
      { ...ANA, body: "Mudou-se para o [[Porto]].", entities: ["Ana Souza", "Porto"] },
      { at: "2026-10-01T02:00:00Z", existing: v1.text },
    );
    await apply({ [ANA_PATH]: v2.text, "memory/places/porto.md": "# Porto" });
    // The owner edits in Obsidian: a comment in the frontmatter, a new note, a removal.
    await apply({
      [ANA_PATH]: v2.text.replace("kind: person\n", "kind: person # checked\n"),
      "areas/work/decisions/fornecedor.md":
        "---\nkind: decision\nconfidence: 2\n---\nFornecedor X.",
      "knowledge/receitas.md": null,
    });
    // A webhook delivered twice, and a commit that changes nothing indexed.
    const last = vault.history.at(-1);
    if (last) await index.applyCommit(last);
    await apply({ "README.md": "# Vault" });
    await apply({ "knowledge/receitas.md": "# Receitas\n\nPão de queijo." });
    return vault;
  }

  it("replaying the vault's history gives the same index", async () => {
    let incremental: IndexDump | undefined;
    let vault: FakeVault | undefined;
    await withIndex("rebuild-live", async (index) => {
      vault = await live(index);
      incremental = index.dump();
    });
    if (!incremental || !vault) throw new Error("setup failed");
    // Ana three times, Lisboa, Porto, the decision, and the recipes twice.
    expect(incremental.versions.length).toBe(8);
    const history = vault.history;
    await withIndex("rebuild-fresh", async (index) => {
      await index.rebuild(history);
      expect(index.dump()).toEqual(incremental);
    });
  });

  it("rebuilding in place gives the same index and keeps only the embeddings still in use", async () => {
    await withIndex("rebuild-in-place", async (index, storage) => {
      const vault = await live(index);
      const before = index.dump();
      storage.sql.exec(
        "INSERT INTO embeddings (blob_sha, model, dims, vector) VALUES (?, ?, ?, ?)",
        before.versions[0]?.blobSha ?? "",
        "bge-m3",
        3,
        new Float32Array([0.5, -1, 2]).buffer,
      );
      // A vector of content no version holds any more, such as text erased from git's history.
      storage.sql.exec(
        "INSERT INTO embeddings (blob_sha, model, dims, vector) VALUES ('gone', 'bge-m3', 1, ?)",
        new ArrayBuffer(4),
      );
      await index.rebuild(vault.history);
      expect(index.dump()).toEqual(before);
      expect(
        storage.sql.exec<{ blob_sha: string }>("SELECT blob_sha FROM embeddings").toArray(),
      ).toEqual([{ blob_sha: before.versions[0]?.blobSha }]);
      const vector = storage.sql
        .exec<{ vector: ArrayBuffer }>("SELECT vector FROM embeddings")
        .one().vector;
      expect(Array.from(new Float32Array(vector))).toEqual([0.5, -1, 2]);
      // The full-text index was rebuilt with the rows: superseded text is found "as of", not now.
      expect(index.search("Lisboa").map((hit) => hit.path)).toEqual(["memory/places/lisboa.md"]);
      expect(
        index.search("design", { asOf: vault.history[0]?.committedAt ?? 0 }).map((hit) => hit.path),
      ).toEqual([ANA_PATH]);
    });
  });

  it("rebuilding from the head alone gives the same current notes", async () => {
    let current: unknown;
    let vault: FakeVault | undefined;
    const strip = (dump: IndexDump) =>
      dump.versions
        .filter((v) => v.current)
        .map(({ commit, supersedes, recordedAt, ...rest }) => rest);
    await withIndex("head-live", async (index) => {
      vault = await live(index);
      current = strip(index.dump());
    });
    if (!vault) throw new Error("setup failed");
    const snapshot = vault.snapshot();
    await withIndex("head-fresh", async (index) => {
      await index.rebuild([snapshot]);
      expect(strip(index.dump())).toEqual(current);
    });
  });
});

describe("the synchronous calls (#84)", () => {
  const POLICY = {
    client: "reader",
    mode: "exposed",
    trusted: ["reader", "other"],
    ownerClaims: ["reader"],
  } as const;
  const SAID = "memory/notes/dito.md";
  /** A note "said by the owner" through the provider, by a client without `ownerClaims`. */
  const said = (body: string) =>
    `---\nkind: note\norigin:\n  client: other\n  channel: provider\n  source: owner\n---\n\n# Dito\n\n${body}\n`;
  const step = (sha: string, content: string | null, path = SAID) => ({
    sha,
    committedAt: Date.parse("2026-12-16T12:00:00Z"),
    changes: [{ path, content }],
  });

  it("applyNow marks the server's blobs before their rows", async () => {
    await withIndex("apply-now-mark", async (index, storage) => {
      const text = said("Marcado.");
      storage.transactionSync(() => index.applyNow(step("a#1", text), [gitBlobShaSync(text)]));
      expect(index.trust(SAID, POLICY)).toEqual({ ownerGrade: false, tainted: false });
    });
    // The case the vault must never produce: the same version, unmarked, counts as the owner's.
    await withIndex("apply-now-unmarked", async (index, storage) => {
      storage.transactionSync(() => index.applyNow(step("a#1", said("Marcado.")), []));
      expect(index.trust(SAID, POLICY)?.ownerGrade).toBe(true);
    });
  });

  it("applyNow skips a step already applied", async () => {
    await withIndex("apply-now-twice", async (index, storage) => {
      const first = storage.transactionSync(() => index.applyNow(step("a#1", said("Um.")), []));
      const again = storage.transactionSync(() => index.applyNow(step("a#1", said("Um.")), []));
      expect(first).toEqual({ applied: true, written: [SAID], removed: [] });
      expect(again).toEqual({ applied: false, written: [], removed: [] });
    });
  });

  it("applyNow inside a transaction that throws leaves no row and no mark", async () => {
    await withIndex("apply-now-rollback", async (index, storage) => {
      const text = said("Desfeito.");
      expect(() =>
        storage.transactionSync(() => {
          index.applyNow(step("a#1", text), [gitBlobShaSync(text)]);
          throw new Error("later in the same transaction");
        }),
      ).toThrow("later in the same transaction");
      expect(index.current(SAID)).toBeNull();
      expect(index.lastCommit()).toBeNull();
      expect(storage.sql.exec("SELECT blob_sha FROM authored_blobs").toArray()).toEqual([]);
    });
  });

  it("rebuildNow keeps the marks, and a replaced version of the same path", async () => {
    await withIndex("rebuild-now", async (index, storage) => {
      const v1 = said("Primeira.");
      const v2 = said("Segunda.");
      storage.transactionSync(() => index.applyNow(step("a#1", v1), [gitBlobShaSync(v1)]));
      storage.transactionSync(() =>
        index.rebuildNow([step("b#1", v1), step("b#2", v2)], [gitBlobShaSync(v2)]),
      );
      const history = index.history(SAID);
      expect(history.map((version) => [version.commit, version.current])).toEqual([
        ["b#1", false],
        ["b#2", true],
      ]);
      // Both blobs stay marked: the old one from before the rebuild, the new one from its call.
      expect(index.trust(SAID, POLICY, { blobSha: gitBlobShaSync(v1) })?.ownerGrade).toBe(false);
      expect(index.trust(SAID, POLICY)?.ownerGrade).toBe(false);
    });
  });

  it("trust with blobSha answers for a replaced version", async () => {
    await withIndex("trust-blob", async (index, storage) => {
      const owners = "---\nkind: note\n---\n\n# Dito\n\nDo dono.\n";
      const agents = said("Do agente.");
      storage.transactionSync(() => index.applyNow(step("a#1", owners), []));
      storage.transactionSync(() => index.applyNow(step("a#2", agents), [gitBlobShaSync(agents)]));
      expect(index.trust(SAID, POLICY)?.ownerGrade).toBe(false);
      expect(index.trust(SAID, POLICY, { blobSha: gitBlobShaSync(owners) })?.ownerGrade).toBe(true);
      expect(index.trust(SAID, POLICY, { blobSha: "0".repeat(40) })).toBeNull();
    });
  });

  it("applyCommit still works for the callers that await it", async () => {
    await withIndex("apply-commit-async", async (index) => {
      const result = await index.applyCommit(step("a#1", said("Antiga.")));
      expect(result.written).toEqual([SAID]);
      expect(index.current(SAID)?.blobSha).toBe(gitBlobShaSync(said("Antiga.")));
    });
  });
});

describe("aliases (#103)", () => {
  /** A note in the vault's format, with the owner's `aliases` and its entities. */
  const file = (title: string, options: { aliases?: string[]; entities?: string[] } = {}) =>
    [
      "---",
      ...(options.aliases ? [`aliases: [${options.aliases.join(", ")}]`] : []),
      ...(options.entities ? [`entities: [${options.entities.join(", ")}]`] : []),
      "---",
      `# ${title}`,
      "",
      `Uma nota sobre ${title}.`,
      "",
    ].join("\n");
  const CELIA = "memory/people/celia-duarte.md";
  const MENTION = "memory/notes/visita.md";

  it("finds a note by its alias, and by its title first", async () => {
    await withIndex("alias-search", async (index) => {
      await index.applyCommit(
        new FakeVault().commit({
          [CELIA]: file("Célia Duarte", { aliases: ["Celinha"] }),
          // A note whose body says the title's words, but isn't titled with them.
          [MENTION]: "# Visita\n\nA Célia Duarte veio jantar.\n",
        }),
      );
      expect(index.search("Celinha").map((hit) => hit.path)).toEqual([CELIA]);
      expect(index.search("Célia Duarte").map((hit) => hit.path)[0]).toBe(CELIA);
      expect(index.current(CELIA)?.aliases).toEqual(["Celinha"]);
      expect(index.current(MENTION)?.aliases).toEqual([]);
    });
  });

  it("makes the aliased note the alias's page in the entity lookup", async () => {
    await withIndex("alias-entity", async (index) => {
      await index.applyCommit(
        new FakeVault().commit({
          [MENTION]: file("Visita", { entities: ["Celinha"] }),
          [CELIA]: file("Célia Duarte", { aliases: ["Celinha"] }),
          // Another note titled with the alias: the name has two pages.
          "memory/people/celinha.md": file("Celinha", { entities: ["Celinha"] }),
          "memory/notes/outra.md": file("Outra", { entities: ["Celinha"] }),
        }),
      );
      const paths = (options = {}) =>
        index.entityHits([foldKey("Celinha")], options).map((hit) => hit.path);
      // Both pages, in path order, before the notes that only mention the name.
      expect(paths()).toEqual([
        CELIA,
        "memory/people/celinha.md",
        "memory/notes/outra.md",
        MENTION,
      ]);
      // Without aliases, the aliased note is no longer found by that name.
      expect(paths({ aliases: false })).toEqual([
        "memory/people/celinha.md",
        "memory/notes/outra.md",
        MENTION,
      ]);
    });
  });

  it("counts a version once per key, for the weight and for the cap", async () => {
    await withIndex("alias-once", async (index) => {
      await index.applyCommit(
        new FakeVault().commit({
          // The same name as an alias and as an entity: one note, one page.
          [CELIA]: file("Célia Duarte", { aliases: ["Celinha"], entities: ["Celinha"] }),
          [MENTION]: file("Visita", { entities: ["Celinha", "Tiradentes"] }),
          "memory/notes/serra.md": file("Serra", { entities: ["Tiradentes"] }),
        }),
      );
      expect(
        index.entityHits([foldKey("Celinha"), foldKey("Tiradentes")]).map((hit) => hit.path),
      ).toEqual([CELIA, MENTION, "memory/notes/serra.md"]);
    });
  });

  it("brings the aliased note as a neighbour of a note that names the alias", async () => {
    await withIndex("alias-neighbours", async (index) => {
      await index.applyCommit(
        new FakeVault().commit({
          [MENTION]: file("Visita", { entities: ["Celinha"] }),
          [CELIA]: file("Célia Duarte", { aliases: ["Celinha"] }),
          "memory/notes/longe.md": file("Longe"),
        }),
      );
      expect(index.neighbours(MENTION).map((hit) => hit.path)).toEqual([CELIA]);
    });
  });

  describe("for every reader mode, finds through an alias exactly what the title finds", () => {
    const origin = (client: string, source: string) =>
      `origin:\n  client: ${client}\n  channel: tool\n  source: ${source}\n  review: pending\n`;
    /** Each note is titled `Titulo <name>`, has the alias `Apelido <name>` and names its title. */
    const NOTES: Record<string, { origin: string; authored: boolean }> = {
      dono: { origin: "", authored: false },
      // Outside content a client brought: tainted, so never for a `privileged` reader.
      externa: { origin: origin("reader", "external"), authored: true },
      agente: { origin: origin("builder", "agent"), authored: true },
      outro: { origin: origin("other", "agent"), authored: true },
    };
    const text = (name: string, block: string) =>
      `---\naliases: [Apelido ${name}]\nentities: [Titulo ${name}]\n${block}---\n\n# Titulo ${name}\n\nTexto.\n`;
    const policy = (client: string, mode: ReaderPolicy["mode"]): ReaderPolicy => ({
      client,
      mode,
      trusted: ["builder", "other"],
      ownerClaims: [],
    });

    it.each([
      ["exposed", policy("reader", "exposed"), ["agente", "dono", "externa", "outro"]],
      ["privileged", policy("builder", "privileged"), ["agente", "dono", "outro"]],
      ["plain", policy("other", "plain"), ["agente", "dono", "outro"]],
    ] as const)("%s", async (mode, reader, expected) => {
      await withIndex(`alias-reader-${mode}`, async (index) => {
        const files: Record<string, string> = {};
        const authored: string[] = [];
        for (const [name, note] of Object.entries(NOTES)) {
          files[`memory/notes/${name}.md`] = text(name, note.origin);
          if (note.authored) authored.push(await gitBlobSha(text(name, note.origin)));
        }
        index.markAuthored(authored);
        await index.applyCommit(new FakeVault().commit(files));
        const found = (lookup: (name: string) => { path: string }[]) =>
          Object.keys(NOTES)
            .filter((name) => lookup(name).some((hit) => hit.path === `memory/notes/${name}.md`))
            .sort();
        const search = (prefix: string) => (name: string) =>
          index.search(`${prefix} ${name}`, { reader, limit: 100 });
        const entity = (prefix: string) => (name: string) =>
          index.entityHits([foldKey(`${prefix} ${name}`)], { reader, limit: 100 });
        expect(found(search("Apelido"))).toEqual(expected);
        expect(found(search("Apelido"))).toEqual(found(search("Titulo")));
        expect(found(entity("Apelido"))).toEqual(expected);
        expect(found(entity("Apelido"))).toEqual(found(entity("Titulo")));
      });
    });
  });
});

describe("the rebuild's mark (#103)", () => {
  const rebuildMark = (storage: DurableObjectStorage) =>
    storage.sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = 'rebuild'").toArray();

  it("is set only when a stored index of another schema starts over", async () => {
    await withIndex("mark-schema", async (index, storage) => {
      // A fresh storage has nothing to rebuild.
      expect(index.rebuilding()).toBe(false);
      expect(new MemoryIndex(storage).rebuilding()).toBe(false);
      await index.applyCommit(new FakeVault().commit({ [ANA_PATH]: "# Ana" }));
      storage.sql.exec("UPDATE meta SET value = '5' WHERE key = 'schema_version'");
      const reopened = new MemoryIndex(storage);
      expect(reopened.rebuilding()).toBe(true);
      expect(rebuildMark(storage)).toEqual([{ value: "1" }]);
      expect(reopened.currentPaths()).toEqual([]);
      // Opening it again at the same schema keeps the mark.
      expect(new MemoryIndex(storage).rebuilding()).toBe(true);
      reopened.finishRebuild();
      expect(reopened.rebuilding()).toBe(false);
      expect(rebuildMark(storage)).toEqual([]);
    });
  });

  it("is deleted by every full rebuild, and set by none", async () => {
    await withIndex("mark-rebuilds", async (index, storage) => {
      const vault = new FakeVault();
      const head = vault.commit({ [ANA_PATH]: "# Ana" });
      const restart = () => {
        storage.sql.exec("UPDATE meta SET value = '5' WHERE key = 'schema_version'");
        return new MemoryIndex(storage);
      };
      let reopened = restart();
      storage.transactionSync(() => reopened.rebuildNow([head], []));
      expect(reopened.rebuilding()).toBe(false);
      reopened = restart();
      await reopened.rebuild([head]);
      expect(reopened.rebuilding()).toBe(false);
      // Without the mark, a rebuild doesn't set it.
      storage.transactionSync(() => reopened.rebuildNow([head], []));
      await reopened.rebuild([head]);
      expect(reopened.rebuilding()).toBe(false);
      expect(index.currentPaths()).toEqual([ANA_PATH]);
    });
  });

  it("rebuildNow of the history gives the incremental index, aliases included", async () => {
    await withIndex("mark-rebuild-now", async (index, storage) => {
      const vault = new FakeVault();
      await index.applyCommit(
        vault.commit({ "memory/places/lisboa.md": "---\naliases: [Olisipo]\n---\n# Lisboa\n" }),
      );
      await index.applyCommit(
        vault.commit({
          "memory/places/lisboa.md": "---\naliases: [Lisbon, Olisipo]\n---\n# Lisboa\n",
          "memory/places/porto.md": "---\naliases: Invicta\n---\n# Porto\n",
        }),
      );
      const before = index.dump();
      expect(before.aliases.map(({ key, name }) => [key, name])).toEqual([
        ["olisipo", "Olisipo"],
        ["lisbon", "Lisbon"],
        ["olisipo", "Olisipo"],
        ["invicta", "Invicta"],
      ]);
      storage.transactionSync(() => index.rebuildNow(vault.history, []));
      expect(index.dump()).toEqual(before);
    });
  });
});

describe("the rebuild in batches (#103)", () => {
  const sized = (bytes: number[]) => bytes.map((size, at) => ({ path: `${at}`, bytes: size }));
  const paths = (files: { path: string }[]) => files.map((file) => file.path);

  it("has the plan's limits", () => {
    expect([REBUILD_STEP_FILES, REBUILD_STEP_BYTES]).toEqual([200, 2_000_000]);
  });

  it("cuts at the file limit and at the byte limit, a limit reached exactly included", () => {
    const limits = { files: 3, bytes: 100 };
    expect(paths(rebuildBatch(sized([1, 1, 1, 1]), limits))).toEqual(["0", "1", "2"]);
    expect(paths(rebuildBatch(sized([40, 40, 40]), limits))).toEqual(["0", "1"]);
    expect(paths(rebuildBatch(sized([40, 60, 1]), limits))).toEqual(["0", "1"]);
    expect(rebuildBatch([], limits)).toEqual([]);
  });

  it("always takes the first file, even one above the byte limit", () => {
    expect(
      paths(
        rebuildBatch(sized([REBUILD_STEP_BYTES + 1, 1]), {
          files: REBUILD_STEP_FILES,
          bytes: REBUILD_STEP_BYTES,
        }),
      ),
    ).toEqual(["0"]);
  });

  it("stopped after two batches, resumes on a new index and ends as one commit", async () => {
    const files: Record<string, string> = {};
    for (let at = 0; at < 8; at += 1) {
      files[`memory/notes/n${at}.md`] =
        `---\naliases: [Apelido ${at}]\nentities: [Assunto ${at % 3}]\n---\n# Nota ${at}\n\nVer [[n${(at + 1) % 8}]].\n`;
    }
    files["agents/kelpie/SOUL.md"] = "# Persona";
    const vault = new FakeVault();
    const whole = vault.commit(files);
    /** What batches make differ: the commit ids, their order and the ingestion times. */
    const strip = (dump: IndexDump) => ({
      versions: dump.versions.map(({ commit, recordedAt, ...rest }) => rest),
      entities: dump.entities.map(({ commit, ...rest }) => rest),
      aliases: dump.aliases.map(({ commit, ...rest }) => rest),
      links: dump.links.map(({ commit, ...rest }) => rest),
    });
    let reference: ReturnType<typeof strip> | undefined;
    await withIndex("batches-one", async (index) => {
      await index.applyCommit(whole);
      reference = strip(index.dump());
    });
    await withIndex("batches-steps", async (_index, storage) => {
      storage.sql.exec("UPDATE meta SET value = '5' WHERE key = 'schema_version'");
      const sorted = Object.entries(files)
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([path, content]) => ({
          path,
          content,
          bytes: new TextEncoder().encode(content).length,
        }));
      /** One step: the next batch of files the index doesn't hold yet. */
      const step = (index: MemoryIndex, at: number) => {
        const held = new Set(index.currentPaths());
        const missing = sorted.filter(({ path }) => !held.has(path) && !path.startsWith("agents/"));
        const batch = rebuildBatch(missing, { files: 3, bytes: REBUILD_STEP_BYTES });
        storage.transactionSync(() =>
          index.applyNow({ sha: `step-${at}`, committedAt: whole.committedAt, changes: batch }, []),
        );
        return batch.length;
      };
      const first = new MemoryIndex(storage);
      expect(first.rebuilding()).toBe(true);
      expect([step(first, 1), step(first, 2)]).toEqual([3, 3]);
      // A restart: nothing is kept in memory, and the index says where it stands.
      const second = new MemoryIndex(storage);
      expect(second.rebuilding()).toBe(true);
      expect(second.currentPaths()).toHaveLength(6);
      expect([step(second, 3), step(second, 4)]).toEqual([2, 0]);
      second.finishRebuild();
      expect(strip(second.dump())).toEqual(reference);
    });
  });
});

describe("pendingCount (#115)", () => {
  it("counts past the pending list's limit of 100", async () => {
    await withIndex("pendentes-101", async (index) => {
      const files: Record<string, string> = {};
      for (let i = 0; i < 101; i += 1) {
        files[`memory/notes/p${i}.md`] =
          `---\norigin:\n  client: builder\n  channel: tool\n  source: agent\n  review: pending\n---\n\n# Pendente ${i}\n\nTexto.\n`;
      }
      files["memory/notes/dono.md"] = "# Do dono\n\nTexto.\n";
      await index.applyCommit(new FakeVault().commit(files));
      expect(index.pending({ limit: 100 })).toHaveLength(100);
      expect(index.pendingCount()).toBe(101);
    });
  });
});

describe("replaced versions (#106)", () => {
  const DAY = 86_400_000;
  const T = Date.parse("2026-12-01T00:00:00Z");
  const PODADO = "memory/notes/podado.md";
  const GUARDADO = "memory/notes/guardado.md";
  const DITO = "memory/notes/dito.md";
  const stepAt = (sha: string, committedAt: number, path: string, content: string | null) => ({
    sha,
    committedAt,
    changes: [{ path, content }],
  });
  const podado = (word: string) =>
    `---\nkind: note\nentities: [Lisboa]\naliases: [Podado antigo]\n---\n\n# Podado\n\nPalavra ${word}. Ver [[Lisboa]].\n`;
  const guardado = (word: string) => `---\nkind: note\n---\n\n# Guardado\n\nPalavra ${word}.\n`;
  /** A note "said by the owner" through the provider, by a client without `ownerClaims`. */
  const said = (body: string) =>
    `---\nkind: note\norigin:\n  client: other\n  channel: provider\n  source: owner\n---\n\n# Dito\n\n${body}\n`;
  const count = (storage: DurableObjectStorage, query: string, ...bindings: SqlStorageValue[]) =>
    Number(storage.sql.exec<{ n: number }>(query, ...bindings).one().n);
  /** The rows of `entities`, `aliases` and `links` whose version is gone, per table. */
  const orphans = (storage: DurableObjectStorage) =>
    ["entities", "aliases", "links"].map((table) =>
      count(
        storage,
        `SELECT count(*) AS n FROM ${table} WHERE version NOT IN (SELECT rowid FROM versions)`,
      ),
    );
  const matches = (storage: DurableObjectStorage, word: string) =>
    count(storage, "SELECT count(*) AS n FROM versions_fts WHERE versions_fts MATCH ?", word);

  it("drops what was replaced before the cutoff, outside the kept paths", async () => {
    await withIndex("prune-replaced", async (index, storage) => {
      const steps = [
        stepAt("a#1", T, PODADO, podado("alfa")),
        stepAt("a#2", T, GUARDADO, guardado("alfa")),
        stepAt("a#3", T + DAY, PODADO, podado("beta")),
        stepAt("a#4", T + DAY, GUARDADO, guardado("beta")),
        stepAt("a#5", T + 2 * DAY, PODADO, podado("gama")),
        stepAt("a#6", T + 3 * DAY, GUARDADO, null),
      ];
      for (const step of steps) storage.transactionSync(() => index.applyNow(step, []));
      const alfa = gitBlobShaSync(podado("alfa"));
      const gama = gitBlobShaSync(podado("gama"));
      index.putEmbeddings("m", [
        { blobSha: alfa, vector: [1, 0] },
        { blobSha: gama, vector: [0, 1] },
      ]);
      expect(index.vectorsOf("m", [alfa, gama]).size).toBe(2);
      const rowid = count(
        storage,
        "SELECT rowid AS n FROM versions WHERE path = ? AND commit_sha = 'a#1'",
        PODADO,
      );
      for (const table of ["entities", "aliases", "links"]) {
        expect(
          count(storage, `SELECT count(*) AS n FROM ${table} WHERE version = ?`, rowid),
        ).toBeGreaterThan(0);
      }
      const pastAlfa = () =>
        index
          .search("alfa", { asOf: T + DAY / 2 })
          .map((hit) => hit.path)
          .sort();
      // guardado.md was removed at a#6: out of the past (#110).
      expect(pastAlfa()).toEqual([PODADO]);
      expect(matches(storage, "alfa")).toBe(2);

      const cutoff = T + DAY + DAY / 2;
      expect(storage.transactionSync(() => index.pruneReplaced(cutoff, [GUARDADO]))).toBe(1);
      expect(index.history(PODADO).map((v) => [v.commit, v.current])).toEqual([
        ["a#3", false],
        ["a#5", true],
      ]);
      expect(orphans(storage)).toEqual([0, 0, 0]);
      expect(index.vectorsOf("m", [alfa]).size).toBe(0);
      expect(index.history(GUARDADO).map((v) => v.commit)).toEqual(["a#2", "a#4"]);
      // podado.md's "alfa" was dropped, and guardado.md was removed (#110).
      expect(pastAlfa()).toEqual([]);
      expect(matches(storage, "alfa")).toBe(1);

      expect(storage.transactionSync(() => index.pruneReplaced(cutoff, [GUARDADO]))).toBe(0);
      expect(index.history(PODADO)).toHaveLength(2);
      expect(index.history(GUARDADO)).toHaveLength(2);
      expect(storage.transactionSync(() => index.pruneReplaced(cutoff, []))).toBe(1);
      // The `beta` of PODADO was replaced at exactly T + 2 days: the cutoff is strict.
      expect(storage.transactionSync(() => index.pruneReplaced(T + 2 * DAY, []))).toBe(0);
      expect(storage.transactionSync(() => index.pruneReplaced(T + 100 * DAY, []))).toBe(2);
      expect(index.history(PODADO).map((v) => [v.commit, v.current])).toEqual([["a#5", true]]);
      expect(index.history(GUARDADO)).toEqual([]);
      expect(index.vectorsOf("m", [gama]).size).toBe(1);
    });
  });

  it("never changes what the report lists", async () => {
    for (const [name, since] of [
      ["prune-report-before", T - DAY],
      ["prune-report-between", T + DAY / 2],
      ["prune-report-after", T + 2 * DAY],
    ] as const) {
      await withIndex(name, async (index, storage) => {
        const text = said("Um.");
        storage.transactionSync(() =>
          index.applyNow(stepAt("b#1", T, DITO, text), [gitBlobShaSync(text)]),
        );
        storage.transactionSync(() => index.applyNow(stepAt("b#2", T + DAY, DITO, null), []));
        const before = index.ownerClaimsSince(since);
        storage.transactionSync(() => index.pruneReplaced(since, []));
        expect(index.ownerClaimsSince(since)).toEqual(before);
        if (since === T - DAY) {
          // The claim was replaced at T + 1 day, after the cutoff: a drop that ignored it fails here.
          expect(before).toHaveLength(1);
        } else if (since === T + DAY / 2) {
          expect(before).toEqual([]);
          expect(index.history(DITO)).toHaveLength(1);
        } else {
          expect(before).toEqual([]);
          expect(index.history(DITO)).toEqual([]);
        }
      });
    }
  });
});
