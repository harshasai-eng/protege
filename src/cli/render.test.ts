import { stripVTControlCharacters } from "node:util";
import { describe, expect, test } from "vitest";
import type { RunEvent } from "../api/index.ts";
import { parseApproval, parseMode, parsePlanAnswer, parseQuestionAnswer, pickDomain, renderDomains, renderEvent } from "./render.ts";

/** The text as a terminal would show it, without colors. */
function shown(event: RunEvent): string | null {
  const text = renderEvent(event);
  return text === null ? null : stripVTControlCharacters(text);
}

describe("the transcript", () => {
  test("shows replies, calls, and the start of each output", () => {
    expect(shown({ kind: "item", item: { id: 2, kind: "assistant", text: "Done." } })).toBe("Done.");
    expect(shown({ kind: "item", item: { id: 3, kind: "tool_call", tool: "edit_file", title: "Edit README.md" } })).toBe("• Edit README.md");
    expect(shown({ kind: "item", item: { id: 4, kind: "tool_output", callItemId: 3, output: "a\nb\nc\nd\ne" } })).toBe(
      "  a\n  b\n  c\n  … 2 more lines",
    );
    expect(shown({ kind: "item", item: { id: 5, kind: "tool_output", callItemId: 3, output: "ok" } })).toBe("  ok");
  });

  test("shows tasks, mode changes, background activity and why a run stopped", () => {
    const tasks = [
      { task: "Read the report", status: "completed" },
      { task: "Fix the totals", status: "in_progress" },
      { task: "Write a summary", status: "pending" },
    ] as const;

    expect(shown({ kind: "tasks_updated", tasks: [...tasks] })).toBe("[x] Read the report\n[~] Fix the totals\n[ ] Write a summary");
    expect(shown({ kind: "mode_changed", mode: "auto" })).toBe("Mode: Auto");
    expect(shown({ kind: "activity", activity: "retrying" })).toBe("retrying…");
    expect(shown({ kind: "item", item: { id: 9, kind: "compaction" } })).toBe("(earlier conversation summarized)");
    expect(shown({ kind: "item", item: { id: 9, kind: "stopped", endReason: "cancelled" } })).toBe("Stopped: you cancelled the run");
  });

  test("hides what's for the model, the user's own message, requests and the run's end", () => {
    const hidden: RunEvent[] = [
      { kind: "item", item: { id: 1, kind: "user", text: "Hi" } },
      { kind: "item", item: { id: 2, kind: "reasoning" } },
      { kind: "item", item: { id: 3, kind: "reminder", text: "You're in Ask mode." } },
      { kind: "item", item: { id: 4, kind: "clear" } },
      { kind: "activity", activity: "working" },
      { kind: "request", callItemId: 5, request: { kind: "plan" } },
      { kind: "run_result", endReason: "cancelled" },
    ];

    for (const event of hidden) {
      expect(renderEvent(event)).toBeNull();
    }
  });
});

describe("choosing a domain", () => {
  const domains = [{ name: "Finance" }, { name: "Customer support" }];

  test("lists them numbered", () => {
    expect(renderDomains(domains)).toBe("Domains:\n  1  Finance\n  2  Customer support");
  });

  test("a number or a name picks one; a new name creates it; nothing asks again", () => {
    expect(pickDomain("2", domains)).toEqual({ name: "Customer support", create: false });
    expect(pickDomain(" finance ", domains)).toEqual({ name: "Finance", create: false });
    expect(pickDomain("Hiring", domains)).toEqual({ name: "Hiring", create: true });
    expect(pickDomain("7", domains)).toEqual({ name: "7", create: true });
    expect(pickDomain("  ", domains)).toBeNull();
  });
});

describe("answering", () => {
  test("an approval: yes, no, or no with what to do instead", () => {
    expect(parseApproval("Y")).toEqual({ kind: "approval", approved: true });
    expect(parseApproval("no")).toEqual({ kind: "approval", approved: false });
    expect(parseApproval(" use the other file ")).toEqual({ kind: "approval", approved: false, feedback: "use the other file" });
    expect(parseApproval("")).toBeNull();
  });

  test("a question: an option's number, or the user's own words", () => {
    const options = ["Monthly", "Weekly"];

    expect(parseQuestionAnswer("2", options)).toBe("Weekly");
    expect(parseQuestionAnswer("every day", options)).toBe("every day");
    expect(parseQuestionAnswer("3", options)).toBe("3");
    expect(parseQuestionAnswer(" ", options)).toBeNull();
  });

  test("a plan: carry it out in Ask or Auto, decline, or give feedback", () => {
    expect(parsePlanAnswer("1")).toEqual({ kind: "plan", approved: true, mode: "ask" });
    expect(parsePlanAnswer("2")).toEqual({ kind: "plan", approved: true, mode: "auto" });
    expect(parsePlanAnswer("n")).toEqual({ kind: "plan", approved: false });
    expect(parsePlanAnswer("skip step 3")).toEqual({ kind: "plan", approved: false, feedback: "skip step 3" });
    expect(parsePlanAnswer("")).toBeNull();
  });

  test("a mode", () => {
    expect(parseMode(" Plan")).toBe("plan");
    expect(parseMode("fast")).toBeNull();
  });
});
