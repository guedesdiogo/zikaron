import { describe, expect, it } from "vitest";
import { sanitizeSecrets } from "../src/index.ts";

// Secrets are assembled at run time, so no key-shaped literal sits in the repository for GitHub's
// push protection to flag.
const join = (...parts: string[]) => parts.join("");
const tail = (length: number, alphabet = "aB3dE5gH7jK9mN1pQ3sT5vW7yZ") =>
  Array.from({ length }, (_, i) => alphabet[i % alphabet.length]).join("");

describe("sanitizeSecrets", () => {
  it.each([
    ["bearer_token", join("Authorization: ", "Bearer ", tail(24))],
    ["api_key", join("sk", "-", tail(32))],
    ["stripe_key", join("sk", "_live_", tail(24))],
    ["github_token", join("gh", "p_", tail(36))],
    ["github_token", join("github", "_pat_", tail(40))],
    ["aws_key", join("AK", "IA", tail(16, "ABCDEFGHIJKLMNOP0123456789"))],
    ["google_api_key", join("AI", "za", tail(35))],
    ["telegram_token", join("123456789", ":", "AA", tail(33))],
    ["slack_token", join("xo", "xb-", tail(30))],
    ["jwt", join("ey", "J", tail(20), ".", tail(30), ".", tail(30))],
    ["url_credentials", join("postgres://kelpie:", tail(12), "@db.example.com:5432/vault")],
    ["env_secret", join("OPENAI", "_API_KEY=", tail(20))],
    ["env_secret", join("MY_SERVICE", "_TOKEN=", tail(20))],
    // ai-memory's suffixes one step outside KEY and TOKEN, uppercase only (#196).
    ["env_secret", join("LITESTREAM_ACCESS", "_KEY_ID=", tail(32))],
    ["env_secret", join("GPG", "_PASSPHRASE=", tail(20))],
    ["env_secret", join("RELEASE", "_SIGNING_KEY=", tail(20))],
    ["env_secret", join("AUTH_TOKEN", "_PEPPER=", tail(30))],
    ["env_secret", join("PASSWORD", "_SALT: ", tail(18))],
    // A dotless base64 JSON object, as a Cloudflare tunnel token is handed out.
    ["base64_json_token", join("ey", "J", tail(60), "=")],
    // Gemini's auth keys, issued instead of AIza ones since 2026-05.
    ["google_api_key", join("AQ", ".Ab", tail(48))],
  ])("redacts a %s", (kind, secret) => {
    const { text, redactions } = sanitizeSecrets(`antes ${secret} depois`);
    expect(text).toContain(`[REDACTED:${kind}]`);
    expect(text).not.toContain(secret.slice(-12));
    expect(text.startsWith("antes ")).toBe(true);
    expect(redactions).toBeGreaterThan(0);
  });

  it("redacts a private key, terminated or cut off", () => {
    const body = tail(64);
    const whole = join(
      "-----BEGIN ",
      "PRIVATE KEY-----\n",
      body,
      "\n-----END ",
      "PRIVATE KEY-----",
    );
    expect(sanitizeSecrets(`a ${whole} b`).text).toBe("a [REDACTED:private_key] b");
    const cut = join("-----BEGIN ", "RSA PRIVATE KEY-----\n", body);
    expect(sanitizeSecrets(`a ${cut}`).text).toBe("a [REDACTED:private_key]");
  });

  it.each([
    "Reunião às 14:30, sala 12:00-13:00, ASIAPACIFICREGION, pit-stop-strategy, R$ 1.200,50, chave da casa com a Lúcia.",
    "O segredo do bolo é a manteiga.",
    "A chave do carro está na mesa.",
    "O token é válido até amanhã, e o código é 123456.",
    "Rode mkdir -p fotos e depois ssh -p 22 servidor.",
    "Vou passar na padaria às 8h.",
    "Esqueci minha senha e preciso recuperar.",
    "A senha é muito importante.",
    "Compass: norte. Token: expirado. O segredo: saber esperar. Pass: 3 x 2.",
    "Eu comi um cookie: delicioso.",
  ])("leaves ordinary text alone: %s", (ordinary) => {
    expect(sanitizeSecrets(ordinary)).toEqual({ text: ordinary, redactions: 0 });
  });

  // ai-memory's cases for the same rules (#196): code identifiers, digests and short fragments.
  it.each([
    "let api_key_id = row.get(0);",
    "pub password_salt: String,",
    "struct Row { user_key_id: u64 }",
    "add a pinch of SALT and a KEY_ID column",
    "commit 1f0775428a9e4b1c2d3e4f5a6b7c8d9e0f1a2b3c",
    "sha256 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
    "request 3b58f2d3-c1ac-81b2-b387-dd04ff9a3d11",
    "payload eyJhIjoi",
    "see AQ.Ab for details, and the AQ.A section",
  ])("leaves this alone: %s", (ordinary) => {
    expect(sanitizeSecrets(ordinary)).toEqual({ text: ordinary, redactions: 0 });
  });

  it("strips terminal escapes, controls and bidirectional overrides before matching", () => {
    const split = join("gh", "p_", tail(18), "\u001b[31m", tail(18));
    const { text } = sanitizeSecrets(`x ${split} \u202eevil\u0007`);
    expect(text).toBe("x [REDACTED:github_token] evil");
  });

  it("is idempotent", () => {
    const once = sanitizeSecrets(
      join("OPENAI", "_API_KEY=", tail(20), " e ", "Bearer ", tail(24)),
    ).text;
    expect(sanitizeSecrets(once)).toEqual({ text: once, redactions: 0 });
    for (const redacted of [
      "o token do bot: [REDACTED:telegram_token]",
      "senha: [REDACTED:password]",
      "secret is [REDACTED:api_key]",
    ]) {
      expect(sanitizeSecrets(redacted)).toEqual({ text: redacted, redactions: 0 });
    }
  });

  it("stays fast on long text", () => {
    const started = Date.now();
    sanitizeSecrets(`${"password-token-key=".repeat(5_000)} ${"a".repeat(100_000)}`);
    sanitizeSecrets("eyJ".repeat(20_000));
    sanitizeSecrets(`senha ${"palavra ".repeat(10_000)}`);
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it.each([
    [
      "the Bot API URL",
      join("https://api.telegram.org/bot", "123456789", ":", "AA", tail(33), "/getMe"),
    ],
    [
      "a PGP key",
      join(
        "-----BEGIN ",
        "PGP PRIVATE KEY BLOCK-----\n",
        tail(64),
        "\n-----END ",
        "PGP PRIVATE KEY BLOCK-----",
      ),
    ],
    ["a Google access token", join("ya", "29.", tail(40))],
    ["an npm token", join("np", "m_", tail(36))],
    ["a Hugging Face token", join("h", "f_", tail(34))],
    ["a SendGrid key", join("S", "G.", tail(22), ".", tail(43))],
    ["a webhook secret", join("whs", "ec_", tail(32))],
    ["a Stripe test key", join("sk", "_test_", tail(24))],
    ["a GitLab token", join("glp", "at-", tail(20))],
    ["a cookie", join("Cookie: session=", tail(32), "; theme=dark")],
    ["curl credentials", join("curl https://x.example -u admin:", tail(12))],
    ["a token as URL user", join("https://", tail(40, "0123456789abcdef"), "@github.com/o/r.git")],
    ["an AWS secret key", join("aws secret access key: ", tail(40, "AbCdEf0123456789+/GhIj"))],
    ["a Cloudflare token", join("o token da Cloudflare é ", tail(40, "AbCdEf0123456789_-GhIj"))],
  ])("redacts %s", (_label, secret) => {
    const { text } = sanitizeSecrets(`antes ${secret} depois`);
    expect(text).toContain("[REDACTED:");
    expect(text).not.toContain(secret.slice(-10));
  });

  it.each([
    "minha senha é Tr0ub4dor&3xyz",
    "senha: Tr0ub4dor&3xyz",
    "my password is P@ssw0rd!2024",
    "password: 'Tr0ub4dor&3xyz'",
    "password=Sup3r$ecret99",
    '{"token": "a1b2c3d4e5f6"}',
    '{"senha":"segredo-da-casa"}',
    "accessToken: a1b2c3d4e5f6g7",
    "clientSecret=a1b2c3d4e5f6g7",
    "DB_PASS=correct-horse-battery",
    "pwd=a1b2c3d4!",
    "contraseña: hunter2hunter2",
  ])("redacts a password or token in %s", (phrase) => {
    const secret =
      phrase.match(
        /(Tr0ub4dor&3xyz|P@ssw0rd!2024|Sup3r\$ecret99|a1b2c3d4e5f6(?:g7)?|segredo-da-casa|correct-horse-battery|a1b2c3d4!|hunter2hunter2)/,
      )?.[0] ?? "";
    const { text } = sanitizeSecrets(`antes ${phrase} depois`);
    expect(text).toContain("[REDACTED:");
    expect(text).not.toContain(secret);
    expect(text).not.toMatch(/&3|!2024/);
  });

  it.each([
    ["a colon after the verb", "the password is: Abc12345"],
    ["a colon after é", "senha é: Abc12345"],
    ["what the password is for", "a senha do gmail é Abc12345"],
    ["a field with what it is for", "senha do wifi: Abc12345"],
    ["a field with what it is for, in English", "password for gmail: Abc12345"],
    ["está", "a senha está Abc12345"],
    ["a bracketed value", "password: [Abc12345]"],
    ["a list of passwords", '"passwords": ["Abc12345"]'],
    ["a bold field name", "**password**: Abc12345"],
    ["a code field name", "`password`: Abc12345"],
    ["a token in prose", "my token is abcd1234efgh5678"],
    ["an API key in prose", "my api key is Qz8vLm2pXw9rTt4y"],
    ["a secret in prose", "o segredo é Abc12345xyz"],
    ["a private key in hex", join("private key: 0x", tail(64, "0123456789abcdef"))],
    ["a quoted passphrase", 'password = "correct horse battery staple"'],
    ["a CLI flag", "login --password Abc12345 --user me"],
    ["a token flag", "deploy --token Abc12345xyz"],
    ["sshpass", "sshpass -p Abc12345 ssh me@host"],
    ["a capitalized colon", "A senha é: Abc12345"],
    ["whose password it is", "senha dela é: Abc12345"],
    ["an adjective", "minha senha nova é Abc12345"],
    ["eh", "senha eh Abc12345"],
    ["Spanish", "mi clave es Abc12345"],
    ["a token in Portuguese prose", "o token é Abc12345xyz"],
    ["a bare secret in prose", "secret is Abc12345xyz"],
    ["curl with no space", "curl -uadmin:Abc12345 https://x.example"],
    ["curl with an equals sign", "curl --user=admin:Abc12345 https://x.example"],
    ["a semicolon in the value", "senha: Abc;Abc12345"],
  ])("redacts a password named with %s", (_label, phrase) => {
    const { text } = sanitizeSecrets(`antes ${phrase} depois`);
    expect(text).toContain("[REDACTED:");
    expect(text).not.toMatch(/Abc12345|abcd1234|Qz8vLm2p|horse battery|0123456789abcdef/);
  });

  it.each([
    ["a password-only URL", join("redis://:", tail(16), "@cache.example.com:6379")],
    [
      "a signed URL",
      join("https://b.example.com/f?X-Amz-Signature=", tail(40, "0123456789abcdef")),
    ],
    ["an Azure SAS", join("https://a.blob.example.net/c?sv=2024&sig=", tail(40), "&se=1")],
    ["a DigitalOcean token", join("do", "p_v1_", tail(64, "0123456789abcdef"))],
    ["a Shopify token", join("shp", "at_", tail(32, "0123456789abcdef"))],
    ["a PyPI token", join("py", "pi-AgEIcHlwaS5vcmc", tail(60))],
    ["a Supabase key", join("sb_", "secret_", tail(32))],
    ["a Linear key", join("lin", "_api_", tail(40))],
    ["a Notion token", join("nt", "n_", tail(46))],
    [
      "a Postman key",
      join("PM", "AK-", tail(24, "0123456789abcdef"), "-", tail(34, "0123456789abcdef")),
    ],
    ["a Google client secret", join("GOC", "SPX-", tail(28))],
    ["a Twilio key", join("S", "K", tail(32, "0123456789abcdef"))],
    [
      "a Slack webhook",
      join("https://hooks.", "slack.com/services/", tail(9), "/", tail(11), "/", tail(24)),
    ],
    [
      "a Discord webhook",
      join("https://discord.com/api/", "webhooks/", "123456789012345678/", tail(68)),
    ],
    ["a Cloudflare global key", join("Cloudflare global key ", tail(37, "0123456789abcdef"))],
    ["a key body with no header", join("MII", "EvQIBADANBgkqhkiG9w0BAQEFAASC", tail(64))],
    ["an OpenSSH key body with no header", join("b3BlbnNzaC1", "rZXktdjE", tail(64))],
  ])("redacts %s", (_label, secret) => {
    const { text } = sanitizeSecrets(`antes ${secret} depois`);
    expect(text).toContain("[REDACTED:");
    expect(text).not.toContain(secret.slice(-10));
  });

  it.each([
    ["a key body", "MII", "EvQIBADANBgkqhkiG9w0BAQEFAASC", 64],
    ["an OpenSSH key body", "b3BlbnNzaC1", "rZXktdjE", 70],
  ])("redacts %s with no header across the lines it wraps onto (#326)", (_label, a, b, width) => {
    const body = join(a, b, tail(26 * width));
    const wrapped = (body.match(new RegExp(`.{1,${width}}`, "g")) ?? []).join("\n");
    const last = `${tail(9)}==`;
    const { text } = sanitizeSecrets(`colei a chave:\n${wrapped}\n${last}\nObrigado, até amanhã.`);
    expect(text).toContain("[REDACTED:private_key]");
    // No line of the key is left, the short last one included; the sentence after it stays.
    expect(text).not.toMatch(/[A-Za-z0-9+/]{16,}/);
    expect(text).not.toContain(last);
    expect(text).toContain("colei a chave:");
    expect(text).toContain("até amanhã.");
  });

  it.each([
    ["a zero-width joiner", "\u200d"],
    ["a combining grapheme joiner", "\u034f"],
    ["a variation selector", "\ufe0f"],
    ["an Arabic letter mark", "\u061c"],
    ["a Mongolian vowel separator", "\u180e"],
    ["a Hangul filler", "\u3164"],
    ["a Braille blank", "\u2800"],
    ["a tag character", "\u{e0041}"],
  ])("finds a secret split by %s", (_label, invisible) => {
    const hidden = join("sk", "-", tail(10), invisible, tail(20));
    expect(sanitizeSecrets(`x ${hidden}`).text).toBe("x [REDACTED:api_key]");
  });

  it("drops tag characters, and reads decomposed accents", () => {
    expect(sanitizeSecrets("oi\u{e0049}\u{e0067}\u{e006e}").text).toBe("oi");
    const { text } = sanitizeSecrets("contrase\u006e\u0303a: hunter2hunter2");
    expect(text).not.toContain("hunter2");
  });

  it("finds a secret hidden by a zero-width space, and keeps emoji, apart", () => {
    const hidden = join("sk", "-", tail(10), "\u200b", tail(20));
    expect(sanitizeSecrets(`x ${hidden}`).text).toBe("x [REDACTED:api_key]");
    expect(sanitizeSecrets("dev \u{1F469}\u{1F3FD}\u200d\u{1F4BB}").text).toBe(
      "dev \u{1F469}\u{1F3FD}\u{1F4BB}",
    );
  });
});

// Story 2.1 (#46): the formats, quoting and escapes that ai-memory added up to 6510ede35, and the
// ordinary text that must stay whole. Loops collect their failures, so a failure names its input.

/** True when the text still holds a fragment of the secret, or has no marker. */
const leaks = (input: string, secrets: readonly string[]) => {
  const { text } = sanitizeSecrets(input);
  return !text.includes("[REDACTED:") || secrets.some((secret) => text.includes(secret));
};

const FAKE_KEY_LINE = join("b3BlbnNzaC1", "rZXktdjE", "AAAAA");
const SK_KEY = join("sk", "-", "abcdefghijklmnopqrstuvwxyz");
const STRIPE_TAIL = "FAKEfakeFAKE1234";
const GL_TAIL = "FAKEfake0123456789ab";
const GL_ROUTE = ".01.1a2b3c4d5";
const glpat = join("gl", "pat-", GL_TAIL);
const NPM_TAIL = "FAKEfake0123456789abcdefghijklmnopqr";
const PYPI_TAIL = "FAKEfake0123456789FAKEfake0123456789";
const AIM_TAIL = "FAKEfake0123-_xy".repeat(3);
const AWS_TAIL = "FAKEFAKEFAKEFAKE";
const Z19 = "Z".repeat(19);
const Z42 = "Z".repeat(42);
const A20 = "A".repeat(20);
const FAKE_VALUE = "FAKEfake0123456789abcdef";
const HEX64 = "0123456789abcdef".repeat(4);
const HEX48 = "0123456789abcdef".repeat(3);
const AIM_KEY = join("ai", "m_", AIM_TAIL);
const AMS_KEY = join("am", "s_", AIM_TAIL);
const SKB_FAKE = "fake0000".repeat(16);
const FAKE_AWS_KEY = join("AK", "IA", AWS_TAIL);
const NIL_UUID = "00000000-0000-0000-0000-000000000000";
const AIM_Z42 = join("ai", "m_", Z42, "A.YYYYYYY");

/**
 * ai-memory's tests at 6510ede35, by name: the input and the fragments of its secret. Our assertion
 * is that the secret is gone and that a marker is there; the marker's kind may differ from theirs.
 */
const AI_MEMORY_REDACTED: (readonly [test: string, input: string, ...secrets: string[]])[] = [
  ...[
    join("key=", "sk", "-or-v1-deadbeefcafebabe1234567890abcdef"),
    `{"stdout":"${join("sk", "-FAKEfake0123456789abcdef")}"}`,
  ].map(
    (input) =>
      [
        "redacts_a_vendor_key_in_a_delimited_context",
        input,
        "deadbeefcafe",
        "FAKEfake0123",
      ] as const,
  ),
  ...[
    `${SK_KEY} at line start`,
    `foo_${SK_KEY}`,
    `\u65e5\u672c${SK_KEY}`,
    `https://x.test/?api_key%3D${SK_KEY}`,
    `Authorization:%20${SK_KEY}`,
    `9${SK_KEY}`,
    `key=x ${SK_KEY}`,
    `?k%3D${SK_KEY}`,
  ].map(
    (input) => ["redacts_a_vendor_key_in_a_delimited_context", input, "abcdefghijklmnop"] as const,
  ),
  ...[
    join("stripe=", "rk", "_live_", STRIPE_TAIL),
    join("my_", "sk", "_live_", STRIPE_TAIL),
    join("?k%3D", "sk", "_live_", STRIPE_TAIL),
  ].map((input) => ["redacts_a_vendor_key_in_a_delimited_context", input, STRIPE_TAIL] as const),
  ...[
    "glpat",
    "gldt",
    "glrt",
    "glrtr",
    "glcbt",
    "glptt",
    "glft",
    "glwt",
    "gloas",
    "glsoat",
    "glagent",
    "glffct",
  ].flatMap((prefix) => [
    ["scrubs_gitlab_npm_and_pypi_tokens", `--token ${prefix}-${GL_TAIL}`, GL_TAIL] as const,
    [
      "scrubs_gitlab_npm_and_pypi_tokens",
      `--token ${prefix}-${GL_TAIL}${GL_ROUTE}`,
      GL_TAIL,
      "1a2b3c4d5",
    ] as const,
  ]),
  ...[
    `glab auth login --hostname gitlab.example.org --token ${glpat}`,
    `glab auth login --hostname gitlab.example.org --token ${glpat}${GL_ROUTE}`,
    `Private-Token: ${glpat}${GL_ROUTE}`,
    `Used ${glpat} in CI.`,
    `Used ${glpat}.`,
    `Used ${glpat}${GL_ROUTE}.`,
    `token: ${glpat}`,
  ].map((input) => ["scrubs_gitlab_npm_and_pypi_tokens", input, GL_TAIL, "1a2b3c4d5"] as const),
  ["scrubs_gitlab_npm_and_pypi_tokens", `npm token revoke ${join("np", "m_", NPM_TAIL)}`, NPM_TAIL],
  [
    "scrubs_gitlab_npm_and_pypi_tokens",
    `uv publish --token ${join("py", "pi-", "AgEIcHlwaS5vcmc", PYPI_TAIL, "abcdefghij")}`,
    PYPI_TAIL,
  ],
  [
    "scrubs_gitlab_npm_and_pypi_tokens",
    `poetry config pypi-token.testpypi ${join("py", "pi-", "AgENdGVzdC5weXBpLm9yZw", PYPI_TAIL)}`,
    PYPI_TAIL,
  ],
  [
    "pgp_private_key_block_is_redacted",
    join(
      "before\n-----BEGIN ",
      "PGP PRIVATE KEY BLOCK-----\nVersion: 1\n\n",
      FAKE_KEY_LINE,
      "\n-----END ",
      "PGP PRIVATE KEY BLOCK-----\nafter",
    ),
    FAKE_KEY_LINE,
  ],
  [
    "key_rules_run_before_token_rules_can_split_a_key_body",
    join(
      "-----BEGIN ",
      "PRIVATE KEY-----\nMIIE",
      "ey",
      "J",
      "A".repeat(50),
      "\n",
      FAKE_KEY_LINE,
      "\n",
    ),
    "eyJ",
    "A".repeat(20),
    FAKE_KEY_LINE,
  ],
  ...["aim_", "ams_", "amk_"].flatMap((prefix) => {
    const key = join(prefix.slice(0, 2), prefix.slice(2), AIM_TAIL);
    return [`title\u0007${key}`, `title\u001b[32m${key}`, `word%20${key}`, `prefixword${key}`].map(
      (input) =>
        [
          "a_key_glued_onto_a_word_by_a_stripped_character_is_still_redacted",
          input,
          AIM_TAIL,
        ] as const,
    );
  }),
  ...[`url?k=%20${join("AK", "IA", AWS_TAIL)}`, `set ${join("AK", "IA", AWS_TAIL)} here`].map(
    (input) =>
      [
        "a_key_glued_onto_a_word_by_a_stripped_character_is_still_redacted",
        input,
        "FAKEFAKE",
      ] as const,
  ),
  // Its cases 1 to 3.
  [
    "overlapping_credential_rules_redact_the_entire_outer_credential",
    join("word", "ai", "m_", Z19, "_s", "k-", A20),
    Z19,
    A20,
    "aim_",
  ],
  [
    "overlapping_credential_rules_redact_the_entire_outer_credential",
    join("Authorization: Bearer ", "ai", "m_", Z42, "A.YYYYYYY"),
    Z42,
    "YYYYYYY",
    "aim_",
  ],
  [
    "overlapping_credential_rules_redact_the_entire_outer_credential",
    join(
      "ey",
      "J",
      "A".repeat(17),
      "_s",
      "k-",
      "B".repeat(20),
      ".",
      "C".repeat(16),
      ".",
      "D".repeat(16),
    ),
    "eyJ",
    "C".repeat(16),
    "D".repeat(16),
  ],
  [
    "overlapping_credential_rules_redact_the_entire_outer_credential",
    join("ey", "J", "A".repeat(20), "_s", "k-", "B".repeat(20), "C".repeat(10), "="),
    "eyJ",
    "C".repeat(10),
  ],
  // Its case 5.
  ...[
    join("X-Api-Key: ", AIM_Z42),
    join("X-Api-Key: prefix1234_", AIM_Z42),
    join("token: ", AIM_Z42),
    join('token = "prefix_', AIM_Z42, '"'),
    join(
      String.raw`{"stdout":"{\"token\":\"`,
      AIM_Z42,
      String.raw`\",\"attempts\":0}\n","interrupted":false}`,
    ),
  ].map(
    (input) =>
      [
        "overlapping_credential_rules_redact_the_entire_outer_credential",
        input,
        Z42,
        "YYYYYYY",
        "prefix",
      ] as const,
  ),
  ...[
    join(
      String.raw`{"stdout":"{\"url\":\"http://127.0.0.1:0/hook?event=post-tool-use\",\"body\":\"...\",\"created_ms\":0,\"auth_mode\":\"static\",\"token\":\"`,
      HEX64,
      String.raw`\",\"attempts\":0}\n","stderr":"","interrupted":false}`,
    ),
    `{"token":"${HEX64}"}`,
    String.raw`{"stdout":"{\\\"token\\\":\\\"${HEX64}\\\"}"}`,
    `token = "${HEX64}"\n`,
    `token: '${HEX64}'\n`,
    `TOKEN=${HEX64}`,
  ].map((input) => ["ai_memorys_own_credentials_are_redacted", input, HEX64] as const),
  ...[`{"token":"${AIM_KEY}","id":"k1"}`, `$ cat hook-key\n${AIM_KEY}\n`].map(
    (input) => ["ai_memorys_own_credentials_are_redacted", input, AIM_TAIL] as const,
  ),
  ["ai_memorys_own_credentials_are_redacted", `Cookie: ai_memory_session=${AMS_KEY}`, AIM_TAIL],
  ...[
    `SECRET_KEY_BASE=${SKB_FAKE}`,
    `export SECRET_KEY_BASE=${SKB_FAKE}`,
    `SECRET_KEY_BASE: ${SKB_FAKE}`,
    `secret_key_base: ${SKB_FAKE}`,
    `secret_key_base = '${SKB_FAKE}'`,
    `  secret_key_base: "${SKB_FAKE}",`,
    `{"secret_key_base":"${SKB_FAKE}"}`,
    `:secret_key_base => "${SKB_FAKE}"`,
    `"SECRET_KEY_BASE" => "${SKB_FAKE}"`,
    `%{"secret_key_base" => "${SKB_FAKE}"}`,
    `"STRIPE_SECRET" => "${SKB_FAKE}"`,
  ].map((input) => ["scrubs_rails_and_phoenix_secret_key_base", input, SKB_FAKE] as const),
  ...[
    `{"password" => "${FAKE_VALUE}"}`,
    `{:password => '${FAKE_VALUE}'}`,
    `$cfg = ['password' => '${FAKE_VALUE}'];`,
    `password => ${FAKE_VALUE}`,
    `%{"apiKey" => "${FAKE_VALUE}"}`,
    `{'clientSecret'=>'${FAKE_VALUE}'}`,
  ].map(
    (input) => ["auth_header_pattern_accepts_a_hash_rocket_separator", input, FAKE_VALUE] as const,
  ),
  ["auth_header_pattern_accepts_a_hash_rocket_separator", `{"token" => "${HEX48}"}`, HEX48],
  // Ours differs: a `token` value under their bare-key floor is redacted.
  [
    "auth_header_pattern_accepts_a_hash_rocket_separator",
    '{"token" => "short-value"}',
    "short-value",
  ],
  ...(
    [
      [
        String.raw`{"stdout":"{\"db_password\": \"correct-horse-battery\"}\n","stderr":"","interrupted":false}`,
        "correct-horse-battery",
      ],
      [
        String.raw`{"stdout":"{\"OPENAI_API_KEY\": \"FAKEfake0123456789abcd\"}\n"}`,
        "FAKEfake0123456789abcd",
      ],
      [String.raw`{"stdout":"password = \"correct-horse-battery\"\n"}`, "correct-horse-battery"],
      [
        String.raw`{"stdout":"{\"Authorization\": \"Basic YWRtaW46c2VjcmV0cGFzc3dvcmQ=\"}\n"}`,
        "YWRtaW46c2VjcmV0cGFzc3dvcmQ=",
      ],
      [
        String.raw`{"stdout":"{\u0022api_key\u0022: \u0022FAKEfake0123456789abcdef\u0022}"}`,
        FAKE_VALUE,
      ],
      [
        String.raw`{"stdout":"{\"env\": \"{\\\"db_password\\\":\\\"correct-horse-battery\\\"}\"}\n"}`,
        "correct-horse-battery",
      ],
      [
        String.raw`{"stdout":"DB_HOST=localhost\nLITESTREAM_ACCESS_KEY_ID=fake0000fake0000fake0000fake0000\n"}`,
        "fake0000fake0000fake0000fake0000",
      ],
      [join(String.raw`{"stdout":"region=us-east-1\n`, FAKE_AWS_KEY, String.raw`\n"}`), AWS_TAIL],
      [String.raw`{"stdout":"> X-Api-Key:\tFAKEfake0123456789abcdef\n"}`, FAKE_VALUE],
    ] as const
  ).map(
    ([input, secret]) =>
      ["scrubs_secret_values_inside_an_escaped_json_tool_result", input, secret] as const,
  ),
  ...(
    [
      [
        String.raw`{"stdout":"{\"db_password\":\"correct-horse-battery\"}","stderr":"","interrupted":false}`,
        "correct-horse-battery",
      ],
      [
        join(
          String.raw`{"stdout":"{\"DB_PASSWORD\":\"`,
          FAKE_AWS_KEY,
          String.raw`\"}","stderr":"","interrupted":false}`,
        ),
        AWS_TAIL,
      ],
      [
        join(
          String.raw`{"stdout":"{\"db_password\":\"`,
          "sk",
          "-",
          FAKE_VALUE,
          String.raw`\"}","stderr":"","interrupted":false}`,
        ),
        FAKE_VALUE,
      ],
      [
        String.raw`{"stdout":"{\"SESSION_SECRET\":\"short\"}","stderr":"","interrupted":false}`,
        "short",
      ],
      [
        String.raw`{"stdout":"{\"env\":\"{\\\"DB_PASSWORD\\\":\\\"correct-horse-battery\\\"}\"}","stderr":"","interrupted":false}`,
        "correct-horse-battery",
      ],
      [
        String.raw`{"stdout":"{\"DB_PASSWORD\":\"a\\\"b\\\\c-correct-horse\"}","stderr":"","interrupted":false}`,
        "correct-horse",
      ],
    ] as const
  ).map(
    ([input, secret]) =>
      ["a_quoted_secret_in_compact_json_stops_at_its_closing_quote", input, secret] as const,
  ),
  [
    "a_quoted_secret_in_compact_json_stops_at_its_closing_quote",
    'DB_PASSWORD="correct horse battery"\nPORT=5432',
    "correct",
    "horse",
    "battery",
  ],
  ...(
    [
      [String.raw`JWT_SECRET="firstHALF\nSECONDHALFsecret"`, "SECONDHALFsecret"],
      [String.raw`export WEBHOOK_SECRET="abc\"SECONDHALFsecret"`, "SECONDHALFsecret"],
      [
        join("STRIPE_SECRET_KEY=", "sk", "_live_", String.raw`FAKE\tSECONDHALFsecret`),
        "SECONDHALFsecret",
      ],
      ['DB_PASSWORD="abc"SECRETTAIL', "SECRETTAIL"],
      ['DB_PASSWORD="abc"SECRETTAIL"more', "SECRETTAIL"],
    ] as const
  ).map(
    ([input, secret]) =>
      ["a_literal_escape_in_plain_text_never_shortens_a_redaction", input, secret] as const,
  ),
  ...[
    String.raw`{"JWT_SECRET":"firstHALF\nSECONDHALFsecret"}`,
    String.raw`"JWT_SECRET=firstHALF\nSECONDHALFsecret"`,
    join('["STRIPE_SECRET_KEY=', "sk", "_live_", String.raw`FAKE\tSECONDHALFsecret"]`),
    String.raw`["JWT_SECRET=firstHALF\r\nSECONDHALFsecret","keep"]`,
    String.raw`"JWT_SECRET=firstHALF\nSECONDHALFsecretcmQ="`,
    join("[".repeat(200), String.raw`"JWT_SECRET=firstHALF\nSECONDHALFsecret"`, "]".repeat(200)),
  ].map(
    (input) =>
      [
        "a_secret_continued_past_an_escape_in_a_json_body_is_redacted_whole",
        input,
        "SECONDHALF",
      ] as const,
  ),
  // Ours differs: no assertion on where the marker starts, which may be after the escape's
  // backslash: the secret is gone either way.
  [
    "a_redaction_never_starts_inside_an_escape",
    String.raw`note: DB_HOST=x\nDB_PASSWORD=hunter2hunter2 done`,
    "hunter2",
  ],
  ...[
    `        "SecretAccessKey": "${FAKE_VALUE}",`,
    `        "SessionToken": "${FAKE_VALUE}",`,
    `{"Version":1,"SecretAccessKey":"${FAKE_VALUE}","SessionToken":"${FAKE_VALUE}"}`,
    `{"secretAccessKey":"${FAKE_VALUE}","sessionToken":"${FAKE_VALUE}"}`,
    `Endpoint=sb://example.servicebus.windows.net/;SharedAccessKeyName=send;SharedAccessKey=${FAKE_VALUE}=`,
    `Endpoint=https://example.service.signalr.net;AccessKey=${FAKE_VALUE}=;Version=1.0;`,
    `{"accessToken":"${FAKE_VALUE}","refreshToken":"${FAKE_VALUE}"}`,
    String.raw`{"stdout":"{\n  \"SecretAccessKey\": \"${FAKE_VALUE}\"\n}\n"}`,
  ].map((input) => ["scrubs_auth_word_names_written_without_a_hyphen", input, FAKE_VALUE] as const),
  // Ours differs: `nextToken` with a credential-shaped value is redacted.
  [
    "names_without_an_auth_word_before_the_suffix_survive",
    `{"nextToken":"${FAKE_VALUE}"}`,
    FAKE_VALUE,
  ],
  // Ours differs: `accesskey="s"` is redacted.
  [
    "names_without_an_auth_word_before_the_suffix_survive",
    '<a href="/" accesskey="s">Home</a>',
    '"s"',
  ],
  ...[
    `{"clientId":"${NIL_UUID}","clientSecret":"${FAKE_VALUE}","tenantId":"${NIL_UUID}"}`,
    `    "ClientSecret": "${FAKE_VALUE}",`,
    `            client-secret: ${FAKE_VALUE}`,
    `spring.security.oauth2.client.registration.github.client-secret=${FAKE_VALUE}`,
    `{"consumerSecret":"${FAKE_VALUE}","appSecret":"${FAKE_VALUE}"}`,
    `{"apiSecret":"${FAKE_VALUE}"}`,
    String.raw`{"stdout":"{\n  \"clientSecret\": \"${FAKE_VALUE}\"\n}\n"}`,
  ].map((input) => ["scrubs_auth_word_secret_names", input, FAKE_VALUE] as const),
  // Ours differs: `existingSecret: <name>` is redacted.
  [
    "secret_names_without_an_auth_word_survive",
    "  existingSecret: my-release-postgresql",
    "my-release-postgresql",
  ],
  // Ours differs: `"clientSecret"` with a `${…}` placeholder is redacted.
  [
    "secret_names_without_an_auth_word_survive",
    join('  "clientSecret": "$', '{CLIENT_SECRET}",'),
    "{CLIENT_SECRET}",
  ],
  ...[
    `{'user': 'admin', 'password': '${FAKE_VALUE}'}`,
    `{ user: 'admin', password: '${FAKE_VALUE}', port: 5432 }`,
    `{ apiKey: '${FAKE_VALUE}', accessToken: '${FAKE_VALUE}' }`,
    `psycopg2.connect(host='db', password='${FAKE_VALUE}')`,
    `        'PASSWORD': '${FAKE_VALUE}',`,
    `password: '${FAKE_VALUE}'`,
    `export PASSWORD='${FAKE_VALUE}'`,
    `headers: { Authorization: 'Basic ${FAKE_VALUE}' }`,
    `{'user': 'admin', 'password': '${FAKE_VALUE}', 'port': 5432}`,
  ].map((input) => ["scrubs_single_quoted_auth_values", input, FAKE_VALUE] as const),
  [
    "scrubs_single_quoted_auth_values",
    join("{ apiKey: '", "sk", "-leak-0123456789abcdef0123' }"),
    "leak-0123456789abcdef0123",
  ],
  // Ours differs: `"token"` with a short word is redacted.
  [
    "a_bare_token_key_without_a_credential_is_left_alone",
    '{"token":"Hello","logprob":-0.12}',
    "Hello",
  ],
  // Ours differs: the escaped `\"token\"` with a short value is redacted.
  [
    "a_bare_token_key_without_a_credential_is_left_alone",
    String.raw`{"stdout":"{\"token\":\"short-lived\"}\n"}`,
    "short-lived",
  ],
  // Ours differs: a `Continuation-Token` header value is redacted.
  [
    "a_bare_token_key_without_a_credential_is_left_alone",
    "Continuation-Token: 0123456789abcdef0123456789abcdef0123456789",
    "0123456789abcdef0123456789",
  ],
];

/** Cut or pasted in part, a private key takes the rest of the text with it (theirs stops at the line). */
const UNTERMINATED_KEYS = [
  join(
    "$ head -3 key.pem\n-----BEGIN ",
    "PRIVATE KEY-----\n",
    FAKE_KEY_LINE,
    "\n",
    FAKE_KEY_LINE,
    "\n$ ls",
  ),
  join("-----BEGIN ", "RSA PRIVATE KEY-----\r\n", FAKE_KEY_LINE, "\r\n", FAKE_KEY_LINE, "\r\n"),
  join(
    '{"stdout":"-----BEGIN ',
    "OPENSSH PRIVATE KEY-----\\n",
    FAKE_KEY_LINE,
    "\\n",
    FAKE_KEY_LINE,
    '"}',
  ),
  join(
    "  -----BEGIN ",
    "EC PRIVATE KEY-----\n  ",
    FAKE_KEY_LINE,
    "\n  ",
    FAKE_KEY_LINE.slice(0, 20),
  ),
  join(
    "-----BEGIN ",
    "RSA PRIVATE KEY-----\nProc-Type: 4,ENCRYPTED\nDEK-Info: AES-128-CBC,0123456789ABCDEF\n\n",
    FAKE_KEY_LINE,
    "\n",
  ),
];

/** ai-memory's tests at 6510ede35 whose text must come out unchanged. */
const AI_MEMORY_KEPT: (readonly [test: string, input: string])[] = [
  ...[
    "procedures/triage-llama-server-connection-canceled-log-pair-task-release-lines-and-correlate-client-clock.md",
    "branch bible-qa-web@task-19-query-expansion",
    "_rules/organize-dotfiles-docs-by-task-and-strip-trivial-prose.md",
    "background-task-indexing-after-return",
    "storage-on-disk-reclaimable-pct",
    "task_live_progress_tracking_handler",
    "network_live_streaming_dashboard",
  ].map((input) => ["keeps_identifiers_that_merely_contain_a_sk_fragment", input] as const),
  ...[
    join("replace ", "gl", "pat-xxxx with your token"),
    join("https://example.com/sport/bodo-", "gl", "imt-wins-the-champions-league-final"),
    "npm_config_cache=/home/user/.npm npm_lifecycle_event=build",
    "uses: pypa/gh-action-pypi-publish@release/v1",
    "docs/pypi-trusted-publishing-with-github-actions-and-oidc-tokens.md",
  ].map((input) => ["leaves_gitlab_npm_and_pypi_lookalikes_alone", input] as const),
  ...[
    "RUN SECRET_KEY_BASE_DUMMY=1 ./bin/rails assets:precompile",
    "Rails.application.secret_key_base",
    "set SECRET_KEY_BASE before the first deploy",
    `sha256: ${HEX64}`,
  ].map((input) => ["secret_key_base_without_a_value_survives", input] as const),
  ["auth_header_pattern_accepts_a_hash_rocket_separator", `{"username" => "${FAKE_VALUE}"}`],
  ...[
    String.raw`{"stdout":"{\"Idempotency-Key\": \"00000000-0000-0000-0000-000000000000\"}\n"}`,
    String.raw`{"stdout":"{\"Access-Control-Allow-Credentials\": true}\n"}`,
    String.raw`{"stdout":"{\"password_hint\": \"see 1Password\"}\n"}`,
    String.raw`{"stdout":"C:\\Users\\me\\token.txt\n"}`,
    '{"stdout":"\\ud83d\\ude00 \\udead \\u12 \\x41 \\"}',
  ].map((input) => ["an_escaped_json_tool_result_without_a_secret_is_left_alone", input] as const),
  ...[
    '"PartitionKey": "tenant-a",',
    `IdempotencyKey: ${FAKE_VALUE}`,
    "SharedAccessKeyName=ListenOnly;EntityPath=orders",
    "accessToken: string;",
    "const accessToken = await auth.getAccessToken();",
  ].map((input) => ["names_without_an_auth_word_before_the_suffix_survive", input] as const),
  ...["      secret:\n        secretName: tls-certificates", "  clientSecret: string;"].map(
    (input) => ["secret_names_without_an_auth_word_survive", input] as const,
  ),
  ...[
    "fetch(url, { credentials: 'include' })",
    "{ password: '' }",
    "{ type: 'password', name: 'password', autocomplete: 'current-password' }",
    "input[type='password']",
    "passwordHint: 'Use 8 or more characters'",
    "the user's password isn't 'hunter2'",
  ].map((input) => ["single_quoted_values_without_a_secret_survive", input] as const),
  ...[
    '{"tokens":1234,"token_count":1234567890}',
    "token: the next word the model emits",
    join("let ", "ai", "m_target_position = ", "ai", "m_offset + 1;"),
    join("am", "s_ and ", "ai", "m_ are the key prefixes"),
  ].map((input) => ["a_bare_token_key_without_a_credential_is_left_alone", input] as const),
];

describe("sanitizeSecrets, ai-memory's cases at 6510ede35 (#46)", () => {
  it("redacts each secret and leaves a marker", () => {
    const failures = AI_MEMORY_REDACTED.filter(([, input, ...secrets]) => leaks(input, secrets));
    expect(failures.map(([test, input]) => `${test}: ${input}`)).toEqual([]);
  });

  it("redacts a private key with no end line up to the end of the text", () => {
    const failures = UNTERMINATED_KEYS.filter((input) => {
      const { text } = sanitizeSecrets(input);
      return !text.trimStart().endsWith("[REDACTED:private_key]") || text.includes(FAKE_KEY_LINE);
    });
    expect(failures).toEqual([]);
  });

  it("leaves their ordinary text alone", () => {
    const failures = AI_MEMORY_KEPT.filter(([, input]) => {
      const { text, redactions } = sanitizeSecrets(input);
      return text !== input || redactions !== 0;
    });
    expect(failures.map(([test, input]) => `${test}: ${input}`)).toEqual([]);
  });

  it("strips the characters that hide text (characters_that_hide_text_are_stripped)", () => {
    const hidden = [..."hidden note"]
      .map((c) => String.fromCodePoint(0xe0000 + (c.codePointAt(0) ?? 0)))
      .join("");
    expect(sanitizeSecrets(`visible${hidden} text`).text).toBe("visible text");
    expect(sanitizeSecrets("a\u2062b\ufeffc").text).toBe("abc");
    expect(sanitizeSecrets("\u{1f3f4}\u{e0067}\u{e0062} x").text).toBe("\u{1f3f4} x");
  });
});

const BODY = "Ab1Cd2Ef3Gh4Ij5Kl6Mn7Op8Qr9St0Uv1Wx2Yz3";
const HEX = "0123456789abcdef";
const SK_BODY = join("sk", "-", BODY);
const GITHUB_TOKEN = join("gh", "p_", BODY);
const AWS_BODY = BODY.toUpperCase().slice(0, 16);
const AWS_KEY = join("AK", "IA", AWS_BODY);
/**
 * One credential for each shaped rule of `sanitize.ts`, except `bearer_token` and the URL rules. A
 * new shaped rule brings its line here.
 */
const SHAPED: readonly string[] = [
  join("sk", "_live_", BODY),
  SK_BODY,
  GITHUB_TOKEN,
  join("github", "_pat_", BODY),
  join("gl", "pat-", BODY),
  AWS_KEY,
  join("AI", "za", BODY),
  join("AQ", ".Ab", BODY),
  join("1/", "/", BODY),
  join("ya", "29.", BODY),
  join("EA", "A", BODY),
  join("npm", "_", BODY),
  join("hf", "_", BODY),
  join("S", "G.", BODY, ".", BODY),
  join("wh", "sec_", BODY),
  join("do", "p_v1_", HEX.repeat(4)),
  join("shp", "at_", HEX.repeat(2)),
  join("py", "pi-AgE", BODY, BODY),
  join("sb", "_secret_", BODY),
  join("lin", "_api_", BODY, "a"),
  join("nt", "n_", BODY, "ab"),
  join("PM", "AK-", HEX, HEX.slice(0, 8), "-", HEX, HEX, "01"),
  join("GOC", "SPX-", BODY.slice(0, 28)),
  join("S", "K", HEX.repeat(2)),
  join("gs", "k_", BODY),
  join("12345678", ":", "AA", BODY),
  join("pit", "-01234567-0123-0123-0123-0123456789ab"),
  join("xo", "xb-", BODY),
  join("xa", "pp-", BODY),
  join("ey", "J", BODY, ".", BODY, ".", BODY),
  join("ey", "J", BODY, BODY),
  join("ai", "m_", BODY, BODY),
];
/** What a credential can have glued to its end. `&` and `#` start another part of a URL. */
const GLUED = [..."~.+/=-_!$%:@^,;|"];
/** After `Bearer `, the scheme's characters do not include `:`. */
const attached = (context: string) =>
  SHAPED.filter((credential) => context !== "Bearer " || !credential.includes(":")).flatMap(
    (credential) => GLUED.map((glue) => `${context}${credential}${glue}restoXyz`),
  );

/** Where a credential with attached text is written. */
const CONTEXTS = ["Bearer ", "password: ", "token: ", "API_KEY=", "X-Api-Key: "];

describe("sanitizeSecrets, text attached to a credential (#46)", () => {
  it.each(CONTEXTS)("redacts the attached text after %j", (context) => {
    const failures = attached(context).filter((input) =>
      sanitizeSecrets(input).text.includes("restoXyz"),
    );
    expect(failures).toEqual([]);
  });
});

const VALUE = tail(24);
const SKB_VALUE = tail(48);
/** The 7 rows and the 6 regression cases of the input comment on #46, and what must be gone. */
const INPUT_COMMENT: (readonly [label: string, input: string, ...secrets: string[]])[] = [
  ["the arrow, single quotes", `'token' => '${VALUE}'`, VALUE],
  ["the arrow, double quotes", `"password" => "${VALUE}"`, VALUE],
  ["a quoted header with Basic", `{'Authorization': 'Basic ${VALUE}'}`, VALUE],
  ["a quoted header with Basic, in double quotes", `{"Authorization": "Basic ${VALUE}"}`, VALUE],
  ["JSON inside a string", `"{\\"password\\": \\"${VALUE}\\"}"`, VALUE],
  ["secret_key_base", `secret_key_base: ${SKB_VALUE}`, SKB_VALUE.slice(-16)],
  ["attached text under a name", `password: ${join("sk", "-", VALUE)}.restoXyz`, VALUE, "restoXyz"],
  ["attached text after Bearer", `Bearer ${join("gh", "p_", VALUE)}~restoXyz`, VALUE, "restoXyz"],
  ["a quoted uppercase password name", `'PASSWORD': '${VALUE}'`, VALUE],
  ["Authorization: Basic, without quotes", `Authorization: Basic ${VALUE}`, VALUE],
  ["a quoted Authorization, with => and Bearer", `'Authorization' => 'Bearer ${VALUE}'`, VALUE],
  [
    "an API key with attached text after Bearer",
    `Bearer ${join("sk", "-", VALUE)}.restoXyz`,
    VALUE,
    "restoXyz",
  ],
  [
    "an API key with attached text in a URL's credentials",
    `https://deploy:${join("sk", "-", VALUE)}.restoXyz@example.com/repo`,
    VALUE,
    "restoXyz",
  ],
  ["two keys glued together", `${join("sk", "-", VALUE)}${join("gh", "p_", VALUE)}`, VALUE],
];

describe("sanitizeSecrets, the cases of the input comment (#46)", () => {
  it.each(INPUT_COMMENT)("redacts %s", (_label, input, ...secrets) => {
    expect(leaks(input, secrets)).toBe(false);
  });
});

/** The matrix of group 3: name, separator and value, each plain or wrapped. */
const MATRIX_VALUES = ["a1B2c3D4e5F6g7", "kT-mR_wQ.zPxNv"];
const matrix = () => {
  const names = [
    "password",
    "senha",
    "senha do wifi",
    "token",
    "accessToken",
    "api_key",
    "API_KEY",
    "X-Api-Key",
    "Authorization",
    "client-secret",
    "chave de api",
    "DB_PASSWORD",
  ];
  const nameMarks = ["", '"', "'", "**", "`", '\\"'];
  const separators = [":", "=", " = ", " => ", "=>", " := "];
  const valueMarks = [
    ["", ""],
    ['"', '"'],
    ["'", "'"],
    ["`", "`"],
    ['\\"', '\\"'],
    ["' '", ""],
  ];
  return names.flatMap((name) =>
    nameMarks.flatMap((mark) =>
      separators.flatMap((separator) =>
        MATRIX_VALUES.flatMap((value) =>
          valueMarks.map(
            ([open, close]) =>
              [`${mark}${name}${mark}${separator}${open}${value}${close}`, value] as const,
          ),
        ),
      ),
    ),
  );
};

describe("sanitizeSecrets, names, quotes, separators and values (#46)", () => {
  it("redacts every combination", () => {
    const inputs = matrix();
    expect(inputs).toHaveLength(5_184);
    const failures = inputs.filter(([input, value]) => leaks(input, [value.slice(3)]));
    expect(failures.map(([input]) => input)).toEqual([]);
  });
});

/** Ordinary sentences that mention a password, a token or a key, and must come out whole. */
const STAYS = [
  // D1: the words that open a sentence.
  "Regra de senha: no mínimo 12 caracteres.",
  "Senha: pedir ao suporte.",
  "**Senha:** pedir ao suporte.",
  "Senha: 12 caracteres, no mínimo.",
  "access_token: expira em 1 hora",
  "Senha: ver no 1Password.",
  // A place where the secret lives.
  "A senha do wifi fica no 1Password, no cofre da casa.",
  "senha do banco: op://Casa/banco/password",
  "senha: 1Password (cofre Casa)",
  // The word before the colon is not the name.
  "Senha expirada: trocar até sexta.",
  "The password policy: rotate every year.",
  // A count.
  "Limite do token: 4.000 caracteres.",
  "max_tokens: 4096",
  "Contexto em tokens: 128k",
  "prompt tokens: 1200, completion tokens: 300",
  "The token count is 4096.",
  // A letters-only word.
  "O token expira em 24 horas.",
  "Token: expirado.",
  "api key: pending",
  // A flow.
  "fluxo: login => senha => token",
  // A database's key.
  "primary_key: id",
  "partition_key=tenant-a",
  // Markdown that titles a list item.
  "- **Segredos:** `secrecy`, comparação em tempo constante.",
  "- **`gh auth token`:** `gh auth token`, depois o login.",
  "- **`DEPLOY_KEY`:** the private half of a key pair.",
  "**Token:** `expirado`",
];
/** Two whole notes, built from the sentences above. */
const STAYS_NOTES = [
  [
    "# Acessos da casa",
    "",
    "A senha do wifi fica no 1Password, no cofre da casa.",
    "",
    "- **Senha:** pedir ao suporte.",
    "- **Segredos:** `secrecy`, comparação em tempo constante.",
    "- **`gh auth token`:** `gh auth token`, depois o login.",
    "- Regra de senha: no mínimo 12 caracteres.",
    "- O token expira em 24 horas. Limite do token: 4.000 caracteres.",
    "",
    "senha do banco: op://Casa/banco/password",
    "fluxo: login => senha => token",
  ].join("\n"),
  [
    "# Deploy notes",
    "",
    "The password policy: rotate every year. The token count is 4096.",
    "",
    "- **`DEPLOY_KEY`:** the private half of a key pair.",
    "- **Token:** `expirado`",
    "- api key: pending",
    "- max_tokens: 4096",
    "- prompt tokens: 1200, completion tokens: 300",
    "",
    "primary_key: id",
    "partition_key=tenant-a",
  ].join("\n"),
];

describe("sanitizeSecrets, what stays (#46)", () => {
  it.each([
    "branch task-19-query-expansion",
    "task-query-expansion-for-notes",
    ...STAYS,
    ...STAYS_NOTES,
  ])("leaves %j alone", (ordinary) => {
    expect(sanitizeSecrets(ordinary)).toEqual({ text: ordinary, redactions: 0 });
  });
});

/** D1, the redacted side: what follows the name, and must be gone. */
const D1_REDACTED: (readonly [input: string, secret: string])[] = [
  ["senha: abacaxi", "abacaxi"],
  ["senha: abacaxi\nusuário: ana", "abacaxi"],
  ["senha: abacaxi, usuário: ana", "abacaxi"],
  ["senha: abacaxi é do banco de teste", "abacaxi"],
  ["senha: ver", "ver"],
  // The list of words applies only after ": ".
  ["senha = ver no cofre", "ver"],
  ["Senha: combinada com o suporte.", "combinada"],
  ["Senha: pendente.", "pendente"],
];

describe("sanitizeSecrets, D1, the words that open a sentence (#46)", () => {
  it.each(D1_REDACTED)("redacts the value in %j", (input, secret) => {
    expect(leaks(input, [secret])).toBe(false);
  });
});

describe("sanitizeSecrets, counting (#46)", () => {
  it("counts two credentials that overlap as one, and two apart as two", () => {
    expect(sanitizeSecrets(join("ai", "m_", Z19, "_s", "k-", A20)).redactions).toBe(1);
    expect(sanitizeSecrets(`${SK_BODY} e ${GITHUB_TOKEN}`).redactions).toBe(2);
  });

  it("counts a credential with attached text under a name as two", () => {
    expect(sanitizeSecrets(`password: ${SK_BODY}.resto`).redactions).toBe(2);
  });
});

/** The texts of group 8: mulberry32 from the seed 46, each joining 3 to 11 fragments. */
const generated = () => {
  let seed = 46;
  const random = (n: number) => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % n;
  };
  const T = "Ab1".repeat(14).slice(0, 40);
  const FRAGMENTS = [
    "senha",
    "password",
    "token",
    "api key",
    "X-Api-Key",
    "DB_PASSWORD",
    "db_token",
    "Authorization",
    "Basic ",
    "Bearer ",
    "a senha \u00e9 ",
    "the token is ",
    "aws ",
    "cloudflare ",
    T,
    "a".repeat(40),
    `${"a1b2c3d".repeat(5)}ab`,
    join("gh", "p_", "a1".repeat(12)),
    join("sk", "-", "a1".repeat(12)),
    join("AK", "IA", "Q".repeat(16)),
    ": ",
    ":",
    "=",
    " = ",
    " => ",
    "=>",
    " ",
    " ",
    "\n",
    '"',
    "'",
    "`",
    "**",
    '\\"',
    "\\n",
    "ver",
    "no",
    "12",
    "caracteres",
    "abacaxi",
    "a1b2c3d4",
    "x!y@z",
    ",",
    ";",
    ".",
    "|",
    "&",
    "[",
    "]",
    "{",
    "}",
    "op://",
    "1Password",
    "--token ",
    "secret_key_base",
    "4.000",
    "tokens",
    "do wifi",
    "\u00e9 ",
    join("-----BEGIN ", "PRIVATE KEY-----"),
    join("-----END ", "PRIVATE KEY-----"),
    "https://u:",
    "@h",
    "[REDACTED:x]",
    "cookie: a=",
    "-u a:",
  ];
  const texts: string[] = [];
  for (let i = 0; i < 20_000; i++) {
    let text = "";
    const parts = 3 + random(9);
    for (let j = 0; j < parts; j++) text += FRAGMENTS[random(FRAGMENTS.length)];
    texts.push(text);
  }
  return texts;
};

/** True when filtering the text a second time changes it, or counts a redaction. */
const unsettled = (input: string) => {
  const once = sanitizeSecrets(input);
  const twice = sanitizeSecrets(once.text);
  return twice.text !== once.text || twice.redactions !== 0;
};

/** Names spaced from their value as far as main's filter read them: any run of white space. */
const SPACED_NAMES = [
  "DB_PASSWORD",
  "api_key",
  "MY_SECRET",
  "password",
  "senha",
  '"password"',
  "secret",
  "token",
  "X-Api-Key",
  "Authorization",
];
const GAPS = [" ".repeat(21), " ".repeat(1_000), "\t".repeat(30), `\n${" ".repeat(30)}`];
const SPACED = SPACED_NAMES.flatMap((name) =>
  GAPS.flatMap((gap) => [
    `${name}${gap}: ${FAKE_VALUE}`,
    `${name}:${gap}${FAKE_VALUE}`,
    `${name} =${gap}"${FAKE_VALUE}"`,
  ]),
);
/** A longer name that ends in a database key's name is not one. */
const PREFIXED_KEYS = [
  "AZURE_STORAGE_PRIMARY_KEY",
  "MASTER_CACHE_KEY",
  "X_PUBLIC_KEY",
  "user_primary_key",
  "SESSION_UNIQUE_KEY",
].map((name) => `${name}=${FAKE_VALUE}`);

describe("sanitizeSecrets, as far as main's filter reaches (#46)", () => {
  it.each(SPACED)("redacts the value in %j", (input) => {
    expect(leaks(input, [FAKE_VALUE])).toBe(false);
  });

  it.each(PREFIXED_KEYS)("redacts %s", (input) => {
    expect(leaks(input, [FAKE_VALUE])).toBe(false);
  });
});

describe("sanitizeSecrets, idempotency (#46)", () => {
  it("changes nothing the second time, on the inputs of the other groups", () => {
    const inputs = [
      ...AI_MEMORY_REDACTED.map(([, input]) => input),
      ...UNTERMINATED_KEYS,
      ...AI_MEMORY_KEPT.map(([, input]) => input),
      ...CONTEXTS.flatMap(attached),
      ...INPUT_COMMENT.map(([, input]) => input),
      ...matrix().map(([input]) => input),
      ...STAYS,
      ...STAYS_NOTES,
      ...D1_REDACTED.map(([input]) => input),
      ...SPACED,
      ...PREFIXED_KEYS,
    ];
    expect(inputs.filter(unsettled)).toEqual([]);
  });

  it("redacts an AWS key right before a GitHub token, which takes a second pass", () => {
    const input = `${AWS_KEY}${GITHUB_TOKEN}`;
    expect(leaks(input, [AWS_BODY, BODY])).toBe(false);
    expect(unsettled(input)).toBe(false);
  });

  it("changes nothing the second time, on 20,000 random texts", () => {
    expect(generated().filter(unsettled)).toEqual([]);
  });
});

/** The size of a text built to slow the filter down: one with a quadratic time takes tens of seconds. */
const SLOW_SIZE = 262_144;
const repeated = (piece: string) =>
  piece.repeat(Math.ceil(SLOW_SIZE / piece.length)).slice(0, SLOW_SIZE);
const after = (start: string, piece: string) => (start + repeated(piece)).slice(0, SLOW_SIZE);

describe("sanitizeSecrets, slow texts (#46)", () => {
  it.each([
    ...[
      join("ey", "J"),
      join("xs", "k-a"),
      join("gl", "imt-aaaaaaaa"),
      join("ai", "m_"),
      join("-----BEGIN ", "PRIVATE KEY-----"),
      "https://a:b",
      join("Bearer ", "a".repeat(16), "~"),
      "A_KEY",
      "primary_",
      "client-",
      "secret_key_base ",
      "--token ",
      "token:a",
      "senha => ",
      "senha: no ",
      "senha: 12 ",
      "senha: \u{1f600}a1 ",
      "password=' '",
      'api_key="a\\"b" ',
      "tokens: 4.000 ",
      "senha: [REDACTED:x].a ",
      "**senha:** ",
      "token do wifi ",
      "a senha nova é ",
      `senha:${" ".repeat(30)}`,
      "X_PRIMARY_KEY=",
    ].map((piece) => [`${JSON.stringify(piece)} repeated`, repeated(piece)] as const),
    ...(
      [
        [join("sk", "-"), "a"],
        [join("gl", "pat-", "a".repeat(20)), ".a"],
        ["password", "\\"],
        ['password="', "a b"],
        ['password="', "a"],
        ["password=", '"'],
        ["senha:", "*"],
        ["senha: `", "a "],
        ["senha ", "palavra "],
        ["senha do ", "wifi "],
        ["token", " = "],
        ["token", "\\n"],
        ["tokens: ", "4."],
        ["aws ", "a1b2"],
        ["DB_PASSWORD", " "],
        ["senha:", "\t"],
        ["token", "\n "],
      ] as const
    ).map(
      ([start, piece]) => [`${JSON.stringify(piece)} after ${start}`, after(start, piece)] as const,
    ),
    ["the text of two passes", repeated(`${AWS_KEY}${GITHUB_TOKEN} `)] as const,
  ])("filters %s in under five seconds", (_label, text) => {
    const started = performance.now();
    sanitizeSecrets(text);
    expect(performance.now() - started).toBeLessThan(5_000);
  });
});
