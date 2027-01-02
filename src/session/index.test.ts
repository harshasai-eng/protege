import { mkdtemp, readFile, rm } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { Config } from "../config/index.ts";
import { ApiError, type RunEvent, type Session } from "../protocol/index.ts";
import { knowledgeText, instructionsFor, stoppedText, TASK_SUMMARY_INSTRUCTION, TOOL_NOT_RUN } from "../prompts/index.ts";
import { ProviderError, type CallModel, type Classify, type ModelRequest, type ModelResponse } from "../provider/index.ts";
import { openStorage, prepareDatabase, type DomainRow, type Storage, type StoredItem } from "../storage/index.ts";
import { createTools, mcpTools, type RunTool, type ToolCall, type Tools } from "../tools/index.ts";
import type { Knowledge } from "../knowledge/index.ts";
import { createLiveSession, resumeLiveSession } from "./index.ts";

const config: Config = { provider: "openai", knowledge: "off", tool_search: "off", classifier: "model", mcpServers: [], mcpProblems: [] };
const info = { model: "test-model", tokens: { input: 10, output: 2, cached: null } };

let home: string;
let storage: Storage;
let requests: ModelRequest[];
let toolCalls: ToolCall[];

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "protege-session-"));
  await prepareDatabase(home);
  storage = await openStorage(home);
  await storage.createDomain("Work");
  requests = [];
  toolCalls = [];
  vi.clearAllMocks();
});

afterEach(async () => {
  storage.close();
  await rm(home, { recursive: true, force: true });
});

function text(reply: string): ModelResponse {
  return {
    items: [{ kind: "assistant", content: { text: reply }, providerItem: { api: "test", data: reply } }],
    stopReason: "done",
    info,
  };
}

function callTools(...names: string[]): ModelResponse {
  return callWith(...names.map((name) => ({ name, arguments: "{}" })));
}

function callWith(...calls: ToolCall[]): ModelResponse {
  return {
    items: calls.map((call) => ({
      kind: "tool_call" as const,
      content: call,
      providerItem: { api: "test", data: call.name },
    })),
    stopReason: "done",
    info,
  };
}

type Step = ModelResponse | ((signal: AbortSignal) => Promise<ModelResponse>);

/** A model that records each request and answers with the next step; the last step repeats. */
function model(...steps: Step[]): CallModel {
  return async (request, signal) => {
    const step = steps[Math.min(requests.length, steps.length - 1)];
    // A request's items are the session's live history, so a copy keeps what this call was sent.
    requests.push({ ...request, items: [...request.items] });
    if (!step) throw new Error("no steps");
    return typeof step === "function" ? step(signal) : step;
  };
}

/** Settles only when the signal aborts, the way a real call rejects on cancel. */
function untilCancelled(signal: AbortSignal): Promise<never> {
  return new Promise((_resolve, reject) => {
    if (signal.aborted) reject(signal.reason);
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

/** The real tools, run by the real runner unless a test passes its own. */
const { run: runTool } = createTools();

function toolsWith(run: RunTool): Tools {
  return { ...createTools(), run };
}

/** A tool runner that records each call and reports it ran. */
const ranTool: RunTool = async (call) => {
  toolCalls.push(call);
  return { output: `ran ${call.name}`, error: null, image: null };
};

/** The provider's compaction budget in these tests: deliberately not OpenAI's 200K, so session can't be passing a
 *  figure other than the provider's. */
const COMPACT_ABOVE_TOKENS = 150_000;

/** The provider's yes/no questions, all answered yes unless a test says otherwise. */
const classify = vi.fn<Classify>(async ({ questions }) => questions.map(() => 1));

/** The lesson these tests' knowledge finds for any task, from one page, until that page is in view. */
const LESSON = "Check the bank feed date";
const searchKnowledge = vi.fn<Knowledge["search"]>(async ({ exclude }) => ({
  pages: exclude.includes("bank") ? [] : [{ id: "bank", text: LESSON }],
}));

/** What a session is built from, for these tests. */
function deps(callModel: CallModel, runTool: RunTool = ranTool) {
  return { paths: { app: home, runtime: home, home }, version: "0.0.0-test", storage, provider: { callModel, classify, compactAboveTokens: COMPACT_ABOVE_TOKENS }, knowledge: { search: searchKnowledge }, tools: toolsWith(runTool), config, mcpServers: [] as string[], notices: [] };
}

/** The domain these tests' sessions work in. */
async function workDomain(): Promise<DomainRow> {
  const domain = await storage.findDomain("Work");
  if (!domain) throw new Error("domain was not saved");
  return domain;
}

async function startSession(callModel: CallModel, runTool: RunTool = ranTool): Promise<Session> {
  const domain = await workDomain();

  return createLiveSession(deps(callModel, runTool), { domain, workspaceId: home, kind: "interactive" });
}

/** Every saved item except reminders, which have tests of their own. */
async function savedItems(sessionId: string): Promise<StoredItem[]> {
  return (await storage.listItemsSinceCompaction(sessionId)).filter((item) => item.kind !== "reminder");
}

/** Runs to the end and returns every event. */
async function runToEnd(session: Session, message: string): Promise<RunEvent[]> {
  const events: RunEvent[] = [];
  await session.run(message, (event) => events.push(event));
  return events;
}

/** Each event as [kind, detail], to compare a run's shape at a glance. Activities and reminders have tests of
 *  their own. */
function shape(events: RunEvent[]): [string, string?][] {
  const shown = events.filter((event) => event.kind !== "activity" && !(event.kind === "item" && event.item.kind === "reminder"));
  return shown.map((event) => {
    if (event.kind === "run_result") return ["run_result", event.endReason];
    if (event.kind !== "item") return [event.kind];
    const { item } = event;
    if (item.kind === "tool_output") return ["tool_output", item.error ?? item.output];
    if (item.kind === "stopped") return ["stopped", item.endReason];
    return [item.kind];
  });
}

test("a first run saves the message, asks the model and saves its reply", async () => {
  const session = await startSession(model(text("Hi there")));

  const events = await runToEnd(session, "Hello");
  const saved = await storage.listItemsSinceCompaction(session.info.id);

  // The first call shows the model its mode, and the client hears the model is working.
  expect(events).toEqual([
    { kind: "item", item: { id: saved[0]?.itemId, kind: "user", text: "Hello" } },
    { kind: "item", item: { id: saved[1]?.itemId, kind: "reminder", text: expect.stringContaining("Ask mode") } },
    { kind: "activity", activity: "working" },
    { kind: "item", item: { id: saved[2]?.itemId, kind: "assistant", text: "Hi there" } },
    { kind: "run_result", endReason: "completed" },
  ]);

  expect(saved[2]).toMatchObject({
    runIndex: 1,
    turnIndex: 1,
    metadata: { responseInfo: { model: "test-model" } },
  });

  expect(requests).toHaveLength(1);
  expect(requests[0]).toMatchObject({
    cacheKey: session.info.id,
    prompt: { protegeVersion: "0.0.0-test", instructions: instructionsFor("interactive") },
  });
  expect(requests[0]?.prompt.tools.map((tool) => tool.name)).toEqual([
    "read_file",
    "write_file",
    "edit_file",
    "view_image",
    "grep",
    "glob",
    "run_command",
    "read_artifact",
    "ask_user",
    "submit_plan",
    "call_agent",
    "search_tools",
  ]);
  expect(requests[0]?.items.map((item) => item.kind)).toEqual(["user", "reminder"]);
});

test("a later run continues the same history", async () => {
  const session = await startSession(model(text("Sure")));

  await runToEnd(session, "Hello");
  await runToEnd(session, "And again");

  // The mode hasn't changed, so the second run adds no reminder.
  const saved = await storage.listItemsSinceCompaction(session.info.id);
  expect(saved.map((item) => [item.kind, item.runIndex])).toEqual([
    ["user", 1],
    ["reminder", 1],
    ["assistant", 1],
    ["user", 2],
    ["assistant", 2],
  ]);

  // The second request carries everything said so far, in order.
  expect(requests[1]?.items.map((item) => item.itemId)).toEqual(saved.slice(0, 4).map((item) => item.itemId));
});

test("an empty message fails before anything is saved", async () => {
  const session = await startSession(model(text("unused")));

  await expect(runToEnd(session, "   ")).rejects.toMatchObject({ code: "invalid_request" });

  expect(requests).toHaveLength(0);
  expect(await savedItems(session.info.id)).toEqual([]);
});

test("a message over 100,000 characters fails with too_long before anything is saved", async () => {
  const session = await startSession(model(text("OK")));

  await expect(runToEnd(session, "x".repeat(100_001))).rejects.toMatchObject({ code: "too_long" });
  expect(requests).toHaveLength(0);
  expect(await storage.listItemsSinceCompaction(session.info.id)).toEqual([]);

  // At the limit is fine, and the session is still free to run.
  expect(shape(await runToEnd(session, "x".repeat(100_000)))).toEqual([["user"], ["assistant"], ["run_result", "completed"]]);
});

test("tool calls run in order, and the model sees their outputs on the next turn", async () => {
  const session = await startSession(model(callTools("read_file", "grep"), text("Done")));

  const events = await runToEnd(session, "Look around");
  const saved = await savedItems(session.info.id);

  expect(shape(events)).toEqual([
    ["user"],
    ["tool_call"],
    ["tool_call"],
    ["tool_output", "ran read_file"],
    ["tool_output", "ran grep"],
    ["assistant"],
    ["run_result", "completed"],
  ]);
  expect(toolCalls.map((call) => call.name)).toEqual(["read_file", "grep"]);

  // Each output points at its call; the answer belongs to the second turn.
  expect(saved.map((item) => [item.kind, item.turnIndex])).toEqual([
    ["user", 1],
    ["tool_call", 1],
    ["tool_call", 1],
    ["tool_output", 1],
    ["tool_output", 1],
    ["assistant", 2],
  ]);
  expect(saved[3]).toMatchObject({ callItemId: saved[1]?.itemId });
  expect(saved[4]).toMatchObject({ callItemId: saved[2]?.itemId });
  expect(requests[1]?.items.map((item) => item.kind)).toEqual([
    "user",
    "reminder",
    "tool_call",
    "tool_call",
    "tool_output",
    "tool_output",
  ]);
});

test("each item is saved before the client hears of it", async () => {
  const session = await startSession(model(callTools("read_file"), text("Done")));
  const savedWhenSent: boolean[] = [];

  await session.run("Look around", (event) => {
    if (event.kind !== "item") return;
    // listItems is synchronous SQL underneath, so the check runs before the run moves on.
    void storage.listItemsSinceCompaction(session.info.id).then((items) => {
      savedWhenSent.push(items.some((item) => item.itemId === event.item.id));
    });
  });

  expect(savedWhenSent).toEqual([true, true, true, true, true]);
});

test("a cut-off reply runs none of its tool calls and records why", async () => {
  const session = await startSession(model({ ...callTools("write_file"), stopReason: "output_limit" }));

  const events = await runToEnd(session, "Write it");

  expect(shape(events)).toEqual([
    ["user"],
    ["tool_call"],
    ["tool_output", "interrupted"],
    ["stopped", "output_limit"],
    ["run_result", "output_limit"],
  ]);
  expect(toolCalls).toEqual([]);
});

test.each([
  [new ProviderError("provider_unavailable", "down"), "provider_unavailable"],
  [new Error("a bug"), "internal_error"],
])("a failed model call ends the run with a stopped item (%s)", async (error, endReason) => {
  const session = await startSession(model(() => Promise.reject(error)));

  const events = await runToEnd(session, "Hello");
  const saved = await savedItems(session.info.id);

  expect(shape(events)).toEqual([["user"], ["stopped", endReason], ["run_result", endReason]]);
  expect(saved.at(-1)).toMatchObject({ kind: "stopped", metadata: { endReason } });
});

test("cancelling during the model call ends the run cancelled", async () => {
  let session!: Session;
  session = await startSession(
    model((signal) => {
      void session.cancel();
      return untilCancelled(signal);
    }),
  );

  const events = await runToEnd(session, "Hello");

  expect(shape(events)).toEqual([["user"], ["stopped", "cancelled"], ["run_result", "cancelled"]]);
});

test("cancelling during a tool stops before the next tool, answering the calls that never ran", async () => {
  let session!: Session;
  session = await startSession(model(callTools("run_command", "write_file")), async (call) => {
    toolCalls.push(call);
    void session.cancel();
    return { output: "stopped partway", error: "cancelled", image: null };
  });

  const events = await runToEnd(session, "Build it");

  expect(shape(events)).toEqual([
    ["user"],
    ["tool_call"],
    ["tool_call"],
    ["tool_output", "cancelled"],
    ["tool_output", "cancelled"],
    ["stopped", "cancelled"],
    ["run_result", "cancelled"],
  ]);
  // The checkpoint before write_file stopped it from starting.
  expect(toolCalls.map((call) => call.name)).toEqual(["run_command"]);
  expect(requests).toHaveLength(1);
});

test("a cancel that arrives with the reply still stops before its tools", async () => {
  let session!: Session;
  session = await startSession(
    model(async () => {
      void session.cancel();
      return callTools("write_file");
    }),
  );

  const events = await runToEnd(session, "Write it");
  const saved = await savedItems(session.info.id);

  // The reply is kept, since it arrived; its tool call never runs.
  expect(shape(events)).toEqual([
    ["user"],
    ["tool_call"],
    ["tool_output", "cancelled"],
    ["stopped", "cancelled"],
    ["run_result", "cancelled"],
  ]);
  expect(toolCalls).toEqual([]);
  expect(saved.map((item) => item.kind)).toEqual(["user", "tool_call", "tool_output", "stopped"]);
});

test("a run that keeps calling tools stops at the turn limit", async () => {
  const session = await startSession(model(callTools("read_file")));

  const events = await runToEnd(session, "Keep going");

  expect(requests).toHaveLength(50);
  expect(toolCalls).toHaveLength(50);
  expect(shape(events).slice(-2)).toEqual([["stopped", "turn_limit"], ["run_result", "turn_limit"]]);
});

test("if the end can't be saved, the client still gets run_result", async () => {
  const session = await startSession(model(text("Hi there")));
  vi.spyOn(storage, "endRun").mockRejectedValueOnce(new Error("disk full"));

  const events = await runToEnd(session, "Hello");

  // The reply was saved and shown before the end failed.
  expect(shape(events)).toEqual([["user"], ["assistant"], ["run_result", "internal_error"]]);
});

test("a run that stopped early is explained to the model on the next run", async () => {
  const session = await startSession(
    model(() => Promise.reject(new ProviderError("provider_unavailable", "down")), text("Back")),
  );

  await runToEnd(session, "Hello");
  const events = await runToEnd(session, "Try again");

  expect(shape(events).at(-1)).toEqual(["run_result", "completed"]);
  const stopped = requests[1]?.items.find((item) => item.kind === "stopped");
  expect(stopped?.content).toEqual({ text: "This run stopped because the model provider couldn't be reached." });
});

test("a tool call is titled for the client", async () => {
  const read = { name: "read_file", arguments: JSON.stringify({ path: "notes.md", offset: null, limit: null }) };
  const session = await startSession(model(callWith(read), text("Done")));

  const events = await runToEnd(session, "Read my notes");

  expect(events).toContainEqual({ kind: "item", item: expect.objectContaining({ kind: "tool_call", tool: "read_file", title: "Read notes.md" }) });
});

test("an image a tool returns is saved inline and sent to the model", async () => {
  const image = { mediaType: "image/png", data: "iVBORw0KGgo=" };
  const session = await startSession(model(callTools("view_image"), text("A logo")), async () => ({
    output: "logo.png (10×5)",
    error: null,
    image,
  }));

  await runToEnd(session, "What's this?");

  const saved = await savedItems(session.info.id);
  expect(saved[2]).toMatchObject({ kind: "tool_output", content: { output: "logo.png (10×5)", image } });
  expect(requests[1]?.items[3]).toMatchObject({ content: { image } });
});

test("a read over the limit is replaced by a request to narrow it", async () => {
  const session = await startSession(model(callTools("read_file"), text("Done")), async () => ({
    output: "x".repeat(50_001),
    error: null,
    image: null,
  }));

  await runToEnd(session, "Read it all");

  const saved = await savedItems(session.info.id);
  expect(saved[2]).toMatchObject({
    kind: "tool_output",
    content: { output: "The output was 50001 characters, over the 50000 limit. Request a smaller part." },
    metadata: { error: "failed" },
  });
});

test("a command's long output is saved as an artifact, and the model sees its start and end", async () => {
  const full = "start\n" + "x".repeat(60_000) + "\nend";
  const session = await startSession(model(callTools("run_command"), text("Done")), async () => ({
    output: full,
    error: null,
    image: null,
  }));

  await runToEnd(session, "Run the build");

  const saved = await savedItems(session.info.id);
  const name = `${saved[1]?.itemId}.txt`;
  expect(saved[2]).toMatchObject({
    kind: "tool_output",
    content: { artifact: { name, mediaType: "text/plain" } },
    metadata: null,
  });

  const preview = saved[2]?.kind === "tool_output" ? saved[2].content.output : "";
  expect(preview.startsWith("start\n")).toBe(true);
  expect(preview.endsWith("\nend")).toBe(true);
  expect(preview).toContain(`saved as ${name}`);

  const artifact = await storage.readArtifact(session.info.id, name);
  expect(new TextDecoder().decode(artifact ?? new Uint8Array())).toBe(full);
});

test("an MCP tool goes through the session's tools: titled by its names, its long output saved as an artifact", async () => {
  const domain = await workDomain();
  const search = {
    name: "mcp__notes__search",
    server: "notes",
    tool: "search",
    description: "Search the notes",
    parameters: { type: "object" },
    readOnly: true,
  };
  const full = "x".repeat(60_000);
  const tools = createTools(mcpTools([search], async () => ({ output: full, error: null, image: null })));
  const session = createLiveSession(
    { ...deps(model(callTools("mcp__notes__search"), text("Done"))), tools },
    { domain, workspaceId: home, kind: "interactive" },
  );

  const events = await runToEnd(session, "Find my notes");

  expect(events).toContainEqual({
    kind: "item",
    item: expect.objectContaining({ kind: "tool_call", tool: "mcp__notes__search", title: "Use notes: search" }),
  });
  const saved = await savedItems(session.info.id);
  const name = `${saved[2]?.itemId}.txt`;
  expect(saved[3]).toMatchObject({ kind: "tool_output", content: { artifact: { name, mediaType: "text/plain" } }, metadata: null });
  expect(new TextDecoder().decode((await storage.readArtifact(session.info.id, name)) ?? new Uint8Array())).toBe(full);
});

test("a tool reads this session's artifacts through the context", async () => {
  let read: string | null = null;
  const session = await startSession(
    model(callTools("run_command"), text("Saved"), callTools("read_artifact"), text("Done")),
    async (call, context) => {
      if (call.name === "run_command") return { output: "y".repeat(60_000), error: null, image: null };

      const items = await savedItems(session.info.id);
      const bytes = await context.readArtifact(`${items[1]?.itemId}.txt`);
      read = bytes && new TextDecoder().decode(bytes);
      return { output: "read", error: null, image: null };
    },
  );

  await runToEnd(session, "Run the build");
  await runToEnd(session, "Show me the middle");

  expect(read).toBe("y".repeat(60_000));
});

/** A tool that asks for approval and reports the answer it got. */
const askingTool: RunTool = async (call, context) => {
  toolCalls.push(call);
  const answer = await context.ask({ kind: "approval", title: "Write notes.md" });
  const approved = answer.kind === "approval" && answer.approved;
  return { output: approved ? "wrote" : "declined", error: approved ? null : "declined", image: null };
};

test("a request waits for respond, then the tool carries on with the answer", async () => {
  const session = await startSession(model(callTools("write_file"), text("Done")), askingTool);
  const events: RunEvent[] = [];

  await session.run("Write my notes", (event) => {
    events.push(event);
    if (event.kind === "request") {
      void session.respond(event.callItemId, { kind: "approval", approved: true });
    }
  });

  const saved = await savedItems(session.info.id);
  expect(shape(events)).toEqual([
    ["user"],
    ["tool_call"],
    ["request"],
    ["tool_output", "wrote"],
    ["assistant"],
    ["run_result", "completed"],
  ]);
  expect(events.find((event) => event.kind === "request")).toEqual({
    kind: "request",
    callItemId: saved[1]?.itemId,
    request: { kind: "approval", title: "Write notes.md" },
  });
});

test("in Ask mode the real gate asks through the session, and a decline never touches the workspace", async () => {
  const write = { name: "write_file", arguments: JSON.stringify({ path: "notes.md", content: "hi" }) };
  const session = await startSession(model(callWith(write), text("OK")), runTool);
  const requests: RunEvent[] = [];

  await session.run("Write my notes", (event) => {
    if (event.kind !== "request") return;
    requests.push(event);
    void session.respond(event.callItemId, { kind: "approval", approved: false, feedback: "not now" });
  });

  expect(requests).toMatchObject([{ request: { kind: "approval", title: "Write notes.md", detail: "hi" } }]);
  const saved = await savedItems(session.info.id);
  expect(saved[2]).toMatchObject({
    kind: "tool_output",
    content: { output: "The user declined this call: not now" },
    metadata: { error: "declined" },
  });
});

test("an answer that doesn't fit is refused, and the request keeps waiting", async () => {
  const session = await startSession(model(callTools("write_file"), text("Done")), askingTool);
  let refusal: unknown;

  await session.run("Write my notes", (event) => {
    if (event.kind !== "request") return;

    session
      .respond(event.callItemId, { kind: "questions", answers: ["yes"] })
      .catch((error: unknown) => {
        refusal = error;
        return session.respond(event.callItemId, { kind: "approval", approved: false });
      });
  });

  expect(refusal).toMatchObject({ code: "invalid_request" });
  const saved = await savedItems(session.info.id);
  expect(saved[2]).toMatchObject({ kind: "tool_output", content: { output: "declined" } });
});

test("a questions answer needs one entry per question, and a skipped question counts as one", async () => {
  const questions = [
    { question: "Which quarter?", options: ["Q3", "Q4"] },
    { question: "What format?", options: ["A table", "A chart"] },
  ];
  const questionsTool: RunTool = async (call, context) => {
    toolCalls.push(call);
    const answer = await context.ask({ kind: "questions", questions });
    return { output: JSON.stringify(answer), error: null, image: null };
  };
  const session = await startSession(model(callTools("ask_user"), text("Done")), questionsTool);
  let refusal: unknown;

  await session.run("Make the report", (event) => {
    if (event.kind !== "request") return;

    session
      .respond(event.callItemId, { kind: "questions", answers: ["Q4"] })
      .catch((error: unknown) => {
        refusal = error;
        return session.respond(event.callItemId, { kind: "questions", answers: [null, "A table"] });
      });
  });

  expect(refusal).toMatchObject({ code: "invalid_request" });
  const saved = await savedItems(session.info.id);
  expect(saved[2]).toMatchObject({
    kind: "tool_output",
    content: { output: JSON.stringify({ kind: "questions", answers: [null, "A table"] }) },
  });
});

test("an answer for a call that isn't waiting is ignored", async () => {
  const session = await startSession(model(text("Hi")));

  await expect(session.respond(999, { kind: "approval", approved: true })).resolves.toBeUndefined();
});

test("cancelling while a request waits ends the run cancelled, and a late answer is ignored", async () => {
  const session = await startSession(model(callTools("write_file", "edit_file")), askingTool);
  const events: RunEvent[] = [];
  let callItemId = 0;

  await session.run("Write my notes", (event) => {
    events.push(event);
    if (event.kind === "request") {
      callItemId = event.callItemId;
      void session.cancel();
    }
  });

  expect(shape(events)).toEqual([
    ["user"],
    ["tool_call"],
    ["tool_call"],
    ["request"],
    ["tool_output", "cancelled"],
    ["tool_output", "cancelled"],
    ["stopped", "cancelled"],
    ["run_result", "cancelled"],
  ]);
  expect(toolCalls).toHaveLength(1);

  await expect(session.respond(callItemId, { kind: "approval", approved: true })).resolves.toBeUndefined();
});

test("an approved plan changes the mode for the next tool batch", async () => {
  const plan: ModelResponse = {
    items: [
      { kind: "assistant", content: { text: "1. Rename the columns" }, providerItem: { api: "test", data: "plan" } },
      { kind: "tool_call", content: { name: "submit_plan", arguments: "{}" }, providerItem: { api: "test", data: "call" } },
    ],
    stopReason: "done",
    info,
  };
  const modes: string[] = [];
  const session = await startSession(model(plan, callTools("write_file"), text("Done")), async (call, context) => {
    modes.push(context.mode);
    return call.name === "submit_plan" ? runTool(call, context) : { output: "wrote", error: null, image: null };
  });
  const beginRun = vi.spyOn(storage, "beginRun");
  const events: RunEvent[] = [];

  await session.setMode("plan");
  await session.run("Plan the cleanup", (event) => {
    events.push(event);
    if (event.kind === "request") {
      void session.respond(event.callItemId, { kind: "plan", approved: true, mode: "auto" });
    }
  });

  // Set before the first run, the mode is saved with the session.
  expect(beginRun.mock.calls[0]?.[0].newSession?.mode).toBe("plan");
  expect(shape(events).slice(0, 6)).toEqual([
    ["user"],
    ["assistant"],
    ["tool_call"],
    ["request"],
    ["mode_changed"],
    ["tool_output", "The user approved your plan. You're in Auto mode now: carry it out."],
  ]);
  expect(modes).toEqual(["plan", "auto"]);
});

/** A call_agent call, as the parent model would make it. */
function callAgent(task: string): ModelResponse {
  return callWith({ name: "call_agent", arguments: JSON.stringify({ description: "Find it", task }) });
}

/** Runs call_agent for real; any other tool records the mode it ran under, and asks only in Ask mode. */
function agentAndAskingTools(modes: string[]): RunTool {
  return async (call, context) => {
    if (call.name === "call_agent") return runTool(call, context);
    modes.push(`${context.kind}:${context.mode}`);
    return context.mode === "ask" ? askingTool(call, context) : { output: "wrote", error: null, image: null };
  };
}

test("call_agent runs a sub-agent in a session of its own and returns its final reply", async () => {
  const session = await startSession(
    model(callAgent("Find where config loads."), text("It's in src/config."), text("Done")),
    runTool,
  );

  const events = await runToEnd(session, "Where is config loaded?");

  expect(shape(events)).toEqual([
    ["user"],
    ["tool_call"],
    ["tool_output", "It's in src/config."],
    ["assistant"],
    ["run_result", "completed"],
  ]);

  // The sub-agent saw only its task, and none of the tools that ask the user or start agents.
  const child = requests[1];
  expect(child?.items).toMatchObject([
    { kind: "user", content: { text: "Find where config loads." } },
    { kind: "reminder", metadata: { mode: "ask" } },
  ]);
  expect(child?.prompt.tools.map((tool) => tool.name)).not.toContain("call_agent");
  expect(child?.prompt.tools.map((tool) => tool.name)).not.toContain("ask_user");
  expect(child?.prompt.instructions).toBe(instructionsFor("subagent"));

  const parentItems = await savedItems(session.info.id);
  const db = new DatabaseSync(join(home, "protege.db"));
  const row = db.prepare("SELECT * FROM sessions WHERE kind = 'subagent'").get();
  db.close();
  expect(row).toMatchObject({
    session_id: child?.cacheKey,
    parent_session_id: session.info.id,
    parent_call_item_id: parentItems[1]?.itemId,
    title: "Find where config loads.",
    mode: "ask",
  });
});

test("a sub-agent's request reaches the client, and it works under the parent's current mode", async () => {
  const modes: string[] = [];
  const session = await startSession(
    model(callAgent("Write the notes."), callTools("write_file"), callTools("write_file"), text("Wrote them."), text("Done")),
    agentAndAskingTools(modes),
  );
  const events: RunEvent[] = [];

  await session.run("Write my notes", (event) => {
    events.push(event);
    if (event.kind === "request") {
      // Switching the parent's mode switches the sub-agent's, from its next batch.
      void session.setMode("auto").then(() => session.respond(event.callItemId, { kind: "approval", approved: true }));
    }
  });

  expect(shape(events)).toEqual([
    ["user"],
    ["tool_call"],
    ["request"],
    ["tool_output", "Wrote them."],
    ["assistant"],
    ["run_result", "completed"],
  ]);
  expect(modes).toEqual(["subagent:ask", "subagent:auto"]);
});

test("cancelling while a sub-agent's request waits cancels the sub-agent and the run", async () => {
  const session = await startSession(
    model(callAgent("Write the notes."), callTools("write_file")),
    agentAndAskingTools([]),
  );
  const events: RunEvent[] = [];

  await session.run("Write my notes", (event) => {
    events.push(event);
    if (event.kind === "request") void session.cancel();
  });

  expect(shape(events)).toEqual([
    ["user"],
    ["tool_call"],
    ["request"],
    ["tool_output", "cancelled"],
    ["stopped", "cancelled"],
    ["run_result", "cancelled"],
  ]);

  const db = new DatabaseSync(join(home, "protege.db"));
  const runs = db.prepare("SELECT s.kind, r.end_reason FROM runs r JOIN sessions s USING (session_id)").all();
  db.close();
  expect(runs).toEqual(
    expect.arrayContaining([
      { kind: "subagent", end_reason: "cancelled" },
      { kind: "interactive", end_reason: "cancelled" },
    ]),
  );
});

test("a sub-agent that stops early is a failed call that says why", async () => {
  const session = await startSession(
    model(callAgent("Summarize the logs."), { ...text("The logs show"), stopReason: "output_limit" }, text("Sorry")),
    runTool,
  );

  await runToEnd(session, "Summarize the logs");

  const saved = await savedItems(session.info.id);
  expect(saved[2]).toMatchObject({
    kind: "tool_output",
    content: { output: "The sub-agent stopped before finishing (output_limit)." },
    metadata: { error: "failed" },
  });
});

test("only an interactive session's mode can change", async () => {
  const domain = await workDomain();
  const parent = { sessionId: "p", callItemId: 1, mode: () => "ask" as const, waiting: new Map() };
  const subagent = createLiveSession(deps(model(text("Hi"))), { domain, workspaceId: home, kind: "subagent", parent });
  const worker = createLiveSession(deps(model(text("Hi"))), { domain, workspaceId: home, kind: "worker" });

  await expect(subagent.setMode("auto")).rejects.toMatchObject({ code: "invalid_request" });
  await expect(worker.setMode("ask")).rejects.toMatchObject({ code: "invalid_request" });
});

test("a mode change adds a reminder before the next call, and only then", async () => {
  const session = await startSession(model(callTools("read_file"), callTools("read_file"), text("Done")), async (call) => {
    if (toolCalls.push(call) === 1) await session.setMode("plan");
    return { output: "ran", error: null, image: null };
  });

  await runToEnd(session, "Look around");

  const reminders = (await storage.listItemsSinceCompaction(session.info.id)).filter((item) => item.kind === "reminder");
  expect(reminders).toMatchObject([
    { turnIndex: 1, metadata: { mode: "ask" } },
    { turnIndex: 2, metadata: { mode: "plan" } },
  ]);
  expect(requests.map((request) => request.items.at(-1)?.kind)).toEqual(["reminder", "reminder", "tool_output"]);
});

test("once the view is over the budget, the model summarizes it and carries on from the summary", async () => {
  const reads = (count: number) => callTools(...Array<string>(count).fill("read_file"));
  // 17 outputs of 40,000 characters come to about 170,000 tokens by the third call: over the provider's budget here,
  // though under OpenAI's.
  const session = await startSession(model(reads(9), reads(8), text("Read 17 files so far."), text("Done")), async () => ({
    output: "x".repeat(40_000),
    error: null,
    image: null,
  }));

  const events = await runToEnd(session, "Read everything");

  const compacting = events.findIndex((event) => event.kind === "activity" && event.activity === "compacting");
  const compactionEvent = events.findIndex((event) => event.kind === "item" && event.item.kind === "compaction");
  expect(compacting).toBeGreaterThan(0);
  expect(compactionEvent).toBeGreaterThan(compacting);
  expect(shape(events).slice(-2)).toEqual([["assistant"], ["run_result", "completed"]]);

  // The summary call sends the whole view: the second request's items, then turn 2's calls and outputs.
  const ids = (request: ModelRequest | undefined) => request?.items.map((item) => item.itemId) ?? [];
  expect(requests[2]?.summaryInstruction).toBeDefined();
  expect(ids(requests[2])).toHaveLength(ids(requests[1]).length + 16);
  expect(ids(requests[2]).slice(0, ids(requests[1]).length)).toEqual(ids(requests[1]));

  // Then the model sees the message, the summary and a fresh reminder.
  expect(requests[3]?.items.map((item) => item.kind)).toEqual(["user", "compaction", "reminder"]);
  expect(requests[3]?.items.at(-2)).toMatchObject({
    content: { summary: "Earlier work in this conversation was summarized to save space.\nIf you found tools with search_tools, they were removed. Search again for any you need.\n\nRead 17 files so far." },
  });

  // The client sees the summary too, as the start of what it can show.
  expect(events[compactionEvent]).toMatchObject({
    item: { kind: "compaction", text: "Earlier work in this conversation was summarized to save space.\nIf you found tools with search_tools, they were removed. Search again for any you need.\n\nRead 17 files so far." },
  });

  // A resumed session loads only what the model can still see, so it carries on from the same view.
  await session.release();
  requests = [];
  const resumed = await resumeLiveSession(deps(model(text("Done again"))), { id: session.info.id, workspaceId: home });
  expect(resumed.info.items[0]).toMatchObject({ kind: "user", text: "Read everything" });
  expect(resumed.info.items[1]).toMatchObject({ kind: "compaction" });

  await runToEnd(resumed, "And the rest");
  expect(requests[0]?.items.map((item) => item.kind)).toEqual(["user", "compaction", "reminder", "assistant", "user"]);
});

/** Every hold, by session. */
function heldSessions(): string[] {
  const db = new DatabaseSync(join(home, "protege.db"), { readOnly: true });
  const rows = db.prepare("SELECT session_id FROM holds").all();
  db.close();
  return rows.map((row) => String(row.session_id));
}

test("release lets go of the hold, tells the engine once, and the session then refuses everything", async () => {
  const domain = await workDomain();
  let releases = 0;

  const session = createLiveSession(deps(model(text("Hi"))), {
    domain,
    workspaceId: home,
    kind: "interactive",
    onRelease: () => releases++,
  });

  await runToEnd(session, "Hello");
  expect(heldSessions()).toEqual([session.info.id]);

  await session.release();
  await session.release();

  expect(heldSessions()).toEqual([]);
  expect(releases).toBe(1);
  await expect(session.run("Again", () => {})).rejects.toMatchObject({ code: "invalid_request" });
  await expect(session.setMode("auto")).rejects.toMatchObject({ code: "invalid_request" });
  await expect(session.respond(1, { kind: "approval", approved: true })).rejects.toMatchObject({ code: "invalid_request" });
});

test("release during a run cancels it and waits for its end to be saved before letting go", async () => {
  const events: RunEvent[] = [];
  let session!: Session;
  let released!: Promise<void>;
  let endedFirst = false;

  session = await startSession(
    model((signal) => {
      released = session.release().then(() => {
        endedFirst = events.some((event) => event.kind === "run_result");
      });
      return untilCancelled(signal);
    }),
  );

  await session.run("Hello", (event) => events.push(event));
  await released;

  // By the time release resolves, the run has ended and saved its end.
  expect(endedFirst).toBe(true);
  expect(shape(events)).toEqual([["user"], ["stopped", "cancelled"], ["run_result", "cancelled"]]);
  expect((await savedItems(session.info.id)).at(-1)).toMatchObject({ kind: "stopped" });
  expect(heldSessions()).toEqual([]);
});

test("releasing a session that never ran saves nothing and holds nothing", async () => {
  const session = await startSession(model(text("Hi")));

  await session.release();

  expect(heldSessions()).toEqual([]);
  expect(await storage.listItemsSinceCompaction(session.info.id)).toEqual([]);
});

/** A session that ran once and let go, as if its terminal was closed. */
async function sessionThatRan(...replies: ModelResponse[]): Promise<string> {
  const session = await startSession(model(...replies));
  await runToEnd(session, "Hello");
  await session.release();
  return session.info.id;
}

/** Changes the database directly, for states a test can't reach through the API. */
function sql(statement: string): void {
  const db = new DatabaseSync(join(home, "protege.db"));
  db.exec(statement);
  db.close();
}

test("resume brings back the history and mode, and the next run carries on", async () => {
  const session = await startSession(model(text("Hi")));
  await runToEnd(session, "Hello");
  await session.setMode("plan");
  await session.release();
  requests = [];

  const resumed = await resumeLiveSession(deps(model(text("Welcome back"))), { id: session.info.id, workspaceId: home });

  expect(resumed.info).toMatchObject({
    id: session.info.id,
    domain: "Work",
    mode: "plan",
  });
  expect(resumed.info.items.filter((item) => item.kind !== "reminder")).toEqual([
    { id: expect.any(Number), kind: "user", text: "Hello" },
    { id: expect.any(Number), kind: "assistant", text: "Hi" },
  ]);
  expect(heldSessions()).toEqual([session.info.id]);

  await runToEnd(resumed, "Again");

  // The model sees the earlier run, and the new run is the session's second.
  const texts = requests[0]?.items.flatMap((item) => (item.kind === "user" || item.kind === "assistant" ? [item.content.text] : []));
  expect(texts).toEqual(["Hello", "Hi", "Again"]);
  expect((await storage.listItemsSinceCompaction(session.info.id)).at(-1)).toMatchObject({ runIndex: 2 });
});

test("only an open interactive session from this folder can be resumed, and a refusal holds nothing", async () => {
  const domain = await workDomain();

  const worker = createLiveSession(deps(model(text("Done"))), { domain, workspaceId: home, kind: "worker" });
  await runToEnd(worker, "Do it");
  await worker.release();

  const finished = await sessionThatRan(text("Hi"));
  sql(`UPDATE sessions SET finished_at = '2026-01-01' WHERE session_id = '${finished}'`);

  const elsewhere = await sessionThatRan(text("Hi"));

  for (const [id, workspaceId] of [
    ["no-such-session", home],
    [worker.info.id, home],
    [finished, home],
    [elsewhere, "/another/folder"],
  ] as const) {
    await expect(resumeLiveSession(deps(model(text("Hi"))), { id, workspaceId })).rejects.toMatchObject({ code: "not_found" });
  }

  expect(heldSessions()).toEqual([]);
});

test("a session held by a live process is in use; once its holder has died it can be resumed", async () => {
  const session = await startSession(model(text("Hi")));
  await runToEnd(session, "Hello");

  await expect(resumeLiveSession(deps(model(text("Hi"))), { id: session.info.id, workspaceId: home })).rejects.toMatchObject({
    code: "in_use",
  });

  // As if that terminal crashed without letting go.
  sql("UPDATE holds SET pid = 2000000000");

  const resumed = await resumeLiveSession(deps(model(text("Hi"))), { id: session.info.id, workspaceId: home });
  expect(resumed.info.id).toBe(session.info.id);
});

test("resume ends a run that a crash left unfinished, answering its calls and saying it was interrupted", async () => {
  // A run that saved its message and a reply with two tool calls, then the process died.
  const domain = await workDomain();
  const prompt = { protegeVersion: "0.0.0-test", instructions: "", tools: [] };
  const newSession = { id: "s1", domainId: domain.id, workspaceId: home, kind: "interactive" as const, parent: null, title: "Hi", mode: "ask" as const, prompt };
  const { runIndex } = await storage.beginRun({ sessionId: "s1", newSession, message: { kind: "user", content: { text: "Edit both" }, metadata: null, turnIndex: 1, providerItem: null } });
  const call = (name: string) => ({ kind: "tool_call" as const, content: { name, arguments: "{}" }, metadata: { title: name, responseInfo: null }, turnIndex: 1, providerItem: null });
  const [first, second] = await storage.addItems("s1", runIndex, [call("edit_file"), call("write_file")]);
  sql("UPDATE holds SET pid = 2000000000");

  const resumed = await resumeLiveSession(deps(model(text("Hi"))), { id: "s1", workspaceId: home });

  expect(resumed.info.items.slice(-3)).toEqual([
    { id: expect.any(Number), kind: "tool_output", callItemId: first?.itemId, output: TOOL_NOT_RUN, error: "interrupted" },
    { id: expect.any(Number), kind: "tool_output", callItemId: second?.itemId, output: TOOL_NOT_RUN, error: "interrupted" },
    { id: expect.any(Number), kind: "stopped", endReason: "interrupted" },
  ]);
  expect((await storage.listItemsSinceCompaction("s1")).at(-1)).toMatchObject({ content: { text: stoppedText("interrupted") } });
  expect(await storage.getSession("s1")).toMatchObject({ unfinishedRun: null });
});

test("resume replaces a prompt saved by another version of Protege", async () => {
  const id = await sessionThatRan(text("Hi"));
  requests = [];

  const resumed = await resumeLiveSession(
    { ...deps(model(text("Hi"))), version: "0.0.1-test" },
    { id, workspaceId: home },
  );
  await runToEnd(resumed, "Again");

  expect((await storage.getSession(id))?.prompt.protegeVersion).toBe("0.0.1-test");
  expect(requests[0]?.prompt.protegeVersion).toBe("0.0.1-test");
});

test("finish records how it went, finishes the session and lets go; it's then neither listed nor resumable", async () => {
  const session = await startSession(model(text("Hi")));
  await runToEnd(session, "Hello");
  const finishSession = vi.spyOn(storage, "finishSession");

  await session.finish("success", "  The bank feed was a day late  ");

  expect(finishSession).toHaveBeenCalledWith(session.info.id, { outcome: "success", note: "The bank feed was a day late" });
  expect(heldSessions()).toEqual([]);
  await expect(session.run("Again", () => {})).rejects.toMatchObject({ code: "invalid_request" });
  await expect(session.finish("success")).rejects.toMatchObject({ code: "invalid_request" });
  expect(await storage.listOpenSessions(home)).toEqual([]);
  await expect(resumeLiveSession(deps(model(text("Hi"))), { id: session.info.id, workspaceId: home })).rejects.toMatchObject({
    code: "not_found",
  });
});

test("a blank note is saved as no note", async () => {
  const session = await startSession(model(text("Hi")));
  await runToEnd(session, "Hello");
  const finishSession = vi.spyOn(storage, "finishSession");

  await session.finish("failure", "   ");

  expect(finishSession).toHaveBeenCalledWith(session.info.id, { outcome: "failure", note: null });
});

test("finish is refused for a worker, before the first run, during a run, and after release", async () => {
  const domain = await workDomain();

  const worker = createLiveSession(deps(model(text("Done"))), { domain, workspaceId: home, kind: "worker" });
  await runToEnd(worker, "Do it");
  await expect(worker.finish("success")).rejects.toMatchObject({ code: "invalid_request" });

  const fresh = await startSession(model(text("Hi")));
  await expect(fresh.finish("success")).rejects.toMatchObject({ code: "invalid_request" });

  let during!: Promise<void>;
  let session!: Session;
  session = await startSession(
    model(async () => {
      during = session.finish("success");
      return text("Hi");
    }),
  );
  await runToEnd(session, "Hello");
  await expect(during).rejects.toMatchObject({ code: "invalid_request" });

  await session.release();
  await expect(session.finish("success")).rejects.toMatchObject({ code: "invalid_request" });
  expect((await storage.getSession(session.info.id))?.finishedAt).toBeNull();
});

test("a note over 2,000 characters is too long, and the session stays open", async () => {
  const session = await startSession(model(text("Hi")));
  await runToEnd(session, "Hello");

  await expect(session.finish("success", "x".repeat(2001))).rejects.toMatchObject({ code: "too_long" });

  expect((await storage.getSession(session.info.id))?.finishedAt).toBeNull();
  expect(heldSessions()).toEqual([session.info.id]);
  await session.finish("success", "x".repeat(2000));
});

test("if finishing can't be saved, the session stays open and held, and can carry on", async () => {
  const session = await startSession(model(text("Hi")));
  await runToEnd(session, "Hello");
  vi.spyOn(storage, "finishSession").mockRejectedValueOnce(new Error("disk full"));

  await expect(session.finish("success")).rejects.toThrow("disk full");

  expect(heldSessions()).toEqual([session.info.id]);
  await runToEnd(session, "Still here");
  await session.finish("success");
  expect((await storage.getSession(session.info.id))?.finishedAt).toEqual(expect.any(String));
});

/** What logError has written in this test's home, or nothing. */
async function errorLog(): Promise<string> {
  return readFile(join(home, "logs", "error.log"), "utf8").catch(() => "");
}

/** Logging doesn't hold up the run, so the entry lands a moment after it ends. */
async function expectLogged(text: string): Promise<void> {
  await vi.waitFor(async () => expect(await errorLog()).toContain(text));
}

test("a listener that throws doesn't stop the run, and is logged", async () => {
  const session = await startSession(model(text("Hi")));
  const kinds: string[] = [];
  let thrown = false;

  await session.run("Hello", (event) => {
    kinds.push(event.kind);

    // Once: each throw is logged without waiting, so more would still be writing when the test cleans up.
    if (!thrown) {
      thrown = true;
      throw new Error("listener broke");
    }
  });

  expect(kinds.at(-1)).toBe("run_result");
  await expectLogged("listener\n  Error: listener broke");
});

test("a run that ends in a bug or a refused request logs the error; one the provider couldn't serve doesn't", async () => {
  // First, so its entry would have landed by the time the later ones have.
  const unavailable = await startSession(model(() => Promise.reject(new ProviderError("provider_unavailable", "503"))));
  await runToEnd(unavailable, "Hello");

  const bug = await startSession(model(() => Promise.reject(new TypeError("undefined is not a function"))));
  expect(shape(await runToEnd(bug, "Hello")).at(-1)).toEqual(["run_result", "internal_error"]);
  await expectLogged(`run ${bug.info.id}\n  TypeError: undefined is not a function`);

  const refused = await startSession(model(() => Promise.reject(new ProviderError("provider_error", "400 bad request"))));
  await runToEnd(refused, "Hello");
  await expectLogged(`run ${refused.info.id}\n  ProviderError: 400 bad request`);

  expect(await errorLog()).not.toContain(`run ${unavailable.info.id}`);
});

test("a run whose end can't be saved logs why", async () => {
  const session = await startSession(model(text("Hi")));
  vi.spyOn(storage, "endRun").mockRejectedValueOnce(new Error("disk full"));

  expect(shape(await runToEnd(session, "Hello")).at(-1)).toEqual(["run_result", "internal_error"]);
  await expectLogged(`endRun ${session.info.id}\n  Error: disk full`);
});

test("a session is titled by its first message's first line, with … when it's cut to 60 characters", async () => {
  const session = await startSession(model(text("Hi")));
  const long = "Find out why the nightly export to the data warehouse keeps failing";

  await runToEnd(session, `${long}\nIt started on Monday.`);

  expect((await storage.listOpenSessions(home)).map((row) => row.title)).toEqual([`${long.slice(0, 60)}…`]);
});

test("a busy database refuses the run before it starts, saving and sending nothing", async () => {
  const session = await startSession(model(text("Hi")));
  const events: RunEvent[] = [];
  vi.spyOn(storage, "beginRun").mockRejectedValueOnce(new ApiError("busy", "Protege's database is busy; try again in a moment"));

  await expect(session.run("Hello", (event) => events.push(event))).rejects.toMatchObject({ code: "busy" });

  expect(events).toEqual([]);
  expect(await storage.listOpenSessions(home)).toEqual([]);
  await runToEnd(session, "Hello again");
  expect((await storage.listOpenSessions(home)).map((row) => row.title)).toEqual(["Hello again"]);
});

const knowledgeOn: Config = { ...config, knowledge: "on" };
const toolSearchOn: Config = { ...config, tool_search: "on" };
let taskSummaries: ModelRequest[] = [];

/** Answers the task-summary call itself, so a test's scripted steps are only the real model calls. */
function summarizingTasks(callModel: CallModel): CallModel {
  return async (request, signal, onRetry) => {
    if (request.summaryInstruction !== TASK_SUMMARY_INSTRUCTION) return callModel(request, signal, onRetry);
    taskSummaries.push({ ...request, items: [...request.items] });
    return text("Closing March");
  };
}

async function startSearchingSession(settings: Config, callModel: CallModel, runTool: RunTool = ranTool): Promise<Session> {
  taskSummaries = [];
  const domain = await workDomain();
  return createLiveSession({ ...deps(summarizingTasks(callModel)), tools: toolsWith(runTool), config: settings }, { domain, workspaceId: home, kind: "interactive" });
}

function activities(events: RunEvent[]): string[] {
  return events.flatMap((event) => (event.kind === "activity" ? [event.activity] : []));
}

function notices(events: RunEvent[]): string[] {
  return events.flatMap((event) => (event.kind === "notice" ? [event.text] : []));
}

test("with knowledge and tool search off, a run neither summarizes the task nor searches", async () => {
  const session = await startSession(summarizingTasks(model(text("Hi"))));
  taskSummaries = [];

  const events = await runToEnd(session, "Hello");

  expect(taskSummaries).toEqual([]);
  expect(activities(events)).toEqual(["working"]);
  expect(requests[0]?.items.map((item) => item.kind)).toEqual(["user", "reminder"]);
});

test("with knowledge on, a run starts by summarizing the task and learning, and the model then sees the lesson", async () => {
  const session = await startSearchingSession(knowledgeOn, model(text("Hi"), text("Again")));

  const events = await runToEnd(session, "Close the March books");

  expect(activities(events)).toEqual(["learning", "working"]);
  expect(taskSummaries.map((request) => request.items.map((item) => item.kind))).toEqual([["user"]]);
  expect(requests[0]?.items.map((item) => item.kind)).toEqual(["user", "knowledge", "reminder"]);
  expect(requests[0]?.items[1]).toMatchObject({ content: { text: knowledgeText([{ id: "bank", text: LESSON }]) }, metadata: { summary: "Closing March", pages: ["bank"] } });

  // The next run searches again, but the knowledge already in view isn't added twice.
  await runToEnd(session, "And April");
  expect(taskSummaries).toHaveLength(2);
  expect(searchKnowledge.mock.lastCall).toEqual([{ task: "Closing March", domain: "Work", exclude: ["bank"] }, expect.any(Function)]);
  expect(requests[1]?.items.filter((item) => item.kind === "knowledge")).toHaveLength(1);
});

test("with only tool search on, a run neither summarizes the task nor searches before its first call", async () => {
  const session = await startSearchingSession(toolSearchOn, model(text("Hi")));

  const events = await runToEnd(session, "Hello");

  expect(taskSummaries).toEqual([]);
  expect(activities(events)).toEqual(["working"]);
  expect(requests[0]?.items.map((item) => item.kind)).toEqual(["user", "reminder"]);
});

test("after a compaction drops what search added, the next call searches again", async () => {
  const reads = (count: number) => callTools(...Array<string>(count).fill("read_file"));
  const session = await startSearchingSession(knowledgeOn, model(reads(9), reads(8), text("Read 17 files so far."), text("Done")), async () => ({
    output: "x".repeat(50_000),
    error: null,
    image: null,
  }));

  await runToEnd(session, "Read everything");

  // Once at the start of the run, once after the compaction.
  expect(taskSummaries).toHaveLength(2);
  expect(requests[3]?.items.map((item) => item.kind)).toEqual(["user", "compaction", "knowledge", "reminder"]);
});

test("a lesson over Protege's limit, from a knowledge search that doesn't keep within it, is logged, the user told, and left out", async () => {
  searchKnowledge.mockResolvedValueOnce({ pages: [{ id: "big", text: "x".repeat(50_001) }] });
  const session = await startSearchingSession(knowledgeOn, model(text("Hi")));

  const events = await runToEnd(session, "Hello");

  expect(requests[0]?.items.map((item) => item.kind)).toEqual(["user", "reminder"]);
  expect(notices(events)).toEqual(["Knowledge search failed: the result was too large. The task can continue without it."]);
  await expectLogged(`search ${session.info.id}\n  SearchTooLargeError: The search's result was over Protege's limit`);
});

test("knowledge asks the provider's questions within the run, so a retry shows", async () => {
  classify.mockImplementationOnce(async (_request, _signal, onRetry) => {
    onRetry();
    return [1];
  });
  searchKnowledge.mockImplementationOnce(async ({ task }, ask) => {
    await ask({ context: task, questions: ["Does the task need this?"] });
    return { pages: [] };
  });
  const session = await startSearchingSession(knowledgeOn, model(text("Hi")));

  const events = await runToEnd(session, "Close March");

  expect(activities(events)).toEqual(["learning", "retrying", "working"]);
  expect(classify).toHaveBeenCalledWith({ context: "Closing March", questions: ["Does the task need this?"] }, expect.any(AbortSignal), expect.any(Function));
});

test("a knowledge failure is logged, the user told, and the run goes on without lessons", async () => {
  searchKnowledge.mockRejectedValueOnce(new Error("The pages couldn't be read"));
  const session = await startSearchingSession(knowledgeOn, model(text("Hi")));

  const events = await runToEnd(session, "Hello");

  // Told as it happens: after the message, before the run's work.
  const kinds = events.map((event) => (event.kind === "activity" ? event.activity : event.kind === "item" ? event.item.kind : event.kind));
  expect(kinds).toEqual(["user", "learning", "notice", "reminder", "working", "assistant", "run_result"]);
  expect(notices(events)).toEqual(["Knowledge search failed: an error in Protege. The task can continue without it."]);
  expect(events.at(-1)).toEqual({ kind: "run_result", endReason: "completed" });
  expect(requests[0]?.items.map((item) => item.kind)).toEqual(["user", "reminder"]);
  await expectLogged(`search ${session.info.id}\n  Error: The pages couldn't be read`);
});

test("a cancel while learning ends the run cancelled, not as a knowledge failure", async () => {
  let session!: Session;
  classify.mockImplementationOnce((_request, signal) => {
    void session.cancel();
    return untilCancelled(signal);
  });
  searchKnowledge.mockImplementationOnce(async ({ task }, ask) => {
    await ask({ context: task, questions: ["Does the task need this?"] });
    return { pages: [] };
  });
  session = await startSearchingSession(knowledgeOn, model(text("Hi")));

  const events = await runToEnd(session, "Hello");

  expect(events.at(-1)).toEqual({ kind: "run_result", endReason: "cancelled" });
  expect(requests).toEqual([]);
  expect(notices(events)).toEqual([]);
});

test("a knowledge failure from the provider is told in the words a stopped run uses", async () => {
  searchKnowledge
    .mockRejectedValueOnce(new ProviderError("provider_unavailable", "busy"))
    .mockRejectedValueOnce(new ProviderError("provider_error", "403 no access"));
  const session = await startSearchingSession(knowledgeOn, model(text("Hi"), text("Hi again")));

  const events = [...(await runToEnd(session, "Hello")), ...(await runToEnd(session, "Hello again"))];

  expect(notices(events)).toEqual([
    "Knowledge search failed: the model provider couldn't be reached. The task can continue without it.",
    "Knowledge search failed: the model provider returned an error. The task can continue without it.",
  ]);
});

const notesTools = mcpTools(
  ["search", "add"].map((tool) => ({
    name: `mcp__notes__${tool}`,
    server: "notes",
    tool,
    description: `${tool} notes`,
    parameters: { type: "object" },
    readOnly: tool === "search",
  })),
  async () => ({ output: "3 notes", error: null, image: null }),
);

/** The engine's tools with the notes server's, run for real unless a test passes its own runner. */
const notesRunTool = createTools(notesTools).run;

/** A session whose engine offers the notes server's tools beyond the built-ins, and with tool search on, names the
 *  server for search_tools. */
async function startOfferingSession(settings: Config, callModel: CallModel, runTool: RunTool = ranTool): Promise<Session> {
  taskSummaries = [];
  const domain = await workDomain();
  const tools = { ...createTools(notesTools), run: runTool };
  const mcpServers = settings.tool_search === "on" ? ["notes"] : [];
  return createLiveSession({ ...deps(summarizingTasks(callModel)), tools, config: settings, mcpServers }, { domain, workspaceId: home, kind: "interactive" });
}

function searchFor(...queries: string[]): ModelResponse {
  return callWith(...queries.map((query) => ({ name: "search_tools", arguments: JSON.stringify({ query }) })));
}

/** What each tool call's output said, in order. */
function outputs(request: ModelRequest | undefined): string[] {
  return (request?.items ?? []).flatMap((item) => (item.kind === "tool_output" ? [item.content.output] : []));
}

function addedNames(request: ModelRequest | undefined): string[][] {
  return (request?.items ?? []).flatMap((item) => (item.kind === "added_tools" ? [item.content.tools.map((tool) => tool.name)] : []));
}

test("with tool search off, the model is offered the engine's tools once, without summarizing the task", async () => {
  const session = await startOfferingSession(config, model(text("Hi"), text("Again")));

  const events = await runToEnd(session, "Find my notes");
  await runToEnd(session, "And again");

  expect(taskSummaries).toEqual([]);
  expect(activities(events)).toEqual(["working"]);
  expect(requests[0]?.items.map((item) => item.kind)).toEqual(["user", "added_tools", "reminder"]);
  expect(requests[0]?.items[1]).toMatchObject({
    content: { tools: [{ name: "mcp__notes__search" }, { name: "mcp__notes__add" }] },
    metadata: null,
  });
  expect(events).toContainEqual({ kind: "item", item: { id: expect.any(Number), kind: "added_tools", tools: ["mcp__notes__search", "mcp__notes__add"] } });
  // Already in view, so the next run adds nothing.
  expect(requests[1]?.items.filter((item) => item.kind === "added_tools")).toHaveLength(1);
});

test("with only knowledge on, the lesson comes first, then the engine's tools", async () => {
  const session = await startOfferingSession(knowledgeOn, model(text("Hi")));

  await runToEnd(session, "Find my notes");

  expect(requests[0]?.items.map((item) => item.kind)).toEqual(["user", "knowledge", "added_tools", "reminder"]);
});

test("after a compaction drops them, the engine's tools are offered again", async () => {
  const reads = (count: number) => callTools(...Array<string>(count).fill("read_file"));
  const session = await startOfferingSession(config, model(reads(9), reads(8), text("Read 17 files so far."), text("Done")), async () => ({
    output: "x".repeat(50_000),
    error: null,
    image: null,
  }));

  await runToEnd(session, "Read everything");

  expect(requests[3]?.items.map((item) => item.kind)).toEqual(["user", "compaction", "added_tools", "reminder"]);
});

test("a resumed session that already has the engine's tools in view isn't offered them again", async () => {
  const session = await startOfferingSession(config, model(text("Hi")));
  await runToEnd(session, "Find my notes");
  await session.release();
  requests = [];

  const resumed = await resumeLiveSession({ ...deps(model(text("Welcome back"))), tools: createTools(notesTools) }, { id: session.info.id, workspaceId: home });
  await runToEnd(resumed, "Again");

  expect(requests[0]?.items.filter((item) => item.kind === "added_tools")).toHaveLength(1);
});

test("with tool search on, the reminder names the servers, and search_tools adds what it finds before the next call", async () => {
  classify.mockResolvedValueOnce([0.9, 0.2]);
  const session = await startOfferingSession(toolSearchOn, model(searchFor("find a note"), text("Found it")), notesRunTool);

  const events = await runToEnd(session, "Find my note on March");

  // No tools up front: the model finds them.
  expect(requests[0]?.items.map((item) => item.kind)).toEqual(["user", "reminder"]);
  expect(requests[0]?.items[1]).toMatchObject({ content: { text: expect.stringContaining("Connected MCP servers: notes.") } });
  expect(classify).toHaveBeenCalledWith(
    { context: "find a note", questions: ["Does the task need this tool? mcp__notes__search: search notes", "Does the task need this tool? mcp__notes__add: add notes"] },
    expect.any(AbortSignal),
    expect.any(Function),
  );
  expect(requests[1]?.items.map((item) => item.kind)).toEqual(["user", "reminder", "tool_call", "tool_output", "added_tools"]);
  expect(outputs(requests[1])).toEqual(["Found 1 tool: mcp__notes__search. It's available now."]);
  expect(addedNames(requests[1])).toEqual([["mcp__notes__search"]]);
  expect(activities(events)).toEqual(["working", "working"]);
  expect(taskSummaries).toEqual([]);
});

test("search_tools finds nothing already in view or found earlier in the turn, and saves what it found once", async () => {
  const session = await startOfferingSession(toolSearchOn, model(searchFor("notes", "notes again"), searchFor("notes once more"), text("Done")), notesRunTool);

  await runToEnd(session, "Look at my notes");

  // Every question is answered yes: the first search finds both, and the rest nothing new.
  expect(outputs(requests[1])).toEqual(["Found 2 tools: mcp__notes__search, mcp__notes__add. They're available now.", "No new tools matched."]);
  expect(addedNames(requests[1])).toEqual([["mcp__notes__search", "mcp__notes__add"]]);
  expect(outputs(requests[2]).at(-1)).toBe("No new tools matched.");
  expect(addedNames(requests[2])).toEqual([["mcp__notes__search", "mcp__notes__add"]]);
});

test("a search's output and the tools it found are saved in one write, so a crash can't part them", async () => {
  const addItems = vi.spyOn(storage, "addItems");
  const session = await startOfferingSession(toolSearchOn, model(searchFor("notes"), text("Done")), notesRunTool);

  await runToEnd(session, "Look at my notes");

  const writes = addItems.mock.calls.map(([, , items]) => items.map((item) => item.kind));
  addItems.mockRestore();
  expect(writes).toContainEqual(["tool_output", "added_tools"]);
});

test("a compaction drops the tools a search found, says so, and a later search finds them again", async () => {
  const searchAndRead = callWith(
    { name: "search_tools", arguments: JSON.stringify({ query: "notes" }) },
    ...Array.from({ length: 13 }, () => ({ name: "read_file", arguments: "{}" })),
  );
  const session = await startOfferingSession(toolSearchOn, model(searchAndRead, text("Read 13 files."), searchFor("notes"), text("Done")), async (call, context) =>
    call.name === "read_file" ? { output: "x".repeat(50_000), error: null, image: null } : notesRunTool(call, context),
  );

  await runToEnd(session, "Read everything");

  // After the summary call: the definitions are gone, and the model is told.
  expect(requests[2]?.items.map((item) => item.kind)).toEqual(["user", "compaction", "reminder"]);
  expect(requests[2]?.items[1]).toMatchObject({ content: { summary: expect.stringContaining("If you found tools with search_tools, they were removed.") } });
  expect(addedNames(requests[3])).toEqual([["mcp__notes__search", "mcp__notes__add"]]);
});

test("a search_tools failure goes back to the model, logged, and the run goes on", async () => {
  classify.mockRejectedValueOnce(new ProviderError("provider_unavailable", "busy"));
  const session = await startOfferingSession(toolSearchOn, model(searchFor("notes"), text("Going on without it")), notesRunTool);

  const events = await runToEnd(session, "Look at my notes");

  expect(outputs(requests[1])).toEqual(["Tool search failed: the model provider couldn't be reached. The task can continue without it."]);
  expect(requests[1]?.items.at(-1)).toMatchObject({ kind: "tool_output", metadata: { error: "failed" } });
  expect(notices(events)).toEqual([]);
  expect(events.at(-1)).toEqual({ kind: "run_result", endReason: "completed" });
  await expectLogged(`search_tools ${session.info.id}\n  ProviderError: busy`);
});

test("a cancel during search_tools ends the run cancelled, not as a tool search failure", async () => {
  let session!: Session;
  classify.mockImplementationOnce((_request, signal) => {
    void session.cancel();
    return untilCancelled(signal);
  });
  session = await startOfferingSession(toolSearchOn, model(searchFor("notes")), notesRunTool);

  const events = await runToEnd(session, "Look at my notes");

  expect(events.at(-1)).toEqual({ kind: "run_result", endReason: "cancelled" });
  const saved = await storage.listItemsSinceCompaction(session.info.id);
  expect(saved.filter((item) => item.kind === "tool_output").map((item) => item.content.output)).toEqual(["Cancelled."]);
  expect(await errorLog()).not.toContain("search_tools");
});

test("the tools a search found are kept, right after its output, when the run stops before the next call", async () => {
  let session!: Session;
  const calls = callWith(
    { name: "search_tools", arguments: JSON.stringify({ query: "notes" }) },
    { name: "read_file", arguments: "{}" },
    { name: "read_file", arguments: "{}" },
  );
  session = await startOfferingSession(toolSearchOn, model(calls), async (call, context) => {
    if (call.name === "read_file") await session.cancel();
    return notesRunTool(call, context);
  });

  const events = await runToEnd(session, "Look at my notes");

  expect(events.at(-1)).toEqual({ kind: "run_result", endReason: "cancelled" });
  const saved = await storage.listItemsSinceCompaction(session.info.id);
  expect(saved.slice(-5).map((item) => item.kind)).toEqual(["tool_output", "added_tools", "tool_output", "tool_output", "stopped"]);
  expect(saved.at(-2)).toMatchObject({ content: { output: TOOL_NOT_RUN } });
  expect(saved.at(-4)).toMatchObject({ content: { tools: [{ name: "mcp__notes__search" }, { name: "mcp__notes__add" }] } });
});

test("a tool search result over Protege's limit is logged and left out whole, and the model hears the search failed", async () => {
  const huge = mcpTools(
    [{ name: "mcp__notes__huge", server: "notes", tool: "huge", description: "d".repeat(50_000), parameters: { type: "object" }, readOnly: true }],
    async () => ({ output: "", error: null, image: null }),
  );
  const domain = await workDomain();
  const tools = createTools([...notesTools, ...huge]);
  const session = createLiveSession(
    { ...deps(model(searchFor("notes"), text("Going on without it"))), tools, config: toolSearchOn, mcpServers: ["notes"] },
    { domain, workspaceId: home, kind: "interactive" },
  );

  const events = await runToEnd(session, "Look at my notes");

  // Every question is answered yes: the three tools together are over the limit, so none is added.
  expect(outputs(requests[1])).toEqual(["Tool search failed: the result was too large. The task can continue without it."]);
  expect(addedNames(requests[1])).toEqual([]);
  expect(notices(events)).toEqual([]);
  await expectLogged(`search_tools ${session.info.id}\n  SearchTooLargeError: The search's result was over Protege's limit`);
});

test("with tool search off, search_tools says every tool is already available, without asking", async () => {
  const session = await startOfferingSession(config, model(searchFor("notes"), text("Done")), notesRunTool);

  await runToEnd(session, "Look at my notes");

  expect(outputs(requests[1])).toEqual(["Tool search is off: every tool you can use is already available."]);
  expect(classify).not.toHaveBeenCalled();
});

test("a resume on an engine with other servers tells the model only that they changed", async () => {
  const session = await startOfferingSession(toolSearchOn, model(text("Hi")));
  await runToEnd(session, "Hello");
  await session.release();
  requests = [];

  const resumed = await resumeLiveSession(
    { ...deps(model(text("Welcome back"))), tools: createTools(notesTools), config: toolSearchOn, mcpServers: ["notes", "crm"] },
    { id: session.info.id, workspaceId: home },
  );
  await runToEnd(resumed, "Again");

  const reminders = requests[0]?.items.filter((item) => item.kind === "reminder");
  expect(reminders?.map((item) => item.kind === "reminder" && item.content.text)).toEqual([
    expect.stringContaining("Connected MCP servers: notes."),
    "Connected MCP servers: notes, crm. To use their tools, find them with search_tools.",
  ]);
});

test("a sub-agent searches no knowledge and gets none of its parent's tools: the engine's tools come to it as to any session", async () => {
  const session = await startOfferingSession(
    { ...knowledgeOn },
    model(callAgent("Search the notes."), text("Three notes."), text("Done")),
    runTool,
  );

  await runToEnd(session, "What do the notes say?");

  expect(taskSummaries).toHaveLength(1);
  expect(searchKnowledge).toHaveBeenCalledTimes(1);
  expect(requests[1]?.items.map((item) => item.kind)).toEqual(["user", "added_tools", "reminder"]);
  expect(addedNames(requests[1])).toEqual([["mcp__notes__search", "mcp__notes__add"]]);
});

test("with tool search on, a sub-agent starts with no added tools, and its reminder names the servers", async () => {
  const session = await startOfferingSession(toolSearchOn, model(searchFor("notes"), callAgent("Search the notes."), text("Three notes."), text("Done")), (call, context) =>
    call.name === "call_agent" ? runTool(call, context) : notesRunTool(call, context),
  );

  await runToEnd(session, "What do the notes say?");

  // The parent found both tools; the sub-agent's first request has neither.
  expect(addedNames(requests[1])).toEqual([["mcp__notes__search", "mcp__notes__add"]]);
  expect(requests[2]?.items.map((item) => item.kind)).toEqual(["user", "reminder"]);
  expect(requests[2]?.items[1]).toMatchObject({ content: { text: expect.stringContaining("Connected MCP servers: notes.") } });
});

test("a session's info carries the engine's notices", async () => {
  const domain = await workDomain();
  const notices = ["MCP server github didn't start: GITHUB_TOKEN isn't set."];

  const session = createLiveSession({ ...deps(model(text("Hi"))), notices }, { domain, workspaceId: home, kind: "interactive" });

  expect(session.info.notices).toEqual(notices);
});
