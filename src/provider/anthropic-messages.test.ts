import {
  AnthropicError,
  APIConnectionTimeoutError,
  APIError,
  APIUserAbortError,
  AuthenticationError,
  BadRequestError,
  OverloadedError,
  RateLimitError,
} from "@anthropic-ai/sdk";
import type { BetaMessage } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import type { Message } from "@anthropic-ai/sdk/resources/messages/messages";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { ItemBody, ProviderItem, SessionPrompt, StoredItem, ToolDefinition } from "../storage/index.ts";
import { listBuiltInTools } from "../tools/index.ts";
import { createClassify, createModelAnswer, MAX_QUESTIONS } from "./classify.ts";
import { ProviderError, type ModelRequest, type ModelResponseItem } from "./index.ts";
import {
  buildClassifyBody,
  buildRequestBody,
  classifyError,
  createAnthropicAttempt,
  createAnthropicClassifyAttempt,
  readAnswerText,
  readResponse,
} from "./anthropic-messages.ts";

const grep = { name: "grep", description: "Search", parameters: { type: "object", properties: {}, required: [], additionalProperties: false } };
const prompt: SessionPrompt = { protegeVersion: "0.0.0-test", instructions: "Be helpful.", tools: [grep] };

function item(itemId: number, body: ItemBody, providerItem: ProviderItem | null = null): StoredItem {
  return { ...body, itemId, runIndex: 1, turnIndex: 1, createdAt: "", providerItem };
}

const native = (data: object): ProviderItem => ({ api: "anthropic-messages", data });
const openai = (data: object): ProviderItem => ({ api: "openai-responses", data });
const thinking = { type: "thinking", thinking: "", signature: "sig" };
const toolUse = { type: "tool_use", id: "toolu_1", name: "grep", input: {} };
const said = { type: "text", text: "Found it.", citations: null };

const user = (itemId: number, text: string) => item(itemId, { kind: "user", content: { text }, metadata: null });
const reminder = (itemId: number, text = "You're in Ask mode.") => item(itemId, { kind: "reminder", content: { text }, metadata: { mode: "ask", mcpServers: [] } });
const knowledge = (itemId: number) => item(itemId, { kind: "knowledge", content: { text: "Check the feed date." }, metadata: { summary: "s", pages: ["bank"] } });
const added = (itemId: number) => item(itemId, { kind: "added_tools", content: { tools: [grep] }, metadata: null });
const stopped = (itemId: number) => item(itemId, { kind: "stopped", content: { text: "The user stopped this run." }, metadata: { endReason: "cancelled" } });
const reasoning = (itemId: number) => item(itemId, { kind: "reasoning", content: null, metadata: null }, native(thinking));
const call = (itemId: number) => item(itemId, { kind: "tool_call", content: { name: "grep", arguments: "{}" }, metadata: { title: "Search", responseInfo: null } }, native(toolUse));
const output = (itemId: number, callItemId: number, text = "a.md:3") =>
  item(itemId, { kind: "tool_output", callItemId, content: { output: text }, metadata: null });

function request(items: StoredItem[], summaryInstruction?: string): ModelRequest {
  return { prompt, items, cacheKey: "session-1", ...(summaryInstruction !== undefined && { summaryInstruction }) };
}

const addition = { type: "tool_addition", tool: { type: "tool_definition", definition: { name: "grep", description: "Search", input_schema: grep.parameters, strict: true } } };

describe("the request", () => {
  test("streams a stateless request with adaptive thinking that drops what no longer matches, an hour's cache and strict tools", () => {
    const body = buildRequestBody(request([user(1, "Hi")]));

    expect(body).toEqual({
      model: "claude-sonnet-5-5",
      max_tokens: 128_000,
      system: "Be helpful.",
      tools: [{ name: "grep", description: "Search", input_schema: grep.parameters, strict: true }],
      messages: [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
      thinking: { type: "adaptive", block_binding: { prefix_mismatch_behavior: "drop_block" } },
      output_config: { effort: "medium" },
      cache_control: { type: "ephemeral", ttl: "1h" },
      betas: ["inline-tools-2026-09-15", "thinking-binding-controls-2026-08-01"],
    });
  });

  test("a strict tool's limits that strict mode can't take move into descriptions; a server's tool goes as it came", () => {
    const limited = (name: string, strict?: boolean): ToolDefinition => ({
      name,
      description: "Wait",
      parameters: { type: "object", properties: { seconds: { type: "integer", minimum: 1, maximum: 600 } }, required: ["seconds"], additionalProperties: false },
      ...(strict !== undefined && { strict }),
    });
    const body = buildRequestBody({ ...request([user(1, "Hi")]), prompt: { ...prompt, tools: [limited("wait"), limited("server_wait", false)] } });

    expect(body.tools).toEqual([
      {
        name: "wait",
        description: "Wait",
        input_schema: {
          type: "object",
          properties: { seconds: { type: "integer", description: "{minimum: 1, maximum: 600}" } },
          required: ["seconds"],
          additionalProperties: false,
        },
        strict: true,
      },
      { name: "server_wait", description: "Wait", input_schema: limited("server_wait").parameters, strict: false },
    ]);
  });

  test("between replies, the user's side goes first and Protege's notes after it, as one system message", () => {
    const image = { mediaType: "image/png", data: "iVBORw0KGgo=" };
    const body = buildRequestBody(
      request([
        user(1, "Look"),
        knowledge(2),
        added(3),
        reminder(4),
        reasoning(5),
        call(6),
        item(7, { kind: "tool_output", callItemId: 6, content: { output: "logo.png", image }, metadata: null }),
        stopped(8),
        user(9, "Go on"),
        reminder(10, "You're in Auto mode."),
      ]),
    );

    expect(body.messages).toEqual([
      { role: "user", content: [{ type: "text", text: "Look" }] },
      { role: "system", content: [{ type: "text", text: "Check the feed date." }, addition, { type: "text", text: "You're in Ask mode." }] },
      { role: "assistant", content: [thinking, toolUse] },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "toolu_1",
            content: [{ type: "text", text: "logo.png" }, { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" } }],
            is_error: false,
          },
          { type: "text", text: "The user stopped this run." },
          { type: "text", text: "Go on" },
        ],
      },
      { role: "system", content: [{ type: "text", text: "You're in Auto mode." }] },
    ]);
  });

  test("notes from runs that failed before a reply wait for the next reply, after every message the user sent", () => {
    const body = buildRequestBody(
      request([user(1, "One"), knowledge(2), added(3), reminder(4), stopped(5), user(6, "Two"), stopped(7), user(8, "Three"), reasoning(9)]),
    );

    expect(body.messages.map((message) => message.role)).toEqual(["user", "system", "assistant"]);
    expect(body.messages[0]?.content).toHaveLength(5);
    expect(body.messages[1]?.content).toEqual([{ type: "text", text: "Check the feed date." }, addition, { type: "text", text: "You're in Ask mode." }]);
  });

  test("tools a search found, saved between two outputs, go after both", () => {
    const second = item(3, { kind: "tool_call", content: { name: "grep", arguments: "{}" }, metadata: { title: "Search", responseInfo: null } }, native({ ...toolUse, id: "toolu_2" }));

    const { messages } = buildRequestBody(request([user(1, "Look"), call(2), second, output(4, 2), added(5), output(6, 3)]));

    expect(messages.slice(2)).toMatchObject([
      { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1" }, { type: "tool_result", tool_use_id: "toolu_2" }] },
      { role: "system", content: [addition] },
    ]);
  });

  test("a compaction's summary is the user's text after the message it kept", () => {
    const compaction = item(2, { kind: "compaction", content: { summary: "So far…" }, metadata: { keep: [1], responseInfo: { model: "m", tokens: null }, estimateBefore: 0 } });

    expect(buildRequestBody(request([user(1, "Now"), compaction, reminder(3)])).messages).toEqual([
      { role: "user", content: [{ type: "text", text: "Now" }, { type: "text", text: "So far…" }] },
      { role: "system", content: [{ type: "text", text: "You're in Ask mode." }] },
    ]);
  });

  test("a summary's instruction is the last note, and nothing else changes", () => {
    const view = [user(1, "Look"), reasoning(2), call(3), output(4, 3), reminder(5)];
    const plain = buildRequestBody(request(view));
    const summary = buildRequestBody(request(view, "Summarize."));
    const notes = { role: "system", content: [{ type: "text", text: "You're in Ask mode." }] };

    expect(plain.messages.at(-1)).toEqual(notes);
    expect(summary.messages).toEqual([...plain.messages.slice(0, -1), { ...notes, content: [...notes.content, { type: "text", text: "Summarize." }] }]);
    expect({ ...summary, messages: [] }).toEqual({ ...plain, messages: [] });
  });

  test("an output with no text sends no empty text block, and a search that added nothing sends nothing", () => {
    const image = { mediaType: "image/png", data: "iVBORw0KGgo=" };
    const body = buildRequestBody(
      request([
        user(1, "Look"),
        call(2),
        item(3, { kind: "tool_output", callItemId: 2, content: { output: "", image }, metadata: null }),
        item(4, { kind: "added_tools", content: { tools: [] }, metadata: null }),
      ]),
    );

    expect(body.messages.at(-1)).toEqual({
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "toolu_1", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" } }], is_error: false },
      ],
    });
  });

  test("a call that failed says so, and an output with nothing in it says that", () => {
    const body = buildRequestBody(
      request([user(1, "Look"), call(2), item(3, { kind: "tool_output", callItemId: 2, content: { output: "" }, metadata: { error: "failed" } })]),
    );

    expect(body.messages.at(-1)).toEqual({
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "toolu_1", content: [{ type: "text", text: "(no output)" }], is_error: true }],
    });
  });

  test("another API's items are rebuilt from Protege's content, beside this API's own", () => {
    const thought = (itemId: number) => item(itemId, { kind: "reasoning", content: null, metadata: null }, openai({ type: "reasoning", id: "rs_1", summary: [] }));
    const said = (itemId: number, text: string) => item(itemId, { kind: "assistant", content: { text }, metadata: null }, openai({ type: "message", role: "assistant" }));
    const grep = item(4, { kind: "tool_call", content: { name: "grep", arguments: '{"q":"a"}' }, metadata: { title: "Search", responseInfo: null } }, openai({ type: "function_call", call_id: "call_1" }));

    const body = buildRequestBody(
      request([
        user(1, "Look"),
        // A reply OpenAI gave before the switch.
        thought(2),
        said(3, "Checking."),
        grep,
        output(5, 4),
        reminder(6),
        // One with nothing this API can read: it must not split the user's side around it.
        thought(7),
        said(8, ""),
        item(9, { kind: "other", content: null, metadata: null }, openai({ type: "web_search_call" })),
        user(10, "Go on"),
        // And this API's own, after the switch.
        reasoning(11),
        call(12),
        output(13, 12),
      ]),
    );

    expect(body.messages).toEqual([
      { role: "user", content: [{ type: "text", text: "Look" }] },
      { role: "assistant", content: [{ type: "text", text: "Checking." }, { type: "tool_use", id: "toolu_protege_4", name: "grep", input: { q: "a" } }] },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "toolu_protege_4", content: [{ type: "text", text: "a.md:3" }], is_error: false },
          { type: "text", text: "Go on" },
        ],
      },
      { role: "system", content: [{ type: "text", text: "You're in Ask mode." }] },
      { role: "assistant", content: [thinking, toolUse] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: [{ type: "text", text: "a.md:3" }], is_error: false }] },
    ]);
  });

  test("another API's call whose arguments aren't a JSON object, such as one cut off, gets empty input", () => {
    const foreignCall = (itemId: number, args: string) =>
      item(itemId, { kind: "tool_call", content: { name: "grep", arguments: args }, metadata: { title: "Search", responseInfo: null } }, { api: "openai-responses", data: {} });
    const body = buildRequestBody(request([user(1, "Look"), foreignCall(2, '{"q": "a'), foreignCall(3, "[1]")]));

    expect(body.messages[1]).toEqual({
      role: "assistant",
      content: [
        { type: "tool_use", id: "toolu_protege_2", name: "grep", input: {} },
        { type: "tool_use", id: "toolu_protege_3", name: "grep", input: {} },
      ],
    });
  });

  test("history Anthropic can't take is a bug, not a request", () => {
    expect(() => buildRequestBody(request([user(1, "Look"), call(2), user(3, "Wait"), output(4, 2)]))).toThrow("comes after other user content");
    expect(() => buildRequestBody(request([reminder(1)]))).toThrow("no user message before them");
    expect(() => buildRequestBody(request([user(1, "Look"), output(2, 9)]))).toThrow("has no call before it");
  });
});

function message(overrides: Partial<BetaMessage>): BetaMessage {
  return {
    id: "msg_1",
    type: "message",
    role: "assistant",
    model: "claude-sonnet-5-5-20261101",
    content: [],
    stop_reason: "end_turn",
    usage: { input_tokens: 100, output_tokens: 80, cache_read_input_tokens: 1000, cache_creation_input_tokens: 100 },
    ...overrides,
  } as BetaMessage;
}

describe("the response", () => {
  test("each block is an item that keeps its native form, and input counts the cache", () => {
    const read = readResponse(message({ content: [thinking, said, toolUse] as BetaMessage["content"], stop_reason: "tool_use" }));

    expect(read).toEqual({
      items: [
        { kind: "reasoning", content: null, providerItem: native(thinking) },
        { kind: "assistant", content: { text: "Found it." }, providerItem: native(said) },
        { kind: "tool_call", content: { name: "grep", arguments: "{}" }, providerItem: native(toolUse) },
      ],
      stopReason: "done",
      info: { model: "claude-sonnet-5-5-20261101", tokens: { input: 1200, output: 80, cached: 1000 } },
    });
  });

  test("a cut-off reply says so, and keeps none of the thinking it cut off, which has no signature", () => {
    const cut = { type: "thinking", thinking: "Then the", signature: "" };
    const read = readResponse(message({ content: [thinking, said, cut] as BetaMessage["content"], stop_reason: "max_tokens" }));

    expect(read.stopReason).toBe("output_limit");
    expect(read.items.map((item) => item.providerItem)).toEqual([native(thinking), native(said)]);
  });

  test("a refusal keeps nothing; an unknown ending is an error", () => {
    expect(readResponse(message({ content: [thinking] as BetaMessage["content"], stop_reason: "refusal" }))).toMatchObject({
      items: [],
      stopReason: "content_filtered",
    });
    expect(() => readResponse(message({ stop_reason: "pause_turn" }))).toThrow(expect.objectContaining({ endReason: "provider_error" }));
  });
});

describe("classify", () => {
  const schema = { type: "object", properties: { q1: { type: "number" } }, required: ["q1"], additionalProperties: false };
  const answer = (fields: Partial<Message>) => ({ ...message({}), ...fields }) as Message;

  test("asks the cheapest model, at low effort and without betas, for an answer matching the schema", () => {
    expect(buildClassifyBody({ instructions: "Estimate.", input: "<context>c</context>", schema })).toEqual({
      model: "claude-haiku-5-5",
      max_tokens: 16_000,
      system: "Estimate.",
      messages: [{ role: "user", content: "<context>c</context>" }],
      output_config: { effort: "low", format: { type: "json_schema", schema } },
    });
  });

  test("reads a finished answer's text, leaving out its thinking", () => {
    const content = [thinking, { type: "text", text: '{"q1": 0.9}' }] as Message["content"];
    expect(readAnswerText(answer({ content, stop_reason: "end_turn" }))).toBe('{"q1": 0.9}');
  });

  test("an answer refused or cut off has nothing to read", () => {
    for (const stop_reason of ["refusal", "max_tokens"] as const) {
      expect(() => readAnswerText(answer({ stop_reason }))).toThrow(expect.objectContaining({ endReason: "provider_error" }));
    }
  });
});

describe("errors", () => {
  const headers = new Headers();
  // As the API sends them: the SDK takes the message and the type from this body.
  const body = (type: string, message: string, errorCode?: string) => ({
    type: "error",
    error: { type, message, ...(errorCode !== undefined && { details: { error_code: errorCode } }) },
  });
  const spendCap = body("rate_limit_error", "You have reached your monthly spend limit", "enforced_spend_limit_reached");

  test.each([
    ["a rate limit", new RateLimitError(429, {}, "slow down", headers), "provider_unavailable"],
    ["an overload", new OverloadedError(529, {}, "overloaded", headers), "provider_unavailable"],
    ["an overload mid-stream, which has no status", new APIError(undefined, body("overloaded_error", "Overloaded"), undefined, undefined), "provider_unavailable"],
    ["a timeout", new APIConnectionTimeoutError(), "provider_unavailable"],
    ["too much context", new BadRequestError(400, body("invalid_request_error", "prompt is too long: 1000001 tokens > 1000000 maximum"), undefined, headers), "context_limit"],
    ["another bad request", new BadRequestError(400, body("invalid_request_error", "messages: field required"), undefined, headers), "provider_error"],
    ["a bad key", new AuthenticationError(401, {}, "bad key", headers), "provider_error"],
    ["a spend cap, which waiting won't lift", new RateLimitError(429, spendCap, undefined, headers), "provider_error"],
  ])("%s becomes %s", (_label, error, endReason) => {
    expect(classifyError(error)).toMatchObject({ endReason });
    expect(classifyError(error)).toBeInstanceOf(ProviderError);
  });

  test("a busy provider's retry-after, in seconds, is the retry hint; a missing or garbled one is none", () => {
    const hint = (value?: string) => {
      const error = new RateLimitError(429, {}, "slow down", new Headers(value === undefined ? {} : { "retry-after": value }));
      return (classifyError(error) as ProviderError).retryAfterMs;
    };

    expect(hint("3")).toBe(3000);
    expect(hint()).toBeUndefined();
    expect(hint("soon")).toBeUndefined();
  });

  test("a cancel and a bug pass through unchanged, even one the SDK reports", () => {
    const abort = new APIUserAbortError();
    const bug = new TypeError("oops");
    const sdkBug = new AnthropicError("Unable to parse tool parameter JSON from model");

    expect(classifyError(abort)).toBe(abort);
    expect(classifyError(bug)).toBe(bug);
    expect(classifyError(sdkBug)).toBe(sdkBug);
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
  const started = { type: "message_start", message: message({ stop_reason: null, content: [] }) };

  test("one that closes or drops before the message finishes is retryable", async () => {
    for (const events of [[], [started]]) {
      for (const then of ["close", "drop"] as const) {
        serve(events, then);
        await expect(createAnthropicAttempt("key")(ask, new AbortController().signal)).rejects.toMatchObject({ endReason: "provider_unavailable" });
      }
    }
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

// Real calls cost tokens, so these run only when asked for, with a key: PROTEGE_SMOKE=1 ANTHROPIC_API_KEY=… npx
// vitest run src/provider/anthropic-messages.test.ts
const apiKey = process.env["PROTEGE_SMOKE"] === "1" ? process.env["ANTHROPIC_API_KEY"] : undefined;
const weather = { name: "get_weather", description: "Today's weather in a city", parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"], additionalProperties: false } };
// Protege's own tools: their strict schemas, and enough of them to cache.
const smokePrompt = { protegeVersion: "smoke", instructions: "Use tools when they help.", tools: [...listBuiltInTools("interactive"), weather] };

test.skipIf(!apiKey)("smoke: a tool call round trip, with the second call reading the cache", { timeout: 300_000 }, async () => {
  const attempt = createAnthropicAttempt(apiKey ?? "");
  const { signal } = new AbortController();
  const ask = user(1, "What's the weather in Paris? Use the tool.");

  const first = await attempt({ prompt: smokePrompt, items: [ask], cacheKey: "smoke" }, signal);
  const calls = first.items.filter((reply) => reply.kind === "tool_call");
  expect(first.stopReason).toBe("done");
  expect(calls.length).toBeGreaterThan(0);

  // Replay the reply as session would have saved it, answer each call, and expect the model to reply in text.
  const replayed = first.items.map((reply, index) => item(2 + index, saved(reply), reply.providerItem));
  const outputs = replayed
    .filter((reply) => reply.kind === "tool_call")
    .map((reply, index) => output(100 + index, reply.itemId, "Sunny, 21°C"));

  const second = await attempt({ prompt: smokePrompt, items: [ask, ...replayed, ...outputs], cacheKey: "smoke" }, signal);
  expect(second.items.some((reply) => reply.kind === "assistant" && reply.content.text.length > 0)).toBe(true);
  expect(second.info.tokens?.cached).toBeGreaterThan(0);
});

test.skipIf(!apiKey)("smoke: a tool added in a system message beside a note, with an MCP-style schema, can be called", { timeout: 300_000 }, async () => {
  const attempt = createAnthropicAttempt(apiKey ?? "");
  const { signal } = new AbortController();
  // As mcp-tools shapes a server's schema: type added, the top-level anyOf saying "name or id" dropped, the nested one
  // kept.
  const lookup: ToolDefinition = {
    name: "lookup_city",
    description: "Facts about a city, by name or by id",
    parameters: { type: "object", properties: { name: { type: "string" }, id: { anyOf: [{ type: "number" }, { type: "string" }] } } },
    strict: false,
  };

  const reply = await attempt(
    {
      prompt: { ...smokePrompt, tools: [] },
      items: [
        user(1, "Look up Paris with the lookup tool."),
        item(2, { kind: "added_tools", content: { tools: [lookup] }, metadata: null }),
        reminder(3),
      ],
      cacheKey: "smoke-added",
    },
    signal,
  );

  expect(reply.items.some((answer) => answer.kind === "tool_call" && answer.content.name === "lookup_city")).toBe(true);
});

test.skipIf(!apiKey)("smoke: a tool a search found, added after the search's output, can be called", { timeout: 300_000 }, async () => {
  const attempt = createAnthropicAttempt(apiKey ?? "");
  const { signal } = new AbortController();
  const lookup: ToolDefinition = { name: "lookup_city", description: "Facts about a city, by name", parameters: { type: "object", properties: { name: { type: "string" } } }, strict: false };

  // As session saves a search: the call, its output, then the tools it found.
  const reply = await attempt(
    {
      prompt: smokePrompt,
      items: [
        user(1, "Look up Paris. Search for a tool that can."),
        reminder(2),
        item(3, { kind: "tool_call", content: { name: "search_tools", arguments: '{"query":"look up a city"}' }, metadata: { title: "Search for tools", responseInfo: null } }),
        item(4, { kind: "tool_output", callItemId: 3, content: { output: "Found 1 tool: lookup_city. It's available now." }, metadata: null }),
        item(5, { kind: "added_tools", content: { tools: [lookup] }, metadata: null }),
      ],
      cacheKey: "smoke-searched",
    },
    signal,
  );

  expect(reply.items.some((answer) => answer.kind === "tool_call" && answer.content.name === "lookup_city")).toBe(true);
});

test.skipIf(!apiKey)("smoke: a conversation OpenAI started, stopped mid-call, goes on", { timeout: 300_000 }, async () => {
  const attempt = createAnthropicAttempt(apiKey ?? "");
  const { signal } = new AbortController();

  // The rebuilt call has no thinking before it, which only the API can say is fine.
  const reply = await attempt(
    {
      prompt: smokePrompt,
      items: [
        user(1, "What's the weather in Paris? Use the tool."),
        item(2, { kind: "reasoning", content: null, metadata: null }, openai({ type: "reasoning", id: "rs_1", summary: [], encrypted_content: "opaque" })),
        item(
          3,
          { kind: "tool_call", content: { name: "get_weather", arguments: '{"city":"Paris"}' }, metadata: { title: "Weather", responseInfo: null } },
          openai({ type: "function_call", id: "fc_1", call_id: "call_1", name: "get_weather", arguments: '{"city":"Paris"}' }),
        ),
        // As session saves a run stopped before its call ran: one user message of the result, the stop and the words.
        item(4, { kind: "tool_output", callItemId: 3, content: { output: "Not run: the run stopped before this tool call started." }, metadata: { error: "cancelled" } }),
        stopped(5),
        user(6, "Go on: what's the weather?"),
      ],
      cacheKey: "smoke-foreign",
    },
    signal,
  );

  // The call never ran, so the model may make it again or answer; either way the request was taken.
  expect(reply.stopReason).toBe("done");
  expect(reply.items.some((answer) => answer.kind === "tool_call" || (answer.kind === "assistant" && answer.content.text.length > 0))).toBe(true);
});

test.skipIf(!apiKey)("smoke: a summary call answers in text", { timeout: 300_000 }, async () => {
  const attempt = createAnthropicAttempt(apiKey ?? "");
  const { signal } = new AbortController();

  const reply = await attempt(
    { prompt: smokePrompt, items: [user(1, "I'm planning a trip to Paris in May.")], cacheKey: "smoke-summary", summaryInstruction: "Summarize this conversation in one sentence. Answer in text only; don't call any tools." },
    signal,
  );

  expect(reply.items.some((answer) => answer.kind === "tool_call")).toBe(false);
  expect(reply.items.some((answer) => answer.kind === "assistant" && answer.content.text.length > 0)).toBe(true);
});

const relevance = {
  context: "Reconcile the March bank feed against the general ledger",
  questions: ["Is this about matching bank transactions to accounting records?", "Is this about baking sourdough bread?"],
};

test.skipIf(!apiKey)("smoke: classify scores a relevant question high and an irrelevant one low", { timeout: 120_000 }, async () => {
  const [relevant, irrelevant] = await createClassify(createModelAnswer(createAnthropicClassifyAttempt(apiKey ?? "")))(relevance, new AbortController().signal, () => {});

  expect(relevant).toBeGreaterThan(0.5);
  expect(irrelevant).toBeLessThan(0.5);
});

// The schema then has 400 properties: both APIs limit how complex a schema may be.
test.skipIf(!apiKey)("smoke: classify answers as many questions as it takes at once", { timeout: 300_000 }, async () => {
  const questions = Array.from({ length: MAX_QUESTIONS }, (_, index) => `Is ${index + 1} an even number?`);
  const answers = await createClassify(createModelAnswer(createAnthropicClassifyAttempt(apiKey ?? "")))({ context: "Numbers", questions }, new AbortController().signal, () => {});

  expect(answers).toHaveLength(MAX_QUESTIONS);
});
