import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  ANSWER_SCHEMA,
  classifyInput,
  CLASSIFY_INSTRUCTION,
  createClassify,
  createModelAnswer,
  createProvider,
  MAX_QUESTIONS,
  ProviderError,
  readAnswers,
  withRetries,
  type AnswerAttempt,
  type ClassifyAttempt,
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

describe("classify", () => {
  const context = "Reconcile the March bank feed";
  const questions = ["Does this page apply? Bank reconciliation", "Does this page apply? Hiring"];

  test("sends each question tagged with its id, then the context once, last", () => {
    expect(classifyInput(context, questions)).toBe(
      '<question id="q1">Does this page apply? Bank reconciliation</question>\n' +
        '<question id="q2">Does this page apply? Hiring</question>\n' +
        "<context>\nReconcile the March bank feed\n</context>",
    );
  });

  /** A reply as the schema shapes it, from [id, probability] pairs. */
  const reply = (...answers: [string, unknown][]) => JSON.stringify({ answers: answers.map(([id, probability]) => ({ id, probability })) });

  test("reads each answer by its id, in the questions' order, clamped to 0..1", () => {
    expect(readAnswers(reply(["q2", 0.1], ["q1", 0.9]), 2)).toEqual([0.9, 0.1]);
    expect(readAnswers(reply(["q1", 1.2], ["q2", -0.1], ["q9", 0.5]), 2)).toEqual([1, 0]);
    expect(readAnswers(reply(["q1", 0.2], ["q2", 0.1], ["q1", 0.8]), 2)).toEqual([0.8, 0.1]);
  });

  test("a reply that isn't JSON, or misses an answer, is a provider error, not a no", () => {
    const bad = ["not json", "null", "[0.9, 0.1]", '{"answers": {"q1": 0.9}}', '{"answers": [null]}', reply(["q1", 0.9]), reply(["q1", 0.9], ["q2", "0.1"])];

    for (const text of bad) {
      expect(() => readAnswers(text, 2), text).toThrow(expect.objectContaining({ endReason: "provider_error" }));
    }
  });

  test("asks a model with the instruction, the questions and the schema, and reads its reply", async () => {
    const attempt = vi.fn<ClassifyAttempt>(async () => reply(["q1", 0.93], ["q2", 0.02]));

    expect(await createModelAnswer(attempt)({ context, questions }, new AbortController().signal)).toEqual([0.93, 0.02]);
    expect(attempt).toHaveBeenCalledWith(
      { instructions: CLASSIFY_INSTRUCTION, input: classifyInput(context, questions), schema: ANSWER_SCHEMA },
      expect.any(AbortSignal),
    );
  });

  test("no questions makes no call, and more than the limit is refused before one", async () => {
    const attempt = vi.fn<AnswerAttempt>(async () => []);
    const classify = createClassify(attempt);
    const { signal } = new AbortController();

    expect(await classify({ context, questions: [] }, signal, vi.fn())).toEqual([]);
    await expect(classify({ context, questions: Array.from({ length: MAX_QUESTIONS + 1 }, () => "?") }, signal, vi.fn())).rejects.toThrow(
      "at most 400",
    );
    expect(attempt).not.toHaveBeenCalled();
  });

  test("a busy provider is retried, telling the client; a bad answer isn't", async () => {
    const onRetry = vi.fn();
    const { signal } = new AbortController();
    const flaky = vi.fn<ClassifyAttempt>().mockRejectedValueOnce(busy(0)).mockResolvedValueOnce(reply(["q1", 1], ["q2", 0]));
    const wrong = vi.fn<ClassifyAttempt>(async () => reply(["q1", 1]));

    expect(await createClassify(createModelAnswer(flaky))({ context, questions }, signal, onRetry)).toEqual([1, 0]);
    expect(onRetry).toHaveBeenCalledOnce();

    await expect(createClassify(createModelAnswer(wrong))({ context, questions }, signal, onRetry)).rejects.toMatchObject({ endReason: "provider_error" });
    expect(wrong).toHaveBeenCalledOnce();
  });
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
