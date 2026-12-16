// The command the hooks run, as Claude Code runs it: Node strips the types of cli.ts, reads stdin
// and prints one line. The coverage report does not see this child process.
import { spawn } from "node:child_process";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const ID = "0123456789abcdef";
const BLOCK = `<memory-${ID} note="Notas de teste.">\n## Ana mora no Porto (memory/notes/ana.md) [${ID}]\n</memory-${ID}>`;
const INPUT = JSON.stringify({ session_id: "sessao-sintetica", prompt: "onde mora a Ana?" });

let server: Server | undefined;
/** The child's home folder, so no test writes to the real one. */
let home = "";

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "zikaron-home-"));
});

afterEach(async () => {
  if (server?.listening) {
    server.closeAllConnections();
    await new Promise((resolve) => server?.close(resolve));
  }
  server = undefined;
  await rm(home, { recursive: true, force: true });
});

/** A server on 127.0.0.1 that answers the block, with `fields`, or never answers; its address. */
async function localServer(
  answers: boolean,
  fields: Record<string, unknown> = {},
): Promise<string> {
  server = createServer((_request, response) => {
    if (!answers) return;
    response.writeHead(200, { "content-type": "application/json" });
    response.end(
      JSON.stringify({ text: BLOCK, tokens: 20, paths: ["memory/notes/ana.md"], ...fields }),
    );
  });
  await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** Runs cli.ts with the arguments and stdin: its exit code, stdout and stderr. */
function cli(args: string[], stdin: string) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", CLI, ...args], {
      env: {
        ...process.env,
        HOME: home,
        ZIKARON_CLIENT_ID: "id-de-teste",
        ZIKARON_CLIENT_SECRET: "segredo-de-teste",
      },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(stdin);
  });
}

describe("cli.ts", () => {
  it("prints the recall as one JSON line, with exit 0 and nothing on stderr", async () => {
    const { code, stdout, stderr } = await cli(["recall", await localServer(true)], INPUT);
    expect(code).toBe(0);
    expect(stderr).toBe("");
    expect(stdout.trim().split("\n")).toHaveLength(1);
    expect(JSON.parse(stdout)).toEqual({
      hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: BLOCK },
    });
  });

  it("prints the internal line for an unknown event, with exit 0", async () => {
    const { code, stdout } = await cli(["x"], "");
    expect(code).toBe(0);
    expect(JSON.parse(stdout)).toEqual({ systemMessage: "Zikaron: no memory (internal)." });
  });

  it("prints the timeout line when the server does not answer, with exit 0", async () => {
    const { code, stdout } = await cli(["recall", await localServer(false)], INPUT);
    expect(code).toBe(0);
    const line = "Zikaron: no memory for this prompt (timeout).";
    expect(JSON.parse(stdout)).toEqual({
      systemMessage: line,
      hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: line },
    });
  });

  it("keeps the recall's versions in one file of the home folder, only the user's (#124)", async () => {
    const address = await localServer(true, { versions: ["0123456789ab"] });
    const { code, stdout } = await cli(["recall", address], INPUT);
    expect(code).toBe(0);
    expect(JSON.parse(stdout).hookSpecificOutput.additionalContext).toBe(BLOCK);
    const dir = join(home, ".zikaron", "recall");
    const names = await readdir(dir);
    expect(names).toEqual([expect.stringMatching(/^[0-9a-f]{32}\.txt$/)]);
    expect((await stat(join(dir, names[0] ?? ""))).mode & 0o777).toBe(0o600);
  });
});
