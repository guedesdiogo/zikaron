// The daily memory report (#17), at `memory/_lint/report.md`, outside the index: what the vault's
// routine finds, written as links to the notes. It follows the rules of Kelpie's report
// (docs/memory-format.md, "The daily report"): only links and a closed vocabulary, titles and paths
// that stay inside the link, the same page for the same findings, and no page without findings.
import { type LinkFindings, type NoteRef, noteLink, pathCode } from "@zikaron/memory";

/** Each list shows up to this, and each duplicates line up to that many notes, as in Kelpie. */
const REPORT_ENTRIES = 200;
const GROUP_NOTES = 10;
/** The most notes of one client the feedback section lists (#112). */
const FEEDBACK_PER_CLIENT = 20;

/** How the report says why a write did not reach the vault. */
const LOST_REASONS = {
  owner_won: "the owner's edit won",
  refused: "GitHub refused it",
  recovery: "a recovery of the database set it aside",
} as const;

/** What the daily routine finds. The clients follow the client name pattern. */
export interface ReportFindings {
  /** The sync's stops that ended in the last week: 2 rounds or more, or no good sync for 30 minutes. */
  episodes: { startedAt: number; endedAt: number; rounds: number }[];
  /** The writes that did not reach the vault. `title` is null when no note is at the path now. */
  lost: {
    id: number;
    path: string;
    title: string | null;
    client: string;
    reason: "owner_won" | "refused" | "recovery";
    at: number;
  }[];
  /** The files held by a conflict. `title` is null when no note is at the path now. */
  held: { path: string; title: string | null; at: number }[];
  /** The owner's notes that a client's write replaced or removed in the last week. */
  changed: (NoteRef & { at: number; removed: boolean; clients: readonly string[] })[];
  /** What a client wrote in the last week as said by the owner, through the provider. */
  ownerClaims: (NoteRef & { client: string; at: number })[];
  /**
   * The notes that wait for the owner's "yes", with the origin's client, when it was written, and how
   * many sources it declares (#170).
   */
  pending: (NoteRef & { client: string; writtenAt: number; sources: number })[];
  /** The tasks and delegations the routine archived in the last week. */
  archived: (NoteRef & { at: number })[];
  /** The owner's tasks and delegations that the routine would archive, and doesn't change. */
  ownersTasks: NoteRef[];
  /** Kelpie's cold notes and duplicates (`lifecycleFindings`), already in order. */
  cold: (NoteRef & { writtenAt: number })[];
  duplicates: { kind: "content" | "title"; notes: NoteRef[] }[];
  /** The wrong and stale signals on each note's current version, one per client (#112). */
  feedback: (NoteRef & { client: string; signal: "wrong" | "stale" })[];
  /** What the routine finds about links (`linkFindings`, #170), already in order. */
  broken: LinkFindings["broken"];
  ended: LinkFindings["ended"];
  unlinked: LinkFindings["unlinked"];
}

const day = (at: number) => new Date(at).toISOString().slice(0, 10);
const byPath = (a: { path: string }, b: { path: string }) =>
  a.path < b.path ? -1 : a.path > b.path ? 1 : 0;

function capped(lines: string[]): string[] {
  return lines.length <= REPORT_ENTRIES
    ? lines
    : [...lines.slice(0, REPORT_ENTRIES), `- …and ${lines.length - REPORT_ENTRIES} more.`];
}

/** A group's notes as links, the first GROUP_NOTES of them. */
function links(notes: readonly NoteRef[]): string {
  const shown = notes.slice(0, GROUP_NOTES).map(noteLink).join(", ");
  return notes.length > GROUP_NOTES ? `${shown} and ${notes.length - GROUP_NOTES} more` : shown;
}

/** A link to the note at the path now, or the path as code when no note is there. */
const linked = (entry: { path: string; title: string | null }) =>
  entry.title === null ? pathCode(entry.path) : noteLink({ path: entry.path, title: entry.title });

/** One list per client, each with its own subheading, the clients and the notes in order. */
function byClient<T extends NoteRef & { client: string }>(
  notes: readonly T[],
  line: (note: T) => string,
  order: (a: T, b: T) => number = byPath,
): string[] {
  return [...new Set(notes.map((note) => note.client))].sort().flatMap((client) => [
    "",
    `### ${client}`,
    "",
    ...capped(
      notes
        .filter((note) => note.client === client)
        .sort(order)
        .map(line),
    ),
  ]);
}

/**
 * A section: its heading, its intro, its lines and a footer the cap never takes, or nothing when the
 * list is empty, whatever the footer.
 */
function section(heading: string, intro: string, lines: string[], footer?: string): string | null {
  if (lines.length === 0) return null;
  return [
    `## ${heading}`,
    "",
    intro,
    "",
    ...capped(lines),
    ...(footer === undefined ? [] : [footer]),
  ].join("\n");
}

function episodesSection(episodes: ReportFindings["episodes"]): string | null {
  return section(
    "The sync stopped",
    "Times the sync with GitHub stopped and came back in the last week: two or more rounds in a row failed, or no good sync for more than 30 minutes. The status shows a stop while it lasts.",
    [...episodes]
      .sort((a, b) => a.startedAt - b.startedAt || a.endedAt - b.endedAt)
      .map(
        (stop) =>
          `- from ${day(stop.startedAt)} to ${day(stop.endedAt)}: ${
            stop.rounds === 0
              ? "no good sync, with no failed round"
              : `${stop.rounds} failed round${stop.rounds === 1 ? "" : "s"}`
          }`,
      ),
  );
}

function lostSection(lost: ReportFindings["lost"]): string | null {
  return section(
    "Writes that did not reach the vault",
    "Writes a client made that never reached the vault: the owner's edit to the same note won, GitHub refused the write, or a recovery of the database set it aside. Their text stays in Zikaron; the link is the note at that path now.",
    [...lost]
      .sort((a, b) => b.at - a.at || byPath(a, b) || a.id - b.id)
      .map(
        (write) =>
          `- ${linked(write)}: ${write.client}, ${LOST_REASONS[write.reason]}, on ${day(write.at)}`,
      ),
  );
}

function heldSection(held: ReportFindings["held"]): string | null {
  return section(
    "Held by a conflict",
    "Files the owner pushed with conflict markers. The memory shows the version from before them, and writes to them wait, until the owner pushes the file without markers.",
    [...held]
      .sort((a, b) => a.at - b.at || byPath(a, b))
      .map((file) => `- ${linked(file)}: pushed with markers on ${day(file.at)}`),
  );
}

function changedSection(changed: ReportFindings["changed"]): string | null {
  return section(
    "The owner's notes a client changed",
    "Notes that counted as the owner's and that a client's write replaced or removed in the last week. Newest first, with the last day and who changed them. Git keeps every previous version.",
    [...changed]
      .sort((a, b) => b.at - a.at || byPath(a, b))
      .map((note) => {
        const who = [...note.clients].sort().join(", ");
        return note.removed
          ? `- ${pathCode(note.path)}: removed by ${who} on ${day(note.at)}`
          : `- ${noteLink(note)}: changed by ${who} on ${day(note.at)}`;
      }),
  );
}

function ownerClaimsSection(claims: ReportFindings["ownerClaims"]): string | null {
  if (claims.length === 0) return null;
  return [
    "## Said by the owner, through the provider",
    "",
    "What each client wrote in the last week as said by the owner, through the provider, with the day. The evidence stays in the note. Turning off a client's `ownerClaims` takes effect at once.",
    ...byClient(claims, (note) => `- ${noteLink(note)}: ${day(note.at)}`),
  ].join("\n");
}

/** What a pending note declares it rests on, when that is one source or none (#170). */
const sourceMark = (sources: number) =>
  sources === 0 ? ", with no source" : sources === 1 ? ", on one source" : "";

function pendingSection(pending: ReportFindings["pending"]): string | null {
  if (pending.length === 0) return null;
  return [
    '## Waiting for the "yes"',
    "",
    'Notes waiting for the owner\'s "yes", by the client that wrote them, oldest first. The "yes" is removing the `review: pending` from the note.',
    ...byClient(
      pending,
      (note) => `- ${noteLink(note)}: written on ${day(note.writtenAt)}${sourceMark(note.sources)}`,
      (a, b) => a.writtenAt - b.writtenAt || byPath(a, b),
    ),
  ].join("\n");
}

/**
 * The wrong and stale signals of the last 7 days (#112), at most FEEDBACK_PER_CLIENT notes per
 * client, so that one client can't push another's out of the list.
 */
function feedbackSection(feedback: ReportFindings["feedback"]): string | null {
  const kept: ReportFindings["feedback"] = [];
  const more = new Map<string, number>();
  for (const client of [...new Set(feedback.map((row) => row.client))].sort()) {
    const own = feedback
      .filter((row) => row.client === client)
      .sort((a, b) => (a.signal === b.signal ? byPath(a, b) : a.signal === "wrong" ? -1 : 1));
    kept.push(...own.slice(0, FEEDBACK_PER_CLIENT));
    if (own.length > FEEDBACK_PER_CLIENT) more.set(client, own.length - FEEDBACK_PER_CLIENT);
  }
  const notes = new Map<string, NoteRef & { wrong: string[]; stale: string[] }>();
  for (const row of kept) {
    const note = notes.get(row.path) ?? { path: row.path, title: row.title, wrong: [], stale: [] };
    note[row.signal].push(row.client);
    notes.set(row.path, note);
  }
  return section(
    "Feedback on notes",
    "The wrong and stale signals clients sent in the last 7 days on each note's current version, through memory_feedback, with the clients that sent them. Sorted by the number of wrong, then of stale, then by path. At most 20 notes per client. A signal changes nothing by itself: a note changes when the owner changes it.",
    [
      ...[...notes.values()]
        .sort(
          (a, b) =>
            b.wrong.length - a.wrong.length || b.stale.length - a.stale.length || byPath(a, b),
        )
        .map((note) => {
          const said = (["wrong", "stale"] as const)
            .filter((signal) => note[signal].length > 0)
            .map((signal) => `${signal} by ${[...note[signal]].sort().join(", ")}`);
          return `- ${noteLink(note)}: ${said.join("; ")}`;
        }),
      ...[...more].map(([client, count]) => `- and ${count} more from ${client}`),
    ],
  );
}

function archivedSection(archived: ReportFindings["archived"]): string | null {
  return section(
    "Archived tasks",
    "Tasks and delegations the routine archived in the last week: done, or with a date more than 90 days past. Nothing was deleted; to unarchive, remove the `archived`.",
    [...archived].sort(byPath).map((note) => `- ${noteLink(note)}: archived on ${day(note.at)}`),
  );
}

function ownersTasksSection(tasks: ReportFindings["ownersTasks"]): string | null {
  return section(
    "The owner's tasks to archive",
    "The owner's tasks and delegations that are done, or with a date more than 90 days past. The routine does not change an owner's note: archiving is setting `archived: true`.",
    [...tasks].sort(byPath).map((note) => `- ${noteLink(note)}`),
  );
}

function coldSection(cold: ReportFindings["cold"]): string | null {
  return section(
    "Cold notes",
    "Episodic notes, such as sessions, events and tasks, that time has cooled. They stay where they are.",
    cold.map((note) => `- ${noteLink(note)}: written on ${day(note.writtenAt)}`),
  );
}

function duplicatesSection(duplicates: ReportFindings["duplicates"]): string | null {
  if (duplicates.length === 0) return null;
  return [
    "## Duplicates",
    "",
    ...capped(
      duplicates.map(
        (group) =>
          `- ${group.kind === "content" ? "Same content" : "Same title"}: ${links(group.notes)}`,
      ),
    ),
  ].join("\n");
}

function brokenSection(broken: ReportFindings["broken"]): string | null {
  return section(
    "Links that lead nowhere",
    "Notes with links that match no note in the memory. A link by name waits until a note with that name appears, and a link by path until that note exists. A link to a file the memory leaves out, such as USER.md or a skill, never resolves. Check the link, or write the note.",
    broken.map(
      (note) =>
        `- ${noteLink(note)}: ${note.count === 1 ? "1 link leads" : `${note.count} links lead`} nowhere`,
    ),
  );
}

function endedSection(ended: ReportFindings["ended"]): string | null {
  return section(
    "Links to notes that ended",
    "Facts and procedures that link to a fact or procedure whose validity ended. What they say may rest on something that stopped being true.",
    ended.map((note) => `- ${noteLink(note)} links to ${links(note.targets)}`),
  );
}

/** The recent notes only, with a line counting the older ones: never that line alone (#170). */
function unlinkedSection({ recent, older }: ReportFindings["unlinked"]): string | null {
  return section(
    "Notes with no link",
    "Facts and procedures written in the last 30 days that link to no note, and that no note links to. A question, not an error: do they belong next to another note?",
    recent.map((note) => `- ${noteLink(note)}`),
    older === 0 ? undefined : older === 1 ? "- …and 1 older one." : `- …and ${older} older ones.`,
  );
}

/**
 * The findings as a Markdown page, or null when there are none. The same findings give the same
 * page, with no time of day, so a day with nothing new makes no commit.
 */
export function memoryReport(findings: ReportFindings): string | null {
  const sections = [
    episodesSection(findings.episodes),
    lostSection(findings.lost),
    heldSection(findings.held),
    changedSection(findings.changed),
    ownerClaimsSection(findings.ownerClaims),
    pendingSection(findings.pending),
    feedbackSection(findings.feedback),
    archivedSection(findings.archived),
    ownersTasksSection(findings.ownersTasks),
    coldSection(findings.cold),
    duplicatesSection(findings.duplicates),
    brokenSection(findings.broken),
    endedSection(findings.ended),
    unlinkedSection(findings.unlinked),
  ].filter((each): each is string => each !== null);
  if (sections.length === 0) return null;
  return `# Memory report\n\nZikaron writes this page every day from the memory index and the vault's records, with links only. Nothing listed was deleted, and the page goes away when every list is empty.\n\n${sections.join("\n\n")}\n`;
}
