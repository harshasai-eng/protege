import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { startRemoteTestServer, type RemoteTestServer } from "./remote-test-server.ts";
import { startServers, type McpServers, type McpServerStart } from "./index.ts";

let opened: McpServers[];
let fixtures: RemoteTestServer[];

beforeEach(() => {
  opened = [];
  fixtures = [];
});

afterEach(async () => {
  await Promise.all(opened.map((servers) => servers.close()));
  await Promise.all(fixtures.map((fixture) => fixture.close()));
});

async function fixture(options: { token?: string; stream?: boolean } = {}): Promise<RemoteTestServer> {
  const started = await startRemoteTestServer(options);
  fixtures.push(started);
  return started;
}

function remote(name: string, url: string, token: string | null = null): McpServerStart {
  return { kind: "remote", name, url, token: token === null ? null : { env: "TEST_TOKEN", value: token } };
}

function start(servers: McpServerStart[]): McpServers {
  const started = startServers(servers, { version: "0.0.0-test", startMs: 15_000 });
  opened.push(started);
  return started;
}

const running = new AbortController().signal;

test("a remote server's tools join a local one's in the catalog, and its calls carry the token", async () => {
  const docs = await fixture({ token: "secret" });
  const local: McpServerStart = { kind: "local", name: "notes", command: process.execPath, args: [join(import.meta.dirname, "local-test-server.ts"), "tools"], env: {} };
  const servers = start([local, remote("docs", docs.url, "secret")]);

  const { catalog, problems } = await servers.ready();

  expect(problems).toEqual([]);
  expect(catalog.map((tool) => [tool.name, tool.readOnly])).toEqual([
    ["mcp__notes__search", true],
    ["mcp__notes__create_note", false],
    ["mcp__notes__wipe", false],
    ["mcp__docs__search", true],
    ["mcp__docs__wait", false],
    ["mcp__docs__huge", false],
    ["mcp__docs__chatty", false],
  ]);
  expect(await servers.call("mcp__docs__search", {}, running)).toEqual({ output: "found it", image: null, error: null });
  expect(new Set(docs.authorizations)).toEqual(new Set(["Bearer secret"]));
});

test("a remote server that doesn't start says why in plain words, never with its reply page", async () => {
  const guarded = await fixture({ token: "secret" });
  const gone = await fixture();
  const closedUrl = gone.url;
  await gone.close();

  const servers = start([
    remote("wrong_token", guarded.url, "guess"),
    remote("no_token", guarded.url),
    remote("wrong_path", guarded.url.replace("/mcp", "/nope")),
    remote("down", closedUrl),
  ]);

  const { problems } = await servers.ready();

  expect(problems).toEqual([
    "MCP server wrong_token didn't start: it refused the token in TEST_TOKEN",
    "MCP server no_token didn't start: it needs authorization, and Protege supports only a token in bearer_token_env",
    "MCP server wrong_path didn't start: it answered HTTP 404",
    `MCP server down didn't start: fetch failed (connect ECONNREFUSED ${new URL(closedUrl).host})`,
  ]);
});

test("a call the server fails gets its status, not its page, and the next call goes through", async () => {
  const docs = await fixture();
  const servers = start([remote("docs", docs.url)]);
  await servers.ready();

  docs.answerNext(502);

  expect(await servers.call("mcp__docs__search", {}, running)).toEqual({ output: "MCP server docs: it answered HTTP 502", image: null, error: "failed" });
  expect(await servers.call("mcp__docs__search", {}, running)).toEqual({ output: "found it", image: null, error: null });
});

test("a call refused for its token says so, and the server stays", async () => {
  const docs = await fixture({ token: "secret" });
  const servers = start([remote("docs", docs.url, "secret")]);
  await servers.ready();

  docs.answerNext(401);

  expect(await servers.call("mcp__docs__search", {}, running)).toEqual({
    output: "MCP server docs: it refused the token in TEST_TOKEN",
    image: null,
    error: "failed",
  });
  expect(await servers.call("mcp__docs__search", {}, running)).toEqual({ output: "found it", image: null, error: null });
});

test("a call to a server that has forgotten the session says to restart, every time", async () => {
  const docs = await fixture();
  const servers = start([remote("docs", docs.url)]);
  await servers.ready();

  await docs.endSession();
  const forgotten = { output: "MCP server docs: it no longer knows this session. Restart Protege to reconnect.", image: null, error: "failed" };

  expect(await servers.call("mcp__docs__search", {}, running)).toEqual(forgotten);
  expect(await servers.call("mcp__docs__search", {}, running)).toEqual(forgotten);
});

test("a message over 10 MB, whole or streamed, stops the server at once, and every later call says why", async () => {
  for (const stream of [false, true]) {
    const docs = await fixture({ stream });
    const servers = start([remote("docs", docs.url)]);
    await servers.ready();
    const stopped = {
      output: "MCP server docs stopped (it sent a message over 10 MB), so its tools aren't available until Protege restarts.",
      image: null,
      error: "failed",
    };

    expect(await servers.call("mcp__docs__huge", {}, running)).toEqual(stopped);
    expect(await servers.call("mcp__docs__search", {}, running)).toEqual(stopped);
  }
});

test("a streamed answer is counted message by message: many small ones past 10 MB together are fine", async () => {
  const docs = await fixture({ stream: true });
  const servers = start([remote("docs", docs.url)]);
  await servers.ready();

  expect(await servers.call("mcp__docs__chatty", {}, running)).toEqual({ output: "found it", image: null, error: null });
  expect(await servers.call("mcp__docs__search", {}, running)).toEqual({ output: "found it", image: null, error: null });
});

test("close ends a call still waiting on a remote server", async () => {
  const docs = await fixture();
  const servers = start([remote("docs", docs.url)]);
  await servers.ready();
  const before = docs.authorizations.length;

  const waiting = servers.call("mcp__docs__wait", {}, running);
  await expect.poll(() => docs.authorizations.length).toBeGreaterThan(before);
  await servers.close();

  expect(await waiting).toMatchObject({ image: null, error: "failed" });
});
