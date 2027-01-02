import {
  APIConnectionTimeoutError,
  APIUserAbortError,
  AuthenticationError,
  BadRequestError,
  InternalServerError,
  RateLimitError,
} from "openai";
import type { Response } from "openai/resources/responses/responses";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { ItemBody, ProviderItem, SessionPrompt, StoredItem } from "../storage/index.ts";
import { createClassify, createModelAnswer, MAX_QUESTIONS } from "./classify.ts";
import { ProviderError, type ModelRequest, type ModelResponseItem } from "./index.ts";
import {
  buildClassifyBody,
  buildRequestBody,
  classifyError,
  createOpenAIAttempt,
  createOpenAIClassifyAttempt,
  readAnswerText,
  readResponse,
} from "./openai-responses.ts";

const prompt: SessionPrompt = {
  protegeVersion: "0.0.0-test",
  instructions: "Be helpful.",
  tools: [{ name: "grep", description: "Search", parameters: { type: "object", properties: {}, required: [], additionalProperties: false } }],
};

function item(itemId: number, body: ItemBody, providerItem: ProviderItem | null = null): StoredItem {
  return { ...body, itemId, runIndex: 1, turnIndex: 1, createdAt: "", providerItem };
}

const nativeCall = { type: "function_call", id: "fc_1", call_id: "call_1", name: "grep", arguments: "{}", status: "completed" };
const nativeReasoning = { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "opaque" };
const native = (data: object): ProviderItem => ({ api: "openai-responses", data });
const anthropic = (data: object): ProviderItem => ({ api: "anthropic-messages", data });
const call: ItemBody = { kind: "tool_call", content: { name: "grep", arguments: "{}" }, metadata: { title: "Search", responseInfo: null } };

function request(items: StoredItem[], summaryInstruction?: string): ModelRequest {
  return { prompt, items, cacheKey: "session-1", ...(summaryInstruction !== undefined && { summaryInstruction }) };
}

describe("the request", () => {
  test("is stateless and cached by session, with strict tools", () => {
    const body = buildRequestBody(request([item(1, { kind: "user", content: { text: "Hi" }, metadata: null })]));

    expect(body).toEqual({
      model: "gpt-6.2-sol",
      instructions: "Be helpful.",
      input: [{ role: "user", content: "Hi" }],
      tools: [{ type: "function", name: "grep", description: "Search", parameters: prompt.tools[0]?.parameters, strict: true }],
      tool_choice: "auto",
      stream: true,
      store: false,
      include: ["reasoning.encrypted_content"],
      prompt_cache_key: "session-1",
      reasoning: { effort: "medium" },
    });
  });

  test("replays the model's items, answers calls by call_id, sends Protege's text as developer messages and a summary as the user's", () => {
    const image = { mediaType: "image/png", data: "iVBORw0KGgo=" };
    const body = buildRequestBody(
      request([
        item(1, { kind: "user", content: { text: "Look" }, metadata: null }),
        item(2, { kind: "reminder", content: { text: "You're in Ask mode." }, metadata: { mode: "ask", mcpServers: [] } }),
        item(3, { kind: "reasoning", content: null, metadata: null }, native(nativeReasoning)),
        item(4, call, native(nativeCall)),
        item(5, { kind: "tool_output", callItemId: 4, content: { output: "logo.png", image }, metadata: null }),
        item(6, { kind: "compaction", content: { summary: "So far…" }, metadata: { keep: [1], responseInfo: { model: "m", tokens: null }, estimateBefore: 0 } }),
      ]),
    );

    expect(body.input).toEqual([
      { role: "user", content: "Look" },
      { role: "developer", content: "You're in Ask mode." },
      nativeReasoning,
      nativeCall,
      {
        type: "function_call_output",
        call_id: "call_1",
        output: [
          { type: "input_text", text: "logo.png" },
          { type: "input_image", image_url: "data:image/png;base64,iVBORw0KGgo=", detail: "auto" },
        ],
      },
      { role: "user", content: "So far…" },
    ]);
  });

  test("for a summary, sends the same request, tool choice included, and asks last", () => {
    const view = [item(1, { kind: "user", content: { text: "Hi" }, metadata: null })];
    const body = buildRequestBody(request(view, "Summarize."));

    expect(body.tools).toHaveLength(1);
    expect(body.tool_choice).toBe(buildRequestBody(request(view)).tool_choice);
    expect(body.input).toEqual([
      { role: "user", content: "Hi" },
      { role: "developer", content: "Summarize." },
    ]);
  });

  test("tools a search added go where they were added, leaving tools as it was; a search that added none sends nothing", () => {
    const added = (tools: SessionPrompt["tools"]) => item(3, { kind: "added_tools", content: { tools }, metadata: null });
    const ledger = { name: "post_entry", description: "Post a journal entry", parameters: { type: "object", properties: {}, required: [], additionalProperties: false } };
    const user = item(1, { kind: "user", content: { text: "Close March" }, metadata: null });
    const knowledge = item(2, { kind: "knowledge", content: { text: "No lessons from past sessions yet" }, metadata: { summary: "Close March", pages: ["bank"] } });

    const body = buildRequestBody(request([user, knowledge, added([ledger])]));

    expect(body.tools).toEqual(buildRequestBody(request([user])).tools);
    expect(body.input).toEqual([
      { role: "user", content: "Close March" },
      { role: "developer", content: "No lessons from past sessions yet" },
      { type: "additional_tools", role: "developer", tools: [{ type: "function", ...ledger, strict: true }] },
    ]);

    expect(buildRequestBody(request([user, added([])])).input).toEqual([{ role: "user", content: "Close March" }]);
  });

  test("the tools each of a reply's searches found follow that search's output", () => {
    const searched = (itemId: number) => item(itemId, { kind: "tool_call", content: { name: "search_tools", arguments: "{}" }, metadata: { title: "Search for tools", responseInfo: null } });
    const output = (itemId: number, callItemId: number) => item(itemId, { kind: "tool_output", callItemId, content: { output: "Found 1 tool" }, metadata: null });
    const added = (itemId: number, name: string) => item(itemId, { kind: "added_tools", content: { tools: [{ name, description: name, parameters: {} }] }, metadata: null });

    const body = buildRequestBody(request([searched(1), searched(2), output(3, 1), added(4, "a"), output(5, 2), added(6, "b")]));

    expect(body.input).toMatchObject([
      { type: "function_call" },
      { type: "function_call" },
      { type: "function_call_output" },
      { type: "additional_tools", tools: [{ name: "a" }] },
      { type: "function_call_output" },
      { type: "additional_tools", tools: [{ name: "b" }] },
    ]);
  });

  test("a tool that turns strict off, as MCP tools do, is sent with strict off", () => {
    const tool = { name: "mcp__notes__search", description: "Search the notes", parameters: { type: "object" }, strict: false };
    const body = buildRequestBody(
      request([item(1, { kind: "added_tools", content: { tools: [tool] }, metadata: null })]),
    );

    expect(body.input).toEqual([{ type: "additional_tools", role: "developer", tools: [{ type: "function", ...tool }] }]);
  });

  test("another API's items are rebuilt from Protege's content, beside this API's own", () => {
    const thinking = anthropic({ type: "thinking", thinking: "", signature: "sig" });
    const said = (itemId: number, text: string) => item(itemId, { kind: "assistant", content: { text }, metadata: null }, anthropic({ type: "text", text }));
    const thought = (itemId: number) => item(itemId, { kind: "reasoning", content: null, metadata: null }, thinking);
    const output = (itemId: number, callItemId: number) => item(itemId, { kind: "tool_output", callItemId, content: { output: "a.md:3" }, metadata: null });

    const body = buildRequestBody(
      request([
        item(1, { kind: "user", content: { text: "Look" }, metadata: null }),
        // A reply Anthropic gave before the switch.
        thought(2),
        said(3, "Checking."),
        item(4, { ...call, content: { name: "grep", arguments: '{"q":"a"}' } }, anthropic({ type: "tool_use", id: "toolu_1", name: "grep", input: { q: "a" } })),
        output(5, 4),
        item(6, { kind: "reminder", content: { text: "You're in Ask mode." }, metadata: { mode: "ask", mcpServers: [] } }),
        // One with nothing this API can read.
        thought(7),
        said(8, ""),
        item(9, { kind: "other", content: null, metadata: null }, anthropic({ type: "server_tool_use" })),
        item(10, { kind: "user", content: { text: "Go on" }, metadata: null }),
        // And this API's own, after the switch.
        item(11, { kind: "reasoning", content: null, metadata: null }, native(nativeReasoning)),
        item(12, call, native(nativeCall)),
        output(13, 12),
      ]),
    );

    expect(body.input).toEqual([
      { role: "user", content: "Look" },
      { role: "assistant", content: "Checking." },
      { type: "function_call", call_id: "call_protege_4", name: "grep", arguments: '{"q":"a"}' },
      { type: "function_call_output", call_id: "call_protege_4", output: "a.md:3" },
      { role: "developer", content: "You're in Ask mode." },
      { role: "user", content: "Go on" },
      nativeReasoning,
      nativeCall,
      { type: "function_call_output", call_id: "call_1", output: "a.md:3" },
    ]);
  });

  test("refuses an output without its call", () => {
    const orphan = item(2, { kind: "tool_output", callItemId: 99, content: { output: "x" }, metadata: null });

    expect(() => buildRequestBody(request([orphan]))).toThrow("has no call before it");
  });
});

/** A response with only the fields the adapter reads; the rest of the type is irrelevant here. */
function response(fields: Partial<Response>): Response {
  return {
    status: "completed",
    model: "gpt-6.2-sol-2026-11-01",
    output: [],
    error: null,
    incomplete_details: null,
    usage: {
      input_tokens: 1200,
      output_tokens: 80,
      total_tokens: 1280,
      input_tokens_details: { cached_tokens: 1024, cache_write_tokens: 0 },
      output_tokens_details: { reasoning_tokens: 40 },
    },
    ...fields,
  } as Response;
}

describe("the response", () => {
  test("becomes Protege items that keep their native form, with usage", () => {
    const message = {
      type: "message",
      id: "msg_1",
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text: "Found it.", annotations: [] }],
    };

    const read = readResponse(response({ output: [nativeReasoning, message, nativeCall] as Response["output"] }));

    expect(read).toEqual({
      items: [
        { kind: "reasoning", content: null, providerItem: native(nativeReasoning) },
        { kind: "assistant", content: { text: "Found it." }, providerItem: native(message) },
        { kind: "tool_call", content: { name: "grep", arguments: "{}" }, providerItem: native(nativeCall) },
      ],
      stopReason: "done",
      info: { model: "gpt-6.2-sol-2026-11-01", tokens: { input: 1200, output: 80, cached: 1024 } },
    });
  });

  test("an item Protege doesn't read is kept as other", () => {
    const search = { type: "web_search_call", id: "ws_1", status: "completed" };
    const read = readResponse(response({ output: [search] as Response["output"] }));

    expect(read.items).toEqual([{ kind: "other", content: null, providerItem: native(search) }]);
  });

  test("an incomplete response says why it stopped", () => {
    const incomplete = (reason: "max_output_tokens" | "content_filter") =>
      readResponse(response({ status: "incomplete", incomplete_details: { reason } })).stopReason;

    expect(incomplete("max_output_tokens")).toBe("output_limit");
    expect(incomplete("content_filter")).toBe("content_filtered");
  });

  test("a failed response is a provider error, retryable when the provider was busy", () => {
    const failed = (code: "server_error" | "invalid_prompt") => () =>
      readResponse(response({ status: "failed", error: { code, message: "no" } }));

    expect(failed("server_error")).toThrow(expect.objectContaining({ endReason: "provider_unavailable" }));
    expect(failed("invalid_prompt")).toThrow(expect.objectContaining({ endReason: "provider_error" }));
  });
});

/** Serves each call the given server-sent events, then ends the stream: closed, as the API would, or dropped, as a
 *  lost connection is. Stubbed before the attempt is made, since the client picks up fetch when it's created. */
function serve(events: object[], then: "close" | "drop" = "close") {
  vi.stubGlobal("fetch", async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const event of events) {
          controller.enqueue(new TextEncoder().encode(`event: ${(event as { type: string }).type}\ndata: ${JSON.stringify(event)}\n\n`));
        }

        if (then === "close") controller.close();
        else controller.error(new TypeError("terminated"));
      },
    });

    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
  });
}

describe("the stream", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const ask = request([item(1, { kind: "user", content: { text: "Hi" }, metadata: null })]);
  const message = { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Hi.", annotations: [] }] };
  const started = { type: "response.created", sequence_number: 0, response: response({ status: "in_progress" }) };

  test("is read whole from its last event, the response exactly as the API sent it", async () => {
    const output = [message, nativeCall] as Response["output"];
    serve([started, { type: "response.completed", sequence_number: 1, response: response({ output }) }]);

    const read = await createOpenAIAttempt("key")(ask, new AbortController().signal);

    expect(read.stopReason).toBe("done");
    expect(read.items.map((reply) => reply.providerItem)).toEqual([native(message), native(nativeCall)]);
  });

  test("one that closes or drops before the response finishes is retryable", async () => {
    for (const events of [[], [started]]) {
      for (const then of ["close", "drop"] as const) {
        serve(events, then);
        await expect(createOpenAIAttempt("key")(ask, new AbortController().signal)).rejects.toMatchObject({ endReason: "provider_unavailable" });
      }
    }
  });

  test("an error partway through is classified, retryable when the provider was busy", async () => {
    const failing = (code: string) => {
      serve([started, { type: "error", sequence_number: 1, code, message: "no", param: null }]);
      return createOpenAIAttempt("key")(ask, new AbortController().signal);
    };

    await expect(failing("server_error")).rejects.toMatchObject({ endReason: "provider_unavailable" });
    await expect(failing("invalid_prompt")).rejects.toMatchObject({ endReason: "provider_error" });
  });

});

describe("classify", () => {
  const schema = { type: "object", properties: { q1: { type: "number" } }, required: ["q1"], additionalProperties: false };
  const answer = (part: object) => [{ type: "message", id: "msg_1", role: "assistant", status: "completed", content: [part] }] as Response["output"];

  test("asks the cheapest model, without reasoning, for an answer matching the schema exactly", () => {
    expect(buildClassifyBody({ instructions: "Estimate.", input: "<context>c</context>", schema })).toEqual({
      model: "gpt-6-luna",
      instructions: "Estimate.",
      input: [{ role: "user", content: "<context>c</context>" }],
      text: { format: { type: "json_schema", name: "answers", schema, strict: true } },
      stream: true,
      store: false,
      reasoning: { effort: "none" },
    });
  });

  test("reads a finished answer's text", () => {
    const output = [nativeReasoning, ...answer({ type: "output_text", text: '{"q1": 0.9}', annotations: [] })] as Response["output"];
    expect(readAnswerText(response({ output }))).toBe('{"q1": 0.9}');
  });

  test("an answer refused, cut off or failed has nothing to read; a busy failure is still retryable", () => {
    const refused = response({ output: answer({ type: "refusal", refusal: "I can't help with that." }) });
    const cutOff = response({ status: "incomplete", incomplete_details: { reason: "max_output_tokens" } });
    const busy = response({ status: "failed", error: { code: "server_error", message: "down" } });

    expect(() => readAnswerText(refused)).toThrow(expect.objectContaining({ endReason: "provider_error" }));
    expect(() => readAnswerText(cutOff)).toThrow(expect.objectContaining({ endReason: "provider_error" }));
    expect(() => readAnswerText(busy)).toThrow(expect.objectContaining({ endReason: "provider_unavailable" }));
  });
});

describe("errors", () => {
  const headers = new Headers();

  test.each([
    ["a rate limit", new RateLimitError(429, {}, "slow down", headers), "provider_unavailable"],
    ["a server error", new InternalServerError(503, {}, "down", headers), "provider_unavailable"],
    ["a timeout", new APIConnectionTimeoutError(), "provider_unavailable"],
    ["too much context", new BadRequestError(400, { code: "context_length_exceeded" }, "too long", headers), "context_limit"],
    ["another bad request", new BadRequestError(400, { code: "invalid_value" }, "bad", headers), "provider_error"],
    ["a bad key", new AuthenticationError(401, {}, "bad key", headers), "provider_error"],
    ["an exhausted quota, which waiting won't lift", new RateLimitError(429, { type: "insufficient_quota", code: "insufficient_quota" }, "quota", headers), "provider_error"],
    ["a spent credit balance", new RateLimitError(429, { code: "credit_balance_exhausted" }, "no credit", headers), "provider_error"],
    ["a connection dropped mid-stream, as fetch's own error", new TypeError("terminated"), "provider_unavailable"],
  ])("%s becomes %s", (_label, error, endReason) => {
    expect(classifyError(error)).toMatchObject({ endReason });
    expect(classifyError(error)).toBeInstanceOf(ProviderError);
  });

  test("a busy provider's retry-after-ms is the retry hint; a missing or garbled one is none", () => {
    const hint = (value?: string) => {
      const error = new RateLimitError(429, {}, "slow down", new Headers(value === undefined ? {} : { "retry-after-ms": value }));
      return (classifyError(error) as ProviderError).retryAfterMs;
    };

    expect(hint("2500")).toBe(2500);
    expect(hint()).toBeUndefined();
    expect(hint("soon")).toBeUndefined();
  });

  test("a cancel and a bug pass through unchanged", () => {
    const abort = new APIUserAbortError();
    const bug = new TypeError("Cannot read properties of undefined");

    expect(classifyError(abort)).toBe(abort);
    expect(classifyError(bug)).toBe(bug);
  });
});

/** A response item as session saves it; the adapter never reads the metadata. */
function saved(reply: ModelResponseItem): ItemBody {
  switch (reply.kind) {
    case "assistant":
      return { kind: "assistant", content: reply.content, metadata: null };
    case "tool_call":
      return { kind: "tool_call", content: reply.content, metadata: { title: reply.content.name, responseInfo: null } };
    case "reasoning":
    case "other":
      return { kind: reply.kind, content: null, metadata: null };
  }
}

// Real calls cost tokens, so these run only when asked for, with a key: PROTEGE_SMOKE=1 OPENAI_API_KEY=… npx vitest
// run src/provider. A key alone isn't enough, since many shells export OPENAI_API_KEY for other tools.
const apiKey = process.env["PROTEGE_SMOKE"] === "1" ? process.env["OPENAI_API_KEY"] : undefined;

test.skipIf(!apiKey)("smoke: a tool call round trip works statelessly against the real API", { timeout: 300_000 }, async () => {
  const attempt = createOpenAIAttempt(apiKey ?? "");
  const { signal } = new AbortController();
  const tools = [{ name: "get_weather", description: "Today's weather in a city", parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"], additionalProperties: false } }];
  const smokePrompt = { protegeVersion: "smoke", instructions: "Use tools when they help.", tools };
  const ask = item(1, { kind: "user", content: { text: "What's the weather in Paris? Use the tool." }, metadata: null });

  const first = await attempt({ prompt: smokePrompt, items: [ask], cacheKey: "smoke" }, signal);
  const calls = first.items.filter((reply) => reply.kind === "tool_call");
  expect(first.stopReason).toBe("done");
  expect(calls.length).toBeGreaterThan(0);

  // Replay the reply as session would have saved it, answer each call, and expect the model to reply in text.
  const replayed = first.items.map((reply, index) => item(2 + index, saved(reply), reply.providerItem));
  const outputs = replayed
    .filter((reply) => reply.kind === "tool_call")
    .map((reply, index) => item(100 + index, { kind: "tool_output", callItemId: reply.itemId, content: { output: "Sunny, 21°C" }, metadata: null }));

  const second = await attempt({ prompt: smokePrompt, items: [ask, ...replayed, ...outputs], cacheKey: "smoke" }, signal);
  expect(second.items.some((reply) => reply.kind === "assistant" && reply.content.text.length > 0)).toBe(true);
});

test.skipIf(!apiKey)("smoke: a conversation Anthropic started, stopped mid-call, goes on", { timeout: 300_000 }, async () => {
  const attempt = createOpenAIAttempt(apiKey ?? "");
  const { signal } = new AbortController();
  const weather = { name: "get_weather", description: "Today's weather in a city", parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"], additionalProperties: false } };

  const reply = await attempt(
    {
      prompt: { protegeVersion: "smoke", instructions: "Use tools when they help.", tools: [weather] },
      items: [
        item(1, { kind: "user", content: { text: "What's the weather in Paris? Use the tool." }, metadata: null }),
        item(2, { kind: "reasoning", content: null, metadata: null }, anthropic({ type: "thinking", thinking: "", signature: "sig" })),
        item(3, { kind: "tool_call", content: { name: "get_weather", arguments: '{"city":"Paris"}' }, metadata: { title: "Weather", responseInfo: null } }, anthropic({ type: "tool_use", id: "toolu_1", name: "get_weather", input: { city: "Paris" } })),
        // As session saves a run stopped before its call ran.
        item(4, { kind: "tool_output", callItemId: 3, content: { output: "Not run: the run stopped before this tool call started." }, metadata: { error: "cancelled" } }),
        item(5, { kind: "stopped", content: { text: "The user stopped this run." }, metadata: { endReason: "cancelled" } }),
        item(6, { kind: "user", content: { text: "Go on: what's the weather?" }, metadata: null }),
      ],
      cacheKey: "smoke-foreign",
    },
    signal,
  );

  // The call never ran, so the model may make it again or answer; either way the request was taken.
  expect(reply.stopReason).toBe("done");
  expect(reply.items.some((answer) => answer.kind === "tool_call" || (answer.kind === "assistant" && answer.content.text.length > 0))).toBe(true);
});

test.skipIf(!apiKey)("smoke: a tool added partway through the conversation can be called", { timeout: 300_000 }, async () => {
  const attempt = createOpenAIAttempt(apiKey ?? "");
  const { signal } = new AbortController();
  const smokePrompt = { protegeVersion: "smoke", instructions: "Use tools when they help.", tools: [] };
  const weather = { name: "get_weather", description: "Today's weather in a city", parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"], additionalProperties: false } };

  const reply = await attempt(
    {
      prompt: smokePrompt,
      items: [
        item(1, { kind: "user", content: { text: "What's the weather in Paris? Use the tool." }, metadata: null }),
        item(2, { kind: "added_tools", content: { tools: [weather] }, metadata: null }),
      ],
      cacheKey: "smoke-added",
    },
    signal,
  );

  expect(reply.items.some((answer) => answer.kind === "tool_call" && answer.content.name === "get_weather")).toBe(true);
});

test.skipIf(!apiKey)("smoke: a tool a search found, added after the search's output, can be called", { timeout: 300_000 }, async () => {
  const attempt = createOpenAIAttempt(apiKey ?? "");
  const { signal } = new AbortController();
  const search = { name: "search_tools", description: "Finds tools for a task", parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"], additionalProperties: false } };
  const smokePrompt = { protegeVersion: "smoke", instructions: "Use tools when they help.", tools: [search] };
  const weather = { name: "get_weather", description: "Today's weather in a city", parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"], additionalProperties: false } };

  // As session saves a search: the call, its output, then the tools it found.
  const reply = await attempt(
    {
      prompt: smokePrompt,
      items: [
        item(1, { kind: "user", content: { text: "What's the weather in Paris? Search for a tool that can tell." }, metadata: null }),
        item(2, { kind: "tool_call", content: { name: "search_tools", arguments: '{"query":"weather in a city"}' }, metadata: { title: "Search for tools", responseInfo: null } }),
        item(3, { kind: "tool_output", callItemId: 2, content: { output: "Found 1 tool: get_weather. It's available now." }, metadata: null }),
        item(4, { kind: "added_tools", content: { tools: [weather] }, metadata: null }),
      ],
      cacheKey: "smoke-searched",
    },
    signal,
  );

  expect(reply.items.some((answer) => answer.kind === "tool_call" && answer.content.name === "get_weather")).toBe(true);
});

test.skipIf(!apiKey)("smoke: tools two searches in one reply found, each added between the outputs, can be called", { timeout: 300_000 }, async () => {
  const attempt = createOpenAIAttempt(apiKey ?? "");
  const { signal } = new AbortController();
  const params = (field: string) => ({ type: "object", properties: { [field]: { type: "string" } }, required: [field], additionalProperties: false });
  const search = { name: "search_tools", description: "Finds tools for a task", parameters: params("query") };
  const weather = { name: "get_weather", description: "Today's weather in a city", parameters: params("city") };
  const time = { name: "get_time", description: "The time now in a city", parameters: params("city") };
  const searched = (itemId: number, query: string) =>
    item(itemId, { kind: "tool_call", content: { name: "search_tools", arguments: JSON.stringify({ query }) }, metadata: { title: "Search for tools", responseInfo: null } });

  const reply = await attempt(
    {
      prompt: { protegeVersion: "smoke", instructions: "Use tools when they help.", tools: [search] },
      items: [
        item(1, { kind: "user", content: { text: "What's the weather in Paris, and what time is it there? Search for tools that can tell, then call both." }, metadata: null }),
        searched(2, "weather in a city"),
        searched(3, "time in a city"),
        item(4, { kind: "tool_output", callItemId: 2, content: { output: "Found 1 tool: get_weather. It's available now." }, metadata: null }),
        item(5, { kind: "added_tools", content: { tools: [weather] }, metadata: null }),
        item(6, { kind: "tool_output", callItemId: 3, content: { output: "Found 1 tool: get_time. It's available now." }, metadata: null }),
        item(7, { kind: "added_tools", content: { tools: [time] }, metadata: null }),
      ],
      cacheKey: "smoke-searched-twice",
    },
    signal,
  );

  const called = reply.items.flatMap((answer) => (answer.kind === "tool_call" ? [answer.content.name] : []));
  expect(called.some((name) => name === "get_weather" || name === "get_time")).toBe(true);
});

const relevance = {
  context: "Reconcile the March bank feed against the general ledger",
  questions: ["Is this about matching bank transactions to accounting records?", "Is this about baking sourdough bread?"],
};

test.skipIf(!apiKey)("smoke: classify scores a relevant question high and an irrelevant one low", { timeout: 120_000 }, async () => {
  const [relevant, irrelevant] = await createClassify(createModelAnswer(createOpenAIClassifyAttempt(apiKey ?? "")))(relevance, new AbortController().signal, () => {});

  expect(relevant).toBeGreaterThan(0.5);
  expect(irrelevant).toBeLessThan(0.5);
});

// The schema then has 400 properties: both APIs limit how complex a schema may be.
test.skipIf(!apiKey)("smoke: classify answers as many questions as it takes at once", { timeout: 300_000 }, async () => {
  const questions = Array.from({ length: MAX_QUESTIONS }, (_, index) => `Is ${index + 1} an even number?`);
  const answers = await createClassify(createModelAnswer(createOpenAIClassifyAttempt(apiKey ?? "")))({ context: "Numbers", questions }, new AbortController().signal, () => {});

  expect(answers).toHaveLength(MAX_QUESTIONS);
});
