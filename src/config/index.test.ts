import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { developmentPaths, homeFolder, loadApiKey, loadConfig, prepareApiKeyFile, prepareConfigFile } from "./index.ts";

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

  const defaults = {
    knowledge: { retrieval: "off" },
    tools: { search: "off" },
  };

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
    const yaml = [
      "knowledge:",
      "  retrieval: protege",
      "tools:",
      "  search: protege",
    ].join("\n");

    await writeFile(join(home, "protege.yaml"), yaml);

    const result = await loadConfig(home);

    expect(result).toEqual({
      ok: true,
      value: {
        knowledge: { retrieval: "protege" },
        tools: { search: "protege" },
      },
    });
  });

  test("applies defaults for missing settings", async () => {
    await writeFile(join(home, "protege.yaml"), "knowledge:\n  retrieval: protege");

    const result = await loadConfig(home);

    expect(result).toEqual({
      ok: true,
      value: {
        knowledge: { retrieval: "protege" },
        tools: { search: "off" },
      },
    });
  });

  test("the installer's protege.yaml reads as the defaults, and is never overwritten", async () => {
    await prepareConfigFile(home);
    const path = join(home, "protege.yaml");

    expect(await readFile(path, "utf8")).toContain("retrieval: off");
    expect(await loadConfig(home)).toEqual({ ok: true, value: defaults });

    await writeFile(path, "knowledge:\n  retrieval: protege\n");
    await prepareConfigFile(home);

    expect(await readFile(path, "utf8")).toBe("knowledge:\n  retrieval: protege\n");
  });

  test("reports invalid YAML", async () => {
    await writeFile(join(home, "protege.yaml"), "tools: [");

    const result = await loadConfig(home);

    expect(result).toMatchObject({
      ok: false,
      problem: expect.stringContaining("Invalid YAML"),
    });
  });

  test("reports invalid setting values", async () => {
    await writeFile(join(home, "protege.yaml"), "tools:\n  search: banana");

    const result = await loadConfig(home);

    expect(result).toMatchObject({
      ok: false,
      problem: expect.stringContaining("tools.search"),
    });
  });

  test("rejects unknown settings", async () => {
    await writeFile(join(home, "protege.yaml"), "tools:\n  serach: protege");

    const result = await loadConfig(home);

    expect(result).toMatchObject({
      ok: false,
      problem: expect.stringContaining("serach"),
    });
  });
});

describe("loadApiKey", () => {
  let home: string;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "protege-"));
    vi.stubEnv("PROTEGE_API_KEY", undefined);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  });

  test("loads the key from the environment", async () => {
    vi.stubEnv("PROTEGE_API_KEY", "environment-key");

    const result = await loadApiKey(home);

    expect(result).toEqual({ ok: true, value: "environment-key" });
  });

  test("loads the key from .env", async () => {
    await writeFile(join(home, ".env"), "PROTEGE_API_KEY=file-key");

    const result = await loadApiKey(home);

    expect(result).toEqual({ ok: true, value: "file-key" });
  });

  test("prefers the environment over .env", async () => {
    vi.stubEnv("PROTEGE_API_KEY", "environment-key");
    await writeFile(join(home, ".env"), "PROTEGE_API_KEY=file-key");

    const result = await loadApiKey(home);

    expect(result).toEqual({ ok: true, value: "environment-key" });
  });

  test("falls back to .env when the environment key is blank", async () => {
    vi.stubEnv("PROTEGE_API_KEY", "   ");
    await writeFile(join(home, ".env"), "PROTEGE_API_KEY=file-key");

    const result = await loadApiKey(home);

    expect(result).toEqual({ ok: true, value: "file-key" });
  });

  test("reports a missing key", async () => {
    const result = await loadApiKey(home);

    expect(result).toMatchObject({
      ok: false,
      problem: expect.stringContaining("PROTEGE_API_KEY"),
    });
  });

  test("the installer's .env is private and reads as no key until filled in, and is never overwritten", async () => {
    await prepareApiKeyFile(home);
    const path = join(home, ".env");

    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect(await loadApiKey(home)).toEqual({
      ok: false,
      problem: `No API key yet. Put yours in ${path} after PROTEGE_API_KEY=, or set PROTEGE_API_KEY in your environment.`,
    });

    await writeFile(path, "PROTEGE_API_KEY=file-key\n");
    await prepareApiKeyFile(home);

    expect(await readFile(path, "utf8")).toBe("PROTEGE_API_KEY=file-key\n");
    expect(await loadApiKey(home)).toEqual({ ok: true, value: "file-key" });
  });

  test("reports a missing key when .env contains other settings", async () => {
    await writeFile(join(home, ".env"), "OTHER_SETTING=hello");

    const result = await loadApiKey(home);

    expect(result).toMatchObject({
      ok: false,
      problem: expect.stringContaining("PROTEGE_API_KEY"),
    });
  });
});