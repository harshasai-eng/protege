import type { ClientItem, Mode, RunActivity, RunEvent, SessionInfo, Task, UserRequest } from "../api/index.ts";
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
  | { key: string; kind: "notice"; text: string };

export type ChatState = {
  entries: Entry[];
  /** Tool calls still running: they wait in the live area until their output arrives. */
  calls: { id: number; title: string }[];
  tasks: Task[];
  mode: Mode;
  run: { startedAt: number; activity: RunActivity; stopping: boolean } | null;
  request: { callItemId: number; request: UserRequest } | null;
  /** Counts notices, so each gets its own key. */
  notices: number;
};

export type ChatAction =
  | { type: "event"; event: RunEvent }
  | { type: "started"; at: number }
  | { type: "stopping" }
  | { type: "ended" }
  | { type: "answered" }
  | { type: "mode"; mode: Mode }
  | { type: "you"; text: string }
  | { type: "notice"; text: string };

/** A session as it opens: the header and the engine's notices, then a resumed session's last run and its
 *  unfinished tasks. */
export function openChat(info: SessionInfo): ChatState {
  const empty: ChatState = {
    entries: [{ key: "header", kind: "header" }],
    calls: [],
    tasks: info.tasks,
    mode: info.mode,
    run: null,
    request: null,
    notices: 0,
  };
  // Shown as a run's notices are, as if they had come before you were listening.
  const opened = info.notices.reduce(withNotice, empty);

  return { ...opened, entries: [...opened.entries, ...historyEntries(info.items)] };
}

/** The last run, with your message, and how many messages came before it. */
export function historyEntries(items: ClientItem[]): Entry[] {
  const lastStart = items.findLastIndex((item) => item.kind === "user");

  if (lastStart === -1) {
    return [];
  }

  const earlier = items.slice(0, lastStart).filter((item) => item.kind === "user").length;
  const titles = new Map<number, string>();
  const entries: Entry[] = earlier > 0 ? [{ key: "earlier", kind: "earlier", count: earlier }] : [];

  for (const item of items.slice(lastStart)) {
    if (item.kind === "tool_call") {
      titles.set(item.id, item.title);
    } else {
      const entry = itemEntry(item, titles.get(item.kind === "tool_output" ? item.callItemId : -1));
      if (entry) entries.push(entry);
    }
  }

  return entries;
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
    case "web_search":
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
    case "ended":
      return { ...state, run: null, calls: [], request: null };
    case "answered":
      return { ...state, request: null };
    case "mode":
      return { ...state, mode: action.mode };
    case "you":
      return { ...state, entries: [...state.entries, { key: `you:${state.notices}`, kind: "you", text: action.text }], notices: state.notices + 1 };
    case "notice":
      return withNotice(state, action.text);
  }
}

/** A line for the user, the engine's or the CLI's own, with a key of its own. */
function withNotice(state: ChatState, text: string): ChatState {
  return { ...state, entries: [...state.entries, { key: `notice:${state.notices}`, kind: "notice", text }], notices: state.notices + 1 };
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
    case "tasks_updated":
      return { ...state, tasks: event.tasks };
    case "mode_changed":
      return { ...state, mode: event.mode };
    case "request":
      return { ...state, request: { callItemId: event.callItemId, request: event.request } };
    case "notice":
      return withNotice(state, event.text);
    case "run_result":
      return { ...state, run: null, calls: [], request: null };
  }
}
