import { expect, test } from "vitest";
import { fit, homeRelative, nextMode, preview, scrollTo, sessionRows, toTerminal } from "./format.ts";

test("the window scrolls only when the selection leaves it", () => {
  // Moving within rows 0–7 of a window of 8 keeps it where it is.
  expect(scrollTo(0, 7, 8)).toBe(0);
  // One past the bottom scrolls by one, keeping the selection on the last row.
  expect(scrollTo(0, 8, 8)).toBe(1);
  // Moving back up inside the window doesn't move it.
  expect(scrollTo(4, 6, 8)).toBe(4);
  // Above the top scrolls up to the selection.
  expect(scrollTo(4, 3, 8)).toBe(3);
});

test("session rows line up, cut long titles, and drop the domain when narrow", () => {
  const sessions = [
    { id: "a", title: "Close the March books", domain: "Finance", lastActiveAt: "2026-12-19T17:39:00" },
    { id: "b", title: "Draft the board pack for the Q1 review", domain: "Finance", lastActiveAt: "2026-12-17T11:05:00" },
  ];

  const [short, long] = sessionRows(sessions, 100);
  expect(short?.label).toBe("Close the March books".padEnd(32));
  expect(long?.label).toBe("Draft the board pack for the Q1…");
  expect(short?.detail).toBe("  Finance           Dec 19, 17:39");

  expect(sessionRows(sessions, 50)[0]?.detail).toBe("  Dec 19, 17:39");
});

test("fit cuts with an ellipsis or pads", () => {
  expect(fit("abcdef", 4)).toBe("abc…");
  expect(fit("ab", 4)).toBe("ab  ");
});

test("a preview shows the first lines and whether there are more", () => {
  expect(preview("a\nb\nc\n", 2)).toEqual({ lines: ["a", "b"], more: true });
  expect(preview("a\nb\n", 2)).toEqual({ lines: ["a", "b"], more: false });
  expect(preview("", 2)).toEqual({ lines: [], more: false });
});

test("the home folder shows as ~", () => {
  expect(homeRelative("/Users/me/work", "/Users/me")).toBe("~/work");
  expect(homeRelative("/Users/me", "/Users/me")).toBe("~");
  expect(homeRelative("/Users/meg", "/Users/me")).toBe("/Users/meg");
});

test("Shift+Tab cycles Ask, Auto, Plan", () => {
  expect([nextMode("ask"), nextMode("auto"), nextMode("plan")]).toEqual(["auto", "plan", "ask"]);
});

test("Markdown becomes terminal text without its markup", () => {
  const text = toTerminal("# Plan\n\n1. Read the **feed**\n2. Reconcile", 60);

  expect(text).toContain("Plan");
  expect(text).not.toContain("#");
  expect(text).toContain("feed");
  expect(text).not.toContain("**");
});
