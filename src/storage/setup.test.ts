import { chmod, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, test } from "vitest";
import { checkDatabase, checkHome, prepareDatabase, prepareHome } from "./index.ts";

let home: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "protege-storage-"));
  await prepareDatabase(home);
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

test("a missing or shared home is a problem until prepareHome fixes it", async () => {
  const missing = join(home, "protege-home");
  expect(await checkHome(missing)).toContain("is missing. Run protege setup.");

  await prepareHome(missing);
  expect(await checkHome(missing)).toBeNull();

  // Doesn't apply on Windows, which has no permission bits.
  if (process.platform !== "win32") {
    await chmod(missing, 0o755);
    expect(await checkHome(missing)).toContain("can be read by other users");

    await prepareHome(missing);
    expect(await checkHome(missing)).toBeNull();
  }
});

test("a database is a problem when missing, behind or ahead, and fine when current", async () => {
  expect(await checkDatabase(home)).toBeNull();

  const empty = await mkdtemp(join(tmpdir(), "protege-storage-"));

  try {
    expect(await checkDatabase(empty)).toBe("The database is missing. Run protege setup.");
    // The check opens read-only, so it creates nothing.
    expect(await readdir(empty)).toEqual([]);

    await writeFile(join(empty, "protege.db"), "");
    expect(await checkDatabase(empty)).toBe("The database needs updating. Run protege setup.");
  } finally {
    await rm(empty, { recursive: true, force: true });
  }

  const db = new DatabaseSync(join(home, "protege.db"));
  // A migration this Protege doesn't know: the database is ahead of it.
  db.exec("INSERT INTO __drizzle_migrations (hash, created_at) VALUES ('future', 0)");
  db.close();

  expect(await checkDatabase(home)).toBe("The database was made by a newer Protege. Update Protege.");
});

test("prepareDatabase builds a new database from the migrations, and a second run changes nothing", async () => {
  const fresh = await mkdtemp(join(tmpdir(), "protege-storage-"));

  try {
    await prepareDatabase(fresh);
    expect(await checkDatabase(fresh)).toBeNull();

    const db = new DatabaseSync(join(fresh, "protege.db"), { readOnly: true });
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all();
    const indexes = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL ORDER BY name").all();
    const applied = db.prepare("SELECT count(*) AS count FROM __drizzle_migrations").get();
    db.close();

    expect(tables.map((table) => table.name)).toEqual(["__drizzle_migrations", "domains", "holds", "items", "runs", "sessions"]);
    expect(indexes.map((index) => index.name)).toEqual(["domains_name_nocase", "items_session"]);
    expect(applied).toEqual({ count: (await readdir(join(import.meta.dirname, "migrations"))).length });

    // Already current: no backup, nothing applied again.
    await prepareDatabase(fresh);
    expect(await readdir(fresh)).toEqual(["protege.db"]);
  } finally {
    await rm(fresh, { recursive: true, force: true });
  }
});

test("prepareDatabase refuses a database made by a newer Protege, changing nothing", async () => {
  const db = new DatabaseSync(join(home, "protege.db"));
  db.exec("INSERT INTO __drizzle_migrations (hash, created_at) VALUES ('future', 0)");
  db.close();

  await expect(prepareDatabase(home)).rejects.toThrow("made by a newer Protege");
  expect(await readdir(home)).toEqual(["protege.db"]);
});

test("the database runs in WAL mode, so readers and the writer don't block each other", async () => {
  const db = new DatabaseSync(join(home, "protege.db"), { readOnly: true });
  expect(db.prepare("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
  db.close();
});
