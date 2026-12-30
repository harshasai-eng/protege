import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { developmentPaths, type ProtegePaths } from "../config/index.ts";
import { openStorage, prepareDatabase, prepareHome } from "../storage/index.ts";
import { checkReadiness, createEngine, setUp, type Engine } from "./index.ts";

const installedRuntime = developmentPaths().runtime;

let folder: string;
let paths: ProtegePaths;

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), "protege-api-"));
  paths = { app: join(folder, "app"), runtime: join(folder, "runtime"), home: join(folder, "home") };
  // Only the home's .env may supply the key, so a key in the shell can't hide the problem.
  vi.stubEnv("OPENAI_API_KEY", "");
  vi.stubEnv("ANTHROPIC_API_KEY", "");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(folder, { recursive: true, force: true });
});

/** A home the installer prepared, with a key, and the runtime installed for this repo. */
async function readyPaths(): Promise<ProtegePaths> {
  await prepareHome(paths.home);
  await prepareDatabase(paths.home);
  await writeFile(join(paths.home, ".env"), "OPENAI_API_KEY=sk-test\n");
  return { ...paths, runtime: installedRuntime };
}

test("setup prepares the home, key file, config and database, keeps what's there, and says what's left", async () => {
  const first = await setUp(paths);
  expect(first).toEqual({
    ready: false,
    problems: [expect.stringContaining("Runtime"), expect.stringContaining("OPENAI_API_KEY")],
  });
  for (const file of [".env", "protege.yaml", "protege.db"]) expect(existsSync(join(paths.home, file))).toBe(true);

  // A second run, as an upgrade does, keeps the user's key.
  await writeFile(join(paths.home, ".env"), "OPENAI_API_KEY=sk-test\n");
  expect(await setUp(paths)).toEqual({ ready: false, problems: [expect.stringContaining("Runtime")] });
  expect(await readFile(join(paths.home, ".env"), "utf8")).toBe("OPENAI_API_KEY=sk-test\n");
});

test("readiness reports every problem at once, each saying how to fix it", async () => {
  const readiness = await checkReadiness(paths);

  expect(readiness).toEqual({
    ready: false,
    problems: [
      expect.stringContaining("home folder"),
      expect.stringContaining("database is missing"),
      expect.stringContaining("Runtime"),
      expect.stringContaining("OPENAI_API_KEY"),
    ],
  });
});

test("readiness looks for the key of the provider the config names, and for none when the config is invalid", async () => {
  await prepareHome(paths.home);
  const problems = async () => {
    const readiness = await checkReadiness(paths);
    return readiness.ready ? [] : readiness.problems;
  };

  await writeFile(join(paths.home, "protege.yaml"), "provider: anthropic\n");
  expect(await problems()).toContainEqual(expect.stringContaining("ANTHROPIC_API_KEY"));

  // Which key is wanted isn't known, so only the config is reported.
  await writeFile(join(paths.home, "protege.yaml"), "provider: gemini\n");
  const invalid = await problems();
  expect(invalid).toContainEqual(expect.stringContaining("Invalid provider"));
  expect(invalid.some((problem) => problem.includes("API_KEY"))).toBe(false);
});

test("an engine that isn't ready fails with not_ready, listing the problems", async () => {
  await expect(createEngine(paths)).rejects.toMatchObject({
    code: "not_ready",
    message: expect.stringMatching(/home folder.*\n.*database is missing/),
  });
});

// The rest needs the runtime installed for this repo, like the installed-runtime tests.
describe.runIf(existsSync(installedRuntime))("a ready engine", () => {
  let engine: Engine;

  beforeEach(async () => {
    engine = await createEngine(await readyPaths());
  });

  test("readiness hands back the config and key it loaded", async () => {
    expect(await checkReadiness(await readyPaths())).toEqual({
      ready: true,
      config: { provider: "openai", knowledge: "off", tool_search: "off", classifier: "model", mcpServers: [], mcpProblems: [] },
      apiKey: "sk-test",
    });
  });

  test("creates domains with trimmed names, refusing empty, long, unusual or taken ones", async () => {
    expect(await engine.createDomain("  Finance ")).toEqual({ name: "Finance" });
    expect(await engine.createDomain("x".repeat(50))).toEqual({ name: "x".repeat(50) });
    expect(await engine.createDomain("2027 Month-end close_v2")).toEqual({ name: "2027 Month-end close_v2" });

    await expect(engine.createDomain("   ")).rejects.toMatchObject({ code: "invalid_name" });
    await expect(engine.createDomain("x".repeat(51))).rejects.toMatchObject({ code: "invalid_name" });
    // Each would be a path, a hidden folder or a flag, or name another domain's folder on some filesystem.
    for (const name of ["Finance/Tax", "..", ".notes", "-x", "_x", "Q1.2027", "Finance & Ops", "Café", "Tab\tname"]) {
      await expect(engine.createDomain(name)).rejects.toMatchObject({
        code: "invalid_name",
        message: "A domain name can use letters, numbers, spaces, - and _, and must start with a letter or number",
      });
    }
    await expect(engine.createDomain("finance")).rejects.toMatchObject({
      code: "invalid_name",
      message: "There's already a domain named finance",
    });

    expect(await engine.listDomains()).toEqual([{ name: "2027 Month-end close_v2" }, { name: "x".repeat(50) }, { name: "Finance" }]);
  });

  test("creates a session in a domain that exists, in the mode its kind starts in", async () => {
    await engine.createDomain("Finance");

    const interactive = await engine.createSession({ domain: "finance", workspaceId: folder, kind: "interactive" });
    const worker = await engine.createSession({ domain: "Finance", workspaceId: folder, kind: "worker" });

    expect(interactive.info).toMatchObject({ domain: "Finance", mode: "ask", items: [] });
    expect(worker.info).toMatchObject({ mode: "auto" });

    await expect(engine.createSession({ domain: "Travel", workspaceId: folder, kind: "interactive" })).rejects.toMatchObject({
      code: "not_found",
    });
  });

  test("lists this folder's open sessions and resumes one; disconnect lets go of it", async () => {
    await engine.createDomain("Finance");

    // A session saved by another engine that has since let go.
    const other = await openStorage(paths.home);
    const domain = await other.findDomain("Finance");
    const prompt = { protegeVersion: "0.0.0", instructions: "", tools: [] };
    await other.beginRun({
      sessionId: "s1",
      newSession: { id: "s1", domainId: domain?.id ?? 0, workspaceId: folder, kind: "interactive", parent: null, title: "Close March", mode: "auto", prompt },
      message: { kind: "user", content: { text: "Close March" }, metadata: null, turnIndex: 1, providerItem: null },
    });
    await other.endRun({ sessionId: "s1", runIndex: 1, endReason: "completed", items: [] });
    await other.releaseSession("s1");

    expect(await engine.listSessions(join(folder, "."))).toEqual([
      { id: "s1", domain: "Finance", lastActiveAt: expect.any(String), title: "Close March" },
    ]);

    const resumed = await engine.resumeSession({ id: "s1", workspaceId: folder });
    expect(resumed.info).toMatchObject({ mode: "auto", items: [{ kind: "user", text: "Close March" }] });
    expect(await other.holdSession("s1")).toBe(false);

    await engine.disconnect();
    expect(await other.holdSession("s1")).toBe(true);
    other.close();
  });

  test("disconnect releases every session it handed out, then closes the database", async () => {
    await engine.createDomain("Finance");
    const first = await engine.createSession({ domain: "Finance", workspaceId: folder, kind: "interactive" });
    const second = await engine.createSession({ domain: "Finance", workspaceId: folder, kind: "worker" });

    // One released by the client first: disconnect doesn't need it again.
    await first.release();
    await engine.disconnect();

    await expect(second.run("Hi", () => {})).rejects.toMatchObject({ code: "invalid_request" });
    await expect(engine.listDomains()).rejects.toThrow();
  });

  describe("with MCP servers", () => {
    const fixture = join(import.meta.dirname, "../mcp/local-test-server.ts");
    const server = (name: string, behavior: string, env: string[] = []) =>
      [`  ${name}:`, `    command: '${process.execPath}'`, `    args: ['${fixture}', ${behavior}]`, `    env: [${env.join(", ")}]`];

    async function engineWith(settings: string[], more: string[] = []): Promise<Engine> {
      const ready = await readyPaths();
      const yaml = [
        ...settings,
        "mcp_servers:",
        ...server("notes", "tools", ["PID_FILE"]),
        ...server("large", "large"),
        ...more,
        ...server("github", "tools", ["PROTEGE_TEST_TOKEN"]),
        ...server("broken", "fail"),
        "  wrong:",
        "    args: [serve]",
      ];
      await writeFile(join(paths.home, "protege.yaml"), yaml.join("\n"));
      return createEngine(ready);
    }

    test("a session opens once the servers have started, with a notice for each that didn't and for tools that didn't fit", async () => {
      const pidFile = join(folder, "notes.pid");
      vi.stubEnv("PID_FILE", pidFile);
      vi.stubEnv("PROTEGE_TEST_TOKEN", "");
      const withServers = await engineWith(["tool_search: off"]);

      try {
        await withServers.createDomain("Notes");
        const session = await withServers.createSession({ domain: "Notes", workspaceId: folder, kind: "interactive" });

        // In order: the config's, the variables', the servers', then what didn't fit, by server.
        expect(session.info.notices).toEqual([
          expect.stringMatching(/^MCP server wrong didn't start: /),
          `MCP server github didn't start: PROTEGE_TEST_TOKEN isn't set. Put it in ${join(paths.home, ".env")} after PROTEGE_TEST_TOKEN=, or set it in your environment.`,
          expect.stringMatching(/^MCP server broken didn't start: /),
          "1 MCP tool didn't fit and isn't available: large (1).",
        ]);
      } finally {
        await withServers.disconnect();
      }

      // Disconnect stops the servers. A killed process can take a moment for the OS to clear away.
      const pid = Number(await readFile(pidFile, "utf8"));
      await expect.poll(() => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      }).toBe(false);
    });

    test("with tool search on, the first 400 tools are available, with a notice for the rest by server", async () => {
      vi.stubEnv("PID_FILE", join(folder, "notes.pid"));
      vi.stubEnv("PROTEGE_TEST_TOKEN", "token");
      // large's 3 are too large, and notes has 3, so many's last 3 and all of github's 3 are past the first 400.
      const withServers = await engineWith(["tool_search: on"], server("many", "many"));

      try {
        await withServers.createDomain("Notes");
        const session = await withServers.createSession({ domain: "Notes", workspaceId: folder, kind: "interactive" });

        expect(session.info.notices.slice(-2)).toEqual([
          "3 MCP tools are too large for tool search and aren't available: large (3).",
          "Tool search covers the first 400 MCP tools, so 6 aren't available: many (3), github (3).",
        ]);
      } finally {
        await withServers.disconnect();
      }
    });

    test("with tool search on, a tool too large for 5 like it to fit a search's result is left out, with a notice", async () => {
      vi.stubEnv("PID_FILE", join(folder, "notes.pid"));
      vi.stubEnv("PROTEGE_TEST_TOKEN", "token");
      const withServers = await engineWith(["tool_search: on"]);

      try {
        await withServers.createDomain("Notes");
        const session = await withServers.createSession({ domain: "Notes", workspaceId: folder, kind: "interactive" });

        // Each of large's is 20,000 characters: 5 would be twice the 50,000 a search's result may add.
        expect(session.info.notices).toEqual([
          expect.stringMatching(/^MCP server wrong/),
          expect.stringMatching(/^MCP server broken/),
          "3 MCP tools are too large for tool search and aren't available: large (3).",
        ]);
      } finally {
        await withServers.disconnect();
      }
    });
  });
});
