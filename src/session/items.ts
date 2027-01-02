import type { ClientItem, RunStopReason } from "../protocol/index.ts";
import { knowledgeText, stoppedText, TOOL_NOT_RUN } from "../prompts/index.ts";
import type { ModelResponseItem } from "../provider/index.ts";
import type { ItemBody, ModelResponseInfo, NewItem, StoredItem, ToolDefinition } from "../storage/index.ts";
import type { FoundPage } from "../knowledge/index.ts";
import type { ToolResult, Tools } from "../tools/index.ts";

export type ToolCallItem = Extract<StoredItem, { kind: "tool_call" }>;

export function isToolCall(item: StoredItem): item is ToolCallItem {
  return item.kind === "tool_call";
}

/** Only the first item of a response carries usage. */
export function toNewItem(item: ModelResponseItem, turnIndex: number, info: ModelResponseInfo | null, title: Tools["title"]): NewItem {
  const metadata = info ? { responseInfo: info } : null;
  const { providerItem } = item;

  switch (item.kind) {
    case "assistant":
      return { kind: "assistant", content: item.content, metadata, turnIndex, providerItem };
    case "tool_call":
      return {
        kind: "tool_call",
        content: item.content,
        metadata: { title: title(item.content), responseInfo: info },
        turnIndex,
        providerItem,
      };
    case "reasoning":
    case "other":
      return { kind: item.kind, content: null, metadata, turnIndex, providerItem };
  }
}

export function toToolOutput(
  call: ToolCallItem,
  result: ToolResult,
  artifact: { name: string; mediaType: string } | null,
  turnIndex: number,
): NewItem {
  return {
    kind: "tool_output",
    callItemId: call.itemId,
    // An image is saved inline, so history alone can rebuild any request.
    content: {
      output: result.output,
      ...(artifact && { artifact }),
      ...(result.image && { image: result.image }),
    },
    metadata: result.error ? { error: result.error } : null,
    turnIndex,
    providerItem: null,
  };
}

/** Every tool call gets an output, even one the run stopped before. */
export function notRunOutput(call: ToolCallItem, endReason: RunStopReason, turnIndex: number): NewItem {
  return {
    kind: "tool_output",
    callItemId: call.itemId,
    content: { output: TOOL_NOT_RUN },
    metadata: { error: endReason === "cancelled" ? "cancelled" : "interrupted" },
    turnIndex,
    providerItem: null,
  };
}

export function stoppedItem(endReason: RunStopReason, turnIndex: number): NewItem {
  return {
    kind: "stopped",
    content: { text: stoppedText(endReason) },
    metadata: { endReason },
    turnIndex,
    providerItem: null,
  };
}

export function toClientItem(item: StoredItem): ClientItem {
  const id = item.itemId;

  switch (item.kind) {
    case "user":
    case "assistant":
      return { id, kind: item.kind, text: item.content.text };
    case "tool_call":
      return { id, kind: "tool_call", tool: item.content.name, title: item.metadata.title };
    case "tool_output":
      return {
        id,
        kind: "tool_output",
        callItemId: item.callItemId,
        output: item.content.output,
        ...(item.content.artifact && { artifact: item.content.artifact }),
        ...(item.metadata && { error: item.metadata.error }),
      };
    case "stopped":
      return { id, kind: "stopped", endReason: item.metadata.endReason };
    case "reminder":
      return { id, kind: "reminder", text: item.content.text };
    case "knowledge":
      // Only the page ids: the lessons are for the model.
      return { id, kind: "knowledge", pages: item.metadata.pages };
    case "added_tools":
      // Only the names: the definitions are for the model.
      return { id, kind: "added_tools", tools: item.content.tools.map((tool) => tool.name) };
    case "compaction":
      return { id, kind: "compaction", text: item.content.summary };
    case "reasoning":
    case "other":
      return { id, kind: item.kind };
  }
}

export function knowledgeItem(task: string, pages: FoundPage[]): ItemBody {
  return { kind: "knowledge", content: { text: knowledgeText(pages) }, metadata: { summary: task, pages: pages.map((page) => page.id) } };
}

export function addedTools(tools: ToolDefinition[]): ItemBody {
  return { kind: "added_tools", content: { tools }, metadata: null };
}
