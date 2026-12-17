// The synthetic vaults the server's measures sync (#103, #169): the corpus's seeded generator, so a
// count gives the same vault in every measure. Not a test file: the measure's config includes only
// `*.measure.ts`.
import { memoryPath } from "@zikaron/memory";

const SYLLABLES = ["ba", "ce", "di", "fo", "gu", "la", "me", "ni", "po", "ru", "sa", "te", "vi"];

/**
 * The corpus's seeded generator (`packages/memory/test/corpus/vault.ts`), so a count gives the same
 * vault as the index's measure: mulberry32, as in Kelpie's packages/memory/eval/generate.ts at
 * f033cf3 (MIT).
 */
export function mulberry32(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/**
 * As the index's measure builds it: note i is a global note titled `Measure <i> <three words>`, with
 * 500 to 4,000 characters of words; one in ten has two aliases, one in five three entities.
 */
export function syntheticVault(count: number): Record<string, string> {
  const random = mulberry32(count);
  const word = () =>
    Array.from(
      { length: 2 + Math.floor(random() * 3) },
      () => SYLLABLES[Math.floor(random() * SYLLABLES.length)],
    ).join("");
  const files: Record<string, string> = {};
  for (let i = 0; i < count; i += 1) {
    const title = `Measure ${i} ${word()} ${word()} ${word()}`;
    const length = 500 + Math.floor(random() * 3_500);
    let body = "";
    while (body.length < length) body += `${word()} `;
    const frontmatter = ["kind: note"];
    if (i % 10 === 0) frontmatter.push(`aliases: [${word()} ${i}, ${word()} ${i}]`);
    if (i % 5 === 0) frontmatter.push(`entities: [${word()}, ${word()}, ${word()}]`);
    files[memoryPath("global", "note", title)] =
      `---\n${frontmatter.join("\n")}\n---\n\n# ${title}\n\n${body.trim()}\n`;
  }
  return files;
}
