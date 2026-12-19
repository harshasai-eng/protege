import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { RunEndReason, Json, Mode, SessionOutcome, RunStopReason, Task, ToolError } from "../protocol/index.ts";

const DATABASE_FILE = "protege.db";
const SCHEMA_VERSION = 1;

// SQLite's extended error codes, on the errcode property of thrown errors.
const SQLITE_CONSTRAINT_UNIQUE = 2067;

const SCHEMA = `
  CREATE TABLE domains (
    domain_id INTEGER PRIMARY KEY,
    name TEXT NOT NULL UNIQUE COLLATE NOCASE,
    created_at TEXT NOT NULL
  );

  CREATE TABLE sessions (
    session_id TEXT PRIMARY KEY,
    domain_id INTEGER NOT NULL REFERENCES domains,
    workspace_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    parent_session_id TEXT,
    parent_call_item_id INTEGER,
    created_at TEXT NOT NULL,
    last_active_at TEXT NOT NULL,
    title TEXT NOT NULL,
    mode TEXT NOT NULL,
    tasks TEXT NOT NULL,
    prompt TEXT NOT NULL,
    closed_at TEXT,
    outcome TEXT
  );

  CREATE TABLE runs (
    session_id TEXT NOT NULL REFERENCES sessions,
    run_index INTEGER NOT NULL,
    started_at TEXT NOT NULL,
    ended_at TEXT,
    end_reason TEXT,
    PRIMARY KEY (session_id, run_index)
  );

  CREATE TABLE items (
    item_id INTEGER PRIMARY KEY,
    session_id TEXT NOT NULL,
    run_index INTEGER NOT NULL,
    turn_index INTEGER NOT NULL,
    kind TEXT NOT NULL,
    call_item_id INTEGER,
    content TEXT,
    metadata TEXT,
    provider_item TEXT,
    created_at TEXT NOT NULL,
    FOREIGN KEY (session_id, run_index) REFERENCES runs
  );
`;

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

  let version: number;

  try {
    // Read-only, so a check never creates or changes anything.
    const db = new DatabaseSync(path, { readOnly: true });

    try {
      version = (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
    } finally {
      db.close();
    }
  } catch (error) {
    return `Can't read the database at ${path}: ${error instanceof Error ? error.message : String(error)}`;
  }

  if (version > SCHEMA_VERSION) {
    return "The database was made by a newer Protege. Update Protege.";
  }

  if (version < SCHEMA_VERSION) {
    return `The database needs updating. ${RUN_INSTALLER}`;
  }

  return null;
}

/** Creates the database, or backs it up and updates it.
 *  Fails with the problem line, changing nothing, if a newer Protege made it */
export async function prepareDatabase(home: string): Promise<void> {
  const db = new DatabaseSync(join(home, DATABASE_FILE));

  try {
    const { user_version: version } = db.prepare("PRAGMA user_version").get() as { user_version: number };

    if (version > SCHEMA_VERSION) {
      throw new Error("The database was made by a newer Protege; update Protege");
    }

    if (version === 0) {
      transaction(db, () => {
        db.exec(SCHEMA);
        db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
      });
    }
  } finally {
    db.close();
  }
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

/** Writes one error to logs/error.log. Never fails; writes nothing if the home folder is missing */
export async function logError(home: string, error: unknown, where?: string): Promise<void> { throw new Error("not built yet"); }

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

  /** Any saved session, closed ones and sub-agents included (the caller checks); none = no such id */
  getSession(id: string): Promise<SessionRow | null>;

  /** Saves what changed. Only for a saved session: before its first run, pass them in beginRun's newSession */
  updateSession(id: string, changes: SessionChanges): Promise<void>;

  closeSession(id: string, outcome: SessionResult): Promise<void>;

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


  listItems(sessionId: string): Promise<StoredItem[]>;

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
  closedAt: string | null;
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
  | { kind: "added_tools"; content: { tools: ToolDefinition[] }; metadata: null }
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
  private readonly db: DatabaseSync;
  private readonly home: string;

  constructor(db: DatabaseSync, home: string) {
    this.db = db;
    this.home = home;
  }

  async createDomain(name: string): Promise<boolean> {
    try {
      this.db.prepare("INSERT INTO domains (name, created_at) VALUES (?, ?)").run(name, now());
      return true;
    } catch (error) {
      if (sqliteCode(error) === SQLITE_CONSTRAINT_UNIQUE) {
        return false;
      }
      throw error;
    }
  }

  async listDomains(): Promise<DomainRow[]> {
    // A domain is used when one of its sessions is active; one never used counts from its creation.
    const rows = this.db
      .prepare(
        `SELECT d.domain_id, d.name FROM domains d
         LEFT JOIN sessions s ON s.domain_id = d.domain_id
         GROUP BY d.domain_id
         ORDER BY MAX(d.created_at, COALESCE(MAX(s.last_active_at), '')) DESC, d.domain_id DESC`,
      )
      .all() as { domain_id: number; name: string }[];

    return rows.map((row) => ({ id: row.domain_id, name: row.name }));
  }

  async findDomain(name: string): Promise<DomainRow | null> {
    // The column's NOCASE collation makes this comparison ignore case.
    const row = this.db.prepare("SELECT domain_id, name FROM domains WHERE name = ?").get(name) as
      | { domain_id: number; name: string }
      | undefined;

    return row ? { id: row.domain_id, name: row.name } : null;
  }

  async beginRun(start: RunStart): Promise<{ runIndex: number; message: StoredItem }> {
    const { sessionId, newSession, message } = start;

    if (newSession && newSession.id !== sessionId) {
      throw new Error("newSession.id must match sessionId");
    }

    const createdAt = now();

    // Synchronous from BEGIN to COMMIT: nothing else can run in between.
    return transaction(this.db, () => {
      if (newSession) {
        this.db
          .prepare(
            `INSERT INTO sessions (session_id, domain_id, workspace_id, kind, parent_session_id,
               parent_call_item_id, created_at, last_active_at, title, mode, tasks, prompt)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            newSession.id,
            newSession.domainId,
            newSession.workspaceId,
            newSession.kind,
            newSession.parent?.sessionId ?? null,
            newSession.parent?.callItemId ?? null,
            createdAt,
            createdAt,
            newSession.title,
            newSession.mode,
            JSON.stringify([]),
            JSON.stringify(newSession.prompt),
          );
      } else {
        this.db
          .prepare("UPDATE sessions SET last_active_at = ? WHERE session_id = ?")
          .run(createdAt, sessionId);
      }

      const { runIndex } = this.db
        .prepare("SELECT COALESCE(MAX(run_index), 0) + 1 AS runIndex FROM runs WHERE session_id = ?")
        .get(sessionId) as { runIndex: number };

      // Fails on the foreign key if the session was never saved.
      this.db
        .prepare("INSERT INTO runs (session_id, run_index, started_at) VALUES (?, ?, ?)")
        .run(sessionId, runIndex, createdAt);

      return { runIndex, message: insertItem(this.db, sessionId, runIndex, message, createdAt) };
    });
  }

  async endRun(end: RunEnd): Promise<StoredItem[]> {
    const { sessionId, runIndex, endReason, items } = end;
    const endedAt = now();

    return transaction(this.db, () => {
      // Only a run that is still going can end; ended_at IS NULL makes a second end change nothing.
      const ended = this.db
        .prepare(
          `UPDATE runs SET ended_at = ?, end_reason = ?
           WHERE session_id = ? AND run_index = ? AND ended_at IS NULL`,
        )
        .run(endedAt, endReason, sessionId, runIndex);

      if (ended.changes === 0) {
        throw new Error(`Run ${runIndex} of session ${sessionId} isn't going`);
      }

      this.db
        .prepare("UPDATE sessions SET last_active_at = ? WHERE session_id = ?")
        .run(endedAt, sessionId);

      return items.map((item) => insertItem(this.db, sessionId, runIndex, item, endedAt));
    });
  }  

  async updateSession(id: string, changes: SessionChanges): Promise<void> {
    // A change left out is NULL here, so COALESCE keeps the saved value.
    const updated = this.db
      .prepare(
        `UPDATE sessions SET mode = COALESCE(?, mode), tasks = COALESCE(?, tasks), prompt = COALESCE(?, prompt)
         WHERE session_id = ?`,
      )
      .run(changes.mode ?? null, toJson(changes.tasks), toJson(changes.prompt), id);

    if (updated.changes === 0) {
      throw new Error(`No session ${id}`);
    }
  }

  async addItems(sessionId: string, runIndex: number, items: NewItem[]): Promise<StoredItem[]> {
    const createdAt = now();

    return transaction(this.db, () => {
      const run = this.db
        .prepare("SELECT ended_at FROM runs WHERE session_id = ? AND run_index = ?")
        .get(sessionId, runIndex) as { ended_at: string | null } | undefined;

      // An ended run's history is final.
      if (!run || run.ended_at !== null) {
        throw new Error(`Run ${runIndex} of session ${sessionId} isn't going`);
      }

      return items.map((item) => insertItem(this.db, sessionId, runIndex, item, createdAt));
    });
  }

  async listItems(sessionId: string): Promise<StoredItem[]> {
    const rows = this.db
      .prepare("SELECT * FROM items WHERE session_id = ? ORDER BY item_id")
      .all(sessionId) as ItemRow[];

    return rows.map(toStoredItem);
  }

  close(): void {
    this.db.close();
  }

  async listOpenSessions(workspaceId: string): Promise<SessionListRow[]> { throw new Error("not built yet"); }
  async holdSession(id: string): Promise<boolean> { throw new Error("not built yet"); }
  async getSession(id: string): Promise<SessionRow | null> { throw new Error("not built yet"); }
  async closeSession(id: string, outcome: SessionResult): Promise<void> { throw new Error("not built yet"); }
  async releaseSession(id: string): Promise<void> { throw new Error("not built yet"); }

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

/** An items row as SQLite returns it; JSON columns are still text. */
type ItemRow = {
  item_id: number;
  session_id: string;
  run_index: number;
  turn_index: number;
  kind: ItemKind;
  call_item_id: number | null;
  content: string | null;
  metadata: string | null;
  provider_item: string | null;
  created_at: string;
};

function insertItem(
  db: DatabaseSync,
  sessionId: string,
  runIndex: number,
  item: NewItem,
  createdAt: string,
): StoredItem {
  const row = db
    .prepare(
      `INSERT INTO items (session_id, run_index, turn_index, kind, call_item_id,
         content, metadata, provider_item, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       RETURNING *`,
    )
    .get(
      sessionId,
      runIndex,
      item.turnIndex,
      item.kind,
      item.kind === "tool_output" ? item.callItemId : null,
      toJson(item.content),
      toJson(item.metadata),
      toJson(item.providerItem),
      createdAt,
    ) as ItemRow;

  return toStoredItem(row);
}

function toStoredItem(row: ItemRow): StoredItem {
  // Storage trusts rows it wrote itself, so the cast restores the union SQL can't express.
  return {
    itemId: row.item_id,
    runIndex: row.run_index,
    turnIndex: row.turn_index,
    createdAt: row.created_at,
    kind: row.kind,
    ...(row.call_item_id !== null && { callItemId: row.call_item_id }),
    content: fromJson(row.content),
    metadata: fromJson(row.metadata),
    providerItem: fromJson(row.provider_item),
  } as StoredItem;
}

/** Runs fn between BEGIN and COMMIT; any error rolls everything back. fn must not await. */
function transaction<T>(db: DatabaseSync, fn: () => T): T {
  // IMMEDIATE takes the write lock now, so another writer can't slip in halfway.
  db.exec("BEGIN IMMEDIATE");

  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

/** Absent payloads are SQL NULL. */
function toJson(value: unknown): string | null {
  return value == null ? null : JSON.stringify(value);
}

function fromJson(text: string | null): unknown {
  return text === null ? null : JSON.parse(text);
}

function sqliteCode(error: unknown): number | undefined {
  return (error as { errcode?: number }).errcode;
}

function now(): string {
  return new Date().toISOString();
}

/** The database stayed busy after storage's own retries */
export class StorageBusyError extends Error {
  override name = "StorageBusyError";
}
