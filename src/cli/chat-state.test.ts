import { expect, test } from "vitest";
import type { ClientItem, RunEvent, SessionInfo } from "../api/index.ts";
import { chatReducer, openChat, type ChatState } from "./chat-state.ts";

const info: SessionInfo = { id: "s1", domain: "Finance", mode: "ask", items: [], notices: [] };

function running(): ChatState {
  return chatReducer(openChat(info), { type: "started", at: 0 });
}

function apply(state: ChatState, ...events: RunEvent[]): ChatState {
  return events.reduce((current, event) => chatReducer(current, { type: "event", event }), state);
}

const item = (item: ClientItem): RunEvent => ({ kind: "item", item });

test("a tool call waits in the live area, then is printed with its output once it finishes", () => {
  const waiting = apply(running(), item({ id: 2, kind: "tool_call", tool: "read_file", title: "Read notes.md" }));

  expect(waiting.calls).toEqual([{ id: 2, title: "Read notes.md" }]);
  expect(waiting.entries.map(({ kind }) => kind)).toEqual(["header"]);

  const done = apply(waiting, item({ id: 3, kind: "tool_output", callItemId: 2, output: "hello" }));

  expect(done.calls).toEqual([]);
  expect(done.entries.at(-1)).toEqual({ key: "item:3", kind: "call", title: "Read notes.md", output: "hello", failed: false });
});

test("parallel calls finish in any order, each with its own title", () => {
  const state = apply(
    running(),
    item({ id: 2, kind: "tool_call", tool: "read_file", title: "Read a.md" }),
    item({ id: 3, kind: "tool_call", tool: "read_file", title: "Read b.md" }),
    item({ id: 5, kind: "tool_output", callItemId: 3, output: "b", error: "failed" }),
  );

  expect(state.calls).toEqual([{ id: 2, title: "Read a.md" }]);
  expect(state.entries.at(-1)).toMatchObject({ kind: "call", title: "Read b.md", failed: true });
});

test("the spinner's word and the mode follow the run's events", () => {
  const state = apply(running(), { kind: "activity", activity: "compacting" }, { kind: "mode_changed", mode: "auto" });

  expect(state.run?.activity).toBe("compacting");
  expect(state.mode).toBe("auto");
});

test("only what's for you is printed: messages, replies, recalled knowledge, summaries and why a run stopped", () => {
  const state = apply(
    running(),
    item({ id: 1, kind: "user", text: "Hi" }),
    item({ id: 2, kind: "reasoning" }),
    item({ id: 3, kind: "reminder", text: "for the model" }),
    item({ id: 7, kind: "knowledge", pages: ["bank-reconciliation"] }),
    item({ id: 4, kind: "assistant", text: "Hello" }),
    item({ id: 5, kind: "compaction", text: "summary" }),
    item({ id: 6, kind: "stopped", endReason: "cancelled" }),
  );

  expect(state.entries.slice(1).map(({ kind }) => kind)).toEqual(["you", "knowledge", "reply", "summarized", "notice"]);
  expect(state.entries.at(-1)).toMatchObject({ text: "Stopped: you cancelled the run" });
});

test("the engine's notices show under the header, and later notices, a run's or the CLI's, keep keys of their own", () => {
  const opened = openChat({ ...info, notices: ["MCP server github didn't start", "MCP server notes didn't start"] });
  const during = apply(chatReducer(opened, { type: "started", at: 0 }), { kind: "notice", text: "Knowledge search failed: an error in Protege. The task can continue without it." });
  const later = chatReducer(during, { type: "notice", text: "Unknown command: /mode" });

  expect(later.entries).toEqual([
    { key: "header", kind: "header" },
    { key: "notice:1", kind: "notice", text: "MCP server github didn't start" },
    { key: "notice:2", kind: "notice", text: "MCP server notes didn't start" },
    { key: "notice:3", kind: "notice", text: "Knowledge search failed: an error in Protege. The task can continue without it." },
    { key: "notice:4", kind: "notice", text: "Unknown command: /mode" },
  ]);
});

test("added tools show by name, and an empty list shows nothing", () => {
  const state = apply(
    running(),
    item({ id: 2, kind: "added_tools", tools: [] }),
    item({ id: 3, kind: "added_tools", tools: ["read_invoice", "post_journal"] }),
  );

  expect(state.entries.slice(1)).toEqual([{ key: "item:3", kind: "added_tools", tools: ["read_invoice", "post_journal"] }]);
});

test("stopping drops a waiting request, and the run's end clears what was live", () => {
  const waiting = apply(running(), { kind: "request", callItemId: 2, request: { kind: "plan" } });
  const stopping = chatReducer(waiting, { type: "stopping" });

  expect(stopping.request).toBeNull();
  expect(stopping.run?.stopping).toBe(true);
  expect(chatReducer(stopping, { type: "ended", at: 0 }).run).toBeNull();
});

test("a completed run ends with how long it took; a stopped or refused one doesn't", () => {
  const worked = (state: ChatState) => state.entries.filter(({ kind }) => kind === "worked");

  const completed = apply(running(), { kind: "run_result", endReason: "completed" });
  expect(worked(chatReducer(completed, { type: "ended", at: 130_000 }))).toEqual([{ key: "worked:1", kind: "worked", ms: 130_000 }]);

  // Its "Stopped:" line says how it ended.
  const cancelled = apply(running(), { kind: "run_result", endReason: "cancelled" });
  expect(worked(chatReducer(cancelled, { type: "ended", at: 5_000 }))).toEqual([]);

  // Refused before it started: no result came.
  expect(worked(chatReducer(running(), { type: "ended", at: 5_000 }))).toEqual([]);
});

test("a resumed session shows its last run, with how many messages came before", () => {
  const items: ClientItem[] = [
    { id: 1, kind: "user", text: "First" },
    { id: 2, kind: "assistant", text: "One" },
    { id: 3, kind: "user", text: "Second" },
    { id: 4, kind: "tool_call", tool: "read_file", title: "Read a.md" },
    { id: 5, kind: "tool_output", callItemId: 4, output: "a" },
    { id: 6, kind: "assistant", text: "Two" },
  ];

  const opened = openChat({ ...info, items });

  expect(opened.entries.slice(1)).toEqual([
    { key: "earlier", kind: "earlier", count: 1 },
    { key: "item:3", kind: "you", text: "Second" },
    { key: "item:5", kind: "call", title: "Read a.md", output: "a", failed: false },
    { key: "item:6", kind: "reply", text: "Two" },
  ]);
  expect(opened.calls).toEqual([]);
  expect(openChat(info).entries).toEqual([{ key: "header", kind: "header" }]);
});
