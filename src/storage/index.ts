import type { RunEndReason, Json, Mode, SessionOutcome, RunStopReason, Task, ToolError } from "../protocol/index.ts";

/** A problem line if the home folder is missing or not private (Mac and Linux); none = fine */
export async function checkHome(home: string): Promise<string | null> { throw new Error("not built yet"); }

/** Creates the home folder if missing and makes it private (Mac and Linux). Safe to repeat */
export async function prepareHome(home: string): Promise<void> { throw new Error("not built yet"); }

/** After prepareHome, returns false if another installer holds this home’s lock. */
export async function holdInstallLock(home: string): Promise<boolean> { throw new Error("not built yet"); }

/** A problem line if the database is missing, needs updating, or was made by a newer Protege;
 *  none = fine */
export async function checkDatabase(home: string): Promise<string | null> { throw new Error("not built yet"); }

/** Creates the database, or backs it up and updates it.
 *  Fails with the problem line, changing nothing, if a newer Protege made it */
export async function prepareDatabase(home: string): Promise<void> { throw new Error("not built yet"); }

/** Releases the installer lock for this home. Never fails. */
export async function releaseInstallLock(home: string): Promise<void> { throw new Error("not built yet"); }

/** Opens the database; call only after checkDatabase found no problem. Never creates or updates it */
export async function openStorage(home: string): Promise<Storage> { throw new Error("not built yet"); }

/** Writes one error to logs/error.log. Never fails; writes nothing if the home folder is missing */
export async function logError(home: string, error: unknown, where?: string): Promise<void> { throw new Error("not built yet"); }

export interface Storage {

  /** Every domain, most recently used (or created) first */
  listDomains(): Promise<DomainRow[]>;

  /** Saves a new domain; false = the name is taken (ignoring case) */
  createDomain(name: string): Promise<boolean>;

  findDomain(name: string): Promise<DomainRow | null>;

  /** This workspace's open interactive sessions, most recently active first */
  listOpenSessions(workspaceId: string): Promise<SessionListRow[]>;

  /** Holds the session; false = already held (in_use), by anyone.
   *  Call before saving, reading or repairing a session */
  holdSession(id: string): Promise<boolean>;

  /** Any saved session, closed ones and sub-agents included (the caller checks); none = no such id */
  getSession(id: string): Promise<SessionRow | null>;

  /** Saves what changed. Only for a saved session: before its first run, pass them in beginRun's newSession */
  updateSession(id: string, changes: SessionChanges): Promise<void>;

  closeSession(id: string, outcome: SessionResult): Promise<void>;

  /** Lets go of the session. Never fails; does nothing if this client doesn't hold it */
  releaseSession(id: string): Promise<void>;

  /** Starts a run: saves the session (first run only), the run and your message, together.
   *  Returns the run's number and the saved message */
  beginRun(start: RunStart): Promise<{ runIndex: number; message: StoredItem }>;

  /** Ends a run: saves its last items and how it ended, together.
   *  Returns the saved items (send them live, or add them to what resume loaded) */
  endRun(end: RunEnd): Promise<StoredItem[]>;

  /** Saves items to a run that's going, in order, together; returns them with their ids */
  addItems(sessionId: string, runIndex: number, items: NewItem[]): Promise<StoredItem[]>;


  listItems(sessionId: string): Promise<StoredItem[]>;

  /** Saves one call's file and returns its name. ext: without the dot ("txt", "png").
   *  Saving again replaces it */
  saveArtifact(sessionId: string, callItemId: number, ext: string, bytes: Uint8Array): Promise<string>;

  readArtifact(sessionId: string, name: string): Promise<Uint8Array | null>;
}

export type DomainRow = { id: number; name: string };

export type Image = { mediaType: string; bytes: Uint8Array };

export type SessionKind = "interactive" | "worker" | "subagent";

export type SessionPrompt = { protegeVersion: string; instructions: string; tools: ToolDefinition[] };

export type ToolDefinition = { name: string; description: string; parameters: Json };

export type SessionResult = { outcome: SessionOutcome; note: string | null };

export type ParentToolCall = { sessionId: string; callItemId: number };

/** The session as first saved, by beginRun. Tasks start empty */
export type NewSession = {
  id: string;
  domainId: number;
  workspaceId: string;
  kind: SessionKind;
  parent: ParentToolCall | null;
  title: string;
  mode: Mode;
  prompt: SessionPrompt;
};

export type SessionRow = {
  id: string;
  domain: DomainRow;
  workspaceId: string;
  kind: SessionKind;
  parent: ParentToolCall | null;
  createdAt: string;
  lastActiveAt: string;
  title: string;
  mode: Mode;
  tasks: Task[];
  prompt: SessionPrompt;
  closedAt: string | null;
  outcome: SessionResult | null;
  unfinishedRun: number | null;
};

export type SessionListRow = { id: string; domain: DomainRow; lastActiveAt: string; title: string };

export type SessionChanges = { mode?: Mode; tasks?: Task[]; prompt?: SessionPrompt };

export type RunStart = {
  sessionId: string;
  newSession?: NewSession;
  message: NewItem;
};

export type RunEnd = {
  sessionId: string;
  runIndex: number;
  endReason: RunEndReason;
  items: NewItem[];
};

// Only the originating adapter interprets data.
export type ProviderItem = { api: string; data: unknown };

export type ItemBody =
  | { kind: "user"; content: { text: string }; metadata: null }
  | { kind: "assistant"; content: { text: string }; metadata: ResponseMetadata }
  | { kind: "reasoning"; content: null; metadata: ResponseMetadata }
  | { kind: "tool_call"; content: { name: string; arguments: string }; metadata: { title: string; responseInfo: ModelResponseInfo | null } }
  | { kind: "tool_output"; callItemId: number; content: { output: string; artifact?: { name: string; mediaType: string } }; metadata: { error: ToolError } | null }
  | { kind: "web_search"; content: null; metadata: ResponseMetadata }
  | { kind: "stopped"; content: { text: string }; metadata: { endReason: RunStopReason } }
  | { kind: "compaction"; content: { summary: string }; metadata: { keep: number[]; responseInfo: ModelResponseInfo; trigger: ContextShrinkTrigger; estimateBefore: number } }
  | { kind: "reminder"; content: { text: string }; metadata: { mode: Mode; tasks: Task[] } }
  | { kind: "knowledge"; content: { text: string }; metadata: { summary: string } }
  | { kind: "clear"; content: { text: string }; metadata: { cleared: number[]; trigger: ContextShrinkTrigger; estimateBefore: number } }
  | { kind: "added_tools"; content: { tools: ToolDefinition[] }; metadata: null }
  | { kind: "other"; content: null; metadata: ResponseMetadata };

export type NewItem = ItemBody & {
  turnIndex: number;
  providerItem: ProviderItem | null;
};

export type StoredItem = NewItem & {
  itemId: number;
  runIndex: number;
  createdAt: string;
};

export type ItemKind = ItemBody["kind"];

// Only the first item of a response carries usage.
type ResponseMetadata = { responseInfo: ModelResponseInfo } | null;

/** Which model answered and how many tokens it used, in Protege's terms; each provider converts its own.
 *  tokens is null when the provider reported none; within it, only cached may be null (never 0 for unreported) */
export type ModelResponseInfo = {
  model: string;
  tokens: {
    input: number;
    output: number;
    cached: number | null;
  } | null;
};

/** Why a clear or compaction ran */
export type ContextShrinkTrigger =
  | "near_limit"
  | "cache_cold";

/** The database stayed busy after storage's own retries */
export class StorageBusyError extends Error {
  override name = "StorageBusyError";
}
