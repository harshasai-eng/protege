import { z } from "zod";
import { defineTool, type Tool } from "./define.ts";

const readArtifact = defineTool({
  name: "read_artifact",
  description:
    "Reads a file Protege saved for this session, such as the full output of a command that was cut " +
    '("57.txt"). Use offset and limit to read part of it.',
  effect: "read",
  overflow: "error",
  schema: z.strictObject({
    name: z.string().min(1).describe('The artifact\'s name, such as "57.txt"'),
    offset: z.number().int().min(1).nullable().describe("First line to read, counted from 1; null = 1"),
    limit: z.number().int().min(1).nullable().describe("Most lines to read; null = to the end"),
  }),
  title: (args) => `Read ${args.name}`,
  async run(args, context) {
    const bytes = await context.readArtifact(args.name);

    if (bytes === null) {
      return { output: `There is no artifact named ${args.name}.`, error: "failed", image: null };
    }

    // Each line keeps its ending, like read_file.
    const lines = new TextDecoder().decode(bytes).split(/(?<=\n)/);
    const offset = args.offset ?? 1;
    const end = args.limit === null ? undefined : offset - 1 + args.limit;
    const text = lines.slice(offset - 1, end).join("");

    return { output: text || `No lines at or after line ${offset}.`, error: null, image: null };
  },
});

/** Tools that work through the session rather than the workspace. */
export const SESSION_TOOLS: Tool[] = [readArtifact];
