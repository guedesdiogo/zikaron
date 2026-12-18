import { DurableObject } from "cloudflare:workers";
import {
  bodyWithoutHeading,
  coreBlock,
  coreCarries,
  editBody,
  editProblems,
  gitBlobShaSync,
  type IndexedVersion,
  instantOf,
  LIFECYCLE_REPORT_PATH,
  lifecycleFindings,
  linkFindings,
  MAX_BODY_LENGTH,
  MemoryFormatError,
  MemoryIndex,
  type MemoryInput,
  memoryPath,
  type NoteRef,
  needsMemory,
  noteVersionSync,
  outline,
  ownTextUntainted,
  pack,
  readNote as parseNote,
  placeOf,
  provenanceLine,
  REBUILD_STEP_BYTES,
  REBUILD_STEP_FILES,
  type ReaderPolicy,
  readPage,
  rebuildBatch,
  renderHits,
  retrieve,
  type SearchHit,
  type SectionEdit,
  sanitizeSecrets,
  similarNotes,
  sourceCount,
  type VaultChange,
  writeMemory,
  writtenAt,
} from "@zikaron/memory";
import {
  type FileChange,
  GitHubVaultBackend,
  gitBlobSha,
  MARKER_PATH,
  READ_LIMIT,
  type VaultBackend,
  type VaultDiff,
  type VaultFile,
  type VaultSnapshot,
} from "@zikaron/vault";
import { hasConflictMarkers } from "./conflicts.ts";
import {
  type Client,
  type Clients,
  parseClients,
  readerPolicy,
  SERVER_CLIENT,
} from "./identity.ts";
import { mergeOwnerWins } from "./merge.ts";
import {
  type AsOfNotAllowed,
  archivedInput,
  type BeforeHistory,
  budgetOf,
  buildMemory,
  CORE_TOKENS,
  type CoreResult,
  claimProblems,
  type FeedbackResult,
  type ForgetNoteResult,
  given,
  type Invalid,
  MAX_CORE_TOKENS,
  MAX_PATH_NUMBER,
  MAX_QUESTION_CHARS,
  MAX_RECALL_TOKENS,
  MAX_SEARCH_K,
  type MemoryStatus,
  type MemoryWriteInput,
  mayCreateIn,
  type NoteClaim,
  type NoteHit,
  PENDING_LIMIT,
  type PendingResult,
  RECALL_LIMIT,
  RECALL_TOKENS,
  type ReadResult,
  type Rebuilding,
  type RecallResult,
  SEARCH_K,
  type SearchResult,
  SIGNALS,
  SIMILAR_LIMIT,
  type Signal,
  type StatusResult,
  sameVersion,
  saysTheSame,
  type VaultStatus,
  type WriteNoteResult,
  writeClaim,
} from "./notes.ts";
import { isClientName, isWritable } from "./paths.ts";
import {
  GateClosed,
  markerText,
  type RecoverResult,
  type RecoverTarget,
  type RecoveryReport,
  recoveryDoor,
  type SyncNowResult,
} from "./recovery.ts";
import { memoryReport, type ReportFindings } from "./report.ts";
import { decideWrite, mayForget, type Previous, type WriteClaim } from "./rules.ts";

/** Set by the owner at deploy, as Worker secrets (Kelpie's ADR-0021). */
export interface VaultSecrets {
  /** The GitHub App's private key, converted to PKCS#8. */
  GITHUB_APP_PRIVATE_KEY?: string;
  GITHUB_WEBHOOK_SECRET?: string;
}

export type VaultEnv = Env & VaultSecrets;

/**
 * What a write answers: accepted into the queue, or the reason for the refusal. `changed`: a path
 * no longer shows the text the operation read. `unavailable`: the index failed, and nothing was
 * queued.
 */
export type WriteResult =
  | { ok: true }
  | { ok: false; reason: "vault_off" | "invalid_path" | "too_large" | "changed" | "unavailable" };

/**
 * A file pushed with conflict markers, kept out of the server's writes until the owner pushes a
 * version without markers. No model resolves it.
 */
export interface HeldFile {
  path: string;
  at: number;
}

/**
 * What `forget` did: how many of the vault's rows named the paths, now gone, and which of the paths
 * the vault still has, as when the rewritten history wasn't pushed.
 */
export type ForgetResult =
  | { ok: true; forgotten: number; stillInVault: string[] }
  | { ok: false; reason: "vault_off" | "invalid_input" | "unavailable" };

/** The one Vault object: the single writer (Kelpie's ADR-0020 §3). */
export const VAULT_NAME = "vault";

/** Writes wait this long, so the ones made close together share a commit (Kelpie's ADR-0005). */
const FLUSH_DELAY_MS = 5_000;
/** A push syncs this long after its webhook, so a burst of pushes shares one sync. */
const SYNC_DELAY_MS = 1_000;
/** How often the vault checks for pushes a webhook didn't announce: GitHub doesn't redeliver. */
const RECONCILE_MS = 15 * 60_000;
/** No good sync for this long counts as a stopped sync (#115): two reconciles missed. */
const STALE_SYNC_MS = 2 * RECONCILE_MS;
/** A failed GitHub call is retried after a minute, then twice as long each time, up to an hour. */
const RETRY_MS = 60_000;
const MAX_RETRY_MS = 3_600_000;
const MAX_COMMIT_ATTEMPTS = 3;
/** What one `write` may hold: the vault keeps no file over 1 MiB. */
const MAX_CHANGES = 50;
const MAX_FILE_BYTES = 1_048_576;
const MAX_WRITE_BYTES = 2_000_000;
/** What one commit may hold; a longer queue is committed in several. */
const MAX_BATCH_ROWS = 100;
const MAX_BATCH_BYTES = 2_000_000;
/** The paths held with conflict markers. */
const HELD = "SELECT path FROM held";
/** The most paths one `forget` names, and the longest path it takes. */
const MAX_FORGET_PATHS = 1_000;
const MAX_PATH_CHARS = 300;
/** The answers of an edit (#111) to a note it can't edit by part. */
const WHOLE_NOTE_ONLY = "this note can't be edited by part: write the whole note with memory_write";
const CLEANED_HEADINGS =
  "`text` changes the note's headings once cleaned: write the whole note with memory_write";
/**
 * The links a read leaves out when their note ended (#171): `contradicts` and `merged_into` stay.
 * The daily report's `linkFindings` keeps the same kinds in `packages/memory/src/lifecycle.ts` (#170).
 */
const ENDED_LINK_KINDS: ReadonlySet<string> = new Set(["link", "embed", "source"]);
/** The vault's own rows that can name a vault path, and so hold a copy of what it was. */
const PATH_TABLES = [
  "queue",
  "conflicts",
  "held",
  "authored",
  "owner_merges",
  "owner_changes",
  "archived_tasks",
  "feedback",
  "recalls",
] as const;
/** A failed step of a rebuild is retried after 5 seconds, then twice as long each time, up to a minute. */
const REBUILD_RETRY_MS = 5_000;
const MAX_REBUILD_RETRY_MS = 60_000;
/** What the gated memory operations answer while the index is rebuilt in steps (#103). */
const REBUILDING: Rebuilding = { ok: false, reason: "rebuilding" };
/**
 * A step of the first sync makes at most this many reads of `READ_LIMIT` files (#173): a vault of
 * up to 500 files still syncs in its first call, and no step holds the queue much longer.
 */
const FIRST_SYNC_STEP_READS = 10;
/**
 * A later snapshot looks up the texts it reuses this many blob SHAs a query (#175): about 43 KB of
 * JSON bound as one value, however large the vault.
 */
const REUSE_QUERY_SHAS = 1_000;
/**
 * The working copy as memory indexes it, one row per file: a held file as it was before its
 * conflict, whose `content` is null when the file is new with the conflict. One reader for the
 * catch-up and the rebuild in steps (#103).
 */
const INDEXABLE = `SELECT files.path AS path,
         CASE WHEN held.path IS NULL THEN files.content ELSE held.previous END AS content,
         files.blob_sha AS blob_sha, held.path IS NOT NULL AS held
  FROM files LEFT JOIN held ON held.path = files.path AND held.content = files.content`;
/** The daily routine (#17), at most once a day, like Kelpie's lifecycle (#111). */
const LIFECYCLE_EVERY_MS = 24 * 60 * 60_000;
/** The report lists what changed within this window, and forgets what is older. */
const REPORT_WINDOW_MS = 7 * 24 * 60 * 60_000;
/** A note's recall count is forgotten this long after its last recall (#172). */
const RECALL_KEEP_MS = 90 * 24 * 60 * 60_000;
const AS_OF_FORMAT = "`asOf` must be a date (YYYY-MM-DD) or a date-time with its offset";
const AS_OF_FUTURE = "`asOf` can't be in the future";
const BEFORE_HISTORY: BeforeHistory = { ok: false, reason: "before_history" };
const AS_OF_NOT_ALLOWED: AsOfNotAllowed = { ok: false, reason: "as_of_not_allowed" };
/** A task ends when it is done, or 90 days after its date (the owner's Q5). */
const TASK_DAYS_MS = 90 * 24 * 60 * 60_000;
const TASK_KINDS: readonly string[] = ["task", "delegation"];
/** The routine's commit summaries: none names a note. */
const ARCHIVE_SUMMARY = "Archive closed tasks";
const REPORT_SUMMARY = "Update the memory report";

/** The columns of `conflicts`, which `SCHEMA` and `migrateConflicts` both create (#98). */
const CONFLICTS_COLUMNS = `(
  id INTEGER PRIMARY KEY,
  client TEXT NOT NULL,
  path TEXT NOT NULL,
  content TEXT,
  reason TEXT NOT NULL CHECK (reason IN ('owner_won', 'refused', 'recovery')),
  at INTEGER NOT NULL,
  untainted INTEGER
)`;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS state (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS files (
  path TEXT PRIMARY KEY NOT NULL,
  content TEXT NOT NULL,
  blob_sha TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS first_sync (
  path TEXT PRIMARY KEY NOT NULL,
  blob_sha TEXT NOT NULL,
  content TEXT
);
CREATE TABLE IF NOT EXISTS queue (
  id INTEGER PRIMARY KEY,
  client TEXT NOT NULL,
  path TEXT NOT NULL,
  content TEXT,
  summary TEXT NOT NULL,
  queued_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS conflicts ${CONFLICTS_COLUMNS};
CREATE TABLE IF NOT EXISTS held (
  path TEXT PRIMARY KEY NOT NULL,
  content TEXT NOT NULL,
  previous TEXT,
  at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS authored (
  path TEXT PRIMARY KEY NOT NULL,
  blob_sha TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS owner_merges (
  path TEXT PRIMARY KEY NOT NULL,
  content TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS owner_changes (
  path TEXT NOT NULL,
  at INTEGER NOT NULL,
  removed INTEGER NOT NULL DEFAULT 0,
  client TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS archived_tasks (
  path TEXT PRIMARY KEY NOT NULL,
  blob_sha TEXT NOT NULL,
  at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sync_stops (
  id INTEGER PRIMARY KEY,
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  rounds INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS feedback (
  client TEXT NOT NULL,
  path TEXT NOT NULL,
  version TEXT NOT NULL,
  signal TEXT NOT NULL CHECK (signal IN ('helpful', 'stale', 'wrong')),
  at INTEGER NOT NULL,
  PRIMARY KEY (client, path, version)
);
CREATE TABLE IF NOT EXISTS recalls (
  path TEXT PRIMARY KEY NOT NULL,
  count INTEGER NOT NULL,
  last_at INTEGER NOT NULL
) WITHOUT ROWID;
`;

/**
 * The column a lost write carries since #115, on a vault of an older shape too, and the index the
 * status and the report read instead of the rows, so they never read `content`. Safe to run twice.
 * The index is made here, not in `SCHEMA`: on an older vault, `SCHEMA` runs before the column exists.
 */
export function addUntainted(sql: SqlStorage): void {
  const has =
    sql.exec("SELECT 1 FROM pragma_table_info('conflicts') WHERE name = 'untainted'").toArray()
      .length > 0;
  if (!has) sql.exec("ALTER TABLE conflicts ADD COLUMN untainted INTEGER");
  sql.exec(
    "CREATE INDEX IF NOT EXISTS conflicts_listing ON conflicts (client, reason, untainted, at, path)",
  );
}

/**
 * A vault from before #98 has a `conflicts` whose `CHECK` lacks the reason `recovery`. SQLite changes
 * a `CHECK` only by rebuilding the table: the rows go into a new table with the columns the two
 * share, and it takes the old one's name. Run it before `addUntainted`, which makes the index
 * again. Safe to run twice; the caller holds the transaction.
 */
export function migrateConflicts(sql: SqlStorage): void {
  const table = sql
    .exec<{ sql: string }>(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'conflicts'",
    )
    .toArray()[0];
  if (table === undefined || table.sql.includes("'recovery'")) return;
  sql.exec(`CREATE TABLE conflicts_new ${CONFLICTS_COLUMNS}`);
  const columns = sql
    .exec<{ name: string }>(
      `SELECT name FROM pragma_table_info('conflicts')
        WHERE name IN (SELECT name FROM pragma_table_info('conflicts_new'))`,
    )
    .toArray()
    .map((row) => row.name)
    .join(", ");
  sql.exec(`INSERT INTO conflicts_new (${columns}) SELECT ${columns} FROM conflicts`);
  sql.exec("DROP TABLE conflicts");
  sql.exec("ALTER TABLE conflicts_new RENAME TO conflicts");
}

/** The codes of `state.last_error` (#115): which catch saw the last error, never what it said. */
type ErrorCode = "sync" | "index" | "rebuild" | "routine";

const encoder = new TextEncoder();
const bytes = (text: string | null) => (text === null ? 0 : encoder.encode(text).byteLength);

let backendForTesting: VaultBackend | null | undefined;

/** Tests run in the Worker's isolate and swap the backend with this. Production never calls it. */
export function replaceBackendForTesting(backend: VaultBackend | null | undefined): void {
  backendForTesting = backend;
}

let rebuildForTesting: { files?: number; bytes?: number; fail?: number } | undefined;

/**
 * Tests lower a rebuild step's limits with this, and make the next `fail` steps throw before they
 * apply anything; `undefined` restores the defaults. Production never calls it.
 */
export function replaceRebuildForTesting(
  options: { files?: number; bytes?: number; fail?: number } | undefined,
): void {
  rebuildForTesting = options === undefined ? undefined : { ...options };
}

let firstSyncForTesting: { reads?: number; readSize?: number } | undefined;

/**
 * Tests lower a first sync step's budget with this (#173): `reads` reads of `readSize` files, at
 * most `READ_LIMIT`; `undefined` restores the defaults. Production never calls it.
 */
export function replaceFirstSyncForTesting(
  options: { reads?: number; readSize?: number } | undefined,
): void {
  firstSyncForTesting = options === undefined ? undefined : { ...options };
}

/** What the memory answers before the first sync completes (#173). */
type FirstSyncGate = "open" | "rebuilding" | "unavailable";

/** A step of the first sync found the one before it stopped: the isolate never finished it. */
class FirstSyncStopped extends Error {
  override name = "FirstSyncStopped";
}

/** The first sync waits for GitHub's retry: a memory operation answers as on a failed call. */
class FirstSyncWaits extends Error {
  override name = "FirstSyncWaits";
}

/** The GitHub backend, or null while the vault isn't configured. */
function backendFor(env: VaultEnv): VaultBackend | null {
  const { GITHUB_APP_ID, GITHUB_INSTALLATION_ID, VAULT_REPOSITORY, GITHUB_APP_PRIVATE_KEY } = env;
  if (!GITHUB_APP_ID || !GITHUB_INSTALLATION_ID || !VAULT_REPOSITORY || !GITHUB_APP_PRIVATE_KEY) {
    return null;
  }
  return new GitHubVaultBackend({
    appId: GITHUB_APP_ID,
    installationId: GITHUB_INSTALLATION_ID,
    repository: VAULT_REPOSITORY,
    privateKey: GITHUB_APP_PRIVATE_KEY,
    fetch: (input, init) => fetch(input, init),
  });
}

/** An error's name for the logs, never its message: GitHub's and memory's can quote a note. */
function errorName(error: unknown): string {
  return error instanceof Error ? error.name : "unknown error";
}

interface IndexableRow extends Record<string, SqlStorageValue> {
  path: string;
  content: string | null;
  blob_sha: string;
  held: number;
}

interface QueuedRow extends Record<string, SqlStorageValue> {
  id: number;
  client: string;
  path: string;
  content: string | null;
  summary: string;
}

/**
 * The vault's working copy and its single writer (Kelpie's ADR-0005, ADR-0020 §3). It keeps the
 * files of the synced head in SQLite and queues the clients' writes, which reads see at once and an
 * alarm commits in batches. Pushes arrive through the webhook and a periodic reconcile.
 *
 * When a sync brings a change to a file with queued writes:
 * - if the change is one of the server's own queued writes, whose commit landed though GitHub's
 *   answer was lost, the writes up to it are done;
 * - otherwise it is the owner's edit: the server's latest write is merged into it line by line, the
 *   owner's side winning where they overlap, and the writes that lost are kept as conflicts.
 *
 * A file pushed with conflict markers is held: reads and the index see its version from before the
 * conflict, and queued writes to it wait until the owner pushes a version without markers.
 */
export class Vault extends DurableObject<VaultEnv> {
  /** GitHub calls are asynchronous; syncs, flushes and forgets run one at a time. */
  #work: Promise<unknown> = Promise.resolve();
  /** One backend per object, so its installation token is reused until it expires. */
  #cachedBackend: VaultBackend | null | undefined;
  /** Memory's index, derived from the files: it follows every move of `head`. */
  readonly #memory: MemoryIndex;
  /** Recoveries in progress, and one armed for the restart, which clears both (#98). */
  #calls = 0;
  #armed = false;

  constructor(ctx: DurableObjectState, env: VaultEnv) {
    super(ctx, env);
    ctx.storage.sql.exec(SCHEMA);
    ctx.storage.transactionSync(() => migrateConflicts(ctx.storage.sql));
    addUntainted(ctx.storage.sql);
    this.#memory = new MemoryIndex(ctx.storage);
  }

  /**
   * Whether the index holds what the clients see at `head`, and hasn't started over since: the
   * marker `index_visible`, which only this code writes, says the queued versions are in it too.
   */
  #indexedAt(head: string | null): boolean {
    const commit = this.#get("index_commit");
    return (
      head !== null &&
      this.#get("index_head") === head &&
      this.#memory.lastCommit()?.sha === commit &&
      this.#get("index_visible") === commit
    );
  }

  /** A fresh id for a step of the index toward `head`: a head can come back after a rewind. */
  #stepId(head: string): string {
    const seq = Number(this.#get("index_seq") ?? "0") + 1;
    this.#set("index_seq", `${seq}`);
    return `${head}#${seq}`;
  }

  /**
   * Brings the index to what the clients see at `to`, inside the caller's transaction (#84): the
   * `paths` alone when the index was there at `from`, else everything (the catch-up, which applies
   * on top of the index and drops nothing).
   */
  #indexStep(from: string | null, to: string, paths: readonly string[] | null): void {
    const { steps, authored } =
      paths !== null && this.#indexedAt(from) ? this.#visibleSteps(paths) : this.#visibleSteps();
    let id = "";
    for (const changes of steps) {
      id = this.#stepId(to);
      this.#memory.applyNow({ sha: id, committedAt: Date.now(), changes }, authored);
    }
    this.#set("index_head", to);
    this.#set("index_commit", id);
    this.#set("index_visible", id);
  }

  /**
   * What the index must hold, as steps, and the blobs among them that the server wrote. With
   * `paths`, one step: each path's visible version, or its removal. Without, two: the synced files
   * (a held one as it was before its conflict) with the removal of every other path the index
   * holds, then the latest queued write of each path, so the synced version stays in the index's
   * history under a queued one.
   */
  #visibleSteps(paths?: readonly string[]): { steps: VaultChange[][]; authored: string[] } {
    const authored: string[] = [];
    const queued = (path: string, content: string | null): VaultChange => {
      if (content === null) return { path, content };
      const blobSha = gitBlobShaSync(content);
      // A write equal to the synced file commits nothing, so its blob isn't the server's.
      if (content !== this.#fileContent(path)) authored.push(blobSha);
      return { path, content, blobSha };
    };
    if (paths !== undefined) {
      const changes = [...new Set(paths)].map((path) => {
        const shown = this.#shown(path);
        if (shown.queued) return queued(path, shown.content);
        return shown.blobSha === undefined
          ? { path, content: shown.content }
          : { path, content: shown.content, blobSha: shown.blobSha };
      });
      return { steps: [changes], authored };
    }
    const synced: VaultChange[] = this.#indexable();
    const given = new Set(synced.map((change) => change.path));
    const latest = this.#exec<{ path: string; content: string | null }>(
      `SELECT path, content FROM queue q
       WHERE id = (SELECT max(id) FROM queue WHERE path = q.path) ORDER BY path`,
    );
    const inQueue = new Set(latest.map((row) => row.path));
    for (const path of this.#memory.currentPaths()) {
      if (!given.has(path) && !inQueue.has(path)) synced.push({ path, content: null });
    }
    return {
      steps: [synced, latest.map((row) => queued(row.path, row.content))],
      authored,
    };
  }

  /** The working copy as memory indexes it: a held file as it was before its conflict. */
  #indexable(): VaultChange[] {
    return this.#syncedChanges(this.#exec<IndexableRow>(INDEXABLE));
  }

  /** Rows of `INDEXABLE` as the index takes them; a held file new with its conflict has none. */
  #syncedChanges(rows: readonly IndexableRow[]): VaultChange[] {
    return rows.flatMap((file): VaultChange[] => {
      if (file.content === null) return [];
      // GitHub's blob SHA for a synced file; the index hashes a held file's earlier version.
      return file.held === 0 && file.blob_sha !== ""
        ? [{ path: file.path, content: file.content, blobSha: file.blob_sha }]
        : [{ path: file.path, content: file.content }];
    });
  }

  /**
   * Brings the index to `head` when it isn't there: after a crash, after a new schema started it
   * over, after a step that failed, or when this code first runs on an index the previous code left
   * without the queued versions.
   */
  async #catchUp(): Promise<void> {
    // A rebuild in steps owns the index until its last step (#103): here it would be one transaction.
    if (this.#memory.rebuilding() || this.#gateClosed()) return;
    const head = this.#get("head");
    if (head === null || this.#indexedAt(head)) return;
    this.ctx.storage.transactionSync(() => this.#indexStep(null, head, null));
  }

  /** While a recovery runs or waits for the restart, nothing new may reach the queue (#98). */
  #gateClosed(): boolean {
    return this.#calls > 0 || this.#armed;
  }

  #backend(): VaultBackend | null {
    if (backendForTesting !== undefined) return backendForTesting;
    if (this.#cachedBackend === undefined) this.#cachedBackend = backendFor(this.env);
    return this.#cachedBackend;
  }

  #exec<T extends Record<string, SqlStorageValue>>(query: string, ...bindings: unknown[]): T[] {
    return this.ctx.storage.sql.exec<T>(query, ...bindings).toArray();
  }

  #get(key: string): string | null {
    return (
      this.#exec<{ value: string }>("SELECT value FROM state WHERE key = ?", key)[0]?.value ?? null
    );
  }

  #set(key: string, value: string): void {
    this.#exec("INSERT OR REPLACE INTO state (key, value) VALUES (?, ?)", key, value);
  }

  #serialize<T>(task: () => Promise<T>): Promise<T> {
    const run = this.#work.then(task);
    this.#work = run.catch(() => undefined);
    return run;
  }

  /** A file's latest queued write, if one waits: its content, null for a removal. */
  #queuedWrite(path: string): { content: string | null } | undefined {
    return this.#exec<{ content: string | null }>(
      "SELECT content FROM queue WHERE path = ? ORDER BY id DESC LIMIT 1",
      path,
    )[0];
  }

  /** A file as the clients see it: its latest queued write, else the synced head's. */
  #visible(path: string): string | null {
    return this.#shown(path).content;
  }

  /**
   * A file as the clients see it, and where that version comes from: the queue, or the synced file
   * with its blob SHA when GitHub gave one. The index takes each path's version from here too.
   */
  #shown(path: string): { content: string | null; queued: boolean; blobSha?: string } {
    const queued = this.#queuedWrite(path);
    if (queued !== undefined) return { content: queued.content, queued: true };
    // A held file shows its version from before the conflict, never the markers.
    const held = this.#exec<{ previous: string | null }>(
      `SELECT held.previous AS previous FROM held
       JOIN files ON files.path = held.path AND files.content = held.content
       WHERE held.path = ?`,
      path,
    )[0];
    if (held !== undefined) return { content: held.previous, queued: false };
    const file = this.#exec<{ content: string; blob_sha: string }>(
      "SELECT content, blob_sha FROM files WHERE path = ?",
      path,
    )[0];
    if (file === undefined) return { content: null, queued: false };
    return file.blob_sha === ""
      ? { content: file.content, queued: false }
      : { content: file.content, queued: false, blobSha: file.blob_sha };
  }

  /**
   * The first sync's gate (#173), and once it is open, the reconcile armed. Before the first sync
   * completes, nothing answers from the vault.
   */
  async #ready(): Promise<FirstSyncGate> {
    const gate = await this.#firstSyncGate();
    if (gate === "open") await this.#alarmBy(Date.now() + RECONCILE_MS);
    return gate;
  }

  async read(path: string): Promise<string | null> {
    if (this.#backend() === null) return null;
    if ((await this.#ready()) !== "open") throw new Error("the first sync hasn't completed");
    return this.#visible(path);
  }

  /**
   * Queues a client's writes, which every read sees at once, under the same rules as after their
   * commit, which the alarm makes seconds later with one `Zikaron-Client` trailer per client. Only
   * memory and knowledge are writable, and the client's own memory folder.
   */
  async write(
    client: string,
    changes: { path: string; content: string | null }[],
    summary: string,
  ): Promise<WriteResult> {
    return this.#write(client, changes, summary);
  }

  /**
   * `write`, and with `expected` the text each path must still show (null: free), checked in the
   * transaction that queues: otherwise nothing is queued, and the answer is `changed`.
   */
  async #write(
    client: string,
    changes: { path: string; content: string | null }[],
    summary: string,
    expected?: ReadonlyMap<string, string | null>,
  ): Promise<WriteResult> {
    if (this.#backend() === null) return { ok: false, reason: "vault_off" };
    if (this.#gateClosed()) return { ok: false, reason: "unavailable" };
    // A write needs the whole first sync as its base: without it, the merge with what is already in
    // the vault takes the vault's version whole and sets the write aside.
    if ((await this.#ready()) !== "open") return { ok: false, reason: "unavailable" };
    const valid =
      isClientName(client) &&
      Array.isArray(changes) &&
      changes.length > 0 &&
      changes.every(
        ({ path, content }) =>
          isWritable(client, path) && (content === null || typeof content === "string"),
      );
    if (!valid) return { ok: false, reason: "invalid_path" };
    const sizes = changes.map(({ content }) => bytes(content));
    if (
      changes.length > MAX_CHANGES ||
      sizes.some((size) => size > MAX_FILE_BYTES) ||
      sizes.reduce((sum, size) => sum + size, 0) > MAX_WRITE_BYTES
    ) {
      return { ok: false, reason: "too_large" };
    }
    const now = Date.now();
    const line = oneLine(summary, `Update memory from ${client}`);
    let accepted: boolean;
    try {
      // What is accepted shows at once, so the index must be at the head first.
      await this.#catchUp();
      accepted = this.ctx.storage.transactionSync(() =>
        this.#accept(client, changes, line, now, expected),
      );
    } catch (error) {
      if (!(error instanceof GateClosed)) {
        console.error("Vault: a write couldn't be accepted", errorName(error));
      }
      return { ok: false, reason: "unavailable" };
    }
    if (!accepted) return { ok: false, reason: "changed" };
    await this.#alarmBy(now + FLUSH_DELAY_MS);
    return { ok: true };
  }

  /**
   * Puts writes in the queue and their versions in the index, inside the caller's transaction; the
   * caller has already checked the path and the size. With `expected`, it queues nothing and
   * answers false when a path no longer shows the text the operation read. The daily routine
   * writes this way too, in `memory/_lint/`, where no client writes.
   */
  #accept(
    client: string,
    changes: readonly { path: string; content: string | null }[],
    summary: string,
    now: number,
    expected?: ReadonlyMap<string, string | null>,
  ): boolean {
    // The caller's transaction rolls back, with whatever else it wrote.
    if (this.#gateClosed()) throw new GateClosed();
    for (const [path, text] of expected ?? []) {
      if (this.#visible(path) !== text) return false;
    }
    for (const { path, content } of changes) {
      this.#exec(
        "INSERT INTO queue (client, path, content, summary, queued_at) VALUES (?, ?, ?, ?, ?)",
        client,
        path,
        content,
        summary,
        now,
      );
    }
    // Never empty here: every caller runs after the first sync.
    const head = this.#get("head") ?? "";
    this.#indexStep(
      head,
      head,
      changes.map((change) => change.path),
    );
    return true;
  }

  /**
   * Takes the database back to a moment or a bookmark at the object's next start (#98): it syncs,
   * checks the floor, writes the marker that tells the restored database it is behind, checks the
   * floor again, and arms the restore. The gate closes before the first `await`, and opens again
   * unless the restore is armed.
   */
  async recover(target: RecoverTarget): Promise<RecoverResult> {
    this.#calls += 1;
    try {
      const result = await this.#serialize(() => this.#recover(target));
      if (result.ok) {
        console.warn("Vault: recovery set", {
          target: "to" in target ? "moment" : "bookmark",
          ...("to" in target ? { minutesBack: Math.round((Date.now() - target.to) / 60_000) } : {}),
          left: result.left,
        });
      } else {
        console.warn("Vault: recovery refused", {
          reason: result.reason,
          ...(result.cause === undefined ? {} : { cause: result.cause }),
        });
      }
      return result;
    } finally {
      this.#calls -= 1;
    }
  }

  async #recover(target: RecoverTarget): Promise<RecoverResult> {
    const backend = this.#backend();
    if (backend === null) return { ok: false, reason: "vault_off" };
    if (this.#armed) return { ok: false, reason: "recovery_armed" };
    // A rebuild in steps holds the working copy still until its last step (#103).
    if (this.#memory.rebuilding()) {
      await this.#rebuildSoon();
      return { ok: false, reason: "unavailable" };
    }
    // No recovery applies before the first sync completes, which records the floor (#173).
    if (this.#get("head") === null) {
      if (this.#get("first_sync_commit") === null) return { ok: false, reason: "unavailable" };
      await this.#alarmBy(Date.now());
      return { ok: false, reason: "rebuilding" };
    }
    // No flush: the queue may be the damage, and git, which the undo doesn't reach, would keep it.
    try {
      await this.#sync();
    } catch {
      return { ok: false, reason: "unavailable" };
    }
    const door = recoveryDoor(this.ctx);
    let bookmark: string;
    if ("to" in target) {
      try {
        bookmark = await door.bookmarkForTime(target.to);
      } catch {
        return { ok: false, reason: "invalid_moment" };
      }
    } else bookmark = target.bookmark;
    const floor = this.#belowFloor(bookmark);
    if (floor !== null) return floor;
    const recovery = await this.#writeMarker(backend);
    if (recovery === null) return { ok: false, reason: "unavailable" };
    // The marker's retry may have synced a rewritten history.
    const again = this.#belowFloor(bookmark);
    if (again !== null) return again;
    const left = this.#exec<{ n: number }>("SELECT count(*) AS n FROM queue")[0]?.n ?? 0;
    let undo: string;
    try {
      undo = await door.restoreOnNextStart(bookmark);
    } catch {
      return { ok: false, reason: "restore_refused" };
    }
    this.#armed = true;
    return { ok: true, recovery, undo, left };
  }

  /** The refusal of a bookmark at or before the floor, or of any while the floor is pending. */
  #belowFloor(bookmark: string): RecoverResult | null {
    const floor = this.#get("erased_at");
    if (this.#get("erasing") !== null || floor === null) {
      return { ok: false, reason: "erased_after", after: null, cause: "pending" };
    }
    if (bookmark > floor) return null;
    const at = new Date(Number(this.#get("erased_time") ?? "0")).toISOString();
    return {
      ok: false,
      reason: "erased_after",
      after: at.replace(/\.\d{3}Z$/, "Z"),
      cause: (this.#get("erased_cause") ?? "erasure") as "erasure" | "first_sync",
    };
  }

  /**
   * Commits a new marker on the synced head, and records it as `#flush` records its commits; the
   * marker isn't vault text, so the files don't change. On `stale` it syncs and tries once more.
   * Its blob SHA, or null on failure.
   */
  async #writeMarker(backend: VaultBackend): Promise<string | null> {
    const text = markerText();
    const recovery = await gitBlobSha(text);
    // Stored before each commit, so one that lands with its answer lost is already known. One that
    // surely didn't land gives the known marker back, or a snapshot that still has the older one
    // would find the database behind. One whose answer was lost may have landed or not: the known
    // marker comes back, and the new one is kept as unsure, which a sync adopts without a repair.
    const known = this.#get("recovery_marker");
    const notLanded = () => {
      if (known === null) this.#exec("DELETE FROM state WHERE key = 'recovery_marker'");
      else this.#set("recovery_marker", known);
    };
    for (let attempt = 0; attempt < 2; attempt += 1) {
      this.#set("recovery_marker", recovery);
      const previousHead = this.#get("head");
      let outcome: Awaited<ReturnType<VaultBackend["commit"]>>;
      try {
        outcome = await backend.commit({
          branch: await this.#branch(backend),
          expectedHead: previousHead ?? "",
          headline: "Zikaron: the database went back",
          body: `Zikaron-Client: ${SERVER_CLIENT}`,
          writes: [{ path: MARKER_PATH, content: text }],
          deletions: [],
        });
      } catch {
        this.ctx.storage.transactionSync(() => {
          notLanded();
          this.#set("recovery_unsure", recovery);
        });
        return null;
      }
      if (outcome.kind === "committed") {
        const commit = outcome.commit;
        this.ctx.storage.transactionSync(() => {
          this.#exec("DELETE FROM state WHERE key = 'recovery_unsure'");
          this.#set("head", commit);
          if (this.#indexedAt(previousHead)) this.#set("index_head", commit);
        });
        return recovery;
      }
      notLanded();
      if (outcome.kind === "refused") return null;
      try {
        await this.#sync();
      } catch {
        return null;
      }
    }
    return null;
  }

  /** Ends the object when a restore is armed, so its next start restores. The call fails by design. */
  async restartIfArmed(): Promise<void> {
    if (this.#armed) recoveryDoor(this.ctx).restart();
  }

  /**
   * Sets the alarm for now: the restarted object syncs at once. It also ends GitHub's wait: a
   * restored database may carry a later `retry_at`, which would leave this alarm to local work
   * (#109).
   */
  async wake(): Promise<void> {
    this.#set("retry_at", "0");
    await this.ctx.storage.setAlarm(Date.now());
  }

  /** Syncs now, and answers the last recovery's counts (#98). */
  async syncNow(): Promise<SyncNowResult> {
    // The rebuild's last step syncs, as the alarm does (#103).
    if (this.#memory.rebuilding()) {
      await this.#rebuildSoon();
      return { ok: false, reason: "unavailable" };
    }
    // A first sync runs in steps: the operator tells it from GitHub's failure (#173). The gate's
    // step that completes it is this call's sync.
    const first = this.#get("head") === null;
    const gate = await this.#firstSyncGate();
    if (gate !== "open") return { ok: false, reason: gate };
    if (!first) {
      try {
        await this.#serialize(() => this.#sync());
      } catch {
        return { ok: false, reason: "unavailable" };
      }
    }
    const report = this.#get("recovery_report");
    return { ok: true, report: report === null ? null : (JSON.parse(report) as RecoveryReport) };
  }

  /** The webhook's call: a push reached `ref`. The alarm syncs a moment later, once per burst. */
  async requestSync(ref: string): Promise<void> {
    if (this.#backend() === null) return;
    const branch = this.#get("branch");
    if (branch !== null && ref !== `refs/heads/${branch}`) return;
    // During a rebuild the sync waits for its last step, which arms it (#103).
    if (this.#memory.rebuilding()) {
      await this.#rebuildSoon();
      return;
    }
    await this.#alarmBy(Date.now() + SYNC_DELAY_MS);
  }

  override async alarm(): Promise<void> {
    if (this.#backend() === null) return;
    // A rebuild in steps runs alone, one step per alarm: no flush, sync or daily routine, so the
    // working copy holds still under it (#103). A `forget` may have ended it in the meantime.
    if (this.#memory.rebuilding() && (await this.#serialize(() => this.#rebuild()))) return;
    // The index catches up with the head when a new schema started it over or a crash left it
    // behind. It comes before the GitHub work, which moves the index on its own, and fails without
    // delaying the writes.
    try {
      await this.#serialize(() => this.#catchUp());
    } catch (error) {
      this.#failed("index");
      console.error("Vault: the index couldn't catch up", errorName(error));
    }
    // While the retry waits, an alarm that comes for local work runs only that work, and
    // GitHub's round waits for `retry_at` (#109). With no local work due, it tries GitHub, as
    // before.
    const now = Date.now();
    if (now < Number(this.#get("retry_at") ?? "0") && this.#localDueAt() <= now) {
      try {
        await this.#serialize(() => this.#lifecycle());
      } finally {
        await this.#alarmWhileRetrying();
      }
      return;
    }
    let done: boolean;
    try {
      await this.#serialize(() => this.#flush());
      done = await this.#serialize(() => this.#sync());
      this.#goodRound();
    } catch (error) {
      await this.#roundFailed(error);
      // Local work still runs at its own time (#109): what the routine queues waits for GitHub's
      // next good round, like any write. The alarm then comes for local work, if it is sooner.
      try {
        await this.#serialize(() => this.#lifecycle());
      } finally {
        await this.#alarmWhileRetrying();
      }
      return;
    }
    // A first sync in steps takes its next step at once, and nothing else runs before it ends (#173).
    if (!done) {
      await this.ctx.storage.setAlarm(Date.now());
      return;
    }
    // The daily routine comes after the GitHub work and fails on its own: the writes are already
    // out, and what it queues goes out on the next alarm, just below.
    await this.#serialize(() => this.#lifecycle());
    const queued =
      this.#exec<{ n: number }>(`SELECT count(*) AS n FROM queue WHERE path NOT IN (${HELD})`)[0]
        ?.n ?? 0;
    await this.#alarmBy(Date.now() + (queued > 0 ? FLUSH_DELAY_MS : RECONCILE_MS));
  }

  /**
   * Forgets erased content, once the owner rewrote the vault's history: it syncs to the rewritten
   * head, rebuilds memory's index from the working copy alone, which drops every old version, and
   * deletes the rows that name `paths`. A path ending in `/` names a folder. It answers which named
   * files the vault still has. Git is never touched.
   */
  async forget(paths: unknown): Promise<ForgetResult> {
    if (this.#backend() === null) return { ok: false, reason: "vault_off" };
    if (this.#gateClosed()) return { ok: false, reason: "unavailable" };
    const valid =
      Array.isArray(paths) &&
      paths.length > 0 &&
      paths.length <= MAX_FORGET_PATHS &&
      paths.every(
        (path) => typeof path === "string" && path.length > 0 && path.length <= MAX_PATH_CHARS,
      );
    if (!valid) return { ok: false, reason: "invalid_input" };
    // No erasure before the first sync completes: the transaction that completes it deletes its
    // rows, which hold the vault's text outside the tables an erasure cleans (#173).
    if ((await this.#firstSyncGate()) !== "open") return { ok: false, reason: "unavailable" };
    const named = JSON.stringify(paths);
    // A path, or a folder's whole content when it ends in `/`. The table's column is named in full:
    // json_each has a `path` column of its own.
    const matches = (table: string) => `EXISTS (SELECT 1 FROM json_each(?) AS named
      WHERE ${table}.path = named.value
        OR (substr(named.value, -1) = '/' AND substr(${table}.path, 1, length(named.value)) = named.value))`;
    return this.#serialize(async (): Promise<ForgetResult> => {
      // The erasure never waits for a rebuild: it completes the index first, so the sync's trust
      // decisions read the whole of it (#103). On a failure the mark stays, to try again.
      if (this.#memory.rebuilding()) {
        try {
          this.ctx.storage.transactionSync(() => {
            const head = this.#get("head");
            if (head !== null) this.#indexStep(null, head, null);
            this.#memory.finishRebuild();
            this.#set("rebuild_failures", "0");
          });
        } catch (error) {
          console.error("Vault: forgetting couldn't complete the index", errorName(error));
          return { ok: false, reason: "unavailable" };
        }
      }
      try {
        await this.#sync();
      } catch (error) {
        console.error("Vault: forgetting couldn't sync", errorName(error));
        return { ok: false, reason: "unavailable" };
      }
      let forgotten: number;
      try {
        forgotten = this.ctx.storage.transactionSync(() => {
          let rows = 0;
          for (const table of PATH_TABLES) {
            // A file the vault still holds with markers keeps its hold, or reads would show them.
            const keep =
              table === "held"
                ? " AND NOT EXISTS (SELECT 1 FROM files WHERE files.path = held.path AND files.content = held.content)"
                : "";
            const where = `FROM ${table} WHERE ${matches(table)}${keep}`;
            rows += this.#exec<{ n: number }>(`SELECT count(*) AS n ${where}`, named)[0]?.n ?? 0;
            this.#exec(`DELETE ${where}`, named);
          }
          // The report, queued, set aside, in a merge or held, may name what is erased: it goes, and
          // the next alarm, soon, writes it again with what is left (as in Kelpie).
          for (const table of ["queue", "conflicts", "owner_merges", "held"]) {
            this.#exec(`DELETE FROM ${table} WHERE path = ?`, LIFECYCLE_REPORT_PATH);
          }
          this.#set("lifecycle_after", "0");
          // No recovery may bring back what this erases (#98).
          this.#set("erasing", "erasure");
          // The index starts over from what the clients see, which drops every old version, in the
          // same transaction: a catch-up never drops one, so the erasure is whole only with it.
          const head = this.#get("head") ?? "";
          const { steps, authored } = this.#visibleSteps();
          let id = "";
          const commits = steps.map((changes) => {
            id = this.#stepId(head);
            return { sha: id, committedAt: Date.now(), changes };
          });
          this.#memory.rebuildNow(commits, authored);
          this.#set("index_head", head);
          this.#set("index_commit", id);
          this.#set("index_visible", id);
          return rows;
        });
      } catch (error) {
        console.error("Vault: forgetting couldn't rebuild the index", errorName(error));
        return { ok: false, reason: "unavailable" };
      }
      await this.#recordFloor();
      const stillInVault = this.#exec<{ path: string }>(
        `SELECT path FROM files WHERE ${matches("files")} ORDER BY path`,
        named,
      ).map((row) => row.path);
      await this.#alarmBy(Date.now() + FLUSH_DELAY_MS);
      // The paths may name people, so the log holds only counts.
      console.log("Vault: forgot erased content", {
        paths: paths.length,
        rows: forgotten,
        stillInVault: stillInVault.length,
      });
      return { ok: true, forgotten, stillInVault };
    });
  }

  /**
   * One step of the rebuild in steps (#103), from the alarm, or false when it already ended. A step
   * that fails is retried on its own counter, never GitHub's, and the log holds only counts.
   */
  async #rebuild(): Promise<boolean> {
    if (!this.#memory.rebuilding()) return false;
    let missing = 0;
    let ended: boolean;
    try {
      const paths = this.#missingPaths();
      missing = paths.length;
      ended = this.#rebuildStep(paths);
    } catch (error) {
      const failures = Number(this.#get("rebuild_failures") ?? "0") + 1;
      this.#set("rebuild_failures", `${failures}`);
      this.#failed("rebuild");
      console.error("Vault: a step of the index's rebuild failed; retrying", {
        failures,
        error: errorName(error),
        missing,
      });
      await this.ctx.storage.setAlarm(
        Date.now() + Math.min(REBUILD_RETRY_MS * 2 ** (failures - 1), MAX_REBUILD_RETRY_MS),
      );
      return true;
    }
    // The next step at once, whatever GitHub's retry: the rebuild doesn't call GitHub. After the
    // last, the flush and the sync that waited go, after any GitHub retry.
    if (ended) await this.#alarmBy(Date.now() + SYNC_DELAY_MS);
    else await this.ctx.storage.setAlarm(Date.now());
    return true;
  }

  /** The paths the index takes that it doesn't hold yet, in path order. */
  #missingPaths(): string[] {
    const current = new Set(this.#memory.currentPaths());
    return this.#exec<{ path: string }>(
      `SELECT path FROM (${INDEXABLE}) WHERE content IS NOT NULL ORDER BY path`,
    )
      .map((row) => row.path)
      .filter((path) => placeOf(path) !== null && !current.has(path));
  }

  /**
   * Applies the next batch of `missing`, or, with none left, the queue on top: that last step moves
   * the index's markers and deletes the mark. A partial step leaves the markers as they are, so no
   * code takes a partial index for a complete one. True when the rebuild ended.
   */
  #rebuildStep(missing: readonly string[]): boolean {
    const head = this.#get("head");
    if (head === null) {
      // A vault never synced has nothing to index: the first sync builds it.
      this.ctx.storage.transactionSync(() => {
        this.#memory.finishRebuild();
        this.#set("rebuild_failures", "0");
      });
      return true;
    }
    if (rebuildForTesting?.fail !== undefined && rebuildForTesting.fail > 0) {
      rebuildForTesting.fail -= 1;
      throw new Error("a test's failing step");
    }
    if (missing.length === 0) {
      this.ctx.storage.transactionSync(() => {
        const queued = this.#exec<{ path: string }>(
          "SELECT DISTINCT path FROM queue ORDER BY path",
        ).map((row) => row.path);
        const { steps, authored } = this.#visibleSteps(queued);
        const id = this.#stepId(head);
        this.#memory.applyNow(
          { sha: id, committedAt: Date.now(), changes: steps[0] ?? [] },
          authored,
        );
        this.#set("index_head", head);
        this.#set("index_commit", id);
        this.#set("index_visible", id);
        this.#memory.finishRebuild();
        this.#set("rebuild_failures", "0");
      });
      return true;
    }
    const limits = {
      files: rebuildForTesting?.files ?? REBUILD_STEP_FILES,
      bytes: rebuildForTesting?.bytes ?? REBUILD_STEP_BYTES,
    };
    const rows = this.#exec<IndexableRow>(
      `SELECT * FROM (${INDEXABLE}) WHERE path IN (SELECT value FROM json_each(?)) ORDER BY path`,
      JSON.stringify(missing.slice(0, limits.files)),
    );
    const batch = rebuildBatch(
      rows.map((row) => ({ row, bytes: bytes(row.content) })),
      limits,
    ).map((sized) => sized.row);
    // A synced file isn't a queued version: no blob of its is the server's here.
    this.ctx.storage.transactionSync(() => {
      this.#memory.applyNow(
        { sha: this.#stepId(head), committedAt: Date.now(), changes: this.#syncedChanges(batch) },
        [],
      );
      this.#set("rebuild_failures", "0");
    });
    return false;
  }

  /**
   * Brings a pending step forward, unless a failed one waits for its backoff: neither a request nor
   * a webhook cuts that short.
   */
  async #rebuildSoon(): Promise<void> {
    if (Number(this.#get("rebuild_failures") ?? "0") > 0) return;
    const now = Date.now();
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current > now) await this.ctx.storage.setAlarm(now);
  }

  /** Files held with conflict markers, which wait for the owner to push them without markers. */
  async held(): Promise<HeldFile[]> {
    if (this.#backend() === null) return [];
    return this.#exec<{ path: string; at: number }>("SELECT path, at FROM held ORDER BY at");
  }

  // The memory operations (Kelpie's #126, without models), per client. Each takes the name of the
  // client the route authenticated and reads its configuration here. Every read goes through the
  // read policy of ADR-0001 §5: a note the reader can't see answers as a note that doesn't exist.
  // Reads see what the server accepted, queued or committed, each version under the reader's
  // policy as after its commit (#84).

  /** The client by name, with its read policy; null when the configuration doesn't have it. */
  #who(name: unknown): { client: Client; policy: ReaderPolicy } | null {
    if (typeof name !== "string") return null;
    let clients: Clients;
    try {
      clients = parseClients(this.env.ZIKARON_CLIENTS);
    } catch {
      return null;
    }
    const client = [...clients.values()].find((each) => each.name === name);
    return client === undefined ? null : { client, policy: readerPolicy(client, clients) };
  }

  /**
   * Whether a lookup of the past comes from a reader that isn't `exposed` (#165). Only an exposed
   * reader sees every version, so only it asks about the past. Absent and `null` make a lookup of
   * now, as for `#asOfInstant`.
   */
  #pastRefused(policy: ReaderPolicy, asOf: string | null | undefined): boolean {
    return asOf !== undefined && asOf !== null && policy.mode !== "exposed";
  }

  /** The instant `asOf` names, undefined without one, or why it isn't valid (#110). */
  #asOfInstant(asOf: string | null | undefined): number | undefined | Invalid {
    if (asOf === undefined || asOf === null) return undefined;
    const at = instantOf(asOf);
    if (at === null) return { ok: false, reason: "invalid", problems: [AS_OF_FORMAT] };
    if (at > Date.now()) return { ok: false, reason: "invalid", problems: [AS_OF_FUTURE] };
    return at;
  }

  /** Whether the instant is before the history the index covers (#110). */
  #beforeHistory(at: number): boolean {
    // The routine drops versions replaced more than 7 days before (ADR-0012). No commit: no history.
    return at < Math.max(this.#memory.historyFrom() ?? Infinity, Date.now() - REPORT_WINDOW_MS);
  }

  /**
   * The index at the head, for the memory operations; false while it is rebuilt in steps (#103) or
   * synced for the first time (#173), when no answer may come from it. Then the next step is brought
   * forward. A first sync that waits for GitHub's retry throws, as a failed GitHub call does.
   */
  async #memoryReady(): Promise<boolean> {
    if (this.#memory.rebuilding()) {
      await this.#rebuildSoon();
      return false;
    }
    const gate = await this.#ready();
    if (gate === "unavailable") throw new FirstSyncWaits();
    if (gate === "rebuilding") return false;
    await this.#catchUp();
    return true;
  }

  /**
   * A path's current version as the write rule reads it (ADR-0001 §4): the trust comes from the
   * index, with every client's configuration. A merge of the server's write with the owner's edit
   * keeps the owner's lines and counts as the owner's, as in Kelpie (#160), from the sync that
   * made it, while it waits in the queue too.
   */
  #previous(found: IndexedVersion, client: Client, policy: ReaderPolicy): Previous {
    const trust = this.#memory.trust(found.path, policy) ?? { ownerGrade: false, tainted: true };
    const merged =
      this.#exec(
        "SELECT 1 AS one FROM owner_merges WHERE path = ? AND content = ?",
        found.path,
        this.#visible(found.path),
      ).length > 0;
    return {
      ownerGrade: trust.ownerGrade || merged,
      tainted: trust.tainted,
      archived: found.archived,
      inCore: coreCarries(
        { path: found.path, scope: found.scope, pinned: found.pinned },
        client.name,
      ),
      pending: found.origin?.review === "pending",
      client: found.origin?.client ?? null,
    };
  }

  /**
   * The core (#112) for the client: the notes pinned in the global scope or in its own, the owner's
   * profile and its own, only the ones it can see, each with its origin. 1,000 tokens by default,
   * 4,000 at most. A failure answers an empty block, and the conversation goes on without it; its
   * `status` says why (#119). An unknown client is told so before anything about the vault.
   */
  async core(name: string, budgetTokens?: number | null): Promise<CoreResult | Rebuilding> {
    const empty = (status: MemoryStatus): CoreResult => ({
      text: "",
      tokens: 0,
      paths: [],
      omitted: 0,
      status,
    });
    const who = this.#who(name);
    if (who === null) return empty("unauthorized");
    if (this.#backend() === null) return empty("vault_off");
    const budget = budgetOf(budgetTokens, CORE_TOKENS, MAX_CORE_TOKENS);
    if (budget === 0) return empty("no_budget");
    try {
      if (!(await this.#memoryReady())) return REBUILDING;
      const serverLine = this.#serverLine(who.policy);
      const core = coreBlock(this.#memory, {
        agentId: who.client.name,
        budgetTokens: budget,
        now: Date.now(),
        reader: who.policy,
        ...(serverLine === null ? {} : { serverLine }),
      });
      return { ...core, status: "ok" };
    } catch (error) {
      console.error("Vault: the core failed", errorName(error));
      return empty("unavailable");
    }
  }

  /**
   * The core's line (#115): fixed text that says what waits for the owner, or null when nothing
   * does. Lost and queued writes don't wait for the owner: the status has them. A failure here
   * logs only the error's name and gives the core without the line: the line never costs the core.
   */
  #serverLine(policy: ReaderPolicy): string | null {
    try {
      const { pending, held } = this.#waiting(policy);
      const clauses: string[] = [];
      if (this.#stopped(Date.now())) clauses.push("the sync with GitHub stopped");
      if (pending > 0) {
        clauses.push(
          pending === 1
            ? `1 note you can see waits for the owner's "yes"`
            : `${pending} notes you can see wait for the owner's "yes"`,
        );
      }
      if (held > 0) {
        clauses.push(
          held === 1
            ? "1 of your notes is held by a conflict the owner has to resolve"
            : `${held} of your notes are held by a conflict the owner has to resolve`,
        );
      }
      if (clauses.length === 0) return null;
      return `zikaron: ${clauses.join("; ")}. memory_status or /v1/status has the details.`;
    } catch (error) {
      console.error("Vault: the core's line failed", errorName(error));
      return null;
    }
  }

  /**
   * The memories that answer a question, in the fence (#110), without vectors or rerank: the
   * `needsMemory` gate, the search with the reader's policy, without the expired ones, and the
   * packing into the budget (1,000 tokens by default, 8,000 at most). A failure answers an empty
   * block, with the `status` that says why (#119), in the core's order, then the gate. `exclude`
   * holds versions the session already recalled (#124): they leave before the limit, so the next
   * notes take their place, and `omitted` doesn't count them.
   */
  async recall(
    name: string,
    question: string,
    options: {
      budgetTokens?: number | null | undefined;
      includeArchived?: boolean | null | undefined;
      exclude?: readonly string[] | undefined;
      ownerOnly?: boolean | null | undefined;
    } = {},
  ): Promise<RecallResult | Rebuilding> {
    const empty = (status: MemoryStatus): RecallResult => ({
      text: "",
      tokens: 0,
      paths: [],
      versions: [],
      omitted: 0,
      status,
    });
    const who = this.#who(name);
    if (who === null) return empty("unauthorized");
    if (this.#backend() === null) return empty("vault_off");
    const budget = budgetOf(options?.budgetTokens, RECALL_TOKENS, MAX_RECALL_TOKENS);
    if (budget === 0) return empty("no_budget");
    const text = typeof question === "string" ? question.slice(0, MAX_QUESTION_CHARS).trim() : "";
    if (!needsMemory(text)) return empty("nothing_to_search");
    try {
      if (!(await this.#memoryReady())) return REBUILDING;
      const excluded = new Set(options?.exclude ?? []);
      const hits = retrieve(this.#memory, text, {
        limit: RECALL_LIMIT + excluded.size,
        notExpiredAt: Date.now(),
        reader: who.policy,
        includeArchived: options?.includeArchived === true,
        ownerOnly: options?.ownerOnly === true,
      });
      const unseen = hits.filter(
        (hit) =>
          !excluded.has(this.#memory.versionOf(hit.path, hit.commit)?.blobSha.slice(0, 12) ?? ""),
      );
      const packed = pack(this.#memory, unseen.slice(0, RECALL_LIMIT), {
        budgetTokens: budget,
        reader: who.policy,
      });
      // The recall counts (#172): best effort, so a failure never costs the client its recall. It
      // runs with no `await` after `pack`, so a `forget` can't fall between them.
      if (packed.paths.length > 0) {
        try {
          const now = Date.now();
          this.ctx.storage.transactionSync(() => {
            for (const path of packed.paths) {
              this.ctx.storage.sql.exec(
                `INSERT INTO recalls (path, count, last_at) VALUES (?, 1, ?)
                 ON CONFLICT (path) DO UPDATE SET count = count + 1, last_at = excluded.last_at`,
                path,
                now,
              );
            }
          });
        } catch (error) {
          console.error("Vault: counting a recall failed", errorName(error));
        }
      }
      return { ...packed, status: "ok" };
    } catch (error) {
      console.error("Vault: recall failed", errorName(error));
      return empty("unavailable");
    }
  }

  /**
   * The notes that answer a search, for `memory_search`: the same search as the recall, as a list
   * in the fence. 3 by default, 10 at most. Each current note gives its version, the one every
   * read shows, queued or committed.
   */
  async search(
    name: string,
    query: string,
    options: {
      k?: number | null | undefined;
      includeArchived?: boolean | null | undefined;
      ownerOnly?: boolean | null | undefined;
      asOf?: string | null | undefined;
    } = {},
  ): Promise<SearchResult> {
    const who = this.#who(name);
    if (who === null) return { ok: false, reason: "unauthorized" };
    if (this.#pastRefused(who.policy, options?.asOf)) return AS_OF_NOT_ALLOWED;
    if (this.#backend() === null) return { ok: false, reason: "vault_off" };
    const asOf = this.#asOfInstant(options?.asOf);
    if (typeof asOf === "object") return asOf;
    const k = Math.min(
      Math.max(Math.floor(Number(options?.k ?? SEARCH_K)) || SEARCH_K, 1),
      MAX_SEARCH_K,
    );
    const text = typeof query === "string" ? query.slice(0, MAX_QUESTION_CHARS).trim() : "";
    try {
      if (!(await this.#memoryReady())) return REBUILDING;
      if (asOf !== undefined && this.#beforeHistory(asOf)) return BEFORE_HISTORY;
      const hits =
        text === ""
          ? []
          : retrieve(this.#memory, text, {
              limit: RECALL_LIMIT,
              notExpiredAt: Date.now(),
              reader: who.policy,
              includeArchived: options?.includeArchived === true,
              ownerOnly: options?.ownerOnly === true,
              ...(asOf === undefined ? {} : { asOf }),
            }).slice(0, k);
      return { ok: true, ...this.#hitsOf(hits, who.policy) };
    } catch (error) {
      console.error("Vault: search failed", errorName(error));
      return { ok: false, reason: "unavailable" };
    }
  }

  /**
   * Hits as the search shows them: each current note with its version and origin line, rendered
   * in the fence. A hit whose version the index no longer has is dropped.
   */
  #hitsOf(hits: readonly SearchHit[], policy: ReaderPolicy): { text: string; notes: NoteHit[] } {
    const found = hits.flatMap((hit) => {
      const version = this.#memory.versionOf(hit.path, hit.commit);
      if (version === null) return [];
      const note: NoteHit = {
        path: hit.path,
        title: hit.title,
        abstract: hit.abstract,
        kind: hit.kind,
        scope: version.scope,
        validFrom: version.validFrom,
        invalidAt: version.invalidAt,
        archived: version.archived,
        origin: provenanceLine(this.#memory, version, policy),
        version: hit.current ? version.blobSha.slice(0, 12) : null,
      };
      return [
        {
          note,
          current: hit.current,
          start: bodyWithoutHeading(version.title, version.body).slice(0, 400),
        },
      ];
    });
    return {
      text: renderHits(
        found.map(({ note, current, start }) => ({
          ...note,
          current,
          start,
          provenance: note.origin,
        })),
      ),
      notes: found.map(({ note }) => note),
    };
  }

  /**
   * A note, one page at a time, for `memory_read`: the index's version the reader can see, archived
   * too, and on the first page the links it can follow. A body link, an embed or a source to a note
   * whose validity ended is left out, as recall and search leave the note out (#171); `contradicts`
   * and `merged_into` stay. Anything else is "not found", whether it exists or not. `maxChars` makes
   * the page smaller, and `truncated` says the cap cut it (#121).
   */
  async readNote(
    name: string,
    path: string,
    options: {
      offset?: number | null | undefined;
      maxChars?: number | null | undefined;
      asOf?: string | null | undefined;
    } = {},
  ): Promise<ReadResult> {
    const notFound: ReadResult = { ok: false, reason: "not_found" };
    const who = this.#who(name);
    if (who === null) return { ok: false, reason: "unauthorized" };
    if (this.#pastRefused(who.policy, options?.asOf)) return AS_OF_NOT_ALLOWED;
    if (typeof path !== "string" || path.length > MAX_PATH_CHARS) return notFound;
    if (this.#backend() === null) return { ok: false, reason: "vault_off" };
    const asOf = this.#asOfInstant(options?.asOf);
    if (typeof asOf === "object") return asOf;
    const reader = who.policy;
    try {
      if (!(await this.#memoryReady())) return REBUILDING;
      if (asOf !== undefined && this.#beforeHistory(asOf)) return BEFORE_HISTORY;
      const version =
        asOf === undefined
          ? this.#memory.current(path, { reader })
          : this.#memory.heldAt(path, asOf, { reader });
      // A queued removal already took the note out.
      if (version === null || this.#visible(path) === null) return notFound;
      const offset = Math.max(Math.floor(Number(options?.offset ?? 0)) || 0, 0);
      const links: { title: string; path: string }[] = [];
      // A link resolves against the current notes, so a lookup of the past shows none (#110).
      if (offset === 0 && asOf === undefined) {
        const seen = new Set([path]);
        const now = Date.now();
        for (const link of this.#memory.links(path, { reader })) {
          if (link.path === null || seen.has(link.path)) continue;
          const target = this.#memory.current(link.path, { reader });
          if (target === null) continue;
          const ended = target.invalidAt !== null && target.invalidAt <= now;
          if (ended && ENDED_LINK_KINDS.has(link.kind)) continue;
          seen.add(link.path);
          links.push({ title: target.title, path: link.path });
        }
      }
      const shown = version.current ? version.blobSha.slice(0, 12) : null;
      const page = readPage(version, {
        offset,
        links,
        version: shown,
        provenance: provenanceLine(this.#memory, version, reader),
        ...(typeof options.maxChars === "number" ? { maxChars: options.maxChars } : {}),
      });
      return {
        ok: true,
        path,
        text: page.text,
        nextOffset: page.nextOffset,
        version: shown,
        truncated: page.truncated,
      };
    } catch (error) {
      console.error("Vault: reading a note failed", errorName(error));
      return { ok: false, reason: "unavailable" };
    }
  }

  /**
   * The writer behind `memory_write` and `/v1/write`, with the write rule of ADR-0001 §4.
   * - **Where:** with `path`, a note the reader sees gets the memory as a new version, of the same
   *   type and scope, and keeps what the memory left out. Without `path`, the memory goes where the
   *   title puts it, numbered when the path is taken, in the `global` scope by default, or in the
   *   client's own, an area or a project.
   * - **Versions (Kelpie's #297):** `path` asks for the version the reader saw, queued or
   *   committed; a version written later is `changed`, and nothing is written.
   * - **The rule decides** the origin and the level, and refuses: a scheduled routine (`cron`),
   *   `pinned`, an owner's note, a core note, an archived one or another client's. Over a tainted
   *   version, the new one inherits the mark.
   * - **Nothing new:** the same version again, or a note that already says the same and the reader
   *   sees, is `unchanged`, and nothing is written.
   * Title, body, summary, entities and evidence lose their secrets first. The commit summary never
   * names the note.
   */
  async writeNote(
    name: string,
    claim: NoteClaim,
    input: MemoryWriteInput,
  ): Promise<WriteNoteResult> {
    const who = this.#who(name);
    if (who === null) return { ok: false, reason: "unauthorized" };
    const { client, policy } = who;
    const claimed = claimProblems(claim);
    if (claimed.length > 0) return { ok: false, reason: "invalid", problems: claimed };
    if (typeof input !== "object" || input === null || Array.isArray(input)) {
      return { ok: false, reason: "invalid", problems: ["the memory isn't valid"] };
    }
    // A scheduled routine, a pin or aliases are refused before anything else, with no commit.
    const rule = writeClaim(claim, {
      pinned: given(input.pinned) !== undefined,
      aliases: given(input.aliases) !== undefined,
    });
    const early = decideWrite(client, rule, null);
    if (!early.ok) return { ok: false, reason: early.reason };
    if (this.#backend() === null) return { ok: false, reason: "vault_off" };
    const notFound: WriteNoteResult = { ok: false, reason: "not_found" };
    const path = given(input.path);
    try {
      if (!(await this.#memoryReady())) return REBUILDING;
      if (path !== undefined && (typeof path !== "string" || path.length > MAX_PATH_CHARS)) {
        return notFound;
      }
      const found = path === undefined ? null : this.#memory.current(path, { reader: policy });
      if (path !== undefined && found === null) return notFound;
      if (found !== null && !isWritable(client.name, found.path)) {
        return { ok: false, reason: "scope_not_allowed" };
      }
      // The note as the file shows it now; a queued removal already took it out.
      const text = found === null ? null : this.#visible(found.path);
      if (found !== null && text === null) return notFound;
      const before = found === null || text === null ? null : parseNote(found.path, text);
      const problems = this.#writeProblems(input, found, policy);
      if (problems.length > 0) return { ok: false, reason: "invalid", problems };
      const at = new Date().toISOString();
      // Checks every field before any of them is read; the right level comes from the rule.
      await writeMemory(buildMemory(input, before, { level: "inferred" }), { at });
      if (found === null || text === null) {
        return await this.#writeNew(client, policy, rule, input, at);
      }

      const decision = decideWrite(client, rule, this.#previous(found, client, policy));
      if (!decision.ok) return { ok: false, reason: decision.reason };
      const memory = buildMemory(input, before, decision);
      const written = (await writeMemory(memory, { at, existing: text })).text;
      if (sameVersion(text, written)) {
        return {
          ok: true,
          action: "unchanged",
          path: found.path,
          version: noteVersionSync(text),
        };
      }
      const expected = this.#versionProblem(input.version);
      if (expected.problem !== null) {
        return { ok: false, reason: "invalid", problems: [expected.problem] };
      }
      if (expected.version !== noteVersionSync(text)) return { ok: false, reason: "changed" };
      // The queue checks again that the note still shows what was read.
      return await this.#queueNote(
        client.name,
        found.path,
        written,
        "Write a note",
        new Map([[found.path, text]]),
      );
    } catch (error) {
      if (error instanceof MemoryFormatError) {
        return { ok: false, reason: "invalid", problems: [...error.problems] };
      }
      console.error("Vault: writing a memory failed", errorName(error));
      return { ok: false, reason: "unavailable" };
    }
  }

  /** What is wrong with a memory before the rule, as Kelpie checks it. */
  #writeProblems(
    input: MemoryWriteInput,
    found: IndexedVersion | null,
    policy: ReaderPolicy,
  ): string[] {
    const problems: string[] = [];
    // A note merged into another in its scope (#112): what it had is there, and so is the next
    // version. A note the reader can't see isn't named.
    const into = found === null ? null : this.#memory.mergedInto(found.path);
    if (into !== null) {
      problems.push(
        this.#memory.current(into, { reader: policy }) === null
          ? "the note was merged into another note"
          : `the note was merged into ${into}: write to that one`,
      );
    }
    if (found !== null && given(input.scope) !== undefined && input.scope !== found.scope) {
      problems.push(`\`scope\` must be the note's own, ${found.scope}`);
    }
    if (found !== null && input.kind !== found.kind) {
      problems.push(`\`kind\` must be the note's own, ${found.kind}`);
    }
    if (input.kind === "session") {
      problems.push("`kind` can't be session: a conversation's pages are written for it");
    }
    if (typeof input.body === "string" && hasConflictMarkers(input.body)) {
      problems.push("`body` holds merge conflict markers");
    }
    const entities = given(input.entities);
    if (entities !== undefined && !Array.isArray(entities)) {
      problems.push("`entities` must be a list of names");
    }
    if (input.kind === "event" && given(input.validFrom) === undefined && found === null) {
      problems.push("an event needs `validFrom`, its date");
    }
    return problems;
  }

  /** The version a write over a found note names, or what is wrong with it. */
  #versionProblem(value: unknown): { version: string; problem: null } | { problem: string } {
    const version = given(value);
    if (typeof version !== "string" || version === "") {
      return {
        problem:
          "`version` is required with `path`: pass the version memory_read or memory_search showed for the note",
      };
    }
    if (!/^[0-9a-f]{12}$/.test(version)) {
      return {
        problem:
          "`version` must be the 12 letters and digits memory_read or memory_search showed, as shown",
      };
    }
    return { version, problem: null };
  }

  /**
   * A new note: where the title puts it, numbered when another note has the path. A note that
   * already says the same is `unchanged` only when the reader sees it: a note the reader can't see
   * is never revealed.
   */
  async #writeNew(
    client: Client,
    policy: ReaderPolicy,
    rule: WriteClaim,
    input: MemoryWriteInput,
    at: string,
  ): Promise<WriteNoteResult> {
    const decision = decideWrite(client, rule, null);
    if (!decision.ok) return { ok: false, reason: decision.reason };
    const memory = buildMemory(input, null, decision);
    if (!mayCreateIn(client.name, memory.scope)) return { ok: false, reason: "scope_not_allowed" };
    const text = (await writeMemory(memory, { at })).text;
    const twin = this.#sameNote(
      this.#memory
        .titled(memory.title, { scopes: [memory.scope], reader: policy, limit: 20 })
        .filter((hit) => hit.kind === memory.kind)
        .map((hit) => hit.path),
      memory,
      policy,
    );
    if (twin !== null) return { ok: true, action: "unchanged", ...twin };
    const date = memory.kind === "event" ? memory.validFrom?.slice(0, 10) : undefined;
    const own = memoryPath(memory.scope, memory.kind, memory.title, date);
    for (let n = 1; n <= MAX_PATH_NUMBER; n += 1) {
      const candidate = n === 1 ? own : own.replace(/\.md$/, `-${n}.md`);
      if (this.#visible(candidate) === null) {
        // The queue takes the path only if it is still free; if another write took it meanwhile,
        // the same candidate is looked at again.
        const queued = await this.#queueNote(
          client.name,
          candidate,
          text,
          "Write a note",
          new Map([[candidate, null]]),
        );
        if (queued.ok && queued.action === "written") {
          return this.#withSimilar(queued, memory, policy);
        }
        if (queued.ok || queued.reason !== "changed") return queued;
      }
      const same = this.#sameNote([candidate], memory, policy);
      if (same !== null) return { ok: true, action: "unchanged", ...same };
    }
    return {
      ok: false,
      reason: "invalid",
      problems: ["too many notes share this title; choose another"],
    };
  }

  /**
   * A new note's answer with the similar notes its writer sees (#114), when there are any. The note
   * is already accepted, so a failed lookup logs only the error's name and changes nothing.
   */
  #withSimilar(
    answer: Extract<WriteNoteResult, { action: "written" }>,
    memory: MemoryInput,
    policy: ReaderPolicy,
  ): WriteNoteResult {
    try {
      const hits = similarNotes(this.#memory, memory, {
        now: Date.now(),
        reader: policy,
        exclude: [answer.path],
        limit: SIMILAR_LIMIT,
      });
      const { text, notes } = this.#hitsOf(hits, policy);
      if (notes.length === 0) return answer;
      return { ...answer, similar: { text, paths: notes.map((note) => note.path) } };
    } catch (error) {
      console.error("Vault: similar notes failed", errorName(error));
      return answer;
    }
  }

  /**
   * The first of these notes that already says the memory and that the reader sees, queued or
   * committed, under its policy.
   */
  #sameNote(
    paths: readonly string[],
    memory: MemoryInput,
    policy: ReaderPolicy,
  ): { path: string; version: string } | null {
    for (const path of paths) {
      const text = this.#visible(path);
      const note = text === null ? null : parseNote(path, text);
      if (text === null || note === null || !saysTheSame(note, memory)) continue;
      const indexed = this.#memory.current(path, { reader: policy });
      if (indexed?.blobSha === gitBlobShaSync(text))
        return { path, version: noteVersionSync(text) };
    }
    return null;
  }

  /**
   * Queues a version over the text the operation read (`expected`); the commit summary never names
   * the note. Its version is fixed now, the same git gives it at the commit.
   */
  async #queueNote(
    client: string,
    path: string,
    content: string,
    summary: string,
    expected: ReadonlyMap<string, string | null>,
  ): Promise<WriteNoteResult> {
    const written = await this.#write(client, [{ path, content }], summary, expected);
    if (written.ok) return { ok: true, action: "written", path, version: noteVersionSync(content) };
    if (written.reason === "invalid_path") {
      return { ok: false, reason: "invalid", problems: ["the note's path can't be written"] };
    }
    return { ok: false, reason: written.reason };
  }

  /**
   * "Forget" from a client (ADR-0001 §4): only a note it sees, written by it or waiting for the
   * "yes", outside the core and not counting as the owner's. Git keeps the previous version.
   */
  async forgetNote(name: string, path: string, context?: string): Promise<ForgetNoteResult> {
    const notFound: ForgetNoteResult = { ok: false, reason: "not_found" };
    const who = this.#who(name);
    if (who === null) return { ok: false, reason: "unauthorized" };
    // Forgetting is a commit: a scheduled routine doesn't write, not even to remove (Q3).
    if (context === "cron") return { ok: false, reason: "cron" };
    if (typeof path !== "string" || path.length > MAX_PATH_CHARS) return notFound;
    if (this.#backend() === null) return { ok: false, reason: "vault_off" };
    const { client, policy } = who;
    try {
      if (!(await this.#memoryReady())) return REBUILDING;
      const found = this.#memory.current(path, { reader: policy });
      const text = this.#visible(path);
      if (found === null || text === null) return notFound;
      if (!isWritable(client.name, path)) return { ok: false, reason: "scope_not_allowed" };
      const previous = this.#previous(found, client, policy);
      if (!mayForget(client, previous)) {
        const reason = previous.ownerGrade
          ? "owners_note"
          : previous.inCore
            ? "core_note"
            : "not_own";
        return { ok: false, reason };
      }
      const written = await this.#write(
        client.name,
        [{ path, content: null }],
        "Remove a note",
        new Map([[path, text]]),
      );
      if (written.ok) return { ok: true, path };
      // The path and the size were checked above: the note changed, or the index failed.
      return { ok: false, reason: written.reason === "changed" ? "changed" : "unavailable" };
    } catch (error) {
      console.error("Vault: forgetting a note failed", errorName(error));
      return { ok: false, reason: "unavailable" };
    }
  }

  /**
   * A client's signal on a note it sees (#112): helpful, stale or wrong, for the version it names
   * or, without one, the version the note has now. One per client, note and version: saying it
   * again replaces it. Kept outside the vault, it changes nothing by itself.
   */
  async noteFeedback(
    name: string,
    path: string,
    signal: string,
    version?: string | null,
    context?: string,
  ): Promise<FeedbackResult> {
    const notFound: FeedbackResult = { ok: false, reason: "not_found" };
    const who = this.#who(name);
    if (who === null) return { ok: false, reason: "unauthorized" };
    const { client, policy } = who;
    // A scheduled routine doesn't write, and a signal writes to the owner's report.
    if (context === "cron") return { ok: false, reason: "cron" };
    if (!(SIGNALS as readonly string[]).includes(signal)) {
      return {
        ok: false,
        reason: "invalid",
        problems: ["`signal` must be helpful, stale or wrong"],
      };
    }
    let expected: string | null = null;
    if (version !== undefined && version !== null && version !== "") {
      const checked = this.#versionProblem(version);
      if (checked.problem !== null) {
        return { ok: false, reason: "invalid", problems: [checked.problem] };
      }
      expected = checked.version;
    }
    if (typeof path !== "string" || path.length > MAX_PATH_CHARS) return notFound;
    if (this.#backend() === null) return { ok: false, reason: "vault_off" };
    try {
      if (!(await this.#memoryReady())) return REBUILDING;
      const found = this.#memory.current(path, { reader: policy });
      const text = this.#visible(path);
      if (found === null || text === null) return notFound;
      const shown = noteVersionSync(text);
      if (expected !== null && expected !== shown) return { ok: false, reason: "changed" };
      this.#exec(
        `INSERT INTO feedback (client, path, version, signal, at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (client, path, version) DO UPDATE SET signal = excluded.signal, at = excluded.at`,
        client.name,
        path,
        shown,
        signal,
        Date.now(),
      );
      return { ok: true, path, version: shown, signal: signal as Signal };
    } catch (error) {
      console.error("Vault: recording feedback failed", errorName(error));
      return { ok: false, reason: "unavailable" };
    }
  }

  /**
   * Edits one part of a note (#111): an append, a new section or a section replaced, from the
   * version the client read. The edited note goes through writeNote, as a full write. An edit in the
   * owner's word needs a note whose current version is already the owner's.
   */
  async editNote(
    name: string,
    claim: NoteClaim,
    path: string,
    version: string,
    edit: SectionEdit,
  ): Promise<WriteNoteResult> {
    const notFound: WriteNoteResult = { ok: false, reason: "not_found" };
    const who = this.#who(name);
    if (who === null) return { ok: false, reason: "unauthorized" };
    const { client, policy } = who;
    const claimed = claimProblems(claim);
    if (claimed.length > 0) return { ok: false, reason: "invalid", problems: claimed };
    const rule = writeClaim(claim, { pinned: false, aliases: false });
    const early = decideWrite(client, rule, null);
    if (!early.ok) return { ok: false, reason: early.reason };
    const problems = editProblems(edit);
    if (problems.length > 0) return { ok: false, reason: "invalid", problems };
    if (this.#backend() === null) return { ok: false, reason: "vault_off" };
    try {
      if (!(await this.#memoryReady())) return REBUILDING;
      if (typeof path !== "string" || path.length > MAX_PATH_CHARS) return notFound;
      const found = this.#memory.current(path, { reader: policy });
      const text = this.#visible(path);
      if (found === null || text === null) return notFound;
      if (!isWritable(client.name, path)) return { ok: false, reason: "scope_not_allowed" };
      const decision = decideWrite(client, rule, this.#previous(found, client, policy));
      if (!decision.ok) return { ok: false, reason: decision.reason };
      // A merged note can keep the server's lines: only the version's own origin counts here.
      if (decision.level === "explicit" && this.#memory.trust(path, policy)?.ownerGrade !== true) {
        return { ok: false, reason: "whole_note" };
      }
      const expected = this.#versionProblem(version);
      if (expected.problem !== null) {
        return { ok: false, reason: "invalid", problems: [expected.problem] };
      }
      if (expected.version !== noteVersionSync(text)) return { ok: false, reason: "changed" };
      const before = parseNote(path, text);
      const trimmed = before?.body.trim() ?? "";
      if (
        before === null ||
        before.body.length >= MAX_BODY_LENGTH ||
        (trimmed !== `# ${before.title}` && !trimmed.startsWith(`# ${before.title}\n`))
      ) {
        return { ok: false, reason: "invalid", problems: [WHOLE_NOTE_ONLY] };
      }
      const edited = editBody(bodyWithoutHeading(before.title, before.body), edit);
      if (!edited.ok) return { ok: false, reason: "invalid", problems: [edited.problem] };
      const read = outline(edited.body);
      const cleaned = outline(sanitizeSecrets(edited.body).text);
      if (
        cleaned.comment !== read.comment ||
        cleaned.open !== read.open ||
        cleaned.keys.join("\n") !== read.keys.join("\n")
      ) {
        return { ok: false, reason: "invalid", problems: [CLEANED_HEADINGS] };
      }
      return await this.writeNote(name, claim, {
        path,
        version,
        title: before.title,
        kind: before.kind,
        body: edited.body,
      });
    } catch (error) {
      console.error("Vault: editing a note failed", errorName(error));
      return { ok: false, reason: "unavailable" };
    }
  }

  /**
   * Archives a note (#6): a whole new version of it with `archived: true`, by the same write rule,
   * from the version the reader saw. It leaves the search, the recall and the core, and stays
   * readable by its path.
   */
  async archiveNote(
    name: string,
    claim: NoteClaim,
    path: string,
    version: string,
  ): Promise<WriteNoteResult> {
    const notFound: WriteNoteResult = { ok: false, reason: "not_found" };
    const who = this.#who(name);
    if (who === null) return { ok: false, reason: "unauthorized" };
    const claimed = claimProblems(claim);
    if (claimed.length > 0) return { ok: false, reason: "invalid", problems: claimed };
    const rule = writeClaim(claim, { pinned: false, aliases: false });
    const early = decideWrite(who.client, rule, null);
    if (!early.ok) return { ok: false, reason: early.reason };
    if (typeof path !== "string" || path.length > MAX_PATH_CHARS) return notFound;
    if (this.#backend() === null) return { ok: false, reason: "vault_off" };
    const { client, policy } = who;
    try {
      if (!(await this.#memoryReady())) return REBUILDING;
      const found = this.#memory.current(path, { reader: policy });
      const text = this.#visible(path);
      if (found === null || text === null) return notFound;
      if (!isWritable(client.name, path)) return { ok: false, reason: "scope_not_allowed" };
      const decision = decideWrite(client, rule, this.#previous(found, client, policy));
      if (!decision.ok) return { ok: false, reason: decision.reason };
      const expected = this.#versionProblem(version);
      if (expected.problem !== null) {
        return { ok: false, reason: "invalid", problems: [expected.problem] };
      }
      const before = parseNote(path, text);
      if (before === null || expected.version !== noteVersionSync(text)) {
        return { ok: false, reason: "changed" };
      }
      const memory = { ...buildMemory(archivedInput(before), before, decision), archived: true };
      const written = (await writeMemory(memory, { at: new Date().toISOString(), existing: text }))
        .text;
      return await this.#queueNote(
        client.name,
        path,
        written,
        "Archive a note",
        new Map([[path, text]]),
      );
    } catch (error) {
      if (error instanceof MemoryFormatError) {
        return { ok: false, reason: "invalid", problems: [...error.problems] };
      }
      console.error("Vault: archiving a note failed", errorName(error));
      return { ok: false, reason: "unavailable" };
    }
  }

  /**
   * What waits for the owner, and whether the memory works (#115), for the asking client: counts
   * and codes only. It never waits for the index or GitHub, and starts nothing: it reads, with no
   * step of the index in between, and gives no count from an index that isn't at the head.
   */
  async status(name: string): Promise<StatusResult> {
    const who = this.#who(name);
    if (who === null) return { ok: false, reason: "unauthorized" };
    if (this.#backend() === null) return { ok: false, reason: "vault_off" };
    try {
      const index = this.#indexState();
      const waiting = index === "ready" ? this.#waiting(who.policy) : null;
      return {
        ok: true,
        sync: this.#syncFacts(Date.now()),
        index,
        pending: waiting?.pending ?? null,
        held: waiting?.held ?? null,
        queued: waiting?.queued ?? null,
        lost: this.#lost(who.client),
      };
    } catch (error) {
      console.error("Vault: the status failed", errorName(error));
      return { ok: false, reason: "unavailable" };
    }
  }

  /** Where the index is, without moving it. */
  #indexState(): "ready" | "rebuilding" | "behind" {
    if (this.#memory.rebuilding()) return "rebuilding";
    const head = this.#get("head");
    // A first sync in steps runs (#173): one that hasn't started is `behind`.
    if (head === null && this.#get("first_sync_commit") !== null) return "rebuilding";
    return this.#indexedAt(head) ? "ready" : "behind";
  }

  /**
   * What waits, of what the client may see: the pending notes, and its own held files and queued
   * writes, each with its read policy inside the one query. A held path waits for the owner, so a
   * write over it counts in `held` only.
   */
  #waiting(policy: ReaderPolicy): { pending: number; held: number; queued: number } {
    const held = this.#exec<{ path: string }>(
      "SELECT h.path FROM held h JOIN files f ON f.path = h.path AND f.content = h.content",
    ).map((row) => row.path);
    const queued = this.#exec<{ path: string }>(
      `SELECT DISTINCT path FROM queue WHERE path NOT IN (${HELD})`,
    ).map((row) => row.path);
    return {
      pending: this.#memory.pendingCount({ reader: policy }),
      held: this.#memory.ownCount(held, { reader: policy }),
      queued: this.#memory.ownCount(queued, { reader: policy }),
    };
  }

  /**
   * Whether the sync stopped: two rounds in a row failed, or no good sync for 30 minutes. A vault
   * with no good sync recorded, such as one deployed before #115, doesn't count as stopped.
   */
  #stopped(now: number): boolean {
    const last = this.#get("synced_at");
    return (
      Number(this.#get("failures") ?? "0") >= 2 ||
      (last !== null && now - Number(last) > STALE_SYNC_MS)
    );
  }

  /** The sync's facts, the vault's for every client. */
  #syncFacts(now: number): VaultStatus["sync"] {
    const last = this.#get("synced_at");
    const error = this.#get("last_error");
    const parsed = error === null ? null : (JSON.parse(error) as { code: ErrorCode; at: number });
    return {
      stopped: this.#stopped(now),
      lastSyncAt: last === null ? null : new Date(Number(last)).toISOString(),
      failures: Number(this.#get("failures") ?? "0"),
      lastError:
        parsed === null ? null : { code: parsed.code, at: new Date(parsed.at).toISOString() },
    };
  }

  /**
   * The client's own lost writes, by reason. A `privileged` client counts only the rows whose text
   * wasn't tainted for it, so it learns nothing of a tainted note; the server's rows count for none.
   */
  #lost(client: Client): VaultStatus["lost"] {
    const row = this.#exec<{
      won: number;
      refused: number;
      recovery: number;
      last: number | null;
    }>(
      `SELECT count(CASE WHEN reason = 'owner_won' THEN 1 END) AS won,
              count(CASE WHEN reason = 'refused' THEN 1 END) AS refused,
              count(CASE WHEN reason = 'recovery' THEN 1 END) AS recovery, max(at) AS last
         FROM conflicts
        WHERE client = ? AND client != ?${client.privileged ? " AND untainted IS 1" : ""}`,
      client.name,
      SERVER_CLIENT,
    )[0];
    return {
      ownerWon: row?.won ?? 0,
      refused: row?.refused ?? 0,
      recovery: row?.recovery ?? 0,
      lastAt: row?.last == null ? null : new Date(row.last).toISOString(),
    };
  }

  /** The notes that wait for the owner's "yes" and that the client can see, most recent first. */
  async pending(name: string): Promise<PendingResult> {
    const who = this.#who(name);
    if (who === null) return { ok: false, reason: "unauthorized" };
    if (this.#backend() === null) return { ok: false, reason: "vault_off" };
    try {
      if (!(await this.#memoryReady())) return REBUILDING;
      const versions = this.#memory
        .pending({ reader: who.policy, limit: PENDING_LIMIT })
        .map((hit) => this.#memory.versionOf(hit.path, hit.commit))
        .filter((version): version is IndexedVersion => version !== null);
      return {
        ok: true,
        text: renderHits(
          versions.map((version) => ({
            path: version.path,
            title: version.title,
            abstract: version.abstract,
            start: bodyWithoutHeading(version.title, version.body).slice(0, 400),
            kind: version.kind,
            scope: version.scope,
            validFrom: version.validFrom,
            invalidAt: version.invalidAt,
            current: true,
            provenance: provenanceLine(this.#memory, version, who.policy),
            version: null,
          })),
        ),
        notes: versions.map((version) => ({
          path: version.path,
          title: version.title,
          client: version.origin?.client ?? null,
          source: version.origin?.source ?? null,
        })),
      };
    } catch (error) {
      console.error("Vault: listing pending notes failed", errorName(error));
      return { ok: false, reason: "unavailable" };
    }
  }

  // The daily routine (#17): once a day, after the GitHub work, it archives the ended tasks and
  // writes the memory report, without calling a model. It writes as the server itself (`zikaron`),
  // through the usual queue, and never deletes a note.

  /**
   * Every client's configuration, for the notes' trust as the index computes it (ADR-0001 §3), with
   * each one's name; null when it can't be read.
   */
  #configured(): { names: string[]; policy: ReaderPolicy } | null {
    let clients: Clients;
    try {
      clients = parseClients(this.env.ZIKARON_CLIENTS);
    } catch {
      return null;
    }
    const server: Client = {
      name: SERVER_CLIENT,
      exposed: true,
      privileged: false,
      ownerClaims: false,
    };
    return {
      names: [...clients.values()].map((client) => client.name),
      policy: readerPolicy(server, clients),
    };
  }

  /**
   * The configuration by which the report tells what counts as the owner's; without it, no
   * `ownerClaims`.
   */
  #ownerPolicy(): ReaderPolicy {
    return (
      this.#configured()?.policy ?? {
        client: SERVER_CLIENT,
        mode: "exposed",
        trusted: [],
        ownerClaims: [],
      }
    );
  }

  /** A path's file, who wrote its blob, and whether it keeps the owner's lines in a merge. */
  #fileOf(
    path: string,
  ): { content: string; blob_sha: string; authored: string | null; merged: number } | undefined {
    return this.#exec<{
      content: string;
      blob_sha: string;
      authored: string | null;
      merged: number;
    }>(
      `SELECT f.content AS content, f.blob_sha AS blob_sha, a.blob_sha AS authored,
              EXISTS (SELECT 1 FROM owner_merges m WHERE m.path = f.path AND m.content = f.content)
                AS merged
       FROM files f LEFT JOIN authored a ON a.path = f.path WHERE f.path = ?`,
      path,
    )[0];
  }

  /**
   * The version the vault has at a path counts as the owner's: by the index, with the clients'
   * configuration, or because it keeps the owner's lines in a merge (Kelpie's #160). A file outside
   * the index is the owner's when the server didn't write its blob, as in Kelpie. The report, which
   * is the server's, never counts.
   */
  #ownerVersion(path: string, policy: ReaderPolicy): boolean {
    if (path === LIFECYCLE_REPORT_PATH) return false;
    const file = this.#fileOf(path);
    if (file === undefined) return false;
    if (file.merged === 1) return true;
    // The committed version's trust, not the queued one's that the index shows: by its blob, a held
    // file's being the version from before its conflict.
    const held = this.#exec<{ previous: string | null }>(
      "SELECT previous FROM held WHERE path = ? AND content = ?",
      path,
      file.content,
    )[0];
    const blobSha =
      held === undefined
        ? file.blob_sha
        : held.previous === null
          ? ""
          : gitBlobShaSync(held.previous);
    const trust = blobSha === "" ? null : this.#memory.trust(path, policy, { blobSha });
    return trust === null ? file.authored !== file.blob_sha : trust.ownerGrade;
  }

  /**
   * Once a day, after GitHub's round, or alone while the retry waits (#109): the archive of
   * the ended tasks, the report, the drop of the versions replaced more than a week before (#106),
   * and the planner's statistics (#171). It reads the index at the head; if it can't bring the
   * index there, it tries again on the next alarm. Any other failure waits for the next day, and the
   * log says only the error's name.
   */
  async #lifecycle(): Promise<void> {
    // The routine reads and writes the working copy, which a first sync fills only at its end (#173).
    if (this.#gateClosed() || this.#get("head") === null) return;
    const now = Date.now();
    if (now < Number(this.#get("lifecycle_after") ?? "0")) return;
    try {
      await this.#catchUp();
    } catch (error) {
      this.#failed("routine");
      console.error("Vault: the daily routine waits for the index", errorName(error));
      return;
    }
    this.#set("lifecycle_after", `${now + LIFECYCLE_EVERY_MS}`);
    try {
      const configured = this.#configured();
      // Without the clients' configuration, owner-grade notes are unknown: nothing is archived.
      if (configured === null) {
        console.error("Vault: the daily routine can't read the clients; it archives nothing");
      }
      const tasks =
        configured === null
          ? { archived: 0, owners: [] }
          : await this.#archiveTasks(configured, now);
      this.#report(now, tasks.owners, tasks.archived > 0);
      const dropped = this.ctx.storage.transactionSync(() =>
        this.#memory.pruneReplaced(
          now - REPORT_WINDOW_MS,
          this.#exec<{ path: string }>("SELECT path FROM queue UNION SELECT path FROM held").map(
            (row) => row.path,
          ),
        ),
      );
      if (dropped > 0) {
        console.log("Vault: the daily routine dropped replaced versions", { versions: dropped });
      }
      // The planner's statistics (#171): SQLite analyzes each table never analyzed, or whose row count
      // changed tenfold since it was (https://sqlite.org/pragma.html#pragma_optimize).
      this.ctx.storage.sql.exec("PRAGMA optimize=0x10002");
    } catch (error) {
      // A recovery closed the gate: nothing failed, and the next run does the skipped work.
      if (error instanceof GateClosed) return;
      this.#failed("routine");
      console.error("Vault: the daily routine failed", errorName(error));
    }
  }

  /**
   * Archives each ended task and delegation (the owner's Q5): `status: done`, or with its date
   * (`valid_from`, else when it was written, like Kelpie's `writtenAt`) more than 90 days past.
   * - **Only a server version** that doesn't count as the owner's: the owner's, and the ones the
   *   owner edited, go back to the report unchanged.
   * - **Never one the core loads,** for any client.
   * - **The new version carries everything else,** like `archiveNote`, and the previous one's
   *   `origin` as it is: archiving neither washes the taint off nor adds it, and the trust computed
   *   on read doesn't change.
   * - A note with a queued write, which reads already show, or held, waits for the next day; one
   *   that can't be rewritten
   *   (an unreadable frontmatter) stays as it is.
   */
  async #archiveTasks(
    configured: { names: string[]; policy: ReaderPolicy },
    now: number,
  ): Promise<{ archived: number; owners: NoteRef[] }> {
    const owners: NoteRef[] = [];
    let archived = 0;
    let failed = 0;
    const at = new Date(now).toISOString();
    for (const note of this.#memory.lifecycleNotes()) {
      if (!TASK_KINDS.includes(note.kind)) continue;
      if (note.status !== "done" && now - (note.validFrom ?? writtenAt(note)) <= TASK_DAYS_MS) {
        continue;
      }
      if ([SERVER_CLIENT, ...configured.names].some((name) => coreCarries(note, name))) continue;
      const file = this.#fileOf(note.path);
      // The index shows what readers see, a queued write too: only the committed version is
      // archived, with no held conflict and no queued write.
      if (file?.blob_sha !== note.blobSha || this.#queuedWrite(note.path) !== undefined) continue;
      if (
        file.authored !== file.blob_sha ||
        file.merged === 1 ||
        this.#memory.trust(note.path, configured.policy)?.ownerGrade !== false
      ) {
        owners.push({ path: note.path, title: note.title });
        continue;
      }
      try {
        const before = parseNote(note.path, file.content);
        if (before === null) throw new MemoryFormatError(["the note can't be read"]);
        const decided = {
          level: before.level ?? "inferred",
          ...(before.origin === null ? {} : { origin: before.origin }),
        } as const;
        const memory = {
          ...buildMemory(archivedInput(before), before, decided),
          archived: true,
        };
        const text = (await writeMemory(memory, { at, existing: file.content })).text;
        const sha = await gitBlobSha(text);
        // Nothing changed while the new version was being written: neither the vault nor the queue.
        if (this.#visible(note.path) !== file.content) continue;
        this.ctx.storage.transactionSync(() => {
          this.#accept(SERVER_CLIENT, [{ path: note.path, content: text }], ARCHIVE_SUMMARY, now);
          this.#exec(
            "INSERT OR REPLACE INTO archived_tasks (path, blob_sha, at) VALUES (?, ?, ?)",
            note.path,
            sha,
            now,
          );
        });
        archived += 1;
      } catch (error) {
        // A recovery closed the gate: the run ends here (#98).
        if (error instanceof GateClosed) throw error;
        failed += 1;
      }
    }
    if (archived + owners.length + failed > 0) {
      console.log("Vault: the daily routine looked at the tasks", {
        archived,
        owners: owners.length,
        failed,
      });
    }
    return { archived, owners };
  }

  /** The title of the note at a path now, or null when there is none: never the file's name. */
  #titleAt(path: string): string | null {
    return this.#memory.current(path)?.title ?? null;
  }

  /**
   * The writes that did not reach the vault, every one (D1 of #115), but the report's own page: a
   * refused report would change the page every day. Their text is never read.
   */
  #lostFindings(): ReportFindings["lost"] {
    return this.#exec<{
      id: number;
      path: string;
      client: string;
      reason: ReportFindings["lost"][number]["reason"];
      at: number;
    }>(
      "SELECT id, path, client, reason, at FROM conflicts WHERE path != ?",
      LIFECYCLE_REPORT_PATH,
    ).map((row) => ({ ...row, title: this.#titleAt(row.path) }));
  }

  /** The files a push with conflict markers holds, as long as the file still has those markers. */
  #heldFindings(): ReportFindings["held"] {
    return this.#exec<{ path: string; at: number }>(
      "SELECT h.path AS path, h.at AS at FROM held h JOIN files f ON f.path = h.path AND f.content = h.content",
    ).map((row) => ({ ...row, title: this.#titleAt(row.path) }));
  }

  /**
   * The sync's stops that ended in the window: 2 rounds or more, or no good sync for 30 minutes,
   * which a single failed round followed by a lost alarm also is.
   */
  #episodeFindings(since: number): ReportFindings["episodes"] {
    return this.#exec<{ started_at: number; ended_at: number; rounds: number }>(
      `SELECT started_at, ended_at, rounds FROM sync_stops
        WHERE ended_at >= ? AND (rounds != 1 OR ended_at - started_at > ?)`,
      since,
      STALE_SYNC_MS,
    ).map((row) => ({ startedAt: row.started_at, endedAt: row.ended_at, rounds: row.rounds }));
  }

  /**
   * The memory report at `memory/_lint/report.md`, outside the index, through the queue, as the
   * server itself: only when it changes, and removed when there is nothing. Records older than the
   * window go first. A task the routine has just queued for archiving already counts as archived,
   * so tomorrow's report, with nothing new, is the same.
   */
  /**
   * The wrong and stale signals on each note's current version (#112). A row for an older version,
   * for a path with no note now, or saying helpful is left out.
   */
  #feedbackFindings(): ReportFindings["feedback"] {
    const found: ReportFindings["feedback"] = [];
    for (const row of this.#exec<{
      client: string;
      path: string;
      version: string;
      signal: "wrong" | "stale";
    }>(
      "SELECT client, path, version, signal FROM feedback WHERE signal IN ('wrong', 'stale') ORDER BY path, client",
    )) {
      const text = this.#visible(row.path);
      const current = this.#memory.current(row.path);
      if (text === null || current === null || noteVersionSync(text) !== row.version) continue;
      found.push({ path: row.path, title: current.title, client: row.client, signal: row.signal });
    }
    return found;
  }

  #report(now: number, ownersTasks: readonly NoteRef[], archivedToday: boolean): void {
    const since = now - REPORT_WINDOW_MS;
    this.#exec("DELETE FROM owner_changes WHERE at < ?", since);
    this.#exec("DELETE FROM archived_tasks WHERE at < ?", since);
    this.#exec("DELETE FROM sync_stops WHERE ended_at < ?", since);
    this.#exec("DELETE FROM feedback WHERE at < ?", since);
    this.#exec("DELETE FROM recalls WHERE last_at < ?", now - RECALL_KEEP_MS);
    // How many recalls packed each note, and when the last one did (#172): Kelpie's retention.
    const uses = new Map(
      this.#exec<{ path: string; count: number; last_at: number }>(
        "SELECT path, count, last_at FROM recalls",
      ).map((row) => [row.path, { count: row.count, lastAt: row.last_at }]),
    );
    const titled = (path: string) =>
      this.#memory.current(path)?.title ??
      path.slice(path.lastIndexOf("/") + 1).replace(/\.md$/, "");
    const changes = new Map<string, { at: number; removed: boolean; clients: Set<string> }>();
    for (const row of this.#exec<{ path: string; at: number; removed: number; client: string }>(
      "SELECT path, at, removed, client FROM owner_changes ORDER BY path, at, rowid",
    )) {
      const change = changes.get(row.path) ?? { at: 0, removed: false, clients: new Set() };
      change.at = row.at;
      change.removed = row.removed === 1;
      change.clients.add(row.client);
      changes.set(row.path, change);
    }
    // What the routine archived: still in the queue, or the version the vault keeps.
    const archived = this.#exec<{ path: string; at: number; queued: number }>(
      `SELECT t.path AS path, t.at AS at,
              EXISTS (SELECT 1 FROM queue q WHERE q.path = t.path AND q.client = ?) AS queued
       FROM archived_tasks t
       WHERE EXISTS (SELECT 1 FROM queue q WHERE q.path = t.path AND q.client = ?)
          OR EXISTS (SELECT 1 FROM files f WHERE f.path = t.path AND f.blob_sha = t.blob_sha)`,
      SERVER_CLIENT,
      SERVER_CLIENT,
    );
    const archiving = new Set(archived.filter((row) => row.queued === 1).map((row) => row.path));
    const live = (note: NoteRef) => !archiving.has(note.path);
    const { cold, duplicates } = lifecycleFindings(this.#memory, { now, uses });
    const { broken, ended, unlinked } = linkFindings(this.#memory, now);
    const page = memoryReport({
      feedback: this.#feedbackFindings(),
      episodes: this.#episodeFindings(since),
      lost: this.#lostFindings(),
      held: this.#heldFindings(),
      changed: [...changes].map(([path, change]) => ({
        path,
        title: titled(path),
        at: change.at,
        removed: change.removed,
        clients: [...change.clients],
      })),
      // The routine's archiving carries the `origin` forward: it isn't a new write by the client.
      ownerClaims: this.#memory.ownerClaimsSince(
        since,
        this.#exec<{ blob_sha: string }>("SELECT blob_sha FROM archived_tasks").map(
          (row) => row.blob_sha,
        ),
      ),
      pending: this.#memory
        .lifecycleNotes()
        .filter((note) => note.pending && live(note))
        .map((note) => ({
          path: note.path,
          title: note.title,
          client: note.originClient ?? "?",
          writtenAt: writtenAt(note),
          // What the note declares it rests on (#170), read only for the few that wait.
          sources: sourceCount(this.#memory.current(note.path)?.frontmatter.sources),
        })),
      archived: archived.map((row) => ({ path: row.path, title: titled(row.path), at: row.at })),
      ownersTasks: [...ownersTasks],
      cold: cold.filter(live),
      duplicates: duplicates
        .map((group) => ({ ...group, notes: group.notes.filter(live) }))
        .filter((group) => group.notes.length > 1),
      broken: broken.filter(live),
      ended: ended.filter(live),
      unlinked: { recent: unlinked.recent.filter(live), older: unlinked.older },
    });
    if (page === this.#visible(LIFECYCLE_REPORT_PATH)) return;
    // On an archive day, the report goes in the same commit, with the same summary.
    const summary = archivedToday ? ARCHIVE_SUMMARY : REPORT_SUMMARY;
    this.ctx.storage.transactionSync(() =>
      this.#accept(SERVER_CLIENT, [{ path: LIFECYCLE_REPORT_PATH, content: page }], summary, now),
    );
  }

  /** Sets the alarm to `at`, unless one is due sooner; never before a pending retry. */
  async #alarmBy(at: number): Promise<void> {
    const when = Math.max(at, Number(this.#get("retry_at") ?? "0"));
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current > when) await this.ctx.storage.setAlarm(when);
  }

  /**
   * When the alarm's local work, which calls GitHub nowhere, is next due (#109). Today it is only
   * the daily routine. Epic 4's background work adds its own due time here, and its step next to
   * the routine's on the local paths of `alarm()`.
   */
  #localDueAt(): number {
    return Number(this.#get("lifecycle_after") ?? "0");
  }

  /**
   * The alarm while the retry waits (#109): `retry_at`, or local work's due time when it comes
   * first. A due time already past means the local work couldn't run: it tries again a reconcile
   * later, never at once, so the alarm can't loop. It replaces any alarm set meanwhile, as GitHub's
   * retry alarm always did; `wake()` clears `retry_at`, so its alarm still comes at once.
   */
  async #alarmWhileRetrying(): Promise<void> {
    const now = Date.now();
    const retryAt = Number(this.#get("retry_at") ?? "0");
    const due = this.#localDueAt();
    await this.ctx.storage.setAlarm(Math.min(retryAt, due > now ? due : now + RECONCILE_MS));
  }

  async #branch(backend: VaultBackend): Promise<string> {
    const known = this.#get("branch");
    if (known !== null) return known;
    const branch = await backend.defaultBranch();
    this.#set("branch", branch);
    return branch;
  }

  /** The branch's head, read again on the default branch when it was renamed. */
  async #remoteHead(backend: VaultBackend): Promise<string> {
    let branch = await this.#branch(backend);
    let remote = await backend.branchHead(branch);
    if (remote === null) {
      // The default branch was renamed: read it again.
      branch = await backend.defaultBranch();
      this.#set("branch", branch);
      remote = await backend.branchHead(branch);
    }
    if (remote === null) throw new Error(`the vault has no branch ${branch}`);
    return remote;
  }

  /** The first sync of this code raises the floor: no recovery reaches a moment before it (#98). */
  #firstFloor(): void {
    if (this.#get("erased_at") === null && this.#get("erasing") === null) {
      this.#set("erasing", "first_sync");
    }
  }

  /**
   * Brings the working copy to the remote head. Runs inside `#serialize`. A vault never synced takes
   * one step of its first sync instead (#173). True once the working copy is at a head.
   */
  async #sync(): Promise<boolean> {
    const backend = this.#backend();
    if (backend === null) return true;
    const head = this.#get("head");
    if (head === null) return this.#firstSyncStep(backend);
    // A first sync's rows that a revert left behind (#173).
    if (this.#get("first_sync_commit") !== null) {
      this.ctx.storage.transactionSync(() => this.#dropFirstSync());
    }
    const remote = await this.#remoteHead(backend);
    this.#firstFloor();
    if (remote !== head) {
      const listed = await backend.diff(head, remote);
      // A rewritten history is synced from a snapshot, as a diff too large to list is.
      const diff = listed === "rewritten" ? null : listed;
      const snapshot = diff === null ? await this.#snapshot(backend, remote) : null;
      this.#land(remote, head, { diff, snapshot, rewritten: listed === "rewritten" });
    }
    await this.#recordFloor();
    this.#synced(Date.now());
    await this.#alarmBy(Date.now() + RECONCILE_MS);
    return true;
  }

  /**
   * A snapshot of `commit` that reads only the blobs the working copy lacks (#175), keyed by the blob
   * SHA, which names the text: a move reads nothing. Every writer of `files` stores a text with the
   * SHA of that text, or `''`, and runs in `#serialize`, as this does, so the reused text is what a
   * read would answer. The rest is `snapshot()`'s: the tree's order, its marker, and what a read
   * leaves out.
   */
  async #snapshot(backend: VaultBackend, commit: string): Promise<VaultSnapshot> {
    const tree = await backend.tree(commit);
    const held = new Set(
      this.#exec<{ blob_sha: string }>(
        "SELECT DISTINCT blob_sha FROM files WHERE blob_sha != ''",
      ).map((row) => row.blob_sha),
    );
    const lacking = tree.entries.filter((entry) => !held.has(entry.blobSha));
    const reused = [
      ...new Set(tree.entries.filter((entry) => held.has(entry.blobSha)).map((e) => e.blobSha)),
    ];
    const read = new Map<string, VaultFile>();
    for (let start = 0; start < lacking.length; start += READ_LIMIT) {
      for (const file of await backend.read(commit, lacking.slice(start, start + READ_LIMIT))) {
        read.set(file.path, file);
      }
    }
    // Only the texts the new tree lists: a blob it no longer lists stays in the database.
    const texts = new Map<string, string>();
    for (let start = 0; start < reused.length; start += REUSE_QUERY_SHAS) {
      const rows = this.#exec<{ blob_sha: string; content: string }>(
        `SELECT blob_sha, max(content) AS content FROM files
         WHERE blob_sha IN (SELECT value FROM json_each(?)) GROUP BY blob_sha`,
        JSON.stringify(reused.slice(start, start + REUSE_QUERY_SHAS)),
      );
      for (const row of rows) texts.set(row.blob_sha, row.content);
    }
    const files: VaultFile[] = [];
    for (const entry of tree.entries) {
      if (!held.has(entry.blobSha)) {
        const file = read.get(entry.path);
        if (file !== undefined) files.push(file);
        continue;
      }
      const content = texts.get(entry.blobSha);
      if (content === undefined) throw new Error("the working copy lost a reused blob's text");
      files.push({ path: entry.path, content, blobSha: entry.blobSha });
    }
    console.log("Vault: a snapshot read the blobs it lacked", {
      entries: tree.entries.length,
      read: lacking.length,
    });
    return { commit, files, ...(tree.marker === undefined ? {} : { marker: tree.marker }) };
  }

  /**
   * Moves the working copy from `previous` to `remote`, by a diff or a snapshot, with nothing
   * awaited: the files, the held ones, the queue, the marker and `head` in one transaction, the index
   * in its own right after, then the logs. The first sync's (`previous` null) also deletes its rows.
   */
  #land(
    remote: string,
    previous: string | null,
    incoming: { diff: VaultDiff | null; snapshot: VaultSnapshot | null; rewritten: boolean },
  ): void {
    const { diff, snapshot, rewritten } = incoming;
    // A marker the database doesn't know: it went back to an earlier moment (#98). A new database
    // only stores the one it meets.
    const marker = diff?.marker ?? snapshot?.marker;
    const behind = previous !== null && this.#unknownMarker(marker);
    const { changed, report } = this.ctx.storage.transactionSync(() => {
      const bases = this.#queuedBases();
      const incomingFiles: readonly { path: string; content: string | null }[] =
        snapshot?.files ?? diff?.changes ?? [];
      // What the vault had before a push that brings conflict markers, shown while they wait.
      const before = new Map(
        incomingFiles
          .filter((file) => file.content !== null && hasConflictMarkers(file.content))
          .map((file) => [file.path, this.#fileContent(file.path)] as const),
      );
      // Queued writes over an owner's version: if a commit of theirs landed with its answer lost,
      // the report records the change, read here, before the files change (#160).
      const policy = this.#ownerPolicy();
      const owners = new Set(
        this.#exec<{ path: string }>("SELECT DISTINCT path FROM queue")
          .map((row) => row.path)
          .filter((path) => this.#ownerVersion(path, policy)),
      );
      const changed = snapshot
        ? this.#replaceFiles(snapshot.files)
        : this.#apply(diff?.changes ?? []);
      for (const [path, content] of changed) {
        if (content !== null && hasConflictMarkers(content)) {
          // Held as pushed: queued writes would carry the markers, or overwrite the push.
          this.#hold(path, content, before.get(path) ?? null);
          continue;
        }
        // The owner pushed it without markers: the hold ends, and queued writes merge into it.
        this.#exec("DELETE FROM held WHERE path = ?", path);
        if (!behind) this.#settleQueued(path, content, bases.get(path) ?? null, owners.has(path));
      }
      const report = this.#meetMarker(changed, marker, {
        behind,
        first: previous === null,
        rewritten,
      });
      this.#set("head", remote);
      // The first sync's rows go with the transaction that fills the files (#173).
      if (previous === null) this.#dropFirstSync();
      // A merge's mark, and the note text it keeps, go with its version, unless it waits to
      // commit (Kelpie ran this in its daily lifecycle).
      this.#exec(
        `DELETE FROM owner_merges WHERE path NOT IN (SELECT path FROM queue) AND NOT EXISTS
           (SELECT 1 FROM files f WHERE f.path = owner_merges.path AND f.content = owner_merges.content)`,
      );
      return { changed, report };
    });
    // Its own transaction, right after, with nothing awaited between: an index that fails doesn't
    // undo the sync, and the next call catches up (#84).
    this.ctx.storage.transactionSync(() => this.#indexStep(previous, remote, [...changed.keys()]));
    if (rewritten) console.warn("Vault: the vault's history was rewritten");
    if (report !== null) {
      const { recovery: _recovery, ...counts } = report;
      console.warn("Vault: the database was behind the vault", counts);
    }
  }

  /**
   * The first sync's gate (#173): "open" once the working copy is at a head. Before, a call answers
   * at once while a first sync runs ("rebuilding") or while GitHub's retry waits ("unavailable").
   * Otherwise it takes one step in the queue, the alarm armed first to take the next steps over.
   */
  async #firstSyncGate(): Promise<FirstSyncGate> {
    if (this.#get("head") !== null) return "open";
    const waiting = await this.#firstSyncWaiting();
    if (waiting !== null) return waiting;
    return this.#serialize(async (): Promise<FirstSyncGate> => {
      if (this.#get("head") !== null) return "open";
      const again = await this.#firstSyncWaiting();
      if (again !== null) return again;
      await this.#alarmBy(Date.now() + RECONCILE_MS);
      let done: boolean;
      try {
        done = await this.#sync();
      } catch (error) {
        await this.#roundFailed(error);
        return "unavailable";
      }
      // The step's GitHub calls went through, as in the alarm's good round.
      this.#goodRound();
      if (done) return "open";
      await this.#alarmBy(Date.now());
      return "rebuilding";
    });
  }

  /** What a call answers without GitHub before the first sync completes, or null to take a step. */
  async #firstSyncWaiting(): Promise<"rebuilding" | "unavailable" | null> {
    if (this.#get("first_sync_commit") !== null) {
      await this.#alarmBy(Date.now());
      return "rebuilding";
    }
    return Date.now() < Number(this.#get("retry_at") ?? "0") ? "unavailable" : null;
  }

  /**
   * One step of the first sync (#173), inside `#serialize`. True once the working copy is at a
   * head. A step the isolate never finished, killed or replaced, leaves its mark: the next step
   * counts it as a failed round, so the backoff applies.
   */
  async #firstSyncStep(backend: VaultBackend): Promise<boolean> {
    if (this.#get("first_sync_step") !== null) {
      this.#exec("DELETE FROM state WHERE key = 'first_sync_step'");
      throw new FirstSyncStopped();
    }
    this.#set("first_sync_step", `${Date.now()}`);
    try {
      return await this.#firstSyncWork(backend);
    } finally {
      this.#exec("DELETE FROM state WHERE key = 'first_sync_step'");
    }
  }

  /**
   * What a step does (#173): it lists the vault once into `first_sync`, then reads the files not
   * read yet, a read of up to `READ_LIMIT` at a time, each saved as it arrives, while its budget
   * lasts. With every file read, it completes at the branch's head. A history rewritten meanwhile
   * starts it over from the new head, once per step.
   */
  async #firstSyncWork(backend: VaultBackend): Promise<boolean> {
    const size = Math.min(firstSyncForTesting?.readSize ?? READ_LIMIT, READ_LIMIT);
    let reads = firstSyncForTesting?.reads ?? FIRST_SYNC_STEP_READS;
    let restarted = false;
    let read = 0;
    const unread = () =>
      this.#exec<{ n: number }>("SELECT count(*) AS n FROM first_sync WHERE content IS NULL")[0]
        ?.n ?? 0;
    // The rows left fit when the reads left can read them all.
    const fits = () => unread() <= reads * size;
    const pause = () => {
      console.log("Vault: a step of the first sync", { read, left: unread() });
      return false;
    };
    const known = this.#get("first_sync_commit");
    let commit = known ?? (await this.#listFirstSync(backend));
    if (known === null && !fits()) return pause();
    for (;;) {
      while (reads > 0) {
        const rows = this.#exec<{ path: string; blob_sha: string }>(
          "SELECT path, blob_sha FROM first_sync WHERE content IS NULL ORDER BY path LIMIT ?",
          size,
        );
        if (rows.length === 0) break;
        reads -= 1;
        let files: VaultFile[];
        try {
          files = await backend.read(
            commit,
            rows.map(({ path, blob_sha }) => ({ path, blobSha: blob_sha })),
          );
        } catch (error) {
          // GitHub no longer has the commit when the history was rewritten: start over, once.
          const remote = restarted ? null : await this.#rewrittenTo(backend, commit);
          if (remote === null) throw error;
          await this.#startOver(backend, remote);
          commit = remote;
          restarted = true;
          if (!fits()) return pause();
          continue;
        }
        this.ctx.storage.transactionSync(() => {
          const kept = new Set(files.map((file) => file.path));
          for (const file of files) {
            this.#exec("UPDATE first_sync SET content = ? WHERE path = ?", file.content, file.path);
          }
          // Past the size the vault keeps, or not UTF-8: left out, as a snapshot leaves it out.
          for (const { path } of rows) {
            if (!kept.has(path)) this.#exec("DELETE FROM first_sync WHERE path = ?", path);
          }
        });
        read += files.length;
      }
      if (unread() > 0) return pause();
      const remote = await this.#remoteHead(backend);
      let diff: VaultDiff | null = null;
      if (remote !== commit) {
        const listed = await backend.diff(commit, remote);
        if (listed === "rewritten" || listed === null) {
          if (restarted) return pause();
          await this.#startOver(backend, remote);
          commit = remote;
          restarted = true;
          if (!fits()) return pause();
          continue;
        }
        diff = listed;
      }
      this.#completeFirstSync(commit, remote, diff);
      await this.#recordFloor();
      this.#synced(Date.now());
      await this.#alarmBy(Date.now() + RECONCILE_MS);
      console.log("Vault: the first sync completed", { read });
      return true;
    }
  }

  /** Lists the vault at the branch's head into `first_sync`, in one transaction (#173). */
  async #listFirstSync(backend: VaultBackend): Promise<string> {
    const commit = await this.#remoteHead(backend);
    const tree = await backend.tree(commit);
    this.ctx.storage.transactionSync(() => {
      for (const { path, blobSha } of tree.entries) {
        this.#exec("INSERT INTO first_sync (path, blob_sha) VALUES (?, ?)", path, blobSha);
      }
      this.#set("first_sync_commit", commit);
      if (tree.marker !== undefined) this.#set("first_sync_marker", tree.marker);
    });
    return commit;
  }

  /**
   * The branch's new head when the history was rewritten past `commit`, else null, also when a call
   * fails: the step then throws the read's own error (#173).
   */
  async #rewrittenTo(backend: VaultBackend, commit: string): Promise<string | null> {
    try {
      const remote = await this.#remoteHead(backend);
      if (remote === commit) return null;
      return (await backend.diff(commit, remote)) === "rewritten" ? remote : null;
    } catch {
      return null;
    }
  }

  /**
   * Starts the first sync over from a new head (#173). A row whose path the new tree lists with the
   * same blob SHA keeps its text, which that SHA names; another blob SHA or a new path waits to be
   * read, and a path the tree doesn't list goes.
   */
  async #startOver(backend: VaultBackend, remote: string): Promise<void> {
    const tree = await backend.tree(remote);
    const counts = this.ctx.storage.transactionSync(() => {
      const listed = new Map(tree.entries.map(({ path, blobSha }) => [path, blobSha]));
      let dropped = 0;
      for (const row of this.#exec<{ path: string; blob_sha: string }>(
        "SELECT path, blob_sha FROM first_sync",
      )) {
        const blobSha = listed.get(row.path);
        if (blobSha === undefined) {
          this.#exec("DELETE FROM first_sync WHERE path = ?", row.path);
          dropped += 1;
        } else if (blobSha !== row.blob_sha) {
          this.#exec(
            "UPDATE first_sync SET blob_sha = ?, content = NULL WHERE path = ?",
            blobSha,
            row.path,
          );
        }
      }
      for (const [path, blobSha] of listed) {
        this.#exec(
          "INSERT OR IGNORE INTO first_sync (path, blob_sha) VALUES (?, ?)",
          path,
          blobSha,
        );
      }
      this.#set("first_sync_commit", remote);
      if (tree.marker === undefined) {
        this.#exec("DELETE FROM state WHERE key = 'first_sync_marker'");
      } else this.#set("first_sync_marker", tree.marker);
      const row = this.#exec<{ kept: number; left: number }>(
        "SELECT count(content) AS kept, count(*) - count(content) AS left FROM first_sync",
      )[0];
      return { kept: row?.kept ?? 0, dropped, left: row?.left ?? 0 };
    });
    console.warn("Vault: the first sync started over", counts);
  }

  /**
   * Completes the first sync (#173), with nothing awaited: the floor's cause, the working copy at
   * the listed commit as one snapshot, then the push the branch brought since, from its diff.
   */
  #completeFirstSync(commit: string, remote: string, diff: VaultDiff | null): void {
    const files = this.#exec<{ path: string; content: string; blob_sha: string }>(
      "SELECT path, content, blob_sha FROM first_sync ORDER BY path",
    ).map(({ path, content, blob_sha }) => ({ path, content, blobSha: blob_sha }));
    const marker = this.#get("first_sync_marker");
    this.#firstFloor();
    this.#land(commit, null, {
      diff: null,
      snapshot: { commit, files, ...(marker === null ? {} : { marker }) },
      rewritten: false,
    });
    if (diff !== null) this.#land(remote, commit, { diff, snapshot: null, rewritten: false });
  }

  /** A first sync's rows and keys go, inside the caller's transaction (#173). */
  #dropFirstSync(): void {
    this.#exec("DELETE FROM first_sync");
    this.#exec(
      "DELETE FROM state WHERE key IN ('first_sync_commit', 'first_sync_marker', 'first_sync_step')",
    );
  }

  /**
   * GitHub's round failed, in the alarm or in a call's first sync step: one failure more, the retry
   * with its backoff, the stop's record and the log. The retry replaces any sooner alarm: while
   * GitHub fails, writes and pushes wait for it.
   */
  async #roundFailed(error: unknown): Promise<void> {
    const failures = Number(this.#get("failures") ?? "0") + 1;
    const retryAt = Date.now() + Math.min(RETRY_MS * 2 ** (failures - 1), MAX_RETRY_MS);
    this.#set("failures", `${failures}`);
    this.#set("retry_at", `${retryAt}`);
    this.#failedRound(failures);
    // The writes that wait for GitHub, a held file's left out: how many, and the oldest's age.
    const waiting = this.#exec<{ n: number; oldest: number | null }>(
      `SELECT count(*) AS n, min(queued_at) AS oldest FROM queue WHERE path NOT IN (${HELD})`,
    )[0];
    const oldest = waiting?.oldest ?? null;
    console.error("Vault: a GitHub call failed; retrying", {
      failures,
      error: errorName(error),
      queued: waiting?.n ?? 0,
      oldestSeconds: oldest === null ? 0 : Math.floor((Date.now() - oldest) / 1000),
    });
    await this.ctx.storage.setAlarm(retryAt);
  }

  /** A marker this database neither wrote nor met: it went back to an earlier moment (#98). */
  #unknownMarker(marker: string | undefined): boolean {
    return (
      marker !== undefined &&
      marker !== this.#get("recovery_marker") &&
      marker !== this.#get("recovery_unsure")
    );
  }

  /**
   * What a sync's transaction does with the marker it met (#98): a new database stores it, and one
   * behind the vault is repaired. Rewriting the history is how the owner erases: the floor rises.
   */
  #meetMarker(
    changed: ReadonlyMap<string, string | null>,
    marker: string | undefined,
    met: { behind: boolean; first: boolean; rewritten: boolean },
  ): RecoveryReport | null {
    if (met.rewritten) this.#set("erasing", "erasure");
    if (marker === undefined) return null;
    // The marker of a commit whose answer was lost: it landed, and this database wrote it.
    if (met.first || marker === this.#get("recovery_unsure")) {
      this.#set("recovery_marker", marker);
      this.#exec("DELETE FROM state WHERE key = 'recovery_unsure'");
    }
    return met.behind ? this.#repair(changed, marker) : null;
  }

  /**
   * The sync that finds the database behind the vault (#98), in its transaction, in place of
   * `#settleQueued`: every file it changed counts as the server's, and each waiting write is done
   * when the vault has its text, dropped when it is the daily routine's, and otherwise set aside
   * with `recovery`, never sent. A held path's writes are set aside. Nothing goes into
   * `owner_changes`.
   */
  #repair(changed: ReadonlyMap<string, string | null>, marker: string): RecoveryReport {
    const blobs: string[] = [];
    for (const [path, content] of changed) {
      if (content === null) continue;
      this.#exec(
        "INSERT OR REPLACE INTO authored (path, blob_sha) SELECT path, blob_sha FROM files WHERE path = ?",
        path,
      );
      blobs.push(
        ...this.#exec<{ blob_sha: string }>("SELECT blob_sha FROM files WHERE path = ?", path).map(
          (row) => row.blob_sha,
        ),
      );
    }
    this.#memory.markAuthored(blobs);
    const report: RecoveryReport = {
      recovery: marker,
      files: changed.size,
      marked: blobs.length,
      queueDone: 0,
      queueSetAside: 0,
      queueDropped: 0,
    };
    const held = new Set(this.#exec<{ path: string }>("SELECT path FROM held").map((r) => r.path));
    const rows = this.#exec<{ id: number; client: string; path: string; content: string | null }>(
      "SELECT id, client, path, content FROM queue ORDER BY id",
    );
    for (const path of new Set(rows.map((row) => row.path))) {
      const queued = rows.filter((row) => row.path === path);
      const text = this.#fileContent(path);
      const landed = held.has(path) ? -1 : queued.findLastIndex((row) => row.content === text);
      report.queueDone += landed + 1;
      for (const row of queued.slice(landed + 1)) {
        if (row.client === SERVER_CLIENT) {
          // The daily routine writes it anew on its next run.
          this.#exec("DELETE FROM archived_tasks WHERE path = ?", path);
          report.queueDropped += 1;
          continue;
        }
        this.#exec(
          "INSERT INTO conflicts (client, path, content, reason, at, untainted) VALUES (?, ?, ?, 'recovery', ?, ?)",
          row.client,
          path,
          row.content,
          Date.now(),
          ownTextUntainted(row.client, path, row.content) ? 1 : 0,
        );
        report.queueSetAside += 1;
      }
      this.#exec("DELETE FROM queue WHERE path = ?", path);
    }
    this.#set("recovery_marker", marker);
    this.#exec("DELETE FROM state WHERE key = 'recovery_unsure'");
    this.#set("recovery_report", JSON.stringify(report));
    return report;
  }

  /**
   * Records the floor that a raised `erasing` asks for (#98): the database's bookmark now, read after
   * the index moved, so no recovery reaches a moment before an erasure or this code's first sync.
   * The floor only grows. If the bookmark can't be read, `erasing` stays for the next sync.
   */
  async #recordFloor(): Promise<void> {
    const cause = this.#get("erasing");
    if (cause === null) return;
    let bookmark: string;
    try {
      bookmark = await recoveryDoor(this.ctx).currentBookmark();
    } catch {
      console.error("Vault: the bookmark couldn't be read");
      return;
    }
    this.ctx.storage.transactionSync(() => {
      const floor = this.#get("erased_at");
      if (floor === null || bookmark > floor) {
        this.#set("erased_at", bookmark);
        this.#set("erased_time", `${Date.now()}`);
        this.#set("erased_cause", cause);
      }
      this.#exec("DELETE FROM state WHERE key = 'erasing'");
    });
  }

  /**
   * A sync returned (#115). A gap of more than 30 minutes since the last one, with no failed round
   * open, was a stop all the same, such as a lost alarm: it goes into the record with no round.
   */
  #synced(now: number): void {
    const last = this.#get("synced_at");
    if (last !== null && now - Number(last) > STALE_SYNC_MS && this.#openStop() === null) {
      this.#exec(
        "INSERT INTO sync_stops (started_at, ended_at, rounds) VALUES (?, ?, 0)",
        Number(last),
        now,
      );
    }
    this.#set("synced_at", `${now}`);
  }

  /** The stop still open: the failed rounds that no good one has followed yet. */
  #openStop(): number | null {
    return (
      this.#exec<{ id: number }>("SELECT id FROM sync_stops WHERE ended_at IS NULL")[0]?.id ?? null
    );
  }

  /** A round's GitHub work failed: the stop opens, or counts one more round. */
  #failedRound(failures: number): void {
    this.#failed("sync");
    const open = this.#openStop();
    if (open === null) {
      this.#exec(
        "INSERT INTO sync_stops (started_at, ended_at, rounds) VALUES (?, NULL, ?)",
        Date.now(),
        failures,
      );
    } else this.#exec("UPDATE sync_stops SET rounds = ? WHERE id = ?", failures, open);
  }

  /** A round's GitHub work went through: the retry clock and the open stop end. */
  #goodRound(): void {
    this.#set("failures", "0");
    this.#set("retry_at", "0");
    this.#exec("UPDATE sync_stops SET ended_at = ? WHERE ended_at IS NULL", Date.now());
  }

  /** The last error's code and time; it stays after the recovery. */
  #failed(code: ErrorCode): void {
    this.#set("last_error", JSON.stringify({ code, at: Date.now() }));
  }

  /** Applies a diff to the files; returns each changed path with its new content. */
  #apply(changes: readonly FileChange[]): Map<string, string | null> {
    for (const change of changes) {
      if (change.content === null) {
        this.#exec("DELETE FROM files WHERE path = ?", change.path);
        this.#exec("DELETE FROM authored WHERE path = ?", change.path);
      } else {
        this.#exec(
          "INSERT OR REPLACE INTO files (path, content, blob_sha) VALUES (?, ?, ?)",
          change.path,
          change.content,
          change.blobSha ?? "",
        );
      }
    }
    return new Map(changes.map((change) => [change.path, change.content]));
  }

  /** Replaces every file with a snapshot's; returns each changed path with its new content. */
  #replaceFiles(files: readonly VaultFile[]): Map<string, string | null> {
    const before = new Map(
      this.#exec<{ path: string; blob_sha: string }>("SELECT path, blob_sha FROM files").map(
        (row) => [row.path, row.blob_sha],
      ),
    );
    this.#exec("DELETE FROM files");
    const changed = new Map<string, string | null>([...before.keys()].map((path) => [path, null]));
    for (const file of files) {
      this.#exec(
        "INSERT INTO files (path, content, blob_sha) VALUES (?, ?, ?)",
        file.path,
        file.content,
        file.blobSha,
      );
      if (before.get(file.path) === file.blobSha) changed.delete(file.path);
      else changed.set(file.path, file.content);
    }
    // A file the vault no longer has leaves no provenance behind.
    this.#exec("DELETE FROM authored WHERE path NOT IN (SELECT path FROM files)");
    return changed;
  }

  /**
   * Holds a file pushed with conflict markers. A file pushed again still unresolved keeps the
   * version from before its first conflict, which is what reads show while it waits.
   */
  #hold(path: string, content: string, before: string | null): void {
    const earlier = this.#exec<{ previous: string | null }>(
      "SELECT previous FROM held WHERE path = ?",
      path,
    )[0];
    const previous =
      before !== null && hasConflictMarkers(before) ? (earlier?.previous ?? null) : before;
    this.#exec(
      "INSERT OR REPLACE INTO held (path, content, previous, at) VALUES (?, ?, ?, ?)",
      path,
      content,
      previous,
      Date.now(),
    );
  }

  /**
   * The working copy of every path with queued writes, read before a sync replaces it: what those
   * writes were built on, since a write is made on what a read shows, queued writes included.
   */
  #queuedBases(): Map<string, string | null> {
    return new Map(
      this.#exec<{ path: string; content: string | null }>(
        `SELECT files.path AS path,
                CASE WHEN held.path IS NULL THEN files.content ELSE held.previous END AS content
         FROM files LEFT JOIN held ON held.path = files.path AND held.content = files.content
         WHERE files.path IN (SELECT path FROM queue)`,
      ).map((row) => [row.path, row.content]),
    );
  }

  /**
   * Reconciles the writes queued for a path with the content a sync brought for it: the owner's
   * edit, merged with the server's latest write line by line from `base`, the owner's side winning
   * where they overlap. Without a common version, or when either side removed the file, the owner's
   * edit wins whole. So does the owner's "yes" to a version older than the queued one: it holds for
   * the body the owner read (ADR-0006). Writes that lost lines are set aside in `conflicts`.
   */
  #settleQueued(
    path: string,
    incoming: string | null,
    base: string | null,
    /** The version the sync replaced counted as the owner's. */
    overOwners: boolean,
  ): void {
    const queued = this.#exec<{
      id: number;
      client: string;
      content: string | null;
      summary: string;
      queued_at: number;
    }>(
      "SELECT id, client, content, summary, queued_at FROM queue WHERE path = ? ORDER BY id",
      path,
    );
    const last = queued.at(-1);
    if (last === undefined) return;
    const landed = queued.findLastIndex((row) => row.content === incoming);
    if (landed !== -1) {
      // The server's own commit, whose answer was lost: those writes are done, later ones wait.
      this.#exec("DELETE FROM queue WHERE path = ? AND id <= ?", path, queued[landed]?.id ?? 0);
      // It replaced the owner's version: the report lists it, as the flush would. An owner's edit
      // equal to the queued one also counts: rare, and the report errs on the side of listing.
      if (overOwners) {
        this.#exec(
          "INSERT INTO owner_changes (path, at, removed, client) VALUES (?, ?, ?, ?)",
          path,
          Date.now(),
          incoming === null ? 1 : 0,
          queued[landed]?.client ?? SERVER_CLIENT,
        );
      }
      // And the version is the server's.
      if (incoming !== null) {
        this.#exec(
          "INSERT OR REPLACE INTO authored (path, blob_sha) SELECT path, blob_sha FROM files WHERE path = ?",
          path,
        );
        // The index must know too, so it doesn't take the version for the owner's (ADR-0001 §2).
        this.#memory.markAuthored(
          this.#exec<{ blob_sha: string }>("SELECT blob_sha FROM files WHERE path = ?", path).map(
            (row) => row.blob_sha,
          ),
        );
      }
      return;
    }
    // The daily routine's write is for the version it read: a later edit by the owner wins whole,
    // with no merge and no conflict. The task stays as the owner left it, and the next report is
    // written anew.
    // Its `archived_tasks` row stays, so the report doesn't take the archive, which readers saw,
    // for a new owner's word; the report deletes it by age.
    if (last.client === SERVER_CLIENT) {
      this.#exec("DELETE FROM queue WHERE path = ?", path);
      return;
    }
    const pending = (text: string) => parseNote(path, text)?.origin?.review === "pending";
    const result =
      incoming !== null &&
      base !== null &&
      last.content !== null &&
      !(pending(base) && !pending(incoming) && pending(last.content))
        ? mergeOwnerWins(base, incoming, last.content)
        : null;
    // A merge that still holds conflict markers is never committed: the owner's edit wins whole.
    const merged = result !== null && !hasConflictMarkers(result.content) ? result : null;
    this.#exec("DELETE FROM queue WHERE path = ?", path);
    this.#exec("DELETE FROM owner_merges WHERE path = ?", path);
    if (merged !== null && merged.content !== incoming) {
      // One write, on top of the owner's edit.
      this.#exec(
        "INSERT INTO queue (client, path, content, summary, queued_at) VALUES (?, ?, ?, ?, ?)",
        last.client,
        path,
        merged.content,
        last.summary,
        last.queued_at,
      );
      // Once committed it is the server's version, but it holds the owner's lines.
      this.#exec("INSERT INTO owner_merges (path, content) VALUES (?, ?)", path, merged.content);
    }
    if (merged !== null && !merged.overlapped) return;
    for (const { client, content } of queued) {
      this.#exec(
        "INSERT INTO conflicts (client, path, content, reason, at, untainted) VALUES (?, ?, ?, 'owner_won', ?, ?)",
        client,
        path,
        content,
        Date.now(),
        ownTextUntainted(client, path, content) ? 1 : 0,
      );
    }
    // The path may name a person, so the log holds only how many writes yielded.
    console.warn("Vault: the owner's edit won over queued writes", { writes: queued.length });
  }

  /** The oldest queued writes that fit in one commit, at most `limit`, without `skip`. */
  #nextBatch(limit: number, skip: number | null): QueuedRow[] {
    const rows = this.#exec<QueuedRow>(
      `SELECT id, client, path, content, summary FROM queue
       WHERE id != ? AND path NOT IN (${HELD}) ORDER BY id LIMIT ?`,
      skip ?? -1,
      limit,
    );
    const batch: QueuedRow[] = [];
    let total = 0;
    for (const row of rows) {
      total += bytes(row.content);
      if (batch.length > 0 && total > MAX_BATCH_BYTES) break;
      batch.push(row);
    }
    return batch;
  }

  /**
   * Commits the queued writes, a batch per commit. Runs inside `#serialize`.
   * - A batch GitHub refuses is split in half until one write is refused alone. That write is set
   *   aside in `conflicts` only once the next write, also alone, goes through: then the refusal was
   *   its own. If that one is refused too, GitHub is refusing everything, and nothing is set aside.
   * - A batch whose commit fails is retried at half its size next time, in case it was too large;
   *   the size grows back after a flush that commits everything.
   * - A failed call throws, and the alarm retries later. Writes wait, and stay readable.
   */
  async #flush(): Promise<void> {
    const backend = this.#backend();
    // Before the first sync completes nothing is queued, and its sync would take a second step (#173).
    if (backend === null || this.#gateClosed() || this.#get("head") === null) return;
    const base = Number(this.#get("batch_rows") ?? `${MAX_BATCH_ROWS}`);
    let limit = base;
    let stale = 0;
    let needsSync = true;
    /** A write refused alone, waiting for proof that the refusal was its own. */
    let suspect: QueuedRow | null = null;
    for (;;) {
      if (needsSync) await this.#sync();
      needsSync = false;
      // A sync may have settled the suspect: an owner's edit, or the server's own lost commit.
      if (suspect && !this.#queued(suspect.id)) suspect = null;
      const rows = this.#nextBatch(suspect ? 1 : limit, suspect?.id ?? null);
      const last = rows.at(-1);
      if (last === undefined) {
        if (suspect) throw new Error("GitHub refused a write, and no other write can show why");
        this.#set("batch_rows", `${Math.min(base * 2, MAX_BATCH_ROWS)}`);
        return;
      }
      const latest = new Map(rows.map((row) => [row.path, row.content]));
      // A write equal to the vault's file, or the removal of a file it doesn't have, is nothing to
      // commit; GitHub would refuse such a removal.
      const writes = [...latest]
        .filter((entry): entry is [string, string] => entry[1] !== null)
        .filter(([path, content]) => this.#fileContent(path) !== content)
        .map(([path, content]) => ({ path, content }));
      const deletions = [...latest]
        .filter(([path, content]) => content === null && this.#fileContent(path) !== null)
        .map(([path]) => path);
      // Writes to a held file were left out of the batch, and stay.
      const done = () =>
        this.#exec(
          `DELETE FROM queue WHERE id <= ? AND id != ? AND path NOT IN (${HELD})`,
          last.id,
          suspect?.id ?? -1,
        );
      if (writes.length === 0 && deletions.length === 0) {
        done();
        continue;
      }
      const clients = [...new Set(rows.map((row) => row.client))].sort();
      const summaries = [...new Set(rows.map((row) => row.summary))];
      const headline =
        summaries.length === 1
          ? (summaries[0] ?? "")
          : `Update ${latest.size} files from ${clients.join(", ")}`;
      const shas = await Promise.all(writes.map(({ content }) => gitBlobSha(content)));
      const previousHead = this.#get("head");
      let outcome: Awaited<ReturnType<VaultBackend["commit"]>>;
      // Always on the synced head: if it moved, GitHub answers `stale` and the batch is redone
      // after a sync. The server never force-pushes.
      try {
        outcome = await backend.commit({
          branch: await this.#branch(backend),
          expectedHead: this.#get("head") ?? "",
          headline,
          body: clients.map((client) => `Zikaron-Client: ${client}`).join("\n"),
          writes,
          deletions,
        });
      } catch (error) {
        if (rows.length > 1) this.#set("batch_rows", `${Math.floor(rows.length / 2)}`);
        throw error;
      }
      if (outcome.kind === "stale") {
        stale += 1;
        if (stale >= MAX_COMMIT_ATTEMPTS) throw new Error("the vault kept moving while committing");
        needsSync = true;
        continue;
      }
      stale = 0;
      if (outcome.kind === "refused") {
        if (rows.length > 1) {
          limit = Math.max(1, Math.floor(rows.length / 2));
        } else if (suspect === null) {
          suspect = last;
        } else {
          throw new Error(`GitHub refuses every commit (${outcome.reason})`);
        }
        continue;
      }
      const commit = outcome.commit;
      this.ctx.storage.transactionSync(() => {
        // An owner's version that a client's write replaced or removed: the report lists it
        // (Kelpie's #160, ADR-0003). Read before the files and the index change.
        const policy = this.#ownerPolicy();
        const by = new Map(rows.map((row) => [row.path, row.client]));
        const now = Date.now();
        for (const path of [...writes.map((write) => write.path), ...deletions]) {
          if (!this.#ownerVersion(path, policy)) continue;
          this.#exec(
            "INSERT INTO owner_changes (path, at, removed, client) VALUES (?, ?, ?, ?)",
            path,
            now,
            latest.get(path) === null ? 1 : 0,
            by.get(path) ?? SERVER_CLIENT,
          );
        }
        writes.forEach(({ path, content }, i) => {
          this.#exec(
            "INSERT OR REPLACE INTO files (path, content, blob_sha) VALUES (?, ?, ?)",
            path,
            content,
            shas[i] ?? "",
          );
          // Provenance: this version is the server's.
          this.#exec(
            "INSERT OR REPLACE INTO authored (path, blob_sha) VALUES (?, ?)",
            path,
            shas[i] ?? "",
          );
        });
        // And the index records it, so it doesn't take the version for the owner's (ADR-0001 §2).
        this.#memory.markAuthored(
          shas.filter((sha): sha is string => sha !== undefined && sha !== ""),
        );
        for (const path of deletions) {
          this.#exec("DELETE FROM files WHERE path = ?", path);
          this.#exec("DELETE FROM authored WHERE path = ?", path);
          this.#exec("DELETE FROM owner_merges WHERE path = ?", path);
        }
        // A merge's mark lasts while its version does.
        for (const { path, content } of writes) {
          this.#exec("DELETE FROM owner_merges WHERE path = ? AND content != ?", path, content);
        }
        // Writes queued while the commit was in flight have larger ids, and stay.
        done();
        this.#set("head", commit);
        // The commit changes nothing the clients see: the index already shows these versions.
        if (this.#indexedAt(previousHead)) this.#set("index_head", commit);
      });
      if (suspect) {
        this.#setAside(suspect);
        suspect = null;
      }
      limit = base;
    }
  }

  #queued(id: number): boolean {
    return this.#exec("SELECT 1 AS one FROM queue WHERE id = ?", id).length > 0;
  }

  #fileContent(path: string): string | null {
    return (
      this.#exec<{ content: string }>("SELECT content FROM files WHERE path = ?", path)[0]
        ?.content ?? null
    );
  }

  /** Sets aside one write GitHub refused on its own, so the writes after it go through. */
  #setAside(row: QueuedRow): void {
    this.ctx.storage.transactionSync(() => {
      this.#exec(
        "INSERT INTO conflicts (client, path, content, reason, at, untainted) VALUES (?, ?, ?, 'refused', ?, ?)",
        row.client,
        row.path,
        row.content,
        Date.now(),
        ownTextUntainted(row.client, row.path, row.content) ? 1 : 0,
      );
      this.#exec("DELETE FROM queue WHERE id = ?", row.id);
      // Readers see the version from before the write, from now on.
      const head = this.#get("head") ?? "";
      this.#indexStep(head, head, [row.path]);
    });
    console.error("Vault: GitHub refused a write; it was set aside");
  }
}

/** One line of at most 200 characters, for a commit headline. */
function oneLine(text: unknown, fallback: string): string {
  const line = typeof text === "string" ? text.replace(/\s+/g, " ").trim().slice(0, 200) : "";
  return line === "" ? fallback : line;
}
