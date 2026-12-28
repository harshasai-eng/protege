import type { RunEndReason } from "../protocol/index.ts";
import type { SessionPrompt, ProviderItem, ModelResponseInfo, StoredItem } from "../storage/index.ts";
import { ANTHROPIC_COMPACT_ABOVE_TOKENS, createAnthropicAttempt } from "./anthropic-messages.ts";
import { createOpenAIAttempt, OPENAI_COMPACT_ABOVE_TOKENS } from "./openai-responses.ts";

/** A model provider: how to call it, and compactAboveTokens, the estimated input tokens above which the conversation
 *  is compacted, which has to suit the model's context window and pricing */
export type Provider = { callModel: CallModel; compactAboveTokens: number };

/** The providers Protege can use; config's provider setting names one */
export type ProviderName = "openai" | "anthropic";

export function createProvider(name: ProviderName, apiKey: string): Provider {
  switch (name) {
    case "openai":
      return { callModel: withRetries(createOpenAIAttempt(apiKey)), compactAboveTokens: OPENAI_COMPACT_ABOVE_TOKENS };
    case "anthropic":
      return { callModel: withRetries(createAnthropicAttempt(apiKey)), compactAboveTokens: ANTHROPIC_COMPACT_ABOVE_TOKENS };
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
export function withRetries(attempt: ModelAttempt): CallModel {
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
