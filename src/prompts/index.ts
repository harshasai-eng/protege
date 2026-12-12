// prompts/index.ts: every word Protege adds to the conversation for the model
//
// Fixed text is a constant; text that depends on something is a plain function. Uses no other folder.
// A tool's own description stays with the tool, in tools/.
//
// Contents:
//   1. The instructions
//   2. Notes added to the conversation
//   3. Summary instructions
//   4. Tool output text

import type { Mode, StopReason, Task } from "../api/index.ts";

// ── 1. The instructions ──

/** The instructions at the start of every request; saved in the session's prompt */
export const INSTRUCTIONS: string = "";


// ── 2. Notes added to the conversation ──

/** A reminder item's text: the mode and the task list */
export function reminderText(mode: Mode, tasks: Task[]): string { throw new Error("not built yet"); }

/** What a cleared item shows in place of its content */
export const CLEARED = "Item cleared.";

/** The knowledge item's text until learning ships */
export const NO_LESSONS = "No lessons from past sessions yet";

/** A stopped item's text: why the run ended early */
export function stoppedText(endReason: StopReason): string { throw new Error("not built yet"); }


// ── 3. Summary instructions ──

/** For compaction: summarize the older conversation in detail */
export const COMPACTION_INSTRUCTION: string = "";

/** For a run's first request: a short summary of the task, for knowledge and tool search */
export const TASK_SUMMARY_INSTRUCTION: string = "";


// ── 4. Tool output text ──

/** Added to a cut output: where the full text is saved (name: "57.txt") and how to read it (read_artifact) */
export function cutNote(name: string): string { throw new Error("not built yet"); }

/** A blocked call's output, for permissions/' protected_path */
export const PROTECTED_PATH: string = "";

/** A blocked call's output, for permissions/' plan_mode */
export const PLAN_MODE_BLOCKED: string = "";

/** Added to an image output whose artifact is gone */
export const IMAGE_MISSING = "image missing";