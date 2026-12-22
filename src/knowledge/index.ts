import { NO_LESSONS } from "../prompts/index.ts";
import type { ItemBody } from "../storage/index.ts";

type KnowledgeItem = Extract<ItemBody, { kind: "knowledge" }>;

/** What Protege has learned that this task needs, or none when there's nothing new. summary: the task summary.
 *  knowledgeInView: the knowledge texts still in the model's view, which it doesn't repeat. Knows nothing of
 *  tools: a lesson may name one, as advice. Stays within context's MAX_KNOWLEDGE_CHARS. Today a placeholder:
 *  NO_LESSONS once per view */
export async function searchKnowledge(input: { summary: string; knowledgeInView: string[] }): Promise<KnowledgeItem | null> {
  const { summary, knowledgeInView } = input;

  if (knowledgeInView.includes(NO_LESSONS)) {
    return null;
  }

  return { kind: "knowledge", content: { text: NO_LESSONS }, metadata: { summary } };
}
