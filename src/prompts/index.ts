import type { Mode, RunStopReason, Task } from "../protocol/index.ts";

export const INSTRUCTIONS: string = "";

export function reminderText(mode: Mode, tasks: Task[]): string { throw new Error("not built yet"); }

export const CLEARED = "Item cleared.";

export const NO_LESSONS = "No lessons from past sessions yet";

/** Tells the model, in later runs, why this run stopped early. */
export function stoppedText(endReason: RunStopReason): string {
  switch (endReason) {
    case "cancelled":
      return "The user stopped this run. A tool that was running may have partly finished.";
    case "interrupted":
      return "This run was interrupted before it finished. A tool that was running may have partly finished.";
    case "turn_limit":
      return "This run stopped after reaching the turn limit.";
    case "context_limit":
      return "This run stopped because the conversation no longer fit in the model's context.";
    case "output_limit":
      return "This run stopped because the response reached the output limit. Its tool calls were not run.";
    case "content_filtered":
      return "This run stopped because a content filter blocked the response.";
    case "provider_unavailable":
      return "This run stopped because the model provider couldn't be reached.";
    case "provider_error":
      return "This run stopped because the model provider returned an error.";
    case "internal_error":
      return "This run stopped because of an error in Protege.";
  }
}

/** The output recorded for a tool call that never ran because the run stopped first. */
export const TOOL_NOT_RUN = "Not run: the run stopped before this tool call started.";

export const COMPACTION_INSTRUCTION: string = "";

export const TASK_SUMMARY_INSTRUCTION: string = "";

/** Marks where a command's output was cut; the full output is in the named artifact. */
export function cutNote(name: string): string {
  return `[… The middle of this output was cut to fit. The full output is saved as ${name}; read it with read_artifact. …]`;
}

export const PROTECTED_PATH: string = "";

export const PLAN_MODE_BLOCKED = "Not run: Plan mode doesn't allow changing files.";

/** The output of a call the user declined, with their reason if they gave one. */
export function declinedText(feedback?: string): string {
  return feedback ? `The user declined this call: ${feedback}` : "The user declined this call.";
}

/** The output of an approved plan: the model carries on in the mode the user chose. */
/** call_agent's output when the sub-agent ended without a final reply. */
export const SUBAGENT_NO_REPLY = "The sub-agent finished without a reply.";

/** call_agent's output when the sub-agent's run stopped early. */
export function subagentStoppedText(endReason: RunStopReason): string {
  return `The sub-agent stopped before finishing (${endReason}).`;
}

export function planApprovedText(mode: Mode): string {
  const name = mode === "auto" ? "Auto" : mode === "ask" ? "Ask" : "Plan";
  return `The user approved your plan. You're in ${name} mode now: carry it out.`;
}

/** Replaces a read, search or image output over the limit; these can be repeated more narrowly. */
export function outputTooLargeText(length: number, limit: number): string {
  return `The output was ${length} characters, over the ${limit} limit. Request a smaller part.`;
}
