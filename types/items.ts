import type { Mode } from "./session.ts";

// Items: the session's history, one row each
// The model's items keep OpenAI's Responses format; the ones Protege writes have pg: types
// item_json is what the model sees exactly; meta holds everything Protege knows about an item

export type ItemType =
  | "message:user"
  | "message:task"
  | "message:assistant"
  | "reasoning"
  | "function_call"
  | "web_search_call"
  | "function_call_output"
  | "pg:agent_setup"
  | "pg:reminder"
  | "pg:mode"
  | "pg:run_note"
  | "pg:compaction"
  | "pg:clear"
  | (string & {}); // any other type the provider returns, kept as is

/** An item as saved */
export interface Item {
  sessionId: string;
  seq: number;
  runIndex: number | null; // null only for the setup
  turnIndex: number | null;
  callId: string | null;
  createdAt: number; // when Protege made the item
  itemType: ItemType;
  itemJson: unknown;
  meta: Record<string, unknown> | null;
  providerResponseId: string | null;
  usage: Record<string, unknown> | null; // provider's raw usage
  callSettings: Record<string, unknown> | null;
}

/** Token counts in one shape, for any provider */
export interface Usage {
  inputTokens: number;
  outputTokens: number;
  cachedTokens?: number; // optional
  reasoningTokens?: number; // optional
}

// Each item type's meta
export interface SetupMeta {
  harnessVersion: string;
}
export interface ModeMeta {
  mode: Mode;
}
export interface CompactionMeta {
  kept: number[]; // items from before the summary that stay as is
  omitted: number[]; // turns the summarizer never saw
  tokensBefore: number;
  tokensAfter: number;
}
export interface OutputMeta {
  clearable: boolean;
  exitCode?: number;
  timedOut?: boolean;
  artifact?: true; // the full output was saved to the artifacts folder
  userResponse?:
  | { answers: { question: string; answer: string; typed: boolean }[] }   // ask_user
  | { approved: true; mode: "ask" | "auto" }                              // propose_plan, approved
  | { approved: false; feedback: string };                                // propose_plan, sent back
}

export interface ClearMeta {
  stubbed: number[];              // outputs shown as the stub from now on
  dropReasoningBefore: number;    // reasoning saved before this seq is left out
}

interface MetaByType {
  "pg:agent_setup": SetupMeta;
  "pg:mode": ModeMeta;
  "pg:clear": ClearMeta;
  "pg:compaction": CompactionMeta;
  function_call_output: OutputMeta;
}

interface NewFields {
  itemJson: unknown;
  turnIndex?: number | null;
  callId?: string | null;
  providerResponseId?: string | null;
  usage?: Record<string, unknown> | null;
  callSettings?: Record<string, unknown> | null;
  createdAt?: number; // when the item was made; storage uses the save time if left out
}

/**
 * An item to save; storage fills in its session, run, seq and (if left out) time.
 * The types that carry meta must carry their own shape; the rest carry none
 */
export type NewItem =
  | { [T in keyof MetaByType]: NewFields & { itemType: T; meta: MetaByType[T] } }[keyof MetaByType]
  | (NewFields & { itemType: ItemType; meta?: null });