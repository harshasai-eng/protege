import { expect, test } from "vitest";
import { NO_LESSONS } from "../prompts/index.ts";
import { searchKnowledge } from "./index.ts";

test("the placeholder says there are no lessons yet, once per view", async () => {
  expect(await searchKnowledge({ summary: "Close March", added: [] })).toEqual({
    kind: "knowledge",
    content: { text: NO_LESSONS },
    metadata: { summary: "Close March" },
  });
  expect(await searchKnowledge({ summary: "Close March", added: [NO_LESSONS] })).toBeNull();
});
