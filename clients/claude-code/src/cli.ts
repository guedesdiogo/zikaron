// What the hooks run: `node cli.ts core|recall <the Worker's address>`. The logic is in hook.ts.
// It never calls process.exit, which could cut stdout.
import { homedir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { text } from "node:stream/consumers";
import { run } from "./hook.ts";
import { fileStore } from "./store.ts";

const stdin = await text(process.stdin).catch(() => "");
const store = fileStore(join(homedir(), ".zikaron", "recall"));
process.stdout.write(await run(process.argv.slice(2), stdin, process.env, fetch, store));
process.exitCode = 0;
