import type { RunEndReason } from "../protocol/index.ts";
import type { SessionPrompt, ProviderItem, ModelResponseInfo, StoredItem } from "../storage/index.ts";
import { createOpenAIAttempt, OPENAI_CACHE_RETENTION_MS, OPENAI_COMPACT_ABOVE_TOKENS } from "./openai-responses.ts";

/** A model provider: how to call it, and the limits context works within for it */
export type Provider = { callModel: CallModel } & ContextLimits;

/** cacheRetentionMs: how long the provider keeps a request's prefix cached, after which the next request pays for all
 *  of it. compactAboveTokens: the estimated input tokens above which the conversation is compacted, which suits the
 *  model's context window and pricing */
export type ContextLimits = { cacheRetentionMs: number; compactAboveTokens: number };

export function createProvider(apiKey: string): Provider {
  return {
    callModel: withRetries(createOpenAIAttempt(apiKey)),
    cacheRetentionMs: OPENAI_CACHE_RETENTION_MS,
    compactAboveTokens: OPENAI_COMPACT_ABOVE_TOKENS,
  };
}

/** A busy provider is tried this many more times before the run ends provider_unavailable. */
const MAX_RETRIES = 4;
/** The first backoff; each later one doubles. */
const FIRST_RETRY_MS = 1000;
/** No wait is longer, even when the provider asks for one. */
const MAX_RETRY_WAIT_MS = 60_000;

/** Retries only provider_unavailable. Anything else, or the last failure, is thrown as is. */
export function withRetries(attempt: ModelAttempt): CallModel {
  return async (request, signal, onRetry) => {
    for (let retry = 0; ; retry++) {
      try {
        return await attempt(request, signal);
      } catch (error) {
        const busy = error instanceof ProviderError && error.endReason === "provider_unavailable";

        if (!busy || retry === MAX_RETRIES) {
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
  items: ModelRequestItem[];
  cacheKey: string;
  summaryInstruction?: string;
};

export type ModelRequestItem = StoredItem & {
  cleared: boolean;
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
