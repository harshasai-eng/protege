import type { RunEndReason } from "../protocol/index.ts";
import type { SessionPrompt, ProviderItem, ModelResponseInfo, StoredItem } from "../storage/index.ts";
import { createOpenAIAttempt } from "./openai-responses.ts";

/** How long the provider keeps a request's prefix cached. After that, the next request pays for all of it. */
export const CACHE_RETENTION_MS = 30 * 60 * 1000;

/** Above this many input tokens the conversation is compacted: well under the 272K at which the
 *  whole request is billed at double the input rate. */
export const COMPACT_ABOVE_TOKENS = 200_000;

export function createCallModel(apiKey: string): CallModel {
  return withRetries(createOpenAIAttempt(apiKey));
}

function withRetries(attempt: ModelAttempt): CallModel {
  throw new Error("not built yet");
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
  constructor(endReason: ProviderErrorKind, message: string) {
    super(message);
    this.endReason = endReason;
  }
}
