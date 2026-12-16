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
/**
 * One credential for each shaped rule of `sanitize.ts`, except `bearer_token` and the URL rules. A
 * new shaped rule brings its line here.
 */
const SK_BODY = join("sk", "-", BODY);
const GITHUB_TOKEN = join("gh", "p_", BODY);
const AWS_BODY = BODY.toUpperCase().slice(0, 16);
const AWS_KEY = join("AK", "IA", AWS_BODY);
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
/** The contexts of the attached text: the scheme's characters do not include `:`. */
const attached = (context: string) =>
  SHAPED.filter((credential) => context !== "Bearer " || !credential.includes(":")).flatMap(
    (credential) => GLUED.map((glue) => `${context}${credential}${glue}restoXyz`),
  );

describe("sanitizeSecrets, text attached to a credential (#46)", () => {
  it.each(["Bearer "])("redacts the attached text after %j", (context) => {
    const failures = attached(context).filter((input) =>
      sanitizeSecrets(input).text.includes("restoXyz"),
    );
    expect(failures).toEqual([]);
  });
});

describe("sanitizeSecrets, what stays (#46)", () => {
  it.each(["branch task-19-query-expansion", "task-query-expansion-for-notes"])(
    "leaves %j alone",
    (ordinary) => {
      expect(sanitizeSecrets(ordinary)).toEqual({ text: ordinary, redactions: 0 });
    },
  );
});

describe("sanitizeSecrets, counting (#46)", () => {
  it("counts two credentials that overlap as one, and two apart as two", () => {
    expect(sanitizeSecrets(join("ai", "m_", Z19, "_s", "k-", A20)).redactions).toBe(1);
    expect(sanitizeSecrets(`${SK_BODY} e ${GITHUB_TOKEN}`).redactions).toBe(2);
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

describe("sanitizeSecrets, idempotency (#46)", () => {
  it("changes nothing the second time, on the inputs of the other groups", () => {
    const inputs = [
      ...AI_MEMORY_REDACTED.map(([, input]) => input),
      ...UNTERMINATED_KEYS,
      ...attached("Bearer "),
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
    ].map((piece) => [`${JSON.stringify(piece)} repeated`, repeated(piece)] as const),
    ...(
      [
        [join("sk", "-"), "a"],
        [join("gl", "pat-", "a".repeat(20)), ".a"],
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
