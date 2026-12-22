import { spawn } from "node:child_process";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { SandboxRuntimeConfig } from "@anthropic-ai/sandbox-runtime";
import type { ProtegePaths } from "../config/index.ts";
import type { CommandOptions, WorkspaceAccess } from "./index.ts";
import { OutputBuffer } from "./output-buffer.ts";
import { runtimePaths } from "./runtime.ts";

const MAX_OUTPUT_BYTES = 10 * 1024 * 1024;
const sandboxCli = fileURLToPath(
  import.meta.resolve("@anthropic-ai/sandbox-runtime/dist/cli.js")
);

export type SandboxOptions = {
  root: string;
  paths: ProtegePaths;
  access: WorkspaceAccess;
};

export type SandboxResult = {
  output: OutputBuffer;
  exitCode: number | null;
  ended: "exited" | "timeout" | "cancelled";
};

const protectedNames = [
  ".env",
  ".env.*",
  ".git",
  ".ssh",
  ".aws",
  ".gnupg",
  ".azure",
  ".config/gcloud",
];

const macosReadPaths = [
  "/bin",
  "/usr/bin",
  "/usr/lib",
  "/System",
  "/dev",
  "/private/etc",
];

/** Runs one subprocess with the workspace's filesystem and network restrictions. */
export async function runSandboxed(
  options: SandboxOptions,
  request: CommandOptions,
): Promise<SandboxResult> {
  if (process.platform !== "darwin") {
    throw new Error("Sandboxing is currently supported only on macOS");
  }

  const directory = await realpath(
    await mkdtemp(join(tmpdir(), "protege-sandbox-"))
  );

  try {
    const config = buildSandboxConfig(options);
    const settings = join(directory, "settings.json");

    await writeFile(settings, JSON.stringify(config));

    return await executeSandbox(options, request, settings, directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function executeSandbox(
  options: SandboxOptions,
  request: CommandOptions,
  settings: string,
  directory: string,
): Promise<SandboxResult> {
  if (request.signal.aborted) {
    return Promise.resolve({
      output: new OutputBuffer(MAX_OUTPUT_BYTES),
      exitCode: null,
      ended: "cancelled",
    });
  }

  const { python, ripgrep } = runtimePaths(options.paths.runtime);

  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [sandboxCli, "--settings", settings, "-c", request.command],
      {
        cwd: options.root,
        detached: true,
        env: {
          HOME: directory,
          PATH: [dirname(python), dirname(ripgrep), "/usr/bin", "/bin"].join(delimiter),
        },
      }
    );

    const output = new OutputBuffer(MAX_OUTPUT_BYTES);

    let ended: SandboxResult["ended"] = "exited";
    let termination: Promise<void> | undefined;

    function stop(reason: "timeout" | "cancelled") {
      if (ended !== "exited" || child.pid === undefined) return;

      ended = reason;
      termination = terminateGroup(child.pid).catch(reject);
    }

    const timeout = setTimeout(() => {
      stop("timeout");
    }, request.timeoutMs);

    function onAbort() {
      stop("cancelled");
    }

    request.signal.addEventListener("abort", onAbort);

    child.stdout.on("data", (chunk: Buffer) => {
      output.append("stdout", chunk);
    });

    child.stderr.on("data", (chunk: Buffer) => {
      output.append("stderr", chunk);
    });

    child.on("error", reject);

    child.stdin.on("error", error => {
      if (!("code" in error && error.code === "EPIPE")) {
        reject(error);
      }
    });

    child.on("close", async exitCode => {
      clearTimeout(timeout);
      request.signal.removeEventListener("abort", onAbort);

      await termination;

      resolve({
        output,
        exitCode: ended === "exited" ? exitCode : null,
        ended,
      });
    });

    child.stdin.end(request.stdin);
  });
}

async function terminateGroup(pid: number): Promise<void> {
  signalGroup(pid, "SIGTERM");

  const deadline = performance.now() + 2000;

  while (signalGroup(pid, 0)) {
    if (performance.now() >= deadline) {
      signalGroup(pid, "SIGKILL");
      return;
    }

    await sleep(100);
  }
}

/** Returns false if the process group no longer exists. */
function signalGroup(
  pid: number,
  signal: NodeJS.Signals | 0,
): boolean {
  try {
    process.kill(-pid, signal);
    return true;
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      error.code === "ESRCH"
    ) {
      return false;
    }

    throw error;
  }
}

function buildProtectedPaths(root: string): string[] {
  return protectedNames.flatMap(name => [
    join(root, name),
    join(root, "**", name),
  ]);
}

export function buildSandboxConfig(
  options: SandboxOptions,
): SandboxRuntimeConfig {
  const { root, paths, access } = options;

  const protectedPaths = buildProtectedPaths(root);
  const workspace = { path: root, literal: true } as const;
  const app = { path: paths.app, literal: true } as const;
  const home = { path: paths.home, literal: true } as const;
  const runtime = { path: paths.runtime, literal: true } as const;

  return {
    filesystem: {
      denyRead: ["/", app, home, ...protectedPaths],
      allowRead: [workspace, runtime, ...macosReadPaths],
      allowWrite: access === "read_write" ? [workspace] : [],
      denyWrite: [app, home, runtime, ...protectedPaths],
    },
    network: {
      allowedDomains: [],
      deniedDomains: [],
      strictAllowlist: true,
    },
  };
}
