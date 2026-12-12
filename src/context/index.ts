// context/index.ts: what the model sees, and keeping it small
//
// Plain functions that keep nothing and save nothing: session/ passes the view in and saves what comes back.
// Each function that makes an item gives back one finished item (a DraftItem), or none.
// Every word the model reads that Protege writes comes from prompts/.
//
// Contents:
//   1. The model's view: buildRequestItems()
//   2. Shrinking: shrink()
//   3. Summaries: summarize()
//   4. Reminders: reminder()
//   5. The output cap: capOutput()
//   6. Calling the model: RunCallModel

import type { Mode, Task } from "../api/index.ts";
import type { ModelReply, ModelRequest, RequestItem } from "../provider/index.ts";
import type { DraftItem, ResponseInfo, StoredItem } from "../storage/index.ts";

// ── 1. The model's view ──

/** The model's view, built from every stored item, with clears and the latest compaction applied.
 *  Images are left null */
export function buildRequestItems(items: StoredItem[]): RequestItem[] { throw new Error("not built yet"); }


// ── 2. Shrinking ──

/** Clears or compacts the request's older turns, if the conversation is near the limit or the provider's cache
 *  has likely gone cold; never touches the latest turn. Gives back the clear or compaction item.
 *  none = no need, or nothing to shrink. now: Date.now() */
export async function shrink(request: ModelRequest, callModel: RunCallModel, now: number): Promise<DraftItem | null> { throw new Error("not built yet"); }


// ── 3. Summaries ──

/** Sends the request as is, with the instruction (from prompts/) as summarize; tool calls are blocked.
 *  Used by compaction and for the task summary */
export async function summarize(request: ModelRequest, callModel: RunCallModel, instruction: string): Promise<Summary> { throw new Error("not built yet"); }

export type Summary = {
  text: string;           // the reply's text; empty if it had none
  response: ResponseInfo; // the call's usage
};


// ── 4. Reminders ──

/** States the mode and lists the tasks, unless the latest reminder in the view already says the same.
 *  none = not needed */
export function reminder(state: { mode: Mode; tasks: Task[]; view: RequestItem[] }): DraftItem | null { throw new Error("not built yet"); }


// ── 5. The output cap ──

/** Fits one tool output into what's left of the limits for one output and for the turn.
 *  A cut output becomes a preview plus a pointer naming the artifact "<callItemId>.txt";
 *  session/ then saves the full text under that name */
export function capOutput(output: string, usedThisTurn: number, callItemId: number): CappedOutput { throw new Error("not built yet"); }

export type CappedOutput = {
  output: string; // what the model sees
  tokens: number; // add to usedThisTurn
  cut: boolean;   // true = save the full text
};


// ── 6. Calling the model ──

/** callModel as session/ hands it over: the run's cancel signal and retries already handled,
 *  and images loaded just before the call */
export type RunCallModel = (request: ModelRequest) => Promise<ModelReply>;