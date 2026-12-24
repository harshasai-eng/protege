import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { startServers, type McpServers, type McpServerStart, type Timing } from "./index.ts";

const fixture = join(import.meta.dirname, "local-test-server.ts");

let directory: string;
let opened: McpServers[];

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "protege-mcp-"));
  opened = [];
});

afterEach(async () => {
  await Promise.all(opened.map((servers) => servers.close()));
  await rm(directory, { recursive: true, force: true });
});

/** The local test server, behaving as named, run by Node directly. */
function local(name: string, behavior: string, env: Record<string, string> = {}): McpServerStart {
  return { kind: "local", name, command: process.execPath, args: [fixture, behavior], env };
}

function start(servers: McpServerStart[], timing: Timing = {}): McpServers {
  const started = startServers(servers, { version: "0.0.0-test", startMs: 15_000, ...timing });
  opened.push(started);
  return started;
}

/** Where a server will write its process ID, and a way to read it once it has. */
function pidFile(name: string): { env: Record<string, string>; pid: () => Promise<number> } {
  const path = join(directory, `${name}.pid`);
  const read = () => readFile(path, "utf8").catch(() => "");

  return {
    env: { PID_FILE: path },
    async pid() {
      await expect.poll(read, { timeout: 5_000 }).toMatch(/^\d+$/);
      return Number(await read());
    },
  };
}

/** Where a slow call writes once the server is told to stop it, and a way to wait for that. */
function cancelFile(): { env: Record<string, string>; told: () => Promise<void> } {
  const path = join(directory, "cancelled");

  return {
    env: { CANCEL_FILE: path },
    told: () => expect.poll(() => readFile(path, "utf8").catch(() => ""), { timeout: 5_000 }).toBe("cancelled"),
  };
}

/** The signal of a run that isn't cancelled. */
const running = new AbortController().signal;

/** Passes once the process is gone. A killed process can take a moment for the OS to clear away. */
async function expectGone(pid: number): Promise<void> {
  await expect.poll(() => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }).toBe(false);
}

const notesTools = [
  {
    name: "mcp__notes__search",
    server: "notes",
    tool: "search",
    description: "Search the notes",
    parameters: { type: "object", properties: { query: { type: "string" } } },
    readOnly: true,
  },
  { name: "mcp__notes__create_note", server: "notes", tool: "create-note", description: "", parameters: { type: "object" }, readOnly: false },
  {
    name: "mcp__notes__wipe",
    server: "notes",
    tool: "wipe",
    description: "Delete every note",
    parameters: { type: "object" },
    readOnly: false,
  },
];

test("a server's tools, across its pages, become the catalog", async () => {
  const servers = start([local("notes", "tools")]);

  expect(await servers.ready()).toEqual({ catalog: notesTools, problems: [] });
});

test("a server that fails is left out with why and its last 3 lines of stderr, in config order, and the others start", async () => {
  const servers = start([
    local("broken", "fail"),
    local("notes", "tools"),
    { kind: "local", name: "missing", command: "protege-no-such-command", args: [], env: {} },
  ]);

  const { catalog, problems } = await servers.ready();

  expect(catalog).toEqual(notesTools);
  expect(problems).toEqual([
    "MCP server broken didn't start: it exited before answering\nReading settings\nMissing TEST_TOKEN\nExiting",
    "MCP server missing didn't start: protege-no-such-command wasn't found. Check that it's installed and on your PATH.",
  ]);
});

test("a server that has exited is sent no signal when it's closed, since its group id may now be another's", async () => {
  const kill = vi.spyOn(process, "kill");

  try {
    const servers = start([local("broken", "fail")]);
    await servers.ready();
    await servers.close();

    expect(kill.mock.calls.filter(([pid]) => pid < 0)).toEqual([]);
  } finally {
    kill.mockRestore();
  }
});

test("a server that's still running when it fails is reported with its error, not as having exited", async () => {
  const { env, pid } = pidFile("locked");
  const servers = start([local("locked", "list-fails", env)]);

  expect((await servers.ready()).problems).toEqual(["MCP server locked didn't start: Tools are locked"]);
  await expectGone(await pid());
});

test("a server that never answers is stopped at the deadline", async () => {
  const { env, pid } = pidFile("silent");
  const servers = start([local("silent", "silent", env)], { startMs: 1_000 });

  expect(await servers.ready()).toEqual({ catalog: [], problems: ["MCP server silent didn't start: no answer within 1 s"] });
  await expectGone(await pid());
});

test("a server that sends a message too big to hold is stopped and reported, and Protege carries on", async () => {
  const { env, pid } = pidFile("flood");
  const servers = start([local("flood", "flood", env), local("notes", "tools")]);

  expect(await servers.ready()).toEqual({
    catalog: notesTools,
    problems: ["MCP server flood didn't start: it sent a message over 10 MB"],
  });
  await expectGone(await pid());
});

test("a server that writes far more to stderr than a pipe holds still starts, since stderr is read as it comes", async () => {
  const servers = start([local("notes", "chatty")], { startMs: 5_000 });

  expect((await servers.ready()).catalog).toEqual(notesTools);
});

test("close stops a server and whatever it started, even one that ignores SIGTERM", async () => {
  const { env, pid } = pidFile("stubborn");
  // The shell stays as the parent, as npx does, so the real server is its child.
  const wrapper: McpServerStart = { kind: "local", name: "notes", command: "sh", args: ["-c", `'${process.execPath}' '${fixture}' stubborn; true`], env };
  const servers = start([wrapper]);

  expect((await servers.ready()).problems).toEqual([]);
  const server = await pid();

  await servers.close();

  await expectGone(server);
});

test("close while a server is still starting stops it, and ready still settles", async () => {
  const { env, pid } = pidFile("silent");
  const servers = start([local("silent", "silent", env)]);
  const server = await pid();

  await servers.close();

  await expectGone(server);
  expect((await servers.ready()).problems).toEqual([expect.stringMatching(/^MCP server silent didn't start: /)]);
});

test("closing twice is safe and gives the same promise", async () => {
  const servers = start([local("notes", "tools")]);
  await servers.ready();

  const first = servers.close();

  expect(servers.close()).toBe(first);
  await first;
});

test("a call goes to its server under the tool's own name, before ready is awaited, and its text comes back", async () => {
  const servers = start([local("notes", "calls", { LABEL: "notes " }), local("my-docs", "calls", { LABEL: "docs " })]);

  expect(await servers.call("mcp__my_docs__echo_args", { query: "todo" }, running)).toEqual({
    output: 'docs {"query":"todo"}',
    image: null,
    error: null,
  });
  expect((await servers.call("mcp__notes__echo_args", {}, running)).output).toBe("notes {}");
});

test("an image comes back as the result's image", async () => {
  const servers = start([local("notes", "calls")]);

  expect(await servers.call("mcp__notes__image", {}, running)).toEqual({
    output: "[image: image/png]",
    image: { mediaType: "image/png", data: expect.stringMatching(/^iVBORw0KGgo/) },
    error: null,
  });
});

test("the tool's own error and the server's error are failed with their text, and an unknown name is failed, not thrown", async () => {
  const servers = start([local("notes", "calls")]);

  expect(await servers.call("mcp__notes__broken", {}, running)).toEqual({ output: "Note not found", image: null, error: "failed" });
  expect(await servers.call("mcp__notes__throws", {}, running)).toEqual({
    output: "MCP server notes: Notes are locked",
    image: null,
    error: "failed",
  });
  expect(await servers.call("mcp__notes__nothing", {}, running)).toEqual({
    output: "There is no tool named mcp__notes__nothing in this session. If the task needs it, say so.",
    image: null,
    error: "failed",
  });
});

test("output that breaks the tool's own schema still comes back, since the work was done", async () => {
  const servers = start([local("notes", "calls")]);

  expect(await servers.call("mcp__notes__mismatch", {}, running)).toEqual({ output: "Created note 7", image: null, error: null });
});

test("a call that runs past the limit times out, and the server is told to stop", async () => {
  const { env, told } = cancelFile();
  const servers = start([local("notes", "calls", env)], { callMs: 500 });

  expect(await servers.call("mcp__notes__slow", { ms: 10_000 }, running)).toEqual({
    output: "MCP server notes didn't answer within 0.5 s; the call may have partly run.",
    image: null,
    error: "timeout",
  });
  await told();
});

test("a call that finishes within the limit comes back", async () => {
  const servers = start([local("notes", "calls")], { callMs: 5_000 });

  expect((await servers.call("mcp__notes__slow", { ms: 200 }, running)).output).toBe("Done");
});

test("a cancel is passed on as a throw, not a timeout, and the server is told to stop", async () => {
  const { env, told } = cancelFile();
  const servers = start([local("notes", "calls", env)]);
  await servers.ready();
  const run = new AbortController();

  const call = servers.call("mcp__notes__slow", { ms: 10_000 }, run.signal);
  setTimeout(() => run.abort(), 200);

  await expect(call).rejects.toThrow();
  await told();
});

test("a server that crashes mid-call is stopped, without its stderr, and later calls say so at once", async () => {
  const servers = start([local("notes", "calls")]);
  const stopped = {
    output: "MCP server notes stopped, so its tools aren't available until Protege restarts.",
    image: null,
    error: "failed",
  };

  expect(await servers.call("mcp__notes__crash", {}, running)).toEqual(stopped);
  expect(await servers.call("mcp__notes__echo_args", {}, running)).toEqual(stopped);
});

test("a server that sends a message too big to hold mid-call is stopped, says why, and nothing it sends after counts", async () => {
  const servers = start([local("notes", "calls")]);

  expect((await servers.call("mcp__notes__flood", {}, running)).output).toBe(
    "MCP server notes stopped (it sent a message over 10 MB), so its tools aren't available until Protege restarts.",
  );
});

test("a call while a server is still being stopped says it stopped, without waiting for it to exit", async () => {
  const servers = start([local("notes", "stubborn")]);
  await servers.ready();
  // It ignores SIGTERM, so it's still running for the 2 s before SIGKILL.
  const closing = servers.close();

  expect(await servers.call("mcp__notes__search", {}, running)).toEqual({
    output: "MCP server notes stopped, so its tools aren't available until Protege restarts.",
    image: null,
    error: "failed",
  });
  await closing;
});

test("a call after close says the server stopped", async () => {
  const servers = start([local("notes", "calls")]);
  await servers.ready();
  await servers.close();

  expect(await servers.call("mcp__notes__echo_args", {}, running)).toEqual({
    output: "MCP server notes stopped, so its tools aren't available until Protege restarts.",
    image: null,
    error: "failed",
  });
});
