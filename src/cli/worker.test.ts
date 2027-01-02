import { expect, test, vi } from "vitest";
import { ApiError, type Engine, type RunEvent, type Session } from "../api/index.ts";
import { parseWorkerArgs, runWorker } from "./worker.ts";

/** A worker session whose run plays the given events, then resolves. */
function fakeSession(events: RunEvent[], notices: string[] = []) {
  return {
    info: { id: "w1", domain: "Finance", mode: "auto", items: [], notices },
    run: vi.fn(async (_task: string, onEvent: (event: RunEvent) => void) => {
      for (const event of events) onEvent(event);
    }),
    cancel: vi.fn(async () => {}),
    setMode: vi.fn(async () => {}),
    respond: vi.fn(async () => {}),
    finish: vi.fn(async () => {}),
    release: vi.fn(async () => {}),
  } satisfies Session;
}

function fakeEngine(overrides: Partial<Engine> = {}): Engine {
  return {
    listSessions: vi.fn(async () => []),
    listDomains: vi.fn(async () => [{ name: "Finance" }, { name: "Hiring" }]),
    createDomain: vi.fn(async (name: string) => ({ name })),
    createSession: vi.fn(async () => fakeSession([])),
    resumeSession: vi.fn(async () => fakeSession([])),
    disconnect: vi.fn(async () => {}),
    ...overrides,
  };
}

const noDomain = () => vi.fn(async () => {
  throw new ApiError("not_found", "No such domain");
});

function output() {
  const lines: string[] = [];
  const replies: string[] = [];
  return { lines, replies, progress: (line: string) => lines.push(line), reply: (text: string) => replies.push(text) };
}

const args = { domain: "Finance", task: "Reconcile the March feed" };

test("reads the domain and the task in either order, and nothing else", () => {
  expect(parseWorkerArgs(["--domain", "Finance", "Reconcile"])).toEqual({ domain: "Finance", task: "Reconcile" });
  expect(parseWorkerArgs(["Reconcile", "--domain", "Finance"])).toEqual({ domain: "Finance", task: "Reconcile" });
  expect(parseWorkerArgs(["--domain=Finance", "Reconcile"])).toEqual({ domain: "Finance", task: "Reconcile" });

  for (const bad of [
    [],
    ["Reconcile"],
    ["--domain"],
    ["--domain", "Finance"],
    ["--domain", "Finance", "a", "b"],
    ["--domain", "Finance", " "],
    ["--help", "--domain", "Finance", "Reconcile"],
  ]) {
    expect(parseWorkerArgs(bad)).toBeNull();
  }
});

test("a worker in this workspace and domain prints each finished call as progress, and its last reply as the result", async () => {
  const session = fakeSession(
    [
      { kind: "item", item: { id: 1, kind: "user", text: args.task } },
      { kind: "activity", activity: "working" },
      { kind: "item", item: { id: 2, kind: "assistant", text: "Let me look." } },
      { kind: "item", item: { id: 3, kind: "tool_call", tool: "grep", title: 'Search files: "March"' } },
      { kind: "item", item: { id: 4, kind: "tool_call", tool: "read_file", title: "Read feed.csv" } },
      { kind: "item", item: { id: 5, kind: "tool_output", callItemId: 3, output: "a.md:3" } },
      { kind: "item", item: { id: 6, kind: "tool_output", callItemId: 4, output: "", error: "failed" } },
      { kind: "activity", activity: "compacting" },
      { kind: "notice", text: "Knowledge search failed: the model provider returned an error. The task can continue without it." },
      { kind: "item", item: { id: 7, kind: "assistant", text: "Two rows don't match." } },
      { kind: "run_result", endReason: "completed" },
    ],
    ["MCP server notes didn't start"],
  );
  const engine = fakeEngine({ createSession: vi.fn(async () => session) });
  const out = output();

  expect(await runWorker(engine, args, "/books", out, new AbortController().signal)).toBe(0);
  expect(engine.createSession).toHaveBeenCalledWith({ domain: "Finance", workspaceId: "/books", kind: "worker" });
  expect(session.run).toHaveBeenCalledWith(args.task, expect.any(Function));
  expect(out.lines).toEqual([
    "MCP server notes didn't start",
    '✓ Search files: "March"',
    "✗ Read feed.csv",
    "Compacting…",
    "Knowledge search failed: the model provider returned an error. The task can continue without it.",
  ]);
  expect(out.replies).toEqual(["Two rows don't match."]);
});

test("a run that stops says why and exits 1, still passing on what it replied", async () => {
  const session = fakeSession([
    { kind: "item", item: { id: 2, kind: "assistant", text: "Partway." } },
    { kind: "run_result", endReason: "turn_limit" },
  ]);
  const out = output();

  expect(await runWorker(fakeEngine({ createSession: vi.fn(async () => session) }), args, "/books", out, new AbortController().signal)).toBe(1);
  expect(out.lines).toEqual(["Stopped: the run reached its turn limit."]);
  expect(out.replies).toEqual(["Partway."]);
});

test("a domain that doesn't exist points to where the domains are, without listing them, and starts nothing", async () => {
  const engine = fakeEngine({ createSession: noDomain() });
  const out = output();

  expect(await runWorker(engine, { ...args, domain: "Finanse" }, "/books", out, new AbortController().signal)).toBe(1);
  expect(out.lines).toEqual(["There's no domain named Finanse. Run protege to see your domains or create one."]);
  expect(engine.listDomains).not.toHaveBeenCalled();
});

test("another refusal while starting, such as a busy database, isn't taken for a missing domain", async () => {
  const busy = vi.fn(async () => {
    throw new ApiError("busy", "Protege is busy");
  });

  await expect(runWorker(fakeEngine({ createSession: busy }), args, "/books", output(), new AbortController().signal)).rejects.toMatchObject({
    code: "busy",
  });
});

test("a stop while the session starts runs nothing", async () => {
  const stop = new AbortController();
  const session = fakeSession([]);
  const engine = fakeEngine({
    createSession: vi.fn(async () => {
      stop.abort();
      return session;
    }),
  });
  const out = output();

  expect(await runWorker(engine, args, "/books", out, stop.signal)).toBe(1);
  expect(session.run).not.toHaveBeenCalled();
  expect(out.lines).toEqual(["Stopped: you cancelled the run."]);
});

test("a run the engine refuses, such as a task too long, passes its error on", async () => {
  const session = fakeSession([]);
  session.run.mockRejectedValueOnce(new ApiError("too_long", "The message is too long"));

  await expect(
    runWorker(fakeEngine({ createSession: vi.fn(async () => session) }), args, "/books", output(), new AbortController().signal),
  ).rejects.toMatchObject({ code: "too_long" });
});

test("stopping cancels the run, which ends as a cancelled one", async () => {
  const stop = new AbortController();
  const session = fakeSession([{ kind: "run_result", endReason: "cancelled" }]);
  session.run.mockImplementationOnce(async (_task, onEvent) => {
    stop.abort();
    onEvent({ kind: "run_result", endReason: "cancelled" });
  });
  const out = output();

  expect(await runWorker(fakeEngine({ createSession: vi.fn(async () => session) }), args, "/books", out, stop.signal)).toBe(1);
  expect(session.cancel).toHaveBeenCalledOnce();
  expect(out.lines).toEqual(["Stopped: you cancelled the run."]);
});
