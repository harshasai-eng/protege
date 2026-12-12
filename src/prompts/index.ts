import type { Mode, RunStopReason, Task } from "../protocol/index.ts";

export const INSTRUCTIONS: string = "";

export function reminderText(mode: Mode, tasks: Task[]): string { throw new Error("not built yet"); }

export const CLEARED = "Item cleared.";

export const NO_LESSONS = "No lessons from past sessions yet";

export function stoppedText(endReason: RunStopReason): string { throw new Error("not built yet"); }

export const COMPACTION_INSTRUCTION: string = "";

export const TASK_SUMMARY_INSTRUCTION: string = "";

export function cutNote(name: string): string { throw new Error("not built yet"); }

export const PROTECTED_PATH: string = "";

export const PLAN_MODE_BLOCKED: string = "";

export const IMAGE_MISSING = "image missing";
