import { describe, expect, test, vi } from "vitest";
import {
  ANSWER_SCHEMA,
  classifyInput,
  CLASSIFY_INSTRUCTION,
  createClassify,
  createModelAnswer,
  MAX_QUESTIONS,
  readAnswers,
  type AnswerAttempt,
  type ClassifyAttempt,
} from "./classify.ts";
import { ProviderError } from "./index.ts";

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
    const flaky = vi.fn<ClassifyAttempt>().mockRejectedValueOnce(new ProviderError("provider_unavailable", "busy", 0)).mockResolvedValueOnce(reply(["q1", 1], ["q2", 0]));
    const wrong = vi.fn<ClassifyAttempt>(async () => reply(["q1", 1]));

    expect(await createClassify(createModelAnswer(flaky))({ context, questions }, signal, onRetry)).toEqual([1, 0]);
    expect(onRetry).toHaveBeenCalledOnce();

    await expect(createClassify(createModelAnswer(wrong))({ context, questions }, signal, onRetry)).rejects.toMatchObject({ endReason: "provider_error" });
    expect(wrong).toHaveBeenCalledOnce();
  });
});
