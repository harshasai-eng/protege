import { homedir } from "node:os";
import type { Mode, RunActivity, RunStopReason, SessionSummary } from "../api/index.ts";
import type { ListRow } from "./list-picker.tsx";

/** Where a list's visible window starts once `selected` moves: it scrolls only as far as needed to keep
 *  the selected row in view, so moving within the window doesn't shift it. */
export function scrollTo(start: number, selected: number, size: number): number {
  if (selected < start) return selected;
  if (selected >= start + size) return selected - size + 1;
  return start;
}

/** A session row's title and detail: title · domain · date, padded so the columns line up.
 *  Narrow terminals drop the domain. */
export function sessionRows(sessions: SessionSummary[], width: number, now = new Date()): ListRow[] {
  const narrow = width < 80;
  const titleWidth = narrow ? 24 : 36;

  return sessions.map(({ id, title, domain, lastActiveAt }) => ({
    key: id,
    label: fit(title, titleWidth),
    detail: narrow ? `  ${when(lastActiveAt, now)}` : `  ${fit(domain, 18)}  ${when(lastActiveAt, now)}`,
    search: `${title} ${domain}`,
  }));
}

/** Cut to `width` with "…", or padded to it. */
export function fit(text: string, width: number): string {
  return text.length > width ? `${text.slice(0, width - 1)}…` : text.padEnd(width);
}

/** "today 17:39", "yesterday", "3 days ago", then "Dec 12", with the year once it's another one. Days are the
 *  calendar's, in the computer's time zone: late last night is yesterday. */
export function when(iso: string, now = new Date()): string {
  const date = new Date(iso);
  const midnight = (day: Date) => new Date(day.getFullYear(), day.getMonth(), day.getDate()).getTime();
  // Rounded, since a day the clocks change isn't 24 hours.
  const days = Math.round((midnight(now) - midnight(date)) / 86_400_000);

  if (days === 0) return `today ${date.toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" })}`;
  if (days === 1) return "yesterday";
  if (days > 1 && days < 7) return `${days} days ago`;

  const year = date.getFullYear() === now.getFullYear() ? undefined : "numeric";
  return date.toLocaleDateString("en-US", { month: "short", day: "numeric", year });
}

/** The path with the home folder shown as ~. */
export function homeRelative(path: string, home = homedir()): string {
  return path === home || path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

/** A folder in at most `room` columns, cut at the start since its end says more: "…/clients/acme". null when there's
 *  too little room for it to mean anything. */
export function fitFolder(folder: string, room: number): string | null {
  if (folder.length <= room) return folder;
  return room < 12 ? null : `…${folder.slice(folder.length - room + 1)}`;
}

/** The first lines of a text and whether there are more. */
export function preview(text: string, lines: number): { lines: string[]; more: boolean } {
  const trimmed = text.replace(/\n+$/, "");
  if (trimmed === "") return { lines: [], more: false };
  const all = trimmed.split("\n");
  return { lines: all.slice(0, lines), more: all.length > lines };
}

/** Names separated by commas, on lines of at most `width`. A name is never split. */
export function nameLines(names: string[], width: number): string {
  const lines = [""];

  names.forEach((name, index) => {
    const text = index < names.length - 1 ? `${name},` : name;
    const line = lines[lines.length - 1] ?? "";
    if (line === "") lines[lines.length - 1] = text;
    else if (line.length + 1 + text.length <= width) lines[lines.length - 1] = `${line} ${text}`;
    else lines.push(text);
  });

  return lines.join("\n");
}

/** How many output lines a finished tool call shows, and how many detail lines an approval shows. */
export const OUTPUT_LINES = 2;
export const DETAIL_LINES = 4;

/** Shift+Tab's order: Ask → Auto → Plan → Ask. */
export function nextMode(mode: Mode): Mode {
  return mode === "ask" ? "auto" : mode === "auto" ? "plan" : "ask";
}

export function modeName(mode: Mode): string {
  return mode === "ask" ? "Ask" : mode === "plan" ? "Plan" : "Auto";
}

/** The modes that behave unlike Ask stand out in the footer; Ask, the default, has no color. */
export function modeColor(mode: Mode): "yellow" | "cyan" | undefined {
  return mode === "auto" ? "yellow" : mode === "plan" ? "cyan" : undefined;
}

/** How long a run took, as "Worked for" says it: seconds, then minutes and seconds, then hours and minutes. */
export function took(ms: number): string {
  // Never "0s": a run that finished took some time.
  const seconds = Math.max(1, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/** What Protege is doing, as the spinner and a worker's progress say it. */
export const ACTIVITY_WORDS: Record<RunActivity, string> = {
  working: "Working…",
  learning: "Learning…",
  compacting: "Compacting…",
  retrying: "Retrying…",
};

export const STOP_REASONS: Record<RunStopReason, string> = {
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
