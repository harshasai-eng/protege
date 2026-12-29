import { z } from "zod";
import { runtimePaths } from "./runtime.ts";
import { runSandboxed, type SandboxOptions } from "./sandbox.ts";

const TIMEOUT_MS = 30_000;

export type FileError = { code: z.infer<typeof helperError>["code"] | "timeout" | "cancelled"; message: string };

/** Expected failures are values. A broken helper or sandbox throws. */
export type FileResult<T> = { ok: true; value: T } | { ok: false; error: FileError };

export type ReadFileOptions = {
  /** Relative to the workspace root, or absolute */
  path: string;
  /** First line to return, counted from 1 */
  offset: number;
  /** Most lines to return; null = to the end of the file */
  limit: number | null;
  signal: AbortSignal;
};

export type WriteFileOptions = {
  /** Relative to the workspace root, or absolute */
  path: string;
  /** Written exactly as given, as UTF-8 */
  content: string;
  signal: AbortSignal;
};

export type EditFileOptions = {
  /** Relative to the workspace root, or absolute */
  path: string;
  /** Must occur exactly once. \n matches \r\n in a file that uses \r\n. */
  oldText: string;
  newText: string;
  signal: AbortSignal;
};

export type ViewImageOptions = {
  /** Relative to the workspace root, or absolute */
  path: string;
  signal: AbortSignal;
};

/** Upright, at most 2048 px on the long edge, without metadata. data is base64. */
export type ImageContent = {
  mediaType: "image/png" | "image/jpeg";
  data: string;
  width: number;
  height: number;
};

export type SearchFilesOptions = {
  /** A ripgrep (Rust) regular expression */
  pattern: string;
  /** A file or folder to search; null = the whole workspace */
  path: string | null;
  /** Only search files matching this glob, such as "*.md". Can include .gitignore'd files, never hidden ones. */
  glob: string | null;
  ignoreCase: boolean;
  signal: AbortSignal;
};

/** truncated: more lines matched than were returned. */
export type SearchMatches = {
  matches: { path: string; line: number; text: string }[];
  truncated: boolean;
  warning: string | null;
};

export type FindFilesOptions = {
  /** A glob such as "*.csv" (any depth) or "reports/*.md" (one folder).
   *  Can include .gitignore'd files, never hidden ones. */
  pattern: string;
  /** A folder to search; null = the whole workspace */
  path: string | null;
  signal: AbortSignal;
};

/** truncated: more files matched than were returned. */
export type FoundFiles = { paths: string[]; truncated: boolean; warning: string | null };

const helperError = z.object({
  code: z.enum([
    "not_found",
    "is_directory",
    "permission_denied",
    "not_text",
    "not_a_directory",
    "no_match",
    "ambiguous_match",
    "not_image",
    "invalid_pattern",
    "too_large",
  ]),
  message: z.string(),
});

// Stays base64 all the way to the model, which takes images as base64.
const imageContent = z.object({
  mediaType: z.enum(["image/png", "image/jpeg"]),
  data: z.base64(),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
});

const searchMatches = z.object({
  matches: z.array(z.object({ path: z.string(), line: z.number().int().positive(), text: z.string() })),
  truncated: z.boolean(),
  warning: z.string().nullable(),
});

const foundFiles = z.object({
  paths: z.array(z.string()),
  truncated: z.boolean(),
  warning: z.string().nullable(),
});

/** The helper's operations, each run in its own sandboxed process. */
export function fileOperations(sandbox: SandboxOptions) {
  return {
    readFile: ({ signal, ...args }: ReadFileOptions) =>
      run(sandbox, { operation: "read_file", ...args }, z.string(), signal),
    writeFile: ({ signal, ...args }: WriteFileOptions) =>
      run(sandbox, { operation: "write_file", ...args }, z.null(), signal),
    editFile: ({ signal, ...args }: EditFileOptions) =>
      run(sandbox, { operation: "edit_file", ...args }, z.null(), signal),
    viewImage: ({ signal, ...args }: ViewImageOptions) =>
      run(sandbox, { operation: "view_image", ...args }, imageContent, signal),
    searchFiles: ({ signal, ...args }: SearchFilesOptions) =>
      run(sandbox, { operation: "search_files", ...args }, searchMatches, signal),
    findFiles: ({ signal, ...args }: FindFilesOptions) =>
      run(sandbox, { operation: "find_files", ...args }, foundFiles, signal),
  };
}

/** Sends one JSON request to the helper inside the sandbox and validates its JSON response. */
async function run<T>(
  sandbox: SandboxOptions,
  request: { operation: string; [key: string]: unknown },
  value: z.ZodType<T>,
  signal: AbortSignal,
): Promise<FileResult<T>> {
  const { python, fileOperations } = runtimePaths(sandbox.paths.runtime);

  const result = await runSandboxed(sandbox, {
    // -I ignores PYTHON* variables and user site-packages. -B writes no bytecode (the runtime is read-only).
    command: `${quote(python)} -I -B ${quote(fileOperations)}`,
    stdin: Buffer.from(JSON.stringify(request)),
    timeoutMs: TIMEOUT_MS,
    signal,
  });

  if (result.ended === "timeout") {
    return failure("timeout", `File operation took longer than ${TIMEOUT_MS / 1000} seconds`);
  }

  if (result.ended === "cancelled") {
    return failure("cancelled", "File operation was cancelled");
  }

  // A truncated response is cut mid-JSON, so report it before parsing.
  if (result.output.truncated) {
    return failure("too_large", "Result is too large; request a smaller part of the file");
  }

  if (result.exitCode !== 0) {
    throw new Error(`File helper exited with ${result.exitCode}: ${result.output.stderr().toString()}`);
  }

  const response = z.union([
    z.object({ ok: z.literal(true), value }),
    z.object({ ok: z.literal(false), error: helperError }),
  ]);

  return response.parse(JSON.parse(result.output.stdout().toString()));
}

function failure(code: FileError["code"], message: string): FileResult<never> {
  return { ok: false, error: { code, message } };
}

/** Single-quotes a value for the shell that runs the sandboxed command. */
function quote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}
