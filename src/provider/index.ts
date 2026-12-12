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

import type { EndReason } from "../api/index.ts";
import type { Image, Prompt, ProviderItem, ResponseInfo, StoredItem } from "../storage/index.ts";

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

/** One item of the model's view: a stored item, as context/ hands it over. Providers use kind, content and
 *  provider (null = build from kind and content), and ignore the rest; context/ reads engine, runIndex and turnIndex.
 *  Each provider turns each kind into its API's form, adding no words of its own */
export type RequestItem = StoredItem & {
  image: Image | null;                                      // only a tool output's, loaded from its artifact
  cleared: boolean;                                         // its content is the clear stub; for context/, providers ignore it
};

// ── 3. The reply ──

/** What the model gave back, and why it stopped */
export type ModelReply = {
  items: ReplyItem[];
  stopReason: "done" | Extract<EndReason, "output_limit" | "content_filtered">; // done = finished; the others end the run with that reason
  response: ResponseInfo; // storage's type; saved as engine.response
};

/** The kinds a reply can hold, with storage's content shapes and the provider's own item.
 *  No engine: the session adds it (the usage goes on the first item). A refusal is assistant text */
export type ReplyItem =
  | { kind: "assistant"; content: { text: string }; provider: ProviderItem }
  | { kind: "reasoning"; content: null; provider: ProviderItem }
  | { kind: "tool_call"; content: { name: string; arguments: string }; provider: ProviderItem }
  | { kind: "web_search"; content: null; provider: ProviderItem }
  | { kind: "other"; content: null; provider: ProviderItem };

// ── 4. Errors ──

/** The end reasons a provider failure can give */
export type ProviderErrorKind = Extract<EndReason, "provider_unavailable" | "provider_error" | "context_limit">;

/** callModel failed; endReason is how the run ends */
export class ProviderError extends Error {
  override name = "ProviderError";
  readonly endReason: ProviderErrorKind;
  constructor(endReason: ProviderErrorKind, message: string) {
    super(message);
    this.endReason = endReason;
  }
}