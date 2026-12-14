import { resolve } from "node:path";
import type { ProtegePaths } from "../config/index.ts";
import { readFile, type FileContent, type FileResult, type ReadFileOptions } from "./file-operations.ts";
import { runSandboxed } from "./sandbox.ts";

export { checkRuntime, runtimePaths, RUNTIME_VERSION } from "./runtime.ts";
export type { FileContent, FileError, FileResult, ReadFileOptions } from "./file-operations.ts";

export type WorkspaceAccess = "read_only" | "read_write";

export interface Workspace {
  readonly id: string;
  /** Reads UTF-8 text inside the sandbox, under the same restrictions as runCommand. */
  readFile(options: ReadFileOptions): Promise<FileResult<FileContent>>;
  writeFile(path: string, data: Uint8Array): Promise<void>;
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

    async writeFile() { throw new Error("not built yet"); },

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
