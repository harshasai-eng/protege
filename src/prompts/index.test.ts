import { expect, test } from "vitest";
import type { SessionKind } from "../storage/index.ts";
import { listBuiltInTools } from "../tools/index.ts";
import { instructionsFor, mcpServersText, modeText, SUMMARY_INSTRUCTION, TASK_SUMMARY_INSTRUCTION } from "./index.ts";

const kinds: SessionKind[] = ["interactive", "worker", "subagent"];
const allTools = listBuiltInTools("interactive").map((tool) => tool.name);

test.each(kinds)("the %s instructions name no tool that kind doesn't have", (kind) => {
  const offered = listBuiltInTools(kind).map((tool) => tool.name);
  const missing = allTools.filter((name) => !offered.includes(name));

  for (const name of missing) {
    expect(instructionsFor(kind)).not.toContain(name);
  }
});

test("reminders, which every kind gets, name only tools every kind has", () => {
  const everywhere = listBuiltInTools("subagent").map((tool) => tool.name);
  const notEverywhere = allTools.filter((name) => !everywhere.includes(name));

  const lines = [...(["ask", "plan", "auto"] as const).map(modeText), mcpServersText([]), mcpServersText(["notes"])];

  for (const line of lines) {
    for (const name of notEverywhere) {
      expect(line).not.toContain(name);
    }
  }
});

test("each kind shares the same start, so they differ only in who the session works for", () => {
  const [interactive, worker, subagent] = kinds.map(instructionsFor);
  const base = interactive?.slice(0, interactive.lastIndexOf("\n\n"));

  expect(worker?.startsWith(`${base}\n\n`)).toBe(true);
  expect(subagent?.startsWith(`${base}\n\n`)).toBe(true);
  expect(new Set([interactive, worker, subagent]).size).toBe(3);
});

test("a compaction summary has fixed headings, so the open work always has a place: progress and next steps", () => {
  for (const heading of ["Goal", "Constraints and preferences", "Progress", "Key decisions", "Next steps", "Critical context"]) {
    expect(SUMMARY_INSTRUCTION).toContain(`\n## ${heading}\n`);
  }
});

test("both summary instructions say to answer in text, since the summary call can still call tools", () => {
  for (const instruction of [SUMMARY_INSTRUCTION, TASK_SUMMARY_INSTRUCTION]) {
    expect(instruction).toContain("Answer in text only; don't call any tools.");
  }
});
