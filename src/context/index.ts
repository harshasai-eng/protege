import type { Mode } from "../protocol/index.ts";
import {
  compactionText,
  cutNote,
  outputTooLargeText,
  mcpServersText,
  modeText,
  SUMMARY_INSTRUCTION,
  TASK_SUMMARY_INSTRUCTION,
} from "../prompts/index.ts";
import { ProviderError, type ModelResponse, type ModelRequest } from "../provider/index.ts";
import { artifactName, type ItemBody, type ModelResponseInfo, type StoredItem, type ToolDefinition } from "../storage/index.ts";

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

type Compaction = Extract<ItemBody, { kind: "compaction" }>;

/** Over the provider's budget, compacts: callModel is used only for the summary. Returns null if the request is
 *  within it. */
export async function compactContext(
  request: ModelRequest,
  callModel: CallModelForRun,
  compactAboveTokens: number,
): Promise<Compaction | null> {
  const estimate = estimateRequestTokens(request);
  return estimate > compactAboveTokens ? compact(request, callModel, estimate) : null;
}

/** Replaces the conversation with a summary, keeping only the latest user message: the summary was written
 *  with everything else in view, including outputs the model hadn't read yet. */
async function compact(request: ModelRequest, callModel: CallModelForRun, estimate: number): Promise<Compaction> {
  const summary = await summarize(request, callModel, SUMMARY_INSTRUCTION);
  const lastUser = request.items.findLast((item) => item.kind === "user");

  return {
    kind: "compaction",
    content: { summary: compactionText(summary.text) },
    metadata: {
      keep: lastUser ? [lastUser.itemId] : [],
      responseInfo: summary.responseInfo,
      estimateBefore: estimate,
    },
  };
}

/** No tokenizer, so a rough estimate: English runs about four characters per token, code and JSON a bit fewer. */
const CHARS_PER_TOKEN = 4;

/** A flat guess for an image, whose tokens depend on its pixels, not its bytes: about a 2,048-px screenshot on
 *  Anthropic, a middle between its smaller images and its largest, which cost up to 4,784. */
const IMAGE_TOKENS = 3_000;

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
function readText(item: StoredItem): string {
  switch (item.kind) {
    case "user":
    case "assistant":
    case "stopped":
    case "reminder":
    case "knowledge":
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
    case "other":
      return "";
  }
}

/** The same request with the instruction added, so it reuses the cached prefix. An empty or cut-off summary, or a
 *  reply that calls a tool, is a provider error. */
export async function summarize(request: ModelRequest, callModel: CallModelForRun, instruction: string): Promise<ContextSummary> {
  const response = await callModel({ ...request, summaryInstruction: instruction });
  const text = response.items
    .flatMap((item) => (item.kind === "assistant" ? [item.content.text] : []))
    .join("\n\n")
    .trim();

  // Tools stay callable so the request matches the cache. A reply that calls one anyway isn't a summary, even with
  // text: that text is likely a preamble ("Let me check…"), which nothing here can tell from a real summary.
  if (response.items.some((item) => item.kind === "tool_call")) {
    throw new ProviderError("provider_error", "The model called a tool instead of summarizing");
  }

  if (response.stopReason !== "done" || text === "") {
    throw new ProviderError("provider_error", "The model gave no usable summary");
  }

  return { text, responseInfo: response.info };
}

/** The task the user is on now, in a sentence or two: the query for knowledge. The same request as the next model
 *  call plus an instruction, so its prefix is cached. */
export async function taskSummary(request: ModelRequest, callModel: CallModelForRun): Promise<string> {
  return (await summarize(request, callModel, TASK_SUMMARY_INSTRUCTION)).text;
}

/** What earlier searches put in the view, so a search adds only what's new. A compaction drops them from
 *  the view, so the next search starts afresh with what the task needs now. */
export function searchedFor(view: StoredItem[]): { pages: string[]; tools: string[] } {
  return {
    pages: view.flatMap((item) => (item.kind === "knowledge" ? item.metadata.pages : [])),
    tools: view.flatMap((item) => (item.kind === "added_tools" ? item.content.tools.map((tool) => tool.name) : [])),
  };
}

/** Whether a search's result is over Protege's limit for it. Each search keeps within its limit itself, so this is a
 *  bug in the search, or a service behind it that doesn't: checked where results enter the view, as every tool
 *  output is capped there, whoever produced it. */
export function overSearchLimit(item: ItemBody): boolean {
  switch (item.kind) {
    case "knowledge":
      return item.content.text.length > MAX_KNOWLEDGE_CHARS;
    case "added_tools":
      return JSON.stringify(item.content.tools).length > MAX_ADDED_TOOLS_CHARS;
    default:
      return false;
  }
}

/** How many of these tools, from the first, fit within MAX_ADDED_TOOLS_CHARS together. Stops at the first that
 *  doesn't fit, so the ones left out are always the last. */
export function countToolsWithinLimit(tools: ToolDefinition[]): number {
  // Counted as overSearchLimit counts them: the JSON array's brackets, each tool, and the commas between.
  let chars = 2;
  let count = 0;

  for (const tool of tools) {
    const next = chars + JSON.stringify(tool).length + (count > 0 ? 1 : 0);
    if (next > MAX_ADDED_TOOLS_CHARS) break;
    chars = next;
    count += 1;
  }

  return count;
}

export type ContextSummary = {
  text: string;
  responseInfo: ModelResponseInfo;
};

/** What a reminder tells the model about the session's current state. */
export type ReminderState = { mode: Mode; mcpServers: string[] };

/** A reminder of what changed since the model was last told, or null when nothing did. The latest reminder in view
 *  holds everything told so far; with none, as at the start or after a compaction, nothing has been. */
export function buildReminder(state: ReminderState, view: StoredItem[]): ItemBody | null {
  const latest = view.findLast((item) => item.kind === "reminder");
  const told = latest?.kind === "reminder" ? latest.metadata : { mode: null, mcpServers: [] };
  const lines: string[] = [];

  if (state.mode !== told.mode) lines.push(modeText(state.mode));
  if (!sameNames(state.mcpServers, told.mcpServers)) lines.push(mcpServersText(state.mcpServers));

  return lines.length > 0 ? { kind: "reminder", content: { text: lines.join("\n") }, metadata: state } : null;
}

function sameNames(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((name, index) => name === b[index]);
}

/** The most characters of one tool output the model sees. */
export const MAX_TOOL_OUTPUT_CHARS = 50_000;

/** The most one knowledge search adds: one item the model reads, the same scale as a tool output, so the view after
 *  a compaction (kept message, summary, knowledge, tools) stays well under the budget. */
export const MAX_KNOWLEDGE_CHARS = 50_000;

/** The most one batch of added tools takes, as the model reads the definitions (JSON): the same scale as a tool
 *  output. The engine's tools without tool search are chosen to fit; a search keeps within it by finding a few. */
export const MAX_ADDED_TOOLS_CHARS = 50_000;

/** Per call. Over the threshold, "artifact" cuts the output and Session saves it in full;
 *  "error" tells the model to narrow the request. */
export function capToolOutput(output: string, callItemId: number, overflow: "artifact" | "error"): CappedToolOutput {
  if (output.length <= MAX_TOOL_OUTPUT_CHARS) {
    return { output, cut: false };
  }

  // The start shows what ran and the end how it finished; the note says where the rest is.
  const half = MAX_TOOL_OUTPUT_CHARS / 2;
  const text =
    overflow === "artifact"
      ? `${output.slice(0, half)}\n\n${cutNote(artifactName(callItemId, "txt"))}\n\n${output.slice(-half)}`
      : outputTooLargeText(output.length, MAX_TOOL_OUTPUT_CHARS);

  return { output: text, cut: true };
}

export type CappedToolOutput = { output: string; cut: boolean };

/** Session binds cancellation and retry notifications. */
export type CallModelForRun = (request: ModelRequest) => Promise<ModelResponse>;
