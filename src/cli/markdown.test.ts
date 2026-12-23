import { beforeAll, afterAll, expect, test, vi } from "vitest";
import { toTerminal } from "./markdown.ts";

// Colors on, whatever runs the tests.
beforeAll(() => void vi.stubEnv("FORCE_COLOR", "1"));
afterAll(() => void vi.unstubAllEnvs());

const plain = (markdown: string, width = 80) =>
  toTerminal(markdown, width).replace(/\u001B\[[\d;]*m/g, "").split("\n").map((line) => line.trimEnd());

const TABLE = "| Vendor | Invoice | Difference |\n|---|---|---|\n| Acme | 0326 | $1,200 |\n| Globex | none | -$310 |";

test("replies are cyan, without magenta or the colors of success, attention and failure", () => {
  const text = toTerminal(`# March\n\n## Close\n\n- Post in \`march.xlsx\`\n\n${TABLE}\n\n\`\`\`ts\nconst n = "x"; // 1\n\`\`\``, 80);

  expect(text).toContain("\u001B[36m\u001B[1mClose");
  expect(text).toContain("\u001B[36m•");
  expect(text).toContain("\u001B[36mmarch.xlsx");
  expect(text).not.toMatch(/\u001B\[3[1235]m/);
});

test("lists get bullets, aligned numbers, and nested lists under their item's text", () => {
  expect(plain("- One\n  - Inner\n- Two")).toEqual(["  • One", "    • Inner", "  • Two"]);
  expect(plain("9. Ask\n10. Post")).toEqual(["   9. Ask", "  10. Post"]);
});

test("a long item wraps under its own text, within the width", () => {
  const lines = plain("- one two three four five six seven eight", 30);

  expect(lines).toEqual(["  • one two three four five", "    six seven eight"]);
});

test("a table has one line, under its header, and lines up numbers on the right", () => {
  expect(plain(TABLE)).toEqual([
    "  Vendor   Invoice   Difference",
    "  ──────────────────────────────",
    "  Acme     0326          $1,200",
    "  Globex   none           -$310",
  ].map((line, index) => (index === 1 ? expect.stringMatching(/^ {2}─+$/) : line)));
});

test("each table is aligned on its own, and as its Markdown asks", () => {
  const lines = plain("| Total |\n|---|\n| 5 |\n\n| Vendor |\n|---|\n| Al |\n\n| Count |\n|:--|\n| 7 |");

  expect(lines).toContain("      5");
  expect(lines).toContain("  Al");
  expect(lines).toContain("  7");
});

test("a table whose rows wrap keeps the lines between them, and fits", () => {
  const long = "a note long enough that it has to wrap";
  const lines = plain(`| Vendor | Note |\n|---|---|\n| Acme | ${long} |\n| Globex | ${long} |`, 40);

  expect(lines.filter((line) => /^ +─+$/.test(line))).toHaveLength(2);
  expect(Math.max(...lines.map((line) => line.length))).toBeLessThanOrEqual(40);
});

test("a quote sits behind a bar on every line", () => {
  expect(plain("> The bank feed closes on Friday", 24)).toEqual(["  │ The bank feed closes", "  │ on Friday"]);
});
