import { NO_LESSONS } from "../prompts/index.ts";
import type { ItemBody } from "../storage/index.ts";

type KnowledgeItem = Extract<ItemBody, { kind: "knowledge" }>;
/** One result, so a lesson and the tools it uses arrive together. Tools are named; their definitions come from
 *  the tools Protege can run, which knowledge can't see. */
export type Learned = { knowledge: KnowledgeItem | null; tools: string[] };

/** What Protege has learned that this task needs: lessons, and the tools to act on them, each only what the view
 *  lacks. summary: the task summary. inView: the knowledge texts and tool names still in the model's view. The
 *  knowledge stays within context's MAX_KNOWLEDGE_CHARS, and the named tools' definitions within
 *  MAX_ADDED_TOOLS_CHARS. Today a placeholder: NO_LESSONS once per view, and no tools */
export async function learnedFor(input: { summary: string; inView: { knowledge: string[]; tools: string[] } }): Promise<Learned> {
  const { summary, inView } = input;

  const knowledge: KnowledgeItem | null = inView.knowledge.includes(NO_LESSONS)
    ? null
    : { kind: "knowledge", content: { text: NO_LESSONS }, metadata: { summary } };

  return { knowledge, tools: [] };
}
