import { randomUUID } from "node:crypto";
import {
  ApiError,
  type ClientItem,
  type CreateSessionOptions,
  type Mode,
  type ResumeSessionOptions,
  type RunEvent,
  type Session,
} from "../protocol/index.ts";
import type { Config, ProtegePaths } from "../config/index.ts";
import { buildModelRequestItems } from "../context/index.ts";
import { INSTRUCTIONS } from "../prompts/index.ts";
import type { CallModel, ModelResponseItem } from "../provider/index.ts";
import type {
  DomainRow,
  ModelResponseInfo,
  NewItem,
  SessionPrompt,
  Storage,
  StoredItem,
} from "../storage/index.ts";
import { createWorkspace, type Workspace } from "../workspace/index.ts";

export type SessionDependencies = {
  paths: ProtegePaths;
  version: string;
  storage: Storage;
  callModel: CallModel;
  config: Config;
};

/** A new session: nothing is saved until its first run */
export function createLiveSession(deps: SessionDependencies, options: CreateLiveSessionOptions): Session {
  const id = randomUUID();
  const mode: Mode = options.kind === "worker" ? "auto" : "ask";
  const prompt: SessionPrompt = { protegeVersion: deps.version, instructions: INSTRUCTIONS, tools: [] };

  // Session owns the in-memory history; each save returns the items to append.
  const history: StoredItem[] = [];
  let saved = false;
  let running = false;

  async function* run(message: string): AsyncGenerator<RunEvent> {
    // Throwing before the first yield fails the run before any event.
    if (message.trim() === "") {
      throw new ApiError("invalid_request", "The message is empty");
    }

    if (running) {
      throw new ApiError("invalid_request", "A run is already going");
    }

    running = true;

    try {
      const start = await deps.storage.beginRun({
        sessionId: id,
        // The session itself is saved with its first run, together with the message.
        newSession: saved
          ? undefined
          : {
              id,
              domainId: options.domain.id,
              workspaceId: options.workspaceId,
              kind: options.kind,
              parent: null,
              title: titleFrom(message),
              mode,
              prompt,
            },
        message: { kind: "user", content: { text: message }, metadata: null, turnIndex: 1, providerItem: null },
      });

      saved = true;
      history.push(start.message);
      yield { kind: "item", item: toClientItem(start.message) };

      // Cancellation comes later; for now the signal never fires.
      const response = await deps.callModel(
        { prompt, items: buildModelRequestItems(history), cacheKey: id },
        new AbortController().signal,
        () => {},
      );

      const endReason = response.stopReason === "done" ? "completed" : response.stopReason;
      const items = await deps.storage.endRun({
        sessionId: id,
        runIndex: start.runIndex,
        endReason,
        items: response.items.map((item, index) => toNewItem(item, 1, index === 0 ? response.info : null)),
      });

      history.push(...items);

      for (const item of items) {
        yield { kind: "item", item: toClientItem(item) };
      }

      yield { kind: "run_result", endReason };
    } finally {
      running = false;
    }
  }

  return {
    info: { id, domain: options.domain.name, mode, tasks: [], items: [] },
    run,
    async cancel() { throw new Error("not built yet"); },
    async setMode() { throw new Error("not built yet"); },
    async respond() { throw new Error("not built yet"); },
    async mark() { throw new Error("not built yet"); },
    async release() { throw new Error("not built yet"); },
  };
}

export type CreateLiveSessionOptions = {
  domain: DomainRow;
  workspaceId: string;
  kind: CreateSessionOptions["kind"];
};

/** Holds the session, repairs an unfinished run, loads every item. Fails with not_found or in_use */
export async function resumeLiveSession(deps: SessionDependencies, options: ResumeSessionOptions): Promise<Session> { throw new Error("not built yet"); }

/** Snapshot access once per tool batch so a mode change applies to the next batch. */
function workspaceForBatch(paths: ProtegePaths, workspaceId: string, mode: Mode): Workspace {
  return createWorkspace({
    workspaceId,
    paths,
    access: mode === "plan" ? "read_only" : "read_write",
  });
}

/** The message's first line, short enough for a session list. */
function titleFrom(message: string): string {
  const firstLine = message.trim().split("\n")[0] ?? "";
  return firstLine.slice(0, 60);
}

/** Only the first item of a response carries usage. */
function toNewItem(item: ModelResponseItem, turnIndex: number, info: ModelResponseInfo | null): NewItem {
  const metadata = info ? { responseInfo: info } : null;
  const { providerItem } = item;

  switch (item.kind) {
    case "assistant":
      return { kind: "assistant", content: item.content, metadata, turnIndex, providerItem };
    case "tool_call":
      return {
        kind: "tool_call",
        content: item.content,
        metadata: { title: item.content.name, responseInfo: info },
        turnIndex,
        providerItem,
      };
    case "reasoning":
    case "web_search":
    case "other":
      return { kind: item.kind, content: null, metadata, turnIndex, providerItem };
  }
}

function toClientItem(item: StoredItem): ClientItem {
  const id = item.itemId;

  switch (item.kind) {
    case "user":
    case "assistant":
      return { id, kind: item.kind, text: item.content.text };
    case "reasoning":
    case "web_search":
    case "other":
      return { id, kind: item.kind };
    default:
      throw new Error(`Items of kind ${item.kind} can't be shown yet`);
  }
}