import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { checkRuntime, RUNTIME_VERSION } from "./index.ts";

describe("checkRuntime", () => {
  let runtime: string;

  beforeEach(async () => {
    runtime = await mkdtemp(join(tmpdir(), "protege-runtime-"));
  });

  afterEach(async () => {
    await rm(runtime, { recursive: true, force: true });
  });

  test("reports a missing version file", async () => {
    expect(await checkRuntime(runtime)).toContain("missing or unreadable");
  });

  test("reports an incompatible runtime", async () => {
    await writeFile(join(runtime, "version"), "old");
    expect(await checkRuntime(runtime)).toContain("incompatible");
  });

  test("reports missing Python", async () => {
    await writeFile(join(runtime, "version"), RUNTIME_VERSION);
    expect(await checkRuntime(runtime)).toContain("Python");
  });

  test("rejects a directory in place of Python", async () => {
    await writeFile(join(runtime, "version"), RUNTIME_VERSION);
    await mkdir(join(runtime, "python", "bin", "python3"), { recursive: true });
    expect(await checkRuntime(runtime)).toContain("Python");
  });

  test.skipIf(process.platform === "win32")("rejects a non-executable Python file", async () => {
    await writeFile(join(runtime, "version"), RUNTIME_VERSION);
    await mkdir(join(runtime, "python", "bin"), { recursive: true });
    await writeFile(join(runtime, "python", "bin", "python3"), "", { mode: 0o644 });
    expect(await checkRuntime(runtime)).toContain("Python");
  });

  test("reports missing ripgrep", async () => {
    await writeFile(join(runtime, "version"), RUNTIME_VERSION);
    await mkdir(join(runtime, "python", "bin"), { recursive: true });
    await writeFile(join(runtime, "python", "bin", "python3"), "", { mode: 0o755 });
    expect(await checkRuntime(runtime)).toContain("Ripgrep");
  });

  test("reports a missing file operations helper", async () => {
    await writeFile(join(runtime, "version"), RUNTIME_VERSION);
    await mkdir(join(runtime, "python", "bin"), { recursive: true });
    await mkdir(join(runtime, "bin"));
    await writeFile(join(runtime, "python", "bin", "python3"), "", { mode: 0o755 });
    await writeFile(join(runtime, "bin", "rg"), "", { mode: 0o755 });
    expect(await checkRuntime(runtime)).toContain("helper");
  });

  test("accepts a compatible runtime", async () => {
    await writeFile(join(runtime, "version"), RUNTIME_VERSION + "\n");
    await mkdir(join(runtime, "python", "bin"), { recursive: true });
    await mkdir(join(runtime, "bin"));
    await mkdir(join(runtime, "helpers"));
    await writeFile(join(runtime, "python", "bin", "python3"), "", { mode: 0o755 });
    await writeFile(join(runtime, "bin", "rg"), "", { mode: 0o755 });
    await writeFile(join(runtime, "helpers", "file_operations.py"), "");
    expect(await checkRuntime(runtime)).toBeNull();
  });
});
