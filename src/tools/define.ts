import { z } from "zod";
import type { Json } from "../protocol/index.ts";
import type { ToolDefinition } from "../storage/index.ts";
import type { ToolContext, ToolResult } from "./index.ts";
import type { ToolEffect } from "./permissions.ts";

/** One tool as the runner sees it: its arguments' types are checked inside prepare. */
export type Tool = {
  definition: ToolDefinition;
  effect: ToolEffect;
  /** What happens when the output is over the limit: saved as an artifact, or an error. */
  overflow: "artifact" | "error";
  /** Asks the user, so workers, which never ask, don't get it. */
  needsUser: boolean;
  /** Checks the model's arguments; a prepared call can be titled, shown for approval and run. */
  prepare(args: unknown): PreparedCall | { problem: string };
};

export type PreparedCall = {
  title: string;
  /** Shown with an approval request, under the title */
  detail: string | undefined;
  run(context: ToolContext): Promise<ToolResult>;
};

type ToolSpec<Schema extends z.ZodType> = {
  name: string;
  description: string;
  effect: ToolEffect;
  overflow: "artifact" | "error";
  needsUser?: boolean;
  /** Every field required, null for "not given", no others: what strict tool calling accepts. */
  schema: Schema;
  title(args: z.infer<Schema>): string;
  detail?(args: z.infer<Schema>): string;
  run(args: z.infer<Schema>, context: ToolContext): Promise<ToolResult>;
};

/** One schema gives both the definition the model sees and the check on what it sends back. */
export function defineTool<Schema extends z.ZodType>(spec: ToolSpec<Schema>): Tool {
  // The $schema marker says which JSON Schema version; providers don't want it.
  const { $schema, ...parameters } = z.toJSONSchema(spec.schema) as Record<string, Json>;

  return {
    // A tool without arguments still lists none as required, as strict tool calling expects.
    definition: { name: spec.name, description: spec.description, parameters: { required: [], ...parameters } },
    effect: spec.effect,
    overflow: spec.overflow,
    needsUser: spec.needsUser ?? false,

    prepare(args) {
      const parsed = spec.schema.safeParse(args);

      if (!parsed.success) {
        return { problem: z.prettifyError(parsed.error) };
      }

      const valid = parsed.data;

      return {
        title: spec.title(valid),
        detail: spec.detail?.(valid),
        run: (context) => spec.run(valid, context),
      };
    },
  };
}
