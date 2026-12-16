import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, test } from "vitest";
import { openStorage, prepareDatabase, type NewItem, type NewSession, type Storage } from "./index.ts";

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

  expect(await storage.listItems("s1")).toEqual([message]);
});

test("numbers later runs of the same session", async () => {
  const first = await storage.beginRun({
    sessionId: "s1",
    newSession: await newSession("s1"),
    message: userMessage("Hello"),
  });
  const second = await storage.beginRun({ sessionId: "s1", message: userMessage("Again") });

  expect(second.runIndex).toBe(2);
  expect(await storage.listItems("s1")).toEqual([first.message, second.message]);
});

test("saves nothing when any insert fails", async () => {
  // No domain 999, so the session insert fails its foreign key.
  await expect(
    storage.beginRun({ sessionId: "s1", newSession: await newSession("s1", 999), message: userMessage("Hello") }),
  ).rejects.toThrow("FOREIGN KEY");

  expect(await storage.listItems("s1")).toEqual([]);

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
  expect(await storage.listItems("s1")).toEqual([message, ...saved]);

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
  expect(await storage.listItems("s1")).toEqual([message, ...added]);

  await storage.endRun({ sessionId: "s1", runIndex, endReason: "completed", items: [] });

  await expect(storage.addItems("s1", runIndex, [userMessage("Late")])).rejects.toThrow("isn't going");
  expect(await storage.listItems("s1")).toEqual([message, ...added]);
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
