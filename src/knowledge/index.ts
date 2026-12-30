import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { isDomainName } from "../protocol/index.ts";
import { knowledgeQuestion, knowledgeText } from "../prompts/index.ts";
import type { ItemBody } from "../storage/index.ts";

type KnowledgeItem = Extract<ItemBody, { kind: "knowledge" }>;

/** Yes/no questions about the context, answered with the probability of yes for each, in order. Session binds the
 *  provider's classify to the run; a knowledge service of its own would bring its own. */
export type ClassifyForRun = (request: { context: string; questions: string[] }) => Promise<number[]>;

export type KnowledgeSearch = {
  domain: string;
  /** The task summary */
  summary: string;
  /** The ids of the pages the model can already see, which a search never adds again */
  pagesInView: string[];
  classify: ClassifyForRun;
};

/** What Protege has learned, kept by domain. How it's kept is knowledge's business: Protege gives it a domain and a
 *  task, and gets back lessons and the ids of the pages they came from. */
export type Knowledge = {
  /** The lessons the task needs that aren't in view, or none. Knows nothing of tools: a lesson may name one, as
   *  advice. Stays within context's MAX_KNOWLEDGE_CHARS, which session checks. */
  search(input: KnowledgeSearch): Promise<KnowledgeItem | null>;
};

/** A page is one self-contained topic, chosen or skipped whole, so it's kept short. */
export const MAX_PAGE_CHARS = 8_000;
/** As the Agent Skills format caps a skill's description. Every description goes into every search. */
export const MAX_DESCRIPTION_CHARS = 1_024;
/** The most pages one search adds: with MAX_PAGE_CHARS, well within context's MAX_KNOWLEDGE_CHARS. */
const MAX_PAGES_FOUND = 5;
/** The probability of yes at which a page is added. */
const CUTOFF = 0.5;
/** The most pages one search asks about: classify takes at most 400 questions (provider's MAX_QUESTIONS, which
 *  knowledge can't import). The rest are never found; a knowledge service may hold more than Protege can count. */
const MAX_PAGES_ASKED = 400;

export type Page = { id: string; description: string; body: string };

/** Knowledge kept as pages under home: the .md files in knowledge/<domain>/. */
export function createKnowledge(home: string): Knowledge {
  const root = join(home, "knowledge");

  return {
    async search({ domain, summary, pagesInView, classify }) {
      // Checked here too, so no name can lead outside knowledge's folder.
      const pages = isDomainName(domain) ? (await readPages(join(root, domain))).slice(0, MAX_PAGES_ASKED) : [];

      if (pages.every((page) => pagesInView.includes(page.id))) {
        return null;
      }

      // Every page is asked about, those in view too, and dropped after: judged next to the strong ones, a weak page
      // can't look good for being the best of what's left.
      const answers = await classify({ context: summary, questions: pages.map((page) => knowledgeQuestion(page.description)) });

      const chosen = pages
        .map((page, index) => ({ page, probability: answers[index] ?? 0 }))
        .filter(({ page, probability }) => probability >= CUTOFF && !pagesInView.includes(page.id))
        // Highest first; sort is stable, so ties stay in id order.
        .sort((a, b) => b.probability - a.probability)
        .slice(0, MAX_PAGES_FOUND)
        .map(({ page }) => page);

      if (chosen.length === 0) {
        return null;
      }

      return { kind: "knowledge", content: { text: knowledgeText(chosen) }, metadata: { summary, pages: chosen.map((page) => page.id) } };
    },
  };
}

/** The folder's pages, by id. A missing folder has none; a file that isn't a usable page is left out. */
export async function readPages(folder: string): Promise<Page[]> {
  let names: string[];

  try {
    names = await readdir(folder);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
    throw error;
  }

  const ids = names.flatMap((name) => (name.endsWith(".md") ? [name.slice(0, -".md".length)] : [])).filter(isPageId).sort();
  const pages: Page[] = [];

  for (const id of ids) {
    let text: string;

    // Read rather than checked for being a file, so a link to a page elsewhere reads as that page.
    try {
      text = await readFile(join(folder, `${id}.md`), "utf8");
    } catch (error) {
      // Not a page after all: a folder named like one, or a file deleted since the folder was listed.
      if (error instanceof Error && "code" in error && (error.code === "EISDIR" || error.code === "ENOENT")) continue;
      throw error;
    }

    const page = parsePage(id, text);
    if (page) pages.push(page);
  }

  return pages;
}

/** Made of the characters a domain name may use, so it's safe inside <page id="…"> and on screen, and leaves out
 *  dotfiles. Knowledge's own rule, the same as isDomainName on purpose: a change to domain names shouldn't change
 *  which pages are read. */
function isPageId(id: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9 _-]*$/.test(id);
}

/** A page from its file: frontmatter between --- lines holding a description line, then the lessons. Null when it
 *  isn't a usable page: no frontmatter, no description line, or a description or body that's empty or too long. Never
 *  trimmed to fit. */
export function parsePage(id: string, text: string): Page | null {
  // An editor may start the file with a byte order mark and end lines with \r\n.
  const match = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)([\s\S]*)$/.exec(text);

  if (!match) {
    return null;
  }

  // Read as lines, not YAML: the description is everything after "description:" on its line, as written, so a colon,
  // a # or a leading [ can't make a page vanish or cut its description short.
  const line = (match[1] ?? "").split(/\r?\n/).find((candidate) => candidate.startsWith("description:"));
  const description = line?.slice("description:".length).trim() ?? "";
  const body = (match[2] ?? "").trim();

  if (description === "" || description.length > MAX_DESCRIPTION_CHARS || body === "" || body.length > MAX_PAGE_CHARS) {
    return null;
  }

  return { id, description, body };
}
