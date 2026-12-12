// knowledge/index.ts: lessons from past sessions, added at the start of a run
//
// Behind knowledge.enabled (off by default). Until learning ships, searchKnowledge is a placeholder.
// Its words come from prompts/.
//
// Contents:
//   1. searchKnowledge()

import type { DraftItem } from "../storage/index.ts";

// ── 1. searchKnowledge() ──

/** A knowledge item for this task, or none. summary: the task summary. added: the knowledge notes still
 *  in the model's view. Today a placeholder that always gives back a knowledge item saying NO_LESSONS */
export async function searchKnowledge(input: { summary: string; added: string[] }): Promise<DraftItem | null> { throw new Error("not built yet"); }