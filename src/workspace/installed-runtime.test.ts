import { existsSync } from "node:fs";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { developmentPaths } from "../config/index.ts";
import { createWorkspace, runtimePaths, type Workspace } from "./index.ts";

const paths = developmentPaths();
const { python, ripgrep } = runtimePaths(paths.runtime);

// A fresh checkout can run the rest of the suite before installing the runtime.
describe.runIf(process.platform === "darwin" && existsSync(paths.runtime))(
  "installed runtime",
  () => {
    let workspace: Workspace;

    beforeEach(async () => {
      const workspaceId = await realpath(
        await mkdtemp(join(tmpdir(), "protege-installed-")),
      );
      workspace = createWorkspace({ workspaceId, paths, access: "read_only" });
    });

    afterEach(async () => {
      await rm(workspace.id, { recursive: true, force: true });
    });

    test("runs managed Python and Pillow", async () => {
      const result = await workspace.runCommand({
        command: `python3 -I -B -c 'import sys; from PIL import Image; print(sys.executable); print(Image.new("RGB", (1, 1)).size)'`,
        timeoutMs: 5000,
        signal: new AbortController().signal,
      });
      expect(result.exitCode, result.output).toBe(0);
      expect(result.output.trim()).toBe(`${python}\n(1, 1)`);
    }, 10000);

    test("uses managed ripgrep to search workspace files", async () => {
      await writeFile(join(workspace.id, "report.txt"), "invoice");
      const result = await workspace.runCommand({
        command: "command -v rg && rg invoice report.txt",
        timeoutMs: 5000,
        signal: new AbortController().signal,
      });
      expect(result.exitCode, result.output).toBe(0);
      expect(result.output.trim()).toBe(`${ripgrep}\ninvoice`);
    }, 10000);
  },
);
