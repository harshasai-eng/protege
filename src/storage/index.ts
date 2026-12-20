import { randomUUID } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { appendFile, chmod, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { and, desc, eq, gte, inArray, isNull, sql } from "drizzle-orm";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { drizzle, type NodeSQLiteDatabase } from "drizzle-orm/node-sqlite";
import { migrate } from "drizzle-orm/node-sqlite/migrator";
import type { RunEndReason, Json, Mode, SessionOutcome, RunStopReason, Task, ToolError } from "../protocol/index.ts";
import { translateBusy } from "./busy.ts";
import { domains, holds, items, runs, sessions } from "./schema.ts";

const DATABASE_FILE = "protege.db";

/** The SQL that drizzle-kit generated from schema.ts, one folder per migration. */
const MIGRATIONS_FOLDER = join(import.meta.dirname, "migrations");

/** Where Drizzle's migrator records the migrations it has applied. */
const MIGRATIONS_TABLE = "__drizzle_migrations";

const NEWER_DATABASE = "The database was made by a newer Protege. Update Protege.";

const RUN_INSTALLER = "Run npm run installer.";

/** A problem line if the home folder is missing or not private (Mac and Linux); none = fine */
export async function checkHome(home: string): Promise<string | null> {
  let mode: number;

  try {
    const info = await stat(home);

    if (!info.isDirectory()) {
      return `${home} isn't a folder. Move it aside, then ${RUN_INSTALLER.toLowerCase()}`;
    }

    mode = info.mode;
  } catch {
    return `The home folder ${home} is missing. ${RUN_INSTALLER}`;
  }

  // Sessions and the API key live here, so only the owner may read it. Windows has no such bits.
  if (process.platform !== "win32" && (mode & 0o077) !== 0) {
    return `The home folder ${home} can be read by other users. ${RUN_INSTALLER}`;
  }

  return null;
}

/** Creates the home folder if missing and makes it private (Mac and Linux). Safe to repeat */
export async function prepareHome(home: string): Promise<void> {
  await mkdir(home, { recursive: true, mode: 0o700 });

  // mkdir's mode applies only to a folder it creates.
  if (process.platform !== "win32") {
    await chmod(home, 0o700);
  }
}

/** After prepareHome, returns false if another installer holds this home’s lock. */
export async function holdInstallLock(home: string): Promise<boolean> { throw new Error("not built yet"); }

/** A problem line if the database is missing, needs updating, or was made by a newer Protege;
 *  none = fine */
export async function checkDatabase(home: string): Promise<string | null> {
  const path = join(home, DATABASE_FILE);

  if (!existsSync(path)) {
    return `The database is missing. ${RUN_INSTALLER}`;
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
    return `The database needs updating. ${RUN_INSTALLER}`;
  }

  return null;
}

/** Creates the database, or backs it up and updates it.
 *  Fails with the problem line, changing nothing, if a newer Protege made it */
export async function prepareDatabase(home: string): Promise<void> {
  const path = join(home, DATABASE_FILE);
  // timeout: wait up to 5 s for another connection's write lock instead of failing at once.
  const db = new DatabaseSync(path, { timeout: 5000 });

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

/** Releases the installer lock for this home. Never fails. */
export async function releaseInstallLock(home: string): Promise<void> { throw new Error("not built yet"); }

/** Opens the database; call only after checkDatabase found no problem. Never creates or updates it */
export async function openStorage(home: string): Promise<Storage> {
  const path = join(home, DATABASE_FILE);

  // DatabaseSync creates a missing file; only prepareDatabase may do that.
  if (!existsSync(path)) {
    throw new Error(`No database at ${path}`);
  }

  // timeout: wait up to 5 s for another connection's write lock instead of failing at once.
  const db = new DatabaseSync(path, { enableForeignKeyConstraints: true, timeout: 5000 });
  return new SqliteStorage(db, home);
}

const ERROR_LOG = join("logs", "error.log");

/** Past this size the log moves to error.log.1, replacing the one there, so the two never take much more than twice this. */
const MAX_LOG_BYTES = 1_000_000;

/** Writes one error to logs/error.log. Never fails; writes nothing if the home folder is missing */
export async function logError(home: string, error: unknown, where?: string): Promise<void> {
  try {
    // mkdir below would recreate a home folder that's gone.
    if (!existsSync(home)) {
      return;
    }

    const path = join(home, ERROR_LOG);
    await mkdir(join(home, "logs"), { recursive: true, mode: 0o700 });

    const size = await stat(path).then(
      (info) => info.size,
      () => 0,
    );

    if (size > MAX_LOG_BYTES) {
      await rename(path, `${path}.1`);
    }

    await appendFile(path, errorEntry(error, where), { mode: 0o600 });
  } catch {
    // Logging must never be the reason something else fails.
  }
}

/** How many wrapped errors an entry follows; a cause that points back at an earlier one would loop forever. */
const MAX_CAUSES = 5;

/** The time and where, then the error's stack and each error it wraps, indented under it. */
function errorEntry(error: unknown, where?: string): string {
  const lines = [`${new Date().toISOString()}${where ? ` ${where}` : ""}`];
  let current: unknown = error;

  for (let depth = 0; current !== undefined && depth <= MAX_CAUSES; depth++) {
    const text = current instanceof Error ? (current.stack ?? `${current.name}: ${current.message}`) : String(current);
    const labelled = depth === 0 ? text : `Caused by: ${text}`;
    lines.push(...labelled.split("\n").map((line) => `  ${line}`));
    current = current instanceof Error ? current.cause : undefined;
  }

  return `${lines.join("\n")}\n\n`;
}

export interface Storage {

  /** Every domain, most recently used (or created) first */
  listDomains(): Promise<DomainRow[]>;

  /** Saves a new domain; false = the name is taken (ignoring case) */
  createDomain(name: string): Promise<boolean>;

  findDomain(name: string): Promise<DomainRow | null>;

  /** This workspace's open interactive sessions, most recently active first */
  listOpenSessions(workspaceId: string): Promise<SessionListRow[]>;

  /** Holds the session; false = already held (in_use), by anyone.
   *  Call before saving, reading or repairing a session */
  holdSession(id: string): Promise<boolean>;

  /** Any saved session, finished ones and sub-agents included (the caller checks); none = no such id */
  getSession(id: string): Promise<SessionRow | null>;

  /** Saves what changed. Only for a saved session: before its first run, pass them in beginRun's newSession */
  updateSession(id: string, changes: SessionChanges): Promise<void>;

  /** Records how an open session went and finishes it; fails if it isn't open */
  finishSession(id: string, result: SessionResult): Promise<void>;

  /** Lets go of the session. Never fails; does nothing if this client doesn't hold it */
  releaseSession(id: string): Promise<void>;

  /** Starts a run: saves the session (first run only), the run and your message, together.
   *  Returns the run's number and the saved message */
  beginRun(start: RunStart): Promise<{ runIndex: number; message: StoredItem }>;

  /** Ends a run: saves its last items and how it ended, together.
   *  Returns the saved items (send them live, or add them to what resume loaded) */
  endRun(end: RunEnd): Promise<StoredItem[]>;

  /** Saves items to a run that's going, in order, together; returns them with their ids */
  addItems(sessionId: string, runIndex: number, items: NewItem[]): Promise<StoredItem[]>;

  /** What a live session needs: after the latest compaction, the items it kept, the compaction and everything
   *  since; without one, every item. In history order. Older items stay saved but aren't read */
  listItemsSinceCompaction(sessionId: string): Promise<StoredItem[]>;

  /** Saves one call's file and returns its name. ext: without the dot ("txt", "png").
   *  Saving again replaces it */
  saveArtifact(sessionId: string, callItemId: number, ext: string, bytes: Uint8Array): Promise<string>;

  /** A saved artifact's bytes; none = no such artifact, or not an artifact name */
  readArtifact(sessionId: string, name: string): Promise<Uint8Array | null>;

  /** Closes the database. Call once, when done with this storage */
  close(): void;
}

export type DomainRow = { id: number; name: string };

/** data is base64, so an image can be saved inside an item. */
export type Image = { mediaType: string; data: string };

export type SessionKind = "interactive" | "worker" | "subagent";

export type SessionPrompt = { protegeVersion: string; instructions: string; tools: ToolDefinition[] };

export type ToolDefinition = { name: string; description: string; parameters: Json };

export type SessionResult = { outcome: SessionOutcome; note: string | null };

export type ParentToolCall = { sessionId: string; callItemId: number };

/** The session as first saved, by beginRun. Tasks start empty */
export type NewSession = {
  id: string;
  domainId: number;
  workspaceId: string;
  kind: SessionKind;
  parent: ParentToolCall | null;
  title: string;
  mode: Mode;
  prompt: SessionPrompt;
};

export type SessionRow = {
  id: string;
  domain: DomainRow;
  workspaceId: string;
  kind: SessionKind;
  parent: ParentToolCall | null;
  createdAt: string;
  lastActiveAt: string;
  title: string;
  mode: Mode;
  tasks: Task[];
  prompt: SessionPrompt;
  finishedAt: string | null;
  outcome: SessionResult | null;
  unfinishedRun: number | null;
};

export type SessionListRow = { id: string; domain: DomainRow; lastActiveAt: string; title: string };

export type SessionChanges = { mode?: Mode; tasks?: Task[]; prompt?: SessionPrompt };

export type RunStart = {
  sessionId: string;
  newSession?: NewSession;
  message: NewItem;
};

export type RunEnd = {
  sessionId: string;
  runIndex: number;
  endReason: RunEndReason;
  items: NewItem[];
};

// Only the originating adapter interprets data.
export type ProviderItem = { api: string; data: unknown };

export type ItemBody =
  | { kind: "user"; content: { text: string }; metadata: null }
  | { kind: "assistant"; content: { text: string }; metadata: ResponseMetadata }
  | { kind: "reasoning"; content: null; metadata: ResponseMetadata }
  | { kind: "tool_call"; content: { name: string; arguments: string }; metadata: { title: string; responseInfo: ModelResponseInfo | null } }
  | { kind: "tool_output"; callItemId: number; content: { output: string; artifact?: { name: string; mediaType: string }; image?: Image }; metadata: { error: ToolError } | null }
  | { kind: "web_search"; content: null; metadata: ResponseMetadata }
  | { kind: "stopped"; content: { text: string }; metadata: { endReason: RunStopReason } }
  | { kind: "compaction"; content: { summary: string }; metadata: { keep: number[]; responseInfo: ModelResponseInfo; trigger: ContextShrinkTrigger; estimateBefore: number } }
  | { kind: "reminder"; content: { text: string }; metadata: { mode: Mode; tasks: Task[] } }
  | { kind: "knowledge"; content: { text: string }; metadata: { summary: string } }
  | { kind: "clear"; content: { text: string }; metadata: { cleared: number[]; trigger: ContextShrinkTrigger; estimateBefore: number } }
  | { kind: "added_tools"; content: { tools: ToolDefinition[] }; metadata: { summary: string } }
  | { kind: "other"; content: null; metadata: ResponseMetadata };

export type NewItem = ItemBody & {
  turnIndex: number;
  providerItem: ProviderItem | null;
};

export type StoredItem = NewItem & {
  itemId: number;
  runIndex: number;
  createdAt: string;
};

export type ItemKind = ItemBody["kind"];

// Only the first item of a response carries usage.
type ResponseMetadata = { responseInfo: ModelResponseInfo } | null;

/** Which model answered and how many tokens it used, in Protege's terms; each provider converts its own.
 *  tokens is null when the provider reported none; within it, only cached may be null (never 0 for unreported) */
export type ModelResponseInfo = {
  model: string;
  tokens: {
    input: number;
    output: number;
    cached: number | null;
  } | null;
};

/** Why a clear or compaction ran */
export type ContextShrinkTrigger =
  | "near_limit"
  | "cache_cold";

class SqliteStorage implements Storage {
  private readonly sqlite: DatabaseSync;
  private readonly db: NodeSQLiteDatabase;
  private readonly home: string;
  /** Who this connection is in the holds table: its rows are the only ones it may release. */
  private readonly holder = randomUUID();

  constructor(sqlite: DatabaseSync, home: string) {
    this.sqlite = sqlite;
    this.db = drizzle({ client: sqlite });
    this.home = home;
  }

  async createDomain(name: string): Promise<boolean> {
    return translateBusy(() => {
      // A name taken ignoring case hits the unique index, and nothing is inserted.
      const inserted = this.db.insert(domains).values({ name, createdAt: now() }).onConflictDoNothing().run();
      return inserted.changes > 0;
    });
  }

  async listDomains(): Promise<DomainRow[]> {
    return translateBusy(() => {
      // A domain is used when one of its sessions is active; one never used counts from its creation.
      const lastUsed = sql`max(${domains.createdAt}, coalesce(max(${sessions.lastActiveAt}), ''))`;

      return this.db
        .select({ id: domains.domainId, name: domains.name })
        .from(domains)
        .leftJoin(sessions, eq(sessions.domainId, domains.domainId))
        .groupBy(domains.domainId)
        .orderBy(desc(lastUsed), desc(domains.domainId))
        .all();
    });
  }

  async findDomain(name: string): Promise<DomainRow | null> {
    return translateBusy(() => {
      const row = this.db
        .select({ id: domains.domainId, name: domains.name })
        .from(domains)
        .where(sql`${domains.name} = ${name} COLLATE NOCASE`)
        .get();

      return row ?? null;
    });
  }

  async beginRun(start: RunStart): Promise<{ runIndex: number; message: StoredItem }> {
    return translateBusy(() => {
      const { sessionId, newSession, message } = start;

      if (newSession && newSession.id !== sessionId) {
        throw new Error("newSession.id must match sessionId");
      }

      const createdAt = now();

      // Synchronous from BEGIN to COMMIT: nothing else can run in between.
      return this.db.transaction(
        (tx) => {
          if (newSession) {
            tx.insert(sessions)
              .values({
                sessionId: newSession.id,
                domainId: newSession.domainId,
                workspaceId: newSession.workspaceId,
                kind: newSession.kind,
                parentSessionId: newSession.parent?.sessionId ?? null,
                parentCallItemId: newSession.parent?.callItemId ?? null,
                createdAt,
                lastActiveAt: createdAt,
                title: newSession.title,
                mode: newSession.mode,
                tasks: [],
                prompt: newSession.prompt,
              })
              .run();
          } else {
            tx.update(sessions).set({ lastActiveAt: createdAt }).where(eq(sessions.sessionId, sessionId)).run();
          }

          // A raw SQL value comes back as a BigInt; mapWith turns it into a number like the typed columns.
          const next = tx
            .select({ runIndex: sql<number>`coalesce(max(${runs.runIndex}), 0) + 1`.mapWith(Number) })
            .from(runs)
            .where(eq(runs.sessionId, sessionId))
            .get();
          const runIndex = next?.runIndex ?? 1;

          // An engine holds the sessions it hands out from the moment they exist. A sub-agent
          // lives inside its parent's run, so the parent's hold covers it.
          if (newSession && newSession.kind !== "subagent") {
            tx.insert(holds).values(this.holdRow(sessionId)).run();
          }

          // Fails on the foreign key if the session was never saved.
          tx.insert(runs).values({ sessionId, runIndex, startedAt: createdAt }).run();

          return { runIndex, message: insertItem(tx, sessionId, runIndex, message, createdAt) };
        },
        { behavior: "immediate" },
      );
    });
  }

  async endRun(end: RunEnd): Promise<StoredItem[]> {
    return translateBusy(() => {
      const { sessionId, runIndex, endReason, items: endItems } = end;
      const endedAt = now();

      return this.db.transaction(
        (tx) => {
          // Only a run that is still going can end; endedAt IS NULL makes a second end change nothing.
          const ended = tx
            .update(runs)
            .set({ endedAt, endReason })
            .where(and(eq(runs.sessionId, sessionId), eq(runs.runIndex, runIndex), isNull(runs.endedAt)))
            .run();

          if (ended.changes === 0) {
            throw new Error(`Run ${runIndex} of session ${sessionId} isn't going`);
          }

          tx.update(sessions).set({ lastActiveAt: endedAt }).where(eq(sessions.sessionId, sessionId)).run();

          return endItems.map((item) => insertItem(tx, sessionId, runIndex, item, endedAt));
        },
        { behavior: "immediate" },
      );
    });
  }

  async updateSession(id: string, changes: SessionChanges): Promise<void> {
    return translateBusy(() => {
      // Only the fields given are set; the rest keep their saved values.
      const set = {
        ...(changes.mode !== undefined && { mode: changes.mode }),
        ...(changes.tasks !== undefined && { tasks: changes.tasks }),
        ...(changes.prompt !== undefined && { prompt: changes.prompt }),
      };

      if (Object.keys(set).length === 0) {
        return;
      }

      const updated = this.db.update(sessions).set(set).where(eq(sessions.sessionId, id)).run();

      if (updated.changes === 0) {
        throw new Error(`No session ${id}`);
      }
    });
  }

  async addItems(sessionId: string, runIndex: number, newItems: NewItem[]): Promise<StoredItem[]> {
    return translateBusy(() => {
      const createdAt = now();

      return this.db.transaction(
        (tx) => {
          const run = tx
            .select({ endedAt: runs.endedAt })
            .from(runs)
            .where(and(eq(runs.sessionId, sessionId), eq(runs.runIndex, runIndex)))
            .get();

          // An ended run's history is final.
          if (!run || run.endedAt !== null) {
            throw new Error(`Run ${runIndex} of session ${sessionId} isn't going`);
          }

          return newItems.map((item) => insertItem(tx, sessionId, runIndex, item, createdAt));
        },
        { behavior: "immediate" },
      );
    });
  }

  async listOpenSessions(workspaceId: string): Promise<SessionListRow[]> {
    return translateBusy(() => {
      const rows = this.db
        .select({
          id: sessions.sessionId,
          domainId: domains.domainId,
          domainName: domains.name,
          lastActiveAt: sessions.lastActiveAt,
          title: sessions.title,
        })
        .from(sessions)
        .innerJoin(domains, eq(domains.domainId, sessions.domainId))
        .where(and(eq(sessions.workspaceId, workspaceId), eq(sessions.kind, "interactive"), isNull(sessions.finishedAt)))
        .orderBy(desc(sessions.lastActiveAt), desc(sessions.createdAt))
        .all();

      return rows.map(({ domainId, domainName, ...row }) => ({ ...row, domain: { id: domainId, name: domainName } }));
    });
  }

  async getSession(id: string): Promise<SessionRow | null> {
    return translateBusy(() => {
      const row = this.db
        .select({ session: sessions, domain: { id: domains.domainId, name: domains.name } })
        .from(sessions)
        .innerJoin(domains, eq(domains.domainId, sessions.domainId))
        .where(eq(sessions.sessionId, id))
        .get();

      if (!row) {
        return null;
      }

      // At most one run is going at a time; one with no end was left by a crash or Ctrl-C.
      const unfinished = this.db
        .select({ runIndex: runs.runIndex })
        .from(runs)
        .where(and(eq(runs.sessionId, id), isNull(runs.endedAt)))
        .get();

      const { session, domain } = row;

      return {
        id: session.sessionId,
        domain,
        workspaceId: session.workspaceId,
        kind: session.kind,
        parent:
          session.parentSessionId !== null && session.parentCallItemId !== null
            ? { sessionId: session.parentSessionId, callItemId: session.parentCallItemId }
            : null,
        createdAt: session.createdAt,
        lastActiveAt: session.lastActiveAt,
        title: session.title,
        mode: session.mode,
        tasks: session.tasks,
        prompt: session.prompt,
        finishedAt: session.finishedAt,
        outcome: session.outcome,
        unfinishedRun: unfinished?.runIndex ?? null,
      };
    });
  }

  async listItemsSinceCompaction(sessionId: string): Promise<StoredItem[]> {
    return translateBusy(() => {
      // Each read uses the items_session index or the primary key; one query with OR would read the whole session.
      const ofSession = eq(items.sessionId, sessionId);
      const latest = this.db
        .select({ itemId: items.itemId, metadata: items.metadata })
        .from(items)
        .where(and(ofSession, eq(items.kind, "compaction")))
        .orderBy(desc(items.itemId))
        .get();

      if (!latest) {
        return this.db.select().from(items).where(ofSession).orderBy(items.itemId).all().map(toStoredItem);
      }

      // What it kept is older than the compaction, so it comes first.
      const { keep } = latest.metadata as { keep: number[] };
      const kept = keep.length > 0 ? this.db.select().from(items).where(and(ofSession, inArray(items.itemId, keep))).orderBy(items.itemId).all() : [];
      const since = this.db.select().from(items).where(and(ofSession, gte(items.itemId, latest.itemId))).orderBy(items.itemId).all();

      return [...kept, ...since].map(toStoredItem);
    });
  }

  async finishSession(id: string, result: SessionResult): Promise<void> {
    return translateBusy(() => {
      // Only an open session can finish; finishedAt IS NULL makes a second finish change nothing.
      const finished = this.db
        .update(sessions)
        .set({ finishedAt: now(), outcome: result })
        .where(and(eq(sessions.sessionId, id), isNull(sessions.finishedAt)))
        .run();

      if (finished.changes === 0) {
        throw new Error(`Session ${id} isn't open`);
      }
    });
  }

  async holdSession(id: string): Promise<boolean> {
    return translateBusy(() => {
      // Read and write under one write lock, so two processes can't both take over a dead holder.
      return this.db.transaction(
        (tx) => {
          const held = tx.select({ pid: holds.pid }).from(holds).where(eq(holds.sessionId, id)).get();

          if (held && processIsAlive(held.pid)) {
            return false;
          }

          // Free, or its holder's process is gone: a crash or Ctrl-C left the row behind.
          const row = this.holdRow(id);
          tx.insert(holds).values(row).onConflictDoUpdate({ target: holds.sessionId, set: row }).run();
          return true;
        },
        { behavior: "immediate" },
      );
    });
  }

  async releaseSession(id: string): Promise<void> {
    try {
      // Only this connection's own hold: releasing another's would let two engines in.
      this.db.delete(holds).where(and(eq(holds.sessionId, id), eq(holds.holder, this.holder))).run();
    } catch (error) {
      // Release runs while cleaning up, so it never throws. A row left behind is harmless: once
      // this process ends, the next holdSession sees its holder is gone and takes it over.
      void logError(this.home, error, `release ${id}`);
    }
  }

  private holdRow(sessionId: string) {
    return { sessionId, holder: this.holder, pid: process.pid, heldAt: now() };
  }

  close(): void {
    this.sqlite.close();
  }


  async saveArtifact(sessionId: string, callItemId: number, ext: string, bytes: Uint8Array): Promise<string> {
    const name = artifactName(callItemId, ext);
    const folder = join(this.home, ARTIFACTS_FOLDER, sessionId);
    const temp = join(folder, `.${name}.${randomUUID()}`);

    await mkdir(folder, { recursive: true });

    // Written beside its final name, then renamed, so a reader never sees half a file.
    try {
      await writeFile(temp, bytes);
      await rename(temp, join(folder, name));
    } catch (error) {
      await rm(temp, { force: true });
      throw error;
    }

    return name;
  }

  async readArtifact(sessionId: string, name: string): Promise<Uint8Array | null> {
    // The name comes from the model, so only "57.txt" shapes reach the filesystem.
    if (!ARTIFACT_NAME.test(name)) {
      return null;
    }

    try {
      return await readFile(join(this.home, ARTIFACTS_FOLDER, sessionId, name));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return null;
      }
      throw error;
    }
  }
}

const ARTIFACTS_FOLDER = "artifacts";
const ARTIFACT_NAME = /^\d+\.[a-z0-9]+$/;

/** One artifact per tool call: "57.txt" for call 57. Context uses it to point the model at the file. */
export function artifactName(callItemId: number, ext: string): string {
  const name = `${callItemId}.${ext}`;

  if (!ARTIFACT_NAME.test(name)) {
    throw new Error(`Not an artifact name: ${name}`);
  }

  return name;
}

/** The transaction a write runs in; insertItem only ever runs inside one. */
type Transaction = Parameters<Parameters<NodeSQLiteDatabase["transaction"]>[0]>[0];

type ItemRow = typeof items.$inferSelect;

function insertItem(tx: Transaction, sessionId: string, runIndex: number, item: NewItem, createdAt: string): StoredItem {
  const row = tx
    .insert(items)
    .values({
      sessionId,
      runIndex,
      turnIndex: item.turnIndex,
      kind: item.kind,
      callItemId: item.kind === "tool_output" ? item.callItemId : null,
      content: item.content,
      metadata: item.metadata,
      providerItem: item.providerItem,
      createdAt,
    })
    .returning()
    .get();

  if (!row) {
    throw new Error("The item wasn't saved");
  }

  return toStoredItem(row);
}

function toStoredItem(row: ItemRow): StoredItem {
  // Storage trusts rows it wrote itself, so the cast restores the union a column can't express.
  return {
    itemId: row.itemId,
    runIndex: row.runIndex,
    turnIndex: row.turnIndex,
    createdAt: row.createdAt,
    kind: row.kind,
    ...(row.callItemId !== null && { callItemId: row.callItemId }),
    content: row.content,
    metadata: row.metadata,
    providerItem: row.providerItem,
  } as StoredItem;
}

/** Signal 0 sends nothing; the system only checks the process exists. On one machine only: a process
 *  ID means nothing on another, and a dead holder's ID can be reused by a new process. */
function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: it exists but belongs to another user, so it's alive. ESRCH: no such process.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function now(): string {
  return new Date().toISOString();
}
