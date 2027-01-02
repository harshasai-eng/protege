import { existsSync, rmSync } from "node:fs";
import { chmod, mkdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { drizzle } from "drizzle-orm/node-sqlite";
import { migrate } from "drizzle-orm/node-sqlite/migrator";

export const DATABASE_FILE = "protege.db";
/** How long a connection waits for another's write lock before failing with busy. */
export const BUSY_TIMEOUT_MS = 5_000;

/** The SQL that drizzle-kit generated from schema.ts, one folder per migration. */
const MIGRATIONS_FOLDER = join(import.meta.dirname, "migrations");

/** Where Drizzle's migrator records the migrations it has applied. */
const MIGRATIONS_TABLE = "__drizzle_migrations";

const NEWER_DATABASE = "The database was made by a newer Protege. Update Protege.";

const RUN_SETUP = "Run protege setup.";

/** A problem line if the home folder is missing or not private (Mac and Linux); none = fine */
export async function checkHome(home: string): Promise<string | null> {
  let mode: number;

  try {
    const info = await stat(home);

    if (!info.isDirectory()) {
      return `${home} isn't a folder. Move it aside, then ${RUN_SETUP.toLowerCase()}`;
    }

    mode = info.mode;
  } catch {
    return `The home folder ${home} is missing. ${RUN_SETUP}`;
  }

  // Sessions and the API key live here, so only the owner may read it.
  if ((mode & 0o077) !== 0) {
    return `The home folder ${home} can be read by other users. ${RUN_SETUP}`;
  }

  return null;
}

/** Creates the home folder if missing and makes it private. Safe to repeat */
export async function prepareHome(home: string): Promise<void> {
  await mkdir(home, { recursive: true, mode: 0o700 });
  // mkdir's mode applies only to a folder it creates.
  await chmod(home, 0o700);
}

/** A problem line if the database is missing, needs updating, or was made by a newer Protege;
 *  none = fine */
export async function checkDatabase(home: string): Promise<string | null> {
  const path = join(home, DATABASE_FILE);

  if (!existsSync(path)) {
    return `The database is missing. ${RUN_SETUP}`;
  }

  let counts: MigrationCounts;

  try {
    // Read-only, so a check never creates or changes anything.
    const db = new DatabaseSync(path, { readOnly: true });

    try {
      counts = countMigrations(db);
    } finally {
      db.close();
    }
  } catch (error) {
    return `Can't read the database at ${path}: ${error instanceof Error ? error.message : String(error)}`;
  }

  if (counts.applied > counts.known) {
    return NEWER_DATABASE;
  }

  if (counts.applied < counts.known) {
    return `The database needs updating. ${RUN_SETUP}`;
  }

  return null;
}

/** Creates the database, or backs it up and updates it.
 *  Fails with the problem line, changing nothing, if a newer Protege made it */
export async function prepareDatabase(home: string): Promise<void> {
  const path = join(home, DATABASE_FILE);
  const db = new DatabaseSync(path, { timeout: BUSY_TIMEOUT_MS });

  try {
    const { applied, known } = countMigrations(db);

    if (applied > known) {
      throw new Error(NEWER_DATABASE);
    }

    // Readers and the writer don't block each other, so only two writers can collide. Saved in the file.
    db.exec("PRAGMA journal_mode = WAL");

    if (applied === known) {
      return;
    }

    // An existing database is copied first, so a migration that goes wrong can be undone by hand.
    if (applied > 0) {
      backUp(db, `${path}.${applied}.bak`);
    }

    // Applies every missing migration in one transaction, recording each in MIGRATIONS_TABLE.
    migrate(drizzle({ client: db }), { migrationsFolder: MIGRATIONS_FOLDER });
  } finally {
    db.close();
  }
}

type MigrationCounts = { applied: number; known: number };

/** How many migrations the database has had, and how many this Protege knows. History is linear,
 *  so comparing counts tells whether it's behind, current or ahead. */
function countMigrations(db: DatabaseSync): MigrationCounts {
  const known = readMigrationFiles({ migrationsFolder: MIGRATIONS_FOLDER }).length;
  const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(MIGRATIONS_TABLE);

  if (!table) {
    return { applied: 0, known };
  }

  const { count } = db.prepare(`SELECT count(*) AS count FROM ${MIGRATIONS_TABLE}`).get() as { count: number };
  return { applied: count, known };
}

/** A consistent copy made by SQLite, safe even while another process writes. Replaces a leftover
 *  from an attempt that failed, which can't hold newer data: Protege doesn't run on an outdated database. */
function backUp(db: DatabaseSync, path: string): void {
  rmSync(path, { force: true });
  db.prepare("VACUUM INTO ?").run(path);
}
