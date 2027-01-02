import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { loadApiKey, loadEnvValues, loadServerEnv, prepareApiKeyFile } from "./index.ts";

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

  test("the installer's .env is private, has an empty line for each provider's key, and is never overwritten", async () => {
    await prepareApiKeyFile(home);
    const path = join(home, ".env");

    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect(await readFile(path, "utf8")).toMatch(/^OPENAI_API_KEY=$/m);
    expect(await readFile(path, "utf8")).toMatch(/^ANTHROPIC_API_KEY=$/m);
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
