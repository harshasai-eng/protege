import type { Decision } from "openai/resources/decisions";
import { afterEach, describe, expect, test, vi } from "vitest";
import { createClassify, MAX_QUESTIONS } from "./classify.ts";
import { buildDecisionsBody, createDecisionsAnswer, readDecision } from "./openai-decisions.ts";

const usage = { input_tokens: 10, input_tokens_details: { cached_tokens: 0 }, output_tokens: 0, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 10 };

/** A decision with these answers: a number is a predicate's probability, "refusal" a refused question. */
function decision(...answers: (number | "refusal")[]): Decision {
  return {
    model: "gpt-6-luna",
    usage,
    answers: answers.map((answer) =>
      answer === "refusal" ? { type: "refusal", name: null } : { type: "predicate", name: null, probability: answer },
    ),
  } as Decision;
}

test("asks each question as a predicate about the context, in order, with nothing else", () => {
  expect(buildDecisionsBody({ context: "Reconcile the March bank feed", questions: ["Bank reconciliation?", "Hiring?"] })).toEqual({
    model: "gpt-6-luna",
    input: "Reconcile the March bank feed",
    questions: [
      { type: "predicate", instructions: "Bank reconciliation?" },
      { type: "predicate", instructions: "Hiring?" },
    ],
  });
});

describe("reading a decision", () => {
  test("gives each question's probability in order, clamped to 0..1", () => {
    expect(readDecision(decision(0.9, 0.1), 2)).toEqual([0.9, 0.1]);
    expect(readDecision(decision(1.2, -0.1), 2)).toEqual([1, 0]);
  });

  test("a refused question is a no, and the others keep their answers", () => {
    expect(readDecision(decision(0.9, "refusal", 0.7), 3)).toEqual([0.9, 0, 0.7]);
  });

  test("answers missing, extra, or of another kind are a provider error", () => {
    const score = { ...decision(0.9), answers: [{ type: "score", name: null, score: 3, confidence: 0.9, probabilities: [] }] } as Decision;

    for (const [wrong, count] of [[decision(0.9), 2], [decision(0.9, 0.1, 0.5), 2], [score, 1]] as const) {
      expect(() => readDecision(wrong, count)).toThrow(expect.objectContaining({ endReason: "provider_error" }));
    }
  });
});

describe("the API", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const ask = { context: "c", questions: ["q1", "q2"] };

  /** Serves each call this status and body. Stubbed before the attempt is made, since the client picks up fetch when
   *  it's created. */
  function serve(status: number, body: object) {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));
  }

  test("a decision's answers come back as probabilities", async () => {
    serve(200, decision(0.8, "refusal"));
    expect(await createDecisionsAnswer("key")(ask, new AbortController().signal)).toEqual([0.8, 0]);
  });

  test("errors are classified as the Responses adapter's are: busy is worth retrying", async () => {
    serve(429, { error: { type: "rate_limit_error", message: "slow down" } });
    await expect(createDecisionsAnswer("key")(ask, new AbortController().signal)).rejects.toMatchObject({ endReason: "provider_unavailable" });
  });
});

// Real calls cost tokens, so these run only when asked for, with a key: PROTEGE_SMOKE=1 OPENAI_API_KEY=… npx vitest
// run src/provider. A key alone isn't enough, since many shells export OPENAI_API_KEY for other tools.
const apiKey = process.env["PROTEGE_SMOKE"] === "1" ? process.env["OPENAI_API_KEY"] : undefined;

test.skipIf(!apiKey)("smoke: decisions scores a relevant question high and an irrelevant one low", { timeout: 120_000 }, async () => {
  const relevance = {
    context: "Reconcile the March bank feed against the general ledger",
    questions: [
      "Does the task need the lessons on this page? The page covers: Bank reconciliation: matching bank feed rows to ledger entries",
      "Does the task need the lessons on this page? The page covers: Baking sourdough bread",
    ],
  };
  const [relevant, irrelevant] = await createClassify(createDecisionsAnswer(apiKey ?? ""))(relevance, new AbortController().signal, () => {});

  expect(relevant).toBeGreaterThan(0.5);
  expect(irrelevant).toBeLessThan(0.5);
});

test.skipIf(!apiKey)("smoke: decisions answers as many questions as classify takes at once", { timeout: 120_000 }, async () => {
  const questions = Array.from({ length: MAX_QUESTIONS }, (_, index) => `Is ${index + 1} an even number?`);
  const answers = await createClassify(createDecisionsAnswer(apiKey ?? ""))({ context: "Numbers", questions }, new AbortController().signal, () => {});

  expect(answers).toHaveLength(MAX_QUESTIONS);
});
