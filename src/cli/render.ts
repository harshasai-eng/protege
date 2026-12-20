import { styleText } from "node:util";
import type { ClientItem, Domain, Mode, RunEvent, RunStopReason, SessionOutcome, SessionSummary, Task, UserAnswer } from "../api/index.ts";

/** How many lines of a tool's output the transcript shows. */
const OUTPUT_LINES = 3;

// styleText leaves the text plain when the output isn't a terminal or NO_COLOR is set.
export const dim = (text: string) => styleText("dim", text);
export const warn = (text: string) => styleText("yellow", text);
const failed = (text: string) => styleText("red", text);

/** What the transcript shows for an event; none = nothing. Requests are asked, not shown. */
export function renderEvent(event: RunEvent): string | null {
  switch (event.kind) {
    case "item":
      return renderItem(event.item);
    case "activity":
      return event.activity === "retrying" || event.activity === "compacting" ? dim(`${event.activity}…`) : null;
    case "mode_changed":
      return `Mode: ${modeName(event.mode)}`;
    case "tasks_updated":
      return renderTasks(event.tasks);
    // A run that stops early has already shown its stopped item.
    case "request":
    case "run_result":
      return null;
  }
}

function renderItem(item: ClientItem): string | null {
  switch (item.kind) {
    case "assistant":
      return item.text;
    case "tool_call":
      return `• ${item.title}`;
    case "tool_output":
      return renderOutput(item.output, item.error !== undefined);
    case "compaction":
      return dim("(earlier conversation summarized)");
    case "stopped":
      return warn(`Stopped: ${STOP_REASONS[item.endReason]}`);
    // The user's own message is already on screen; the rest is for the model.
    case "user":
    case "reasoning":
    case "web_search":
    case "reminder":
    case "knowledge":
    case "clear":
    case "added_tools":
    case "other":
      return null;
  }
}

/** The first lines, indented under their call, and how many more there are. */
function renderOutput(output: string, error: boolean): string {
  const lines = output.split("\n");
  const shown = lines.slice(0, OUTPUT_LINES).map((line) => `  ${line}`);

  if (lines.length > OUTPUT_LINES) {
    shown.push(`  … ${lines.length - OUTPUT_LINES} more lines`);
  }

  const text = shown.join("\n");
  return error ? failed(text) : dim(text);
}

function renderTasks(tasks: Task[]): string {
  const marks = { pending: "[ ]", in_progress: "[~]", completed: "[x]" };
  return tasks.map(({ task, status }) => `${marks[status]} ${task}`).join("\n");
}

const STOP_REASONS: Record<RunStopReason, string> = {
  cancelled: "you cancelled the run",
  interrupted: "the run was interrupted",
  turn_limit: "the run reached its turn limit",
  context_limit: "the conversation got too long for the model",
  output_limit: "the reply hit the model's output limit",
  content_filtered: "a content filter blocked the reply",
  provider_unavailable: "the model provider couldn't be reached",
  provider_error: "the model provider returned an error",
  internal_error: "an error in Protege",
};

export function modeName(mode: Mode): string {
  return mode === "ask" ? "Ask" : mode === "plan" ? "Plan" : "Auto";
}

/** 1 it worked, 2 it didn't; nothing typed backs out and keeps the session open. none = neither, so ask again */
export function parseOutcome(input: string): SessionOutcome | "back" | null {
  const text = input.trim();

  if (text === "") return "back";
  if (text === "1") return "success";
  if (text === "2") return "failure";
  return null;
}

/** "plan" → plan mode; anything else isn't one. */
export function parseMode(input: string): Mode | null {
  const mode = input.trim().toLowerCase();
  return mode === "ask" || mode === "plan" || mode === "auto" ? mode : null;
}

/** This folder's open sessions, numbered, most recently active first. */
export function renderSessions(sessions: SessionSummary[]): string {
  const lines = sessions.map(({ title, domain, lastActiveAt }, index) => `  ${index + 1}  ${title} · ${domain} · ${when(lastActiveAt)}`);
  return ["Open sessions here:", ...lines].join("\n");
}

/** "Dec 19, 17:39", in the computer's time zone. */
function when(iso: string): string {
  return new Date(iso).toLocaleString("en-US", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });
}

/** A number resumes that session; nothing starts a new one. none = neither, so ask again */
export function pickSession(input: string, sessions: SessionSummary[]): { resume: string } | "new" | null {
  const text = input.trim();

  if (text === "") {
    return "new";
  }

  const picked = /^\d+$/.test(text) ? sessions[Number(text) - 1] : undefined;
  return picked ? { resume: picked.id } : null;
}

/** A resumed session's last run, your messages included, and how many messages came before it. */
export function renderHistory(items: ClientItem[]): string | null {
  const lastStart = items.findLastIndex((item) => item.kind === "user");

  if (lastStart === -1) {
    return null;
  }

  const earlier = items.slice(0, lastStart).filter((item) => item.kind === "user").length;
  const lines = items.slice(lastStart).flatMap((item) => {
    const text = item.kind === "user" ? `> ${item.text}` : renderItem(item);
    return text === null ? [] : [text];
  });

  return [...(earlier > 0 ? [dim(`(${earlier} earlier ${earlier === 1 ? "message" : "messages"})`)] : []), ...lines].join("\n");
}

/** Numbered, most recently used first. */
export function renderDomains(domains: Domain[]): string {
  return ["Domains:", ...domains.map(({ name }, index) => `  ${index + 1}  ${name}`)].join("\n");
}

/** A number picks that domain; a name picks a domain with that name (ignoring case) or creates one.
 *  none = nothing typed */
export function pickDomain(input: string, domains: Domain[]): { name: string; create: boolean } | null {
  const text = input.trim();
  const picked = /^\d+$/.test(text) ? domains[Number(text) - 1] : domains.find(({ name }) => name.toLowerCase() === text.toLowerCase());

  if (picked) {
    return { name: picked.name, create: false };
  }

  return text === "" ? null : { name: text, create: true };
}

/** y or yes approves; n or no declines; anything else declines with it as feedback. none = nothing typed */
export function parseApproval(input: string): UserAnswer | null {
  const text = input.trim();
  const word = text.toLowerCase();

  if (text === "") return null;
  if (word === "y" || word === "yes") return { kind: "approval", approved: true };
  if (word === "n" || word === "no") return { kind: "approval", approved: false };
  return { kind: "approval", approved: false, feedback: text };
}

/** An option's number picks it; anything else is the answer in the user's own words. none = nothing typed */
export function parseQuestionAnswer(input: string, options: string[]): string | null {
  const text = input.trim();
  const option = /^\d+$/.test(text) ? options[Number(text) - 1] : undefined;
  return option ?? (text === "" ? null : text);
}

/** 1 carries the plan out in Ask mode, 2 in Auto; n or no declines; anything else is feedback.
 *  none = nothing typed */
export function parsePlanAnswer(input: string): UserAnswer | null {
  const text = input.trim();
  const word = text.toLowerCase();

  if (text === "") return null;
  if (text === "1") return { kind: "plan", approved: true, mode: "ask" };
  if (text === "2") return { kind: "plan", approved: true, mode: "auto" };
  if (word === "n" || word === "no") return { kind: "plan", approved: false };
  return { kind: "plan", approved: false, feedback: text };
}
