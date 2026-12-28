import type { RunEndReason } from "../protocol/index.ts";
import type { SessionPrompt, ProviderItem, ModelResponseInfo, StoredItem } from "../storage/index.ts";
import { ANTHROPIC_COMPACT_ABOVE_TOKENS, createAnthropicAttempt, createAnthropicClassifyAttempt } from "./anthropic-messages.ts";
import { createOpenAIAttempt, createOpenAIClassifyAttempt, OPENAI_COMPACT_ABOVE_TOKENS } from "./openai-responses.ts";

/** A model provider: how to call it; how to ask it yes/no questions, cheaply; and compactAboveTokens, the estimated
 *  input tokens above which the conversation is compacted, which has to suit the model's context window and pricing */
export type Provider = { callModel: CallModel; classify: Classify; compactAboveTokens: number };

/** The providers Protege can use; config's provider setting names one */
export type ProviderName = "openai" | "anthropic";

export function createProvider(name: ProviderName, apiKey: string): Provider {
  switch (name) {
    case "openai":
      return {
        callModel: withRetries(createOpenAIAttempt(apiKey)),
        classify: createClassify(createOpenAIClassifyAttempt(apiKey)),
        compactAboveTokens: OPENAI_COMPACT_ABOVE_TOKENS,
      };
    case "anthropic":
      return {
        callModel: withRetries(createAnthropicAttempt(apiKey)),
        classify: createClassify(createAnthropicClassifyAttempt(apiKey)),
        compactAboveTokens: ANTHROPIC_COMPACT_ABOVE_TOKENS,
      };
  }
}

/** A busy provider is tried this many more times before the run ends provider_unavailable. */
const MAX_RETRIES = 4;
/** The first backoff; each later one doubles. */
const FIRST_RETRY_MS = 1000;
/** No wait is longer, even when the provider asks for one. */
const MAX_RETRY_WAIT_MS = 60_000;

/** Retries only provider_unavailable. Anything else, the last failure, or a failure after a cancel, is thrown as is:
 *  a cancelled attempt can end looking like a busy one, such as a stream that closed early. */
export function withRetries<Request, Result>(
  attempt: (request: Request, signal: AbortSignal) => Promise<Result>,
): (request: Request, signal: AbortSignal, onRetry: () => void) => Promise<Result> {
  return async (request, signal, onRetry) => {
    for (let retry = 0; ; retry++) {
      try {
        return await attempt(request, signal);
      } catch (error) {
        const busy = error instanceof ProviderError && error.endReason === "provider_unavailable";

        if (!busy || retry === MAX_RETRIES || signal.aborted) {
          throw error;
        }

        onRetry();
        await sleep(retryWait(error, retry), signal);
      }
    }
  };
}

/** The most questions one classify call takes: the Decisions API's limit. */
export const MAX_QUESTIONS = 400;

export const CLASSIFY_INSTRUCTION =
  "For each question, estimate the probability that its answer is yes, given only the context: 1 for certainly yes, " +
  "0 for certainly no. Judge each question on its own; any number of answers, including none, can be yes. Answer " +
  "every question, with its id and its probability.";

/** Asks the questions through the attempt, retried as a model call is, and returns the probability of yes for each,
 *  in order. Everything about questions and answers is here, so an adapter only sends what it's given. */
export function createClassify(attempt: ClassifyAttempt): Classify {
  const retried = withRetries(attempt);

  return async ({ context, questions }, signal, onRetry) => {
    if (questions.length === 0) {
      return [];
    }

    if (questions.length > MAX_QUESTIONS) {
      throw new Error(`Classify takes at most ${MAX_QUESTIONS} questions, not ${questions.length}`);
    }

    const prompt = { instructions: CLASSIFY_INSTRUCTION, input: classifyInput(context, questions), schema: ANSWER_SCHEMA };
    return readAnswers(await retried(prompt, signal, onRetry), questions.length);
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

/** The provider's hint if it gave one, else backoff of 1s, 2s, 4s, 8s, give or take 20%. */
function retryWait(error: ProviderError, retry: number): number {
  const backoff = FIRST_RETRY_MS * 2 ** retry * (0.8 + Math.random() * 0.4);
  return Math.min(error.retryAfterMs ?? backoff, MAX_RETRY_WAIT_MS);
}

/** Waits, or rejects as soon as the run is cancelled. */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }

    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };

    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);

    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export type ModelAttempt = (request: ModelRequest, signal: AbortSignal) => Promise<ModelResponse>;

export type CallModel = (request: ModelRequest, signal: AbortSignal, onRetry: () => void) => Promise<ModelResponse>;

/** Yes/no questions about the context. */
export type ClassifyRequest = { context: string; questions: string[] };

/** The probability of yes for each question, in order; no questions makes no call. */
export type Classify = (request: ClassifyRequest, signal: AbortSignal, onRetry: () => void) => Promise<number[]>;

/** One try at a classify call: the instructions, one user message, and the schema the reply must match. It returns the
 *  reply's text, which createClassify reads. An adapter is given all it sends, never reading this file's constants,
 *  which the import loop between this file and the adapters could leave undefined while they load. */
export type ClassifyAttempt = (prompt: ClassifyPrompt, signal: AbortSignal) => Promise<string>;

export type ClassifyPrompt = { instructions: string; input: string; schema: JsonSchema };

export type JsonSchema = { [key: string]: unknown };

export type ModelRequest = {
  prompt: SessionPrompt;
  /** The session's live history: read it during the call; copy it to keep it, since it keeps growing after */
  items: StoredItem[];
  cacheKey: string;
  summaryInstruction?: string;
};

export type ModelStopReason = "done" | Extract<RunEndReason, "output_limit" | "content_filtered">;

export type ModelResponse = {
  items: ModelResponseItem[];
  stopReason: ModelStopReason;
  info: ModelResponseInfo;
};

export type ModelResponseItem =
  | { kind: "assistant"; content: { text: string }; providerItem: ProviderItem }
  | { kind: "reasoning"; content: null; providerItem: ProviderItem }
  | { kind: "tool_call"; content: { name: string; arguments: string }; providerItem: ProviderItem }
  | { kind: "web_search"; content: null; providerItem: ProviderItem }
  | { kind: "other"; content: null; providerItem: ProviderItem };

export type ProviderErrorKind = Extract<RunEndReason, "provider_unavailable" | "provider_error" | "context_limit">;

export class ProviderError extends Error {
  override name = "ProviderError";
  readonly endReason: ProviderErrorKind;
  /** How long the provider asked us to wait before retrying, when it said. */
  readonly retryAfterMs: number | undefined;
  constructor(endReason: ProviderErrorKind, message: string, retryAfterMs?: number) {
    super(message);
    this.endReason = endReason;
    this.retryAfterMs = retryAfterMs;
  }
}
