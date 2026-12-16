// The synchronous blob SHA keys trust (`authored_blobs`): it must equal git's value for every text,
// so it is checked against git's own values and against `crypto.subtle` across the padding sizes.
import { describe, expect, it } from "vitest";
import { gitBlobSha, gitBlobShaSync, noteVersion, noteVersionSync } from "../src/index.ts";

const encoder = new TextEncoder();

/** Git's blob SHA by `crypto.subtle`, the reference the synchronous one must equal. */
async function reference(text: string): Promise<string> {
  const body = encoder.encode(text);
  const header = encoder.encode(`blob ${body.byteLength}\u0000`);
  const bytes = new Uint8Array(header.byteLength + body.byteLength);
  bytes.set(header);
  bytes.set(body, header.byteLength);
  const digest = await crypto.subtle.digest("SHA-1", bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** A fixed-seed generator, so the drawn texts are the same on every run. */
function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state / 2 ** 32;
  };
}

const PIECES = ["a", "Z", "7", " ", "\n", "#", "ç", "ã", "é", "ü", "—", "€", "日", "😀", "🧠"];

describe("gitBlobShaSync", () => {
  it("gives git's values", () => {
    expect(gitBlobShaSync("")).toBe("e69de29bb2d1d6434b8b29ae775ad8c2e48c5391");
    expect(gitBlobShaSync("hello\n")).toBe("ce013625030ba8dba906f756967f9e9ca394464a");
  });

  it("equals crypto.subtle on every length from 0 to 300 bytes", async () => {
    for (let length = 0; length <= 300; length += 1) {
      const text = "x".repeat(length);
      expect(gitBlobShaSync(text), `length ${length}`).toBe(await reference(text));
    }
  });

  it("equals crypto.subtle on 100 drawn texts, with accents and emoji", async () => {
    const random = seeded(84);
    for (let n = 0; n < 100; n += 1) {
      const length = Math.floor(random() * 400);
      let text = "";
      for (let i = 0; i < length; i += 1) text += PIECES[Math.floor(random() * PIECES.length)];
      expect(gitBlobShaSync(text), `text ${n}`).toBe(await reference(text));
    }
  });

  it("equals crypto.subtle on a text of 1 MiB", async () => {
    const text = "Memoria compartilhada.\n".repeat(46_000).slice(0, 1_048_576);
    expect(encoder.encode(text).byteLength).toBe(1_048_576);
    expect(gitBlobShaSync(text)).toBe(await reference(text));
  });
});

describe("the versions", () => {
  it("are the first 12 digits, the same sync or not", async () => {
    const text = "---\nkind: note\n---\n\n# Nota\n\nCorpo.\n";
    expect(noteVersionSync(text)).toBe(gitBlobShaSync(text).slice(0, 12));
    expect(await noteVersion(text)).toBe(noteVersionSync(text));
    expect(await gitBlobSha(text)).toBe(gitBlobShaSync(text));
  });
});
