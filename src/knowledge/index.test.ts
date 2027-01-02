import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { knowledgeQuestion, knowledgeText } from "../prompts/index.ts";
import { MAX_KNOWLEDGE_CHARS } from "../context/index.ts";
import { createKnowledge, MAX_DESCRIPTION_CHARS, MAX_PAGE_CHARS, parsePage, readPages, type ClassifyForRun, type FoundPage } from "./index.ts";

let home: string;
let folder: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "protege-knowledge-"));
  folder = join(home, "knowledge", "Finance");
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

const page = (description: string, body: string) => `---\ndescription: ${description}\n---\n${body}\n`;

async function write(name: string, text: string) {
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, name), text);
}

describe("a page", () => {
  test("is a description in its frontmatter, then the lessons", () => {
    expect(parsePage("bank", page("Bank reconciliation", "Match by date first.\n\nThen by amount."))).toEqual({
      id: "bank",
      description: "Bank reconciliation",
      body: "Match by date first.\n\nThen by amount.",
    });
  });

  test("may come from an editor that adds a byte order mark, ends lines with \\r\\n or leaves spaces after ---", () => {
    expect(parsePage("bank", "\uFEFF--- \r\ndescription: Bank reconciliation\r\n---\t\r\nMatch by date.\r\n")).toMatchObject({
      description: "Bank reconciliation",
      body: "Match by date.",
    });
  });

  test("reads its frontmatter as YAML: quoted text as written, a comment dropped, aliases followed, other fields ignored", () => {
    const read: [written: string, description: string][] = [
      ['"Bank reconciliation: matching feed rows"', "Bank reconciliation: matching feed rows"],
      ["'[Draft] Bank reconciliation'", "[Draft] Bank reconciliation"],
      ['"Use when closing the books #month-end"', "Use when closing the books #month-end"],
      ["Use when closing the books # month-end", "Use when closing the books"],
      ["yes", "yes"],
    ];

    for (const [written, description] of read) {
      expect(parsePage("bank", page(written, "Match by date."))?.description).toBe(description);
    }

    expect(parsePage("bank", "---\ndescription: Bank reconciliation,\n  and unmatched rows\nowner: me\n---\nMatch by date.")).toMatchObject({
      description: "Bank reconciliation, and unmatched rows",
      body: "Match by date.",
    });

    expect(parsePage("bank", "---\nsummary: &s Bank reconciliation\ndescription: *s\n---\nMatch by date.")?.description).toBe("Bank reconciliation");
  });

  test("has a description of one line, however it's written", () => {
    const written = ["|\n  Bank reconciliation\n  and unmatched rows", '"Bank reconciliation\\n\\tand unmatched rows"'];

    for (const description of written) {
      expect(parsePage("bank", page(description, "Match by date."))?.description).toBe("Bank reconciliation and unmatched rows");
    }
  });

  test("is left out, never trimmed, when it isn't usable", () => {
    const unusable = [
      "Match by date.",
      "---\ndescription: Bank\nMatch by date.",
      "---\n---\nMatch by date.",
      "---\njust words\n---\nMatch by date.",
      "---\nowner: me\n---\ndescription: Bank\nMatch by date.",
      "---\n- description: Bank\n---\nMatch by date.",
      "---\ndescription: A\ndescription: B\n---\nMatch by date.",
      page("Bank reconciliation: matching feed rows", "Match by date."),
      page("[Draft] Bank reconciliation", "Match by date."),
      page("Read this when:", "Match by date."),
      page("- matching feed rows", "Match by date."),
      page("42", "Match by date."),
      page("true", "Match by date."),
      page("   ", "Match by date."),
      page("Bank", "   "),
      page("Bank", "x".repeat(MAX_PAGE_CHARS + 1)),
      page("x".repeat(MAX_DESCRIPTION_CHARS + 1), "Match by date."),
    ];

    for (const text of unusable) {
      expect(parsePage("bank", text), text.slice(0, 60)).toBeNull();
    }

    expect(parsePage("bank", page("x".repeat(MAX_DESCRIPTION_CHARS), "x".repeat(MAX_PAGE_CHARS)))).not.toBeNull();
  });
});

describe("a domain's pages", () => {
  test("are the usable .md files directly in its folder, by id; a missing folder has none", async () => {
    expect(await readPages(folder)).toEqual([]);

    await write("vendors.md", page("Vendors", "Pay on the 15th."));
    await write("bank rec.md", page("Bank reconciliation", "Match by date."));
    await write("no-description.md", "Just text.");
    await write("notes.txt", page("Notes", "Not a page."));
    await write("._bank rec.md", page("macOS junk", "Not a page."));
    await write(".draft.md", page("Draft", "Not a page."));
    await write('quote".md', page("Odd name", "Not a page."));
    await mkdir(join(folder, "old.md"));
    await mkdir(join(folder, "nested"));
    await writeFile(join(folder, "nested", "deep.md"), page("Deep", "Not a page."));

    expect((await readPages(folder)).map((found) => found.id)).toEqual(["bank rec", "vendors"]);
  });

  test("include a link to a page kept elsewhere", async () => {
    const elsewhere = join(home, "notes.md");
    await writeFile(elsewhere, page("Close steps", "Lock the period last."));
    await mkdir(folder, { recursive: true });
    await symlink(elsewhere, join(folder, "close.md"));

    expect(await readPages(folder)).toEqual([{ id: "close", description: "Close steps", body: "Lock the period last." }]);
  });
});

describe("a search", () => {
  const task = "Reconcile the March bank feed";

  /** A classify that answers each page's question with the probability given for its description. */
  function answering(probabilities: Record<string, number>) {
    const byQuestion = new Map(Object.entries(probabilities).map(([description, p]) => [knowledgeQuestion(description), p]));
    return vi.fn<ClassifyForRun>(async ({ questions }) => questions.map((question) => byQuestion.get(question) ?? 0));
  }

  const search = (classify: ClassifyForRun, exclude: string[] = [], domain = "Finance") =>
    createKnowledge(home).search({ task, domain, exclude }, classify);

  const ids = ({ pages }: { pages: FoundPage[] }) => pages.map((found) => found.id);

  test("asks about every page and returns those likely needed, highest first, by id and text", async () => {
    await write("a.md", page("Accruals", "Accrue at month end."));
    await write("b.md", page("Bank reconciliation", "Match by date."));
    await write("c.md", page("Cash forecasting", "Forecast weekly."));
    const classify = answering({ Accruals: 0.5, "Bank reconciliation": 0.97, "Cash forecasting": 0.49 });

    const found = await search(classify);

    expect(classify).toHaveBeenCalledWith({
      context: task,
      questions: ["Accruals", "Bank reconciliation", "Cash forecasting"].map(knowledgeQuestion),
    });
    expect(found).toEqual({
      pages: [
        { id: "b", text: "Match by date." },
        { id: "a", text: "Accrue at month end." },
      ],
    });
  });

  test("still asks about excluded pages, so the rest are judged beside them, but never returns them", async () => {
    await write("a.md", page("Accruals", "Accrue at month end."));
    await write("b.md", page("Bank reconciliation", "Match by date."));
    const classify = answering({ Accruals: 0.6, "Bank reconciliation": 0.97 });

    const found = await search(classify, ["b"]);

    expect(classify.mock.calls[0]?.[0].questions).toHaveLength(2);
    expect(ids(found)).toEqual(["a"]);
  });

  test("returns at most 5 pages, keeping ties in id order", async () => {
    for (const id of ["a", "b", "c", "d", "e", "f", "g"]) await write(`${id}.md`, page(`Topic ${id}`, `Lesson ${id}.`));
    const classify = answering({ "Topic a": 0.8, "Topic b": 0.8, "Topic c": 0.8, "Topic d": 0.8, "Topic e": 0.9, "Topic f": 0.8, "Topic g": 0.8 });

    expect(ids(await search(classify))).toEqual(["e", "a", "b", "c", "d"]);
  });

  test("keeps within Protege's limit by construction: 5 of the largest pages, with the longest ids, fit", async () => {
    const longest = ["a", "b", "c", "d", "e"].map((letter) => letter.repeat(200));
    for (const id of longest) await write(`${id}.md`, page(`Topic ${id}`, "x".repeat(MAX_PAGE_CHARS)));
    const classify = vi.fn<ClassifyForRun>(async ({ questions }) => questions.map(() => 1));

    const { pages } = await search(classify);

    expect(pages).toHaveLength(5);
    expect(knowledgeText(pages).length).toBeLessThanOrEqual(MAX_KNOWLEDGE_CHARS);
  });

  test("asks about at most the first 400 pages, by id, which is all classify takes", async () => {
    const all = Array.from({ length: 401 }, (_, n) => `p${String(n).padStart(3, "0")}`);
    for (const id of all) await write(`${id}.md`, page(`Topic ${id}`, `Lesson ${id}.`));
    const classify = answering({ "Topic p399": 0.9, "Topic p400": 0.9 });

    const found = await search(classify);

    expect(classify.mock.calls[0]?.[0].questions).toHaveLength(400);
    expect(ids(found)).toEqual(["p399"]);
  });

  test("returns none when no page is likely needed", async () => {
    await write("a.md", page("Accruals", "Accrue at month end."));

    expect(await search(answering({ Accruals: 0.2 }))).toEqual({ pages: [] });
  });

  test("makes no call when there are no pages, or all are excluded", async () => {
    const classify = answering({});
    expect(await search(classify)).toEqual({ pages: [] });

    await write("a.md", page("Accruals", "Accrue at month end."));
    expect(await search(classify, ["a"])).toEqual({ pages: [] });
    expect(classify).not.toHaveBeenCalled();
  });

  test("reads only its own domain's folder, and no name leads outside knowledge's", async () => {
    await write("a.md", page("Accruals", "Accrue at month end."));
    await mkdir(join(home, "secrets"), { recursive: true });
    await writeFile(join(home, "secrets", "keys.md"), page("Keys", "sk-…"));
    const classify = answering({ Accruals: 1, Keys: 1 });

    expect(await search(classify, [], "Hiring")).toEqual({ pages: [] });
    expect(await search(classify, [], "../secrets")).toEqual({ pages: [] });
    expect(classify).not.toHaveBeenCalled();
  });

  test("passes on a folder it can't read, rather than taking it for no pages, so the problem is logged", async () => {
    await mkdir(join(home, "knowledge"), { recursive: true });
    await writeFile(folder, "a file where the folder should be");

    await expect(search(answering({}))).rejects.toMatchObject({ code: "ENOTDIR" });
  });

  test("passes a failure on, for session to decide what it means", async () => {
    await write("a.md", page("Accruals", "Accrue at month end."));
    const failing = vi.fn<ClassifyForRun>(async () => {
      throw new Error("down");
    });

    await expect(search(failing)).rejects.toThrow("down");
  });
});
