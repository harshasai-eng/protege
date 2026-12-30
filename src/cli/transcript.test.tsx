import { render } from "ink-testing-library";
import { expect, test } from "vitest";
import type { Entry } from "./chat-state.ts";
import { EntryView } from "./transcript.tsx";

function shown(entry: Entry, columns: number): string[] {
  const { lastFrame } = render(<EntryView entry={entry} spaced={false} folder="~/books" columns={columns} />);
  return (lastFrame() ?? "").split("\n").map((line) => line.trimEnd());
}

test("your message wraps under its first word, not under the ›", () => {
  const lines = shown({ key: "you", kind: "you", text: "Reconcile the March bank feed against the ledger" }, 24);

  expect(lines[0]).toBe(" › Reconcile the March");
  // The band's padding and "› " make three columns before the text, on every line.
  expect(lines.slice(1).every((line) => line.startsWith("   ") && line[3] !== " ")).toBe(true);
});

test("a long tool title stays on one line, cut with …", () => {
  // Wider than the test terminal's 100 columns.
  const title = `Run python reconcile.py ${"--account operating ".repeat(5)}--verbose`;
  const lines = shown({ key: "call", kind: "call", title, output: "", failed: false }, 100);

  expect(lines[0]).toMatch(/^ {2}✓ Run python .*…$/);
  expect(lines[1] ?? "").not.toContain("verbose");
});
