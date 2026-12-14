import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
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

    describe("readFile", () => {
      function read(path: string, offset = 1, limit: number | null = null) {
        return workspace.readFile({
          path,
          offset,
          limit,
          signal: new AbortController().signal,
        });
      }

      test("returns a range of lines with their original endings", async () => {
        await writeFile(join(workspace.id, "notes.txt"), "one\ntwo\r\nthree\nfour");
        expect(await read("notes.txt", 2, 2)).toEqual({
          ok: true,
          value: { content: "two\r\nthree\n", totalLines: 4 },
        });
      }, 10000);

      test("reads to the end without a limit", async () => {
        await writeFile(join(workspace.id, "notes.txt"), "one\ntwo\n");
        expect(await read(join(workspace.id, "notes.txt"))).toEqual({
          ok: true,
          value: { content: "one\ntwo\n", totalLines: 2 },
        });
      }, 10000);

      test("reports expected failures as values", async () => {
        await mkdir(join(workspace.id, "folder"));
        await writeFile(join(workspace.id, "image.bin"), Buffer.from([0xff, 0xfe, 0x00]));

        expect(await read("missing.txt")).toMatchObject({ ok: false, error: { code: "not_found" } });
        expect(await read("folder")).toMatchObject({ ok: false, error: { code: "is_directory" } });
        expect(await read("image.bin")).toMatchObject({ ok: false, error: { code: "not_text" } });
      }, 20000);

      test("applies the sandbox's protected and outside paths", async () => {
        await writeFile(join(workspace.id, ".env"), "SECRET=1");
        await writeFile(join(paths.home, "protege.yaml"), "");
        await symlink(join(paths.home, "protege.yaml"), join(workspace.id, "link.yaml"));

        const denied = { ok: false, error: { code: "permission_denied" } };
        expect(await read(".env")).toMatchObject(denied);
        expect(await read(join(paths.home, "protege.yaml"))).toMatchObject(denied);
        expect(await read("link.yaml")).toMatchObject(denied);
      }, 20000);

      test("reports cancellation", async () => {
        const controller = new AbortController();
        controller.abort();
        expect(
          await workspace.readFile({ path: "notes.txt", offset: 1, limit: null, signal: controller.signal }),
        ).toMatchObject({ ok: false, error: { code: "cancelled" } });
      });
    });
  },
);
