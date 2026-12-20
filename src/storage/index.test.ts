import { chmod, cp, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { drizzle } from "drizzle-orm/node-sqlite";
import { sinceCompaction } from "../context/index.ts";
import { migrate } from "drizzle-orm/node-sqlite/migrator";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  checkDatabase,
  checkHome,
  openStorage,
  prepareDatabase,
  prepareHome,
  type NewItem,
  type NewSession,
  type Storage,
  type StoredItem,
} from "./index.ts";

let home: string;
let storage: Storage;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "protege-storage-"));
  await prepareDatabase(home);
  storage = await openStorage(home);
});

afterEach(async () => {
  storage.close();
  await rm(home, { recursive: true, force: true });
});

async function newSession(id: string, domainId?: number): Promise<NewSession> {
  if (domainId === undefined) {
    await storage.createDomain("Work");
    const domain = await storage.findDomain("Work");
    if (!domain) throw new Error("domain was not saved");
    domainId = domain.id;
  }

  return {
    id,
    domainId,
    workspaceId: "/workspace",
    kind: "interactive",
    parent: null,
    title: "First chat",
    mode: "ask",
    prompt: { protegeVersion: "0.0.0", instructions: "Be helpful.", tools: [] },
  };
}

function userMessage(text: string): NewItem {
  return { kind: "user", content: { text }, metadata: null, turnIndex: 1, providerItem: null };
}

test("saves the first message with its session and run, and reads it back after reopening", async () => {
  const { runIndex, message } = await storage.beginRun({
    sessionId: "s1",
    newSession: await newSession("s1"),
    message: userMessage("Hello"),
  });

  expect(runIndex).toBe(1);
  expect(message).toMatchObject({ kind: "user", content: { text: "Hello" }, runIndex: 1, turnIndex: 1 });
  expect(message.itemId).toBeTypeOf("number");

  storage.close();
  storage = await openStorage(home);

  expect(await storage.listItemsSinceCompaction("s1")).toEqual([message]);
});

test("numbers later runs of the same session", async () => {
  const first = await storage.beginRun({
    sessionId: "s1",
    newSession: await newSession("s1"),
    message: userMessage("Hello"),
  });
  const second = await storage.beginRun({ sessionId: "s1", message: userMessage("Again") });

  expect(second.runIndex).toBe(2);
  expect(await storage.listItemsSinceCompaction("s1")).toEqual([first.message, second.message]);
});

test("saves nothing when any insert fails", async () => {
  // No domain 999, so the session insert fails its foreign key.
  await expect(
    storage.beginRun({ sessionId: "s1", newSession: await newSession("s1", 999), message: userMessage("Hello") }),
  ).rejects.toMatchObject({ cause: { message: expect.stringContaining("FOREIGN KEY") } });

  expect(await storage.listItemsSinceCompaction("s1")).toEqual([]);

  // A leftover session row would make this fail on a duplicate session id.
  const retry = await storage.beginRun({
    sessionId: "s1",
    newSession: await newSession("s1"),
    message: userMessage("Hello"),
  });
  expect(retry.runIndex).toBe(1);
});

test("never creates a database when opening", async () => {
  const empty = await mkdtemp(join(tmpdir(), "protege-storage-"));

  try {
    await expect(openStorage(empty)).rejects.toThrow("No database");
  } finally {
    await rm(empty, { recursive: true, force: true });
  }
});

test("lists domains most recently used first, counting one never used from its creation", async () => {
  vi.useFakeTimers();

  try {
    for (const [time, name] of [["2026-01-01", "Work"], ["2026-01-02", "Home"], ["2026-01-03", "Travel"]]) {
      vi.setSystemTime(new Date(`${time}T00:00:00Z`));
      await storage.createDomain(name ?? "");
    }

    // A session in the oldest domain makes it the most recently used.
    vi.setSystemTime(new Date("2026-01-04T00:00:00Z"));
    await storage.beginRun({ sessionId: "s1", newSession: await newSession("s1", 1), message: userMessage("Hi") });

    expect((await storage.listDomains()).map((domain) => domain.name)).toEqual(["Work", "Travel", "Home"]);
  } finally {
    vi.useRealTimers();
  }
});

test("domain names are unique ignoring case", async () => {
  expect(await storage.createDomain("Work")).toBe(true);
  expect(await storage.createDomain("work")).toBe(false);
  expect(await storage.findDomain("WORK")).toMatchObject({ name: "Work" });
});

test("ends a run with its last items, once", async () => {
  const { runIndex, message } = await storage.beginRun({
    sessionId: "s1",
    newSession: await newSession("s1"),
    message: userMessage("Hello"),
  });

  const reply: NewItem = {
    kind: "assistant",
    content: { text: "Hi there" },
    metadata: null,
    turnIndex: 1,
    providerItem: { api: "test", data: { id: "msg_1" } },
  };
  // A tool output keeps the id of the call it answers.
  const output: NewItem = {
    kind: "tool_output",
    callItemId: message.itemId,
    content: { output: "done" },
    metadata: null,
    turnIndex: 1,
    providerItem: null,
  };

  const saved = await storage.endRun({ sessionId: "s1", runIndex, endReason: "completed", items: [reply, output] });

  expect(saved).toEqual([
    { ...reply, itemId: expect.any(Number), runIndex: 1, createdAt: expect.any(String) },
    { ...output, itemId: expect.any(Number), runIndex: 1, createdAt: expect.any(String) },
  ]);
  expect(await storage.listItemsSinceCompaction("s1")).toEqual([message, ...saved]);

  await expect(
    storage.endRun({ sessionId: "s1", runIndex, endReason: "completed", items: [] }),
  ).rejects.toThrow("isn't going");
});

test("adds items to a run that's going, and refuses once it has ended", async () => {
  const { runIndex, message } = await storage.beginRun({
    sessionId: "s1",
    newSession: await newSession("s1"),
    message: userMessage("Hello"),
  });

  const added = await storage.addItems("s1", runIndex, [
    { kind: "assistant", content: { text: "Hi" }, metadata: null, turnIndex: 1, providerItem: null },
  ]);

  expect(added).toMatchObject([{ kind: "assistant", runIndex, turnIndex: 1 }]);
  expect(await storage.listItemsSinceCompaction("s1")).toEqual([message, ...added]);

  await storage.endRun({ sessionId: "s1", runIndex, endReason: "completed", items: [] });

  await expect(storage.addItems("s1", runIndex, [userMessage("Late")])).rejects.toThrow("isn't going");
  expect(await storage.listItemsSinceCompaction("s1")).toEqual([message, ...added]);
});
test("saves an artifact by call, replaces it on a second save, and reads it back", async () => {
  const name = await storage.saveArtifact("s1", 57, "txt", new TextEncoder().encode("first"));
  expect(name).toBe("57.txt");

  await storage.saveArtifact("s1", 57, "txt", new TextEncoder().encode("second"));

  const bytes = await storage.readArtifact("s1", "57.txt");
  expect(new TextDecoder().decode(bytes ?? new Uint8Array())).toBe("second");
  expect(await readdir(join(home, "artifacts", "s1"))).toEqual(["57.txt"]);
});

test("reads nothing for a missing artifact or a name that isn't one", async () => {
  await storage.saveArtifact("s1", 57, "txt", new TextEncoder().encode("output"));

  expect(await storage.readArtifact("s1", "58.txt")).toBeNull();
  expect(await storage.readArtifact("s2", "57.txt")).toBeNull();
  expect(await storage.readArtifact("s1", "../../protege.db")).toBeNull();
  expect(await storage.readArtifact("s1", "57.txt/..")).toBeNull();
});

test("updates only the session fields it's given", async () => {
  await storage.beginRun({ sessionId: "s1", newSession: await newSession("s1"), message: userMessage("Hello") });
  const tasks = [{ task: "Draft", status: "in_progress" as const }];

  await storage.updateSession("s1", { tasks });
  await storage.updateSession("s1", { mode: "auto" });

  const db = new DatabaseSync(join(home, "protege.db"));
  const row = db.prepare("SELECT mode, tasks, prompt FROM sessions WHERE session_id = ?").get("s1");
  db.close();

  expect(row).toEqual({
    mode: "auto",
    tasks: JSON.stringify(tasks),
    prompt: JSON.stringify({ protegeVersion: "0.0.0", instructions: "Be helpful.", tools: [] }),
  });
  await expect(storage.updateSession("missing", { mode: "ask" })).rejects.toThrow("No session");
});

test("a missing or shared home is a problem until prepareHome fixes it", async () => {
  const missing = join(home, "protege-home");
  expect(await checkHome(missing)).toContain("is missing. Run npm run installer.");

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
    expect(await checkDatabase(empty)).toBe("The database is missing. Run npm run installer.");
    // The check opens read-only, so it creates nothing.
    expect(await readdir(empty)).toEqual([]);

    await writeFile(join(empty, "protege.db"), "");
    expect(await checkDatabase(empty)).toBe("The database needs updating. Run npm run installer.");
  } finally {
    await rm(empty, { recursive: true, force: true });
  }

  storage.close();
  const db = new DatabaseSync(join(home, "protege.db"));
  // A migration this Protege doesn't know: the database is ahead of it.
  db.exec("INSERT INTO __drizzle_migrations (hash, created_at) VALUES ('future', 0)");
  db.close();
  storage = await openStorage(home);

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
  storage.close();
  const db = new DatabaseSync(join(home, "protege.db"));
  db.exec("INSERT INTO __drizzle_migrations (hash, created_at) VALUES ('future', 0)");
  db.close();

  await expect(prepareDatabase(home)).rejects.toThrow("made by a newer Protege");
  expect(await readdir(home)).toEqual(["protege.db"]);

  storage = await openStorage(home);
});

test("prepareDatabase upgrades an older database, keeping its data and a backup of it as it was", async () => {
  const old = await mkdtemp(join(tmpdir(), "protege-storage-"));
  const firstOnly = join(old, "migrations");

  try {
    // A database from before holds existed: only the first migration, with a domain in it.
    const [first] = (await readdir(join(import.meta.dirname, "migrations"))).sort();
    await cp(join(import.meta.dirname, "migrations", first ?? ""), join(firstOnly, first ?? ""), { recursive: true });

    const before = new DatabaseSync(join(old, "protege.db"));
    migrate(drizzle({ client: before }), { migrationsFolder: firstOnly });
    before.exec("INSERT INTO domains (name, created_at) VALUES ('Work', '2026-01-01')");
    // A session it had already closed, under the column's old name.
    before.exec(`INSERT INTO sessions (session_id, domain_id, workspace_id, kind, created_at, last_active_at, title, mode, tasks, prompt, closed_at)
      VALUES ('s1', 1, '/w', 'interactive', '2026-01-01', '2026-01-01', 'Old', 'ask', '[]', '{}', '2026-01-02')`);
    before.close();

    expect(await checkDatabase(old)).toBe("The database needs updating. Run npm run installer.");
    await prepareDatabase(old);
    expect(await checkDatabase(old)).toBeNull();

    const tablesIn = (file: string) => {
      const db = new DatabaseSync(join(old, file), { readOnly: true });
      const names = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name);
      const domains = db.prepare("SELECT name FROM domains").all();
      db.close();
      return { holds: names.includes("holds"), domains };
    };

    expect(tablesIn("protege.db")).toEqual({ holds: true, domains: [{ name: "Work" }] });

    // The rename kept the data: the session is still finished, now under finished_at.
    const after = new DatabaseSync(join(old, "protege.db"), { readOnly: true });
    expect(after.prepare("SELECT finished_at FROM sessions").get()).toEqual({ finished_at: "2026-01-02" });
    after.close();
    // The backup is the database from just before the update: the data, and no holds table yet.
    expect(tablesIn("protege.db.1.bak")).toEqual({ holds: false, domains: [{ name: "Work" }] });
  } finally {
    await rm(old, { recursive: true, force: true });
  }
});

/** Every hold, as rows of the holds table. */
function holdRows(): { session_id: string; holder: string; pid: number }[] {
  const db = new DatabaseSync(join(home, "protege.db"), { readOnly: true });
  const rows = db.prepare("SELECT session_id, holder, pid FROM holds ORDER BY session_id").all();
  db.close();
  return rows as { session_id: string; holder: string; pid: number }[];
}

test("a saved interactive or worker session is held from its first run; a sub-agent never is", async () => {
  await storage.beginRun({ sessionId: "s1", newSession: await newSession("s1"), message: userMessage("Hi") });
  const domainId = (await storage.findDomain("Work"))?.id;
  await storage.beginRun({ sessionId: "w1", newSession: { ...(await newSession("w1", domainId)), kind: "worker" }, message: userMessage("Hi") });
  await storage.beginRun({ sessionId: "a1", newSession: { ...(await newSession("a1", domainId)), kind: "subagent" }, message: userMessage("Hi") });

  expect(holdRows().map((row) => [row.session_id, row.pid])).toEqual([
    ["s1", process.pid],
    ["w1", process.pid],
  ]);
});

test("one connection holds a session at a time, and only the holder can let it go", async () => {
  const other = await openStorage(home);

  try {
    await storage.beginRun({ sessionId: "s1", newSession: await newSession("s1"), message: userMessage("Hi") });

    // Held by a live process (this one), so the other connection is refused, and so is the holder itself.
    expect(await other.holdSession("s1")).toBe(false);
    expect(await storage.holdSession("s1")).toBe(false);

    // Not its hold to release: nothing changes.
    await other.releaseSession("s1");
    expect(await other.holdSession("s1")).toBe(false);

    await storage.releaseSession("s1");
    await storage.releaseSession("s1");
    expect(holdRows()).toEqual([]);

    expect(await other.holdSession("s1")).toBe(true);
    expect(await storage.holdSession("s1")).toBe(false);
  } finally {
    other.close();
  }
});

test("a hold whose process has died is taken over", async () => {
  const other = await openStorage(home);

  try {
    expect(await storage.holdSession("s1")).toBe(true);

    // As if the holder crashed: no process has this ID.
    const db = new DatabaseSync(join(home, "protege.db"));
    db.exec("UPDATE holds SET pid = 2000000000");
    db.close();

    expect(await other.holdSession("s1")).toBe(true);
    expect(holdRows()).toEqual([{ session_id: "s1", holder: expect.any(String), pid: process.pid }]);

    // The old holder's release no longer matches: the new holder keeps it.
    await storage.releaseSession("s1");
    expect(holdRows()).toHaveLength(1);
  } finally {
    other.close();
  }
});

test("a hold by another user's live process still counts as held", async () => {
  const other = await openStorage(home);

  try {
    expect(await storage.holdSession("s1")).toBe(true);

    // Process 1 always runs and belongs to the system: checking it fails with EPERM, which means alive.
    const db = new DatabaseSync(join(home, "protege.db"));
    db.exec("UPDATE holds SET pid = 1");
    db.close();

    expect(await other.holdSession("s1")).toBe(false);
  } finally {
    other.close();
  }
});

test("lists this folder's open interactive sessions, most recently active first", async () => {
  vi.useFakeTimers();

  try {
    await storage.createDomain("Work");
    const domainId = (await storage.findDomain("Work"))?.id;
    const start = async (id: string, at: string, changes: Partial<NewSession> = {}) => {
      vi.setSystemTime(new Date(at));
      await storage.beginRun({ sessionId: id, newSession: { ...(await newSession(id, domainId)), ...changes }, message: userMessage("Hi") });
    };

    await start("older", "2026-01-01T00:00:00Z");
    await start("newer", "2026-01-02T00:00:00Z");
    await start("worker", "2026-01-03T00:00:00Z", { kind: "worker" });
    await start("elsewhere", "2026-01-04T00:00:00Z", { workspaceId: "/elsewhere" });
    await start("finished", "2026-01-05T00:00:00Z");

    const db = new DatabaseSync(join(home, "protege.db"));
    db.exec("UPDATE sessions SET finished_at = '2026-01-06' WHERE session_id = 'finished'");
    db.close();

    expect(await storage.listOpenSessions("/workspace")).toEqual([
      { id: "newer", domain: { id: domainId, name: "Work" }, lastActiveAt: "2026-01-02T00:00:00.000Z", title: "First chat" },
      { id: "older", domain: { id: domainId, name: "Work" }, lastActiveAt: "2026-01-01T00:00:00.000Z", title: "First chat" },
    ]);
  } finally {
    vi.useRealTimers();
  }
});

test("getSession reads a saved session back, and knows when a run was left unfinished", async () => {
  const session = await newSession("s1");
  const { runIndex } = await storage.beginRun({ sessionId: "s1", newSession: session, message: userMessage("Hi") });

  expect(await storage.getSession("s1")).toEqual({
    id: "s1",
    domain: { id: session.domainId, name: "Work" },
    workspaceId: "/workspace",
    kind: "interactive",
    parent: null,
    createdAt: expect.any(String),
    lastActiveAt: expect.any(String),
    title: "First chat",
    mode: "ask",
    tasks: [],
    prompt: session.prompt,
    finishedAt: null,
    outcome: null,
    unfinishedRun: 1,
  });

  await storage.endRun({ sessionId: "s1", runIndex, endReason: "completed", items: [] });
  expect(await storage.getSession("s1")).toMatchObject({ unfinishedRun: null });
  expect(await storage.getSession("missing")).toBeNull();

  // A sub-agent's parent call comes back too.
  await storage.beginRun({
    sessionId: "a1",
    newSession: { ...(await newSession("a1", session.domainId)), kind: "subagent", parent: { sessionId: "s1", callItemId: 7 } },
    message: userMessage("Task"),
  });
  expect(await storage.getSession("a1")).toMatchObject({ kind: "subagent", parent: { sessionId: "s1", callItemId: 7 } });
});

/** Every saved item's ID and kind, straight from the table: the full record, which storage no longer lists. */
function allItemRows(): { item_id: number; kind: string }[] {
  const db = new DatabaseSync(join(home, "protege.db"), { readOnly: true });
  const rows = db.prepare("SELECT item_id, kind FROM items ORDER BY item_id").all();
  db.close();
  return rows as { item_id: number; kind: string }[];
}

function compaction(keep: number[]): NewItem {
  return {
    kind: "compaction",
    content: { summary: "So far…" },
    metadata: { keep, responseInfo: { model: "m", tokens: null }, trigger: "near_limit", estimateBefore: 0 },
    turnIndex: 1,
    providerItem: null,
  };
}

function reply(text: string): NewItem {
  return { kind: "assistant", content: { text }, metadata: null, turnIndex: 1, providerItem: null };
}

test("lists every item until a compaction, then what the latest one kept and everything from it on", async () => {
  const saved: StoredItem[] = [];
  const first = await storage.beginRun({ sessionId: "s1", newSession: await newSession("s1"), message: userMessage("One") });
  saved.push(first.message, ...(await storage.addItems("s1", 1, [reply("Two")])));
  expect(await storage.listItemsSinceCompaction("s1")).toEqual(saved);

  // Two compactions: only the latest counts, and it kept a message from before it.
  const [older] = await storage.addItems("s1", 1, [compaction([first.message.itemId])]);
  saved.push(older!, ...(await storage.addItems("s1", 1, [userMessage("Three"), reply("Four")])));
  const kept = saved.at(-2)!;
  saved.push(...(await storage.addItems("s1", 1, [compaction([kept.itemId]), reply("Five")])));

  const window = await storage.listItemsSinceCompaction("s1");
  expect(window.map((item) => item.kind)).toEqual(["user", "compaction", "assistant"]);
  expect(window[0]).toEqual(kept);

  // The same rule as context's, over the same history.
  expect(window).toEqual(sinceCompaction(saved));

  // Nothing older was deleted: it just isn't read.
  expect(allItemRows()).toHaveLength(saved.length);
});

test("a compaction that kept nothing starts the list itself", async () => {
  await storage.beginRun({ sessionId: "s1", newSession: await newSession("s1"), message: userMessage("One") });
  await storage.addItems("s1", 1, [compaction([]), reply("Two")]);

  expect((await storage.listItemsSinceCompaction("s1")).map((item) => item.kind)).toEqual(["compaction", "assistant"]);
});

test("finishSession records the outcome and when, once, and only for a session that exists", async () => {
  await storage.beginRun({ sessionId: "s1", newSession: await newSession("s1"), message: userMessage("Hi") });

  await storage.finishSession("s1", { outcome: "success", note: "Done" });

  expect(await storage.getSession("s1")).toMatchObject({ finishedAt: expect.any(String), outcome: { outcome: "success", note: "Done" } });
  await expect(storage.finishSession("s1", { outcome: "failure", note: null })).rejects.toThrow("isn't open");
  await expect(storage.finishSession("missing", { outcome: "success", note: null })).rejects.toThrow("isn't open");
  expect((await storage.getSession("s1"))?.outcome).toEqual({ outcome: "success", note: "Done" });
});
