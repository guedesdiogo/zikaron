// Editing one section of a note (#111): the scan of a body's headings and the three edits.
import { describe, expect, it } from "vitest";
import { editBody, editProblems, outline, type SectionEdit } from "../src/index.ts";

const EDIT = "`edit` must be append, add_section or replace_section";
const HEADING_REQUIRED = "`heading` is required with add_section and replace_section";
const HEADING_STRING = "`heading` must be a string";
const HEADING_LINE = "`heading` must be one Markdown heading line, like `## Hours`";
const NEW_LEVEL = "`heading` of a new section must have 2 to 6 `#`";
const TEXT_STRING = "`text` must be a string";
const TEXT_EMPTY = "`text` is empty";
const WHOLE = "the note has a comment, or ends inside a code block: write the whole note instead";
const NO_SECTION = "`heading` names no section of the note: read it again";
const TWO_SECTIONS =
  "`heading` names more than one section of the note: write the whole note instead";
const EXISTS = "`heading` is already a section of the note";
const TEXT_BLOCK = "`text` holds a comment or leaves a code block open";
const DEEPER = "`text` may only hold headings deeper than the section it goes in";

/** The edited body, failing the test when the edit is refused. */
function edited(body: string, edit: SectionEdit): string {
  expect(editProblems(edit)).toEqual([]);
  const result = editBody(body, edit);
  if (!result.ok) throw new Error(result.problem);
  return result.body;
}

/** The problem that refuses the edit. */
function refused(body: string, edit: SectionEdit): string {
  expect(editProblems(edit)).toEqual([]);
  const result = editBody(body, edit);
  return result.ok ? "accepted" : result.problem;
}

describe("editProblems (#111)", () => {
  it.each([
    [{ edit: "move", text: "a" }, [EDIT]],
    [{ edit: "add_section", text: "a" }, [HEADING_REQUIRED]],
    [{ edit: "add_section", heading: "", text: "a" }, [HEADING_REQUIRED]],
    [{ edit: "replace_section", heading: "Hours", text: "a" }, [HEADING_LINE]],
    [{ edit: "replace_section", heading: "## A\n## B", text: "a" }, [HEADING_LINE]],
    [{ edit: "replace_section", heading: "#semtítulo", text: "a" }, [HEADING_LINE]],
    [{ edit: "replace_section", heading: `## ${"a".repeat(298)}`, text: "a" }, [HEADING_LINE]],
    [{ edit: "add_section", heading: "# Novo", text: "a" }, [NEW_LEVEL]],
    [{ edit: "append", text: "  \n " }, [TEXT_EMPTY]],
    [{ edit: "move", heading: 2, text: 3 }, [EDIT, HEADING_STRING, TEXT_STRING]],
    [{ edit: "append", heading: "## A", text: "a" }, []],
    [{ edit: "append", heading: null, text: "a" }, []],
  ])("%j gives %j", (edit, problems) => {
    expect(editProblems(edit as unknown as SectionEdit)).toEqual(problems);
  });
});

describe("the scan: code, comments and a fence left open (#111)", () => {
  const BODY = [
    "Intro.",
    "",
    "## Horários",
    "Seg a sex.",
    "",
    "### Sábado",
    "Até 13h.",
    "",
    "    ## Indentado em quatro",
    "```md",
    "## Dentro do bloco",
    "```",
    "~~~",
    "## Dentro do til",
    "~~~",
    "## Preços ##",
    "Dez reais.",
    "",
    "#semtítulo",
    "##",
    "####### Sete",
    "##\tCom tab",
  ].join("\n");
  const from = (line: string) => BODY.slice(BODY.indexOf(line));

  it("reads only # headings outside code", () => {
    expect(outline(BODY)).toEqual({
      keys: ["2 horários", "3 sábado", "2 preços", "2 com tab"],
      comment: false,
      open: false,
    });
  });

  it("replaces a section up to the next heading of its level, code included", () => {
    expect(edited(BODY, { edit: "replace_section", heading: "## horários", text: "Novo." })).toBe(
      `Intro.\n\n## Horários\n\nNovo.\n\n${from("## Preços ##")}`,
    );
    expect(edited(BODY, { edit: "replace_section", heading: "## PREÇOS", text: "Outro." })).toBe(
      `${BODY.slice(0, BODY.indexOf("Dez reais."))}`.trimEnd() +
        `\n\nOutro.\n\n${from("##\tCom tab")}`,
    );
    expect(
      edited(BODY, { edit: "replace_section", heading: "## com tab", text: "Fim." }).endsWith(
        "##\tCom tab\n\nFim.",
      ),
    ).toBe(true);
  });

  it.each(["## Dentro do bloco", "## Dentro do til", "## Indentado em quatro"])(
    "%s names no section",
    (heading) => {
      expect(refused(BODY, { edit: "replace_section", heading, text: "Outro." })).toBe(NO_SECTION);
    },
  );

  const EDITS: SectionEdit[] = [
    { edit: "append", text: "Outro." },
    { edit: "append", heading: "## B", text: "Outro." },
    { edit: "add_section", heading: "## D", text: "Outro." },
    { edit: "replace_section", heading: "## A", text: "Outro." },
  ];
  it.each([
    ["a comment left open", "## A\nUm.\n\n## B <!-- aberto\nDois."],
    ["a closed comment", "## A\nUm.\n\n<!-- uma linha só -->\n## B\nDois."],
    ["a comment mark in inline code", "## A\nUm, com `<!--` em código.\n\n## B\nDois."],
    ["an Obsidian comment", "## A\nUm.\n\n%% nota %%\n## B\nDois."],
    ["a fence left open at the end", "## A\nUm.\n\n## B\n```\nDois."],
  ])("refuses every edit of a note with %s", (_name, body) => {
    for (const edit of EDITS) expect(refused(body, edit), edit.edit).toBe(WHOLE);
  });

  it("doesn't count a comment mark inside a fence", () => {
    const body = "## A\nUm.\n\n```html\n<!-- exemplo -->\n```\n\n## B\nDois.";
    expect(edited(body, { edit: "replace_section", heading: "## B", text: "Três." })).toBe(
      "## A\nUm.\n\n```html\n<!-- exemplo -->\n```\n\n## B\n\nTrês.",
    );
  });
});

describe("duplicates, levels and NFC (#111)", () => {
  const BODY = "## Notas\nA.\n\n### Notas\nB.\n\n## Notas\nC.";

  it("refuses a heading the note has twice, and tells the levels apart", () => {
    expect(refused(BODY, { edit: "replace_section", heading: "## Notas", text: "Novo." })).toBe(
      TWO_SECTIONS,
    );
    expect(edited(BODY, { edit: "replace_section", heading: "### Notas", text: "Novo." })).toBe(
      "## Notas\nA.\n\n### Notas\n\nNovo.\n\n## Notas\nC.",
    );
  });

  it("finds a heading written in another Unicode form", () => {
    expect(edited("## Café\nA.", { edit: "replace_section", heading: "## café", text: "B." })).toBe(
      "## Café\n\nB.",
    );
  });
});

describe("the edits (#111)", () => {
  it("appends at the end of the body, or of a section after its subsections", () => {
    expect(edited("Um.", { edit: "append", text: "\n\nDois.\n\n" })).toBe("Um.\n\nDois.");
    const body = "## A\nUm.\n\n### A1\nDois.\n\n## B\nTrês.";
    expect(edited(body, { edit: "append", heading: "## A", text: "Mais." })).toBe(
      "## A\nUm.\n\n### A1\nDois.\n\nMais.\n\n## B\nTrês.",
    );
    expect(edited(body, { edit: "append", heading: "## A", text: "### A2\nNovo." })).toBe(
      "## A\nUm.\n\n### A1\nDois.\n\n### A2\nNovo.\n\n## B\nTrês.",
    );
  });

  it("adds a section at the end, with its heading written plainly", () => {
    expect(edited("Um.", { edit: "add_section", heading: "## Novo", text: "Texto." })).toBe(
      "Um.\n\n## Novo\n\nTexto.",
    );
    expect(refused("## novo\nX.", { edit: "add_section", heading: "## Novo", text: "T." })).toBe(
      EXISTS,
    );
    expect(edited("Um.", { edit: "add_section", heading: "##   Novo   ##", text: "T." })).toBe(
      "Um.\n\n## Novo\n\nT.",
    );
  });
});

describe("the inserted text (#111)", () => {
  const BODY = "## A\nUm.\n\n## B\nDois.\n\n### Sub\nTrês.";

  it("may only hold headings deeper than the section it goes in", () => {
    const shallow: SectionEdit[] = [
      { edit: "replace_section", heading: "## A", text: "## A\nOutro." },
      { edit: "append", heading: "## A", text: "## X\nOutro." },
      { edit: "add_section", heading: "## Novo", text: "## Novo\nTexto." },
      { edit: "append", text: "# Topo" },
    ];
    for (const edit of shallow) expect(refused(BODY, edit), edit.text).toBe(DEEPER);
    const repeated = edited(BODY, {
      edit: "replace_section",
      heading: "## A",
      text: "### Sub\nOutro.",
    });
    expect(repeated).toBe("## A\n\n### Sub\nOutro.\n\n## B\nDois.\n\n### Sub\nTrês.");
    expect(refused(repeated, { edit: "replace_section", heading: "### Sub", text: "X." })).toBe(
      TWO_SECTIONS,
    );
  });

  it("can't hold a comment or leave a code block open", () => {
    for (const text of ["```\ncódigo", "<!-- nota -->", "%% nota %%"]) {
      expect(refused(BODY, { edit: "replace_section", heading: "## A", text }), text).toBe(
        TEXT_BLOCK,
      );
    }
    expect(edited(BODY, { edit: "replace_section", heading: "## A", text: "```\n## A\n```" })).toBe(
      "## A\n\n```\n## A\n```\n\n## B\nDois.\n\n### Sub\nTrês.",
    );
  });
});

describe("a note with no headings (#111)", () => {
  it("takes an append and a new section, and names no section", () => {
    expect(edited("Só texto.", { edit: "append", text: "Mais." })).toBe("Só texto.\n\nMais.");
    for (const edit of ["append", "replace_section"]) {
      expect(refused("Só texto.", { edit, heading: "## A", text: "Mais." })).toBe(NO_SECTION);
    }
    expect(edited("Só texto.", { edit: "add_section", heading: "## A", text: "Mais." })).toBe(
      "Só texto.\n\n## A\n\nMais.",
    );
  });
});

describe("line endings and the bound (#111)", () => {
  it("reads a heading before \\r\\n and keeps the rest as it was", () => {
    const result = edited("## A\r\nUm.\r\n\r\n## B\r\nDois.", {
      edit: "replace_section",
      heading: "## A",
      text: "Novo.",
    });
    expect(result).toBe("## A\n\nNovo.\n\n## B\r\nDois.");
  });

  it("never reads a line over 1,000 characters as a heading", () => {
    const body = `## A\nUm.\n# ${" ".repeat(200_000)}#`;
    expect(edited(body, { edit: "replace_section", heading: "## A", text: "Novo." })).toBe(
      "## A\n\nNovo.",
    );
    expect(outline(body).keys).toEqual(["2 a"]);
  });
});
