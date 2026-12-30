import { expect, test } from "vitest";
import { fit, fitFolder, homeRelative, modeColor, nextMode, preview, scrollTo, sessionRows, took, when } from "./format.ts";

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

  const now = new Date("2026-12-20T09:00:00");
  const [short, long] = sessionRows(sessions, 100, now);
  expect(short?.label).toBe("Close the March books".padEnd(36));
  expect(long?.label).toBe("Draft the board pack for the Q1 rev…");
  expect(short?.detail).toBe("  Finance             yesterday");

  expect(sessionRows(sessions, 50, now)[0]?.detail).toBe("  yesterday");
});

test("a run's time reads in seconds, then minutes, then hours, and never as nothing", () => {
  expect(took(200)).toBe("1s");
  expect(took(59_000)).toBe("59s");
  expect(took(60_000)).toBe("1m 0s");
  expect(took(130_000)).toBe("2m 10s");
  expect(took(3_725_000)).toBe("1h 2m");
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

test("only the modes that behave unlike Ask have a color", () => {
  expect([modeColor("ask"), modeColor("auto"), modeColor("plan")]).toEqual([undefined, "yellow", "cyan"]);
});

test("dates go from today's time to days ago to the date, by calendar day", () => {
  const now = new Date("2026-12-23T00:30:00");

  expect(when("2026-12-23T00:05:00", now)).toBe("today 00:05");
  // Under an hour before, but yesterday on the calendar.
  expect(when("2026-12-22T23:50:00", now)).toBe("yesterday");
  expect(when("2026-12-17T12:00:00", now)).toBe("6 days ago");
  expect(when("2026-12-16T12:00:00", now)).toBe("Dec 16");
  expect(when("2025-12-31T12:00:00", now)).toBe("Dec 31, 2025");
  // A clock that was set back.
  expect(when("2026-12-24T12:00:00", now)).toBe("Dec 24");
});

test("a folder that doesn't fit keeps its end, and goes when there's no room", () => {
  expect(fitFolder("~/books", 12)).toBe("~/books");
  expect(fitFolder("~/Documents/clients/acme", 14)).toBe("…/clients/acme");
  expect(fitFolder("~/Documents/clients/acme", 11)).toBeNull();
});
