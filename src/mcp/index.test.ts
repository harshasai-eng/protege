import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { startServers, type McpServers, type McpServerStart } from "./index.ts";

const fixture = join(import.meta.dirname, "test-server.ts");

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

/** The test server, behaving as named, run by Node directly. */
function testServer(name: string, behavior: string, env: Record<string, string> = {}): McpServerStart {
  return { name, command: process.execPath, args: [fixture, behavior], env };
}

function start(servers: McpServerStart[], startMs = 15_000): McpServers {
  const started = startServers(servers, { version: "0.0.0-test", startMs });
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
    description: "Search the notes",
    parameters: { type: "object", properties: { query: { type: "string" } } },
    readOnly: true,
  },
  { name: "mcp__notes__create_note", description: "", parameters: { type: "object" }, readOnly: false },
  { name: "mcp__notes__wipe", description: "Delete every note", parameters: { type: "object" }, readOnly: false },
];

test("a server's tools, across its pages, become the catalog", async () => {
  const servers = start([testServer("notes", "tools")]);

  expect(await servers.ready()).toEqual({ catalog: notesTools, problems: [] });
});

test("a server that fails is left out with why and its last stderr, in config order, and the others start", async () => {
  const servers = start([
    testServer("broken", "fail"),
    testServer("notes", "tools"),
    { name: "missing", command: "protege-no-such-command", args: [], env: {} },
  ]);

  const { catalog, problems } = await servers.ready();

  expect(catalog).toEqual(notesTools);
  expect(problems).toEqual([
    expect.stringMatching(/^MCP server broken didn't start: .+\nStarting test-server\nMissing TEST_TOKEN$/),
    expect.stringMatching(/^MCP server missing didn't start: .*ENOENT/),
  ]);
});

test("a server that never answers is stopped at the deadline", async () => {
  const { env, pid } = pidFile("silent");
  const servers = start([testServer("silent", "silent", env)], 1_000);

  expect(await servers.ready()).toEqual({ catalog: [], problems: ["MCP server silent didn't start: no answer within 1 s"] });
  await expectGone(await pid());
});

test("a server that sends a message too big to hold is stopped and reported, and Protege carries on", async () => {
  const { env, pid } = pidFile("flood");
  const servers = start([testServer("flood", "flood", env), testServer("notes", "tools")]);

  expect(await servers.ready()).toEqual({
    catalog: notesTools,
    problems: ["MCP server flood didn't start: it sent a message over 10 MB"],
  });
  await expectGone(await pid());
});

test("a server that writes far more to stderr than a pipe holds still starts, since stderr is read as it comes", async () => {
  const servers = start([testServer("notes", "chatty")], 5_000);

  expect((await servers.ready()).catalog).toEqual(notesTools);
});

test("close stops a server and whatever it started, even one that ignores SIGTERM", async () => {
  const { env, pid } = pidFile("stubborn");
  // The shell stays as the parent, as npx does, so the real server is its child.
  const wrapper = { name: "notes", command: "sh", args: ["-c", `'${process.execPath}' '${fixture}' stubborn; true`], env };
  const servers = start([wrapper]);

  expect((await servers.ready()).problems).toEqual([]);
  const server = await pid();

  await servers.close();

  await expectGone(server);
});

test("close while a server is still starting stops it, and ready still settles", async () => {
  const { env, pid } = pidFile("silent");
  const servers = start([testServer("silent", "silent", env)]);
  const server = await pid();

  await servers.close();

  await expectGone(server);
  expect((await servers.ready()).problems).toEqual([expect.stringMatching(/^MCP server silent didn't start: /)]);
});

test("closing twice is safe and gives the same promise", async () => {
  const servers = start([testServer("notes", "tools")]);
  await servers.ready();

  const first = servers.close();

  expect(servers.close()).toBe(first);
  await first;
});
