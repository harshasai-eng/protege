import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { logError } from "./index.ts";

let home: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "protege-storage-"));
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

test("logError appends the time, where, the stack and what the error wraps, privately", async () => {
  const failure = new Error("Failed query: insert", { cause: new Error("database is locked") });

  await logError(home, failure, "run s1");
  await logError(home, "a plain string", "listener");

  const path = join(home, "logs", "error.log");
  const log = await readFile(path, "utf8");
  expect(log).toMatch(/^\d{4}-\d\d-\d\dT[\d:.]+Z run s1\n  Error: Failed query: insert\n      at /);
  expect(log).toContain("  Caused by: Error: database is locked\n");
  expect(log).toMatch(/Z listener\n  a plain string\n\n$/);
  expect((await stat(path)).mode & 0o777).toBe(0o600);
});

test("logError writes nothing, and doesn't throw, when the home folder is gone", async () => {
  const gone = join(home, "gone");

  await expect(logError(gone, new Error("x"), "test")).resolves.toBeUndefined();
  expect((await readdir(home)).includes("gone")).toBe(false);
});

test("past 1 MB the log moves to error.log.1, replacing the older one, and a new log starts", async () => {
  const folder = join(home, "logs");
  await logError(home, new Error("first"), "test");
  await writeFile(join(folder, "error.log"), "x".repeat(1_000_001));
  await writeFile(join(folder, "error.log.1"), "oldest");

  await logError(home, new Error("after"), "test");

  expect((await readFile(join(folder, "error.log.1"), "utf8")).length).toBe(1_000_001);
  expect(await readFile(join(folder, "error.log"), "utf8")).toContain("Error: after");
});
