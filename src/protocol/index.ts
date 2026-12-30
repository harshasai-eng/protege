export interface Engine {
  /** Every domain, most recently used first */
  listDomains(): Promise<Domain[]>;

  /** Trims the name, checks it (see isDomainName), saves it. Fails with invalid_name */
  createDomain(name: string): Promise<Domain>;

  /** This workspace's open interactive sessions, most recently active first */
  listSessions(workspaceId: string): Promise<SessionSummary[]>;

  /** Starts a new session. Nothing is saved until its first run.
   *  interactive: starts in Ask mode.
   *  worker: runs in Auto mode and never asks you; no mode changes, not listed or resumed; one run, then it ends.
   *  Fails with not_found (no such domain) */
  createSession(options: CreateSessionOptions): Promise<Session>;

  /** Reopens an open interactive session from this workspace, in the mode it was left in.
   *  Fails with not_found (none, finished, a worker, or another workspace) or in_use */
  resumeSession(options: ResumeSessionOptions): Promise<Session>;

  /** release() on every session this client holds */
  disconnect(): Promise<void>;
}

export type Domain = { name: string };

/** The longest message a run accepts, and so the longest task call_agent hands on: a longer one is refused as
 *  too_long. It also bounds the message a compaction keeps. */
export const MAX_MESSAGE_CHARS = 100_000;

/** Whether a name is made of the characters a domain name may use: ASCII letters, digits, spaces, - and _, starting
 *  with a letter or digit. A domain's name is also its knowledge folder's name, so this keeps it a plain folder name on
 *  every filesystem. ASCII, because SQLite ignores case only in ASCII letters while macOS folders ignore it in all. */
export function isDomainName(name: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9 _-]*$/.test(name);
}

export type SessionSummary = { id: string; domain: string; lastActiveAt: string; title: string };

/** Local workspace IDs are normalized absolute directory paths. */
export type CreateSessionOptions = { domain: string; workspaceId: string; kind: "interactive" | "worker" };

export type ResumeSessionOptions = { id: string; workspaceId: string };

/** A session you hold: nobody else can open it until you let go (they get in_use) */
export interface Session {
  readonly info: SessionInfo;

  /** Sends a message and runs until the run ends, passing each event to onEvent as it happens.
   *  The first event is your message as an item; the last is always run_result.
   *  The run doesn't depend on onEvent: if it throws, the run carries on.
   *  Fails, before any event, with busy (nothing saved; try again), too_long or invalid_request
   *  (empty message, run already going). Once started, it always resolves */
  run(message: string, onEvent: (event: RunEvent) => void): Promise<void>;

  /** Asks the run to stop; it ends cancelled unless it was already finishing.
   *  Does nothing if no run is going */
  cancel(): Promise<void>;

  /** Applies at once, even mid-run: from the next tool batch. Saved, so resume restores it.
   *  Fails with invalid_request for a worker */
  setMode(mode: Mode): Promise<void>;

  /** Answers the waiting request for this call; ignored if that call isn't waiting.
   *  Fails with invalid_request (an answer of the wrong shape) */
  respond(callItemId: number, answer: UserAnswer): Promise<void>;

  /** Records how the session went, for learning, and finishes it for good; then lets go.
   *  Interactive sessions only, after the first run, with no run going (else invalid_request).
   *  Fails with too_long (a note over 2,000 characters, after trimming) */
  finish(outcome: SessionOutcome, note?: string): Promise<void>;

  /** Lets go, leaving the session open to resume. Cancels a run first, if one is going */
  release(): Promise<void>;
}

export type Mode = "ask" | "auto" | "plan";

export type SessionOutcome = "success" | "failure";

export type ClientItem =
  | { id: number; kind: "user"; text: string }
  | { id: number; kind: "assistant"; text: string }
  | { id: number; kind: "reasoning" }
  | { id: number; kind: "tool_call"; tool: string; title: string }
  | { id: number; kind: "tool_output"; callItemId: number; output: string; artifact?: { name: string; mediaType: string }; error?: ToolError }
  | { id: number; kind: "stopped"; endReason: RunStopReason }
  | { id: number; kind: "compaction"; text: string }
  | { id: number; kind: "reminder"; text: string }
  | { id: number; kind: "knowledge"; pages: string[] }
  | { id: number; kind: "added_tools"; tools: string[] }
  | { id: number; kind: "other" };

export type ToolError =
  | "declined"
  | "cancelled"
  | "interrupted"
  | "timeout"
  | "invalid_call"
  | "failed"
  | "internal_error";

export type RunEndReason =
  | "completed"
  | "cancelled"
  | "interrupted"
  | "turn_limit"
  | "context_limit"
  | "output_limit"
  | "content_filtered"
  | "provider_unavailable"
  | "provider_error"
  | "internal_error";

export type RunStopReason = Exclude<RunEndReason, "completed">;

/** The session as it was when opened. After that, track it from run events and your setMode calls.
 *  notices: lines for the user about the engine's setup, such as an MCP server that didn't start. Later ones come
 *  as notice events during a run */
export type SessionInfo = { id: string; domain: string; mode: Mode; items: ClientItem[]; notices: string[] };

export type RunEvent =
  | { kind: "item"; item: ClientItem }
  | { kind: "request"; callItemId: number; request: UserRequest }
  | { kind: "activity"; activity: RunActivity }
  | { kind: "mode_changed"; mode: Mode }
  /** A line for the user: the run goes on, but without something it was set up to have, such as lessons from past
   *  work. Never saved and never shown to the model */
  | { kind: "notice"; text: string }
  | { kind: "run_result"; endReason: RunEndReason };

export type RunActivity = "working" | "learning" | "compacting" | "retrying";

export type UserRequest =
  | { kind: "approval"; title: string; detail?: string }
  | { kind: "questions"; questions: { question: string; options: string[] }[] }
  | { kind: "plan" };

export type UserAnswer =
  | { kind: "approval"; approved: true }
  | { kind: "plan"; approved: true; mode: Exclude<Mode, "plan"> }
  | { kind: "approval" | "plan"; approved: false; feedback?: string }
  // One entry per question, in order; null means the user skipped that question.
  | { kind: "questions"; answers: (string | null)[] };

export type ApiErrorCode =
  | "not_ready"
  | "busy"
  | "not_found"
  | "in_use"
  | "invalid_name"
  | "too_long"
  | "invalid_request";

export type ApiErrorData = { code: ApiErrorCode; message: string };

export class ApiError extends Error implements ApiErrorData {
  override name = "ApiError";
  readonly code: ApiErrorCode;
  constructor(code: ApiErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

export type Json = string | number | boolean | null | Json[] | JsonObject;

export type JsonObject = { [key: string]: Json };
