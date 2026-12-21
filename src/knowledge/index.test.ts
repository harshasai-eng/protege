import { expect, test } from "vitest";
import { NO_LESSONS } from "../prompts/index.ts";
import { learnedFor } from "./index.ts";

test("the placeholder says there are no lessons yet, once per view, and adds no tools", async () => {
  const first = await learnedFor({ summary: "Close March", inView: { knowledge: [], tools: [] } });

  expect(first).toEqual({
    knowledge: { kind: "knowledge", content: { text: NO_LESSONS }, metadata: { summary: "Close March" } },
    tools: [],
  });

  const again = await learnedFor({ summary: "Close March", inView: { knowledge: [NO_LESSONS], tools: [] } });

  expect(again.knowledge).toBeNull();
  expect(again.tools).toEqual([]);
});
