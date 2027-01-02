import { ProviderError, withRetries, type Classify, type ClassifyRequest } from "./index.ts";

/** The most questions one classify call takes: the Decisions API's limit. */
export const MAX_QUESTIONS = 400;

export const CLASSIFY_INSTRUCTION =
  "For each question, estimate the probability that its answer is yes, given only the context: 1 for certainly yes, " +
  "0 for certainly no. Judge each question on its own; any number of answers, including none, can be yes. Answer " +
  "every question, with its id and its probability.";

/** The rules every way of answering shares: no questions makes no call, more than MAX_QUESTIONS is refused, and a
 *  busy provider is retried as a model call is. */
export function createClassify(attempt: AnswerAttempt): Classify {
  const retried = withRetries(attempt);

  return async (request, signal, onRetry) => {
    if (request.questions.length === 0) {
      return [];
    }

    if (request.questions.length > MAX_QUESTIONS) {
      throw new Error(`Classify takes at most ${MAX_QUESTIONS} questions, not ${request.questions.length}`);
    }

    return retried(request, signal, onRetry);
  };
}

/** A general model as the classifier: told how to answer, then its reply read. Everything about the prompt and the
 *  reply is here, so an adapter only sends what it's given. */
export function createModelAnswer(attempt: ClassifyAttempt): AnswerAttempt {
  return async ({ context, questions }, signal) => {
    const prompt = { instructions: CLASSIFY_INSTRUCTION, input: classifyInput(context, questions), schema: ANSWER_SCHEMA };
    return readAnswers(await attempt(prompt, signal), questions.length);
  };
}

/** Each question tagged with its id, then the context: a caller asking the same questions about new context sends
 *  the same start every time, which a provider can cache. */
export function classifyInput(context: string, questions: string[]): string {
  const tagged = questions.map((question, index) => `<question id="${questionId(index)}">${question}</question>`);
  return [...tagged, `<context>\n${context}\n</context>`].join("\n");
}

/** A list of answers, each a question's id and its probability. It names no question, so it's the same however many
 *  there are: each API builds its grammar once, and Anthropic's refuses one that names hundreds of keys. So it can't
 *  require every question be answered, which readAnswers checks. Without a range: Anthropic refuses minimum and
 *  maximum, so readAnswers clamps instead. */
export const ANSWER_SCHEMA: JsonSchema = {
  type: "object",
  properties: {
    answers: {
      type: "array",
      items: {
        type: "object",
        properties: { id: { type: "string" }, probability: { type: "number" } },
        required: ["id", "probability"],
        additionalProperties: false,
      },
    },
  },
  required: ["answers"],
  additionalProperties: false,
};

/** Each question's answer by its id, in the questions' order, clamped to 0..1; an id answered twice keeps its last.
 *  A reply that doesn't parse, or misses an answer, is a provider_error: no answer isn't the same as no. */
export function readAnswers(text: string, count: number): number[] {
  let reply: unknown;

  try {
    reply = JSON.parse(text);
  } catch {
    throw new ProviderError("provider_error", "The answers weren't JSON");
  }

  const answers = typeof reply === "object" && reply !== null && "answers" in reply ? reply.answers : undefined;

  if (!Array.isArray(answers)) {
    throw new ProviderError("provider_error", "The reply had no list of answers");
  }

  const byId = new Map<unknown, unknown>(answers.map((answer) => [answer?.id, answer?.probability]));

  return Array.from({ length: count }, (_, index) => {
    const probability = byId.get(questionId(index));

    if (typeof probability !== "number") {
      throw new ProviderError("provider_error", `Question ${questionId(index)} has no answer`);
    }

    return Math.min(1, Math.max(0, probability));
  });
}

function questionId(index: number): string {
  return `q${index + 1}`;
}

/** One try at answering: a probability of yes for each question, in order. */
export type AnswerAttempt = (request: ClassifyRequest, signal: AbortSignal) => Promise<number[]>;

/** One try at asking a general model: the instructions, one user message, and the schema the reply must match. It
 *  returns the reply's text, which createModelAnswer reads. An adapter is given all it sends, never reading this
 *  file's constants, which the import loop through index.ts could leave undefined while they load. */
export type ClassifyAttempt = (prompt: ClassifyPrompt, signal: AbortSignal) => Promise<string>;

export type ClassifyPrompt = { instructions: string; input: string; schema: JsonSchema };

export type JsonSchema = { [key: string]: unknown };

