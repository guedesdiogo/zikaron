import { type Fence, stepFence } from "./markdown.ts";

export const EDITS = ["append", "add_section", "replace_section"] as const;
export type EditKind = (typeof EDITS)[number];

/** One edit of a note's body, as a client sends it (#111). */
export interface SectionEdit {
  edit: string;
  /** The heading line of the section, as the note shows it: `## Hours`. */
  heading?: string | null | undefined;
  /** Markdown: the text to add, or the section's new text without its heading. */
  text: string;
}

/** What the scan reads in a body (#111): its headings' keys in order, a comment outside code, a fence left open. */
export interface Outline {
  keys: string[];
  comment: boolean;
  open: boolean;
}

interface Heading {
  level: number;
  /** The text, trimmed and without closing marks, as the note has it. */
  text: string;
  key: string;
}

interface Scan extends Outline {
  /** The heading lines: their index in the body's lines and what they read. */
  headings: (Heading & { line: number })[];
}

const MAX_HEADING_LINE = 1_000;
const MAX_HEADING_CHARS = 300;
const HEADING = /^ {0,3}(#{1,6})(?=[ \t\r]|$)(.*)$/s;

/** A `#` heading line as the scan reads it, or null. */
function heading(line: string): Heading | null {
  if (line.length > MAX_HEADING_LINE) return null;
  const match = HEADING.exec(line);
  if (match === null) return null;
  const level = (match[1] ?? "").length;
  const rest = (match[2] ?? "").replace(/\r$/, "").replace(/^[ \t]+|[ \t]+$/g, "");
  if (/^#*$/.test(rest)) return null;
  const text = rest.replace(/[ \t]+#+$/, "");
  const key = `${level} ${text.normalize("NFC").replace(/\s+/g, " ").toLowerCase()}`;
  return { level, text, key };
}

function scan(body: string): Scan {
  let fence: Fence | null = null;
  let comment = false;
  const headings: Scan["headings"] = [];
  body.split("\n").forEach((line, index) => {
    const [next, isCode] = stepFence(fence, line);
    fence = next;
    if (isCode) return;
    if (line.includes("<!--") || line.includes("%%")) comment = true;
    const found = heading(line);
    if (found !== null) headings.push({ ...found, line: index });
  });
  return { keys: headings.map((each) => each.key), comment, open: fence !== null, headings };
}

/** What the scan reads in a body: its headings' keys, a comment outside code, a fence left open. */
export function outline(body: string): Outline {
  const { keys, comment, open } = scan(body);
  return { keys, comment, open };
}

const absent = (value: unknown) => value === undefined || value === null || value === "";

/** What is wrong with an edit on its own, before the note is read: none when it is valid. */
export function editProblems(edit: SectionEdit): string[] {
  const problems: string[] = [];
  const kind = edit.edit as EditKind;
  if (!EDITS.includes(kind)) {
    problems.push("`edit` must be append, add_section or replace_section");
  }
  if (absent(edit.heading)) {
    if (kind === "add_section" || kind === "replace_section") {
      problems.push("`heading` is required with add_section and replace_section");
    }
  } else if (typeof edit.heading !== "string") {
    problems.push("`heading` must be a string");
  } else {
    const found =
      edit.heading.length > MAX_HEADING_CHARS || edit.heading.includes("\n")
        ? null
        : heading(edit.heading);
    if (found === null) {
      problems.push("`heading` must be one Markdown heading line, like `## Hours`");
    } else if (kind === "add_section" && found.level === 1) {
      problems.push("`heading` of a new section must have 2 to 6 `#`");
    }
  }
  if (typeof edit.text !== "string") problems.push("`text` must be a string");
  else if (edit.text.trim() === "") problems.push("`text` is empty");
  return problems;
}

type Section = Scan["headings"][number];
type Landing = { level: number; point: number; end: number } | { problem: string };

/** Where the text goes in the body's lines, and the level of the section it lands in. */
function landing(read: Scan, named: Heading | null, edit: SectionEdit, count: number): Landing {
  const matches = named === null ? [] : read.headings.filter((each) => each.key === named.key);
  if (edit.edit === "add_section") {
    if (matches.length > 0) return { problem: "`heading` is already a section of the note" };
    return { level: named?.level ?? 1, point: count, end: count };
  }
  if (named === null) return { level: 1, point: count, end: count };
  if (matches.length === 0) {
    return { problem: "`heading` names no section of the note: read it again" };
  }
  if (matches.length > 1) {
    return {
      problem: "`heading` names more than one section of the note: write the whole note instead",
    };
  }
  const section = matches[0] as Section;
  const end =
    read.headings.find((each) => each.line > section.line && each.level <= section.level)?.line ??
    count;
  const point = edit.edit === "replace_section" ? section.line + 1 : end;
  return { level: section.level, point, end };
}

function textProblem(text: string, level: number): string | null {
  const inserted = scan(text);
  if (inserted.comment || inserted.open) {
    return "`text` holds a comment or leaves a code block open";
  }
  if (inserted.headings.some((each) => each.level <= level)) {
    return "`text` may only hold headings deeper than the section it goes in";
  }
  return null;
}

/** The body with the edit applied, or the one problem that stops it. Call it only with no editProblems. */
export function editBody(
  body: string,
  edit: SectionEdit,
): { ok: true; body: string } | { ok: false; problem: string } {
  const read = scan(body);
  if (read.comment || read.open) {
    return {
      ok: false,
      problem: "the note has a comment, or ends inside a code block: write the whole note instead",
    };
  }
  const lines = body.split("\n");
  const named =
    typeof edit.heading === "string" && edit.heading !== "" ? heading(edit.heading) : null;
  const place = landing(read, named, edit, lines.length);
  if ("problem" in place) return { ok: false, problem: place.problem };
  const text = edit.text.replace(/^(?:[ \t]*\r?\n)+/, "").trimEnd();
  const problem = textProblem(text, place.level);
  if (problem !== null) return { ok: false, problem };
  const block =
    edit.edit === "add_section" && named !== null
      ? `${"#".repeat(named.level)} ${named.text.replace(/\s+/g, " ")}\n\n${text}`
      : text;
  const head = lines.slice(0, place.point).join("\n").trimEnd();
  const tail = lines.slice(place.end).join("\n");
  const result = head === "" ? block : `${head}\n\n${block}`;
  return { ok: true, body: tail === "" ? result : `${result}\n\n${tail}` };
}
