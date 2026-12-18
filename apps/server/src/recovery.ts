// Taking the vault's database back to an earlier moment (#98): the four calls of Cloudflare's
// point-in-time recovery behind one door, what a recovery does to each table, and the counts of the
// sync that finds the database behind the vault.

/**
 * Cloudflare's point-in-time recovery, which only runs on Cloudflare: tests put a door of their own
 * in its place. Bookmarks compare as strings, in time order.
 */
export interface RecoveryDoor {
  currentBookmark(): Promise<string>;
  bookmarkForTime(at: number): Promise<string>;
  /** Arms the restore for the object's next start; the bookmark that undoes it. */
  restoreOnNextStart(bookmark: string): Promise<string>;
  /** Ends the object, so its next start restores. */
  restart(): void;
}

let doorForTesting: ((ctx: DurableObjectState) => RecoveryDoor) | undefined;

/** Tests install their door with this; `undefined` restores Cloudflare's. Production never calls it. */
export function replaceRecoveryForTesting(
  factory: ((ctx: DurableObjectState) => RecoveryDoor) | undefined,
): void {
  doorForTesting = factory;
}

/** The object's door: the test's when one is installed, otherwise Cloudflare's. */
export function recoveryDoor(ctx: DurableObjectState): RecoveryDoor {
  if (doorForTesting !== undefined) return doorForTesting(ctx);
  return {
    currentBookmark: () => ctx.storage.getCurrentBookmark(),
    bookmarkForTime: (at) => ctx.storage.getBookmarkForTime(at),
    restoreOnNextStart: (bookmark) => ctx.storage.onNextSessionRestoreBookmark(bookmark),
    restart: () => ctx.abort(),
  };
}

/**
 * What a recovery does to each table, for whoever adds one; the code doesn't read the kinds. A new
 * table brings its kind, or the test of the tables fails.
 * - `forward`: the sync brings it to the vault's head;
 * - `repaired`: the sync that finds the database behind repairs it;
 * - `aged`: deleted by age before any use;
 * - `lost`: the rows written after the moment are lost.
 */
export const TABLE_KINDS: Readonly<Record<string, "forward" | "repaired" | "aged" | "lost">> = {
  files: "forward",
  // Empty once the first sync completes, which the floor follows; a sync deletes any rows left (#173).
  first_sync: "forward",
  held: "forward",
  meta: "forward",
  commits: "forward",
  versions: "forward",
  versions_fts: "forward",
  entities: "forward",
  aliases: "forward",
  links: "forward",
  embeddings: "forward",
  state: "repaired",
  queue: "repaired",
  authored: "repaired",
  authored_blobs: "repaired",
  owner_changes: "aged",
  archived_tasks: "aged",
  sync_stops: "aged",
  feedback: "aged",
  conflicts: "lost",
  owner_merges: "lost",
  // Used by every daily report before it ages (#172): a recovery loses the counts after the moment.
  recalls: "lost",
};

/** The database's own tables: without SQLite's, Cloudflare's and the full-text index's shadows. */
export function recoveryTables(sql: SqlStorage): string[] {
  return sql
    .exec<{ name: string }>(
      `SELECT name FROM sqlite_master WHERE type = 'table'
         AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'
         AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\'
         AND name NOT LIKE 'versions\\_fts\\_%' ESCAPE '\\'
       ORDER BY name`,
    )
    .toArray()
    .map((row) => row.name);
}

/** The counts of the sync that found the database behind the vault, which the log repeats. */
export interface RecoveryReport {
  /** The marker's blob SHA, which names the recovery. */
  recovery: string;
  /** The files the sync changed. */
  files: number;
  /** The blobs it marked as the server's. */
  marked: number;
  /** The waiting writes whose text the vault already has. */
  queueDone: number;
  /** The waiting writes set aside with `recovery`. */
  queueSetAside: number;
  /** The daily routine's writes it deleted. */
  queueDropped: number;
}

/** What a recovery takes the database back to: a moment, in milliseconds, or a bookmark. */
export type RecoverTarget = { to: number } | { bookmark: string };

/** Why the floor refuses a target: an erasure, the first sync of this code, or a floor pending. */
export type FloorCause = "erasure" | "first_sync" | "pending";

export type RecoverResult =
  | { ok: true; recovery: string; undo: string; left: number }
  | {
      ok: false;
      reason:
        | "vault_off"
        | "invalid_moment"
        | "erased_after"
        | "recovery_armed"
        | "restore_refused"
        | "unavailable"
        | "rebuilding";
      /** For `erased_after`: the floor's time in UTC, or null while it is pending. */
      after?: string | null;
      cause?: FloorCause;
    };

/** `rebuilding`: a first sync runs in steps, and no recovery applies before it completes (#173). */
export type SyncNowResult =
  | { ok: true; report: RecoveryReport | null }
  | { ok: false; reason: "unavailable" | "rebuilding" };

/** A write reached the queue while a recovery was in progress or armed. */
export class GateClosed extends Error {
  override name = "GateClosed";
}

/** The marker's text: one fixed line, and 32 random hex characters, so each blob differs. */
export function markerText(): string {
  const id = [...crypto.getRandomValues(new Uint8Array(16))]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  return `Zikaron: the vault's database went back to an earlier moment. Do not edit this file.\n${id}\n`;
}
