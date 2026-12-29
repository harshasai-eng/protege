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
import {
  buildReminder,
  capToolOutput,
  compactContext,
  latestToolsWithinLimit,
  overSearchLimit,
  searchedFor,
  sinceCompaction,
  taskSummary,
  type CallModelForRun,
} from "../context/index.ts";
import {
  instructionsFor,
  stoppedText,
  SUBAGENT_NO_REPLY,
  subagentStoppedText,
  TOOL_NOT_RUN,
} from "../prompts/index.ts";
import {
  ProviderError,
  type Provider,
  type ModelRequest,
  type ModelResponseItem,
} from "../provider/index.ts";
import {
  logError,
  type DomainRow,
  type ItemBody,
  type ModelResponseInfo,
  type NewItem,
  type SessionKind,
  type SessionPrompt,
  type Storage,
  type StoredItem,
  type ToolDefinition,
} from "../storage/index.ts";
import type { ClassifyForRun, Knowledge } from "../knowledge/index.ts";
import { listBuiltInTools, searchTools, type ToolContext, type ToolResult, type Tools } from "../tools/index.ts";
import { createWorkspace, type Workspace } from "../workspace/index.ts";

/** Each turn is one model call and the tools it asks for. A run stops with turn_limit after this many. */
const MAX_TURNS = 50;

/** The longest message a run accepts. It also bounds the message a compaction keeps. */
const MAX_MESSAGE_CHARS = 100_000;

/** The longest note finish accepts: a sentence or two on how it went, for learning. */
const MAX_NOTE_CHARS = 2000;

export type SessionDependencies = {
  paths: ProtegePaths;
  version: string;
  storage: Storage;
  provider: Provider;
  knowledge: Knowledge;
  tools: Tools;
  config: Config;
  /** For the user, in each session's info */
  notices: string[];
};

type ToolCallItem = Extract<StoredItem, { kind: "tool_call" }>;
type KnowledgeItem = Extract<ItemBody, { kind: "knowledge" }>;

/** A tool paused on a question to the user; respond() resumes it. */
type WaitingRequest = { request: UserRequest; resolve: (answer: UserAnswer) => void };

/** A new session: nothing is saved until its first run */
export function createLiveSession(deps: SessionDependencies, options: CreateLiveSessionOptions): Session {
  return liveSession(deps, options, {
    id: randomUUID(),
    prompt: buildPrompt(deps.version, options.kind),
    mode: options.kind === "worker" ? "auto" : "ask",
    tasks: [],
    history: [],
    saved: false,
  });
}

/** What a live session starts from: nothing yet for a new one, its saved state for a resumed one. */
type LiveStart = {
  id: string;
  prompt: SessionPrompt;
  mode: Mode;
  tasks: Task[];
  history: StoredItem[];
  saved: boolean;
};

function liveSession(deps: SessionDependencies, options: CreateLiveSessionOptions, start: LiveStart): Session {
  const { id, prompt } = start;

  // A sub-agent works for its parent's tool call, sharing its mode and request queue.
  const parent = options.kind === "subagent" ? options.parent : null;

  // Session owns the mode and tasks; each change is saved before it applies.
  let mode = start.mode;
  let tasks = start.tasks;

  /** A sub-agent has no mode of its own: it reads its parent's, so a change applies to both. */
  function currentMode(): Mode {
    return parent ? parent.mode() : mode;
  }

  // Session owns the in-memory history; each save returns the items to append.
  const history = [...start.history];
  let saved = start.saved;

  // The running run's controller; cancel() aborts it.
  let controller: AbortController | null = null;

  // Settles when the running run has finished, so release() can wait for it.
  let runFinished: Promise<void> = Promise.resolve();

  // Once released, the session refuses everything; the client must resume it to go on.
  let released = false;

  function refuseIfReleased() {
    if (released) {
      throw new ApiError("invalid_request", "This session was released");
    }
  }

  // Requests waiting for respond(), by tool call. Live only: a restart loses them.
  // Item IDs are unique across sessions, so sub-agents share their parent's queue.
  const waiting = parent ? parent.waiting : new Map<number, WaitingRequest>();

  async function run(message: string, onEvent: (event: RunEvent) => void): Promise<void> {
    refuseIfReleased();

    if (message.trim() === "") {
      throw new ApiError("invalid_request", "The message is empty");
    }

    if (message.length > MAX_MESSAGE_CHARS) {
      throw new ApiError("too_long", `The message is ${message.length} characters; the limit is ${MAX_MESSAGE_CHARS}`);
    }

    if (controller) {
      throw new ApiError("invalid_request", "A run is already going");
    }

    controller = new AbortController();
    const { signal } = controller;
    const finished = Promise.withResolvers<void>();
    runFinished = finished.promise;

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
              parent: parent && { sessionId: parent.sessionId, callItemId: parent.callItemId },
              title: titleFrom(message),
              mode: currentMode(),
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
        } catch (error) {
          // A listener's failure is the listener's problem, but it's worth a record.
          void logError(deps.paths.home, error, "listener");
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

      /** Runs a sub-agent to its end. Its requests reach the client through this run; cancelling this run cancels it. */
      async function runSubagent(callItemId: number, task: string): Promise<ToolResult> {
        signal.throwIfAborted();

        const child = createLiveSession(deps, {
          domain: options.domain,
          workspaceId: options.workspaceId,
          kind: "subagent",
          parent: {
            sessionId: id,
            callItemId,
            mode: currentMode,
            waiting,
            tools: latestToolsWithinLimit(addedTools(history)),
          },
        });

        const stop = () => void child.cancel();
        signal.addEventListener("abort", stop, { once: true });

        let reply: string | null = null;
        let endReason: RunEndReason = "internal_error";

        try {
          // Events carry no session ID, so only requests, which the client must answer, are passed on.
          await child.run(task, (event) => {
            if (event.kind === "request") {
              emit(event);
            } else if (event.kind === "item" && event.item.kind === "assistant") {
              reply = event.item.text;
            } else if (event.kind === "run_result") {
              endReason = event.endReason;
            }
          });
        } finally {
          signal.removeEventListener("abort", stop);
        }

        return subagentResult(endReason, reply);
      }

      /** What a tool can ask of the session. */
      function toolContext(workspace: Workspace, callItemId: number): ToolContext {
        return {
          kind: options.kind,
          workspace,
          mode: currentMode(),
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
          runSubagent: (task) => runSubagent(callItemId, task),
          logError: (error, where) => void logError(deps.paths.home, error, where),
        };
      }

      // Every model call in this run, including context's and knowledge's, can be cancelled and reports retries.
      const onRetry = () => emit({ kind: "activity", activity: "retrying" });
      const callModel: CallModelForRun = (request) => deps.provider.callModel(request, signal, onRetry);
      const classify: ClassifyForRun = (request) => deps.provider.classify(request, signal, onRetry);

      // Context calls the model only to summarize, so the client hears it's compacting.
      const summarizing: CallModelForRun = (request) => {
        emit({ kind: "activity", activity: "compacting" });
        return callModel(request);
      };

      // history is everything since the latest compaction, which is what the model sees.
      function modelRequest(): ModelRequest {
        return { prompt, items: history, cacheKey: id };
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

      // When to search: once a run starts, and again after a compaction drops what search added.
      let needsSearch = true;

      /** A result over its limit is a bug in a search: logged and left out, so it never threatens the budget, and
       *  the user told. */
      function withinLimit(item: ItemBody): boolean {
        if (!overSearchLimit(item)) return true;
        void logError(deps.paths.home, new Error(`A ${item.kind} result was over its limit`), `search ${id}`);
        const text =
          item.kind === "knowledge"
            ? "Past work wasn't used for this task: an error in Protege."
            : "Tools weren't added for this task: an error in Protege.";
        emit({ kind: "notice", text });
        return false;
      }

      /** Lessons for the task that the view lacks, or none. A failure is logged, the user told, and the run goes
       *  on without them: missing lessons never stop the work. A cancel still stops the run. */
      async function findLessons(summary: string, pagesInView: string[]): Promise<KnowledgeItem | null> {
        try {
          return await deps.knowledge.search({ domain: options.domain.name, summary, pagesInView, classify });
        } catch (error) {
          if (signal.aborted) throw error;
          void logError(deps.paths.home, error, `search ${id}`);
          emit({ kind: "notice", text: `Past work wasn't used for this task: ${failureReason(error)}.` });
          return null;
        }
      }

      /** What the task needs that the view lacks. A sub-agent gets its parent's tools and nothing else. Without
       *  tool search, the tools are all those the engine offers beyond the built-ins. A task summary is made only
       *  when a search is on, and feeds each, knowledge first, since a lesson may name tools to look for.
       *  Each item is added only when there's something new, so a run that finds nothing adds nothing. */
      async function search(): Promise<ItemBody[]> {
        if (parent) {
          return parent.tools.length > 0 ? [{ kind: "added_tools", content: { tools: parent.tools }, metadata: { summary: null } }] : [];
        }

        const knowledgeOn = deps.config.knowledge === "on";
        const toolSearchOn = deps.config.tool_search === "on";
        const inView = searchedFor(history);
        const unseen = deps.tools.available.filter((tool) => !inView.tools.includes(tool.name));

        function addTools(tools: ToolDefinition[], summary: string | null): ItemBody[] {
          const added: ItemBody = { kind: "added_tools", content: { tools }, metadata: { summary } };
          return tools.length > 0 && withinLimit(added) ? [added] : [];
        }

        if (!knowledgeOn && !toolSearchOn) {
          return addTools(unseen, null);
        }

        emit({ kind: "activity", activity: knowledgeOn ? "learning" : "searching" });
        const summary = await taskSummary(modelRequest(), callModel);
        const found: ItemBody[] = [];

        const lesson = knowledgeOn ? await findLessons(summary, inView.pages) : null;
        const knowledge = lesson && withinLimit(lesson) ? lesson : null;
        if (knowledge) found.push(knowledge);

        if (toolSearchOn) {
          if (knowledgeOn) emit({ kind: "activity", activity: "searching" });
          const tools = await searchTools({ summary, knowledge: knowledge?.content.text ?? null, toolsInView: inView.tools });
          found.push(...addTools(tools, summary));
        } else {
          found.push(...addTools(unseen, null));
        }

        return found;
      }

      async function loop(): Promise<RunEndReason> {
        while (true) {
          // A checkpoint: a cancel that arrived between steps stops the run here.
          signal.throwIfAborted();

          const compaction = await compactContext(modelRequest(), summarizing, deps.provider.compactAboveTokens);

          // A compaction is saved like any item. Nothing before it is read again, so memory keeps only what the model
          // can see, and what search added before it is gone.
          if (compaction) {
            await save([{ ...compaction, turnIndex: turn, providerItem: null }]);
            history.splice(0, history.length, ...sinceCompaction(history));
            needsSearch = true;
          }

          const found = needsSearch ? await search() : [];
          needsSearch = false;

          // Shown before the call whenever what the model sees lacks the current mode.
          const reminder = buildReminder({ mode: currentMode(), tasks, view: history });
          const added = [...found, ...(reminder ? [reminder] : [])];

          if (added.length > 0) {
            await save(added.map((item) => ({ ...item, turnIndex: turn, providerItem: null })));
          }

          // The client's word goes back to working for the loop's own call, after a search, compaction or retry.
          emit({ kind: "activity", activity: "working" });
          const response = await callModel(modelRequest());

          const reply = await save(
            response.items.map((item, index) => toNewItem(item, turn, index === 0 ? response.info : null, deps.tools.title)),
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
          const workspace = workspaceForBatch(deps.paths, options.workspaceId, currentMode());

          while (unanswered[0]) {
            signal.throwIfAborted();

            const call = unanswered[0];
            const result = await deps.tools.run(call.content, toolContext(workspace, call.itemId));
            const overflow = deps.tools.overflow(call.content.name);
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

        // A bug, or a request the provider refused (usually ours too): keep the error, since the run only says why it stopped.
        if (endReason === "internal_error" || endReason === "provider_error") {
          void logError(deps.paths.home, error, `run ${id}`);
        }
      }

      // The one place a run ends. A stop answers every unanswered call, then says why it stopped.
      // Items are sent only once saved, since their ids come from the save.
      const stopReason = endReason === "completed" ? null : endReason;
      const last: NewItem[] = stopReason
        ? [...unanswered.map((call) => notRunOutput(call, stopReason, turn)), stoppedItem(stopReason, turn)]
        : [];

      try {
        publish(await deps.storage.endRun({ sessionId: id, runIndex, endReason, items: last }));
      } catch (error) {
        // Nothing more was saved; resume repairs the unfinished run.
        endReason = "internal_error";
        void logError(deps.paths.home, error, `endRun ${id}`);
      }

      emit({ kind: "run_result", endReason });
    } finally {
      controller = null;
      finished.resolve();
    }
  }

  /** After release or finish: drops the hold and tells the engine. An unsaved session was never held; a sub-agent never is. */
  async function letGo() {
    if (saved && options.kind !== "subagent") {
      await deps.storage.releaseSession(id);
    }

    if (options.kind !== "subagent") {
      options.onRelease?.();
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
    info: { id, domain: options.domain.name, mode: currentMode(), tasks, items: history.map(toClientItem), notices: deps.notices },
    run,
    async cancel() {
      controller?.abort();
    },
    async setMode(next) {
      refuseIfReleased();

      if (options.kind !== "interactive") {
        throw new ApiError("invalid_request", "Only an interactive session's mode can change");
      }

      // The client made the change, so it gets no mode_changed event.
      await changeMode(next);
    },

    async respond(callItemId, answer) {
      refuseIfReleased();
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

    async release() {
      if (released) {
        return;
      }

      // Refuse new work at once, stop the run, and let go only once it has ended and saved its end.
      released = true;
      controller?.abort();
      await runFinished;
      await letGo();
    },

    async finish(outcome, note) {
      refuseIfReleased();

      if (options.kind !== "interactive") {
        throw new ApiError("invalid_request", "Only an interactive session can be finished");
      }

      if (!saved) {
        throw new ApiError("invalid_request", "There's nothing to finish yet: the session hasn't run");
      }

      // Finishing while it works is almost certainly a mistake; the client cancels first if it means it.
      if (controller) {
        throw new ApiError("invalid_request", "A run is going; cancel it first");
      }

      const text = note?.trim() || null;

      if (text !== null && text.length > MAX_NOTE_CHARS) {
        throw new ApiError("too_long", `The note is ${text.length} characters; the limit is ${MAX_NOTE_CHARS}`);
      }

      // Refuse new work while it's saved; if the save fails, the session stays open and held, to try again.
      released = true;

      try {
        await deps.storage.finishSession(id, { outcome, note: text });
      } catch (error) {
        released = false;
        throw error;
      }

      await letGo();
    },
  };
}

export type CreateLiveSessionOptions = {
  domain: DomainRow;
  workspaceId: string;
} & (
  /** onRelease: told once the session has let go, so the engine can forget it */
  | { kind: CreateSessionOptions["kind"]; onRelease?: () => void }
  | { kind: Extract<SessionKind, "subagent">; parent: SubagentParent }
);

/** What a sub-agent shares with the session whose tool call started it. */
type SubagentParent = {
  sessionId: string;
  callItemId: number;
  /** Read live, so the sub-agent always works under its parent's current mode. */
  mode: () => Mode;
  /** The parent's queue, so the client answers the sub-agent through the parent's respond(). */
  waiting: Map<number, WaitingRequest>;
  /** The tools added to the parent's view when it started the sub-agent, the latest that fit one search's
   *  limit: the sub-agent's only added tools. The parent waits on the call, so its view can't change while the
   *  sub-agent runs */
  tools: ToolDefinition[];
};

/** workspaceId: normalized by the caller. onRelease: as for a new session */
export type ResumeLiveSessionOptions = ResumeSessionOptions & { onRelease?: () => void };

/** Holds the session, repairs an unfinished run, loads every item. Fails with not_found or in_use */
export async function resumeLiveSession(deps: SessionDependencies, options: ResumeLiveSessionOptions): Promise<Session> {
  const { storage } = deps;

  if (!(await storage.holdSession(options.id))) {
    throw new ApiError("in_use", "That session is open in another Protege");
  }

  try {
    // Read once, while holding, so nothing can change it underneath us.
    const row = await storage.getSession(options.id);

    if (!row || row.kind !== "interactive" || row.finishedAt !== null || row.workspaceId !== options.workspaceId) {
      throw new ApiError("not_found", "There's no open session with that ID in this folder");
    }

    const history = await storage.listItemsSinceCompaction(row.id);

    // Protege stopped mid-run (a crash or Ctrl-C): end that run the way a stop would have.
    if (row.unfinishedRun !== null) {
      history.push(...(await repairRun(storage, history, row.id, row.unfinishedRun)));
    }

    // A prompt saved by another version of Protege is replaced by this version's.
    let prompt = row.prompt;

    if (prompt.protegeVersion !== deps.version) {
      prompt = buildPrompt(deps.version, row.kind);
      await storage.updateSession(row.id, { prompt });
    }

    return liveSession(
      deps,
      {
        domain: row.domain,
        workspaceId: row.workspaceId,
        kind: "interactive",
        ...(options.onRelease && { onRelease: options.onRelease }),
      },
      { id: row.id, prompt, mode: row.mode, tasks: row.tasks, history, saved: true },
    );
  } catch (error) {
    // Whatever went wrong after the hold, including not_found, let go of it before passing the error on.
    await storage.releaseSession(options.id);
    throw error;
  }
}

/** Answers every call the run left unanswered, adds a stopped item, and ends it interrupted; returns what it saved.
 *  The calls are always in the history loaded: a compaction comes only after every earlier call has its output. */
async function repairRun(storage: Storage, history: StoredItem[], sessionId: string, runIndex: number): Promise<StoredItem[]> {
  const items = history.filter((item) => item.runIndex === runIndex);
  const answered = new Set(items.flatMap((item) => (item.kind === "tool_output" ? [item.callItemId] : [])));
  const unanswered = items.filter(isToolCall).filter((call) => !answered.has(call.itemId));
  const turn = Math.max(...items.map((item) => item.turnIndex));

  return storage.endRun({
    sessionId,
    runIndex,
    endReason: "interrupted",
    items: [...unanswered.map((call) => notRunOutput(call, "interrupted", turn)), stoppedItem("interrupted", turn)],
  });
}

function buildPrompt(version: string, kind: SessionKind): SessionPrompt {
  return { protegeVersion: version, instructions: instructionsFor(kind), tools: listBuiltInTools(kind) };
}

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

/** The message's first line, short enough for a session list; "…" says when it was cut. */
function titleFrom(message: string): string {
  const firstLine = message.trim().split("\n")[0] ?? "";
  return firstLine.length > 60 ? `${firstLine.slice(0, 60)}…` : firstLine;
}

function isToolCall(item: StoredItem): item is ToolCallItem {
  return item.kind === "tool_call";
}

/** Only the first item of a response carries usage. */
function toNewItem(item: ModelResponseItem, turnIndex: number, info: ModelResponseInfo | null, title: Tools["title"]): NewItem {
  const metadata = info ? { responseInfo: info } : null;
  const { providerItem } = item;

  switch (item.kind) {
    case "assistant":
      return { kind: "assistant", content: item.content, metadata, turnIndex, providerItem };
    case "tool_call":
      return {
        kind: "tool_call",
        content: item.content,
        metadata: { title: title(item.content), responseInfo: info },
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

/** Why a search failed, for a notice, in the words a stopped run uses for the same cause. */
function failureReason(error: unknown): string {
  if (error instanceof ProviderError && error.endReason === "provider_unavailable") return "the model provider couldn't be reached";
  if (error instanceof ProviderError && error.endReason === "provider_error") return "the model provider returned an error";
  return "an error in Protege";
}

/** call_agent's output: the sub-agent's final reply, or why it stopped. */
function subagentResult(endReason: RunEndReason, reply: string | null): ToolResult {
  if (endReason === "completed") {
    return { output: reply ?? SUBAGENT_NO_REPLY, error: null, image: null };
  }

  return {
    output: subagentStoppedText(endReason),
    error: endReason === "cancelled" ? "cancelled" : "failed",
    image: null,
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
    case "reminder":
      return { id, kind: "reminder", text: item.content.text };
    case "knowledge":
      // Only the page ids: the lessons are for the model.
      return { id, kind: "knowledge", pages: item.metadata.pages };
    case "added_tools":
      // Only the names: the definitions are for the model.
      return { id, kind: "added_tools", tools: item.content.tools.map((tool) => tool.name) };
    case "compaction":
      return { id, kind: "compaction", text: item.content.summary };
    case "reasoning":
    case "web_search":
    case "other":
      return { id, kind: item.kind };
  }
}

/** The tools added to a view, in the order they were added. */
function addedTools(view: StoredItem[]): ToolDefinition[] {
  return view.flatMap((item) => (item.kind === "added_tools" ? item.content.tools : []));
}
