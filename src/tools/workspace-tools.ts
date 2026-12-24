import { z } from "zod";
import { MAX_OUTPUT_BYTES, type CommandResult, type FileResult } from "../workspace/index.ts";
import { defineTool, type Tool } from "./define.ts";
import type { ToolResult } from "./index.ts";

const path = z.string().describe("Relative to the workspace root, or absolute");

const readFile = defineTool({
  name: "read_file",
  description:
    "Reads a UTF-8 text file. Returns the lines exactly as they are, with no line numbers. " +
    "Use offset and limit to read part of a large file.",
  effect: "read",
  overflow: "error",
  schema: z.strictObject({
    path,
    offset: z.number().int().min(1).nullable().describe("First line to read, counted from 1; null = 1"),
    limit: z.number().int().min(1).nullable().describe("Most lines to read; null = to the end"),
  }),
  title: (args) => `Read ${args.path}`,
  async run(args, { workspace, signal }) {
    const offset = args.offset ?? 1;
    const result = await workspace.readFile({ path: args.path, offset, limit: args.limit, signal });

    return toToolResult(result, (text) => text || `No lines at or after line ${offset}.`);
  },
});

const writeFile = defineTool({
  name: "write_file",
  description:
    "Creates a UTF-8 text file, or replaces one, with exactly this content. Creates missing folders. " +
    "For a change to part of a file, use edit_file.",
  effect: "write",
  overflow: "error",
  schema: z.strictObject({ path, content: z.string() }),
  title: (args) => `Write ${args.path}`,
  detail: (args) => args.content,
  async run(args, { workspace, signal }) {
    const result = await workspace.writeFile({ path: args.path, content: args.content, signal });
    return toToolResult(result, () => `Wrote ${args.path}`);
  },
});

const editFile = defineTool({
  name: "edit_file",
  description:
    "Replaces one exact occurrence of oldText with newText. oldText must appear exactly once: " +
    "include enough surrounding lines to make it unique.",
  effect: "write",
  overflow: "error",
  schema: z.strictObject({ path, oldText: z.string().min(1), newText: z.string() }),
  title: (args) => `Edit ${args.path}`,
  detail: (args) => `${prefixLines("- ", args.oldText)}\n${prefixLines("+ ", args.newText)}`,
  async run(args, { workspace, signal }) {
    const { path, oldText, newText } = args;
    const result = await workspace.editFile({ path, oldText, newText, signal });
    return toToolResult(result, () => `Edited ${path}`);
  },
});

const viewImage = defineTool({
  name: "view_image",
  description: "Shows you an image file, such as a PNG, JPEG or screenshot.",
  effect: "read",
  overflow: "error",
  schema: z.strictObject({ path }),
  title: (args) => `View ${args.path}`,
  async run(args, { workspace, signal }) {
    const result = await workspace.viewImage({ path: args.path, signal });

    if (!result.ok) {
      return toToolResult(result, () => "");
    }

    const { mediaType, data, width, height } = result.value;
    return { output: `${args.path} (${width}×${height})`, error: null, image: { mediaType, data } };
  },
});

const grep = defineTool({
  name: "grep",
  description:
    "Searches file contents for a regular expression (ripgrep syntax). Returns matching lines as " +
    "path:line: text, sorted by path. Skips hidden and .gitignore'd files.",
  effect: "read",
  overflow: "error",
  schema: z.strictObject({
    pattern: z.string().min(1),
    path: z.string().nullable().describe("A file or folder to search; null = the whole workspace"),
    glob: z.string().nullable().describe('Only search files matching this glob, such as "*.md"; null = all'),
    ignoreCase: z.boolean(),
  }),
  title: (args) => `Search for "${args.pattern}"${args.path ? ` in ${args.path}` : ""}`,
  async run(args, { workspace, signal }) {
    const result = await workspace.searchFiles({ ...args, signal });

    return toToolResult(result, ({ matches, truncated, warning }) => {
      const lines = matches.map((match) => `${match.path}:${match.line}: ${match.text}`);
      if (lines.length === 0) lines.push("No matches.");
      if (truncated) lines.push(`(Showing the first ${matches.length} matches; narrow the search for more.)`);
      if (warning) lines.push(`Warning: ${warning}`);
      return lines.join("\n");
    });
  },
});

const glob = defineTool({
  name: "glob",
  description:
    'Finds files whose paths match a glob: "*.csv" matches at any depth, "reports/*.md" in one folder. ' +
    "Returns paths sorted, skipping hidden and .gitignore'd files.",
  effect: "read",
  overflow: "error",
  schema: z.strictObject({
    pattern: z.string().min(1),
    path: z.string().nullable().describe("A folder to search; null = the whole workspace"),
  }),
  title: (args) => `Find ${args.pattern}${args.path ? ` in ${args.path}` : ""}`,
  async run(args, { workspace, signal }) {
    const result = await workspace.findFiles({ ...args, signal });

    return toToolResult(result, ({ paths, truncated, warning }) => {
      const lines = paths.length > 0 ? [...paths] : ["No files found."];
      if (truncated) lines.push(`(Showing the first ${paths.length} files; narrow the pattern for more.)`);
      if (warning) lines.push(`Warning: ${warning}`);
      return lines.join("\n");
    });
  },
});

const DEFAULT_TIMEOUT_SECONDS = 120;
const MAX_TIMEOUT_SECONDS = 600;

const runCommand = defineTool({
  name: "run_command",
  description:
    "Runs a shell command in the workspace folder, without network access, and returns its combined " +
    "output and exit code. Use it for listing, moving or deleting files, running scripts, builds and tests. " +
    `Stops after ${DEFAULT_TIMEOUT_SECONDS} seconds unless you set timeoutSeconds, at most ${MAX_TIMEOUT_SECONDS}. ` +
    "Long output is cut in the middle and saved in full for read_artifact.",
  effect: "execute",
  overflow: "artifact",
  schema: z.strictObject({
    command: z.string().min(1),
    timeoutSeconds: z
      .number()
      .int()
      .min(1)
      .max(MAX_TIMEOUT_SECONDS)
      .nullable()
      .describe(`Seconds before the command is stopped; null = ${DEFAULT_TIMEOUT_SECONDS}`),
  }),
  title: (args) => `Run ${firstLine(args.command)}`,
  detail: (args) => args.command,
  async run(args, { workspace, signal }) {
    const seconds = args.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS;
    const result = await workspace.runCommand({ command: args.command, timeoutMs: seconds * 1000, signal });

    return { output: describeCommand(result, seconds), error: commandError(result), image: null };
  },
});

export const WORKSPACE_TOOLS: Tool[] = [readFile, writeFile, editFile, viewImage, grep, glob, runCommand];

/** The output, then how the command ended. A non-zero exit is information, not a tool failure. */
function describeCommand(result: CommandResult, seconds: number): string {
  const lines = [result.output.trimEnd() || "(no output)"];

  if (result.truncated) {
    lines.push(`(The middle of the output was dropped: a command keeps at most ${MAX_OUTPUT_BYTES / 1024 / 1024} MiB.)`);
  }

  if (result.ended === "timeout") {
    lines.push(`Stopped: it ran past its ${seconds}-second timeout.`);
  } else if (result.ended === "cancelled") {
    lines.push("Cancelled.");
  } else {
    lines.push(result.exitCode === null ? "Ended without an exit code." : `Exit code ${result.exitCode}`);
  }

  return lines.join("\n");
}

function commandError(result: CommandResult): ToolResult["error"] {
  return result.ended === "exited" ? null : result.ended;
}

/** A command's first line, short enough for a title. */
function firstLine(command: string): string {
  const line = command.trim().split("\n")[0] ?? "";
  return line.length > 60 ? `${line.slice(0, 60)}…` : line;
}

/** A success becomes text for the model; an expected failure becomes its message and error code. */
function toToolResult<T>(result: FileResult<T>, describe: (value: T) => string): ToolResult {
  if (result.ok) {
    return { output: describe(result.value), error: null, image: null };
  }

  const { code, message } = result.error;
  const error = code === "timeout" || code === "cancelled" ? code : "failed";
  return { output: message, error, image: null };
}

function prefixLines(prefix: string, text: string): string {
  return text
    .split("\n")
    .map((line) => prefix + line)
    .join("\n");
}
