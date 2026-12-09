// api/index.ts: the APIs Protege exposes to clients
//
// You call methods on two handles, the Engine and a Session. A call gives back a result,
// or fails with an ApiError (section 4). run() and setup() give back a stream of events
// Everything in and out is plain JSON (section 4 checks it), so the API can later run as a server.
//
// Contents:
//   1. setup()
//   2. createEngine() and the Engine
//   3. Session
//   4. Shared: errors and the JSON check


// ── 1. setup() ──
// Five checks, in order: home folder, config, database, runtime, API key (present only).
// Setup can also fix the home folder, database and runtime. Both setup() and createEngine()
// run every check and give the same problem lines, each saying what's wrong and what to do

/** Runs the checks and fixes what it can; a failed fix becomes a problem line.
 *  Fails with busy, before any event, if setup is already running */
export async function* setup(): AsyncGenerator<SetupEvent> {
  throw new Error("not built yet");
}

/** A step that has a fix */
export type SetupStep = "home" | "database" | "runtime";

/** What setup sends: started and completed around each fix it makes, then setup_result */
export type SetupEvent =
  | { kind: "step_started"; step: SetupStep }
  | { kind: "step_completed"; step: SetupStep }
  | { kind: "setup_result"; problems: string[] }; // what's still wrong; none = Protege is ready


// ── 2. createEngine() and the Engine ──

/** Starts Protege. Runs the same checks as setup().
 *  Fails with setup_needed (the message: the problem lines) */
export async function createEngine(): Promise<Engine> {
  throw new Error("not built yet");
}

export interface Engine {
  /** Every domain, most recently used first */
  listDomains(): Promise<Domain[]>;

  /** Trims the name, checks it, saves it. Fails with invalid_name */
  createDomain(name: string): Promise<Domain>;

  /** This folder's open interactive sessions, most recently active first */
  listSessions(cwd: string): Promise<SessionSummary[]>;

  /** Starts a new session. Nothing is saved until its first run
   *  interactive: starts in Ask mode
   *  worker: runs in Auto mode, no prompts/mode changes/listing/resuming, one run, then it ends
   *  Fails with not_found (no such domain) */
  openSession(options: OpenSessionOptions): Promise<Session>;

  /** Reopens an open interactive session from this folder, in the mode it was left in
   *  Fails with not_found (none, closed, a worker, or another folder) or in_use */
  resumeSession(options: ResumeSessionOptions): Promise<Session>;

  /** release() on every session this client holds */
  disconnect(): Promise<void>;
}

// ── listDomains(), createDomain() ──
export type Domain = { name: string };

// ── listSessions() ──
/** One row in a list of sessions */
export type SessionSummary = { id: string; domain: string; lastActiveAt: string; label: string };

// ── openSession() ──
export type OpenSessionOptions = { domain: string; cwd: string; kind: "interactive" | "worker" };

// ── resumeSession() ──
export type ResumeSessionOptions = { id: string; cwd: string };


// ── 3. Session ──

/** A session you hold: nobody else can open it until you let go (they get in_use) */
export interface Session {
  readonly info: SessionInfo;

  /** Sends a message and runs until the run ends.
   *  The first event is user's message as an item, last is always run_result
   *  Fails, before any event, with busy (nothing saved; try again), too_long or invalid_request
   *  (empty message, run already going) */
  run(message: string): AsyncIterable<RunEvent>;

  /** Stops the run, it ends cancelled */
  cancel(): Promise<void>;

  /** Applies at once, even mid-run. Saved, so resume restores it */
  setMode(mode: Mode): Promise<void>;

  /** Answers the waiting request for this call; ignored if that call isn't waiting.
   *  Fails with invalid_request (an answer of the wrong shape) */
  respond(callItemId: number, answer: Answer): Promise<void>;

  /** Records how the session went, for learning, and closes it for good; then lets go.
   *  Interactive sessions only, after the first run. Fails with too_long (the note) */
  mark(outcome: "success" | "failure", note?: string): Promise<void>;

  /** Lets go, leaving the session open to resume. Cancels a run first, if one is going */
  release(): Promise<void>;
}

// ── Used by several calls ──
export type Mode = "ask" | "auto" | "plan";

/** A task in the list the model keeps */
export type Task = { task: string; status: "pending" | "in_progress" | "completed" };

/** One piece of the conversation. The same items, with the same ids, arrive live and on resume */
export type ClientItem =
  | { id: number; kind: "user"; text: string }
  | { id: number; kind: "assistant"; text: string }
  // The model called a tool; sent before it runs. title: one line ("Read src/totals.ts")
  | { id: number; kind: "tool_call"; tool: string; title: string }
  // The tool finished. output: the text the model saw. artifact: the key of the full output
  // or an image copy. error: none = success
  | { id: number; kind: "tool_output"; callItemId: number; output: string; artifact?: string; error?: ToolError }
  // The provider searched the web. title: the query
  | { id: number; kind: "web_search"; title: string }
  // The older conversation was summarized here
  | { id: number; kind: "compaction" }
  // A run that ended early: the saved copy of its run_result
  | { id: number; kind: "stopped"; endReason: Exclude<EndReason, "completed"> };

/** How a tool call failed; the model sees the same word */
export type ToolError =
  | "declined" //        you said no (to an approval or a plan); the output has your feedback
  | "cancelled" //       the run stopped while the call ran or waited; output so far is kept
  | "interrupted" //     the program died or couldn't save mid-call; added on resume
  | "timeout" //         the tool hit its own time limit; output so far is kept
  | "invalid_call" //    an unknown tool, or bad arguments
  | "failed" //          the tool's own expected failure (not found, blocked…); the output says which
  | "internal_error"; // an engine bug, logged; the run carries on

/** How a run ended: on run_result and on the stopped item */
export type EndReason =
  | "completed" //            the model answered without calling a tool
  | "cancelled" //            you stopped it (Esc, release, disconnect)
  | "interrupted" //          Protege couldn't end it (crashed, killed, or the database stayed busy); the session lets go: resume it
  | "turn_limit" //           reached the turn limit
  | "context_limit" //        the conversation got too long, even after compacting
  | "output_limit" //         the model's reply hit the output limit
  | "content_filtered" //     the provider's content filter blocked it
  | "provider_unavailable" // the provider kept failing (busy, down, unreachable): try later
  | "provider_error" //       the provider refused (key, model, or a bad request)
  | "internal_error"; //      an engine bug, logged

// ── info ──
/** The session as it was when opened. After that, track it from run events and your setMode calls */
export type SessionInfo = { id: string; domain: string; mode: Mode; tasks: Task[]; items: ClientItem[] };

// ── run() ──
/** What run sends, for this session only: a sub-agent shows through its call_agent items and requests */
export type RunEvent =
  | { kind: "item"; item: ClientItem } //                        every item, once saved
  | { kind: "request"; callItemId: number; request: Request } // after its tool_call; answer with respond()
  | { kind: "activity"; activity: Activity } //                  replaces the current activity
  | { kind: "mode_changed"; mode: Mode } //                      only when the engine changes it (a plan approved)
  | { kind: "tasks_updated"; tasks: Task[] } //                  the whole new list
  | { kind: "run_result"; endReason: EndReason }; //             always last: ends the run, its activity and any waiting request

/** What the engine is doing besides tools and the model's reply. "working" by default */
export type Activity = "working" | "learning" | "compacting" | "retrying";

// ── respond() ──
/** One per tool call that needs you, one at a time, in order, sub-agents included.
 *  Stays open until you respond or the run ends */
export type Request =
  | { kind: "approval"; title: string; detail?: string }
  | { kind: "questions"; questions: { question: string; options: string[] }[] }
  | { kind: "plan" }; // the plan itself is the model's message just before the call

export type Answer =
  | { approved: true } //                          an approval
  | { approved: true; mode: "ask" | "auto" } //    a plan: the mode to carry it out in
  | { approved: false; feedback?: string } //      an approval or a plan
  | { answers: string[] }; //                      questions: one answer per question, in order


// ── 4. Shared ──

// ── Errors ──
// Everything the API throws is an ApiError; anything else a client catches is its own bug.
// An engine bug is logged, then a call fails with internal_error, a run ends with
// run_result internal_error, and setup gives a problem line

/** Why a call failed */
export type ErrorCode =
  | "setup_needed" //     the checks found problems; the message has one line per problem
  | "busy" //             setup is already running (setup()) or the database is busy: try again shortly
  | "not_found" //        no such domain (openSession) or session (resumeSession)
  | "in_use" //           another client holds the session
  | "invalid_name" //     a domain name that's empty, over 64 characters, or taken (ignoring case)
  | "too_long" //         the message (run) or the note (mark) is over its limit
  | "invalid_request" //  the client called the API wrong: its own bug
  | "internal_error"; //  an engine bug during the call, logged

/** An error as plain JSON */
export type ApiErrorData = { code: ErrorCode; message: string };

/** What the API throws. Act on code; show message */
export class ApiError extends Error implements ApiErrorData {
  code: ErrorCode;
  constructor(code: ErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

// ── The JSON check ──
// Doesn't compile if any input or result of a call isn't JSON; the error names the call.
// A handle may be a whole result (openSession gives a Session), never part of data

/** What JSON can hold */
type Json = string | number | boolean | null | Json[] | { [key: string]: Json };
type Handle = Engine | Session;

/** What a call gives back: what's inside its Promise, or each event of its stream */
type Returned<R> = R extends Promise<infer T> ? T : R extends AsyncIterable<infer T> ? T : R;

/** The names of H's members that take or give back something that isn't JSON */
type BadMembers<H> = {
  [K in keyof H]: H[K] extends (...args: infer A) => infer R
    ? [Required<A>, Returned<R>] extends [Json[], Json | Handle | void] ? never : K // inputs, result
    : H[K] extends Json ? never : K; // a plain field, like info
}[keyof H];

type None<T extends never> = T;
type IsJson<T extends Json> = T;

export type ApiChecked = [
  None<BadMembers<Engine>>,
  None<BadMembers<Session>>,
  None<BadMembers<{ createEngine: typeof createEngine; setup: typeof setup }>>,
  IsJson<ApiErrorData>,
];