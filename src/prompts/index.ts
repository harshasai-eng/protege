import type { Mode, RunStopReason, Task } from "../protocol/index.ts";

export const INSTRUCTIONS: string = "";

/** The model's current mode, then its tasks if it has any. */
export function reminderText(mode: Mode, tasks: Task[]): string {
  const lines = [modeText(mode)];

  if (tasks.length > 0) {
    lines.push("", "Your tasks:", ...tasks.map(({ task, status }) => `- ${task} (${status.replace("_", " ")})`));
  }

  return lines.join("\n");
}

function modeText(mode: Mode): string {
  switch (mode) {
    case "ask":
      return "You're in Ask mode: the user approves each file change and command before it runs.";
    case "plan":
      return "You're in Plan mode: you can read and run commands, but not change files. Write your plan, then call submit_plan.";
    case "auto":
      return "You're in Auto mode: file changes and commands run without asking.";
  }
}

export const CLEARED = "Item cleared.";

/** Asks the model to summarize the conversation so far, so it can continue from the summary. */
export const SUMMARY_INSTRUCTION =
  "Summarize this conversation so you can continue from the summary alone; the earlier messages will " +
  "be removed. Include the user's goal, the progress and key decisions so far, constraints and preferences " +
  "the user stated, what remains to be done, and anything needed to continue, such as file paths, " +
  "names and numbers. Be concise and structured.";

/** What the model reads in place of the conversation a compaction summarized. */
export function compactionText(summary: string): string {
  return `Earlier work in this conversation was summarized to save space:\n\n${summary}`;
}

/** A clear's own text, which the model reads after the outputs it cleared. */
export const CLEAR_NOTE =
  "Older tool outputs were cleared to save space; their calls remain. Run a tool again if you need its output.";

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
