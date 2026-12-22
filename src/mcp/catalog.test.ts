import { createHash } from "node:crypto";
import { expect, test } from "vitest";
import type { Tool } from "@modelcontextprotocol/client";
import { buildCatalog } from "./catalog.ts";

function tool(name: string, extra: Partial<Tool> = {}): Tool {
  return { name, inputSchema: { type: "object" }, ...extra };
}

function names(servers: { server: string; tools: Tool[] }[]): string[] {
  return buildCatalog(servers).catalog.map((found) => found.name);
}

function hash(server: string, name: string): string {
  return createHash("sha256").update(`${server}\0${name}`).digest("hex").slice(0, 8);
}

test("a name is mcp__<server>__<tool>, with everything but letters, digits and _ turned into _", () => {
  expect(names([{ server: "my.server", tools: [tool("query.data"), tool("create-issue"), tool("ok_name2")] }])).toEqual([
    "mcp__my_server__query_data",
    "mcp__my_server__create_issue",
    "mcp__my_server__ok_name2",
  ]);
});

test("a name over 64 characters is cut and given a hash of the original names, the same every time", () => {
  const long = "a".repeat(70);
  const [name] = names([{ server: "github", tools: [tool(long)] }]);

  expect(name).toHaveLength(64);
  expect(name).toBe(`mcp__github__${"a".repeat(64 - "mcp__github__".length - 9)}_${hash("github", long)}`);
  expect(names([{ server: "github", tools: [tool(long)] }])).toEqual([name]);
});

test("a name already taken gets a hash; the first to arrive, by config then server order, keeps the clean one", () => {
  expect(
    names([
      { server: "files", tools: [tool("get.data"), tool("get_data")] },
      { server: "files_", tools: [] },
      { server: "my-server", tools: [tool("x")] },
      { server: "my_server", tools: [tool("x")] },
    ]),
  ).toEqual([
    "mcp__files__get_data",
    `mcp__files__get_data_${hash("files", "get_data")}`,
    "mcp__my_server__x",
    `mcp__my_server__x_${hash("my_server", "x")}`,
  ]);
});

test("a tool a server lists twice is kept once", () => {
  expect(names([{ server: "notes", tools: [tool("search"), tool("search", { description: "Again" })] }])).toEqual(["mcp__notes__search"]);
});

test("each entry keeps the original names, the description (or none), the input schema as sent, and whether it's read-only", () => {
  const schema = { type: "object" as const, properties: { query: { type: "string" } } };

  expect(
    buildCatalog([
      {
        server: "my.notes",
        tools: [
          tool("search", { description: "Search", inputSchema: schema, annotations: { readOnlyHint: true } }),
          tool("create-note"),
          tool("wipe", { annotations: { readOnlyHint: true, destructiveHint: true } }),
          tool("tidy", { annotations: { readOnlyHint: false } }),
        ],
      },
    ]).catalog,
  ).toEqual([
    { name: "mcp__my_notes__search", server: "my.notes", tool: "search", description: "Search", parameters: schema, readOnly: true },
    { name: "mcp__my_notes__create_note", server: "my.notes", tool: "create-note", description: "", parameters: { type: "object" }, readOnly: false },
    { name: "mcp__my_notes__wipe", server: "my.notes", tool: "wipe", description: "", parameters: { type: "object" }, readOnly: false },
    { name: "mcp__my_notes__tidy", server: "my.notes", tool: "tidy", description: "", parameters: { type: "object" }, readOnly: false },
  ]);
});

test("the routes lead each model name back to its server and the tool as listed", () => {
  const { routes } = buildCatalog([{ server: "my.server", tools: [tool("query.data"), tool("query_data")] }]);

  expect([...routes]).toEqual([
    ["mcp__my_server__query_data", { server: "my.server", tool: tool("query.data") }],
    [`mcp__my_server__query_data_${hash("my.server", "query_data")}`, { server: "my.server", tool: tool("query_data") }],
  ]);
});
