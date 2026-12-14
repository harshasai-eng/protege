import { constants } from "node:fs";
import { access, readFile, stat } from "node:fs/promises";
import { join } from "node:path";

export const RUNTIME_VERSION = "1";

export function runtimePaths(runtime: string) {
  return {
    python: join(runtime, "python", "bin", "python3"),
    ripgrep: join(runtime, "bin", "rg"),
  };
}

/** Checks runtime compatibility without starting any subprocesses. */
export async function checkRuntime(runtimeDir: string): Promise<string | null> {
  const { python, ripgrep } = runtimePaths(runtimeDir);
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

  return null;
}

async function isExecutable(path: string): Promise<boolean> {
  try {
    await access(path, constants.X_OK);
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}
