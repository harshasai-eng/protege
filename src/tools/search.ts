import { toolQuestion } from "../prompts/index.ts";
import type { ToolDefinition } from "../storage/index.ts";

export type ToolSearch = {
  /** What a tool is needed to do, in plain words */
  query: string;
  /** The names of tools not to return, such as those the model can already see */
  exclude: string[];
};

/** Yes/no questions about the context, answered with the probability of yes for each, in order. Session binds the
 *  provider's classify to the run, as it does for knowledge. */
export type ClassifyForSearch = (request: { context: string; questions: string[] }) => Promise<number[]>;

/** The probability of yes at which a tool is found, as for a knowledge page. */
const CUTOFF = 0.5;
/** The most tools one search finds: a few sharp matches, as other harnesses' searches return by default. */
export const MAX_TOOLS_FOUND = 5;
/** The most tools one search asks about: classify takes at most 400 questions (provider's MAX_QUESTIONS, which tools
 *  can't import). api offers no more than these, so none is left unsearched without the user being told. */
export const MAX_TOOLS_ASKED = 400;
/** How much of a tool's description its question carries, as much as a knowledge page's description may have. An
 *  MCP server's can run long. */
const MAX_QUESTION_DESCRIPTION_CHARS = 1_024;

/** The available tools the query needs that aren't excluded, best first, at most MAX_TOOLS_FOUND. */
export async function searchTools(
  available: ToolDefinition[],
  { query, exclude }: ToolSearch,
  classify: ClassifyForSearch,
): Promise<{ tools: ToolDefinition[] }> {
  const tools = available.slice(0, MAX_TOOLS_ASKED);

  if (tools.every((tool) => exclude.includes(tool.name))) {
    return { tools: [] };
  }

  const questions = tools.map((tool) => toolQuestion(tool.name, tool.description.slice(0, MAX_QUESTION_DESCRIPTION_CHARS)));

  // Every tool is asked about, those excluded too, and dropped after, as knowledge does with its pages.
  const answers = await classify({ context: query, questions });

  const found = tools
    .map((tool, index) => ({ tool, probability: answers[index] ?? 0 }))
    .filter(({ tool, probability }) => probability >= CUTOFF && !exclude.includes(tool.name))
    // Highest first; sort is stable, so ties stay in the engine's order.
    .sort((a, b) => b.probability - a.probability)
    .slice(0, MAX_TOOLS_FOUND)
    .map(({ tool }) => tool);

  return { tools: found };
}
