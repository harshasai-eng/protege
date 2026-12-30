import { expect, test, vi } from "vitest";
import type { Mode, UserAnswer } from "../protocol/index.ts";
import type { SessionKind } from "../storage/index.ts";
import { MAX_OUTPUT_BYTES, type Workspace } from "../workspace/index.ts";
import { createTools, listBuiltInTools, searchTools, type ToolCall, type ToolContext } from "./index.ts";

const { run: runTool, title: buildToolTitle } = createTools();

/** A workspace whose every operation fails the test unless a test gives it a result. */
function fakeWorkspace(overrides: Partial<Workspace> = {}): Workspace {
  const unexpected = () => {
    throw new Error("unexpected workspace call");
  };

  return {
    readFile: unexpected,
    writeFile: unexpected,
    editFile: unexpected,
    viewImage: unexpected,
    searchFiles: unexpected,
    findFiles: unexpected,
    runCommand: unexpected,
    ...overrides,
  };
}

function fakeContext(
  options: { kind?: SessionKind; workspace?: Workspace; mode?: Mode; answer?: UserAnswer } = {},
): ToolContext {
  return {
    kind: options.kind ?? "interactive",
    workspace: options.workspace ?? fakeWorkspace(),
    mode: options.mode ?? "auto",
    signal: new AbortController().signal,
    ask: vi.fn(async () => {
      if (!options.answer) throw new Error("unexpected question");
      return options.answer;
    }),
    setMode: vi.fn(),
    readArtifact: vi.fn(),
    runSubagent: vi.fn(),
    searchTools: vi.fn(),
    logError: vi.fn(),
  };
}

function call(name: string, args: unknown): ToolCall {
  return { name, arguments: JSON.stringify(args) };
}

const edit = call("edit_file", { path: "README.md", oldText: "teh", newText: "the" });

test("every definition takes exactly its listed fields, all required", () => {
  for (const { name, parameters } of listBuiltInTools("interactive")) {
    const { properties, required, additionalProperties } = parameters as {
      properties: Record<string, unknown>;
      required: string[];
      additionalProperties: boolean;
    };

    expect(required, name).toEqual(Object.keys(properties));
    expect(additionalProperties, name).toBe(false);
  }
});

test("a call that can't run goes back to the model as invalid_call", async () => {
  const context = fakeContext();

  expect(await runTool({ name: "delete_everything", arguments: "{}" }, context)).toMatchObject({
    output: "There is no tool named delete_everything in this session. If the task needs it, say so.",
    error: "invalid_call",
  });
  expect(await runTool({ name: "read_file", arguments: "{path" }, context)).toMatchObject({
    output: "The arguments aren't valid JSON.",
    error: "invalid_call",
  });

  // Zod's message names the field, so the model can fix the call.
  const missing = await runTool(call("read_file", { path: "a.md" }), context);
  expect(missing.error).toBe("invalid_call");
  expect(missing.output).toContain("offset");
});

test("read_file passes the lines through, and says when there are none", async () => {
  const readFile = vi.fn<Workspace["readFile"]>(async () => ({ ok: true, value: "one\ntwo\n" }));
  const context = fakeContext({ workspace: fakeWorkspace({ readFile }) });

  const result = await runTool(call("read_file", { path: "a.md", offset: null, limit: 2 }), context);

  expect(result).toEqual({ output: "one\ntwo\n", error: null, image: null });
  expect(readFile).toHaveBeenCalledWith({ path: "a.md", offset: 1, limit: 2, signal: context.signal });

  readFile.mockResolvedValueOnce({ ok: true, value: "" });
  expect(await runTool(call("read_file", { path: "a.md", offset: 40, limit: null }), context)).toMatchObject({
    output: "No lines at or after line 40.",
  });
});

test("a workspace failure becomes the helper's message and an error code", async () => {
  const editFile = vi.fn<Workspace["editFile"]>(async () => ({
    ok: false,
    error: { code: "no_match", message: "The text to replace was not found" },
  }));
  const context = fakeContext({ workspace: fakeWorkspace({ editFile }) });

  expect(await runTool(edit, context)).toEqual({
    output: "The text to replace was not found",
    error: "failed",
    image: null,
  });

  editFile.mockResolvedValueOnce({ ok: false, error: { code: "timeout", message: "Took too long" } });
  expect(await runTool(edit, context)).toMatchObject({ error: "timeout" });
});

test("Plan mode blocks a write without touching the workspace", async () => {
  const result = await runTool(edit, fakeContext({ mode: "plan" }));

  expect(result).toMatchObject({ error: "declined", output: "Not run: Plan mode doesn't allow changes." });
});

test("Ask mode asks before a write, and runs it once approved", async () => {
  const editFile = vi.fn<Workspace["editFile"]>(async () => ({ ok: true, value: null }));
  const context = fakeContext({
    mode: "ask",
    workspace: fakeWorkspace({ editFile }),
    answer: { kind: "approval", approved: true },
  });

  expect(await runTool(edit, context)).toMatchObject({ output: "Edited README.md", error: null });
  expect(context.ask).toHaveBeenCalledWith({ kind: "approval", title: "Edit README.md", detail: "- teh\n+ the" });
});

test("a declined write doesn't run, and the model hears why", async () => {
  const context = fakeContext({
    mode: "ask",
    answer: { kind: "approval", approved: false, feedback: "fix the other file" },
  });

  expect(await runTool(edit, context)).toEqual({
    output: "The user declined this call: fix the other file",
    error: "declined",
    image: null,
  });
});

test("reads never ask, even in Ask mode", async () => {
  const findFiles = vi.fn<Workspace["findFiles"]>(async () => ({
    ok: true,
    value: { paths: ["a.md", "docs/b.md"], truncated: false, warning: null },
  }));
  const context = fakeContext({ mode: "ask", workspace: fakeWorkspace({ findFiles }) });

  expect(await runTool(call("glob", { pattern: "*.md", path: null }), context)).toMatchObject({
    output: "a.md\ndocs/b.md",
  });
  expect(context.ask).not.toHaveBeenCalled();
});

test("view_image gives the image back inline", async () => {
  const viewImage = vi.fn<Workspace["viewImage"]>(async () => ({
    ok: true,
    value: { mediaType: "image/png", data: "iVBORw0KGgo=", width: 10, height: 5 },
  }));
  const context = fakeContext({ workspace: fakeWorkspace({ viewImage }) });

  expect(await runTool(call("view_image", { path: "logo.png" }), context)).toEqual({
    output: "logo.png (10×5)",
    error: null,
    image: { mediaType: "image/png", data: "iVBORw0KGgo=" },
  });
});

test("grep lists matches as path:line and notes a cut-off list and warnings", async () => {
  const searchFiles = vi.fn<Workspace["searchFiles"]>(async () => ({
    ok: true,
    value: { matches: [{ path: "a.md", line: 3, text: "TODO: ship" }], truncated: true, warning: "rg: b.md: denied" },
  }));
  const context = fakeContext({ workspace: fakeWorkspace({ searchFiles }) });

  const result = await runTool(call("grep", { pattern: "TODO", path: null, glob: null, ignoreCase: false }), context);

  expect(result.output).toBe(
    "a.md:3: TODO: ship\n(Showing the first 1 matches; narrow the search for more.)\nWarning: rg: b.md: denied",
  );
});

test("a tool that throws is an internal error, or cancelled if the run was", async () => {
  const readFile = vi.fn<Workspace["readFile"]>(async () => {
    throw new Error("helper crashed");
  });
  const context = fakeContext({ workspace: fakeWorkspace({ readFile }) });
  const read = call("read_file", { path: "a.md", offset: null, limit: null });

  expect(await runTool(read, context)).toMatchObject({ error: "internal_error" });
  expect(context.logError).toHaveBeenCalledWith(new Error("helper crashed"), "tool read_file");

  const controller = new AbortController();
  controller.abort();
  vi.mocked(context.logError).mockClear();
  expect(await runTool(read, { ...context, signal: controller.signal })).toMatchObject({ error: "cancelled" });
  expect(context.logError).not.toHaveBeenCalled();
});

test("titles come from the arguments, or the name if they don't fit", () => {
  expect(buildToolTitle(edit)).toBe("Edit README.md");
  expect(buildToolTitle(call("grep", { pattern: "TODO", path: "src", glob: null, ignoreCase: true }))).toBe(
    'Search for "TODO" in src',
  );
  expect(buildToolTitle({ name: "edit_file", arguments: "{}" })).toBe("edit_file");
});

test("run_command reports how the command ended, and a non-zero exit isn't an error", async () => {
  const runCommand = vi.fn<Workspace["runCommand"]>(async () => ({
    output: "1 test failed\n",
    truncated: false,
    exitCode: 1,
    ended: "exited",
  }));
  const context = fakeContext({ workspace: fakeWorkspace({ runCommand }) });

  expect(await runTool(call("run_command", { command: "npm test", timeoutSeconds: null }), context)).toEqual({
    output: "1 test failed\nExit code 1",
    error: null,
    image: null,
  });
  expect(runCommand).toHaveBeenCalledWith({ command: "npm test", timeoutMs: 120_000, signal: context.signal });

  runCommand.mockResolvedValueOnce({ output: "", truncated: false, exitCode: null, ended: "timeout" });
  expect(await runTool(call("run_command", { command: "sleep 9", timeoutSeconds: 5 }), context)).toMatchObject({
    output: "(no output)\nStopped: it ran past its 5-second timeout.",
    error: "timeout",
  });

  // The model is told the limit the workspace actually keeps.
  runCommand.mockResolvedValueOnce({ output: "start\nend\n", truncated: true, exitCode: 0, ended: "exited" });
  expect((await runTool(call("run_command", { command: "cat big.log", timeoutSeconds: null }), context)).output).toBe(
    `start\nend\n(The middle of the output was dropped: a command keeps at most ${MAX_OUTPUT_BYTES / 1024 / 1024} MiB.)\nExit code 0`,
  );
});

test("run_command's timeout can't go over the maximum", async () => {
  const result = await runTool(call("run_command", { command: "make", timeoutSeconds: 601 }), fakeContext());

  expect(result.error).toBe("invalid_call");
  expect(result.output).toContain("600");
});

test("run_command asks in Ask mode, showing the whole command", async () => {
  const context = fakeContext({ mode: "ask", answer: { kind: "approval", approved: false } });

  await runTool(call("run_command", { command: "rm -rf build\nnpm run build", timeoutSeconds: null }), context);

  expect(context.ask).toHaveBeenCalledWith({
    kind: "approval",
    title: "Run rm -rf build",
    detail: "rm -rf build\nnpm run build",
  });
});

test("read_artifact reads lines of a saved artifact, or says there's none", async () => {
  const context = fakeContext();
  context.readArtifact = vi.fn(async (name: string) =>
    name === "57.txt" ? new TextEncoder().encode("one\ntwo\nthree\n") : null,
  );

  expect(await runTool(call("read_artifact", { name: "57.txt", offset: 2, limit: 1 }), context)).toMatchObject({
    output: "two\n",
    error: null,
  });
  expect(await runTool(call("read_artifact", { name: "58.txt", offset: null, limit: null }), context)).toMatchObject({
    output: "There is no artifact named 58.txt.",
    error: "failed",
  });
});

test("only interactive sessions ask the user, and sub-agents can't start sub-agents", () => {
  const names = (kind: SessionKind) => listBuiltInTools(kind).map((tool) => tool.name);
  const userAndAgents = ["ask_user", "submit_plan", "call_agent"];

  expect(names("interactive")).toEqual(expect.arrayContaining(userAndAgents));
  expect(names("worker")).toContain("call_agent");
  expect(names("worker")).not.toContain("ask_user");
  expect(names("worker")).not.toContain("submit_plan");
  expect(names("subagent").filter((name) => userAndAgents.includes(name))).toEqual([]);
  expect(names("subagent")).toContain("read_artifact");
});

test("a tool the session doesn't offer is refused like an unknown one, before it can ask", async () => {
  const context = fakeContext({ kind: "worker", answer: { kind: "questions", answers: ["Q4"] } });
  const questions = [{ question: "Which quarter?", options: ["Q3", "Q4"] }];

  expect(await runTool(call("ask_user", { questions }), context)).toEqual({
    output: "There is no tool named ask_user in this session. If the task needs it, say so.",
    error: "invalid_call",
    image: null,
  });
  expect(context.ask).not.toHaveBeenCalled();
});

test("call_agent hands the task to a sub-agent and returns its result, without asking first", async () => {
  const context = fakeContext({ mode: "ask" });
  const result = { output: "It's in src/config.", error: null, image: null };
  vi.mocked(context.runSubagent).mockResolvedValue(result);
  const agent = call("call_agent", { description: "Find the config loader", task: "Find where config loads." });

  expect(await runTool(agent, context)).toEqual(result);
  expect(context.runSubagent).toHaveBeenCalledWith("Find where config loads.");
  expect(context.ask).not.toHaveBeenCalled();
  expect(buildToolTitle(agent)).toBe("Find the config loader");

  const blank = call("call_agent", { description: "Nothing", task: "  " });
  expect((await runTool(blank, context)).error).toBe("invalid_call");
});

test("a call_agent task longer than a message may be goes back to the model with why, and no sub-agent starts", async () => {
  const context = fakeContext({ mode: "auto" });
  const long = call("call_agent", { description: "Too long", task: "x".repeat(100_001) });

  const result = await runTool(long, context);

  expect(result.error).toBe("invalid_call");
  expect(result.output).toMatch(/task/);
  expect(result.output).toMatch(/100000/);
  expect(context.runSubagent).not.toHaveBeenCalled();
});

test("search_tools hands the query to the session, in any mode and session kind, without asking first", async () => {
  const result = { output: "Found 1 tool. It's available now.", error: null, image: null };

  for (const kind of ["interactive", "worker", "subagent"] as const) {
    const context = fakeContext({ kind, mode: "ask" });
    vi.mocked(context.searchTools).mockResolvedValue(result);

    expect(await runTool(call("search_tools", { query: "unpaid invoices" }), context)).toEqual(result);
    expect(context.searchTools).toHaveBeenCalledWith("unpaid invoices");
    expect(context.ask).not.toHaveBeenCalled();
  }

  expect((await runTool(call("search_tools", { query: " " }), fakeContext())).error).toBe("invalid_call");
});

const tool = (name: string, description = `${name} things`) => ({ name, description, parameters: {} });

test("tool search asks about every tool and keeps the new ones at or above the cutoff, best first", async () => {
  const tools = ["crm_find", "crm_add", "notes_search", "mail_send"].map((name) => tool(name));
  const classify = vi.fn(async () => [0.6, 0.9, 0.49, 0.95]);

  const found = await searchTools({ query: "find a customer", tools, toolsInView: ["mail_send"], classify });

  // Asked about mail_send too, though it's in view: judged next to the rest, then dropped.
  expect(classify).toHaveBeenCalledWith({
    context: "find a customer",
    questions: tools.map((one) => `Does the task need this tool? ${one.name}: ${one.description}`),
  });
  expect(found.map((one) => one.name)).toEqual(["crm_add", "crm_find"]);
});

test("tool search finds at most 5 tools, the most likely", async () => {
  const tools = ["a", "b", "c", "d", "e", "f", "g"].map((name) => tool(name));
  const classify = vi.fn(async () => [0.6, 0.7, 0.8, 0.9, 0.95, 0.5, 0.99]);

  const found = await searchTools({ query: "q", tools, toolsInView: [], classify });

  expect(found.map((one) => one.name)).toEqual(["g", "e", "d", "c", "b"]);
});

test("tool search asks with at most 1,024 characters of a description, and ties keep the engine's order", async () => {
  const tools = [tool("long", "d".repeat(2_000)), tool("short")];
  const classify = vi.fn(async (_request: { context: string; questions: string[] }) => [0.7, 0.7]);

  const found = await searchTools({ query: "q", tools, toolsInView: [], classify });

  expect(classify.mock.calls[0]?.[0].questions[0]).toBe(`Does the task need this tool? long: ${"d".repeat(1_024)}`);
  expect(found.map((one) => one.name)).toEqual(["long", "short"]);
});

test("tool search asks about at most the first 400 tools, which is all classify takes", async () => {
  const tools = Array.from({ length: 401 }, (_, n) => tool(`t${n}`));
  const classify = vi.fn(async ({ questions }: { context: string; questions: string[] }) => questions.map(() => 0));

  await searchTools({ query: "q", tools, toolsInView: [], classify });

  expect(classify.mock.calls[0]?.[0].questions).toHaveLength(400);
});

test("ask_user asks, and gives the model each question with its answer", async () => {
  const context = fakeContext({ mode: "ask", answer: { kind: "questions", answers: ["Q4", "A table"] } });
  const questions = [
    { question: "Which quarter?", options: ["Q3", "Q4"] },
    { question: "What format?", options: ["A table", "A chart"] },
  ];

  expect(await runTool(call("ask_user", { questions }), context)).toEqual({
    output: "Which quarter?\nAnswer: Q4\n\nWhat format?\nAnswer: A table",
    error: null,
    image: null,
  });
  // Asking is the tool's whole job, so it never asks for approval first.
  expect(context.ask).toHaveBeenCalledTimes(1);
  expect(context.ask).toHaveBeenCalledWith({ kind: "questions", questions });
});

test("ask_user tells the model which questions the user skipped", async () => {
  const context = fakeContext({ mode: "ask", answer: { kind: "questions", answers: [null, "A table"] } });
  const questions = [
    { question: "Which quarter?", options: ["Q3", "Q4"] },
    { question: "What format?", options: ["A table", "A chart"] },
  ];

  expect((await runTool(call("ask_user", { questions }), context)).output).toBe(
    "Which quarter?\nAnswer: (skipped by the user)\n\nWhat format?\nAnswer: A table",
  );
});

test("ask_user takes one to four questions, each with two to four options", async () => {
  const question = { question: "Which?", options: ["a", "b"] };
  const context = fakeContext();

  for (const questions of [[], Array(5).fill(question), [{ question: "Which?", options: ["only"] }]]) {
    expect((await runTool(call("ask_user", { questions }), context)).error).toBe("invalid_call");
  }
});

test("an approved plan switches to the mode the user chose", async () => {
  const context = fakeContext({ mode: "plan", answer: { kind: "plan", approved: true, mode: "auto" } });

  expect(await runTool(call("submit_plan", {}), context)).toEqual({
    output: "The user approved your plan. You're in Auto mode now: carry it out.",
    error: null,
    image: null,
  });
  expect(context.ask).toHaveBeenCalledWith({ kind: "plan" });
  expect(context.setMode).toHaveBeenCalledWith("auto");
});

test("a declined plan keeps the mode and returns the feedback, in any mode", async () => {
  const context = fakeContext({
    mode: "auto",
    answer: { kind: "plan", approved: false, feedback: "start with the tests" },
  });

  expect(await runTool(call("submit_plan", {}), context)).toEqual({
    output: "The user declined this call: start with the tests",
    error: "declined",
    image: null,
  });
  expect(context.setMode).not.toHaveBeenCalled();
});
