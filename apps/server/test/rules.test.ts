// The write rule (ADR-0001 §4 and ADR-0003).
import { describe, expect, it } from "vitest";
import type { Client } from "../src/identity.ts";
import { given, writeClaim } from "../src/notes.ts";
import { decideWrite, mayForget, type Previous } from "../src/rules.ts";

const READER: Client = { name: "reader", exposed: true, privileged: false, ownerClaims: true };
const BUILDER: Client = { name: "builder", exposed: false, privileged: true, ownerClaims: false };

const PLAIN: Previous = {
  ownerGrade: false,
  tainted: false,
  archived: false,
  inCore: false,
  pending: false,
  client: "builder",
};

describe("decideWrite", () => {
  it("the owner said it, through the provider: goes straight in, explicit, with the evidence", () => {
    expect(
      decideWrite(
        READER,
        { channel: "provider", source: "owner", evidence: "telegram:msg/1" },
        null,
      ),
    ).toEqual({
      ok: true,
      level: "explicit",
      origin: {
        client: "reader",
        channel: "provider",
        source: "owner",
        evidence: "telegram:msg/1",
        review: null,
        taint: null,
      },
    });
  });

  it("a channel that isn't the provider never says the owner said it", () => {
    const decision = decideWrite(
      READER,
      { channel: "mcp" as unknown as "tool", source: "owner" },
      null,
    );
    expect(decision).toMatchObject({ ok: true, level: "inferred", origin: { source: "agent" } });
  });

  it("for a privileged client, the tainted note doesn't exist", () => {
    expect(
      decideWrite(BUILDER, { channel: "tool", source: "agent" }, { ...PLAIN, tainted: true }),
    ).toEqual({ ok: false, reason: "not_found" });
  });

  it('an "owner said" from a client without ownerClaims stays pending and inferred', () => {
    expect(decideWrite(BUILDER, { channel: "provider", source: "owner" }, null)).toMatchObject({
      ok: true,
      level: "inferred",
      origin: { source: "owner", review: "pending" },
    });
  });

  it("through the tool channel, nothing is the owner's or explicit", () => {
    const decision = decideWrite(BUILDER, { channel: "tool", source: "owner" }, null);
    expect(decision).toMatchObject({
      ok: true,
      level: "inferred",
      origin: { source: "agent", review: "pending" },
    });
  });

  it.each(["agent", "external"] as const)("%s goes in pending and inferred", (source) => {
    expect(decideWrite(READER, { channel: "provider", source }, null)).toMatchObject({
      ok: true,
      level: "inferred",
      origin: { source, review: "pending" },
    });
  });

  it("a scheduled routine doesn't write", () => {
    expect(
      decideWrite(READER, { channel: "provider", source: "owner", context: "cron" }, null),
    ).toEqual({ ok: false, reason: "cron" });
  });

  it("no agent pins a note", () => {
    expect(
      decideWrite(READER, { channel: "provider", source: "owner", pinned: true }, null),
    ).toEqual({
      ok: false,
      reason: "pinned",
    });
  });

  it("no agent names a note's other names, on any channel or source, before the note is read (#103)", () => {
    const worst: Previous = {
      ...PLAIN,
      ownerGrade: true,
      tainted: true,
      archived: true,
      inCore: true,
    };
    for (const channel of ["provider", "tool"] as const) {
      for (const source of ["owner", "agent", "external"] as const) {
        for (const previous of [null, PLAIN, worst]) {
          expect(decideWrite(READER, { channel, source, aliases: true }, previous)).toEqual({
            ok: false,
            reason: "aliases",
          });
          expect(decideWrite(BUILDER, { channel, source, aliases: true }, previous)).toEqual({
            ok: false,
            reason: "aliases",
          });
        }
      }
    }
  });

  it("a null `pinned` or `aliases` counts as absent (#103)", () => {
    const claim = writeClaim(
      { channel: "provider", source: "owner" },
      { pinned: given(null) !== undefined, aliases: given(null) !== undefined },
    );
    expect(claim).toEqual({ channel: "provider", source: "owner" });
    expect(decideWrite(READER, claim, null).ok).toBe(true);
    expect(
      writeClaim({ channel: "tool", source: "agent" }, { pinned: false, aliases: true }),
    ).toEqual({ channel: "tool", source: "agent", aliases: true });
  });

  it("doesn't replace an archived or core note, not even on the owner's word", () => {
    const owner = { channel: "provider", source: "owner" } as const;
    expect(decideWrite(READER, owner, { ...PLAIN, archived: true })).toEqual({
      ok: false,
      reason: "archived",
    });
    expect(decideWrite(READER, owner, { ...PLAIN, inCore: true })).toEqual({
      ok: false,
      reason: "core_note",
    });
  });

  it("an owner's note only changes on the owner's word, from a client with ownerClaims", () => {
    const ownersNote = { ...PLAIN, ownerGrade: true, client: null };
    expect(decideWrite(READER, { channel: "provider", source: "owner" }, ownersNote)).toMatchObject(
      {
        ok: true,
      },
    );
    expect(decideWrite(READER, { channel: "provider", source: "agent" }, ownersNote)).toEqual({
      ok: false,
      reason: "owners_note",
    });
    expect(decideWrite(READER, { channel: "tool", source: "owner" }, ownersNote)).toEqual({
      ok: false,
      reason: "owners_note",
    });
    expect(decideWrite(BUILDER, { channel: "provider", source: "owner" }, ownersNote)).toEqual({
      ok: false,
      reason: "owners_note",
    });
  });

  it("over a tainted version, the new one inherits the mark", () => {
    const OTHER: Client = {
      name: "other",
      exposed: false,
      privileged: false,
      ownerClaims: false,
    };
    expect(
      decideWrite(
        OTHER,
        { channel: "tool", source: "agent" },
        { ...PLAIN, client: "other", tainted: true },
      ),
    ).toMatchObject({ ok: true, origin: { taint: "inherited" } });
    expect(decideWrite(BUILDER, { channel: "tool", source: "agent" }, PLAIN)).toMatchObject({
      ok: true,
      origin: { taint: null },
    });
  });

  it("another client's note only changes on the owner's word", () => {
    const pending = { ...PLAIN, pending: true };
    const refused = { ok: false, reason: "not_own" };
    expect(decideWrite(READER, { channel: "tool", source: "agent" }, pending)).toEqual(refused);
    expect(decideWrite(READER, { channel: "provider", source: "external" }, pending)).toEqual(
      refused,
    );
    // Over the tool channel, "the owner said" is a conclusion.
    expect(decideWrite(READER, { channel: "tool", source: "owner" }, pending)).toEqual(refused);
    // A version that doesn't say who wrote it belongs to no client.
    expect(
      decideWrite(READER, { channel: "tool", source: "agent" }, { ...PLAIN, client: null }),
    ).toEqual(refused);
    expect(decideWrite(READER, { channel: "provider", source: "owner" }, pending)).toMatchObject({
      ok: true,
      level: "explicit",
    });
    expect(decideWrite(BUILDER, { channel: "tool", source: "agent" }, pending)).toMatchObject({
      ok: true,
    });
  });

  it("the evidence becomes one line, without control characters, of up to 300 characters", () => {
    const decision = decideWrite(
      READER,
      { channel: "provider", source: "owner", evidence: `a\nb\u202Ec ${"x".repeat(400)}` },
      null,
    );
    const evidence = decision.ok ? decision.origin.evidence : null;
    expect(evidence?.startsWith("a b c ")).toBe(true);
    expect(evidence?.length).toBeLessThanOrEqual(300);
    expect(
      decideWrite(READER, { channel: "provider", source: "owner", evidence: "\n\t" }, null),
    ).toMatchObject({ ok: true, origin: { evidence: null } });
  });
});

describe("mayForget", () => {
  it("an agent forgets its own notes and the pending ones", () => {
    expect(mayForget(BUILDER, PLAIN)).toBe(true);
    expect(mayForget(READER, { ...PLAIN, pending: true })).toBe(true);
    expect(mayForget(READER, PLAIN)).toBe(false);
  });

  it("never an owner's note or a core note", () => {
    expect(mayForget(BUILDER, { ...PLAIN, ownerGrade: true })).toBe(false);
    expect(mayForget(BUILDER, { ...PLAIN, inCore: true })).toBe(false);
  });
});
