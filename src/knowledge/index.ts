import { NO_LESSONS } from "../prompts/index.ts";
import type { ItemBody } from "../storage/index.ts";

type KnowledgeItem = Extract<ItemBody, { kind: "knowledge" }>;

/** A knowledge item for this task, or none when there's nothing new. summary: the task summary. added: the
 *  knowledge notes still in the model's view. Its text stays within context's MAX_KNOWLEDGE_CHARS.
 *  Today a placeholder: NO_LESSONS, unless the view already has it */
export async function searchKnowledge(input: { summary: string; added: string[] }): Promise<KnowledgeItem | null> {
  if (input.added.includes(NO_LESSONS)) {
    return null;
  }

  return { kind: "knowledge", content: { text: NO_LESSONS }, metadata: { summary: input.summary } };
}
