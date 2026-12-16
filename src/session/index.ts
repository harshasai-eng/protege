import { randomUUID } from "node:crypto";
import {
  ApiError,
  type ClientItem,
  type CreateSessionOptions,
  type Mode,
  type ResumeSessionOptions,
  type RunEndReason,
  type RunEvent,
  type RunStopReason,
  type Session,
  type Task,
  type UserAnswer,
  type UserRequest,
} from "../protocol/index.ts";
import type { Config, ProtegePaths } from "../config/index.ts";
import { buildModelRequestItems, capToolOutput } from "../context/index.ts";
import { INSTRUCTIONS, stoppedText, TOOL_NOT_RUN } from "../prompts/index.ts";
import { ProviderError, type CallModel, type ModelResponseItem } from "../provider/index.ts";
import type {
  DomainRow,
  ModelResponseInfo,
  NewItem,
  SessionPrompt,
  Storage,
  StoredItem,
} from "../storage/index.ts";
import {
  buildToolTitle,
  listBuiltInTools,
  toolOverflow,
  type RunTool,
  type ToolContext,
  type ToolResult,
} from "../tools/index.ts";
import { createWorkspace, type Workspace } from "../workspace/index.ts";

/** Each turn is one model call and the tools it asks for. A run stops with turn_limit after this many. */
const MAX_TURNS = 50;

export type SessionDependencies = {
  paths: ProtegePaths;
  version: string;
  storage: Storage;
  callModel: CallModel;
  runTool: RunTool;
  config: Config;
};

type ToolCallItem = Extract<StoredItem, { kind: "tool_call" }>;

/** A tool paused on a question to the user; respond() resumes it. */
type WaitingRequest = { request: UserRequest; resolve: (answer: UserAnswer) => void };

/** A new session: nothing is saved until its first run */
export function createLiveSession(deps: SessionDependencies, options: CreateLiveSessionOptions): Session {
  const id = randomUUID();
  const prompt: SessionPrompt = {
    protegeVersion: deps.version,
    instructions: INSTRUCTIONS,
    tools: listBuiltInTools(options.kind),
  };

  // Session owns the mode and tasks; each change is saved before it applies.
  let mode: Mode = options.kind === "worker" ? "auto" : "ask";
  let tasks: Task[] = [];

  // Session owns the in-memory history; each save returns the items to append.
  const history: StoredItem[] = [];
  let saved = false;

  // The running run's controller; cancel() aborts it.
  let controller: AbortController | null = null;

  // Requests waiting for respond(), by tool call. Live only: a restart loses them.
  const waiting = new Map<number, WaitingRequest>();

  async function run(message: string, onEvent: (event: RunEvent) => void): Promise<void> {
    if (message.trim() === "") {
      throw new ApiError("invalid_request", "The message is empty");
    }

    if (controller) {
      throw new ApiError("invalid_request", "A run is already going");
    }

    controller = new AbortController();
    const { signal } = controller;

    try {
      // Failing here throws: nothing was saved and no event was sent.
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
      const { runIndex } = start;

      // The run must not depend on whoever is listening.
      function emit(event: RunEvent) {
        try {
          onEvent(event);
        } catch {
          // A listener's failure is the listener's problem.
        }
      }

      // Every save is followed by updating history and telling the client.
      function publish(items: StoredItem[]) {
        history.push(...items);

        for (const item of items) {
          emit({ kind: "item", item: toClientItem(item) });
        }
      }

      /** Sends the request and waits for respond(); cancelling the run stops the wait. */
      function ask(callItemId: number, request: UserRequest): Promise<UserAnswer> {
        return new Promise((resolve, reject) => {
          if (signal.aborted) {
            reject(signal.reason);
            return;
          }

          const stopWaiting = () => {
            waiting.delete(callItemId);
            reject(signal.reason);
          };

          signal.addEventListener("abort", stopWaiting, { once: true });

          waiting.set(callItemId, {
            request,
            resolve(answer) {
              signal.removeEventListener("abort", stopWaiting);
              resolve(answer);
            },
          });

          emit({ kind: "request", callItemId, request });
        });
      }

      /** What a tool can ask of the session. Sub-agents come later. */
      function toolContext(workspace: Workspace, callItemId: number): ToolContext {
        return {
          workspace,
          mode,
          signal,
          ask: (request) => ask(callItemId, request),
          async setTasks(next) {
            await deps.storage.updateSession(id, { tasks: next });
            tasks = next;
            emit({ kind: "tasks_updated", tasks });
          },
          async setMode(next) {
            await changeMode(next);
            emit({ kind: "mode_changed", mode });
          },
          readArtifact: (name) => deps.storage.readArtifact(id, name),
          async runSubagent() { throw new Error("not built yet"); },
        };
      }

      async function save(items: NewItem[]): Promise<StoredItem[]> {
        const stored = await deps.storage.addItems(id, runIndex, items);
        publish(stored);
        return stored;
      }

      publish([start.message]);

      let turn = 1;
      // Tool calls from the latest reply that have no output yet.
      let unanswered: ToolCallItem[] = [];
      let endReason: RunEndReason;

      async function loop(): Promise<RunEndReason> {
        while (true) {
          // A checkpoint: a cancel that arrived between steps stops the run here.
          signal.throwIfAborted();

          const response = await deps.callModel(
            { prompt, items: buildModelRequestItems(history), cacheKey: id },
            signal,
            () => emit({ kind: "activity", activity: "retrying" }),
          );

          const reply = await save(
            response.items.map((item, index) => toNewItem(item, turn, index === 0 ? response.info : null)),
          );

          unanswered = reply.filter(isToolCall);

          // A cut-off reply's tool calls may be incomplete, so none of them run.
          if (response.stopReason !== "done") {
            return response.stopReason;
          }

          if (unanswered.length === 0) {
            return "completed";
          }

          // One workspace per batch, so a mode change applies from the next batch.
          const workspace = workspaceForBatch(deps.paths, options.workspaceId, mode);

          while (unanswered[0]) {
            signal.throwIfAborted();

            const call = unanswered[0];
            const result = await deps.runTool(call.content, toolContext(workspace, call.itemId));
            const overflow = toolOverflow(call.content.name);
            const capped = capToolOutput(result.output, call.itemId, overflow);

            // An "error" tool over the limit failed: the model gets a request to narrow it.
            const error = capped.cut && overflow === "error" ? "failed" : result.error;

            // An "artifact" tool's full output is saved first, so the output never points at nothing.
            const artifact =
              capped.cut && overflow === "artifact"
                ? {
                    name: await deps.storage.saveArtifact(id, call.itemId, "txt", Buffer.from(result.output)),
                    mediaType: "text/plain",
                  }
                : null;

            await save([toToolOutput(call, { ...result, output: capped.output, error }, artifact, turn)]);
            unanswered.shift();
          }

          if (turn === MAX_TURNS) {
            return "turn_limit";
          }

          turn += 1;
        }
      }

      // Every early exit, whatever its cause, lands in this catch.
      try {
        endReason = await loop();
      } catch (error) {
        endReason = signal.aborted
          ? "cancelled"
          : error instanceof ProviderError
            ? error.endReason
            : "internal_error";
      }

      // The one place a run ends. A stop answers every unanswered call, then says why it stopped.
      // Items are sent only once saved, since their ids come from the save.
      const stopReason = endReason === "completed" ? null : endReason;
      const last: NewItem[] = stopReason
        ? [...unanswered.map((call) => notRunOutput(call, stopReason, turn)), stoppedItem(stopReason, turn)]
        : [];

      try {
        publish(await deps.storage.endRun({ sessionId: id, runIndex, endReason, items: last }));
      } catch {
        // Nothing more was saved; resume repairs the unfinished run.
        endReason = "internal_error";
      }

      emit({ kind: "run_result", endReason });
    } finally {
      controller = null;
    }
  }

  /** Saves the mode, once the session itself is saved; until then beginRun saves it. */
  async function changeMode(next: Mode) {
    if (saved) {
      await deps.storage.updateSession(id, { mode: next });
    }

    mode = next;
  }

  return {
    info: { id, domain: options.domain.name, mode, tasks, items: [] },
    run,
    async cancel() {
      controller?.abort();
    },
    async setMode(next) {
      if (options.kind === "worker") {
        throw new ApiError("invalid_request", "A worker's mode can't change");
      }

      // The client made the change, so it gets no mode_changed event.
      await changeMode(next);
    },

    async respond(callItemId, answer) {
      const entry = waiting.get(callItemId);

      // Already answered, cancelled or never asked: nothing to do.
      if (!entry) {
        return;
      }

      // A wrong answer is refused and the request keeps waiting.
      if (!answerFits(entry.request, answer)) {
        throw new ApiError("invalid_request", "The answer doesn't fit the request");
      }

      waiting.delete(callItemId);
      entry.resolve(answer);
    },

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

/** The answer must be for the same kind of request, with one answer per question. */
function answerFits(request: UserRequest, answer: UserAnswer): boolean {
  if (request.kind === "questions") {
    return answer.kind === "questions" && answer.answers.length === request.questions.length;
  }

  return answer.kind === request.kind;
}

/** The message's first line, short enough for a session list. */
function titleFrom(message: string): string {
  const firstLine = message.trim().split("\n")[0] ?? "";
  return firstLine.slice(0, 60);
}

function isToolCall(item: StoredItem): item is ToolCallItem {
  return item.kind === "tool_call";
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
        metadata: { title: buildToolTitle(item.content), responseInfo: info },
        turnIndex,
        providerItem,
      };
    case "reasoning":
    case "web_search":
    case "other":
      return { kind: item.kind, content: null, metadata, turnIndex, providerItem };
  }
}

function toToolOutput(
  call: ToolCallItem,
  result: ToolResult,
  artifact: { name: string; mediaType: string } | null,
  turnIndex: number,
): NewItem {
  return {
    kind: "tool_output",
    callItemId: call.itemId,
    // An image is saved inline, so history alone can rebuild any request.
    content: {
      output: result.output,
      ...(artifact && { artifact }),
      ...(result.image && { image: result.image }),
    },
    metadata: result.error ? { error: result.error } : null,
    turnIndex,
    providerItem: null,
  };
}

/** Every tool call gets an output, even one the run stopped before. */
function notRunOutput(call: ToolCallItem, endReason: RunStopReason, turnIndex: number): NewItem {
  return {
    kind: "tool_output",
    callItemId: call.itemId,
    content: { output: TOOL_NOT_RUN },
    metadata: { error: endReason === "cancelled" ? "cancelled" : "interrupted" },
    turnIndex,
    providerItem: null,
  };
}

function stoppedItem(endReason: RunStopReason, turnIndex: number): NewItem {
  return {
    kind: "stopped",
    content: { text: stoppedText(endReason) },
    metadata: { endReason },
    turnIndex,
    providerItem: null,
  };
}

function toClientItem(item: StoredItem): ClientItem {
  const id = item.itemId;

  switch (item.kind) {
    case "user":
    case "assistant":
      return { id, kind: item.kind, text: item.content.text };
    case "tool_call":
      return { id, kind: "tool_call", tool: item.content.name, title: item.metadata.title };
    case "tool_output":
      return {
        id,
        kind: "tool_output",
        callItemId: item.callItemId,
        output: item.content.output,
        ...(item.content.artifact && { artifact: item.content.artifact }),
        ...(item.metadata && { error: item.metadata.error }),
      };
    case "stopped":
      return { id, kind: "stopped", endReason: item.metadata.endReason };
    case "reasoning":
    case "web_search":
    case "other":
      return { id, kind: item.kind };
    default:
      throw new Error(`Items of kind ${item.kind} can't be shown yet`);
  }
}
