import { expect, test, vi } from "vitest";
import type { McpServers, McpTool } from "../mcp/index.ts";
import type { Mode, UserAnswer } from "../protocol/index.ts";
import type { Workspace } from "../workspace/index.ts";
import { createTools, mcpTools, type ToolCall, type ToolContext } from "./index.ts";

const search: McpTool = {
  name: "mcp__notes__search",
  server: "notes",
  tool: "search",
  description: "Search the notes",
  parameters: { $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", properties: { query: { type: "string" } } },
  readOnly: true,
};

const createIssue: McpTool = {
  name: "mcp__github__create_issue",
  server: "github",
  tool: "create-issue",
  description: "Open an issue",
  parameters: { type: "object" },
  readOnly: false,
};

/** The servers' call, answering every call with the same result. */
function fakeCall() {
  return vi.fn<McpServers["call"]>(async () => ({ output: "3 notes", image: null, error: null }));
}

function context(options: { mode?: Mode; answer?: UserAnswer; signal?: AbortSignal } = {}): ToolContext {
  return {
    kind: "interactive",
    workspace: {} as Workspace,
    mode: options.mode ?? "auto",
    signal: options.signal ?? new AbortController().signal,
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

test("an MCP tool is offered as its server sent it, without the $schema marker and not strict", () => {
  const [tool] = mcpTools([search], fakeCall());

  expect(tool?.definition).toEqual({
    name: "mcp__notes__search",
    description: "Search the notes",
    parameters: { type: "object", properties: { query: { type: "string" } } },
    strict: false,
  });
});

test("a schema gets type object and loses anyOf, oneOf and allOf at its top, as Anthropic requires; nested ones stay", () => {
  const properties = { name: { type: "string" }, id: { anyOf: [{ type: "number" }, { type: "string" }] } };
  const either = { ...createIssue, parameters: { properties, anyOf: [{ required: ["name"] }, { required: ["id"] }] } };
  const others = { ...createIssue, parameters: { type: "object", properties, oneOf: [{ required: ["name"] }], allOf: [{ required: ["id"] }] } };

  expect(mcpTools([either, others], fakeCall()).map((tool) => tool.definition.parameters)).toEqual([
    { type: "object", properties },
    { type: "object", properties },
  ]);
});

test("a schema without properties gets empty ones, as OpenAI requires", () => {
  const bare = { ...createIssue, parameters: { type: "object" } };
  const nulled = { ...createIssue, parameters: { type: "object", properties: null } };

  expect(mcpTools([bare, nulled], fakeCall()).map((tool) => tool.definition.parameters)).toEqual([
    { type: "object", properties: {} },
    { type: "object", properties: {} },
  ]);
});

test.each(["plan", "ask", "auto"] as const)("a read-only MCP tool runs without asking in %s mode, its result as the server gave it", async (mode) => {
  const servers = fakeCall();
  const tools = createTools(mcpTools([search], servers));
  const ctx = context({ mode });

  expect(await tools.run(call("mcp__notes__search", { query: "march" }), ctx)).toEqual({ output: "3 notes", image: null, error: null });
  expect(servers).toHaveBeenCalledWith("mcp__notes__search", { query: "march" }, ctx.signal);
  expect(ctx.ask).not.toHaveBeenCalled();
});

test("any other MCP tool asks in Ask mode, titled with the original names and showing the arguments", async () => {
  const servers = fakeCall();
  const tools = createTools(mcpTools([createIssue], servers));
  const ctx = context({ mode: "ask", answer: { kind: "approval", approved: false } });

  const result = await tools.run(call("mcp__github__create_issue", { repo: "acme/app", title: "Login fails", labels: ["bug"] }), ctx);

  expect(ctx.ask).toHaveBeenCalledWith({
    kind: "approval",
    title: "Use github: create-issue",
    detail: 'repo: acme/app\ntitle: Login fails\nlabels: ["bug"]',
  });
  expect(result.error).toBe("declined");
  expect(servers).not.toHaveBeenCalled();
});

test("a call without arguments asks with no detail", async () => {
  const tools = createTools(mcpTools([createIssue], fakeCall()));
  const ctx = context({ mode: "ask", answer: { kind: "approval", approved: true } });

  expect(await tools.run(call("mcp__github__create_issue", {}), ctx)).toMatchObject({ error: null });
  expect(ctx.ask).toHaveBeenCalledWith({ kind: "approval", title: "Use github: create-issue" });
});

test("Plan mode refuses any other MCP tool without reaching the server", async () => {
  const servers = fakeCall();
  const tools = createTools(mcpTools([createIssue], servers));

  expect(await tools.run(call("mcp__github__create_issue", {}), context({ mode: "plan" }))).toEqual({
    output: "Not run: Plan mode doesn't allow changes.",
    error: "declined",
    image: null,
  });
  expect(servers).not.toHaveBeenCalled();
});

test("arguments that aren't an object go back to the model without reaching the server", async () => {
  const servers = fakeCall();
  const tools = createTools(mcpTools([search], servers));

  expect(await tools.run(call("mcp__notes__search", ["march"]), context())).toEqual({
    output: "The arguments must be a JSON object.",
    error: "invalid_call",
    image: null,
  });
  expect(servers).not.toHaveBeenCalled();
});

test("a call cancelled while the server works is cancelled", async () => {
  const run = new AbortController();
  const servers = vi.fn<McpServers["call"]>(async () => {
    run.abort();
    throw new Error("AbortError");
  });
  const tools = createTools(mcpTools([search], servers));

  expect(await tools.run(call("mcp__notes__search", {}), context({ signal: run.signal }))).toMatchObject({ error: "cancelled" });
});

test("an MCP call is titled for the client, and its long output is saved as an artifact", () => {
  const tools = createTools(mcpTools([createIssue], fakeCall()));

  expect(tools.title(call("mcp__github__create_issue", { repo: "acme/app" }))).toBe("Use github: create-issue");
  expect(tools.overflow("mcp__github__create_issue")).toBe("artifact");
});

test("the tools available beyond the built-ins are exactly the ones the runner was given", () => {
  const extra = mcpTools([search, createIssue], fakeCall());

  expect(createTools(extra).available).toEqual(extra.map((tool) => tool.definition));
  expect(createTools().available).toEqual([]);
});

test("a tool whose server isn't running now is unknown, like any other", async () => {
  const tools = createTools();

  expect(await tools.run(call("mcp__github__create_issue", {}), context())).toEqual({
    output: "There is no tool named mcp__github__create_issue in this session. If the task needs it, say so.",
    error: "invalid_call",
    image: null,
  });
  expect(tools.overflow("mcp__github__create_issue")).toBe("error");
});
