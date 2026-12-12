// storage/index.ts: everything Protege keeps, behind one contract
//
// Callers see only these functions and types, never the database. Every call returns a Promise.
// Only session/ writes runs, items and artifacts. Storage sets every timestamp itself: callers never pass one
//
// Contents:
//   1. Setup, the error log and opening
//   2. Domains
//   3. Sessions and holds
//   4. Runs
//   5. Items
//   6. Artifacts
//   The types, under the calls that use them
//   7. Errors

import type { EndReason, Json, Mode, Outcome, StopReason, Task, ToolError } from "../api/index.ts";

// ── 1. Setup, the error log and opening ──
// These take the home folder and work before the database opens

/** A problem line if the home folder is missing or not private (Mac and Linux); none = fine */
export async function checkHome(home: string): Promise<string | null> { throw new Error("not built yet"); }

/** Creates the home folder if missing and makes it private (Mac and Linux). Safe to repeat */
export async function prepareHome(home: string): Promise<void> { throw new Error("not built yet"); }

/** Takes setup.lock; call after prepareHome. false = setup is already running */
export async function holdSetup(home: string): Promise<boolean> { throw new Error("not built yet"); }

/** A problem line if the database is missing, needs updating, or was made by a newer Protege;
 *  none = fine */
export async function checkDatabase(home: string): Promise<string | null> { throw new Error("not built yet"); }

/** Creates the database, or backs it up and updates it.
 *  Fails with the problem line, changing nothing, if a newer Protege made it */
export async function prepareDatabase(home: string): Promise<void> { throw new Error("not built yet"); }

/** Lets go of setup.lock. Never fails */
export async function releaseSetup(home: string): Promise<void> { throw new Error("not built yet"); }

/** Opens the database; call only after checkDatabase found no problem. Never creates or updates it */
export async function openStorage(home: string): Promise<Storage> { throw new Error("not built yet"); }

/** Writes one error to logs/error.log. Never fails; writes nothing if the home folder is missing */
export async function logError(home: string, error: unknown, where?: string): Promise<void> { throw new Error("not built yet"); }

/** What openStorage() gives back */
export interface Storage {
  // ── 2. Domains ──
  // The API trims and checks a new name; storage matches names ignoring case

  /** Every domain, most recently used (or created) first */
  listDomains(): Promise<DomainRow[]>;

  /** Saves a new domain; false = the name is taken (ignoring case) */
  createDomain(name: string): Promise<boolean>;

  /** The domain with this name, ignoring case; none = no such domain */
  findDomain(name: string): Promise<DomainRow | null>;

  // ── 3. Sessions and holds ──
  // A session is saved by its first beginRun. Sub-agents take no holds

  /** This folder's open interactive sessions, most recently active first */
  listOpenSessions(cwd: string): Promise<SessionListRow[]>;

  /** Holds the session; false = already held (in_use), by anyone.
   *  Call before saving, reading or repairing a session */
  holdSession(id: string): Promise<boolean>;

  /** Any saved session, closed ones and sub-agents included (the caller checks); none = no such id */
  getSession(id: string): Promise<SessionRow | null>;

  /** Saves what changed. Only for a saved session: before its first run, pass them in beginRun's newSession */
  updateSession(id: string, changes: SessionChanges): Promise<void>;

  /** Closes the session for good, saving how it went (for mark) */
  closeSession(id: string, outcome: SessionOutcome): Promise<void>;

  /** Lets go of the session. Never fails; does nothing if this client doesn't hold it */
  releaseSession(id: string): Promise<void>;

  // ── 4. Runs ──

  /** Starts a run: saves the session (first run only), the run and your message, together.
   *  Returns the run's number and the saved message */
  beginRun(start: RunStart): Promise<{ runIndex: number; message: StoredItem }>;

  /** Ends a run: saves its last items and how it ended, together.
   *  Returns the saved items (send them live, or add them to what resume loaded) */
  endRun(end: RunEnd): Promise<StoredItem[]>;

  // ── 5. Items ──
  // Never changed or deleted. Storage never looks inside content, provider or engine

  /** Saves items to a run that's going, in order, together; returns them with their ids */
  addItems(sessionId: string, runIndex: number, items: NewItem[]): Promise<StoredItem[]>;

  /** Every item of a session, in order (compactions hide none) */
  listItems(sessionId: string): Promise<StoredItem[]>;

  // ── 6. Artifacts ──
  // A file kept for one tool call: a long output's full text, or an image copy. Never busy.
  // Its name is "<callItemId>.<ext>" ("57.txt"), unique within its session

  /** Saves one call's file and returns its name. ext: without the dot ("txt", "png").
   *  Saving again replaces it */
  saveArtifact(sessionId: string, callItemId: number, ext: string, bytes: Uint8Array): Promise<string>;

  /** The session's file with this name; none = nothing is saved under it */
  readArtifact(sessionId: string, name: string): Promise<Uint8Array | null>;
}

// ── findDomain(), listDomains() ──

export type DomainRow = { id: number; name: string };

// ── readArtifact() ──

/** An image: a tool output's, as loaded from its artifact */
export type Image = { mediaType: string; bytes: Uint8Array };

// ── getSession(), closeSession() ──

export type SessionKind = "interactive" | "worker" | "subagent";

/** What the model is given at the start, saved whole */
export type Prompt = { version: string; instructions: string; tools: ToolDefinition[] };

/** A tool as the model sees it: in Prompt, and in added_tools items */
export type ToolDefinition = { name: string; description: string; parameters: Json };

export type SessionOutcome = { outcome: Outcome; note: string | null };

/** A sub-agent's parent: the session and the call_agent call that started it */
export type ParentCall = { sessionId: string; callItemId: number };

export type SessionRow = {
  id: string;
  domain: DomainRow;
  cwd: string;
  kind: SessionKind;
  parent: ParentCall | null; // sub-agents only
  createdAt: string;    // the first run's start
  lastActiveAt: string; // the last saved item's time (mid-run: the run's start)
  title: string; // the first message, cut short
  mode: Mode;
  tasks: Task[];
  prompt: Prompt;
  closedAt: string | null;  // none = open
  outcome: SessionOutcome | null;
  unfinishedRun: number | null; // a run that never ended; none = every run ended
};

// ── listOpenSessions() ──

/** One row in a list of sessions */
export type SessionListRow = { id: string; domain: DomainRow; lastActiveAt: string; title: string };

// ── updateSession() ──

export type SessionChanges = { mode?: Mode; tasks?: Task[]; prompt?: Prompt };

// ── beginRun() ──

/** The session as first saved, by beginRun. Tasks start empty */
export type NewSession = {
  id: string;
  domainId: number;
  cwd: string;
  kind: SessionKind;
  parent: ParentCall | null; // sub-agents only
  title: string;
  mode: Mode;
  prompt: Prompt;
};

export type RunStart = {
  sessionId: string;
  newSession?: NewSession; // the first run only
  message: NewItem; // your message (kind "user", turn 1)
};

// ── endRun() ──

export type RunEnd = {
  sessionId: string;
  runIndex: number;
  endReason: EndReason;
  items: NewItem[]; // failed outputs (each in its call's turn), then stopped if the run ended early
};

// ── addItems(), listItems() ──

/** The provider's item, exactly as returned. api names its format.
 *  data is whatever the provider gave; only that provider's code reads it, so it isn't checked */
export type ProviderItem = { api: string; data: unknown };

/** What every item has */
type ItemBase = {
  itemId: number;
  runIndex: number;
  turnIndex: number;
  createdAt: string;
  provider: ProviderItem | null;
};

/** Each kind with its content (Protege's own version of the item) and its engine (what Protege knows that
 *  the model never sees). An empty JSON column is null, never {}. A shape only ever gains optional fields,
 *  so old rows still fit */
export type ItemBody =
  | { kind: "user"; content: { text: string }; engine: null }
  | { kind: "assistant"; content: { text: string }; engine: ReplyEngine }
  | { kind: "reasoning"; content: null; engine: ReplyEngine }
  | { kind: "tool_call"; content: { name: string; arguments: string }; engine: { title: string; response: ResponseInfo | null } }
  | { kind: "tool_output"; callItemId: number; content: { output: string; artifact?: { name: string; mediaType: string } }; engine: { error: ToolError } | null }
  | { kind: "web_search"; content: null; engine: ReplyEngine }
  | { kind: "stopped"; content: { text: string }; engine: { endReason: StopReason } }
  | { kind: "compaction"; content: { summary: string }; engine: { keep: number[]; response: ResponseInfo; trigger: ShrinkTrigger; estimateBefore: number } }
  | { kind: "reminder"; content: { text: string }; engine: { mode: Mode; tasks: Task[] } }
  | { kind: "knowledge"; content: { text: string }; engine: { summary: string } }
  | { kind: "clear"; content: { text: string }; engine: { cleared: number[]; trigger: ShrinkTrigger; estimateBefore: number } }
  | { kind: "added_tools"; content: { tools: ToolDefinition[] }; engine: null }
  | { kind: "other"; content: null; engine: ReplyEngine };

export type ItemKind = ItemBody["kind"];

/** A model reply's item: its usage is on the reply's first item only */
type ReplyEngine = { response: ResponseInfo } | null;

/** Which model answered and how many tokens it used, in Protege's terms; each provider converts its own.
 *  tokens is null when the provider reported none; within it, only cached may be null (never 0 for unreported) */
export type ResponseInfo = {
  model: string; // as reported; the one requested if none was
  tokens: {
    input: number;         // all input tokens, cached included
    output: number;        // all output tokens, reasoning included
    cached: number | null; // read from the cache
  } | null;
};

/** Why a clear or compaction ran */
export type ShrinkTrigger =
  | "near_limit"  // the conversation is close to the limit
  | "cache_cold"; // the provider's cache has likely expired

/** One saved item */
export type StoredItem = ItemBase & ItemBody;

/** An item before session/ gives it its turn and provider: what context/, knowledge/ and tools/ hand back */
export type DraftItem = ItemBody;

/** What session/ gives; storage adds the id, the run's number and the time */
export type NewItem = ItemBody & Pick<ItemBase, "turnIndex" | "provider">;

// ── 7. Errors ──
// StorageBusy is the only error storage names; anything else is a bug (logged, internal_error)

/** The database stayed busy after storage's own retries */
export class StorageBusy extends Error {
  override name = "StorageBusy";
}