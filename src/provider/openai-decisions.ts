import OpenAI from "openai";
import type { Decision, DecisionCreateParams } from "openai/resources/decisions";
import { ProviderError, type ClassifyRequest } from "./index.ts";
import type { AnswerAttempt } from "./classify.ts";
import { classifyError } from "./openai-responses.ts";

const BASE_URL = "https://api.openai.com/v1";

/** The only model the Decisions API takes. */
const MODEL = "gpt-6-luna";

/** OpenAI's Decisions API, made for yes/no questions: it takes the context and the questions as they are, and gives
 *  each a probability, with no instructions or schema to steer it. */
export function createDecisionsAnswer(apiKey: string): AnswerAttempt {
  // Retries belong to withRetries, which knows about cancellation and tells the client.
  const client = new OpenAI({ apiKey, baseURL: BASE_URL, maxRetries: 0 });

  return async (request, signal) => {
    let decision: Decision;

    // Not streamed: the API answers in one piece, and quickly.
    try {
      decision = await client.decisions.create(buildDecisionsBody(request), { signal });
    } catch (error) {
      throw classifyError(error);
    }

    return readDecision(decision, request.questions.length);
  };
}

/** Each question as a predicate: how likely it is that the answer is yes, given the context. */
export function buildDecisionsBody({ context, questions }: ClassifyRequest): DecisionCreateParams {
  return { model: MODEL, input: context, questions: questions.map((question) => ({ type: "predicate", instructions: question })) };
}

/** Each question's probability, in order, clamped to 0..1. A refused question is a no, 0: the model declined to say
 *  yes, and the other answers stand. Answers missing, or of another kind, are a provider_error. */
export function readDecision(decision: Decision, count: number): number[] {
  if (decision.answers.length !== count) {
    throw new ProviderError("provider_error", `Expected ${count} answers, got ${decision.answers.length}`);
  }

  return decision.answers.map((answer, index) => {
    switch (answer.type) {
      case "predicate":
        return Math.min(1, Math.max(0, answer.probability));
      case "refusal":
        return 0;
      default:
        throw new ProviderError("provider_error", `Question ${index + 1} has a ${answer.type} answer, not a probability`);
    }
  });
}
