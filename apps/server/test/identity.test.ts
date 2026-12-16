// Identity comes from the credential (ADR-0001 §1): the Access JWT, verified in the Worker.
import { beforeEach, describe, expect, it } from "vitest";
import {
  type AccessApp,
  type Clients,
  clearKeyCache,
  clientOf,
  type KeyFetcher,
  operatorOf,
  parseClients,
  readerPolicy,
  verifiedEmail,
  verifyAccessJwt,
} from "../src/identity.ts";

const APP: AccessApp = { teamDomain: "https://time-teste.cloudflareaccess.com", aud: "aud-teste" };
const NOW = Date.parse("2026-10-24T12:00:00Z");
const SECONDS = NOW / 1000;

const encoder = new TextEncoder();
const base64Url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
const jsonPart = (value: unknown) => base64Url(encoder.encode(JSON.stringify(value)));

async function keyPair() {
  return (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
}

let signing: CryptoKeyPair;
let other: CryptoKeyPair;
let fetches = 0;

async function publicJwk(pair: CryptoKeyPair, kid: string) {
  const jwk = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey;
  return { ...jwk, kid, kty: "RSA", alg: "RS256" };
}

async function fetcherFor(...keys: [CryptoKeyPair, string][]): Promise<KeyFetcher> {
  const jwks = await Promise.all(keys.map(([pair, kid]) => publicJwk(pair, kid)));
  return async (url) => {
    expect(url).toBe(`${APP.teamDomain}/cdn-cgi/access/certs`);
    fetches += 1;
    return { keys: jwks as { kid: string; kty: string }[] };
  };
}

async function token(
  claims: Record<string, unknown> = {},
  options: { pair?: CryptoKeyPair; kid?: string; alg?: string } = {},
) {
  const header = jsonPart({ alg: options.alg ?? "RS256", kid: options.kid ?? "k1", typ: "JWT" });
  const payload = jsonPart({
    type: "app",
    aud: [APP.aud],
    iss: APP.teamDomain,
    iat: SECONDS - 10,
    exp: SECONDS + 3600,
    sub: "",
    common_name: "id-do-reader.access",
    ...claims,
  });
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    (options.pair ?? signing).privateKey,
    encoder.encode(`${header}.${payload}`),
  );
  return `${header}.${payload}.${base64Url(new Uint8Array(signature))}`;
}

const CLIENTS_JSON = JSON.stringify({
  "id-do-reader.access": { name: "reader", exposed: true, privileged: false, ownerClaims: true },
  "id-do-builder.access": { name: "builder", exposed: false, privileged: true, ownerClaims: false },
  "id-do-claude-code.access": {
    name: "claude-code",
    exposed: false,
    privileged: true,
    ownerClaims: false,
  },
});

beforeEach(async () => {
  clearKeyCache();
  fetches = 0;
  signing ??= await keyPair();
  other ??= await keyPair();
});

describe("verifyAccessJwt", () => {
  it("returns the Client ID of a valid service token", async () => {
    const fetcher = await fetcherFor([signing, "k1"]);
    expect(await verifyAccessJwt(await token(), APP, { now: NOW, fetcher })).toBe(
      "id-do-reader.access",
    );
  });

  it.each<[string, () => Promise<string | null>]>([
    ["no token", async () => null],
    ["a token that isn't a JWT", async () => "abc.def"],
    ["another algorithm", () => token({}, { alg: "HS256" })],
    ["one signed by another key", () => token({}, { pair: other })],
    ["an unknown kid", () => token({}, { kid: "k9" })],
    ["another aud", () => token({ aud: ["aud-de-outra-app"] })],
    ["another iss", () => token({ iss: "https://outro-time.cloudflareaccess.com" })],
    ["an expired one", () => token({ exp: SECONDS - 120 })],
    ["one not yet valid", () => token({ nbf: SECONDS + 600 })],
    ["one issued in the future", () => token({ iat: SECONDS + 600 })],
    ["no exp", () => token({ exp: undefined })],
    ["a person's login", () => token({ email: "pessoa@example.com" })],
    ["another type", () => token({ type: "org" })],
    ["no common_name", () => token({ common_name: "" })],
  ])("refuses %s", async (_label, make) => {
    const fetcher = await fetcherFor([signing, "k1"]);
    expect(await verifyAccessJwt(await make(), APP, { now: NOW, fetcher })).toBeNull();
  });

  it("refuses a tampered signature", async () => {
    const fetcher = await fetcherFor([signing, "k1"]);
    const [header, , signature] = (await token()).split(".");
    const forged = `${header}.${jsonPart({ type: "app", aud: [APP.aud], iss: APP.teamDomain, exp: SECONDS + 60, common_name: "id-do-builder.access" })}.${signature}`;
    expect(await verifyAccessJwt(forged, APP, { now: NOW, fetcher })).toBeNull();
  });

  it("with no application configured, nobody gets in", async () => {
    const fetcher = await fetcherFor([signing, "k1"]);
    expect(
      await verifyAccessJwt(await token(), { ...APP, aud: "" }, { now: NOW, fetcher }),
    ).toBeNull();
  });

  it("keeps the keys and fetches again when the kid is new", async () => {
    const fetcher = await fetcherFor([signing, "k1"], [other, "k2"]);
    await verifyAccessJwt(await token(), APP, { now: NOW, fetcher });
    await verifyAccessJwt(await token(), APP, { now: NOW + 1_000, fetcher });
    expect(fetches).toBe(1);
    expect(
      await verifyAccessJwt(await token({}, { pair: other, kid: "k3" }), APP, {
        now: NOW + 61_000,
        fetcher,
      }),
    ).toBeNull();
    expect(fetches).toBe(2);
  });
});

describe("the Access keys", () => {
  it("a key that won't import, or of another algorithm, doesn't take down the others", async () => {
    const good = await publicJwk(signing, "k1");
    const fetcher: KeyFetcher = async () => ({
      keys: [
        { kid: "ruim", kty: "RSA", n: "x", e: "y" },
        { ...(await publicJwk(other, "k2")), alg: "RS512" },
        good,
      ] as { kid: string; kty: string }[],
    });
    expect(await verifyAccessJwt(await token(), APP, { now: NOW, fetcher })).toBe(
      "id-do-reader.access",
    );
    expect(
      await verifyAccessJwt(await token({}, { pair: other, kid: "k2" }), APP, {
        now: NOW,
        fetcher,
      }),
    ).toBeNull();
  });

  it("unknown kids fetch the keys again at most once a minute", async () => {
    const fetcher = await fetcherFor([signing, "k1"]);
    await verifyAccessJwt(await token(), APP, { now: NOW, fetcher });
    for (let i = 0; i < 20; i += 1) {
      await verifyAccessJwt(await token({}, { kid: `falso-${i}` }), APP, {
        now: NOW + i * 1_000,
        fetcher,
      });
    }
    expect(fetches).toBe(1);
    await verifyAccessJwt(await token({}, { kid: "falso-depois" }), APP, {
      now: NOW + 61_000,
      fetcher,
    });
    expect(fetches).toBe(2);
  });
});

describe("parseClients", () => {
  it("reads the clients by Client ID", () => {
    const clients = parseClients(CLIENTS_JSON);
    expect(clients.get("id-do-reader.access")).toEqual({
      name: "reader",
      exposed: true,
      privileged: false,
      ownerClaims: true,
    });
    expect(clients.size).toBe(3);
  });

  it.each([
    ["that is empty", ""],
    ["that isn't an object", "[]"],
    [
      "with a name off the pattern",
      JSON.stringify({
        a: { name: "Reader", exposed: true, privileged: false, ownerClaims: false },
      }),
    ],
    [
      "with a flag that isn't boolean",
      JSON.stringify({
        a: { name: "reader", exposed: "sim", privileged: false, ownerClaims: false },
      }),
    ],
    [
      "with an unknown key",
      JSON.stringify({
        a: { name: "reader", exposed: true, privileged: false, ownerClaims: false, admin: true },
      }),
    ],
    [
      "with a client both exposed and privileged",
      JSON.stringify({
        a: { name: "reader", exposed: true, privileged: true, ownerClaims: false },
      }),
    ],
    [
      "with a repeated Client ID",
      '{"a": {"name": "reader", "exposed": true, "privileged": false, "ownerClaims": false}, "a": {"name": "builder", "exposed": false, "privileged": true, "ownerClaims": false}}',
    ],
    [
      "with a repeated name",
      JSON.stringify({
        a: { name: "reader", exposed: true, privileged: false, ownerClaims: false },
        b: { name: "reader", exposed: false, privileged: false, ownerClaims: false },
      }),
    ],
    [
      "with the server's own name",
      JSON.stringify({
        a: { name: "zikaron", exposed: false, privileged: false, ownerClaims: false },
      }),
    ],
  ])("refuses a configuration %s", (_label, json) => {
    expect(() => parseClients(json)).toThrow();
  });

  it("gives each client the ADR-0001 read policy", () => {
    const clients = parseClients(CLIENTS_JSON);
    const of = (id: string) =>
      readerPolicy(clients.get(id) as NonNullable<ReturnType<Clients["get"]>>, clients);
    expect(of("id-do-reader.access")).toEqual({
      client: "reader",
      mode: "exposed",
      trusted: ["builder", "claude-code"],
      ownerClaims: ["reader"],
    });
    expect(of("id-do-builder.access").mode).toBe("privileged");
  });
});

describe("clientOf", () => {
  it("only the credential picks the client", async () => {
    const fetcher = await fetcherFor([signing, "k1"]);
    const clients = parseClients(CLIENTS_JSON);
    const request = (jwt: string | null, extra: Record<string, string> = {}) =>
      new Request("https://zikaron.example/mcp", {
        method: "POST",
        headers: { ...(jwt === null ? {} : { "Cf-Access-Jwt-Assertion": jwt }), ...extra },
        body: JSON.stringify({ client: "builder" }),
      });
    expect(
      (await clientOf(request(await token()), APP, clients, { now: NOW, fetcher }))?.name,
    ).toBe("reader");
    expect(
      await clientOf(request(null, { "X-Client": "builder" }), APP, clients, { now: NOW, fetcher }),
    ).toBeNull();
    expect(
      await clientOf(
        request(await token({ common_name: "id-desconhecido.access" })),
        APP,
        clients,
        {
          now: NOW,
          fetcher,
        },
      ),
    ).toBeNull();
  });
});

describe("operatorOf (#98, case 3)", () => {
  const OPERATOR_APP: AccessApp = { teamDomain: APP.teamDomain, aud: "aud-operador" };
  const OPERATOR = "operadora@exemplo.test";
  /** A person's login for the operator's application: an `email`, and no `common_name`. */
  const person = (claims: Record<string, unknown> = {}) =>
    token({ aud: [OPERATOR_APP.aud], common_name: undefined, email: OPERATOR, ...claims });
  const request = (headers: Record<string, string>) =>
    new Request("https://zikaron.test/operator/recovery", { method: "POST", headers });
  const assertion = (jwt: string) => request({ "Cf-Access-Jwt-Assertion": jwt });

  it("admits the operator's login, in another letter case", async () => {
    const fetcher = await fetcherFor([signing, "k1"]);
    const jwt = await person({ email: "Operadora@Exemplo.TEST" });
    const options = { now: NOW, fetcher };
    expect(
      await operatorOf(assertion(jwt), OPERATOR_APP, ` ${OPERATOR.toUpperCase()} `, options),
    ).toBe(true);
    expect(await verifiedEmail(assertion(jwt), OPERATOR_APP, options)).toBe(OPERATOR);
  });

  it.each<[string, () => Promise<Request>, AccessApp?]>([
    [
      "another issuer",
      async () => assertion(await person({ iss: "https://outro-time.cloudflareaccess.com" })),
    ],
    ["the clients' audience", async () => assertion(await person({ aud: [APP.aud] }))],
    ["an expired login", async () => assertion(await person({ exp: SECONDS - 120 }))],
    ["a service token", async () => assertion(await token({ aud: [OPERATOR_APP.aud] }))],
    ["a common_name next to the email", async () => assertion(await person({ common_name: "x" }))],
    ["an empty common_name", async () => assertion(await person({ common_name: "" }))],
    ["another person", async () => assertion(await person({ email: "outra@exemplo.test" }))],
    ["an empty email", async () => assertion(await person({ email: "" }))],
    ["no email", async () => assertion(await person({ email: undefined }))],
    [
      "the login in a cookie, without the header",
      async () => request({ Cookie: `CF_Authorization=${await person()}` }),
    ],
    [
      "an empty team domain",
      async () => assertion(await person()),
      { ...OPERATOR_APP, teamDomain: "" },
    ],
    ["an empty audience", async () => assertion(await person()), { ...OPERATOR_APP, aud: "" }],
  ])("refuses %s", async (_label, make, app = OPERATOR_APP) => {
    const fetcher = await fetcherFor([signing, "k1"]);
    expect(await operatorOf(await make(), app, OPERATOR, { now: NOW, fetcher })).toBe(false);
  });

  it("admits nobody with an empty operator, and reads no key for it", async () => {
    const fetcher = await fetcherFor([signing, "k1"]);
    const jwt = await person({ email: "" });
    for (const operator of ["", "   "]) {
      expect(await operatorOf(assertion(jwt), OPERATOR_APP, operator, { now: NOW, fetcher })).toBe(
        false,
      );
    }
    expect(fetches).toBe(0);
  });

  it("keeps a service token the client it was", async () => {
    const fetcher = await fetcherFor([signing, "k1"]);
    expect(await verifyAccessJwt(await token(), APP, { now: NOW, fetcher })).toBe(
      "id-do-reader.access",
    );
    expect(await verifiedEmail(assertion(await token()), APP, { now: NOW, fetcher })).toBeNull();
  });
});
