import { createHash } from "node:crypto";
import type { Tool } from "@modelcontextprotocol/client";

/** One MCP tool as Protege offers it to the model. */
export type McpTool = {
  /** mcp__<server>__<tool>, safe for every provider and stable from run to run */
  name: string;
  /** The server's and the tool's own names, for people to read; a call goes by name */
  server: string;
  tool: string;
  description: string;
  /** The tool's input schema, as the server sent it */
  parameters: Record<string, unknown>;
  /** The server says it changes nothing, and doesn't also say it's destructive */
  readOnly: boolean;
};

/** Where a model name leads: the server, and the tool as it listed it, whose own name a call sends. */
export type ToolRoute = { server: string; tool: Tool };

/** Provider tool names are at most 64 characters. */
const MAX_NAME_LENGTH = 64;

/** The connected servers' tools, in config order then each server's order, with the map from each model name to
 *  where it came from. Names are never parsed back: cleaning and hashing can't be undone, so the map remembers */
export function buildCatalog(servers: { server: string; tools: Tool[] }[]): { catalog: McpTool[]; routes: Map<string, ToolRoute> } {
  const catalog: McpTool[] = [];
  const routes = new Map<string, ToolRoute>();
  const seen = new Set<string>();

  for (const { server, tools } of servers) {
    for (const tool of tools) {
      // A server that lists a tool twice would give two tools one name, which providers refuse.
      const key = `${server}\0${tool.name}`;
      if (seen.has(key)) continue;
      seen.add(key);

      const name = modelName(server, tool.name, routes);
      routes.set(name, { server, tool });

      catalog.push({
        name,
        server,
        tool: tool.name,
        description: tool.description ?? "",
        parameters: tool.inputSchema,
        readOnly: tool.annotations?.readOnlyHint === true && tool.annotations.destructiveHint !== true,
      });
    }
  }

  return { catalog, routes };
}

/** Every character outside a-z, A-Z, 0-9 and _ becomes _, so a name is also a code identifier. One that is too
 *  long or already taken is cut and given a hash of the original names, which differ even when the cleaned
 *  names don't; the first to arrive keeps the clean name */
function modelName(server: string, tool: string, taken: Map<string, ToolRoute>): string {
  const name = `mcp__${server}__${tool}`.replace(/[^A-Za-z0-9_]/g, "_");

  if (name.length <= MAX_NAME_LENGTH && !taken.has(name)) {
    return name;
  }

  const hash = createHash("sha256").update(`${server}\0${tool}`).digest("hex").slice(0, 8);
  return `${name.slice(0, MAX_NAME_LENGTH - hash.length - 1)}_${hash}`;
}
