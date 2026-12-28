import Anthropic, { AnthropicError, APIConnectionError, APIError, APIUserAbortError } from "@anthropic-ai/sdk";
import { transformJSONSchema } from "@anthropic-ai/sdk/lib/transform-json-schema";
import type {
  BetaContentBlock,
  BetaBase64ImageSource,
  BetaContentBlockParam,
  BetaMessage,
  BetaMessageParam,
  BetaMessageStreamParams,
  BetaRequestToolAdditionBlock,
  BetaStopReason,
  BetaTextBlockParam,
  BetaTool,
  BetaToolResultBlockParam,
} from "@anthropic-ai/sdk/resources/beta/messages/messages";
import type { Message, MessageStreamParams } from "@anthropic-ai/sdk/resources/messages/messages";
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

const BASE_URL = "https://api.anthropic.com";
/** The middle tier, priced as the OpenAI adapter's gpt-6.2-sol: Opus and Fable cost two to four times as much. */
const MODEL = "claude-sonnet-5-5";
const EFFORT = "medium";

/** The most the model can write, so no reply is cut short. Output is billed as it's made, and rate limits count only
 *  what's generated. */
const MAX_OUTPUT_TOKENS = 128_000;

/** The cheapest tier, for yes/no questions, at low effort: they're judged at a glance. It thinks by default. */
const CLASSIFY_MODEL = "claude-haiku-5-5";
const CLASSIFY_EFFORT = "low";

/** Room for some thinking and an answer to every question: 400 answers come to a few thousand tokens. */
const CLASSIFY_MAX_OUTPUT_TOKENS = 16_000;

/** inline-tools lets a tool_addition carry a whole definition, so added tools needn't be declared up front.
 *  thinking-binding-controls allows drop_block. */
const BETAS = ["inline-tools-2026-09-15", "thinking-binding-controls-2026-08-01"];

/** Marks the native blocks this adapter saves in providerItem, and the only ones it replays as they came. */
const API = "anthropic-messages";

/** Stands in for a tool result with no text and no image. */
const NO_OUTPUT = "(no output)";

/** Above this many input tokens the conversation is compacted. Sonnet 5.5's window is 1M at one price, so this is a
 *  choice, for each request's cost and the model's focus. */
export const ANTHROPIC_COMPACT_ABOVE_TOKENS = 200_000;

type SystemBlock = BetaTextBlockParam | BetaRequestToolAdditionBlock;

export function createAnthropicAttempt(apiKey: string): ModelAttempt {
  // Only the key Protege loaded, to the official address, which the SDK would otherwise take from ANTHROPIC_BASE_URL.
  // Retries belong to withRetries, which knows about cancellation.
  const client = new Anthropic({ apiKey, baseURL: BASE_URL, maxRetries: 0 });

  return async (request, signal) => {
    let message: BetaMessage;

    // Streamed, then read whole: the SDK won't send a request that may run this long without streaming.
    try {
      message = await client.beta.messages.stream(buildRequestBody(request), { signal }).finalMessage();
    } catch (error) {
      throw classifyError(error);
    }

    return readResponse(message);
  };
}

export function createAnthropicClassifyAttempt(apiKey: string): ClassifyAttempt {
  const client = new Anthropic({ apiKey, baseURL: BASE_URL, maxRetries: 0 });

  return async (prompt, signal) => {
    let message: Message;

    // Streamed, then read whole, as a model call is, so a long answer never leaves the connection idle.
    try {
      message = await client.messages.stream(buildClassifyBody(prompt), { signal }).finalMessage();
    } catch (error) {
      throw classifyError(error);
    }

    return readAnswerText(message);
  };
}

/** The answer must match the schema exactly. The stable API: classify needs none of the betas a model call does. */
export function buildClassifyBody(prompt: ClassifyPrompt): MessageStreamParams {
  return {
    model: CLASSIFY_MODEL,
    max_tokens: CLASSIFY_MAX_OUTPUT_TOKENS,
    system: prompt.instructions,
    messages: [{ role: "user", content: prompt.input }],
    output_config: { effort: CLASSIFY_EFFORT, format: { type: "json_schema", schema: prompt.schema } },
  };
}

/** The text of a finished answer. One cut off or refused has no answer to read, so it's a provider_error. */
export function readAnswerText(message: Message): string {
  if (message.stop_reason !== "end_turn") {
    throw new ProviderError("provider_error", `The answer ended ${message.stop_reason}`);
  }

  return message.content.map((block) => (block.type === "text" ? block.text : "")).join("");
}

/** Stateless: the whole view goes every time. */
export function buildRequestBody(request: ModelRequest): BetaMessageStreamParams {
  const { prompt, items, summaryInstruction } = request;

  return {
    model: MODEL,
    max_tokens: MAX_OUTPUT_TOKENS,
    ...(prompt.instructions !== "" && { system: prompt.instructions }),
    // The session's own tools, the same on every request, so they stay in the cached prefix.
    ...(prompt.tools.length > 0 && { tools: prompt.tools.map(tool) }),
    messages: toMessages(items, summaryInstruction),
    // A thinking block is valid only while everything before it is unchanged. Protege only appends, except when an
    // upgrade refreshes a resumed session's prompt; then the API drops the old thinking rather than refusing them all.
    thinking: { type: "adaptive", block_binding: { prefix_mismatch_behavior: "drop_block" } },
    output_config: { effort: EFFORT },
    // One breakpoint that moves with the conversation. An hour rather than the default 5 minutes: a write costs 2×
    // rather than 1.25×, which pays off because a chat often pauses for longer than 5 minutes.
    cache_control: { type: "ephemeral", ttl: "1h" },
    betas: BETAS,
  };
}

/** Between two model replies, everything on the user's side goes as one user message, then Protege's own notes as one
 *  system message: Anthropic takes a system message only right after a user message and right before a reply, or
 *  last. A reply's blocks go back as one assistant message, in their order, so its thinking stays valid; only notes
 *  after the last reply ever move. A summary instruction is the last note. */
function toMessages(items: StoredItem[], summaryInstruction: string | undefined): BetaMessageParam[] {
  const messages: BetaMessageParam[] = [];
  let reply: BetaContentBlockParam[] = [];
  let user: BetaContentBlockParam[] = [];
  let notes: SystemBlock[] = [];
  // A tool output answers its call by the id in that call's block.
  const callIds = new Map<number, string>();

  function endReply() {
    if (reply.length > 0) messages.push({ role: "assistant", content: reply });
    reply = [];
  }

  function endUserSide() {
    if (user.length > 0) messages.push({ role: "user", content: user });

    if (notes.length > 0) {
      if (messages.at(-1)?.role !== "user") {
        throw new Error("Protege's notes have no user message before them");
      }

      messages.push({ role: "system", content: notes });
    }

    user = [];
    notes = [];
  }

  for (const item of items) {
    switch (item.kind) {
      case "assistant":
      case "reasoning":
      case "tool_call":
      case "web_search":
      case "other": {
        // Before the user side ends, so an item dropped from another API's reply doesn't split it.
        const block = replay(item);
        if (block === null) break;
        endUserSide();
        if (block.type === "tool_use") callIds.set(item.itemId, block.id);
        reply.push(block);
        break;
      }

      case "tool_output": {
        endReply();
        const callId = callIds.get(item.callItemId);

        if (callId === undefined) {
          throw new Error(`Tool output ${item.itemId} has no call before it`);
        }

        // Anthropic wants a reply's results first in the next user message; they always come straight after it.
        if (user.some((block) => block.type !== "tool_result")) {
          throw new Error(`Tool output ${item.itemId} comes after other user content`);
        }

        user.push(toolResult(callId, item));
        break;
      }

      // The user's words, why a run stopped, and a summary the model wrote: these can come between a reply and the next
      // tool results, where a system message can't go.
      case "user":
      case "stopped":
        endReply();
        user.push(...text(item.content.text));
        break;
      case "compaction":
        endReply();
        user.push(...text(item.content.summary));
        break;

      case "reminder":
      case "knowledge":
        endReply();
        notes.push(...text(item.content.text));
        break;

      // Tools a search added: inline, so tools and everything before stay cached. Usable from this point on.
      case "added_tools":
        endReply();
        notes.push(...item.content.tools.map(toolAddition));
        break;
    }
  }

  endReply();
  if (summaryInstruction !== undefined) notes.push(...text(summaryInstruction));
  endUserSide();

  return messages;
}

/** Empty text blocks are refused, so none is sent. */
function text(value: string): BetaTextBlockParam[] {
  return value === "" ? [] : [{ type: "text", text: value }];
}

/** A result with no content is refused, so an empty one says so. */
function toolResult(callId: string, item: Extract<StoredItem, { kind: "tool_output" }>): BetaToolResultBlockParam {
  const { output, image } = item.content;
  const mediaType = image?.mediaType as BetaBase64ImageSource["media_type"];
  const imageBlock = image ? [{ type: "image" as const, source: { type: "base64" as const, media_type: mediaType, data: image.data } }] : [];
  const content = [...text(output), ...imageBlock];

  return {
    type: "tool_result",
    tool_use_id: callId,
    content: content.length > 0 ? content : text(NO_OUTPUT),
    is_error: item.metadata !== null,
  };
}

/** Strict mode takes only part of JSON Schema, so the SDK's own conversion moves the rest, such as minimum and
 *  minLength, into descriptions the model reads. The tool still checks its full schema when called. */
function tool(definition: ToolDefinition): BetaTool {
  const strict = definition.strict ?? true;
  const schema = asObject(definition.parameters);

  return {
    name: definition.name,
    description: definition.description,
    input_schema: (strict ? transformJSONSchema(schema) : schema) as BetaTool.InputSchema,
    strict,
  };
}

function toolAddition(definition: ToolDefinition): BetaRequestToolAdditionBlock {
  return { type: "tool_addition", tool: { type: "tool_definition", definition: tool(definition) } };
}

/** A model item's native block as it came. One another API saved is rebuilt from Protege's content: its text and tool
 *  calls, with an id made from the item's, while its reasoning and server items, which only that API can read, are
 *  dropped. */
function replay(item: StoredItem): BetaContentBlockParam | null {
  if (item.providerItem?.api === API) {
    return item.providerItem.data as BetaContentBlockParam;
  }

  switch (item.kind) {
    case "assistant":
      return text(item.content.text)[0] ?? null;
    case "tool_call":
      return { type: "tool_use", id: `toolu_protege_${item.itemId}`, name: item.content.name, input: toolInput(item.content.arguments) };
    default:
      return null;
  }
}

/** A call cut off at the output limit can leave its arguments unfinished; it never ran, so {} stands in. */
function toolInput(args: string): { [key: string]: unknown } {
  try {
    const parsed: unknown = JSON.parse(args);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as { [key: string]: unknown }) : {};
  } catch {
    return {};
  }
}

/** Tool parameters are JSON Schema objects; the API types them as an object schema. */
function asObject(json: Json): { [key: string]: unknown } {
  if (typeof json !== "object" || json === null || Array.isArray(json)) {
    throw new Error("Tool parameters must be an object");
  }

  return json;
}

/** Translates the response. A thinking block cut off mid-stream has an empty signature and would be refused on every
 *  later request, so it isn't kept; a refusal keeps nothing, since it can stop mid-block too. */
export function readResponse(message: BetaMessage): ModelResponse {
  const { usage } = message;
  const cached = usage.cache_read_input_tokens ?? 0;
  const info = {
    model: message.model,
    // Input counts the cache too, as OpenAI's does.
    tokens: { input: usage.input_tokens + cached + (usage.cache_creation_input_tokens ?? 0), output: usage.output_tokens, cached },
  };

  if (message.stop_reason === "refusal") {
    return { items: [], stopReason: "content_filtered", info };
  }

  const blocks = message.content.filter((block) => !(block.type === "thinking" && block.signature === ""));
  return { items: blocks.map(toModelItem), stopReason: stopReason(message.stop_reason), info };
}

function stopReason(reason: BetaStopReason | null): ModelStopReason {
  switch (reason) {
    case "end_turn":
    case "tool_use":
      return "done";
    case "max_tokens":
    case "model_context_window_exceeded":
      return "output_limit";
    default:
      throw new ProviderError("provider_error", `The response ended ${reason}`);
  }
}

function toModelItem(block: BetaContentBlock): ModelResponseItem {
  const providerItem = { api: API, data: block };

  switch (block.type) {
    case "text":
      return { kind: "assistant", content: { text: block.text }, providerItem };
    case "tool_use":
      return { kind: "tool_call", content: { name: block.name, arguments: JSON.stringify(block.input) }, providerItem };
    case "thinking":
    case "redacted_thinking":
      return { kind: "reasoning", content: null, providerItem };
    default:
      return { kind: "other", content: null, providerItem };
  }
}

/** The error types Anthropic sends for being busy, which also arrive mid-stream, without a status. */
const BUSY_TYPES = new Set(["overloaded_error", "rate_limit_error", "api_error"]);

/** How the SDK says a stream closed before the message finished: before any event, or before the message's last. */
const CLOSED_EARLY = ["request ended without sending any chunks", "stream ended without producing a Message"];

/** The monthly spend cap of the account's tier, and a contract's. */
const SPEND_LIMIT_CODES = new Set(["enforced_spend_limit_reached", "contract_spend_limit_reached"]);

/** Busy or unreachable is worth retrying; a request the API refused is not. A cancel stays a cancel. */
export function classifyError(error: unknown): unknown {
  if (error instanceof APIUserAbortError) {
    return error;
  }

  // Includes timeouts.
  if (error instanceof APIConnectionError) {
    return new ProviderError("provider_unavailable", error.message);
  }

  if (error instanceof APIError) {
    const status = error.status ?? 0;

    // A spending cap comes as a 429 too, but waiting won't lift it.
    if (error.errorCode !== null && SPEND_LIMIT_CODES.has(error.errorCode)) {
      return new ProviderError("provider_error", error.message);
    }

    if (status === 429 || status >= 500 || (error.type !== null && BUSY_TYPES.has(error.type))) {
      return new ProviderError("provider_unavailable", error.message, retryAfterMs(error));
    }

    // It shares its type with every other bad request, so only its words say which.
    if (status === 400 && error.message.includes("prompt is too long")) {
      return new ProviderError("context_limit", error.message);
    }

    return new ProviderError("provider_error", error.message);
  }

  // The SDK's own error, not the API's, so only its words say which.
  if (error instanceof AnthropicError && CLOSED_EARLY.some((words) => error.message.startsWith(words))) {
    return new ProviderError("provider_unavailable", "The response ended before it finished");
  }

  // Not from the API: a bug, which session ends as internal_error.
  return error;
}

/** The provider's retry-after header, in seconds. A missing or garbled one is no hint. */
function retryAfterMs(error: APIError): number | undefined {
  const header = error.headers?.get("retry-after");

  if (header === null || header === undefined) {
    return undefined;
  }

  const seconds = Number(header);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : undefined;
}
