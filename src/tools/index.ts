import type { UserAnswer, Mode, Task, ToolError, UserRequest } from "../protocol/index.ts";
import type { ItemBody, Image, ToolDefinition } from "../storage/index.ts";
import type { Workspace } from "../workspace/index.ts";

export function listBuiltInTools(): ToolDefinition[] { throw new Error("not built yet"); }

/** Tool search: an added_tools item, or none. added: the names of tools still in the model's view.
 *  Today a placeholder that gives back none */
export async function searchTools(input: { summary: string; added: string[] }): Promise<ItemBody | null> { throw new Error("not built yet"); }

export type ToolCall = { name: string; arguments: string };

export function buildToolTitle(call: ToolCall): string { throw new Error("not built yet"); }

/** Runs one call: checks its arguments, asks the permission gate, runs it.
 *  Never throws: a failure is ToolResult.error */
export async function runTool(call: ToolCall, context: ToolContext): Promise<ToolResult> { throw new Error("not built yet"); }

export type RunTool = typeof runTool;

export interface ToolContext {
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
  /** call_agent: runs a sub-agent on the task and gives back its result */
  runSubagent(task: string): Promise<ToolResult>;
}

export type ToolResult = {
  output: string;
  error: ToolError | null;
  image: Image | null;
};
