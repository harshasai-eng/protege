import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import type { Config } from "../config/index.ts";
import type { RunEvent, Session } from "../protocol/index.ts";
import type { CallModel, ModelRequest } from "../provider/index.ts";
import { openStorage, prepareDatabase, type Storage } from "../storage/index.ts";
import { createLiveSession } from "./index.ts";

const config: Config = { knowledge: { retrieval: "off" }, tools: { search: "off" } };

let home: string;
let storage: Storage;
let requests: ModelRequest[];

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "protege-session-"));
  await prepareDatabase(home);
  storage = await openStorage(home);
  await storage.createDomain("Work");
  requests = [];
});

afterEach(async () => {
  storage.close();
  await rm(home, { recursive: true, force: true });
});

/** A model that records each request and answers with the same text. */
function replyWith(text: string): CallModel {
  return async (request) => {
    requests.push(request);
    return {
      items: [{ kind: "assistant", content: { text }, providerItem: { api: "test", data: { text } } }],
      stopReason: "done",
      info: { model: "test-model", tokens: { input: 10, output: 2, cached: null } },
    };
  };
}

async function startSession(callModel: CallModel): Promise<Session> {
  const domain = await storage.findDomain("Work");
  if (!domain) throw new Error("domain was not saved");

  return createLiveSession(
    { paths: { app: home, runtime: home, home }, version: "0.0.0-test", storage, callModel, config },
    { domain, workspaceId: home, kind: "interactive" },
  );
}

async function collect(events: AsyncIterable<RunEvent>): Promise<RunEvent[]> {
  const all: RunEvent[] = [];
  for await (const event of events) {
    all.push(event);
  }
  return all;
}

test("a first run saves the message, asks the model and saves its reply", async () => {
  const session = await startSession(replyWith("Hi there"));

  const events = await collect(session.run("Hello"));
  const saved = await storage.listItems(session.info.id);

  expect(events).toEqual([
    { kind: "item", item: { id: saved[0]?.itemId, kind: "user", text: "Hello" } },
    { kind: "item", item: { id: saved[1]?.itemId, kind: "assistant", text: "Hi there" } },
    { kind: "run_result", endReason: "completed" },
  ]);

  expect(saved[1]).toMatchObject({
    runIndex: 1,
    turnIndex: 1,
    metadata: { responseInfo: { model: "test-model" } },
  });

  expect(requests).toHaveLength(1);
  expect(requests[0]).toMatchObject({
    cacheKey: session.info.id,
    prompt: { protegeVersion: "0.0.0-test", tools: [] },
  });
  expect(requests[0]?.items.map((item) => item.kind)).toEqual(["user"]);
});

test("a later run continues the same history", async () => {
  const session = await startSession(replyWith("Sure"));

  await collect(session.run("Hello"));
  await collect(session.run("And again"));

  const saved = await storage.listItems(session.info.id);
  expect(saved.map((item) => [item.kind, item.runIndex])).toEqual([
    ["user", 1],
    ["assistant", 1],
    ["user", 2],
    ["assistant", 2],
  ]);

  // The second request carries everything said so far, in order.
  expect(requests[1]?.items.map((item) => item.itemId)).toEqual(saved.slice(0, 3).map((item) => item.itemId));
});

test("an empty message fails before anything is saved", async () => {
  const session = await startSession(replyWith("unused"));

  await expect(collect(session.run("   "))).rejects.toMatchObject({ code: "invalid_request" });

  expect(requests).toHaveLength(0);
  expect(await storage.listItems(session.info.id)).toEqual([]);
});