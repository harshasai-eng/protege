import OpenAI, { APIConnectionError, APIError, APIUserAbortError } from "openai";
import type {
  FunctionTool,
  Response,
  ResponseCreateParamsStreaming,
  ResponseInputItem,
  ResponseOutputItem,
} from "openai/resources/responses/responses";
import type { Json } from "../protocol/index.ts";
import type { StoredItem, ToolDefinition } from "../storage/index.ts";
import {
  ProviderError,
  type ClassifyAttempt,
  type ClassifyPrompt,
  type ModelAttempt,
  type ModelRequest,
  type ModelResponse,
  type ModelResponseItem,
  type ModelStopReason,
} from "./index.ts";

const BASE_URL = "https://api.openai.com/v1";
const MODEL = "gpt-6.2-sol";
const REASONING_EFFORT = "medium";

const MAX_OUTPUT_TOKENS: number | undefined = undefined;

/** The cheapest tier, for yes/no questions, without reasoning: they're judged at a glance. */
const CLASSIFY_MODEL = "gpt-6-luna";

/** Marks the native items this adapter saves in providerItem, and the only ones it replays as they came. */
const API = "openai-responses";

/** Above this many input tokens the conversation is compacted: well under the 272K at which the whole request is
 *  billed at double the input rate. */
export const OPENAI_COMPACT_ABOVE_TOKENS = 200_000;

export function createOpenAIAttempt(apiKey: string): ModelAttempt {
  // Retries belong to withRetries, which knows about cancellation and tells the client.
  const client = new OpenAI({ apiKey, baseURL: BASE_URL, maxRetries: 0 });

  return async (request, signal) => readResponse(await streamResponse(client, buildRequestBody(request), signal));
}

export function createOpenAIClassifyAttempt(apiKey: string): ClassifyAttempt {
  const client = new OpenAI({ apiKey, baseURL: BASE_URL, maxRetries: 0 });

  return async (prompt, signal) => readAnswerText(await streamResponse(client, buildClassifyBody(prompt), signal));
}

/** Streamed, then read whole, as the Anthropic adapter does, so a long reply never leaves the connection idle. The
 *  raw events, not the SDK's stream helper, whose response adds parsed fields that would be saved and sent back. */
async function streamResponse(client: OpenAI, body: ResponseCreateParamsStreaming, signal: AbortSignal): Promise<Response> {
  let response: Response | null = null;

  try {
    const events = await client.responses.create(body, { signal });

    for await (const event of events) {
      if (event.type === "response.completed" || event.type === "response.incomplete" || event.type === "response.failed") {
        response = event.response;
      }
    }
  } catch (error) {
    throw classifyError(error);
  }

  if (response === null) {
    throw new ProviderError("provider_unavailable", "The response ended before it finished");
  }

  return response;
}

/** Stateless: the whole view goes every time, and nothing is stored at OpenAI. */
export function buildRequestBody(request: ModelRequest): ResponseCreateParamsStreaming {
  const { prompt, items, cacheKey, summaryInstruction } = request;
  const input = toInput(items);

  // A summary call is the same request with the instruction last, tool_choice included, so its prefix matches the
  // cache. The instruction says not to call tools, and summarize rejects a reply that does.
  if (summaryInstruction !== undefined) {
    input.push({ role: "developer", content: summaryInstruction });
  }

  return {
    model: MODEL,
    instructions: prompt.instructions === "" ? null : prompt.instructions,
    input,
    // The session's own tools, the same on every request, so they stay in the cached prefix.
    tools: prompt.tools.map(functionTool),
    tool_choice: "auto",
    stream: true,
    store: false,
    include: ["reasoning.encrypted_content"],
    prompt_cache_key: cacheKey,
    reasoning: { effort: REASONING_EFFORT },
    ...(MAX_OUTPUT_TOKENS !== undefined && { max_output_tokens: MAX_OUTPUT_TOKENS }),
  };
}

/** The answer must match the schema exactly. Nothing is kept at OpenAI. */
export function buildClassifyBody(prompt: ClassifyPrompt): ResponseCreateParamsStreaming {
  return {
    model: CLASSIFY_MODEL,
    instructions: prompt.instructions,
    input: [{ role: "user", content: prompt.input }],
    text: { format: { type: "json_schema", name: "answers", schema: prompt.schema, strict: true } },
    stream: true,
    store: false,
    reasoning: { effort: "none" },
  };
}

/** The model's own items go back exactly as they came; Protege's become messages, and another API's are rebuilt. */
function toInput(items: StoredItem[]): ResponseInputItem[] {
  // A tool output names its call by the call's call_id, from the call's item.
  const callIds = new Map<number, string>();

  return items.flatMap((item): ResponseInputItem[] => {
    switch (item.kind) {
      case "user":
        return [{ role: "user", content: item.content.text }];

      case "assistant":
      case "reasoning":
      case "web_search":
      case "other": {
        const replayed = replay(item);
        return replayed === null ? [] : [replayed];
      }

      case "tool_call": {
        const call = replay(item);

        if (call?.type !== "function_call") {
          throw new Error(`Tool call ${item.itemId} isn't a function call`);
        }

        callIds.set(item.itemId, call.call_id);
        return [call];
      }

      case "tool_output": {
        const callId = callIds.get(item.callItemId);

        if (callId === undefined) {
          throw new Error(`Tool output ${item.itemId} has no call before it`);
        }

        const { output, image } = item.content;

        return [
          {
            type: "function_call_output",
            call_id: callId,
            output: image
              ? [
                  { type: "input_text", text: output },
                  { type: "input_image", image_url: `data:${image.mediaType};base64,${image.data}`, detail: "auto" },
                ]
              : output,
          },
        ];
      }

      // Text Protege wrote for the model to read as it is.
      case "reminder":
      case "stopped":
      case "knowledge":
        return [{ role: "developer", content: item.content.text }];

      // The model's own summary, partly from tool outputs, so it carries no more authority than the conversation it
      // replaced.
      case "compaction":
        return [{ role: "user", content: item.content.summary }];

      // Tools a search added: placed where they were added, not in tools, so everything before stays
      // cached. They're usable from this point on. A search that added none sends nothing.
      case "added_tools":
        return item.content.tools.length === 0
          ? []
          : [{ type: "additional_tools", role: "developer", tools: item.content.tools.map(functionTool) }];
    }
  });
}

function functionTool(tool: ToolDefinition): FunctionTool {
  return { type: "function", name: tool.name, description: tool.description, parameters: asObject(tool.parameters), strict: tool.strict ?? true };
}

/** A model item's native form as it came. One another API saved is rebuilt from Protege's content: its text, and its
 *  tool calls with a call_id made from the item's id and no `id`, since that would pair the call with a reasoning item.
 *  Its reasoning and server items, which only that API can read, are dropped. */
function replay(item: StoredItem): ResponseInputItem | null {
  if (item.providerItem?.api === API) {
    return item.providerItem.data as ResponseInputItem;
  }

  switch (item.kind) {
    case "assistant":
      return item.content.text === "" ? null : { role: "assistant", content: item.content.text };
    case "tool_call":
      return { type: "function_call", call_id: `call_protege_${item.itemId}`, name: item.content.name, arguments: item.content.arguments };
    default:
      return null;
  }
}

/** Tool parameters are JSON Schema objects; the API types them as a plain object. */
function asObject(json: Json): { [key: string]: unknown } {
  if (typeof json !== "object" || json === null || Array.isArray(json)) {
    throw new Error("Tool parameters must be an object");
  }

  return json;
}

/** Translates the response; a failed or unfinished one is a ProviderError. */
export function readResponse(response: Response): ModelResponse {
  throwIfFailed(response);
  const { usage } = response;

  return {
    items: response.output.map(toModelItem),
    stopReason: stopReason(response),
    info: {
      model: response.model,
      tokens: usage
        ? { input: usage.input_tokens, output: usage.output_tokens, cached: usage.input_tokens_details.cached_tokens }
        : null,
    },
  };
}

/** The text of a finished answer. One cut off or refused has no answer to read, so it's a provider_error. */
export function readAnswerText(response: Response): string {
  throwIfFailed(response);

  if (response.status !== "completed") {
    throw new ProviderError("provider_error", `The answer ended ${response.status}`);
  }

  const parts = response.output.flatMap((item) => (item.type === "message" ? item.content : []));

  if (parts.some((part) => part.type === "refusal")) {
    throw new ProviderError("provider_error", "The model refused to answer");
  }

  return parts.map((part) => (part.type === "output_text" ? part.text : "")).join("");
}

/** A failed response is a ProviderError, retryable when the server blamed itself. */
function throwIfFailed(response: Response): void {
  if (response.status === "failed") {
    const busy = BUSY_CODES.has(response.error?.code ?? "");
    throw new ProviderError(busy ? "provider_unavailable" : "provider_error", response.error?.message ?? "The response failed");
  }
}

function stopReason(response: Response): ModelStopReason {
  if (response.status === "completed") {
    return "done";
  }

  if (response.status === "incomplete") {
    const reason = response.incomplete_details?.reason;

    if (reason === "max_output_tokens") return "output_limit";
    if (reason === "content_filter") return "content_filtered";
  }

  throw new ProviderError("provider_error", `The response ended ${response.status}`);
}

function toModelItem(item: ResponseOutputItem): ModelResponseItem {
  const providerItem = { api: API, data: item };

  switch (item.type) {
    case "message": {
      // A refusal is kept as the reply's text.
      const text = item.content.map((part) => (part.type === "output_text" ? part.text : part.refusal)).join("");
      return { kind: "assistant", content: { text }, providerItem };
    }
    case "function_call":
      return { kind: "tool_call", content: { name: item.name, arguments: item.arguments }, providerItem };
    case "reasoning":
      return { kind: "reasoning", content: null, providerItem };
    case "web_search_call":
      return { kind: "web_search", content: null, providerItem };
    default:
      return { kind: "other", content: null, providerItem };
  }
}

/** The error codes OpenAI sends for being busy, in a failed response or mid-stream without a status. */
const BUSY_CODES = new Set(["server_error", "rate_limit_exceeded"]);

/** An account out of credit or over its usage limit, as Codex names them. */
const QUOTA_CODES = new Set(["insufficient_quota", "credit_balance_exhausted", "organization_usage_limit_exceeded"]);

/** Busy or unreachable is worth retrying; a request the API refused is not. A cancel stays a cancel. */
export function classifyError(error: unknown): unknown {
  if (error instanceof APIUserAbortError) {
    return error;
  }

  // Includes timeouts. A stream whose connection dropped, or that sent nothing for 5 minutes (fetch's body timeout),
  // fails with fetch's own error, which Anthropic's SDK wraps as a connection error and OpenAI's doesn't; only its
  // words say which.
  if (error instanceof APIConnectionError || (error instanceof TypeError && error.message === "terminated")) {
    return new ProviderError("provider_unavailable", error.message);
  }

  if (error instanceof APIError) {
    const status = error.status ?? 0;

    // An exhausted quota comes as a 429 too, but waiting won't lift it.
    if (QUOTA_CODES.has(error.code ?? "") || QUOTA_CODES.has(error.type ?? "")) {
      return new ProviderError("provider_error", error.message);
    }

    if (status === 429 || status >= 500 || BUSY_CODES.has(error.code ?? "")) {
      return new ProviderError("provider_unavailable", error.message, retryAfterMs(error));
    }

    if (status === 400 && error.code === "context_length_exceeded") {
      return new ProviderError("context_limit", error.message);
    }

    return new ProviderError("provider_error", error.message);
  }

  // Not from the API: a bug, which session ends as internal_error.
  return error;
}

/** The provider's retry-after-ms header. A missing or garbled one is no hint. */
function retryAfterMs(error: APIError): number | undefined {
  const header = error.headers?.get("retry-after-ms");

  if (header === null || header === undefined) {
    return undefined;
  }

  const ms = Number(header);
  return Number.isFinite(ms) && ms >= 0 ? ms : undefined;
}