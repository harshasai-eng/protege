import { expect, test } from "vitest";
import { capToolOutput, MAX_TOOL_OUTPUT_CHARS } from "./index.ts";

test("an output within the limit passes through with a token estimate", () => {
  expect(capToolOutput("12345678", 7, "error")).toEqual({ output: "12345678", tokens: 2, cut: false });

  const atLimit = "x".repeat(MAX_TOOL_OUTPUT_CHARS);
  expect(capToolOutput(atLimit, 7, "error")).toMatchObject({ output: atLimit, cut: false });
});

test("an error-overflow output over the limit is replaced by a request to narrow it", () => {
  const capped = capToolOutput("x".repeat(MAX_TOOL_OUTPUT_CHARS + 1), 7, "error");

  expect(capped).toMatchObject({ cut: true, output: expect.stringContaining("Request a smaller part") });
  expect(capped.output.length).toBeLessThan(200);
});

test("an artifact-overflow output keeps its start and end, with a note naming the artifact", () => {
  const output = "a".repeat(30_000) + "b".repeat(30_000) + "c".repeat(30_000);
  const capped = capToolOutput(output, 57, "artifact");

  expect(capped.cut).toBe(true);
  expect(capped.output.startsWith("a".repeat(25_000) + "\n\n[")).toBe(true);
  expect(capped.output.endsWith("]\n\n" + "c".repeat(25_000))).toBe(true);
  expect(capped.output).toContain("saved as 57.txt");
});
