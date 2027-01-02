import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  createProvider,
  ProviderError,
  withRetries,
  type ModelAttempt,
  type ModelRequest,
  type ModelResponse,
} from "./index.ts";
import { ANTHROPIC_COMPACT_ABOVE_TOKENS } from "./anthropic-messages.ts";
import { OPENAI_COMPACT_ABOVE_TOKENS } from "./openai-responses.ts";

const request: ModelRequest = { prompt: { protegeVersion: "test", instructions: "", tools: [] }, items: [], cacheKey: "s" };
const reply: ModelResponse = { items: [], stopReason: "done", info: { model: "m", tokens: null } };
const busy = (retryAfterMs?: number) => new ProviderError("provider_unavailable", "busy", retryAfterMs);

/** An attempt that fails with each given error in turn, then replies. */
function failing(...errors: unknown[]) {
  return vi.fn<ModelAttempt>(async () => {
    const error = errors.shift();
    if (error !== undefined) throw error;
    return reply;
  });
}

/** Starts a call, and records when it settles, so a test can check it hasn't yet. */
function start(attempt: ModelAttempt, signal = new AbortController().signal) {
  const onRetry = vi.fn();
  const call = { onRetry, settled: false, result: withRetries(attempt)(request, signal, onRetry) };
  call.result.then(
    () => (call.settled = true),
    () => (call.settled = true),
  );
  return call;
}

describe("withRetries", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    // No jitter, so each backoff is exactly 1s, 2s, 4s, 8s.
    vi.spyOn(Math, "random").mockReturnValue(0.5);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  test("retries a busy provider with growing waits, telling the client each time", async () => {
    const attempt = failing(busy(), busy());
    const call = start(attempt);

    await vi.advanceTimersByTimeAsync(999);
    expect(attempt).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(attempt).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(1999);
    expect(attempt).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);

    await expect(call.result).resolves.toBe(reply);
    expect(attempt).toHaveBeenCalledTimes(3);
    expect(call.onRetry).toHaveBeenCalledTimes(2);
  });

  test("gives up after 4 retries with the last error", async () => {
    const last = busy();
    const attempt = failing(busy(), busy(), busy(), busy(), last);
    const call = start(attempt);
    const settled = expect(call.result).rejects.toBe(last);

    await vi.advanceTimersByTimeAsync(1000 + 2000 + 4000 + 8000);

    await settled;
    expect(attempt).toHaveBeenCalledTimes(5);
    expect(call.onRetry).toHaveBeenCalledTimes(4);
  });

  test.each([
    ["a provider error", new ProviderError("provider_error", "bad request")],
    ["too much context", new ProviderError("context_limit", "too long")],
    ["a bug", new TypeError("oops")],
  ])("doesn't retry %s", async (_label, error) => {
    const attempt = failing(error);
    const call = start(attempt);

    await expect(call.result).rejects.toBe(error);
    expect(attempt).toHaveBeenCalledTimes(1);
    expect(call.onRetry).not.toHaveBeenCalled();
  });

  test("waits as long as the provider asks, but never more than 60s", async () => {
    const attempt = failing(busy(2500), busy(600_000));
    const call = start(attempt);

    await vi.advanceTimersByTimeAsync(2499);
    expect(attempt).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(attempt).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(59_999);
    expect(call.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    await expect(call.result).resolves.toBe(reply);
  });

  test("a failure after a cancel isn't retried, however busy it looks", async () => {
    const controller = new AbortController();
    const attempt = vi.fn<ModelAttempt>(async () => {
      controller.abort();
      throw busy();
    });
    const call = start(attempt, controller.signal);

    await expect(call.result).rejects.toMatchObject({ endReason: "provider_unavailable" });
    expect(call.onRetry).not.toHaveBeenCalled();
    expect(attempt).toHaveBeenCalledTimes(1);
  });

  test("a cancel during the wait stops at once, without another attempt", async () => {
    const controller = new AbortController();
    const attempt = failing(busy(30_000));
    const call = start(attempt, controller.signal);
    const settled = expect(call.result).rejects.toThrow();

    await vi.advanceTimersByTimeAsync(10);
    controller.abort();

    await settled;
    expect(attempt).toHaveBeenCalledTimes(1);
  });
});

test("each provider carries its own compaction budget, for context to know when to compact", () => {
  expect(createProvider("openai", "key", "model").compactAboveTokens).toBe(OPENAI_COMPACT_ABOVE_TOKENS);
  expect(createProvider("anthropic", "key", "model").compactAboveTokens).toBe(ANTHROPIC_COMPACT_ABOVE_TOKENS);
});

describe("each provider's classify", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  test("goes to its cheap model, or to OpenAI's Decisions API when the classifier is decisions", async () => {
    const calls: unknown[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      calls.push([new URL(url).pathname, JSON.parse(String(init.body)).model]);
      return new Response(JSON.stringify({ error: { type: "invalid_request_error", message: "no" } }), { status: 400 });
    });
    const ask = { context: "c", questions: ["q"] };
    const { signal } = new AbortController();

    await expect(createProvider("openai", "key", "model").classify(ask, signal, vi.fn())).rejects.toBeInstanceOf(ProviderError);
    await expect(createProvider("anthropic", "key", "model").classify(ask, signal, vi.fn())).rejects.toBeInstanceOf(ProviderError);
    await expect(createProvider("openai", "key", "decisions").classify(ask, signal, vi.fn())).rejects.toBeInstanceOf(ProviderError);
    expect(calls).toEqual([
      ["/v1/responses", "gpt-6-luna"],
      ["/v1/messages", "claude-haiku-5-5"],
      ["/v1/decisions", "gpt-6-luna"],
    ]);
  });
});
