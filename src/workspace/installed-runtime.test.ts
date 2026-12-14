import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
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

    describe("writeFile", () => {
      function write(target: Workspace, path: string, content: string) {
        return target.writeFile({ path, content, signal: new AbortController().signal });
      }

      function writable(): Workspace {
        return createWorkspace({ workspaceId: workspace.id, paths, access: "read_write" });
      }

      test("creates a file and its missing parents with the exact content", async () => {
        expect(await write(writable(), "reports/2026/q1.md", "a\r\nb ü\n")).toEqual({
          ok: true,
          value: null,
        });
        expect(await readFile(join(workspace.id, "reports/2026/q1.md"), "utf8")).toBe("a\r\nb ü\n");
      }, 10000);

      test("never overwrites an existing file", async () => {
        await writeFile(join(workspace.id, "notes.txt"), "original");
        expect(await write(writable(), "notes.txt", "replaced")).toMatchObject({
          ok: false,
          error: { code: "already_exists" },
        });
        expect(await readFile(join(workspace.id, "notes.txt"), "utf8")).toBe("original");
      }, 10000);

      test("reports a parent that is a file", async () => {
        await writeFile(join(workspace.id, "notes.txt"), "");
        expect(await write(writable(), "notes.txt/inner.txt", "")).toMatchObject({
          ok: false,
          error: { code: "not_a_directory" },
        });
      }, 10000);

      test("creates nothing in a read-only workspace", async () => {
        expect(await write(workspace, "plan.md", "draft")).toMatchObject({
          ok: false,
          error: { code: "permission_denied" },
        });
        expect(existsSync(join(workspace.id, "plan.md"))).toBe(false);
      }, 10000);

      test("applies the sandbox's protected and outside paths", async () => {
        const outside = join(paths.home, `protege-write-test-${Date.now()}.txt`);
        const denied = { ok: false, error: { code: "permission_denied" } };

        expect(await write(writable(), ".env", "SECRET=1")).toMatchObject(denied);
        expect(await write(writable(), ".git/config", "")).toMatchObject(denied);
        expect(await write(writable(), outside, "")).toMatchObject(denied);

        expect(existsSync(join(workspace.id, ".env"))).toBe(false);
        expect(existsSync(join(workspace.id, ".git"))).toBe(false);
        expect(existsSync(outside)).toBe(false);
      }, 20000);
    });

    describe("editFile", () => {
      const file = () => join(workspace.id, "notes.txt");

      function edit(oldText: string, newText: string, target?: Workspace, path = "notes.txt") {
        return (target ?? createWorkspace({ workspaceId: workspace.id, paths, access: "read_write" }))
          .editFile({ path, oldText, newText, signal: new AbortController().signal });
      }

      test("replaces the single match and leaves the rest unchanged", async () => {
        await writeFile(file(), "alpha\nbeta\ngamma");
        expect(await edit("beta", "BETA")).toEqual({ ok: true, value: null });
        expect(await readFile(file(), "utf8")).toBe("alpha\nBETA\ngamma");
      }, 10000);

      test("reports text that isn't there", async () => {
        await writeFile(file(), "alpha");
        expect(await edit("beta", "BETA")).toMatchObject({ ok: false, error: { code: "no_match" } });
        expect(await readFile(file(), "utf8")).toBe("alpha");
      }, 10000);

      test("refuses text that occurs more than once", async () => {
        await writeFile(file(), "total\ntotal\n");
        const result = await edit("total", "sum");
        expect(result).toMatchObject({ ok: false, error: { code: "ambiguous_match" } });
        expect(!result.ok && result.error.message).toContain("2 times");
        expect(await readFile(file(), "utf8")).toBe("total\ntotal\n");
      }, 10000);

      test("follows the file's CRLF line endings", async () => {
        await writeFile(file(), "one\r\ntwo\r\nthree\r\n");
        expect(await edit("two\nthree", "2\n3")).toEqual({ ok: true, value: null });
        expect(await readFile(file(), "utf8")).toBe("one\r\n2\r\n3\r\n");
      }, 10000);

      test("keeps the file's mode and edits through a symlink", async () => {
        await writeFile(file(), "echo old");
        await chmod(file(), 0o755);
        await symlink(file(), join(workspace.id, "link.txt"));

        expect(await edit("old", "new", undefined, "link.txt")).toEqual({ ok: true, value: null });
        expect(await readFile(file(), "utf8")).toBe("echo new");
        expect((await stat(file())).mode & 0o777).toBe(0o755);
        expect((await lstat(join(workspace.id, "link.txt"))).isSymbolicLink()).toBe(true);
      }, 10000);

      test("changes nothing in a read-only workspace", async () => {
        await writeFile(file(), "alpha");
        expect(await edit("alpha", "beta", workspace)).toMatchObject({
          ok: false,
          error: { code: "permission_denied" },
        });
        expect(await readFile(file(), "utf8")).toBe("alpha");
        expect(await readdir(workspace.id)).toEqual(["notes.txt"]);
      }, 10000);

      test("reports a missing file", async () => {
        expect(await edit("a", "b")).toMatchObject({ ok: false, error: { code: "not_found" } });
      }, 10000);
    });

    describe("viewImage", () => {
      /** Creates a fixture with the managed Pillow, outside the sandbox. */
      function makeImage(name: string, code: string): void {
        execFileSync(python, [
          "-I", "-B", "-c",
          `import sys\nfrom PIL import Image\npath = sys.argv[1]\n${code}`,
          join(workspace.id, name),
        ]);
      }

      function view(path: string) {
        return workspace.viewImage({ path, signal: new AbortController().signal });
      }

      test("returns a small PNG at its original size", async () => {
        makeImage("logo.png", `Image.new("RGBA", (10, 5), (255, 0, 0, 128)).save(path)`);
        const result = await view("logo.png");

        expect(result).toMatchObject({
          ok: true,
          value: { mediaType: "image/png", width: 10, height: 5 },
        });
        const signature = [0x89, 0x50, 0x4e, 0x47];
        expect(result.ok && [...result.value.bytes.subarray(0, 4)]).toEqual(signature);
      }, 10000);

      test("shrinks a large JPEG to 2048 px on its long edge", async () => {
        makeImage("photo.jpg", `Image.new("RGB", (4000, 1000), "blue").save(path)`);
        expect(await view("photo.jpg")).toMatchObject({
          ok: true,
          value: { mediaType: "image/jpeg", width: 2048, height: 512 },
        });
      }, 10000);

      test("turns a sideways photo upright", async () => {
        makeImage(
          "phone.jpg",
          `exif = Image.Exif()\nexif[0x0112] = 6\nImage.new("RGB", (200, 100)).save(path, exif=exif)`,
        );
        expect(await view("phone.jpg")).toMatchObject({
          ok: true,
          value: { width: 100, height: 200 },
        });
      }, 10000);

      test("converts other formats to PNG", async () => {
        makeImage("scan.bmp", `Image.new("RGB", (30, 20), "white").save(path)`);
        expect(await view("scan.bmp")).toMatchObject({
          ok: true,
          value: { mediaType: "image/png", width: 30, height: 20 },
        });
      }, 10000);

      test("reports files that aren't images", async () => {
        await writeFile(join(workspace.id, "notes.txt"), "not an image");
        expect(await view("notes.txt")).toMatchObject({ ok: false, error: { code: "not_image" } });
        expect(await view("missing.png")).toMatchObject({ ok: false, error: { code: "not_found" } });
      }, 20000);

      test("applies the sandbox's protected paths", async () => {
        await mkdir(join(workspace.id, ".git"));
        makeImage(".git/logo.png", `Image.new("RGB", (4, 4)).save(path)`);
        expect(await view(".git/logo.png")).toMatchObject({
          ok: false,
          error: { code: "permission_denied" },
        });
      }, 10000);
    });
  },
);
