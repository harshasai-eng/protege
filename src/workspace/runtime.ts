import { constants } from "node:fs";
import { access, readFile, stat } from "node:fs/promises";
import { join } from "node:path";

export const RUNTIME_VERSION = "10";

export function runtimePaths(runtime: string) {
  return {
    python: join(runtime, "python", "bin", "python3"),
    ripgrep: join(runtime, "bin", "rg"),
    fileOperations: join(runtime, "helpers", "file_operations.py"),
  };
}

/** Checks runtime compatibility without starting any subprocesses. */
export async function checkRuntime(runtimeDir: string): Promise<string | null> {
  const { python, ripgrep, fileOperations } = runtimePaths(runtimeDir);
  const repair = "Run the Protege installer to repair it.";
  let version: string;

  try {
    version = await readFile(join(runtimeDir, "version"), "utf8");
  } catch {
    return `Runtime version is missing or unreadable. ${repair}`;
  }

  if (version.trim() !== RUNTIME_VERSION) {
    return `Runtime version is incompatible. ${repair}`;
  }

  if (!(await isExecutable(python))) {
    return `Python is missing or not executable. ${repair}`;
  }

  if (!(await isExecutable(ripgrep))) {
    return `Ripgrep is missing or not executable. ${repair}`;
  }

  if (!(await isFile(fileOperations))) {
    return `File operations helper is missing. ${repair}`;
  }

  return null;
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

async function isExecutable(path: string): Promise<boolean> {
  try {
    await access(path, constants.X_OK);
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}
