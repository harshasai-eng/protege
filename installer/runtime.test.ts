import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { checkRuntime, RUNTIME_VERSION } from "../src/workspace/index.ts";
import { installRuntime } from "./runtime.ts";

vi.mock(import("node:fs/promises"), async importOriginal => {
  const fs = await importOriginal();
  return { ...fs, rename: vi.fn(fs.rename) };
});

let root: string;
let source: string;
let destination: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "protege-installer-"));
  source = join(root, "distribution");
  destination = join(root, "runtime");
  await mkdir(join(source, "python", "bin"), { recursive: true });
  await mkdir(join(source, "bin"));
  await mkdir(join(source, "helpers"));
  await writeFile(join(source, "version"), RUNTIME_VERSION);
  await writeFile(join(source, "python", "bin", "python3"), "", { mode: 0o755 });
  await writeFile(join(source, "bin", "rg"), "new", { mode: 0o755 });
  await writeFile(join(source, "helpers", "file_operations.py"), "");
});

afterEach(async () => {
  vi.mocked(rename).mockReset();
  await rm(root, { recursive: true, force: true });
});

test("installs a runtime for the first time", async () => {
  await installRuntime(source, destination);
  expect(await checkRuntime(destination)).toBeNull();
  expect(existsSync(destination + ".tmp")).toBe(false);
});

test("repairs a matching version and removes obsolete files", async () => {
  await installRuntime(source, destination);
  const rg = join(destination, "bin", "rg");
  const obsolete = join(destination, "obsolete");
  await writeFile(rg, "damaged");
  await writeFile(obsolete, "old");

  await installRuntime(source, destination);

  expect(await readFile(rg, "utf8")).toBe("new");
  expect(existsSync(obsolete)).toBe(false);
  expect(existsSync(destination + ".old")).toBe(false);
});

test("leaves the current runtime intact when verification fails", async () => {
  await installRuntime(source, destination);
  await rm(join(source, "bin", "rg"));

  await expect(installRuntime(source, destination)).rejects.toThrow("Ripgrep");
  expect(await checkRuntime(destination)).toBeNull();
  expect(existsSync(destination + ".tmp")).toBe(false);
});

test("restores the previous runtime if activation fails", async () => {
  await installRuntime(source, destination);
  await writeFile(join(source, "bin", "rg"), "replacement");
  const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  vi.mocked(rename)
    .mockImplementationOnce(fs.rename)
    .mockRejectedValueOnce(new Error("Activation failed"));

  await expect(installRuntime(source, destination)).rejects.toThrow("Activation failed");
  expect(await readFile(join(destination, "bin", "rg"), "utf8")).toBe("new");
  expect(existsSync(destination + ".tmp")).toBe(false);
});

test("recovers an interrupted replacement before checking the next build", async () => {
  await installRuntime(source, destination);
  await rename(destination, destination + ".old");
  await mkdir(destination + ".tmp");
  await rm(join(source, "version"));

  await expect(installRuntime(source, destination)).rejects.toThrow("version");
  expect(await checkRuntime(destination)).toBeNull();
  expect(existsSync(destination + ".old")).toBe(false);
  expect(existsSync(destination + ".tmp")).toBe(false);
});

test("preserves user data next to the runtime", async () => {
  const home = join(root, "home");
  await mkdir(home);
  const settings = join(home, "protege.yaml");
  await writeFile(settings, "user settings");

  await installRuntime(source, destination);
  await installRuntime(source, destination);

  expect(await readFile(settings, "utf8")).toBe("user settings");
});
