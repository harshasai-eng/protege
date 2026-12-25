import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { developmentPaths } from "../config/index.ts";
import { createWorkspace } from "./index.ts";
import type { Workspace } from "./index.ts";

// Commands run with the installed runtime, as the file operations do; a fresh checkout skips these until it's installed.
const { runtime } = developmentPaths();

describe.runIf(existsSync(runtime))("Workspace", () => {
  let directory: string;
  let workspace: Workspace;

  beforeEach(async () => {
    directory = await realpath(
      await mkdtemp(join(tmpdir(), "protege-workspace-"))
    );

    const workspaceId = join(directory, "workspace");
    const home = join(directory, "home");

    await mkdir(workspaceId);
    await mkdir(home);

    workspace = createWorkspace({
      workspaceId,
      paths: {
        home,
        app: join(directory, "app"),
        runtime,
      },
      access: "read_only",
    });
  });

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  test("returns command output as text", async () => {
    const result = await workspace.runCommand({
      command: "echo hello",
      timeoutMs: 5000,
      signal: new AbortController().signal,
    });

    expect(result).toEqual({
      output: "hello\n",
      truncated: false,
      exitCode: 0,
      ended: "exited",
    });
  }, 10000);

  test("passes stdin to a command", async () => {
    const result = await workspace.runCommand({
      command: "/bin/cat",
      stdin: Buffer.from("hello from Protege"),
      timeoutMs: 5000,
      signal: new AbortController().signal,
    });

    expect(result.output).toBe("hello from Protege");
    expect(result.exitCode).toBe(0);
  }, 10000);

  test("preserves stdout and stderr when a command fails", async () => {
    const result = await workspace.runCommand({
      command: "echo starting; echo failed >&2; exit 7",
      timeoutMs: 5000,
      signal: new AbortController().signal,
    });

    expect(result.output).toContain("starting");
    expect(result.output).toContain("failed");
    expect(result.exitCode).toBe(7);
    expect(result.ended).toBe("exited");
  }, 10000);
});
