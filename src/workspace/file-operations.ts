import { z } from "zod";
import { runtimePaths } from "./runtime.ts";
import { runSandboxed, type SandboxOptions } from "./sandbox.ts";

const TIMEOUT_MS = 30_000;

export type FileError = {
  code:
    | "not_found"
    | "is_directory"
    | "permission_denied"
    | "not_text"
    | "already_exists"
    | "not_a_directory"
    | "no_match"
    | "ambiguous_match"
    | "not_image"
    | "too_large"
    | "timeout"
    | "cancelled";
  message: string;
};

/** Expected failures are values. A broken helper or sandbox throws. */
export type FileResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: FileError };

export type ReadFileOptions = {
  /** Relative to the workspace root, or absolute */
  path: string;
  /** First line to return, counted from 1 */
  offset: number;
  /** Most lines to return; null = to the end of the file */
  limit: number | null;
  signal: AbortSignal;
};

/** Lines keep their original endings. */
export type FileContent = { content: string; totalLines: number };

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

/** Upright, at most 2048 px on the long edge, without metadata. */
export type ImageContent = {
  mediaType: "image/png" | "image/jpeg";
  bytes: Uint8Array;
  width: number;
  height: number;
};

const helperError = z.object({
  code: z.enum([
    "not_found",
    "is_directory",
    "permission_denied",
    "not_text",
    "already_exists",
    "not_a_directory",
    "no_match",
    "ambiguous_match",
    "not_image",
    "too_large",
  ]),
  message: z.string(),
});

const fileContent = z.object({
  content: z.string(),
  totalLines: z.number().int().nonnegative(),
});

// The wire carries base64 text; callers get bytes.
const imageContent = z
  .object({
    mediaType: z.enum(["image/png", "image/jpeg"]),
    data: z.base64(),
    width: z.number().int().positive(),
    height: z.number().int().positive(),
  })
  .transform(({ data, ...image }): ImageContent => ({
    ...image,
    bytes: Buffer.from(data, "base64"),
  }));

export function readFile(
  sandbox: SandboxOptions,
  options: ReadFileOptions,
): Promise<FileResult<FileContent>> {
  const { path, offset, limit, signal } = options;

  return runFileOperation(
    sandbox,
    { operation: "read_file", path, offset, limit },
    fileContent,
    signal,
  );
}

export function writeFile(
  sandbox: SandboxOptions,
  options: WriteFileOptions,
): Promise<FileResult<null>> {
  const { path, content, signal } = options;

  return runFileOperation(
    sandbox,
    { operation: "write_file", path, content },
    z.null(),
    signal,
  );
}

export function editFile(
  sandbox: SandboxOptions,
  options: EditFileOptions,
): Promise<FileResult<null>> {
  const { path, oldText, newText, signal } = options;

  return runFileOperation(
    sandbox,
    { operation: "edit_file", path, oldText, newText },
    z.null(),
    signal,
  );
}

export function viewImage(
  sandbox: SandboxOptions,
  options: ViewImageOptions,
): Promise<FileResult<ImageContent>> {
  const { path, signal } = options;

  return runFileOperation(
    sandbox,
    { operation: "view_image", path },
    imageContent,
    signal,
  );
}

/** Sends one JSON request to the helper inside the sandbox and validates its JSON response. */
async function runFileOperation<T>(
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
    throw new Error(
      `File helper exited with ${result.exitCode}: ${result.output.stderr().toString()}`,
    );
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
