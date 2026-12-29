import { resolve } from "node:path";
import type { ProtegePaths } from "../config/index.ts";
import {
  fileOperations,
  type EditFileOptions,
  type FileResult,
  type FindFilesOptions,
  type FoundFiles,
  type ImageContent,
  type ReadFileOptions,
  type SearchFilesOptions,
  type SearchMatches,
  type ViewImageOptions,
  type WriteFileOptions,
} from "./file-operations.ts";
import { runSandboxed } from "./sandbox.ts";

export { checkSandbox, MAX_OUTPUT_BYTES } from "./sandbox.ts";

export { checkRuntime, runtimePaths, RUNTIME_VERSION } from "./runtime.ts";
export type { FileResult } from "./file-operations.ts";

export type WorkspaceAccess = "read_only" | "read_write";

export interface Workspace {
  /** Reads UTF-8 text inside the sandbox, under the same restrictions as runCommand. Lines keep their original
   *  endings, and nothing past offset+limit or EOF is read. */
  readFile(options: ReadFileOptions): Promise<FileResult<string>>;
  /** Creates or replaces a UTF-8 file and any missing parent folders. Never half-written. */
  writeFile(options: WriteFileOptions): Promise<FileResult<null>>;
  /** Replaces the single exact occurrence of oldText, following the file's line endings.
   *  Writes through a temp file and rename, so the file is never half-written. */
  editFile(options: EditFileOptions): Promise<FileResult<null>>;
  /** Returns the image upright, at most 2048 px on its long edge, as PNG or JPEG without metadata. */
  viewImage(options: ViewImageOptions): Promise<FileResult<ImageContent>>;
  /** Up to 100 lines matching a regex, sorted by path. Skips hidden and .gitignore'd files. */
  searchFiles(options: SearchFilesOptions): Promise<FileResult<SearchMatches>>;
  /** Up to 300 paths matching a glob, sorted. Skips hidden and .gitignore'd files. */
  findFiles(options: FindFilesOptions): Promise<FileResult<FoundFiles>>;
  /** Cancel the entire process group. Refuse to start if required restrictions are unavailable. */
  runCommand(options: CommandOptions): Promise<CommandResult>;
}

export function localWorkspaceId(directory: string): string {
  return resolve(directory);
}

export function createWorkspace(options: {
  workspaceId: string;
  paths: ProtegePaths;
  access: WorkspaceAccess;
}): Workspace {
  const sandbox = { root: options.workspaceId, paths: options.paths, access: options.access };

  return {
    ...fileOperations(sandbox),

    async runCommand(request) {
      const result = await runSandboxed(sandbox, request);

      return {
        output: result.output.combined().toString(),
        truncated: result.output.truncated,
        exitCode: result.exitCode,
        ended: result.ended,
      };
    },
  };
}

export type CommandOptions = {
  command: string;
  timeoutMs: number;
  signal: AbortSignal;
};

export type CommandResult = {
  output: string;
  truncated: boolean;
  exitCode: number | null;
  ended: "exited" | "timeout" | "cancelled";
};
