import { expect, test, vi } from "vitest";
import { searchTools } from "./search.ts";

const tool = (name: string, description = `${name} things`) => ({ name, description, parameters: {} });

test("tool search asks about every tool and keeps the new ones at or above the cutoff, best first", async () => {
  const tools = ["crm_find", "crm_add", "notes_search", "mail_send"].map((name) => tool(name));
  const classify = vi.fn(async () => [0.6, 0.9, 0.49, 0.95]);

  const { tools: found } = await searchTools(tools, { query: "find a customer", exclude: ["mail_send"] }, classify);

  // Asked about mail_send too, though it's excluded: judged next to the rest, then dropped.
  expect(classify).toHaveBeenCalledWith({
    context: "find a customer",
    questions: tools.map((one) => `Does the task need this tool? ${one.name}: ${one.description}`),
  });
  expect(found.map((one) => one.name)).toEqual(["crm_add", "crm_find"]);
});

test("tool search makes no call when there are no tools, or all are excluded", async () => {
  const classify = vi.fn(async () => [1]);

  expect(await searchTools([], { query: "q", exclude: [] }, classify)).toEqual({ tools: [] });
  expect(await searchTools([tool("crm_find")], { query: "q", exclude: ["crm_find"] }, classify)).toEqual({ tools: [] });
  expect(classify).not.toHaveBeenCalled();
});

test("tool search finds at most 5 tools, the most likely", async () => {
  const tools = ["a", "b", "c", "d", "e", "f", "g"].map((name) => tool(name));
  const classify = vi.fn(async () => [0.6, 0.7, 0.8, 0.9, 0.95, 0.5, 0.99]);

  const { tools: found } = await searchTools(tools, { query: "q", exclude: [] }, classify);

  expect(found.map((one) => one.name)).toEqual(["g", "e", "d", "c", "b"]);
});

test("tool search asks with at most 1,024 characters of a description, and ties keep the engine's order", async () => {
  const tools = [tool("long", "d".repeat(2_000)), tool("short")];
  const classify = vi.fn(async (_request: { context: string; questions: string[] }) => [0.7, 0.7]);

  const { tools: found } = await searchTools(tools, { query: "q", exclude: [] }, classify);

  expect(classify.mock.calls[0]?.[0].questions[0]).toBe(`Does the task need this tool? long: ${"d".repeat(1_024)}`);
  expect(found.map((one) => one.name)).toEqual(["long", "short"]);
});

test("tool search asks about at most the first 400 tools, which is all classify takes", async () => {
  const tools = Array.from({ length: 401 }, (_, n) => tool(`t${n}`));
  const classify = vi.fn(async ({ questions }: { context: string; questions: string[] }) => questions.map(() => 0));

  await searchTools(tools, { query: "q", exclude: [] }, classify);

  expect(classify.mock.calls[0]?.[0].questions).toHaveLength(400);
});
