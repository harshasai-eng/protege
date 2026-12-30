import type { ClientItem, Mode, RunActivity, RunEndReason, RunEvent, SessionInfo, UserRequest } from "../api/index.ts";
import { STOP_REASONS } from "./format.ts";

/** One finished thing in the transcript. Once printed it never changes. */
export type Entry =
  | { key: string; kind: "header" }
  | { key: string; kind: "earlier"; count: number }
  | { key: string; kind: "you"; text: string }
  | { key: string; kind: "reply"; text: string }
  | { key: string; kind: "call"; title: string; output: string; failed: boolean }
  | { key: string; kind: "summarized" }
  | { key: string; kind: "knowledge"; pages: string[] }
  | { key: string; kind: "added_tools"; tools: string[] }
  | { key: string; kind: "notice"; text: string }
  /** How long a completed run took, from your message to its result. */
  | { key: string; kind: "worked"; ms: number };

export type ChatState = {
  entries: Entry[];
  /** Tool calls still running: they wait in the live area until their output arrives. */
  calls: { id: number; title: string }[];
  mode: Mode;
  /** endReason: how the run ended, once its result has come. */
  run: { startedAt: number; activity: RunActivity; stopping: boolean; endReason?: RunEndReason } | null;
  request: { callItemId: number; request: UserRequest } | null;
};

export type ChatAction =
  | { type: "event"; event: RunEvent }
  | { type: "started"; at: number }
  | { type: "stopping" }
  | { type: "ended"; at: number }
  | { type: "answered" }
  | { type: "mode"; mode: Mode }
  | { type: "notice"; text: string };

/** A session as it opens: the header and the engine's notices, then a resumed session's last run, after how many
 *  messages came before it. */
export function openChat(info: SessionInfo): ChatState {
  const empty: ChatState = {
    entries: [{ key: "header", kind: "header" }],
    calls: [],
    mode: info.mode,
    run: null,
    request: null,
  };
  // Shown as a run's notices are, as if they had come before you were listening.
  const opened = info.notices.reduce(withNotice, empty);
  const lastStart = info.items.findLastIndex((item) => item.kind === "user");

  if (lastStart === -1) {
    return opened;
  }

  const earlier = info.items.slice(0, lastStart).filter((item) => item.kind === "user").length;
  const start = earlier > 0 ? withEntry(opened, { key: "earlier", kind: "earlier", count: earlier }) : opened;

  // Replayed as a run's events are, so each call finds its title the same way. Nothing in history is running.
  const replay = (state: ChatState, item: ClientItem) => applyEvent(state, { kind: "item", item });
  return { ...info.items.slice(lastStart).reduce(replay, start), calls: [] };
}

/** What the transcript shows for a finished item; none for what's only for the model, or an empty list of added tools. */
function itemEntry(item: ClientItem, callTitle?: string): Entry | null {
  const key = `item:${item.id}`;

  switch (item.kind) {
    case "user":
      return { key, kind: "you", text: item.text };
    case "assistant":
      return { key, kind: "reply", text: item.text };
    case "tool_output":
      return { key, kind: "call", title: callTitle ?? "Tool", output: item.output, failed: item.error !== undefined };
    case "compaction":
      return { key, kind: "summarized" };
    case "knowledge":
      return { key, kind: "knowledge", pages: item.pages };
    case "added_tools":
      return item.tools.length > 0 ? { key, kind: "added_tools", tools: item.tools } : null;
    case "stopped":
      return { key, kind: "notice", text: `Stopped: ${STOP_REASONS[item.endReason]}` };
    case "tool_call":
    case "reasoning":
    case "reminder":
    case "other":
      return null;
  }
}

export function chatReducer(state: ChatState, action: ChatAction): ChatState {
  switch (action.type) {
    case "event":
      return applyEvent(state, action.event);
    case "started":
      return { ...state, run: { startedAt: action.at, activity: "working", stopping: false } };
    case "stopping":
      return state.run ? { ...state, run: { ...state.run, stopping: true }, request: null } : state;
    case "ended": {
      // A stopped run already says so in its "Stopped:" line.
      const run = state.run;
      const ended = { ...state, run: null, calls: [], request: null };
      return run?.endReason === "completed"
        ? withEntry(ended, { key: `worked:${state.entries.length}`, kind: "worked", ms: action.at - run.startedAt })
        : ended;
    }
    case "answered":
      return { ...state, request: null };
    case "mode":
      return { ...state, mode: action.mode };
    case "notice":
      return withNotice(state, action.text);
  }
}

/** A line for the user, the engine's or the CLI's own. Entries only grow, so their count makes a key of its own. */
function withNotice(state: ChatState, text: string): ChatState {
  return withEntry(state, { key: `notice:${state.entries.length}`, kind: "notice", text });
}

function withEntry(state: ChatState, entry: Entry): ChatState {
  return { ...state, entries: [...state.entries, entry] };
}

function applyEvent(state: ChatState, event: RunEvent): ChatState {
  switch (event.kind) {
    case "item": {
      const { item } = event;

      if (item.kind === "tool_call") {
        return { ...state, calls: [...state.calls, { id: item.id, title: item.title }] };
      }

      // A call's output finishes it: it leaves the live area and is printed with its output.
      const call = item.kind === "tool_output" ? state.calls.find(({ id }) => id === item.callItemId) : undefined;
      const calls = call ? state.calls.filter(({ id }) => id !== call.id) : state.calls;
      const entry = itemEntry(item, call?.title);
      return { ...state, calls, entries: entry ? [...state.entries, entry] : state.entries };
    }
    case "activity":
      return state.run ? { ...state, run: { ...state.run, activity: event.activity } } : state;
    case "mode_changed":
      return { ...state, mode: event.mode };
    case "request":
      return { ...state, request: { callItemId: event.callItemId, request: event.request } };
    case "notice":
      return withNotice(state, event.text);
    case "run_result":
      // Kept for "ended", dispatched once run() returns, refused or not.
      return state.run ? { ...state, run: { ...state.run, endReason: event.endReason } } : state;
  }
}
