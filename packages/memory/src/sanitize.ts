// biome-ignore-all lint/suspicious/noControlCharactersInRegex: this file matches control characters on purpose
// The secrets sanitizer for captured conversations (ADR-0020 §4: secrets only, no personal-data
// gate). Translated from ai-memory's `sanitize.rs` at 6510ede35
// (https://github.com/akitaonrails/ai-memory/blob/6510ede35f23986e1230564cbd4f634346c04dde/crates/ai-memory-core/src/sanitize.rs).
// - From there: the keys before the other rules, overlapping credentials joined into one marker,
//   its newer prefixes, `secret_key_base`, the `=>` separator, names that end in `-secret`, single
//   quotes, and a quoted value up to its closing quote.
// - Changed: escaped JSON is read in place, not through a decoded copy of the text, and `sk-` or
//   `glimt-` inside a word needs a key's shape after it. Left out: keeping the rest of a JSON line
//   parseable, escapes in the middle of a credential, the allowlist and custom patterns.
// - Ours: each pattern runs only when the text holds one of its literal markers, as hermes-agent's
//   `redact.py` gates its own, and quantifiers are bounded, because V8's regexes backtrack; an
//   unterminated private key goes to the end of the text; passwords in Portuguese, Spanish and
//   English prose and fields, more vendor prefixes, cookies, credentials in a curl command or as a
//   URL's user, and 40-character keys next to "AWS" or "Cloudflare"; text normalized to NFC, with
//   no invisible characters, so none can split or hide a secret.
// - To keep ordinary notes whole, some secrets stay: D1 and "What becomes looser" in issue #46.
//
// ai-memory is MIT licensed:
// Copyright (c) 2026 Fabio Akita
// Permission is hereby granted, free of charge, to any person obtaining a copy of this software and
// associated documentation files (the "Software"), to deal in the Software without restriction,
// including without limitation the rights to use, copy, modify, merge, publish, distribute,
// sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions: The above copyright notice and this
// permission notice shall be included in all copies or substantial portions of the Software.
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT
// NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
// NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM,
// DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT
// OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

/** Terminal escape sequences, removed whole so a colour code leaves nothing behind. */
const ESCAPES =
  /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-Z\\-_]/g;
/**
 * Characters that show nothing and could split or hide a secret: C0 and C1 controls but tab,
 * newline and carriage return; DEL; the Braille blank; and Unicode's default-ignorable code points
 * (zero-width spaces and joiners, bidirectional controls, variation selectors, fillers, tag
 * characters, the BOM). Emoji joined by a zero-width joiner come apart, which costs only their
 * look. The property stays outside a character class: in workerd, a class holding a Unicode
 * property matched astral characters inconsistently.
 */
const INVISIBLE =
  /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u2800]|\p{Default_Ignorable_Code_Point}/gu;

/** Text as it shows: normalized to NFC, without terminal escapes or invisible characters. */
export function visibleText(input: string): string {
  return input.normalize("NFC").replace(ESCAPES, "").replace(INVISIBLE, "");
}

interface Rule {
  kind: string;
  pattern: RegExp;
  /** Lowercase markers; the pattern runs only when the lowercased text holds one. */
  markers: readonly string[];
}

/** What a password is for, between its name and its value: "do wifi", "for gmail account". */
const FOR = String.raw`(?:\s+(?:do|da|de|dos|das|no|na|for|of|para|del)(?:\s+[\p{L}\p{N}._@-]{1,30}){1,3})?`;
/** Up to four words between a password's name and its verb: "a senha nova do banco é x". */
const FILLER = String.raw`(?:\s+[\p{L}\p{N}._@-]{1,30}){0,4}?`;
/** The verb in "a senha é x", "the password is: x". A bare "e" is "and", not "é". */
const VERB = String.raw`\s+(?:é|eh|is|es|era|was|está|fica)\s*[:=]?\s*`;

/** A quote, escaped or not. */
const Q = String.raw`(?:\\{0,8}["']|\\{1,8}u002[27])`;
/** What wraps a name, or comes before a value: quotes, bold, code. */
const WRAPS = String.raw`(?:[*_\x60]|${Q}){0,3}`;
/** Any run of white space, as main reads it, and up to 20 escaped tabs or line breaks. */
const WS = String.raw`\s*(?:\\{1,8}[nrt]\s*){0,20}`;
const SEP = `${WS}(?:=>|={1,3}(?![=>])|:=|:(?!=))${WS}`;
/** The start of a word, also right after an escaped line break. */
const START = String.raw`(?:\b|(?<=\\[nrt]))`;
/** What ends a value: a space, a quote, a bracket, or punctuation. */
const GLUE = String.raw`(?:[^\s"'\x60,;:.!?)}\]>*|<\\]|(?:[:.!?\\]|[,;|*](?![\w-]{1,40}["']?\s{0,3}[:=]))(?=[^\s"'\x60,;:.!?)}\]>*|<\\]))`;
const MARKER = String.raw`\[REDACTED:[a-z0-9_]{1,40}\]`;
/** Kept: a marker alone, a place where the secret lives, an empty pair of quotes, bare emphasis. */
const NOT_A_VALUE = String.raw`(?!${Q}?${MARKER}(?!${GLUE})|op:\/\/|1[Pp]assword(?!\w|${GLUE})|\\{0,8}["'\x60]\s{0,3}\\{0,8}["'\x60](?!${GLUE})|[*_]{1,3}(?:\s|$))`;
/** A marker glued to more of the value: it goes whole. */
const COMPOSITE = String.raw`(?:${MARKER}){1,4}${GLUE}\S{0,400}`;
const NOT_A_WORD = String.raw`(?=\S*\d|\S*[\x21-\x2f\x3a-\x40\x5b-\x60\x7b-\x7e]\S)`;
/** A quoted value of `min` characters or more: spaces, escapes and what is glued to its end. */
const quoted = (min: number) =>
  [
    String.raw`(?:"\s{1,3}"|'\s{1,3}')(?=${GLUE})${NOT_A_VALUE}(?:[^"'\n]{1,400}["']|\S{1,400})`,
    ...['"', "'"].flatMap((q) => [
      String.raw`${q}${NOT_A_VALUE}(?=[^${q}\n]{0,200}[^\s${q}\\])(?:[^${q}\\\n]|\\.){${min},400}${q}(?:${GLUE}\S{0,400})?`,
      String.raw`\\{1,8}${q}${NOT_A_VALUE}(?=[^${q}\n]{0,200}[^\s${q}\\])[^${q}\n]{${min},400}${q}(?:${GLUE}\S{0,400})?`,
    ]),
    String.raw`\\{1,8}u002[27]${NOT_A_VALUE}[^\n]{${min},400}?\\{1,8}u002[27]`,
  ].join("|");
/**
 * A value in a code span. Backticks also wrap commands, so only under a password's name may the
 * span hold spaces. After bold, which also titles a list item, the word must look like a value.
 */
const PHRASE = String.raw`\x60(?=\S)${NOT_A_VALUE}[^\x60\n]{0,400}[^\x60\s]\x60(?:${GLUE}\S{0,400})?`;
const WORD = String.raw`\x60${NOT_A_VALUE}(?:(?<![*_][ \t]{0,3}\x60)|(?=[^\x60\s]*\d|[^\x60\s]*[\x21-\x2f\x3a-\x40\x5b-\x5f\x7b-\x7e][^\x60\s]))[^\x60\s]{2,400}\x60(?:${GLUE}\S{0,400})?`;
/** Words that open a sentence after "senha: ", when more text follows: "ver no cofre", "the same". */
const OPENERS = [
  "a|à|ao|aos|as|o|os|um|uma|e|é|em|no|na|nos|nas|do|da|de|dos|das|com|sem|por|para|pelo|pela|só|não|nunca|sempre|expira",
  "ver|veja|vide|pedir|peça|trocar|troque|mudar|mude|usar|guardar|guardada|guardado|salva|salvo|está|fica|foi|deve|mesma|mesmo|igual|qualquer|cada|quando|se|que|mínimo|máximo",
  "the|an|it|its|is|in|on|of|for|to|at|by|and|or|if|not|never|always|see|ask|use|same|stored|kept|must|should|any|your|my|our|this|that|when|with|without|from|only|rotate|change|minimum|expires",
  "el|la|los|las|un|una|y|en|del|con|sin|cambiar|misma|mismo",
].join("|");
const UNITS = "caracteres|d[íi]gitos|letras|dias|horas|characters|digits|letters|days|hours";
const SENTENCE = String.raw`(?!(?<=:[*_]{0,3}[ \t]{1,3})(?:[«“(]?(?:${OPENERS})[ \t]+\S|\d{1,2}[ \t]+(?:${UNITS})(?!\p{L})))`;
/** A grouped number ("4.000"), or any number after "tokens": a count. */
const GROUPED = String.raw`~?\d{1,3}(?:[.,]\d{3})+(?![\w.,]*[A-Za-z_])`;
const COUNT = String.raw`~?\d[\d.,]*[kKmM]?(?![\w@#$%&*!+=/-])`;
/** A key's body, when a letter comes right before its prefix: 16 characters in a row, one a digit. */
const KEYISH = String.raw`[A-Za-z0-9_-]{0,60}?(?=[A-Za-z]{0,15}\d)[A-Za-z0-9]{16}`;
/** Not inside a word, unless what follows is key-shaped: "task-…" ends in "sk-". */
const keyStart = (prefix: string) =>
  String.raw`(?:(?<![A-Za-z])|(?<=%[0-9A-Fa-f]{2}|\\[nrt])|(?=${prefix}${KEYISH}))`;
/** A field's name, maybe in quotes, bold or code, and what it is for. */
const field = (names: string) => `${WRAPS}${START}[A-Za-z0-9_-]{0,40}?(?:${names})s?${FOR}${WRAPS}`;
/** Emphasis between the separator and the value: "**senha:** x". */
const LEAD = String.raw`(?:[*_]{1,3}[ \t]{0,3})?`;
/**
 * A separator and a value: quoted, glued to a marker, or bare. After "=>", a bare word stays: the
 * arrow also draws a flow ("login => senha => token").
 */
const value = (min: number, code: string, bare: string) =>
  String.raw`${SEP}${LEAD}(?:${quoted(min)}|${code}|\[?${COMPOSITE}|(?!\x60[^\x60\n]{0,400}\x60)(?:(?<!=>[*_]{0,3}\s[\s*_]{0,24})|${NOT_A_WORD})${NOT_A_VALUE}${bare})`;

/** Short names of a password, not inside a word: "bypass" is none. */
const SHORT = String.raw`(?:(?<![A-Za-z])|(?<=\\[nrt]))(?:pass|pwd)`;

/** Their own shape says what they are. */
const KEY_RULES: readonly Rule[] = [
  // Up to the key's end; without one, cut or pasted in part, the rest of the text goes.
  {
    kind: "private_key",
    pattern:
      /-----BEGIN [A-Z ]{0,40}PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z ]{0,40}PRIVATE KEY(?: BLOCK)?-----|$)/g,
    markers: ["private key"],
  },
  // A key's body pasted without its header: DER keys start "MII" in base64, OpenSSH ones
  // "openssh-key-v1". The lines it wraps onto go with it, each one all base64, up to 100: a
  // session page shows 2,000 characters of a message (#326), most of a key.
  {
    kind: "private_key",
    pattern:
      /MII[A-Za-z0-9+/]{60,}={0,2}(?:[ \t]*\r?\n[ \t]*[A-Za-z0-9+/]{4,}={0,2}(?=[ \t]*(?:\r?\n|$))){0,100}/g,
    markers: ["mii"],
  },
  {
    kind: "private_key",
    pattern:
      /b3BlbnNzaC1rZXktdjE[A-Za-z0-9+/]{20,}={0,2}(?:[ \t]*\r?\n[ \t]*[A-Za-z0-9+/]{4,}={0,2}(?=[ \t]*(?:\r?\n|$))){0,100}/g,
    markers: ["b3blbnnzac1rzxktdje"],
  },
];

/**
 * Credentials known by their shape, matched on one snapshot. A new rule brings its line to the
 * table of attached text in `test/sanitize.test.ts`.
 */
const SHAPED_RULES: readonly Rule[] = [
  {
    kind: "bearer_token",
    pattern: new RegExp(
      `bearer\\s+[A-Za-z0-9._~+/=-]{16,}(?:(?!\\\\[nrt])${GLUE}\\S{0,400})?`,
      "gi",
    ),
    markers: ["bearer"],
  },
  {
    kind: "stripe_key",
    pattern: new RegExp(
      `${keyStart("(?:sk|rk)_(?:live|test)_")}(?:sk|rk)_(?:live|test)_[A-Za-z0-9_-]{16,}`,
      "g",
    ),
    markers: ["_live_", "_test_"],
  },
  {
    kind: "api_key",
    pattern: new RegExp(`${keyStart("sk-")}sk-[A-Za-z0-9_-]{16,}`, "g"),
    markers: ["sk-"],
  },
  { kind: "github_token", pattern: /gh[pousr]_[A-Za-z0-9]{20,}/g, markers: ["gh"] },
  { kind: "github_token", pattern: /github_pat_[A-Za-z0-9_]{20,}/g, markers: ["github_pat_"] },
  {
    kind: "gitlab_token",
    pattern: new RegExp(
      `gl(?:(?:pat|dt|rtr?|cbt|ptt|ft|agent|wt|oas|soat|ffct)-|imt-(?=${KEYISH}))[A-Za-z0-9_-]{20,}(?:\\.[A-Za-z0-9_-]+)*`,
      "g",
    ),
    markers: ["gl"],
  },
  // Exactly the published length: "ASIA" is also a word, and redaction can't be undone.
  {
    kind: "aws_key",
    pattern: /(?:\b|(?<=%[0-9A-Fa-f]{2}|\\[nrt]))(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
    markers: ["akia", "asia"],
  },
  { kind: "google_api_key", pattern: /AIza[A-Za-z0-9_-]{30,}/g, markers: ["aiza"] },
  { kind: "google_api_key", pattern: /AQ\.Ab[A-Za-z0-9_-]{30,}/g, markers: ["aq.ab"] },
  { kind: "google_oauth", pattern: /1\/\/[0-9A-Za-z_-]{20,}/g, markers: ["1//"] },
  { kind: "google_oauth", pattern: /ya29\.[0-9A-Za-z_-]{20,}/g, markers: ["ya29."] },
  { kind: "meta_token", pattern: /EAA[A-Za-z0-9]{20,}/g, markers: ["eaa"] },
  { kind: "npm_token", pattern: /npm_[A-Za-z0-9]{30,}/g, markers: ["npm_"] },
  { kind: "huggingface_token", pattern: /hf_[A-Za-z0-9]{30,}/g, markers: ["hf_"] },
  {
    kind: "sendgrid_key",
    pattern: /SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/g,
    markers: ["sg."],
  },
  { kind: "webhook_secret", pattern: /whsec_[A-Za-z0-9+/=]{20,}/g, markers: ["whsec_"] },
  { kind: "api_key", pattern: /do[por]_v1_[a-f0-9]{64}/g, markers: ["_v1_"] },
  { kind: "api_key", pattern: /shp(?:at|ca|pa|ss)_[a-fA-F0-9]{32}/g, markers: ["shp"] },
  { kind: "api_key", pattern: /pypi-AgE[A-Za-z0-9_-]{50,}/g, markers: ["pypi-"] },
  { kind: "api_key", pattern: /sb_secret_[A-Za-z0-9_-]{20,}/g, markers: ["sb_secret_"] },
  { kind: "api_key", pattern: /lin_api_[A-Za-z0-9]{40}/g, markers: ["lin_api_"] },
  { kind: "api_key", pattern: /ntn_[A-Za-z0-9]{40,}/g, markers: ["ntn_"] },
  { kind: "api_key", pattern: /PMAK-[a-fA-F0-9]{24}-[a-fA-F0-9]{34}/g, markers: ["pmak-"] },
  { kind: "google_oauth", pattern: /GOCSPX-[A-Za-z0-9_-]{28}/g, markers: ["gocspx-"] },
  { kind: "api_key", pattern: /\bSK[a-fA-F0-9]{32}\b/g, markers: ["sk"] },
  {
    kind: "webhook_url",
    pattern: /https:\/\/hooks\.slack\.com\/(?:services|workflows|triggers)\/[A-Za-z0-9/_-]{20,}/g,
    markers: ["hooks.slack.com"],
  },
  {
    kind: "webhook_url",
    pattern:
      /https:\/\/(?:ptb\.|canary\.)?discord(?:app)?\.com\/api\/webhooks\/\d{5,30}\/[A-Za-z0-9_-]{30,}/g,
    markers: ["discord"],
  },
  {
    kind: "api_key",
    pattern: /(?:xai|gsk|cfut|cfat)[-_][A-Za-z0-9]{20,}/g,
    markers: ["xai", "gsk_", "cfut_", "cfat_"],
  },
  // A bot token: the bot's id, a colon, and the secret; anchored so times and ports don't match.
  // No word boundary before it: in the Bot API's URL it follows "bot" directly.
  {
    kind: "telegram_token",
    pattern: /(?<!\d)\d{6,10}:(?:AA[A-Za-z0-9_-]{30,}|[A-Za-z0-9_-]{34,35})(?![A-Za-z0-9_-])/g,
    markers: [":"],
  },
  {
    kind: "ghl_token",
    pattern: /pit-[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/g,
    markers: ["pit-"],
  },
  { kind: "slack_token", pattern: /xox[abprs]-[A-Za-z0-9-]{10,}/g, markers: ["xox"] },
  { kind: "slack_token", pattern: /xapp-[A-Za-z0-9-]{10,}/g, markers: ["xapp-"] },
  {
    kind: "jwt",
    pattern:
      /(?:(?<![A-Za-z0-9_-])|(?<=\\[nrt]))eyJ[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/g,
    markers: ["eyj"],
  },
  {
    kind: "base64_json_token",
    pattern: /(?:(?<![A-Za-z0-9_\-+/])|(?<=\\[nrt]))eyJ[A-Za-z0-9_\-+/]{40,}={0,2}/g,
    markers: ["eyj"],
  },
  {
    kind: "url_credentials",
    pattern: /[a-zA-Z][a-zA-Z0-9+\-.]{0,31}:\/\/[^:/\s@]{0,200}:[^@\s]{1,200}@[^\s]+/g,
    markers: ["://"],
  },
  // A token as a URL's user, as GitHub accepts for git over HTTPS.
  {
    kind: "url_credentials",
    pattern: /[a-zA-Z][a-zA-Z0-9+\-.]{0,31}:\/\/[A-Za-z0-9_-]{20,200}@[^\s]+/g,
    markers: ["://"],
  },
  // ai-memory's own keys.
  {
    kind: "ai_memory_key",
    pattern: /(?:aim|ams|amk)_[A-Za-z0-9_-]{40,}/g,
    markers: ["aim_", "ams_", "amk_"],
  },
];

const NAMED_RULES: readonly Rule[] = [
  {
    kind: "cookie",
    pattern: /\b(?:set-)?cookie\s*:\s*[^\s=;]{1,100}=[^\n]+/gi,
    markers: ["cookie"],
  },
  {
    kind: "curl_credentials",
    pattern: /(?:^|\s)(?:-u\s*|--user(?:=|\s+))[^\s:]{1,200}:\S+/g,
    markers: ["-u", "--user"],
  },
  // A signed URL's signature, which lets anyone holding the URL in.
  {
    kind: "url_signature",
    pattern:
      /[?&](?:sig|signature|x-amz-signature|x-goog-signature|x-amz-security-token)=[^&\s#]+/gi,
    markers: ["sig", "x-amz-security-token"],
  },
  // A credential passed as a command's flag. A short `-p` is left alone: it is also a port.
  {
    kind: "cli_secret",
    pattern: new RegExp(
      `(?:--(?:password|passwd|pass|token|secret|api-key|apikey|access-token|auth-token|client-secret)(?:=|\\s+)|\\bsshpass\\s+-p\\s*)(?:${quoted(1)}|${COMPOSITE}|${NOT_A_VALUE}[^\\s"']+)`,
      "gi",
    ),
    markers: ["--", "sshpass"],
  },
  // A header or field whose name says it carries a credential. A bare `key` suffix doesn't:
  // `Idempotency-Key` holds none.
  {
    kind: "auth_header",
    pattern: new RegExp(
      `${WRAPS}${START}[A-Za-z0-9_-]{0,40}?(?:authentication|authorization|credentials?|apikey|accountkey|authtoken|(?:api|auth|access|secret|security|private|session|refresh|client|consumer|subscription|app|bearer)-(?:key|token|secret))${WRAPS}(?:${SEP}${LEAD}(?:${Q}|\\x60)?(?:basic|bearer|digest|token|apikey)\\s+${Q}?(?:${COMPOSITE}|${NOT_A_VALUE}[^\\s"'\\x60[][^\\s"'\\x60]{7,})|${value(8, WORD, `\\[?(?:[A-Za-z0-9._~+/=-]{8}|${NOT_A_WORD}[^\\s"'\\x60[]{8})[^\\s"'\\x60]*`)})`,
      "gi",
    ),
    markers: ["auth", "credential", "apikey", "accountkey", "-key", "-token", "-secret"],
  },
  // Environment variables, in any case. A database's key, by its bare name, is not a credential.
  {
    kind: "env_secret",
    pattern: new RegExp(
      `${START}(?!(?:primary|foreign|partition|sort|cache|unique|composite|public)_key\\b)(?:[A-Z][A-Z0-9_]{0,200}_(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|PASS|PWD|CREDENTIALS?)|AWS_(?:SECRET_)?ACCESS_KEY[A-Z_]{0,40})${WRAPS}${value(1, WORD, `${SENTENCE}(?:(?<==>\\s{0,3})\\[)?[^\\s[]\\S*`)}`,
      "giu",
    ),
    markers: ["_key", "_token", "_secret", "_pass", "_pwd", "_credential"],
  },
  // Uppercase only: as code identifiers these are plain names.
  {
    kind: "env_secret",
    pattern: new RegExp(
      `${START}[A-Z][A-Z0-9_]{0,200}_(?:KEY_ID|PASSPHRASE|PEPPER|SALT)${WRAPS}${value(1, WORD, "(?:(?<==>\\s{0,3})\\[)?[^\\s[]\\S*")}`,
      "g",
    ),
    markers: ["_key_id", "_passphrase", "_pepper", "_salt"],
  },
  // Rails' and Phoenix's.
  {
    kind: "env_secret",
    pattern: new RegExp(`${START}secret_key_base${WRAPS}${value(1, WORD, "\\S{16,}")}`, "gi"),
    markers: ["secret_key_base"],
  },
  // A password named in a field or an assignment, in any case and quoting, maybe with what it is
  // for: `senha: x`, `"password": "x"`, `**senha do wifi**: x`, `userPassword=x`. The value runs
  // to the next space, or to its closing quote.
  {
    kind: "password",
    pattern: new RegExp(
      `${field("password|passwd|passphrase|senha|contrase[ñn]a")}${value(1, PHRASE, `(?:(?!${MARKER})\\[\\s*["']?${NOT_A_VALUE}(?:${MARKER}|\\\\.|[^\\s"'\\]])+|${SENTENCE}\\S+)`)}`,
      "giu",
    ),
    markers: ["pass", "senha", "contrase"],
  },
  // A secret, token or key named in a field: `"token": "x"`, `accessToken=x`, `DB_PASS=x`. These
  // names are also ordinary words ("token: expirado"), so the value must hold a digit or a symbol.
  {
    kind: "password",
    pattern: new RegExp(
      `${field(`${SHORT}|segredo|secret|token(?!s?${FOR}${WRAPS}${SEP}${LEAD}${GROUPED})(?!s${FOR}${WRAPS}${SEP}${LEAD}${COUNT})|api[ _-]?key|private[ _-]?key|access[ _-]?key|(?:secret|auth|security|session|refresh|client|consumer|subscription|app|bearer)key|chave[ _-](?:privada|secreta|de[ _-]api|da[ _-]api)`)}${value(1, WORD, `(?:(?!${MARKER})\\[\\s*["']?${NOT_A_VALUE}${NOT_A_WORD}(?:${MARKER}|\\\\.|[^\\s"'\\]]){4,}|${NOT_A_WORD}\\S{4,})`)}`,
      "giu",
    ),
    markers: ["pass", "pwd", "segredo", "secret", "token", "key", "chave"],
  },
  // The short names again, for a password with spaces in a code span.
  {
    kind: "password",
    pattern: new RegExp(`${field(SHORT)}${SEP}${LEAD}${PHRASE}`, "giu"),
    markers: ["pass", "pwd"],
  },
  // A password in prose: "minha senha é x", "a senha nova do gmail é: x", "my password is x". The
  // value must hold a digit or a symbol: "a senha é muito importante" stays.
  {
    kind: "password",
    pattern: new RegExp(
      `\\b(?:senha|password|passphrase|contrase[ñn]a|clave)${FILLER}${VERB}${LEAD}(?:${quoted(1)}|${PHRASE}|${COMPOSITE}|${NOT_A_VALUE}${NOT_A_WORD}\\S{4,})`,
      "giu",
    ),
    markers: ["senha", "password", "passphrase", "contrase", "clave"],
  },
  // A token, secret or key in prose, when what follows looks like one: eight or more characters
  // with a digit. "O segredo do bolo é a manteiga" stays.
  {
    kind: "password",
    pattern: new RegExp(
      `\\b(?:token|secret|segredo|api key|access key|private key|chave(?: de api| da api| privada| secreta)?)${FILLER}${VERB}${LEAD}["'\\x60]?(?:${COMPOSITE}|${NOT_A_VALUE}(?=\\S*\\d)[^\\s"',;]{8,})`,
      "giu",
    ),
    markers: ["token", "secret", "segredo", "key", "chave"],
  },
  // AWS secret keys and Cloudflare API tokens have no prefix: a 40-character key in a text that
  // names either goes. A commit hash nearby may go too, which is the cost.
  {
    kind: "unprefixed_key",
    pattern: /(?<![A-Za-z0-9/+_-])[A-Za-z0-9/+_-]{40}(?![A-Za-z0-9/+_-])/g,
    markers: ["aws", "secret access key", "cloudflare"],
  },
  // Cloudflare's global API key: 37 hex characters.
  {
    kind: "unprefixed_key",
    pattern: /(?<![A-Za-z0-9])[a-f0-9]{37}(?![A-Za-z0-9])/g,
    markers: ["cloudflare"],
  },
];

interface Span {
  start: number;
  end: number;
  kind: string;
  rank: number;
}

export interface Sanitized {
  text: string;
  /** How many secrets were replaced. */
  redactions: number;
}

const applies = (rule: Rule, lower: string) =>
  rule.markers.some((keyword) => lower.includes(keyword));

/** Replaces, in one pass, what the rules match in the same text; spans that overlap become one. */
function joinRules(text: string, rules: readonly Rule[]): Sanitized {
  const lower = text.toLowerCase();
  const spans: Span[] = [];
  rules.forEach((rule, rank) => {
    if (!applies(rule, lower)) return;
    for (const match of text.matchAll(rule.pattern)) {
      spans.push({ start: match.index, end: match.index + match[0].length, kind: rule.kind, rank });
    }
  });
  spans.sort((a, b) => a.start - b.start || a.rank - b.rank);
  const merged: Span[] = [];
  for (const span of spans) {
    const last = merged.at(-1);
    if (last === undefined || span.start >= last.end) {
      merged.push({ ...span });
      continue;
    }
    last.end = Math.max(last.end, span.end);
    if (span.rank < last.rank) {
      last.rank = span.rank;
      last.kind = span.kind;
    }
  }
  let out = "";
  let from = 0;
  for (const { start, end, kind } of merged) {
    out += `${text.slice(from, start)}[REDACTED:${kind}]`;
    from = end;
  }
  return { text: out + text.slice(from), redactions: merged.length };
}

/** One pass: the keys in turn, the shaped credentials at once, the named values in turn. */
function pass(input: string): Sanitized {
  let text = input;
  let redactions = 0;
  const inTurn = (rules: readonly Rule[]) => {
    for (const rule of rules) {
      if (!applies(rule, text.toLowerCase())) continue;
      text = text.replace(rule.pattern, () => {
        redactions += 1;
        return `[REDACTED:${rule.kind}]`;
      });
    }
  };
  inTurn(KEY_RULES);
  const merged = joinRules(text, SHAPED_RULES);
  text = merged.text;
  redactions += merged.redactions;
  inTurn(NAMED_RULES);
  return { text, redactions };
}

/** A redaction can uncover the edge of another secret, so a pass that changed something repeats. */
const MAX_PASSES = 5;

/**
 * Replaces secrets and credentials with `[REDACTED:<kind>]`. Run it before any cut, so a secret
 * split by a truncation is still found; running it twice changes nothing more.
 */
export function sanitizeSecrets(input: string): Sanitized {
  let text = visibleText(input);
  let redactions = 0;
  for (let n = 0; n < MAX_PASSES; n++) {
    const done = pass(text);
    if (done.redactions === 0) break;
    text = done.text;
    redactions += done.redactions;
  }
  return { text, redactions };
}
