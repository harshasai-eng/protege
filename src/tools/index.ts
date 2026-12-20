import type { UserAnswer, Mode, Task, ToolError, UserRequest } from "../protocol/index.ts";
import { declinedText, PLAN_MODE_BLOCKED } from "../prompts/index.ts";
import type { ItemBody, Image, SessionKind, ToolDefinition } from "../storage/index.ts";
import type { Workspace } from "../workspace/index.ts";
import type { PreparedCall, Tool } from "./define.ts";
import { checkPermission } from "./permissions.ts";
import { SESSION_TOOLS } from "./session-tools.ts";
import { WORKSPACE_TOOLS } from "./workspace-tools.ts";

const TOOLS = new Map<string, Tool>(
  [...WORKSPACE_TOOLS, ...SESSION_TOOLS].map((tool) => [tool.definition.name, tool]),
);

/** The tools a session of this kind offers the model. */
export function listBuiltInTools(kind: SessionKind): ToolDefinition[] {
  return [...TOOLS.values()].filter((tool) => offered(tool, kind)).map((tool) => tool.definition);
}

/** Only interactive sessions ask the user. Sub-agents don't start sub-agents of their own. */
function offered(tool: Tool, kind: SessionKind): boolean {
  if (tool.needsUser && kind !== "interactive") {
    return false;
  }

  return kind !== "subagent" || tool.definition.name !== "call_agent";
}

type AddedToolsItem = Extract<ItemBody, { kind: "added_tools" }>;

/** Tool search: the tools this task needs that the model can't see yet, possibly none. summary: the task
 *  summary. added: the names of tools still in the model's view. Its definitions stay within context's
 *  MAX_ADDED_TOOLS_CHARS; how many tools that is, the search decides. Today a placeholder that adds none */
export async function searchTools(input: { summary: string; added: string[] }): Promise<AddedToolsItem> {
  return { kind: "added_tools", content: { tools: [] }, metadata: { summary: input.summary } };
}

export type ToolCall = { name: string; arguments: string };

/** A short label for the client, such as "Edit README.md". A call that can't run is titled by its name. */
export function buildToolTitle(call: ToolCall): string {
  const found = prepare(call);
  return "problem" in found ? call.name : found.prepared.title;
}

/** Over the output limit: "artifact" output is saved in full, "error" output is replaced by an error. */
export function toolOverflow(name: string): "artifact" | "error" {
  return TOOLS.get(name)?.overflow ?? "error";
}

/** Runs one call: checks its arguments, asks the permission gate, runs it.
 *  Never throws: a failure is ToolResult.error */
export async function runTool(call: ToolCall, context: ToolContext): Promise<ToolResult> {
  try {
    const found = prepare(call);

    // A bad call goes back to the model to fix, so it never reaches the gate.
    if ("problem" in found) {
      return { output: found.problem, error: "invalid_call", image: null };
    }

    const { tool, prepared } = found;

    // A tool this session doesn't offer is refused like an unknown one, so a worker can't wait on a question.
    if (!offered(tool, context.kind)) {
      return { output: noSuchTool(call.name), error: "invalid_call", image: null };
    }

    const decision = checkPermission({ mode: context.mode, effect: tool.effect });

    if (decision.kind === "deny") {
      return { output: PLAN_MODE_BLOCKED, error: "declined", image: null };
    }

    if (decision.kind === "ask") {
      const { title, detail } = prepared;
      const answer = await context.ask({ kind: "approval", title, ...(detail !== undefined && { detail }) });
      const approved = answer.kind === "approval" && answer.approved;

      if (!approved) {
        const feedback = "feedback" in answer ? answer.feedback : undefined;
        return { output: declinedText(feedback), error: "declined", image: null };
      }
    }

    return await prepared.run(context);
  } catch (error) {
    // A tool that throws is a bug, unless the run was cancelled while it waited.
    if (context.signal.aborted) {
      return { output: "Cancelled.", error: "cancelled", image: null };
    }

    context.logError(error, `tool ${call.name}`);
    return { output: "Protege couldn't run this tool.", error: "internal_error", image: null };
  }
}

export type RunTool = typeof runTool;

/** Finds the tool and checks the model's arguments, which arrive as a JSON string. */
function prepare(call: ToolCall): { tool: Tool; prepared: PreparedCall } | { problem: string } {
  const tool = TOOLS.get(call.name);

  if (!tool) {
    return { problem: noSuchTool(call.name) };
  }

  let args: unknown;

  try {
    args = JSON.parse(call.arguments);
  } catch {
    return { problem: "The arguments aren't valid JSON." };
  }

  const prepared = tool.prepare(args);
  return "problem" in prepared ? prepared : { tool, prepared };
}

function noSuchTool(name: string): string {
  return `There is no tool named ${name}.`;
}

export interface ToolContext {
  readonly kind: SessionKind;
  readonly workspace: Workspace;
  readonly mode: Mode;
  readonly signal: AbortSignal;
  /** Asks you, and waits for respond() */
  ask(request: UserRequest): Promise<UserAnswer>;
  /** update_tasks: replaces the task list; resolves once saved, fails if the save fails */
  setTasks(tasks: Task[]): Promise<void>;
  /** An approved plan: switches the mode; resolves once saved, fails if the save fails */
  setMode(mode: Mode): Promise<void>;
  /** read_artifact: a file saved for this session ("57.txt"); none = no such file */
  readArtifact(name: string): Promise<Uint8Array | null>;
  /** call_agent: runs a sub-agent on the task to its end and gives back its final reply */
  runSubagent(task: string): Promise<ToolResult>;
  /** Records an error the tool swallowed, for whoever looks into it later. Never throws */
  logError(error: unknown, where: string): void;
}

export type ToolResult = {
  output: string;
  error: ToolError | null;
  image: Image | null;
};
