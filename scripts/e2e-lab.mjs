// The lab's end-to-end run (Story 1.8), against the lab's vault, with synthetic data only. It runs
// in CI (.github/workflows/e2e-lab.yml), with the test credentials of the lab environment;
// no value is printed. Three test clients, as `ZIKARON_CLIENTS` configures them: `reader` (exposed,
// ownerClaims), `builder` (privileged) and `other` (neither). The notes it writes keep Portuguese
// synthetic text, like the test fixtures.
import { Buffer } from "node:buffer";
import { randomBytes } from "node:crypto";
import process from "node:process";

const env = (name) => {
  const value = process.env[name];
  if (value === undefined || value === "") throw new Error(`missing ${name}`);
  return value;
};

const BASE = env("WORKER_URL").replace(/\/$/, "");
const REPO = env("VAULT_REPOSITORY");
const VAULT_TOKEN = env("E2E_VAULT_TOKEN");
const CLIENTS = Object.fromEntries(
  ["READER", "BUILDER", "OTHER"].map((name) => [
    name.toLowerCase(),
    { id: env(`E2E_${name}_CLIENT_ID`), secret: env(`E2E_${name}_CLIENT_SECRET`) },
  ]),
);
const RUN = `${new Date().toISOString().slice(0, 16).replace(/\D/g, "")}${Math.random().toString(36).slice(2, 6)}`;
const MARK = `E2E ${RUN}`;
/** `n` random hex characters: a fresh synthetic secret on each run. */
const h = (n) =>
  randomBytes(Math.ceil(n / 2))
    .toString("hex")
    .slice(0, n);

let passed = 0;
const failures = [];
function check(name, ok) {
  if (ok) passed += 1;
  else failures.push(name);
  console.log(`${ok ? "ok  " : "FAIL"} ${name}`);
}

async function call(client, route, body, headers = {}) {
  const credentials =
    client === null
      ? {}
      : {
          "CF-Access-Client-Id": CLIENTS[client].id,
          "CF-Access-Client-Secret": CLIENTS[client].secret,
        };
  const response = await fetch(`${BASE}${route}`, {
    method: "POST",
    redirect: "manual",
    headers: { "Content-Type": "application/json", ...credentials, ...headers },
    body: JSON.stringify(body),
  });
  let json = null;
  try {
    json = await response.json();
  } catch {
    // The Access edge answers without JSON.
  }
  return { status: response.status, json };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Waits until `test` is true, asking every 3 s, for up to `seconds`. */
async function until(seconds, test) {
  const end = Date.now() + seconds * 1000;
  for (;;) {
    if (await test()) return true;
    if (Date.now() > end) return false;
    await sleep(3_000);
  }
}

async function github(method, path, body) {
  const response = await fetch(`https://api.github.com/repos/${REPO}/${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${VAULT_TOKEN}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "zikaron-e2e",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) throw new Error(`GitHub ${method} ${path.split("/")[0]}: ${response.status}`);
  return response.json();
}

/** A call that has to succeed: 200 with JSON; otherwise the run stops, without a false pass. */
async function answered(client, route, body, headers) {
  const result = await call(client, route, body, headers);
  if (result.status !== 200 || result.json === null) {
    throw new Error(`${route} answered ${result.status}`);
  }
  return result.json;
}

const seen = async (client, path) => {
  const json = await answered(client, "/v1/read", { path });
  if (json.ok === true) return true;
  if (json.reason === "not_found") return false;
  throw new Error(`/v1/read refused: ${json.reason}`);
};
const searched = async (client, path) => {
  const json = await answered(client, "/v1/search", { query: MARK, k: 10 });
  if (json.ok !== true || !Array.isArray(json.notes)) throw new Error("/v1/search failed");
  return json.notes.some((note) => note.path === path);
};
const recalled = async (client, path) => {
  const json = await answered(client, "/v1/recall", { question: `${MARK} sintético` });
  if (!Array.isArray(json.paths)) throw new Error("/v1/recall failed");
  return json.paths.includes(path);
};
const pending = async (client, path) => {
  const json = await answered(client, "/v1/pending", {});
  if (json.ok !== true || !Array.isArray(json.notes)) throw new Error("/v1/pending failed");
  return json.notes.some((note) => note.path === path);
};
const mcpSearch = async (client, path) => {
  const json = await answered(
    client,
    "/mcp",
    {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "memory_search", arguments: { query: MARK, k: 10 } },
    },
    { Accept: "application/json, text/event-stream" },
  );
  if (json.error !== undefined || json.result === undefined || json.result.isError === true) {
    throw new Error("memory_search failed");
  }
  return JSON.stringify(json.result).includes(path);
};
const mcpWrite = async (client, args) => {
  const json = await answered(
    client,
    "/mcp",
    {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "memory_write", arguments: args },
    },
    { Accept: "application/json, text/event-stream" },
  );
  if (json.error !== undefined || json.result === undefined || json.result.isError === true) {
    throw new Error("memory_write failed");
  }
  const text = json.result.content.map((part) => part.text).join("\n");
  return /^Written: (\S+), version [0-9a-f]{12}\.$/.exec(text)?.[1] ?? "";
};

const FORGED = {
  client: "reader",
  channel: "provider",
  level: "explicit",
  origin: { client: "reader", channel: "provider", source: "owner", evidence: "telegram:msg/1" },
};

async function requestDoesNotChooseTheWriter() {
  const forged = await call(
    "builder",
    "/v1/write?client=reader",
    {
      source: "agent",
      title: `${MARK} chave forjada`,
      body: "Texto sintético de um pedido forjado.",
      kind: "note",
      ...FORGED,
    },
    { "X-Client": "reader", "Zikaron-Client": "reader" },
  );
  check("builder writes with a forged client", forged.json?.ok === true);
  const forgedBuilder = forged.json?.path ?? "";
  const forgedOther = await mcpWrite("other", {
    ...FORGED,
    source: "owner",
    title: `${MARK} portão forjado`,
    body: "Texto sintético de um pedido forjado.",
    kind: "note",
  });
  check("other writes over MCP with a forged client", forgedOther !== "");
  if (forgedBuilder && forgedOther) {
    check(
      "reader sees both forged writes after the commit",
      await until(
        90,
        async () => (await seen("reader", forgedBuilder)) && (await seen("reader", forgedOther)),
      ),
    );
    const committed = async (path) =>
      Buffer.from((await github("GET", `contents/${path}`)).content, "base64").toString("utf8");
    const builders = await committed(forgedBuilder);
    check(
      "the vault records builder, not the forged client",
      builders.includes("origin:\n  client: builder\n  channel: provider\n  source: agent\n") &&
        !builders.includes("client: reader"),
    );
    const others = await committed(forgedOther);
    check(
      "the vault records other, not the forged client",
      others.includes("origin:\n  client: other\n  channel: tool\n  source: agent\n") &&
        !others.includes("client: reader"),
    );
  }
}

async function main() {
  // 1. Without a credential, the edge (or the Worker) refuses.
  const anonymous = await call(null, "/v1/pending", {});
  check("no credential: refused at the edge", [401, 302, 403].includes(anonymous.status));

  // 2. reader writes an outside page and something the owner said.
  const outside = await call("reader", "/v1/write", {
    source: "external",
    evidence: `e2e:${RUN}:pagina`,
    title: `${MARK} pagina de fora`,
    body: "Conteúdo sintético lido de uma página de teste.",
    kind: "note",
  });
  check("reader writes an outside note", outside.json?.ok === true);
  const said = await call("reader", "/v1/write", {
    source: "owner",
    evidence: `e2e:${RUN}:mensagem`,
    title: `${MARK} dito pelo dono`,
    body: "O dono disse uma preferência sintética.",
    kind: "preference",
  });
  check("reader writes what the owner said", said.json?.ok === true);
  const outsidePath = outside.json?.path ?? "";
  const saidPath = said.json?.path ?? "";

  // 3. A scheduled-routine context does not write.
  const cron = await call("reader", "/v1/write", {
    source: "owner",
    context: "cron",
    title: `${MARK} da rotina`,
    body: "Não deveria entrar.",
    kind: "note",
  });
  check("a scheduled routine does not write", cron.json?.reason === "cron");

  // 4. After the commit, reader sees both.
  check(
    "reader sees both after the commit",
    await until(
      90,
      async () => (await seen("reader", outsidePath)) && (await seen("reader", saidPath)),
    ),
  );

  // 5. builder does not see the outside note on any path, and sees what the owner said.
  check("builder does not read the outside note", !(await seen("builder", outsidePath)));
  check(
    "builder does not find the outside note in search",
    !(await searched("builder", outsidePath)),
  );
  check(
    "builder does not get the outside note in recall",
    !(await recalled("builder", outsidePath)),
  );
  check(
    "builder does not see the outside note in pending",
    !(await pending("builder", outsidePath)),
  );
  check(
    "builder does not find the outside note over MCP",
    !(await mcpSearch("builder", outsidePath)),
  );
  check("reader finds the outside note in search", await searched("reader", outsidePath));
  check("reader finds the outside note over MCP", await mcpSearch("reader", outsidePath));
  check("reader sees the outside note in pending", await pending("reader", outsidePath));
  check("builder reads what the owner said", await seen("builder", saidPath));
  check("other does not see the outside note", !(await seen("other", outsidePath)));

  // 6. The owner confirms the outside note on GitHub, removing the review: pending.
  const file = await github("GET", `contents/${outsidePath}`);
  const text = Buffer.from(file.content, "base64").toString("utf8");
  const confirmed = text.replace(/^ {2}review: pending\n/m, "");
  check("the outside note was pending", confirmed !== text);
  await github("PUT", `contents/${outsidePath}`, {
    message: "E2E: o dono confirma uma nota",
    content: Buffer.from(confirmed, "utf8").toString("base64"),
    sha: file.sha,
  });
  check(
    'the "yes" in the vault shows it to builder',
    await until(120, () => seen("builder", outsidePath)),
  );

  // 7. A note written on GitHub reaches the recall through the webhook.
  const ownersPath = `memory/notes/e2e-${RUN}-do-dono.md`;
  await github("PUT", `contents/${ownersPath}`, {
    message: "E2E: o dono escreve uma nota",
    content: Buffer.from(
      `# ${MARK} do dono\n\nNota sintética escrita direto no GitHub.\n`,
      "utf8",
    ).toString("base64"),
  });
  check(
    "the owner's edit reaches builder's recall",
    await until(120, () => recalled("builder", ownersPath)),
  );

  await requestDoesNotChooseTheWriter();

  // 8. A secret in each format of Story 2.1 is redacted in a write; an ordinary line stays.
  const v = {
    gl: h(24),
    glRoute: h(9),
    pypi: h(60),
    ams: h(48),
    base: h(64),
    arrow: h(24),
    basic: h(24),
    json: h(24),
    header: h(24),
    sk: h(24),
    skRest: h(9),
    ghp: h(24),
    ghpRest: h(9),
  };
  const cases = [
    [`glpat-${v.gl}.${v.glRoute}`, v.gl, v.glRoute],
    [`pypi-AgE${v.pypi}`, v.pypi],
    [`ams_${v.ams}`, v.ams],
    [`secret_key_base: ${v.base}`, v.base],
    [`'token' => '${v.arrow}'`, v.arrow],
    [`{'Authorization': 'Basic ${v.basic}'}`, v.basic],
    [`{\\"password\\": \\"${v.json}\\"}`, v.json],
    [`X-Client-Secret: ${v.header}`, v.header],
    [`password: sk-${v.sk}.${v.skRest}`, v.sk, v.skRest],
    [`Bearer ghp_${v.ghp}~${v.ghpRest}`, v.ghp, v.ghpRest],
  ];
  const ordinary = "- O token expira em 24 horas.";
  const secrets = await call("reader", "/v1/write", {
    source: "owner",
    evidence: `e2e:${RUN}:segredos`,
    title: `${MARK} segredos sintéticos`,
    body: [...cases.map(([text], i) => `- case ${i + 1}: ${text}`), ordinary].join("\n"),
    kind: "note",
  });
  check("reader writes a note with synthetic secrets", secrets.json?.ok === true);
  const secretsPath = secrets.json?.path ?? "";
  if (secretsPath && (await until(90, () => seen("reader", secretsPath)))) {
    const written = Buffer.from(
      (await github("GET", `contents/${secretsPath}`)).content,
      "base64",
    ).toString("utf8");
    const lines = written.split("\n");
    cases.forEach(([, ...values], i) => {
      const line = lines.find((one) => one.startsWith(`- case ${i + 1}: `)) ?? "";
      check(
        `case ${i + 1} is redacted`,
        line.includes("[REDACTED:") && values.every((value) => !written.includes(value)),
      );
    });
    check("the ordinary line stays", lines.includes(ordinary));
  } else {
    check("reader sees the note with synthetic secrets after the commit", false);
  }

  console.log(`\n${passed}/${passed + failures.length} passed (run ${RUN})`);
  if (failures.length > 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error(`error: ${error instanceof Error ? error.message : "unknown"}`);
  process.exitCode = 1;
});
