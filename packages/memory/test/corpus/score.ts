// The score of the search corpus: how many questions of each language have their answer in the first
// five results.
//
// floor.json holds the count measured when the corpus was last changed, with no slack: the search is
// deterministic, so a lower count is a worse search. It changes in two cases only:
// - the search got better, and the PR that improved it raises the floor;
// - the corpus changed. `corpus` is the hash of the notes, the generated ones and the questions, so
//   the same PR has to measure again, and says the count before and after. The same goes for what
//   the hash leaves out: the fields vault.ts gives every file, and the options of the search in
//   search-corpus.test.ts.
// Lowering it with the same corpus needs the reason in the PR.
import { type Language, NOTES } from "./notes.ts";
import { QUESTIONS } from "./questions.ts";
import { generatedNotes } from "./vault.ts";

export const TOP = 5;

/** The paths of the notes a search gives for a question, best first. */
export type Ranker = (question: string) => readonly string[] | Promise<readonly string[]>;

export interface Answered {
  id: string;
  language: Language;
  /**
   * The best position, from 1, among the question's answers, or the worst one when it needs them
   * all; null when the answer, or one of those it needs, is missing.
   */
  rank: number | null;
}

/** Asks every question. `paths` has the path of each note by its key. */
export async function score(
  ranker: Ranker,
  paths: ReadonlyMap<string, string>,
): Promise<Answered[]> {
  const answered: Answered[] = [];
  for (const { id, language, text, answers, needs } of QUESTIONS) {
    const wanted = answers.map((key) => {
      const path = paths.get(key);
      if (path === undefined) throw new Error(`${id} names an unknown note: ${key}`);
      return path;
    });
    const ranking = await ranker(text);
    const found = wanted.map((path) => ranking.indexOf(path) + 1);
    const present = found.filter((rank) => rank > 0);
    const complete = needs === "all" ? present.length === found.length : present.length > 0;
    const rank = needs === "all" ? Math.max(...found) : Math.min(...present);
    answered.push({ id, language, rank: complete ? rank : null });
  }
  return answered;
}

export const inTop = ({ rank }: Answered) => rank !== null && rank <= TOP;

/** How many questions of a language are answered in the first `TOP` results. */
export const top5 = (answered: readonly Answered[], language: Language): number =>
  answered.filter((one) => one.language === language && inTop(one)).length;

/**
 * The hash of what the floor was measured with: the notes, the generated ones and the questions. The
 * files stay out, so a new frontmatter field doesn't ask for a new measurement.
 */
export async function corpusHash(): Promise<string> {
  const corpus = JSON.stringify({ NOTES, generated: generatedNotes(), QUESTIONS });
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(corpus));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
