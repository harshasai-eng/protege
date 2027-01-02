import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { isMap, parseDocument } from "yaml";
import { isDomainName } from "../protocol/index.ts";
import { knowledgeQuestion } from "../prompts/index.ts";

/** Yes/no questions about the context, answered with the probability of yes for each, in order. Session binds the
 *  provider's classify to the run; a knowledge service of its own would bring its own. */
export type ClassifyForRun = (request: { context: string; questions: string[] }) => Promise<number[]>;

export type KnowledgeSearch = {
  /** What the user is working on, in a sentence or two */
  task: string;
  domain: string;
  /** The ids of pages not to return, such as those the model can already see */
  exclude: string[];
};

/** A page a search found: text is its lessons. */
export type FoundPage = { id: string; text: string };

/** What Protege has learned, kept by domain. How it's kept is knowledge's business: Protege gives it a task and a
 *  domain, and gets back the pages that apply. */
export type Knowledge = {
  /** The pages the task needs that aren't excluded, best first. Knows nothing of tools: a lesson may name one, as
   *  advice. Stays within context's MAX_KNOWLEDGE_CHARS, which session checks. */
  search(input: KnowledgeSearch, classify: ClassifyForRun): Promise<{ pages: FoundPage[] }>;
};

/** A page is one self-contained topic, chosen or skipped whole, so it's kept short. */
export const MAX_PAGE_CHARS = 8_000;
/** As the Agent Skills format caps a skill's description. Every description goes into every search. */
export const MAX_DESCRIPTION_CHARS = 1_024;
/** The most pages one search finds: with MAX_PAGE_CHARS, well within context's MAX_KNOWLEDGE_CHARS. */
const MAX_PAGES_FOUND = 5;
/** The probability of yes at which a page is found. */
const CUTOFF = 0.5;
/** The most pages one search asks about: classify takes at most 400 questions (provider's MAX_QUESTIONS, which
 *  knowledge can't import). The rest are never found; a knowledge service may hold more than Protege can count. */
const MAX_PAGES_ASKED = 400;

export type Page = { id: string; description: string; body: string };

/** Knowledge kept as pages under home: the .md files in knowledge/<domain>/. */
export function createKnowledge(home: string): Knowledge {
  const root = join(home, "knowledge");

  return {
    async search({ task, domain, exclude }, classify) {
      // Checked here too, so no name can lead outside knowledge's folder.
      const pages = isDomainName(domain) ? (await readPages(join(root, domain))).slice(0, MAX_PAGES_ASKED) : [];

      if (pages.every((page) => exclude.includes(page.id))) {
        return { pages: [] };
      }

      // Every page is asked about, those excluded too, and dropped after: judged next to the strong ones, a weak page
      // can't look good for being the best of what's left.
      const answers = await classify({ context: task, questions: pages.map((page) => knowledgeQuestion(page.description)) });

      const found = pages
        .map((page, index) => ({ page, probability: answers[index] ?? 0 }))
        .filter(({ page, probability }) => probability >= CUTOFF && !exclude.includes(page.id))
        // Highest first; sort is stable, so ties stay in id order.
        .sort((a, b) => b.probability - a.probability)
        .slice(0, MAX_PAGES_FOUND)
        .map(({ page }) => ({ id: page.id, text: page.body }));

      return { pages: found };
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

/** A page from its file: YAML frontmatter between --- lines holding a description, then the lessons. Null when it
 *  isn't a usable page: no frontmatter, frontmatter that isn't valid YAML or isn't a mapping, a description that isn't
 *  text, or a description or body that's empty or too long. Never trimmed to fit. */
export function parsePage(id: string, text: string): Page | null {
  // An editor may start the file with a byte order mark and end lines with \r\n.
  const match = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)([\s\S]*)$/.exec(text);

  if (!match) {
    return null;
  }

  // YAML, as Agent Skills' frontmatter is. A description holding a colon followed by a space or the end of the line, or
  // starting with a mark such as [ * @ or "- ", must be quoted, and an unquoted " #" starts a comment. Other fields
  // are ignored for now. toJS follows aliases, within the library's limit on how far they expand, as config reads it.
  const frontmatter = parseDocument(match[1] ?? "");
  const value: unknown = frontmatter.errors.length === 0 && isMap(frontmatter.contents) ? frontmatter.toJS().description : null;
  // One line however it's written, as plain continuation lines already are: a block scalar or an escaped \n can't split
  // the line the page gets in a listing.
  const description = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  const body = (match[2] ?? "").trim();

  if (description === "" || description.length > MAX_DESCRIPTION_CHARS || body === "" || body.length > MAX_PAGE_CHARS) {
    return null;
  }

  return { id, description, body };
}
