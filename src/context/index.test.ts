import { expect, test } from "vitest";
import type { Mode } from "../protocol/index.ts";
import { SUMMARY_INSTRUCTION, TASK_SUMMARY_INSTRUCTION } from "../prompts/index.ts";
import { ProviderError, type ModelRequest, type ModelRequestItem, type ModelResponse } from "../provider/index.ts";
import type { ItemBody, StoredItem, ToolDefinition } from "../storage/index.ts";
import {
  buildModelRequestItems,
  buildReminder,
  capToolOutput,
  countToolsWithinLimit,
  estimateRequestTokens,
  latestToolsWithinLimit,
  MAX_ADDED_TOOLS_CHARS,
  MAX_KNOWLEDGE_CHARS,
  MAX_TOOL_OUTPUT_CHARS,
  overSearchLimit,
  searchedFor,
  shrinkContext,
  taskSummary,
} from "./index.ts";

/** The provider's limits in these tests: deliberately not OpenAI's 30 minutes and 200K tokens, so context can't be
 *  using figures of its own. */
const RETENTION_MS = 10 * 60_000;
const LIMITS = { cacheRetentionMs: RETENTION_MS, compactAboveTokens: 100_000 };

test("an output within the limit passes through with a token estimate", () => {
  expect(capToolOutput("12345678", 7, "error")).toEqual({ output: "12345678", tokens: 2, cut: false });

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

function user(itemId: number): ModelRequestItem {
  const base = { itemId, runIndex: 1, turnIndex: 1, createdAt: "", providerItem: null, cleared: false };
  return { ...base, kind: "user", content: { text: "Hi" }, metadata: null };
}

function reminder(itemId: number, mode: Mode): ModelRequestItem {
  const base = { itemId, runIndex: 1, turnIndex: 1, createdAt: "", providerItem: null, cleared: false };
  return { ...base, kind: "reminder", content: { text: "" }, metadata: { mode, tasks: [] } };
}

test("a reminder is added when the view has none, or its latest one shows another mode", () => {
  const tasks = [{ task: "Read the report", status: "completed" as const }];

  expect(buildReminder({ mode: "plan", tasks, view: [user(1)] })).toEqual({
    kind: "reminder",
    content: {
      text:
        "You're in Plan mode: you can read and run commands, but not change anything.\n" +
        "\nYour tasks:\n- Read the report (completed)",
    },
    metadata: { mode: "plan", tasks },
  });

  expect(buildReminder({ mode: "ask", tasks, view: [user(1), reminder(2, "ask")] })).toBeNull();
  expect(buildReminder({ mode: "ask", tasks: [], view: [reminder(1, "ask"), reminder(2, "auto")] })).toMatchObject({
    metadata: { mode: "ask" },
  });
  expect(buildReminder({ mode: "auto", tasks: [], view: [reminder(1, "ask"), reminder(2, "auto")] })).toBeNull();
});

const start = Date.parse("2026-12-01T09:00:00.000Z");
const prompt = { protegeVersion: "0.0.0-test", instructions: "", tools: [] };

function stored(itemId: number, body: ItemBody, minute = 0, turnIndex = 1): StoredItem {
  const createdAt = new Date(start + minute * 60_000).toISOString();
  return { ...body, itemId, runIndex: 1, turnIndex, createdAt, providerItem: null };
}

const call: ItemBody = { kind: "tool_call", content: { name: "grep", arguments: "{}" }, metadata: { title: "Search", responseInfo: null } };
const answer: ItemBody = { kind: "assistant", content: { text: "OK" }, metadata: null };

function output(callItemId: number, text = "found"): Extract<ItemBody, { kind: "tool_output" }> {
  return { kind: "tool_output", callItemId, content: { output: text }, metadata: null };
}

function request(items: StoredItem[]): ModelRequest {
  return { prompt, items: buildModelRequestItems(items), cacheKey: "s1" };
}

const callModel = () => Promise.reject(new Error("no model call expected"));

/** Five calls the model has read the outputs of, then a sixth it hasn't. Its last response is at minute 1. */
const history = [
  stored(1, { kind: "user", content: { text: "Look around" }, metadata: null }),
  ...[2, 4, 6, 8, 10].flatMap((id) => [stored(id, call), stored(id + 1, output(id))]),
  stored(12, call, 1),
  stored(13, output(12)),
];

test("a clear blanks the outputs it lists, and keeps their calls", () => {
  const image = { mediaType: "image/png", data: "iVBORw0KGgo=" };
  const items = buildModelRequestItems([
    stored(1, call),
    stored(2, { ...output(1), content: { output: "a logo", image } }),
    stored(3, { kind: "clear", content: { text: "Cleared" }, metadata: { cleared: [2], trigger: "cache_cold", estimateBefore: 9 } }),
  ]);

  expect(items.map((item) => item.cleared)).toEqual([false, true, false]);
  expect(items[1]).toMatchObject({ kind: "tool_output", callItemId: 1, content: { output: "Item cleared." } });
  expect(items[1]?.content).not.toHaveProperty("image");
});

test("the estimate counts the prompt and what the model reads, at four characters a token, plus each image", () => {
  const image = { mediaType: "image/png", data: "x".repeat(1_000_000) };
  const items = [
    stored(1, { kind: "user", content: { text: "b".repeat(100) }, metadata: null }),
    stored(2, call),
    stored(3, { ...output(2), content: { output: "c".repeat(200), image } }),
    stored(4, output(2, "d".repeat(5_000))),
    stored(5, { kind: "clear", content: { text: "" }, metadata: { cleared: [4], trigger: "cache_cold", estimateBefore: 0 } }),
  ];

  // 400 + "[]" + 100 + "grep{}" + 200 + "Item cleared." = 721 characters, then one image.
  const estimate = estimateRequestTokens({ ...request(items), prompt: { ...prompt, instructions: "a".repeat(400) } });
  expect(estimate).toBe(Math.ceil(721 / 4) + 1_500);
});

test("while the cache is warm nothing is cleared", async () => {
  const lastResponse = start + 60_000;

  expect(await shrinkContext(request(history), callModel, lastResponse + RETENTION_MS, LIMITS)).toBeNull();
  expect(await shrinkContext(request(history.slice(0, 1)), callModel, lastResponse + 10 * RETENTION_MS, LIMITS)).toBeNull();
});

test("once the cache is cold, read outputs are cleared except the latest three; unread ones stay", async () => {
  const cold = start + 60_000 + RETENTION_MS + 1;
  const clear = await shrinkContext(request(history), callModel, cold, LIMITS);

  expect(clear).toEqual({
    kind: "clear",
    content: { text: "Older tool outputs were cleared to save space; their calls remain. Run a tool again if you need its output." },
    metadata: { cleared: [3, 5], trigger: "cache_cold", estimateBefore: estimateRequestTokens(request(history)) },
  });
});

test("a later clear lists only outputs no earlier clear did, and nothing new means no clear", async () => {
  const first = stored(14, { kind: "clear", content: { text: "" }, metadata: { cleared: [3, 5], trigger: "cache_cold", estimateBefore: 0 } });
  const later = [...history, first, stored(15, answer, 40)];
  const coldAgain = start + 40 * 60_000 + RETENTION_MS + 1;

  expect(await shrinkContext(request(later), callModel, coldAgain, LIMITS)).toMatchObject({ metadata: { cleared: [7] } });

  const second = stored(16, { kind: "clear", content: { text: "" }, metadata: { cleared: [7], trigger: "cache_cold", estimateBefore: 0 } });
  const latest = [...later, second, stored(17, answer, 80)];
  expect(await shrinkContext(request(latest), callModel, start + 80 * 60_000 + RETENTION_MS + 1, LIMITS)).toBeNull();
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
  stored(4, { kind: "user", content: { text: "Fix it" }, metadata: null }, 1, 2),
  stored(5, call, 1, 2),
  stored(6, call, 1, 2),
  stored(7, output(5), 1, 2),
  stored(8, output(6), 1, 2),
];

test("after a compaction the model sees what it kept, then the summary, then everything since", () => {
  const items = buildModelRequestItems([
    stored(1, { kind: "user", content: { text: "Earlier" }, metadata: null }),
    stored(2, call),
    stored(3, output(2)),
    stored(4, { kind: "clear", content: { text: "" }, metadata: { cleared: [3], trigger: "cache_cold", estimateBefore: 0 } }),
    stored(5, { kind: "user", content: { text: "Now" }, metadata: null }),
    stored(6, call),
    stored(7, output(6)),
    stored(8, { kind: "compaction", content: { summary: "So far" }, metadata: { keep: [5], responseInfo: info, trigger: "near_limit", estimateBefore: 0 } }),
    stored(9, answer),
  ]);

  expect(items.map((item) => item.itemId)).toEqual([5, 8, 9]);
  expect(items.every((item) => !item.cleared)).toBe(true);
});

test("over the budget, the model summarizes and the compaction keeps only the latest user message", async () => {
  const model = summaryModel(summaryReply);
  const over = request(overBudget);

  // Compacting comes first, even with the cache cold.
  const compaction = await shrinkContext(over, model.call, start + 10 * RETENTION_MS, LIMITS);

  expect(model.calls).toEqual([{ ...over, summaryInstruction: SUMMARY_INSTRUCTION }]);
  expect(compaction).toEqual({
    kind: "compaction",
    content: { summary: "Earlier work in this conversation was summarized to save space:\n\nGoal: fix the bug." },
    metadata: { keep: [4], responseInfo: info, trigger: "near_limit", estimateBefore: estimateRequestTokens(over) },
  });
});

test("an empty or cut-off summary is a provider error, and nothing is compacted", async () => {
  const empty = summaryModel({ items: [], stopReason: "done" });
  const cut = summaryModel({ ...summaryReply, stopReason: "output_limit" });

  for (const model of [empty, cut]) {
    const failure = shrinkContext(request(overBudget), model.call, start, LIMITS);
    await expect(failure).rejects.toBeInstanceOf(ProviderError);
    await expect(failure).rejects.toMatchObject({ endReason: "provider_error" });
  }
});

test("what earlier searches added is read from the view: knowledge text and tool names", () => {
  const view = [
    { ...stored(1, { kind: "knowledge", content: { text: "Check the bank feed date" }, metadata: { summary: "s" } }), cleared: false },
    { ...stored(2, { kind: "added_tools", content: { tools: [{ name: "post_entry", description: "", parameters: {} }] }, metadata: { summary: "s" } }), cleared: false },
  ] as ModelRequestItem[];

  expect(searchedFor(view)).toEqual({ knowledge: ["Check the bank feed date"], tools: ["post_entry"] });
});

test("a search result is over its limit past 50,000 characters, counting tools as the JSON the model reads", () => {
  const knowledge = (length: number): ItemBody => ({ kind: "knowledge", content: { text: "x".repeat(length) }, metadata: { summary: "" } });
  const tool = { name: "t", description: "", parameters: {} };
  const toolsOf = (count: number): ItemBody => ({ kind: "added_tools", content: { tools: Array(count).fill(tool) }, metadata: { summary: "" } });

  expect(overSearchLimit(knowledge(MAX_KNOWLEDGE_CHARS))).toBe(false);
  expect(overSearchLimit(knowledge(MAX_KNOWLEDGE_CHARS + 1))).toBe(true);
  expect(overSearchLimit(toolsOf(1))).toBe(false);
  expect(JSON.stringify(Array(1300).fill(tool)).length).toBeGreaterThan(MAX_ADDED_TOOLS_CHARS);
  expect(overSearchLimit(toolsOf(1300))).toBe(true);
});

test("tools gathered over several searches keep the latest that fit one search's limit, in order", () => {
  const tool = (name: string) => ({ name, description: "d".repeat(9_000), parameters: {} });
  const tools = ["a", "b", "c", "d", "e", "f", "g"].map(tool);

  const kept = latestToolsWithinLimit(tools);

  expect(kept.map((found) => found.name)).toEqual(["c", "d", "e", "f", "g"]);
  expect(overSearchLimit({ kind: "added_tools", content: { tools: kept }, metadata: { summary: null } })).toBe(false);
  expect(overSearchLimit({ kind: "added_tools", content: { tools: tools.slice(1) }, metadata: { summary: null } })).toBe(true);
  expect(latestToolsWithinLimit(tools.slice(5))).toEqual(tools.slice(5));
  expect(latestToolsWithinLimit([])).toEqual([]);
});

test("counting from the first, tools fit one search's limit, stopping at the first that doesn't", () => {
  const tool = (name: string, size = 9_000) => ({ name, description: "d".repeat(size), parameters: {} });
  const tools = ["a", "b", "c", "d", "e", "f", "g"].map((name) => tool(name));
  const added = (some: ToolDefinition[]): ItemBody => ({ kind: "added_tools", content: { tools: some }, metadata: { summary: null } });

  const count = countToolsWithinLimit(tools);

  expect(count).toBe(5);
  expect(overSearchLimit(added(tools.slice(0, count)))).toBe(false);
  expect(overSearchLimit(added(tools.slice(0, count + 1)))).toBe(true);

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
