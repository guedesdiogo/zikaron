const encoder = new TextEncoder();

function hex(buffer: ArrayBuffer): string {
  return Array.from(new Uint8Array(buffer), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * SHA-1 (FIPS 180-4) in plain TypeScript, as hex. It is synchronous, so the index can hash a text
 * inside a SQLite transaction, which can't wait for `crypto.subtle`. Git keys blobs by it; nothing
 * here relies on it resisting collisions.
 */
function sha1(bytes: Uint8Array): string {
  // The message, a 1 bit, zeros, and its length in bits, to a multiple of 64 bytes.
  const blocks = Math.ceil((bytes.byteLength + 9) / 64);
  const padded = new Uint8Array(blocks * 64);
  padded.set(bytes);
  padded[bytes.byteLength] = 0x80;
  const view = new DataView(padded.buffer);
  const bits = bytes.byteLength * 8;
  view.setUint32(padded.byteLength - 8, Math.floor(bits / 2 ** 32));
  view.setUint32(padded.byteLength - 4, bits >>> 0);
  let h0 = 0x67452301;
  let h1 = 0xefcdab89;
  let h2 = 0x98badcfe;
  let h3 = 0x10325476;
  let h4 = 0xc3d2e1f0;
  const w = new Uint32Array(80);
  for (let block = 0; block < blocks; block += 1) {
    for (let t = 0; t < 16; t += 1) w[t] = view.getUint32(block * 64 + t * 4);
    for (let t = 16; t < 80; t += 1) {
      const x = (w[t - 3] ?? 0) ^ (w[t - 8] ?? 0) ^ (w[t - 14] ?? 0) ^ (w[t - 16] ?? 0);
      w[t] = (x << 1) | (x >>> 31);
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    for (let t = 0; t < 80; t += 1) {
      const [f, k] =
        t < 20
          ? [(b & c) | (~b & d), 0x5a827999]
          : t < 40
            ? [b ^ c ^ d, 0x6ed9eba1]
            : t < 60
              ? [(b & c) | (b & d) | (c & d), 0x8f1bbcdc]
              : [b ^ c ^ d, 0xca62c1d6];
      const temp = (((a << 5) | (a >>> 27)) + f + e + k + (w[t] ?? 0)) >>> 0;
      e = d;
      d = c;
      c = (b << 30) | (b >>> 2);
      b = a;
      a = temp;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
  }
  return [h0, h1, h2, h3, h4].map((word) => (word >>> 0).toString(16).padStart(8, "0")).join("");
}

/** Git's blob SHA-1 of a file's content: the same value GitHub's trees report for it. */
export function gitBlobShaSync(content: string): string {
  const body = encoder.encode(content);
  const header = encoder.encode(`blob ${body.byteLength}\u0000`);
  const bytes = new Uint8Array(header.byteLength + body.byteLength);
  bytes.set(header);
  bytes.set(body, header.byteLength);
  return sha1(bytes);
}

/**
 * A note's version as the memory tools show it (#297): the first 12 hex digits of its file's git
 * blob SHA. `memory_write` takes it back to change the note, so a version written since isn't lost.
 */
export function noteVersionSync(content: string): string {
  return gitBlobShaSync(content).slice(0, 12);
}

/** `gitBlobShaSync`, for the callers that await it. */
export async function gitBlobSha(content: string): Promise<string> {
  return gitBlobShaSync(content);
}

/** `noteVersionSync`, for the callers that await it. */
export async function noteVersion(content: string): Promise<string> {
  return noteVersionSync(content);
}

/** The first 16 hex digits of the SHA-256 of `text`. */
export async function shortSha256(text: string): Promise<string> {
  return hex(await crypto.subtle.digest("SHA-256", encoder.encode(text))).slice(0, 16);
}
