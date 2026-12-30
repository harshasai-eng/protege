import type { UserAnswer, Mode, ToolError, UserRequest } from "../protocol/index.ts";
import { declinedText, PLAN_MODE_BLOCKED, toolQuestion } from "../prompts/index.ts";
import type { Image, SessionKind, ToolDefinition } from "../storage/index.ts";
import type { Workspace } from "../workspace/index.ts";
import type { PreparedCall, Tool } from "./define.ts";
import { checkPermission } from "./permissions.ts";
import { SESSION_TOOLS } from "./session-tools.ts";
import { WORKSPACE_TOOLS } from "./workspace-tools.ts";

export { mcpTools } from "./mcp-tools.ts";

const BUILT_IN_TOOLS: Tool[] = [...WORKSPACE_TOOLS, ...SESSION_TOOLS];

/** The built-in tools a session of this kind offers the model, which the prompt lists. Other tools reach the
 *  model through added_tools */
export function listBuiltInTools(kind: SessionKind): ToolDefinition[] {
  return BUILT_IN_TOOLS.filter((tool) => offered(tool, kind)).map((tool) => tool.definition);
}

/** Every tool one engine can run, built-in or not, looked up by name. */
export interface Tools {
  /** A short label for the client, such as "Edit README.md". A call that can't run is titled by its name */
  title(call: ToolCall): string;
  /** Over the output limit: "artifact" output is saved in full, "error" output is replaced by an error */
  overflow(name: string): "artifact" | "error";
  /** Checks the call's arguments, asks the permission gate, runs it. Never throws: a failure is ToolResult.error */
  run(call: ToolCall, context: ToolContext): Promise<ToolResult>;
  /** The tools beyond the built-ins, which reach the model through added_tools rather than the prompt: all of them
   *  at the start without tool search, or those search_tools finds */
  available: ToolDefinition[];
}

export type RunTool = Tools["run"];

/** The built-ins plus extra, such as the MCP tools this engine offers. The functions close over one map rather
 *  than using this, so each still works when taken off the object */
export function createTools(extra: Tool[] = []): Tools {
  const tools = new Map<string, Tool>([...BUILT_IN_TOOLS, ...extra].map((tool) => [tool.definition.name, tool]));

  return {
    available: extra.map((tool) => tool.definition),
    title: (call) => {
      const found = prepare(tools, call);
      return "problem" in found ? call.name : found.prepared.title;
    },
    overflow: (name) => tools.get(name)?.overflow ?? "error",
    run: (call, context) => runTool(tools, call, context),
  };
}

/** Yes/no questions about the context, answered with the probability of yes for each, in order. Session binds the
 *  provider's classify to the run, as it does for knowledge. */
export type ClassifyForSearch = (request: { context: string; questions: string[] }) => Promise<number[]>;

/** The probability of yes at which a tool is found, as for a knowledge page. */
const CUTOFF = 0.5;
/** The most tools one search finds: a few sharp matches, as other harnesses' searches return by default. */
export const MAX_TOOLS_FOUND = 5;
/** The most tools one search asks about: classify takes at most 400 questions (provider's MAX_QUESTIONS, which tools
 *  can't import). api offers no more than these, so none is left unsearched without the user being told. */
export const MAX_TOOLS_ASKED = 400;
/** How much of a tool's description its question carries, as much as a knowledge page's description may have. An
 *  MCP server's can run long. */
const MAX_QUESTION_DESCRIPTION_CHARS = 1_024;

/** The tools the query needs that aren't in view yet, best first, at most MAX_TOOLS_FOUND. */
export async function searchTools(input: {
  query: string;
  tools: ToolDefinition[];
  toolsInView: string[];
  classify: ClassifyForSearch;
}): Promise<ToolDefinition[]> {
  const { query, toolsInView, classify } = input;
  const tools = input.tools.slice(0, MAX_TOOLS_ASKED);
  const questions = tools.map((tool) => toolQuestion(tool.name, tool.description.slice(0, MAX_QUESTION_DESCRIPTION_CHARS)));

  // Every tool is asked about, those in view too, and dropped after, as knowledge does with its pages.
  const answers = await classify({ context: query, questions });

  return (
    tools
      .map((tool, index) => ({ tool, probability: answers[index] ?? 0 }))
      .filter(({ tool, probability }) => probability >= CUTOFF && !toolsInView.includes(tool.name))
      // Highest first; sort is stable, so ties stay in the engine's order.
      .sort((a, b) => b.probability - a.probability)
      .slice(0, MAX_TOOLS_FOUND)
      .map(({ tool }) => tool)
  );
}

/** Only interactive sessions ask the user. Sub-agents don't start sub-agents of their own. */
function offered(tool: Tool, kind: SessionKind): boolean {
  if (tool.needsUser && kind !== "interactive") {
    return false;
  }

  return kind !== "subagent" || tool.definition.name !== "call_agent";
}

export type ToolCall = { name: string; arguments: string };

async function runTool(tools: Map<string, Tool>, call: ToolCall, context: ToolContext): Promise<ToolResult> {
  try {
    const found = prepare(tools, call);

    // A bad call goes back to the model to fix, so it never reaches the gate.
    if ("problem" in found) {
      return { output: found.problem, error: "invalid_call", image: null };
    }

    const { tool, prepared } = found;

    // A tool this session doesn't offer is refused like an unknown one, so a worker can't wait on a question.
    if (!offered(tool, context.kind)) {
      return { output: noSuchTool(call.name), error: "invalid_call", image: null };
    }

    const decision = checkPermission(context.mode, tool.effect);

    if (decision === "deny") {
      return { output: PLAN_MODE_BLOCKED, error: "declined", image: null };
    }

    if (decision === "ask") {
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

/** Finds the tool and checks the model's arguments, which arrive as a JSON string. */
function prepare(tools: Map<string, Tool>, call: ToolCall): { tool: Tool; prepared: PreparedCall } | { problem: string } {
  const tool = tools.get(call.name);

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

/** For a made-up name, a tool this kind of session doesn't offer, and one whose server isn't running now. */
function noSuchTool(name: string): string {
  return `There is no tool named ${name} in this session. If the task needs it, say so.`;
}

export interface ToolContext {
  readonly kind: SessionKind;
  readonly workspace: Workspace;
  readonly mode: Mode;
  readonly signal: AbortSignal;
  /** Asks you, and waits for respond() */
  ask(request: UserRequest): Promise<UserAnswer>;
  /** An approved plan: switches the mode; resolves once saved, fails if the save fails */
  setMode(mode: Mode): Promise<void>;
  /** read_artifact: a file saved for this session ("57.txt"); none = no such file */
  readArtifact(name: string): Promise<Uint8Array | null>;
  /** call_agent: runs a sub-agent on the task to its end and gives back its final reply */
  runSubagent(task: string): Promise<ToolResult>;
  /** search_tools: finds the tools the query needs, which the model sees from its next call */
  searchTools(query: string): Promise<ToolResult>;
  /** Records an error the tool swallowed, for whoever looks into it later. Never throws */
  logError(error: unknown, where: string): void;
}

export type ToolResult = {
  output: string;
  error: ToolError | null;
  image: Image | null;
};
