import { expect, test } from "vitest";
import type { Mode } from "../protocol/index.ts";
import { SUMMARY_INSTRUCTION, TASK_SUMMARY_INSTRUCTION } from "../prompts/index.ts";
import { ProviderError, type ModelRequest, type ModelResponse } from "../provider/index.ts";
import type { ItemBody, StoredItem, ToolDefinition } from "../storage/index.ts";
import {
  buildReminder,
  capToolOutput,
  compactContext,
  countToolsWithinLimit,
  estimateRequestTokens,
  MAX_ADDED_TOOLS_CHARS,
  MAX_KNOWLEDGE_CHARS,
  MAX_TOOL_OUTPUT_CHARS,
  overSearchLimit,
  searchedFor,
  sinceCompaction,
  taskSummary,
} from "./index.ts";

/** The provider's compaction budget in these tests: deliberately not OpenAI's 200K, so context can't be using a
 *  figure of its own. */
const BUDGET = 100_000;

test("an output within the limit passes through with a token estimate", () => {
  expect(capToolOutput("12345678", 7, "error")).toEqual({ output: "12345678", cut: false });

  const atLimit = "x".repeat(MAX_TOOL_OUTPUT_CHARS);
  expect(capToolOutput(atLimit, 7, "error")).toMatchObject({ output: atLimit, cut: false });
});

test("an error-overflow output over the limit is replaced by a request to narrow it", () => {
  const capped = capToolOutput("x".repeat(MAX_TOOL_OUTPUT_CHARS + 1), 7, "error");

  expect(capped).toMatchObject({ cut: true, output: expect.stringContaining("Request a smaller part") });
  expect(capped.output.length).toBeLessThan(200);
});

test("an artifact-overflow output keeps its start and end, with a note naming the artifact", () => {
  const output = "a".repeat(30_000) + "b".repeat(30_000) + "c".repeat(30_000);
  const capped = capToolOutput(output, 57, "artifact");

  expect(capped.cut).toBe(true);
  expect(capped.output.startsWith("a".repeat(25_000) + "\n\n[")).toBe(true);
  expect(capped.output.endsWith("]\n\n" + "c".repeat(25_000))).toBe(true);
  expect(capped.output).toContain("saved as 57.txt");
});

function user(itemId: number): StoredItem {
  const base = { itemId, runIndex: 1, turnIndex: 1, createdAt: "", providerItem: null };
  return { ...base, kind: "user", content: { text: "Hi" }, metadata: null };
}

function reminder(itemId: number, mode: Mode, mcpServers: string[] = []): StoredItem {
  const base = { itemId, runIndex: 1, turnIndex: 1, createdAt: "", providerItem: null };
  return { ...base, kind: "reminder", content: { text: "" }, metadata: { mode, mcpServers } };
}

const PLAN = "You're in Plan mode: you can read and run commands, but not change anything.";
const ASK = "You're in Ask mode: the user approves each change and command before it runs.";
const SERVERS = "Connected MCP servers: notes, crm. To use their tools, find them with search_tools.";

test("with no reminder in view, one says the mode, and the servers when there are any", () => {
  expect(buildReminder({ mode: "plan", mcpServers: [] }, [user(1)])).toEqual({
    kind: "reminder",
    content: { text: PLAN },
    metadata: { mode: "plan", mcpServers: [] },
  });

  expect(buildReminder({ mode: "plan", mcpServers: ["notes", "crm"] }, [user(1)])).toEqual({
    kind: "reminder",
    content: { text: `${PLAN}\n${SERVERS}` },
    metadata: { mode: "plan", mcpServers: ["notes", "crm"] },
  });
});

test("a reminder says only what changed since the latest one, which holds everything told so far", () => {
  const view = [user(1), reminder(2, "plan", ["notes", "crm"])];

  expect(buildReminder({ mode: "plan", mcpServers: ["notes", "crm"] }, view)).toBeNull();
  expect(buildReminder({ mode: "ask", mcpServers: ["notes", "crm"] }, view)).toEqual({
    kind: "reminder",
    content: { text: ASK },
    metadata: { mode: "ask", mcpServers: ["notes", "crm"] },
  });
  expect(buildReminder({ mode: "plan", mcpServers: ["crm", "notes"] }, view)).toMatchObject({
    content: { text: "Connected MCP servers: crm, notes. To use their tools, find them with search_tools." },
  });
  // Tool search turned off on a resume: the servers' tools are offered directly, so none are left to search.
  expect(buildReminder({ mode: "plan", mcpServers: [] }, view)).toMatchObject({
    content: { text: "No MCP servers can be searched for tools now." },
  });

  // Only the latest counts: an older reminder's mode was replaced.
  expect(buildReminder({ mode: "plan", mcpServers: [] }, [reminder(1, "ask"), reminder(2, "plan")])).toBeNull();
});

const prompt = { protegeVersion: "0.0.0-test", instructions: "", tools: [] };

function stored(itemId: number, body: ItemBody, turnIndex = 1): StoredItem {
  return { ...body, itemId, runIndex: 1, turnIndex, createdAt: "", providerItem: null };
}

const call: ItemBody = { kind: "tool_call", content: { name: "grep", arguments: "{}" }, metadata: { title: "Search", responseInfo: null } };
const answer: ItemBody = { kind: "assistant", content: { text: "OK" }, metadata: null };

function output(callItemId: number, text = "found"): Extract<ItemBody, { kind: "tool_output" }> {
  return { kind: "tool_output", callItemId, content: { output: text }, metadata: null };
}

function request(items: StoredItem[]): ModelRequest {
  return { prompt, items, cacheKey: "s1" };
}

const callModel = () => Promise.reject(new Error("no model call expected"));

test("the estimate counts the prompt and what the model reads, at four characters a token, plus each image", () => {
  const image = { mediaType: "image/png", data: "x".repeat(1_000_000) };
  const items = [
    stored(1, { kind: "user", content: { text: "b".repeat(100) }, metadata: null }),
    stored(2, call),
    stored(3, { ...output(2), content: { output: "c".repeat(200), image } }),
    stored(4, output(2, "d".repeat(5_001))),
  ];

  // 400 + "[]" + 100 + "grep{}" + 200 + 5,001 = 5,709 characters, then one image.
  const estimate = estimateRequestTokens({ ...request(items), prompt: { ...prompt, instructions: "a".repeat(400) } });
  expect(estimate).toBe(Math.ceil(5_709 / 4) + 3_000);
});

const info = { model: "test-model", tokens: null };

function summaryModel(response: Omit<ModelResponse, "info">) {
  const calls: ModelRequest[] = [];
  const call = async (request: ModelRequest): Promise<ModelResponse> => {
    calls.push(request);
    return { ...response, info };
  };
  return { calls, call };
}

const summaryReply = { items: [{ kind: "assistant" as const, content: { text: "Goal: fix the bug." }, providerItem: { api: "test", data: "" } }], stopReason: "done" as const };

/** An earlier message and a huge output, then the latest message and a response of two calls whose outputs the model
 *  hasn't read. About 125K tokens: over the test budget, under OpenAI's. */
const overBudget = [
  stored(1, { kind: "user", content: { text: "Find the bug" }, metadata: null }),
  stored(2, call),
  stored(3, output(2, "y".repeat(500_000))),
  stored(4, { kind: "user", content: { text: "Fix it" }, metadata: null }, 2),
  stored(5, call, 2),
  stored(6, call, 2),
  stored(7, output(5), 2),
  stored(8, output(6), 2),
];

test("after a compaction the model sees what it kept, then the summary, then everything since", () => {
  const items = sinceCompaction([
    stored(1, { kind: "user", content: { text: "Earlier" }, metadata: null }),
    stored(2, call),
    stored(3, output(2)),
    stored(4, { kind: "user", content: { text: "Now" }, metadata: null }),
    stored(5, call),
    stored(6, output(5)),
    stored(7, { kind: "compaction", content: { summary: "So far" }, metadata: { keep: [4], responseInfo: info, estimateBefore: 0 } }),
    stored(8, answer),
  ]);

  expect(items.map((item) => item.itemId)).toEqual([4, 7, 8]);
});

test("a request within the budget isn't compacted, and the same one over a lower budget is", async () => {
  // About 125K tokens: within 130K, over 100K.
  expect(await compactContext(request(overBudget), callModel, 130_000)).toBeNull();
  expect(await compactContext(request(overBudget), summaryModel(summaryReply).call, 100_000)).toMatchObject({ kind: "compaction" });
});

test("over the budget, the model summarizes and the compaction keeps only the latest user message", async () => {
  const model = summaryModel(summaryReply);
  const over = request(overBudget);
  const compaction = await compactContext(over, model.call, BUDGET);

  expect(model.calls).toEqual([{ ...over, summaryInstruction: SUMMARY_INSTRUCTION }]);
  expect(compaction).toEqual({
    kind: "compaction",
    content: { summary: "Earlier work in this conversation was summarized to save space.\nIf you found tools with search_tools, they were removed. Search again for any you need.\n\nGoal: fix the bug." },
    metadata: { keep: [4], responseInfo: info, estimateBefore: estimateRequestTokens(over) },
  });
});

test("a summary reply that calls a tool is a provider error, even with text", async () => {
  const toolCall = { kind: "tool_call" as const, content: { name: "read_file", arguments: "{}" }, providerItem: { api: "test", data: "" } };
  const preamble = summaryModel({ items: [{ ...summaryReply.items[0]!, content: { text: "Let me check the files first." } }, toolCall], stopReason: "done" });

  const failure = compactContext(request(overBudget), preamble.call, BUDGET);
  await expect(failure).rejects.toBeInstanceOf(ProviderError);
  await expect(failure).rejects.toMatchObject({ endReason: "provider_error" });
});

test("an empty or cut-off summary is a provider error, and nothing is compacted", async () => {
  const empty = summaryModel({ items: [], stopReason: "done" });
  const cut = summaryModel({ ...summaryReply, stopReason: "output_limit" });

  for (const model of [empty, cut]) {
    const failure = compactContext(request(overBudget), model.call, BUDGET);
    await expect(failure).rejects.toBeInstanceOf(ProviderError);
    await expect(failure).rejects.toMatchObject({ endReason: "provider_error" });
  }
});

test("what earlier searches added is read from the view: knowledge pages and tool names", () => {
  const view = [
    stored(1, { kind: "knowledge", content: { text: "Check the bank feed date" }, metadata: { summary: "s", pages: ["bank", "close"] } }),
    stored(2, { kind: "added_tools", content: { tools: [{ name: "post_entry", description: "", parameters: {} }] }, metadata: null }),
  ];

  expect(searchedFor(view)).toEqual({ pages: ["bank", "close"], tools: ["post_entry"] });
});

test("a search result is over Protege's limit past 50,000 characters, counting tools as the JSON the model reads", () => {
  const knowledge = (length: number): ItemBody => ({ kind: "knowledge", content: { text: "x".repeat(length) }, metadata: { summary: "", pages: [] } });
  const tool = { name: "t", description: "", parameters: {} };
  const toolsOf = (count: number): ItemBody => ({ kind: "added_tools", content: { tools: Array(count).fill(tool) }, metadata: null });

  expect(overSearchLimit(knowledge(MAX_KNOWLEDGE_CHARS))).toBe(false);
  expect(overSearchLimit(knowledge(MAX_KNOWLEDGE_CHARS + 1))).toBe(true);
  expect(overSearchLimit(toolsOf(1))).toBe(false);
  expect(JSON.stringify(Array(1300).fill(tool)).length).toBeGreaterThan(MAX_ADDED_TOOLS_CHARS);
  expect(overSearchLimit(toolsOf(1300))).toBe(true);
});

test("counting from the first, tools fit the limit as the JSON the model reads, stopping at the first that doesn't", () => {
  const tool = (name: string, size = 9_000) => ({ name, description: "d".repeat(size), parameters: {} });
  const tools = ["a", "b", "c", "d", "e", "f", "g"].map((name) => tool(name));
  const chars = (some: ToolDefinition[]) => JSON.stringify(some).length;

  const count = countToolsWithinLimit(tools);

  expect(count).toBe(5);
  expect(chars(tools.slice(0, count))).toBeLessThanOrEqual(MAX_ADDED_TOOLS_CHARS);
  expect(chars(tools.slice(0, count + 1))).toBeGreaterThan(MAX_ADDED_TOOLS_CHARS);

  // A small tool after one that doesn't fit is left out too, so the ones left out are always the last.
  expect(countToolsWithinLimit([tool("a"), tool("huge", MAX_ADDED_TOOLS_CHARS), tool("small", 10)])).toBe(1);
  expect(countToolsWithinLimit([])).toBe(0);
});

test("the task summary asks the same request with its own instruction, and gives back the text", async () => {
  const seen: ModelRequest[] = [];
  const callModel = async (request: ModelRequest) => {
    seen.push(request);
    return { items: [{ kind: "assistant" as const, content: { text: " Closing March's books. " }, providerItem: { api: "test", data: null } }], stopReason: "done" as const, info: { model: "m", tokens: null } };
  };
  const request = { prompt: { protegeVersion: "t", instructions: "", tools: [] }, items: [], cacheKey: "s" };

  expect(await taskSummary(request, callModel)).toBe("Closing March's books.");
  expect(seen).toEqual([{ ...request, summaryInstruction: TASK_SUMMARY_INSTRUCTION }]);
});
