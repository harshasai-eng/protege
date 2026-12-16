import { expect, test, vi } from "vitest";
import type { Mode, UserAnswer } from "../protocol/index.ts";
import type { Workspace } from "../workspace/index.ts";
import { buildToolTitle, listBuiltInTools, runTool, type ToolCall, type ToolContext } from "./index.ts";

/** A workspace whose every operation fails the test unless a test gives it a result. */
function fakeWorkspace(overrides: Partial<Workspace> = {}): Workspace {
  const unexpected = () => {
    throw new Error("unexpected workspace call");
  };

  return {
    id: "/workspace",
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

function fakeContext(options: { workspace?: Workspace; mode?: Mode; answer?: UserAnswer } = {}): ToolContext {
  return {
    workspace: options.workspace ?? fakeWorkspace(),
    mode: options.mode ?? "auto",
    signal: new AbortController().signal,
    ask: vi.fn(async () => {
      if (!options.answer) throw new Error("unexpected question");
      return options.answer;
    }),
    setTasks: vi.fn(),
    setMode: vi.fn(),
    readArtifact: vi.fn(),
    runSubagent: vi.fn(),
  };
}

function call(name: string, args: unknown): ToolCall {
  return { name, arguments: JSON.stringify(args) };
}

const edit = call("edit_file", { path: "README.md", oldText: "teh", newText: "the" });

test("every definition takes exactly its listed fields, all required", () => {
  for (const { name, parameters } of listBuiltInTools()) {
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
    output: "There is no tool named delete_everything.",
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

  expect(result).toMatchObject({ error: "declined", output: "Not run: Plan mode doesn't allow changing files." });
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

  const controller = new AbortController();
  controller.abort();
  expect(await runTool(read, { ...context, signal: controller.signal })).toMatchObject({ error: "cancelled" });
});

test("titles come from the arguments, or the name if they don't fit", () => {
  expect(buildToolTitle(edit)).toBe("Edit README.md");
  expect(buildToolTitle(call("grep", { pattern: "TODO", path: "src", glob: null, ignoreCase: true }))).toBe(
    'Search for "TODO" in src',
  );
  expect(buildToolTitle({ name: "edit_file", arguments: "{}" })).toBe("edit_file");
});
