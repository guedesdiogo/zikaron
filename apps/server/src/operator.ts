// The operator's route (#98): `POST /operator/recovery` takes the vault's database back to an
// earlier moment. It sits behind an Access application of its own, with the operator's login and a
// second factor, and the Worker checks the login again. No client's credential reaches it: every
// other request gets 404, and nothing is read or written for it.
import { json, readUpTo } from "./http.ts";
import { type KeyFetcher, operatorOf } from "./identity.ts";
import type { RecoverResult, RecoverTarget } from "./recovery.ts";
import type { Vault, VaultEnv } from "./vault.ts";

const OPERATOR_PREFIX = "/operator";
const RECOVERY_PATH = "/operator/recovery";
const MAX_BODY_BYTES = 4096;
/** Cloudflare keeps a database's history for 30 days. */
const MAX_BACK_MS = 30 * 24 * 60 * 60_000;
const MOMENT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
/** Visible ASCII. */
const BOOKMARK = /^[\x21-\x7e]{1,512}$/;

const STATUS: Record<Exclude<RecoverResult, { ok: true }>["reason"], number> = {
  invalid_moment: 400,
  erased_after: 409,
  recovery_armed: 409,
  restore_refused: 422,
  unavailable: 503,
  rebuilding: 503,
  vault_off: 503,
};

/** Whether `pathname` is the operator's: `/operator` and everything under it. */
export function isOperatorPath(pathname: string): boolean {
  return pathname === OPERATOR_PREFIX || pathname.startsWith(`${OPERATOR_PREFIX}/`);
}

const notFound = () => json(404, { error: "not_found" });
const invalid = (error: "invalid_input" | "invalid_moment") => json(400, { error });

/** The request's target, `{ sync: true }`, or the 400 that refuses the body. */
async function bodyOf(request: Request): Promise<RecoverTarget | { sync: true } | Response> {
  // A browser sends JSON across sites only after a preflight, which this route doesn't answer.
  const type = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  if (type !== "application/json") return invalid("invalid_input");
  const text = await readUpTo(request, MAX_BODY_BYTES);
  if (text === null) return invalid("invalid_input");
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return invalid("invalid_input");
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return invalid("invalid_input");
  }
  const fields = Object.entries(body);
  if (fields.length !== 1) return invalid("invalid_input");
  const [name, value] = fields[0] as [string, unknown];
  if (name === "sync" && value === true) return { sync: true };
  if (name === "bookmark" && typeof value === "string" && BOOKMARK.test(value)) {
    return { bookmark: value };
  }
  return name === "to" ? momentOf(value) : invalid("invalid_input");
}

/** A moment in the past 30 days, as `YYYY-MM-DDTHH:MM:SSZ` in UTC. */
function momentOf(value: unknown): RecoverTarget | Response {
  if (typeof value !== "string" || !MOMENT.test(value)) return invalid("invalid_input");
  const at = Date.parse(value);
  // A date that doesn't exist, such as February 30, comes back as another one.
  if (Number.isNaN(at) || new Date(at).toISOString() !== value.replace("Z", ".000Z")) {
    return invalid("invalid_input");
  }
  const now = Date.now();
  if (at >= now || now - at > MAX_BACK_MS) return invalid("invalid_moment");
  return { to: at };
}

/**
 * Answers the operator's requests. `vault` gives a new stub at each call: the restart ends the
 * object behind the one before.
 */
export async function handleOperator(
  request: Request,
  env: VaultEnv,
  options: { vault: () => DurableObjectStub<Vault>; fetcher?: KeyFetcher },
): Promise<Response> {
  const { pathname } = new URL(request.url);
  if (request.method !== "POST" || pathname !== RECOVERY_PATH) return notFound();
  let operator: boolean;
  try {
    operator = await operatorOf(
      request,
      { teamDomain: env.ACCESS_TEAM_DOMAIN, aud: env.ACCESS_OPERATOR_AUD },
      env.ZIKARON_OPERATOR,
      options.fetcher === undefined ? {} : { fetcher: options.fetcher },
    );
  } catch (error) {
    console.error(
      "Zikaron: the Access keys couldn't be read",
      error instanceof Error ? error.name : "unknown error",
    );
    return json(503, { error: "unavailable" });
  }
  if (!operator) return notFound();
  const body = await bodyOf(request);
  if (body instanceof Response) return body;
  const vault = options.vault();
  if ("sync" in body) {
    // An answer lost after the restore was armed leaves it armed: the object restarts first.
    await vault.restartIfArmed().catch(() => undefined);
    const synced = await options.vault().syncNow();
    // `rebuilding`: a first sync runs, and the call is sent again until it answers 200 (#173).
    if (!synced.ok) return json(503, { error: synced.reason });
    return json(200, synced.report ?? { recovery: null });
  }
  const result = await vault.recover(body);
  if (!result.ok) {
    const { reason, after, cause } = result;
    return json(STATUS[reason], {
      error: reason,
      ...(reason === "erased_after" ? { after, cause } : {}),
    });
  }
  // The restart ends the object by design. The new one syncs at once, without waiting for
  // Cloudflare to restore its alarm; if that fails, the answer still carries the undo, and the
  // sync call restarts and syncs.
  await vault.restartIfArmed().catch(() => undefined);
  await options
    .vault()
    .wake()
    .catch(() => undefined);
  return json(200, { recovery: result.recovery, undo: result.undo, left: result.left });
}
