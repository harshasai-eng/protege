import type { ItemBody } from "../storage/index.ts";

/** A knowledge item for this task, or none. summary: the task summary. added: the knowledge notes still
 *  in the model's view. Today a placeholder that always gives back a knowledge item saying NO_LESSONS */
export async function searchKnowledge(input: { summary: string; added: string[] }): Promise<ItemBody | null> { throw new Error("not built yet"); }
