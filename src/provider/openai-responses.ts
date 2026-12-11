// provider/openai-responses.ts: everything for OpenAI's Responses API
//
// Builds each request from the request items, sends it, and turns the reply back into Protege's terms.
// The prompt's instructions go first, as a developer message; Protege's notes (reminder, knowledge, clear,
// compaction, stopped) are developer messages too; nothing is stored at OpenAI (store: false);
// the cache key is sent as prompt_cache_key; summarize is sent last, with tool_choice "none".
// Its settings live here, not in protege.yaml.

import type { CallModel } from "./index.ts";

// ── Settings ──

/** Passed explicitly, so an OPENAI_BASE_URL on your machine can't send your key elsewhere */
const BASE_URL = "https://api.openai.com/v1";
const MODEL = "gpt-6.2-sol";
const REASONING_EFFORT = "medium";
/** undefined = left out of the request, so the model's own maximum applies */
const MAX_OUTPUT_TOKENS: number | undefined = undefined;

/** Makes callModel for OpenAI's Responses API */
export function createCallModel(apiKey: string): CallModel { throw new Error("not built yet"); }