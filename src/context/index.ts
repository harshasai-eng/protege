import type { Mode, Task } from "../protocol/index.ts";
import { CLEAR_NOTE, CLEARED, cutNote, outputTooLargeText, reminderText } from "../prompts/index.ts";
import { CACHE_RETENTION_MS, type ModelResponse, type ModelRequest, type ModelRequestItem } from "../provider/index.ts";
import { artifactName, type ItemBody, type ModelResponseInfo, type StoredItem } from "../storage/index.ts";

/** Apply the latest compaction and clears. */
export function buildModelRequestItems(items: StoredItem[]): ModelRequestItem[] {
  // Every clear applies; no compactions exist yet.
  const cleared = new Set(items.flatMap((item) => (item.kind === "clear" ? item.metadata.cleared : [])));

  return items.map((item) =>
    item.kind === "tool_output" && cleared.has(item.itemId)
      ? { ...item, content: { output: CLEARED }, cleared: true }
      : { ...item, cleared: false },
  );
}

/** The most recent outputs the model has read that a clear keeps. */
const KEEP_READ_OUTPUTS = 3;

/** Once the cache has gone cold, the next request pays for everything anyway, so clearing old
 *  outputs costs nothing extra. Keeps outputs the model hasn't read and the latest few it has.
 *  Returns null if nothing needs shrinking. */
export async function shrinkContext(request: ModelRequest, callModel: CallModelForRun, now: number): Promise<ItemBody | null> {
  const { items } = request;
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
    metadata: { cleared: clear, trigger: "cache_cold", estimateBefore: estimateRequestTokens(request) },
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

/** Tool calls are disabled during summarization. */
export async function summarize(request: ModelRequest, callModel: CallModelForRun, instruction: string): Promise<ContextSummary> { throw new Error("not built yet"); }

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
