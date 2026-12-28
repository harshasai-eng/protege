import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  developmentPaths,
  homeFolder,
  installPaths,
  loadApiKey,
  loadConfig,
  loadEnvValues,
  loadServerEnv,
  prepareApiKeyFile,
  prepareConfigFile,
} from "./index.ts";

test("development keeps the app and runtime in the repo, and the home where homeFolder says", () => {
  vi.stubEnv("PROTEGE_HOME", "/other-home");
  try {
    const root = resolve(import.meta.dirname, "../../.local");
    expect(developmentPaths()).toEqual({
      app: join(root, "app"),
      runtime: join(root, "runtime"),
      home: "/other-home",
    });
  } finally {
    vi.unstubAllEnvs();
  }
});

test("a bundle, marked by bundle.json, is the app with the runtime beside it; the repo uses .local/", async () => {
  const bundle = await mkdtemp(join(tmpdir(), "protege-bundle-"));
  vi.stubEnv("PROTEGE_HOME", "/other-home");
  try {
    // The repo has runtime/ and dist/ too, so only the marker may decide.
    expect(installPaths()).toEqual(developmentPaths());
    expect(installPaths(bundle)).toEqual(developmentPaths());

    await writeFile(join(bundle, "bundle.json"), "{}");
    expect(installPaths(bundle)).toEqual({ app: bundle, runtime: resolve(bundle, "../runtime"), home: "/other-home" });
  } finally {
    vi.unstubAllEnvs();
    await rm(bundle, { recursive: true, force: true });
  }
});

describe("homeFolder", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  test("defaults to .protege in the user's home directory", () => {
    vi.stubEnv("PROTEGE_HOME", undefined);

    expect(homeFolder()).toBe(join(homedir(), ".protege"));
  });

  test("uses PROTEGE_HOME when set", () => {
    const home = join(homedir(), "custom-home");
    vi.stubEnv("PROTEGE_HOME", home);

    expect(homeFolder()).toBe(home);
  });

  test("resolves relative paths", () => {
    vi.stubEnv("PROTEGE_HOME", "./test-home");

    expect(homeFolder()).toBe(resolve("test-home"));
  });

  test("uses the default when PROTEGE_HOME is empty", () => {
    vi.stubEnv("PROTEGE_HOME", "");

    expect(homeFolder()).toBe(join(homedir(), ".protege"));
  });
});

describe("loadConfig", () => {
  let home: string;

  const defaults = { provider: "openai", knowledge: "off", tool_search: "off", classifier: "model", mcpServers: [], mcpProblems: [] };

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "protege-"));
  });

  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  test("uses defaults when the file is missing", async () => {
    const result = await loadConfig(home);

    expect(result).toEqual({ ok: true, value: defaults });
  });

  test("uses defaults when the file is empty", async () => {
    await writeFile(join(home, "protege.yaml"), "");

    const result = await loadConfig(home);

    expect(result).toEqual({ ok: true, value: defaults });
  });

  test("loads configured settings", async () => {
    await writeFile(join(home, "protege.yaml"), "provider: anthropic\nknowledge: on\ntool_search: on");

    const result = await loadConfig(home);

    expect(result).toEqual({ ok: true, value: { ...defaults, provider: "anthropic", knowledge: "on", tool_search: "on" } });
  });

  test("the decisions classifier comes with OpenAI, and the file is invalid without it", async () => {
    const path = join(home, "protege.yaml");

    await writeFile(path, "classifier: decisions");
    expect(await loadConfig(home)).toEqual({ ok: true, value: { ...defaults, classifier: "decisions" } });

    await writeFile(path, "provider: anthropic\nclassifier: decisions");
    expect(await loadConfig(home)).toEqual({ ok: false, problem: `Invalid classifier in ${path}: decisions needs provider: openai` });
  });

  test("the installer's protege.yaml reads as the defaults, and is never overwritten", async () => {
    await prepareConfigFile(home);
    const path = join(home, "protege.yaml");

    expect(await readFile(path, "utf8")).toMatch(/knowledge: off[\s\S]*tool_search: off[\s\S]*classifier: model/);
    expect(await loadConfig(home)).toEqual({ ok: true, value: defaults });

    await writeFile(path, "knowledge: on\n");
    await prepareConfigFile(home);

    expect(await readFile(path, "utf8")).toBe("knowledge: on\n");
  });

  test("reports invalid YAML", async () => {
    await writeFile(join(home, "protege.yaml"), "knowledge: [");

    const result = await loadConfig(home);

    expect(result).toMatchObject({
      ok: false,
      problem: expect.stringContaining("Invalid YAML"),
    });
  });

  test("reports invalid setting values", async () => {
    await writeFile(join(home, "protege.yaml"), "tool_search: openai");

    const result = await loadConfig(home);

    expect(result).toMatchObject({ ok: false, problem: expect.stringContaining("Invalid tool_search in") });
  });

  test("reports an unknown classifier", async () => {
    await writeFile(join(home, "protege.yaml"), "classifier: haiku");

    const result = await loadConfig(home);

    expect(result).toMatchObject({ ok: false, problem: expect.stringContaining("Invalid classifier in") });
  });

  test("reads MCP servers in the order written, names as written, with args and env empty by default", async () => {
    const yaml = [
      "mcp_servers:",
      "  github:",
      "    command: npx",
      '    args: ["-y", "@modelcontextprotocol/server-github"]',
      "    env: [GITHUB_PERSONAL_ACCESS_TOKEN]",
      "  2:",
      "    command: ./two",
      "  my.server:",
      "    command: ./serve",
    ].join("\n");
    await writeFile(join(home, "protege.yaml"), yaml);

    const result = await loadConfig(home);

    expect(result).toEqual({
      ok: true,
      value: {
        ...defaults,
        mcpServers: [
          { name: "github", kind: "local", command: "npx", args: ["-y", "@modelcontextprotocol/server-github"], env: ["GITHUB_PERSONAL_ACCESS_TOKEN"] },
          { name: "2", kind: "local", command: "./two", args: [], env: [] },
          { name: "my.server", kind: "local", command: "./serve", args: [], env: [] },
        ],
      },
    });
  });

  test("an empty mcp_servers lists no servers", async () => {
    await writeFile(join(home, "protege.yaml"), "mcp_servers:\n");

    expect(await loadConfig(home)).toEqual({ ok: true, value: defaults });
  });

  test("a mistake in one server's entry leaves out only that server, and says why", async () => {
    const yaml = [
      "mcp_servers:",
      "  typo:",
      "    comand: npx",
      "  github:",
      "    command: npx",
      "  no_command:",
      "    args: [x]",
      "  numeric:",
      "    command: serve",
      "    args: [--port, 8080]",
      "  bad_env:",
      "    command: serve",
      "    env: [MY-TOKEN]",
      "  empty:",
      '  "":',
      "    command: nameless",
    ].join("\n");
    await writeFile(join(home, "protege.yaml"), yaml);

    const result = await loadConfig(home);

    expect(result).toEqual({
      ok: true,
      value: {
        ...defaults,
        mcpServers: [{ name: "github", kind: "local", command: "npx", args: [], env: [] }],
        mcpProblems: [
          expect.stringMatching(/^MCP server typo didn't start: .*comand/),
          expect.stringMatching(/^MCP server no_command didn't start: command: /),
          expect.stringMatching(/^MCP server numeric didn't start: args\.1: /),
          "MCP server bad_env didn't start: env.0: Expected a variable name",
          expect.stringMatching(/^MCP server empty didn't start: /),
          "An MCP server needs a name, so one entry was left out",
        ],
      },
    });
  });

  test("an entry with a url is a remote server, and a setting of the other kind is a mistake", async () => {
    const yaml = [
      "mcp_servers:",
      "  docs:",
      "    url: https://docs.example.com/mcp",
      "  github:",
      "    url: https://api.example.com/mcp/",
      "    bearer_token_env: GITHUB_TOKEN",
      "  remote_env:",
      "    url: https://api.example.com/mcp/",
      "    env: [GITHUB_TOKEN]",
      "  local_token:",
      "    command: serve",
      "    bearer_token_env: GITHUB_TOKEN",
      "  not_a_url:",
      "    url: docs.example.com",
      "  bad_token_name:",
      "    url: https://api.example.com/mcp/",
      "    bearer_token_env: MY-TOKEN",
    ].join("\n");
    await writeFile(join(home, "protege.yaml"), yaml);

    expect(await loadConfig(home)).toEqual({
      ok: true,
      value: {
        ...defaults,
        mcpServers: [
          { name: "docs", kind: "remote", url: "https://docs.example.com/mcp" },
          { name: "github", kind: "remote", url: "https://api.example.com/mcp/", bearer_token_env: "GITHUB_TOKEN" },
        ],
        mcpProblems: [
          expect.stringMatching(/^MCP server remote_env didn't start: .*"env"/),
          expect.stringMatching(/^MCP server local_token didn't start: .*"bearer_token_env"/),
          expect.stringMatching(/^MCP server not_a_url didn't start: url: /),
          "MCP server bad_token_name didn't start: bearer_token_env: Expected a variable name",
        ],
      },
    });
  });

  test("an mcp_servers that isn't a list of servers by name reads none, and says so", async () => {
    await writeFile(join(home, "protege.yaml"), "mcp_servers: [github]");

    expect(await loadConfig(home)).toEqual({
      ok: true,
      value: { ...defaults, mcpProblems: ["mcp_servers should list servers by name, so no MCP servers were read"] },
    });
  });

  test("rejects unknown settings", async () => {
    await writeFile(join(home, "protege.yaml"), "learning: on");

    const result = await loadConfig(home);

    expect(result).toMatchObject({
      ok: false,
      problem: expect.stringContaining("learning"),
    });
  });
});

describe("loadApiKey", () => {
  let home: string;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "protege-"));
    vi.stubEnv("OPENAI_API_KEY", undefined);
    vi.stubEnv("ANTHROPIC_API_KEY", undefined);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  });

  test("loads the key from the environment", async () => {
    vi.stubEnv("OPENAI_API_KEY", "environment-key");

    const result = await loadApiKey(home, "openai");

    expect(result).toEqual({ ok: true, value: "environment-key" });
  });

  test("loads the key from .env", async () => {
    await writeFile(join(home, ".env"), "OPENAI_API_KEY=file-key");

    const result = await loadApiKey(home, "openai");

    expect(result).toEqual({ ok: true, value: "file-key" });
  });

  test("prefers the environment over .env", async () => {
    vi.stubEnv("OPENAI_API_KEY", "environment-key");
    await writeFile(join(home, ".env"), "OPENAI_API_KEY=file-key");

    const result = await loadApiKey(home, "openai");

    expect(result).toEqual({ ok: true, value: "environment-key" });
  });

  test("falls back to .env when the environment key is blank", async () => {
    vi.stubEnv("OPENAI_API_KEY", "   ");
    await writeFile(join(home, ".env"), "OPENAI_API_KEY=file-key");

    const result = await loadApiKey(home, "openai");

    expect(result).toEqual({ ok: true, value: "file-key" });
  });

  test("reports a missing key", async () => {
    const result = await loadApiKey(home, "openai");

    expect(result).toMatchObject({
      ok: false,
      problem: expect.stringContaining("OPENAI_API_KEY"),
    });
  });

  test("the installer's .env is private and reads as no key until filled in, and is never overwritten", async () => {
    await prepareApiKeyFile(home);
    const path = join(home, ".env");

    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect(await loadApiKey(home, "openai")).toEqual({
      ok: false,
      problem: `No API key yet. Put yours in ${path} after OPENAI_API_KEY=, or set OPENAI_API_KEY in your environment.`,
    });

    await writeFile(path, "OPENAI_API_KEY=file-key\n");
    await prepareApiKeyFile(home);

    expect(await readFile(path, "utf8")).toBe("OPENAI_API_KEY=file-key\n");
    expect(await loadApiKey(home, "openai")).toEqual({ ok: true, value: "file-key" });
  });

  test("each provider's key comes from its own variable", async () => {
    await writeFile(join(home, ".env"), "OPENAI_API_KEY=openai-key\nANTHROPIC_API_KEY=anthropic-key\n");

    expect(await loadApiKey(home, "openai")).toEqual({ ok: true, value: "openai-key" });
    expect(await loadApiKey(home, "anthropic")).toEqual({ ok: true, value: "anthropic-key" });

    await writeFile(join(home, ".env"), "OPENAI_API_KEY=openai-key\n");
    expect(await loadApiKey(home, "anthropic")).toMatchObject({ ok: false, problem: expect.stringContaining("ANTHROPIC_API_KEY") });
  });

  test("the installer's .env has an empty line for each provider's key", async () => {
    await prepareApiKeyFile(home);

    for (const provider of ["openai", "anthropic"] as const) {
      expect(await loadApiKey(home, provider)).toMatchObject({ ok: false });
    }
    expect(await readFile(join(home, ".env"), "utf8")).toMatch(/^OPENAI_API_KEY=$/m);
    expect(await readFile(join(home, ".env"), "utf8")).toMatch(/^ANTHROPIC_API_KEY=$/m);
  });

  test("reports a missing key when .env contains other settings", async () => {
    await writeFile(join(home, ".env"), "OTHER_SETTING=hello");

    const result = await loadApiKey(home, "openai");

    expect(result).toMatchObject({
      ok: false,
      problem: expect.stringContaining("OPENAI_API_KEY"),
    });
  });
});

describe("loadEnvValues", () => {
  let home: string;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "protege-"));
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  });

  test("the environment comes first, then .env, and a blank or missing value is left out", async () => {
    vi.stubEnv("FROM_ENV", "env-value");
    vi.stubEnv("BOTH", "env-wins");
    vi.stubEnv("BLANK", "  ");
    await writeFile(join(home, ".env"), "BOTH=file-loses\nFROM_FILE=file-value\nBLANK=file-value\nEMPTY=\n");

    const result = await loadEnvValues(home, ["FROM_ENV", "BOTH", "FROM_FILE", "BLANK", "EMPTY", "NOWHERE"]);

    expect(result).toEqual({
      ok: true,
      value: new Map([
        ["FROM_ENV", "env-value"],
        ["BOTH", "env-wins"],
        ["FROM_FILE", "file-value"],
        ["BLANK", "file-value"],
      ]),
    });
  });

  test("a missing .env is no problem", async () => {
    expect(await loadEnvValues(home, ["NOWHERE"])).toEqual({ ok: true, value: new Map() });
  });

  test("an unreadable .env is a problem, unless the environment has every name", async () => {
    await mkdir(join(home, ".env"));

    expect(await loadEnvValues(home, ["NOWHERE"])).toMatchObject({ ok: false, problem: expect.stringContaining("Cannot read") });

    vi.stubEnv("SET", "value");
    expect(await loadEnvValues(home, ["SET"])).toEqual({ ok: true, value: new Map([["SET", "value"]]) });
  });

  test("a name like __proto__ is only a name", async () => {
    await writeFile(join(home, ".env"), "OTHER=x\n");

    expect(await loadEnvValues(home, ["__proto__", "constructor"])).toEqual({ ok: true, value: new Map() });
  });
});

describe("loadServerEnv", () => {
  let home: string;
  const github = { name: "github", kind: "local" as const, command: "github-mcp", args: [], env: ["GITHUB_TOKEN", "GITHUB_ORG"] };

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "protege-"));
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  });

  test("gives every variable's value, from the environment or .env", async () => {
    vi.stubEnv("GITHUB_TOKEN", "token");
    await writeFile(join(home, ".env"), "GITHUB_ORG=acme\n");

    expect(await loadServerEnv(home, github)).toEqual({ ok: true, value: { GITHUB_TOKEN: "token", GITHUB_ORG: "acme" } });
  });

  test("a server with no variables gets none", async () => {
    expect(await loadServerEnv(home, { ...github, env: [] })).toEqual({ ok: true, value: {} });
  });

  test("an unset variable means the server isn't started, and says where to set it", async () => {
    vi.stubEnv("GITHUB_ORG", "acme");

    expect(await loadServerEnv(home, github)).toEqual({
      ok: false,
      problem: `MCP server github didn't start: GITHUB_TOKEN isn't set. Put it in ${join(home, ".env")} after GITHUB_TOKEN=, or set it in your environment.`,
    });
  });

  test("a remote server's token is looked up the same way, and one without a token needs nothing", async () => {
    const remote = { name: "github", kind: "remote" as const, url: "https://api.example.com/mcp/", bearer_token_env: "GITHUB_TOKEN" };

    expect(await loadServerEnv(home, remote)).toEqual({
      ok: false,
      problem: `MCP server github didn't start: GITHUB_TOKEN isn't set. Put it in ${join(home, ".env")} after GITHUB_TOKEN=, or set it in your environment.`,
    });

    vi.stubEnv("GITHUB_TOKEN", "token");
    expect(await loadServerEnv(home, remote)).toEqual({ ok: true, value: { GITHUB_TOKEN: "token" } });
    expect(await loadServerEnv(home, { name: "docs", kind: "remote", url: "https://docs.example.com/mcp" })).toEqual({ ok: true, value: {} });
  });

  test("an unreadable .env means the server isn't started", async () => {
    await mkdir(join(home, ".env"));

    expect(await loadServerEnv(home, github)).toEqual({
      ok: false,
      problem: `MCP server github didn't start: Cannot read ${join(home, ".env")}. Check file permissions.`,
    });
  });
});
