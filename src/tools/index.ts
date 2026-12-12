// tools/index.ts: the tools the model can call
//
// session/ calls these; a tool never reaches up into session/. When a tool needs the session (to ask you,
// change the tasks or the mode, or start a sub-agent), it calls a function the session handed it in ToolContext.
//
// Contents:
//   1. The tool list: builtInTools(), searchTools()
//   2. Running a call: toolTitle(), runTool()
//   3. What a running tool gets: ToolContext
//   4. What a tool gives back: ToolResult

import type { Answer, Mode, Task, ToolError, UserRequest } from "../api/index.ts";
import type { DraftItem, Image, ToolDefinition } from "../storage/index.ts";

// ── 1. The tool list ──

/** The built-in tools, as the model sees them; saved in the session's prompt */
export function builtInTools(): ToolDefinition[] { throw new Error("not built yet"); }

/** Tool search: an added_tools item, or none. added: the names of tools still in the model's view.
 *  Today a placeholder that gives back none */
export async function searchTools(input: { summary: string; added: string[] }): Promise<DraftItem | null> { throw new Error("not built yet"); }


// ── 2. Running a call ──

/** A call as a tool sees it: everything else comes through ToolContext */
export type ToolCall = { name: string; arguments: string };

/** One line for the client ("Read src/totals.ts"); never fails: falls back to the tool's name */
export function toolTitle(call: ToolCall): string { throw new Error("not built yet"); }

/** Runs one call: checks its arguments, asks the permission gate, runs it.
 *  Never throws: a failure is ToolResult.error */
export async function runTool(call: ToolCall, context: ToolContext): Promise<ToolResult> { throw new Error("not built yet"); }


// ── 3. What a running tool gets ──

/** Handed over by session/: what a tool may know and the session's functions it may call */
export interface ToolContext {
  readonly cwd: string;
  readonly home: string;    // the home folder: run_command passes it to runCommand
  readonly mode: Mode;      // the mode when this call's batch formed
  readonly signal: AbortSignal; // the run's cancel
  /** Asks you, and waits for respond() */
  ask(request: UserRequest): Promise<Answer>;
  /** update_tasks: replaces the task list; resolves once saved, fails if the save fails */
  setTasks(tasks: Task[]): Promise<void>;
  /** An approved plan: switches the mode; resolves once saved, fails if the save fails */
  setMode(mode: Mode): Promise<void>;
  /** read_artifact: a file saved for this session ("57.txt"); none = no such file */
  readArtifact(name: string): Promise<Uint8Array | null>;
  /** call_agent: runs a sub-agent on the task and gives back its result */
  runSubagent(task: string): Promise<ToolResult>;
}


// ── 4. What a tool gives back ──

export type ToolResult = {
  output: string;           // the full text; the session caps it
  error: ToolError | null;  // none = success
  image: Image | null;      // view_image only; the session saves it
};