import { parseArgs } from "node:util";
import { ApiError, type Engine, type RunEndReason, type RunEvent } from "../api/index.ts";
import { ACTIVITY_WORDS, STOP_REASONS } from "./format.ts";

export type WorkerArgs = { domain: string; task: string };

/** Where a worker writes: progress for whoever watches (stderr), the reply as the result (stdout). */
export type WorkerOutput = { progress(line: string): void; reply(text: string): void };

export const WORKER_USAGE = 'Usage: protege worker --domain <name> "<task>"';

/** `--domain <name>` and the task, in either order; anything else is a mistake. */
export function parseWorkerArgs(args: string[]): WorkerArgs | null {
  let parsed;

  try {
    parsed = parseArgs({ args, options: { domain: { type: "string" } }, allowPositionals: true });
  } catch {
    // An option it doesn't know, or --domain without a name.
    return null;
  }

  const { values, positionals } = parsed;
  const [task] = positionals;

  if (values.domain === undefined || positionals.length !== 1 || !task?.trim()) {
    return null;
  }

  return { domain: values.domain, task };
}

/** Runs one worker session in this workspace to its end and returns the exit code: 0 when the run completed.
 *  Each finished tool call and anything that holds the run up, such as compacting, is progress; the last reply is
 *  the result. stop: cancels the run, which then ends as a cancelled one does. */
export async function runWorker(
  engine: Engine,
  args: WorkerArgs,
  workspaceId: string,
  output: WorkerOutput,
  stop: AbortSignal,
): Promise<number> {
  let session;

  try {
    session = await engine.createSession({ domain: args.domain, workspaceId, kind: "worker" });
  } catch (error) {
    if (!(error instanceof ApiError && error.code === "not_found")) throw error;
    // Not the list itself, which can run to hundreds: protege shows it, filterable.
    output.progress(`There's no domain named ${args.domain}. Run protege to see your domains or create one.`);
    return 1;
  }

  const titles = new Map<number, string>();
  // Set by onEvent; `as` keeps TypeScript from narrowing them to these first values.
  let reply = null as string | null;
  let endReason = "internal_error" as RunEndReason;

  const onEvent = (event: RunEvent) => {
    if (event.kind === "activity" && event.activity !== "working") {
      output.progress(ACTIVITY_WORDS[event.activity]);
    } else if (event.kind === "notice") {
      output.progress(event.text);
    } else if (event.kind === "run_result") {
      endReason = event.endReason;
    } else if (event.kind === "item") {
      const { item } = event;
      if (item.kind === "tool_call") titles.set(item.id, item.title);
      if (item.kind === "tool_output") output.progress(`${item.error ? "✗" : "✓"} ${titles.get(item.callItemId) ?? "Tool call"}`);
      if (item.kind === "assistant") reply = item.text;
    }
  };

  // Shown as a run's notices are, as if they had come before the run.
  for (const text of session.info.notices) onEvent({ kind: "notice", text });

  // A stop while the session was starting, such as while MCP servers start, comes before there's a run to cancel.
  if (stop.aborted) {
    output.progress(`Stopped: ${STOP_REASONS.cancelled}.`);
    return 1;
  }

  const cancel = () => void session.cancel();
  stop.addEventListener("abort", cancel, { once: true });

  try {
    await session.run(args.task, onEvent);
  } finally {
    stop.removeEventListener("abort", cancel);
  }

  if (reply !== null) output.reply(reply);

  if (endReason !== "completed") {
    output.progress(`Stopped: ${STOP_REASONS[endReason]}.`);
    return 1;
  }

  return 0;
}
