import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { type Kind, MemoryIndex, queryWords, retrieve } from "../src/index.ts";
import floor from "./corpus/floor.json";
import { type Language, NOTES } from "./corpus/notes.ts";
import { type About, QUESTIONS } from "./corpus/questions.ts";
import { type Answered, corpusHash, inTop, score, TOP, top5 } from "./corpus/score.ts";
import { corpusVault, generatedNotes } from "./corpus/vault.ts";
import { FakeVault } from "./vault.ts";

const LANGUAGES: readonly Language[] = ["pt", "en"];
const ASKED: Record<About, number> = {
  fact: 14,
  paraphrase: 8,
  update: 6,
  "two-notes": 5,
  procedure: 4,
  "other-language": 3,
  alias: 3,
};

const WRITTEN: Partial<Record<Kind, number>> = {
  person: 7,
  place: 4,
  preference: 4,
  commitment: 3,
  decision: 3,
  procedure: 2,
  event: 1,
  session: 3,
};

/** The day of every search, so an expired commitment is always the same one. */
const NOW = Date.parse("2026-12-01T12:00:00Z");

let paths: ReadonlyMap<string, string>;
let answered: Answered[];
let withoutTop: Answered[];
/** The alias questions, asked of the notes by hand without their aliases. */
let withoutAliases: Answered[];

/** Each question's ranking over the vault, as the search ranks for `builder`. */
async function rankAll(
  host: string,
  files: Record<string, string>,
  questions: readonly { text: string }[],
): Promise<Map<string, string[]>> {
  const rankings = new Map<string, string[]>();
  await runInDurableObject(env.INDEX_HOST.getByName(host), async (_instance, state) => {
    const index = new MemoryIndex(state.storage);
    await index.applyCommit(new FakeVault().commit(files));
    for (const { text } of questions) {
      const hits = retrieve(index, text, {
        limit: 10,
        notExpiredAt: NOW,
        reader: { client: "builder", mode: "privileged", trusted: ["builder"], ownerClaims: [] },
      });
      rankings.set(
        text,
        hits.map(({ path }) => path),
      );
    }
  });
  return rankings;
}

beforeAll(async () => {
  const vault = await corpusVault();
  paths = vault.paths;
  const rankings = await rankAll("search-corpus", vault.files, QUESTIONS);
  const ranking = (question: string) => rankings.get(question) ?? [];
  answered = await score(ranking, paths);
  withoutTop = await score((question) => ranking(question).slice(TOP), paths);
  // The 54 notes by hand alone keep this file within its time; the generated ones add no alias.
  const bare = await corpusVault({ aliases: false, generated: false });
  const aliasQuestions = QUESTIONS.filter(({ about }) => about === "alias");
  const bareRankings = await rankAll("search-corpus-no-aliases", bare.files, aliasQuestions);
  withoutAliases = (await score((question) => bareRankings.get(question) ?? [], bare.paths)).filter(
    ({ id }) => aliasQuestions.some((question) => question.id === id),
  );
}, 30_000);

/** A text's words, without case or accents. */
const wordsOf = (text: string) =>
  text
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u);

describe("the corpus", () => {
  it("has whole labels, with the notes and the questions of each kind", () => {
    const keys = NOTES.map(({ key }) => key);
    expect(new Set(keys).size).toBe(keys.length);
    expect(new Set(QUESTIONS.map(({ id }) => id)).size).toBe(QUESTIONS.length);
    expect(new Set(QUESTIONS.map(({ text }) => text)).size).toBe(QUESTIONS.length);
    const named = QUESTIONS.flatMap(({ answers }) => answers);
    expect(named.filter((key) => !keys.includes(key))).toEqual([]);
    const count = (values: readonly string[]) =>
      Object.fromEntries(
        [...new Set(values)].map((one) => [one, values.filter((value) => value === one).length]),
      );
    for (const language of LANGUAGES) {
      const notes = NOTES.filter((note) => note.language === language);
      const asked = QUESTIONS.filter((question) => question.language === language);
      expect(count(notes.map(({ kind }) => kind))).toEqual(WRITTEN);
      expect(count(asked.map(({ about }) => about))).toEqual(ASKED);
      expect(asked).toHaveLength(floor[language].questions);
    }
  });

  it("asks the paraphrases in other words: at most two are in the note", () => {
    for (const { id, text, answers } of QUESTIONS.filter(({ about }) => about === "paraphrase")) {
      const note = NOTES.find(({ key }) => key === answers[0]);
      const inNote = new Set(
        wordsOf([note?.title, note?.body, ...(note?.entities ?? [])].join(" ")),
      );
      const shared = new Set(
        wordsOf(queryWords(text).join(" ")).filter((word) => inNote.has(word)),
      );
      expect(shared.size, id).toBeLessThanOrEqual(2);
    }
  });

  it("surrounds each person with generated notes that share the first name", () => {
    const generated = generatedNotes().map(({ title, body }) => wordsOf(`${title} ${body}`));
    for (const { key, title } of NOTES.filter(({ kind }) => kind === "person")) {
      const [first = ""] = wordsOf(title);
      const sharing = generated.filter((words) => words.includes(first));
      expect(sharing.length, key).toBeGreaterThanOrEqual(5);
    }
  });

  it("is the one the floor was measured with", async () => {
    expect(await corpusHash()).toBe(floor.corpus);
  });
});

describe("the search over the corpus", () => {
  it.each(LANGUAGES)(
    "answers in the first five as many questions as the floor, in %s",
    (language) => {
      const missed = answered
        .filter((one) => one.language === language && !inTop(one))
        .map(({ id, rank }) => `${id} (${rank ?? "missing"})`);
      const count = top5(answered, language);
      expect(
        count,
        `${language}: ${count} of ${floor[language].questions}; out of the first five: ${missed.join(", ")}`,
      ).toBeGreaterThanOrEqual(floor[language].top5);
    },
  );

  it.each(LANGUAGES)("falls below the floor without its first five results, in %s", (language) => {
    expect(top5(withoutTop, language)).toBeLessThan(floor[language].top5);
  });

  it("answers every alias question in the first five (#103)", () => {
    const alias = answered.filter(({ id }) =>
      QUESTIONS.some((question) => question.id === id && question.about === "alias"),
    );
    expect(alias.map(({ id }) => id)).toEqual([
      "pt-41",
      "pt-42",
      "pt-43",
      "en-41",
      "en-42",
      "en-43",
    ]);
    expect(alias.filter((one) => !inTop(one))).toEqual([]);
  });

  it("answers none of them without the aliases (#103)", () => {
    expect(withoutAliases).toHaveLength(6);
    expect(withoutAliases.filter(inTop)).toEqual([]);
  });
});

describe("the score", () => {
  const only = async (id: string, ranking: readonly string[]) => {
    const all = await score(() => ranking, paths);
    return all.find((one) => one.id === id)?.rank;
  };
  const pathOf = (key: string) => paths.get(key) ?? "";

  it("takes the first of the answers, or the last when the question needs them all", async () => {
    expect(await only("pt-01", ["x.md", pathOf("livia")])).toBe(2);
    expect(await only("pt-29", [pathOf("otavio"), "x.md", pathOf("renata")])).toBe(3);
  });

  it("counts a missing answer as missing, and one past the fifth place as out", async () => {
    expect(await only("pt-01", [])).toBeNull();
    expect(await only("pt-29", [pathOf("otavio")])).toBeNull();
    const late = await score(() => ["1", "2", "3", "4", "5", pathOf("livia")], paths);
    expect(top5(late, "pt")).toBe(0);
  });

  it("refuses a question that names an unknown note", async () => {
    await expect(score(() => [], new Map())).rejects.toThrow("unknown note");
  });
});
