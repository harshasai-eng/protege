import type { McpServers, McpTool } from "../mcp/index.ts";
import type { JsonObject } from "../protocol/index.ts";
import type { Tool } from "./define.ts";

/** MCP tools as ordinary tools, so the runner, the permission gate and the output limit treat them as they treat
 *  the built-ins. call: the servers' call, which returns a tool's result and throws only on a cancel */
export function mcpTools(catalog: McpTool[], call: McpServers["call"]): Tool[] {
  return catalog.map((entry) => mcpTool(entry, call));
}

function mcpTool(entry: McpTool, call: McpServers["call"]): Tool {
  // The $schema marker says which JSON Schema version; providers don't want it. OpenAI requires properties, which
  // servers may leave out for a tool without arguments, so it's added as Codex and pi add it; Anthropic requires
  // type: "object", and refuses anyOf, oneOf and allOf at the top, which pi and Hermes drop. They usually only say
  // which fields are required together, and the server checks that itself. Nested ones stay.
  const { $schema, anyOf, oneOf, allOf, ...rest } = entry.parameters;
  const parameters: Record<string, unknown> = { ...rest, type: rest.type ?? "object", properties: rest.properties ?? {} };

  return {
    // Not strict: servers' schemas rarely meet its rules, and the server checks the arguments itself.
    definition: {
      name: entry.name,
      description: entry.description,
      parameters: parameters as JsonObject,
      strict: false,
    },
    effect: entry.readOnly ? "read" : "write",
    overflow: "artifact",
    needsUser: false,

    prepare(args) {
      // The server checks the rest, and its error says what's wrong better than a check here could.
      if (typeof args !== "object" || args === null || Array.isArray(args)) {
        return { problem: "The arguments must be a JSON object." };
      }

      const input = args as Record<string, unknown>;

      return {
        title: `Use ${entry.server}: ${entry.tool}`,
        detail: argumentLines(input),
        run: (context) => call(entry.name, input, context.signal),
      };
    },
  };
}

/** One line per argument, for an approval: strings as they are, anything else as JSON. None gives no detail. */
function argumentLines(args: Record<string, unknown>): string | undefined {
  const lines = Object.entries(args).map(([key, value]) => `${key}: ${typeof value === "string" ? value : JSON.stringify(value)}`);
  return lines.length > 0 ? lines.join("\n") : undefined;
}
