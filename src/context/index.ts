import type { Mode, Task } from "../protocol/index.ts";
import {
  CLEAR_NOTE,
  CLEARED,
  compactionText,
  cutNote,
  outputTooLargeText,
  reminderText,
  SUMMARY_INSTRUCTION,
} from "../prompts/index.ts";
import {
  CACHE_RETENTION_MS,
  COMPACT_ABOVE_TOKENS,
  ProviderError,
  type ModelResponse,
  type ModelRequest,
  type ModelRequestItem,
} from "../provider/index.ts";
import { artifactName, type ItemBody, type ModelResponseInfo, type StoredItem } from "../storage/index.ts";

/** What the model can still see: after the latest compaction, what it kept, then the compaction, then
 *  everything since, in saved order. Nothing older is read again, so it needn't be loaded or kept.
 *  Storage's listItemsSinceCompaction applies the same rule in SQL. */
export function sinceCompaction(items: StoredItem[]): StoredItem[] {
  const compaction = items.findLast((item) => item.kind === "compaction");

  if (compaction?.kind !== "compaction") {
    return items;
  }

  const kept = new Set(compaction.metadata.keep);
  return items.filter((item) => item.itemId >= compaction.itemId || kept.has(item.itemId));
}

/** Apply the latest compaction and clears. */
export function buildModelRequestItems(items: StoredItem[]): ModelRequestItem[] {
  const visible = sinceCompaction(items);

  const cleared = new Set(visible.flatMap((item) => (item.kind === "clear" ? item.metadata.cleared : [])));

  return visible.map((item) =>
    item.kind === "tool_output" && cleared.has(item.itemId)
      ? { ...item, content: { output: CLEARED }, cleared: true }
      : { ...item, cleared: false },
  );
}

/** The most recent outputs the model has read that a clear keeps. */
const KEEP_READ_OUTPUTS = 3;

/** Over the budget, compacts: callModel is used only for the summary. Otherwise, once the cache
 *  has gone cold, clears old outputs. Returns null if nothing needs shrinking. */
export async function shrinkContext(request: ModelRequest, callModel: CallModelForRun, now: number): Promise<ItemBody | null> {
  const estimate = estimateRequestTokens(request);

  if (estimate > COMPACT_ABOVE_TOKENS) {
    return compact(request, callModel, estimate);
  }

  return clearIfCold(request.items, now, estimate);
}

/** Replaces the view with a summary, keeping only the latest user message: the summary was written
 *  with everything else in view, including outputs the model hadn't read yet. */
async function compact(request: ModelRequest, callModel: CallModelForRun, estimate: number): Promise<ItemBody> {
  const summary = await summarize(request, callModel, SUMMARY_INSTRUCTION);
  const lastUser = request.items.findLast((item) => item.kind === "user");

  return {
    kind: "compaction",
    content: { summary: compactionText(summary.text) },
    metadata: {
      keep: lastUser ? [lastUser.itemId] : [],
      responseInfo: summary.responseInfo,
      trigger: "near_limit",
      estimateBefore: estimate,
    },
  };
}

/** Once the cache has gone cold, the next request pays for everything anyway, so clearing old
 *  outputs costs nothing extra. Keeps outputs the model hasn't read and the latest few it has. */
function clearIfCold(items: ModelRequestItem[], now: number, estimate: number): ItemBody | null {
  const lastResponse = items.findLast(isFromModel);

  if (!lastResponse || now - Date.parse(lastResponse.createdAt) <= CACHE_RETENTION_MS) {
    return null;
  }

  const read = items.filter(
    (item) => item.kind === "tool_output" && !item.cleared && item.itemId < lastResponse.itemId,
  );
  const clear = read.slice(0, -KEEP_READ_OUTPUTS).map((item) => item.itemId);

  if (clear.length === 0) {
    return null;
  }

  return {
    kind: "clear",
    content: { text: CLEAR_NOTE },
    metadata: { cleared: clear, trigger: "cache_cold", estimateBefore: estimate },
  };
}

/** Items a model response produced. */
function isFromModel(item: ModelRequestItem): boolean {
  return ["assistant", "reasoning", "tool_call", "web_search", "other"].includes(item.kind);
}

/** A flat guess for an image, whose tokens depend on its pixels, not its bytes. */
const IMAGE_TOKENS = 1_500;

/** Roughly what the request costs in tokens: instructions, tool definitions and what the model reads of each item. */
export function estimateRequestTokens(request: ModelRequest): number {
  const { prompt, items } = request;
  let chars = prompt.instructions.length + JSON.stringify(prompt.tools).length;
  let images = 0;

  for (const item of items) {
    chars += readText(item).length;

    if (item.kind === "tool_output" && item.content.image) {
      images += 1;
    }
  }

  return Math.ceil(chars / CHARS_PER_TOKEN) + images * IMAGE_TOKENS;
}

/** The text the model reads for an item; provider markers count as none. */
function readText(item: ModelRequestItem): string {
  switch (item.kind) {
    case "user":
    case "assistant":
    case "stopped":
    case "reminder":
    case "knowledge":
    case "clear":
      return item.content.text;
    case "tool_call":
      return item.content.name + item.content.arguments;
    case "tool_output":
      return item.content.output;
    case "compaction":
      return item.content.summary;
    case "added_tools":
      return JSON.stringify(item.content.tools);
    case "reasoning":
    case "web_search":
    case "other":
      return "";
  }
}

/** The same request with the instruction added, so it reuses the cached prefix; tool calls are disabled.
 *  An empty or cut-off summary is a provider error. */
export async function summarize(request: ModelRequest, callModel: CallModelForRun, instruction: string): Promise<ContextSummary> {
  const response = await callModel({ ...request, summaryInstruction: instruction });
  const text = response.items
    .flatMap((item) => (item.kind === "assistant" ? [item.content.text] : []))
    .join("\n\n")
    .trim();

  if (response.stopReason !== "done" || text === "") {
    throw new ProviderError("provider_error", "The model gave no usable summary");
  }

  return { text, responseInfo: response.info };
}

export type ContextSummary = {
  text: string;
  responseInfo: ModelResponseInfo;
};

/** A reminder of the mode and tasks, when the view has none or its latest one shows another mode.
 *  Task changes alone add none: the model made them with update_tasks. */
export function buildReminder(state: { mode: Mode; tasks: Task[]; view: ModelRequestItem[] }): ItemBody | null {
  const { mode, tasks, view } = state;
  const latest = view.findLast((item) => item.kind === "reminder");

  if (latest?.kind === "reminder" && latest.metadata.mode === mode) {
    return null;
  }

  return { kind: "reminder", content: { text: reminderText(mode, tasks) }, metadata: { mode, tasks } };
}

/** The most characters of one tool output the model sees. */
export const MAX_TOOL_OUTPUT_CHARS = 50_000;

/** Per call. Over the threshold, "artifact" cuts the output and Session saves it in full;
 *  "error" tells the model to narrow the request. */
export function capToolOutput(output: string, callItemId: number, overflow: "artifact" | "error"): CappedToolOutput {
  if (output.length <= MAX_TOOL_OUTPUT_CHARS) {
    return { output, tokens: estimateTokens(output), cut: false };
  }

  // The start shows what ran and the end how it finished; the note says where the rest is.
  const half = MAX_TOOL_OUTPUT_CHARS / 2;
  const text =
    overflow === "artifact"
      ? `${output.slice(0, half)}\n\n${cutNote(artifactName(callItemId, "txt"))}\n\n${output.slice(-half)}`
      : outputTooLargeText(output.length, MAX_TOOL_OUTPUT_CHARS);

  return { output: text, tokens: estimateTokens(text), cut: true };
}

/** No tokenizer, so a rough estimate: English runs about four characters per token, code and JSON a bit fewer. */
const CHARS_PER_TOKEN = 4;

function estimateTokens(text: string): number {
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

export type CappedToolOutput = {
  output: string;
  tokens: number;
  cut: boolean;
};

/** Session binds cancellation and retry notifications. */
export type CallModelForRun = (request: ModelRequest) => Promise<ModelResponse>;
