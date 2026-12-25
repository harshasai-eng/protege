import { resolve } from "node:path";
import type { ProtegePaths } from "../config/index.ts";
import {
  editFile,
  findFiles,
  readFile,
  searchFiles,
  viewImage,
  writeFile,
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
export type {
  EditFileOptions,
  FileError,
  FileResult,
  FindFilesOptions,
  FoundFiles,
  ImageContent,
  ReadFileOptions,
  SearchFilesOptions,
  SearchMatches,
  ViewImageOptions,
  WriteFileOptions,
} from "./file-operations.ts";

export type WorkspaceAccess = "read_only" | "read_write";

export interface Workspace {
  readonly id: string;
  /** Reads UTF-8 text inside the sandbox, under the same restrictions as runCommand. */
  readFile(options: ReadFileOptions): Promise<FileResult<string>>;
  /** Creates or replaces a UTF-8 file and any missing parent folders. Never half-written. */
  writeFile(options: WriteFileOptions): Promise<FileResult<null>>;
  /** Replaces the single exact occurrence of oldText, following the file's line endings.
   *  Writes through a temp file and rename, so the file is never half-written. */
  editFile(options: EditFileOptions): Promise<FileResult<null>>;
  /** Returns the image upright, at most 2048 px on its long edge, as PNG or JPEG without metadata. */
  viewImage(options: ViewImageOptions): Promise<FileResult<ImageContent>>;
  /** Up to 200 lines matching a regex, sorted by path. Skips hidden and .gitignore'd files. */
  searchFiles(options: SearchFilesOptions): Promise<FileResult<SearchMatches>>;
  /** Up to 1000 paths matching a glob, sorted. Skips hidden and .gitignore'd files. */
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
  const id = localWorkspaceId(options.workspaceId);

  const sandbox = {
    root: id,
    paths: options.paths,
    access: options.access,
  };

  return {
    id,

    readFile(options) {
      return readFile(sandbox, options);
    },

    writeFile(options) {
      return writeFile(sandbox, options);
    },

    editFile(options) {
      return editFile(sandbox, options);
    },

    viewImage(options) {
      return viewImage(sandbox, options);
    },

    searchFiles(options) {
      return searchFiles(sandbox, options);
    },

    findFiles(options) {
      return findFiles(sandbox, options);
    },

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
  stdin?: Uint8Array;
  timeoutMs: number;
  signal: AbortSignal;
};

export type CommandResult = {
  output: string;
  truncated: boolean;
  exitCode: number | null;
  ended: "exited" | "timeout" | "cancelled";
};
