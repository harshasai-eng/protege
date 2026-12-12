import type { Mode, Task } from "../protocol/index.ts";
import type { ModelResponse, ModelRequest, ModelRequestItem } from "../provider/index.ts";
import type { ItemBody, ModelResponseInfo, StoredItem } from "../storage/index.ts";

/** Apply the latest compaction and clears. Session loads images later. */
export function buildModelRequestItems(items: StoredItem[]): ModelRequestItem[] { throw new Error("not built yet"); }

/** Protect the latest turn. Return null if no clear or compaction is needed. */
export async function shrinkContext(request: ModelRequest, callModel: CallModelForRun, now: number): Promise<ItemBody | null> { throw new Error("not built yet"); }

/** Tool calls are disabled during summarization. */
export async function summarize(request: ModelRequest, callModel: CallModelForRun, instruction: string): Promise<ContextSummary> { throw new Error("not built yet"); }

export type ContextSummary = {
  text: string;
  responseInfo: ModelResponseInfo;
};

/** Skip a reminder already present in the current view. */
export function buildReminder(state: { mode: Mode; tasks: Task[]; view: ModelRequestItem[] }): ItemBody | null { throw new Error("not built yet"); }

/** Session saves the full output as an artifact when cut is true. */
export function capToolOutput(output: string, usedThisTurn: number, callItemId: number): CappedToolOutput { throw new Error("not built yet"); }

export type CappedToolOutput = {
  output: string;
  tokens: number;
  cut: boolean;
};

/** Session binds cancellation, retry notifications and image loading. */
export type CallModelForRun = (request: ModelRequest) => Promise<ModelResponse>;
