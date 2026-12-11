// provider/index.ts: talking to the model, behind one contract
//
// Callers see only this function and these types, never the provider's own API.
// Each provider is one file that handles everything for it, its settings included.
// Today there is one: openai-responses.ts (OpenAI's Responses API).
//
// Contents:
//   1. createCallModel() and callModel
//   2. The request
//   3. The reply
//   4. Errors

import type { ItemBody, Prompt, ProviderItem } from "../storage/index.ts";

// ── 1. createCallModel() and callModel ──

/** Makes callModel for the provider in use. Built once in api/ */
export { createCallModel } from "./openai-responses.ts";

/** Sends one request and returns the whole reply. Retries on its own, calling onRetry before each wait.
 *  Fails with a ProviderError, after retrying the failures worth retrying.
 *  Cancelling (signal) fails at once with the signal's abort error */
export type CallModel = (request: ModelRequest, signal: AbortSignal, onRetry: () => void) => Promise<ModelReply>;

// ── 2. The request ──
// The model, reasoning effort and output limit are the provider file's own settings

export type ModelRequest = {
  prompt: Prompt;        // the session's prompt; web search is always added to its tools
  items: RequestItem[];  // the model's view, in order
  cacheKey: string;      // the session id
  summarize?: string;    // for the summarizer: its instruction, sent last; tools are still sent, but none can be called
};

/** One item of the model's view: storage's item, as context/ hands it over.
 *  Each provider turns each kind into its API's form, adding no words of its own */
export type RequestItem = ItemBody & {
  itemId: number;
  provider: ProviderItem | null;                            // the row's provider column; null = build from kind and content
  image: { mediaType: string; bytes: Uint8Array } | null;   // only a tool output's, loaded from its artifact
};

// ── 3. The reply ──

/** What the model gave back, and why it stopped */
export type ModelReply = {
  items: ReplyItem[];
  stopReason: "done" | "output_limit" | "content_filtered"; // done = finished; the others end the run with that reason
  response: ResponseInfo; // saved as engine.response
};

/** Storage's item shapes, each with the provider's own item; mirrors RequestItem. A refusal is assistant text */
export type ReplyItem =
  Extract<ItemBody, { kind: "assistant" | "reasoning" | "tool_call" | "web_search" | "other" }>
  & { provider: ProviderItem };

/** Which model answered and how many tokens it used, in Protege's terms; each provider converts its own.
 *  A count the provider didn't report is null, never 0 */
export type ResponseInfo = {
  model: string; // as reported; the one requested if none was
  tokens: {
    input: number;         // all input tokens, cached included
    output: number;        // all output tokens, reasoning included
    cached: number | null; // read from the cache
  } | null;
};

// ── 4. Errors ──

/** Each is an EndReason */
export type ProviderErrorKind = "provider_unavailable" | "provider_error" | "context_limit";

/** callModel failed. kind is the run's end reason if the run must stop
 *  (session/ compacts and tries again first on context_limit) */
export class ProviderError extends Error {
  override name = "ProviderError";
  readonly kind: ProviderErrorKind;
  constructor(kind: ProviderErrorKind, message: string) {
    super(message);
    this.kind = kind;
  }
}