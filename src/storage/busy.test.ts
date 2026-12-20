import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-sqlite";
import { expect, test } from "vitest";
import { isBusy, translateBusy } from "./busy.ts";

/** The errors SQLite really gives when another connection holds the write lock, without waiting for it. */
function realBusyErrors(): { wrapped: unknown; raw: unknown } {
  const folder = mkdtempSync(join(tmpdir(), "protege-busy-"));
  const path = join(folder, "a.db");
  const holder = new DatabaseSync(path);
  holder.exec("CREATE TABLE t (x); BEGIN IMMEDIATE; INSERT INTO t VALUES (1)");
  const other = new DatabaseSync(path, { timeout: 0 });
  const caught = (operation: () => unknown) => {
    try {
      operation();
    } catch (error) {
      return error;
    }
    throw new Error("expected the lock to be held");
  };

  try {
    return {
      wrapped: caught(() => drizzle({ client: other }).run(sql`INSERT INTO t VALUES (2)`)),
      raw: caught(() => other.exec("BEGIN IMMEDIATE")),
    };
  } finally {
    holder.exec("ROLLBACK");
    holder.close();
    other.close();
    rmSync(folder, { recursive: true, force: true });
  }
}

test("recognises SQLite giving up on a lock, directly or wrapped by Drizzle, and nothing else", () => {
  const { wrapped, raw } = realBusyErrors();

  expect(isBusy(wrapped)).toBe(true);
  expect(isBusy(raw)).toBe(true);
  // An extended busy code keeps 5 in its low byte.
  expect(isBusy(Object.assign(new Error("snapshot"), { errcode: 517 }))).toBe(true);

  expect(isBusy(Object.assign(new Error("constraint"), { errcode: 2067 }))).toBe(false);
  expect(isBusy(new Error("database is locked"))).toBe(false);
  expect(isBusy("busy")).toBe(false);
});

test("a cause that loops back doesn't hang the check", () => {
  const looping: Error = new Error("a");
  looping.cause = looping;

  expect(isBusy(looping)).toBe(false);
});

test("a busy operation asks the caller to try again; any other failure passes through unchanged", () => {
  const { wrapped } = realBusyErrors();
  const other = new Error("something else");

  expect(() =>
    translateBusy(() => {
      throw wrapped;
    }),
  ).toThrow(expect.objectContaining({ code: "busy" }));
  expect(() =>
    translateBusy(() => {
      throw other;
    }),
  ).toThrow(other);
  expect(translateBusy(() => 42)).toBe(42);
});
