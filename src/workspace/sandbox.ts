import { spawn } from "node:child_process";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { SandboxManager, type SandboxRuntimeConfig } from "@anthropic-ai/sandbox-runtime";
import type { ProtegePaths } from "../config/index.ts";
import { stopGroup } from "../utils/index.ts";
import type { CommandOptions, WorkspaceAccess } from "./index.ts";
import { OutputBuffer } from "./output-buffer.ts";
import { runtimePaths } from "./runtime.ts";

/** The most of a command's output that's kept; past it, the middle is dropped. */
export const MAX_OUTPUT_BYTES = 10 * 1024 * 1024;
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

/** What every command needs from the system to start: programs, libraries and settings. Linux's is Codex's list, a
 *  path that doesn't exist being ignored, plus the library's helper that filters system calls, which runs inside. */
const systemReadPaths: Partial<Record<NodeJS.Platform, string[]>> = {
  darwin: ["/bin", "/usr/bin", "/usr/lib", "/System", "/dev", "/private/etc"],
  linux: ["/bin", "/sbin", "/usr", "/etc", "/lib", "/lib64", join(dirname(sandboxCli), "..", "vendor", "seccomp")],
};

/** Whether commands can be sandboxed here, and how to fix it if not: the library's own check of what it needs, then on
 *  Linux one real command, since a kernel setting or Ubuntu's own bubblewrap profile can stop the sandbox even when
 *  everything is installed. */
export async function checkSandbox(paths: ProtegePaths): Promise<string | null> {
  // The library looks for ripgrep on Linux; it's ours, from the runtime. Its warnings are left out: the one that
  // weakens the sandbox, no seccomp helper, can't happen on the platforms the runtime is built for.
  const { errors } = await SandboxManager.checkDependenciesAsync({ command: runtimePaths(paths.runtime).ripgrep });

  if (errors.length > 0) {
    return `Commands can't be sandboxed: ${errors.join("; ")}. Install what's missing, such as with: sudo apt-get install bubblewrap socat`;
  }

  if (process.platform !== "linux") {
    return null;
  }

  const root = await realpath(await mkdtemp(join(tmpdir(), "protege-check-")));

  try {
    const result = await runSandboxed(
      { root, paths, access: "read_only" },
      { command: "true", timeoutMs: 10_000, signal: new AbortController().signal },
    );

    if (result.exitCode === 0) {
      return null;
    }

    const failure = result.output.combined().toString().trim().replace(/\.$/, "");
    return (
      `The sandbox can't start: ${failure}. On Ubuntu 24.04, allow it with: ` +
      "echo kernel.apparmor_restrict_unprivileged_userns=0 | sudo tee /etc/sysctl.d/60-protege.conf && sudo sysctl --system. " +
      "On Ubuntu 25.04 and later this is a known issue in the sandbox library; see ARCHITECTURE.md."
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/** Runs one subprocess with the workspace's filesystem and network restrictions. */
export async function runSandboxed(
  options: SandboxOptions,
  request: CommandOptions,
): Promise<SandboxResult> {
  if (systemReadPaths[process.platform] === undefined) {
    throw new Error("Sandboxing is supported only on macOS and Linux");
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

    const closed = new Promise<void>(resolve => child.once("close", () => resolve()));
    const output = new OutputBuffer(MAX_OUTPUT_BYTES);

    let ended: SandboxResult["ended"] = "exited";
    let termination: Promise<void> | undefined;

    function stop(reason: "timeout" | "cancelled") {
      if (ended !== "exited" || child.pid === undefined) return;

      ended = reason;
      termination = stopGroup(child.pid, closed).catch(reject);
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
  const system = systemReadPaths[process.platform] ?? [];

  return {
    filesystem: {
      denyRead: ["/", app, home, ...protectedPaths],
      allowRead: [workspace, runtime, ...system],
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
