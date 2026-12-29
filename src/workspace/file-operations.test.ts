import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync } from "node:fs";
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
import { afterAll, afterEach, beforeEach, describe, expect, test } from "vitest";
import { developmentPaths } from "../config/index.ts";
import { createWorkspace, runtimePaths, type Workspace } from "./index.ts";

// A home of its own, so these tests never touch the user's real Protege home.
const paths = { ...developmentPaths(), home: mkdtempSync(join(tmpdir(), "protege-files-home-")) };
const { python, fileOperations } = runtimePaths(paths.runtime);

afterAll(async () => {
  await rm(paths.home, { recursive: true, force: true });
});

// On Linux a path the sandbox hides reads as missing, and a write there succeeds into a private folder and is lost;
// macOS refuses both. Either way the real file is untouched.
const hidden = process.platform === "linux" ? "not_found" : "permission_denied";
const lost = process.platform === "linux" ? { ok: true } : { ok: false, error: { code: "permission_denied" } };

// File operations run the installed helper; a fresh checkout skips them until it's installed.
describe.runIf(existsSync(paths.runtime))(
  "file operations",
  () => {
    let root: string;
    let workspace: Workspace;

    beforeEach(async () => {
      root = await realpath(await mkdtemp(join(tmpdir(), "protege-files-")));
      workspace = createWorkspace({ workspaceId: root, paths, access: "read_only" });
    });

    afterEach(async () => {
      await rm(root, { recursive: true, force: true });
    });

    /** The same folder as `workspace`, with write access. */
    function writable(): Workspace {
      return createWorkspace({ workspaceId: root, paths, access: "read_write" });
    }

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
        await writeFile(join(root, "notes.txt"), "one\ntwo\r\nthree\nfour");
        expect(await read("notes.txt", 2, 2)).toEqual({
          ok: true,
          value: "two\r\nthree\n",
        });
      }, 10000);

      test("reads to the end without a limit", async () => {
        await writeFile(join(root, "notes.txt"), "one\ntwo\n");
        expect(await read(join(root, "notes.txt"))).toEqual({
          ok: true,
          value: "one\ntwo\n",
        });
      }, 10000);

      test("stops at the end of the file", async () => {
        await writeFile(join(root, "notes.txt"), "one\ntwo\n");
        expect(await read("notes.txt", 2, 100)).toEqual({ ok: true, value: "two\n" });
        expect(await read("notes.txt", 5, 100)).toEqual({ ok: true, value: "" });
      }, 10000);

      test("rejects a range over 1 MiB but reads a smaller range of the same file", async () => {
        // 1,025 lines of 1 KiB each: just over 1 MiB.
        const line = `${"x".repeat(1023)}\n`;
        await writeFile(join(root, "big.txt"), line.repeat(1025));
        expect(await read("big.txt")).toMatchObject({ ok: false, error: { code: "too_large" } });
        expect(await read("big.txt", 1, 2)).toEqual({ ok: true, value: line.repeat(2) });
      }, 10000);

      test("reports expected failures as values", async () => {
        await mkdir(join(root, "folder"));
        await writeFile(join(root, "image.bin"), Buffer.from([0xff, 0xfe, 0x00]));

        expect(await read("missing.txt")).toMatchObject({ ok: false, error: { code: "not_found" } });
        expect(await read("folder")).toMatchObject({ ok: false, error: { code: "is_directory" } });
        expect(await read("image.bin")).toMatchObject({
          ok: false,
          error: { code: "not_text", message: expect.stringContaining("use view_image") },
        });
      }, 20000);

      test("applies the sandbox's protected and outside paths", async () => {
        const outside = join(paths.home, "protege-read-test.txt");
        await writeFile(join(root, ".env"), "SECRET=1");
        await writeFile(outside, "");
        await symlink(outside, join(root, "link.txt"));

        try {
          expect(await read(".env")).toMatchObject({ ok: false, error: { code: "permission_denied" } });
          expect(await read(outside)).toMatchObject({ ok: false, error: { code: hidden } });
          expect(await read("link.txt")).toMatchObject({ ok: false, error: { code: hidden } });
        } finally {
          await rm(outside, { force: true });
        }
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

      test("creates a file and its missing parents with the exact content", async () => {
        expect(await write(writable(), "reports/2026/q1.md", "a\r\nb ü\n")).toEqual({
          ok: true,
          value: null,
        });
        expect(await readFile(join(root, "reports/2026/q1.md"), "utf8")).toBe("a\r\nb ü\n");
      }, 10000);

      test("creates a file with the permissions allowed by the process umask", async () => {
        const result = execFileSync("/bin/sh", ["-c", 'umask 027 && exec "$@"', "sh", python, "-I", "-B", fileOperations], {
          cwd: root,
          input: JSON.stringify({ operation: "write_file", path: "report.md", content: "draft" }),
          encoding: "utf8",
        });
        expect(JSON.parse(result)).toEqual({ ok: true, value: null });
        expect((await stat(join(root, "report.md"))).mode & 0o777).toBe(0o640);
      });

      test.each([0o600, 0o755])("preserves mode %i when replacing a file", async mode => {
        const file = join(root, "run.sh");
        await writeFile(file, "echo old");
        await chmod(file, mode);

        expect(await write(writable(), "run.sh", "echo new")).toEqual({ ok: true, value: null });
        expect(await readFile(file, "utf8")).toBe("echo new");
        expect((await stat(file)).mode & 0o777).toBe(mode);
        expect(await readdir(root)).toEqual(["run.sh"]);
      }, 10000);

      test("writes through a symlink to the file it points to", async () => {
        await writeFile(join(root, "target.txt"), "old");
        await symlink("target.txt", join(root, "link.txt"));

        expect(await write(writable(), "link.txt", "new")).toEqual({ ok: true, value: null });
        expect(await readFile(join(root, "target.txt"), "utf8")).toBe("new");
        expect((await lstat(join(root, "link.txt"))).isSymbolicLink()).toBe(true);
      }, 10000);

      test("reports a directory at the path", async () => {
        await mkdir(join(root, "folder"));
        expect(await write(writable(), "folder", "")).toMatchObject({
          ok: false,
          error: { code: "is_directory" },
        });
        expect((await stat(join(root, "folder"))).isDirectory()).toBe(true);
        expect(await readdir(root)).toEqual(["folder"]);
      }, 10000);

      test("reports a parent that is a file", async () => {
        await writeFile(join(root, "notes.txt"), "");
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
        expect(existsSync(join(root, "plan.md"))).toBe(false);
      }, 10000);

      test("applies the sandbox's protected and outside paths", async () => {
        const outside = join(paths.home, "protege-write-test.txt");
        const denied = { ok: false, error: { code: "permission_denied" } };

        expect(await write(writable(), ".env", "SECRET=1")).toMatchObject(denied);
        // A protected name at the top is refused even before it exists; on Linux it's covered by a file.
        expect(await write(writable(), ".git/config", "")).toMatchObject({
          ok: false,
          error: { code: process.platform === "linux" ? "not_a_directory" : "permission_denied" },
        });
        expect(await write(writable(), outside, "")).toMatchObject(lost);

        expect(existsSync(join(root, ".env"))).toBe(false);
        expect(existsSync(join(root, ".git"))).toBe(false);
        expect(existsSync(outside)).toBe(false);
      }, 20000);
    });

    describe("editFile", () => {
      const file = () => join(root, "notes.txt");

      function edit(oldText: string, newText: string, target = writable(), path = "notes.txt") {
        return target.editFile({ path, oldText, newText, signal: new AbortController().signal });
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
        await symlink(file(), join(root, "link.txt"));

        expect(await edit("old", "new", writable(), "link.txt")).toEqual({ ok: true, value: null });
        expect(await readFile(file(), "utf8")).toBe("echo new");
        expect((await stat(file())).mode & 0o777).toBe(0o755);
        expect((await lstat(join(root, "link.txt"))).isSymbolicLink()).toBe(true);
      }, 10000);

      test("changes nothing in a read-only workspace", async () => {
        await writeFile(file(), "alpha");
        expect(await edit("alpha", "beta", workspace)).toMatchObject({
          ok: false,
          error: { code: "permission_denied" },
        });
        expect(await readFile(file(), "utf8")).toBe("alpha");
        expect(await readdir(root)).toEqual(["notes.txt"]);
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
          `import os, sys\nfrom PIL import Image, ImageDraw\npath = sys.argv[1]\n${code}`,
          join(root, name),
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
        expect(result.ok && [...Buffer.from(result.value.data, "base64").subarray(0, 4)]).toEqual(signature);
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

      test("knows an image by its content, whatever its name", async () => {
        makeImage("scan", `Image.new("RGB", (30, 20), "white").save(path, "PNG")`);
        expect(await view("scan")).toMatchObject({ ok: true, value: { mediaType: "image/png", width: 30, height: 20 } });
      }, 10000);

      test("a PNG too big to send, such as a photo saved as PNG, becomes a JPEG that fits", async () => {
        // Noise doesn't compress: about 12.6 MB as a PNG, about 3.2 MB as a JPEG.
        makeImage("noise.png", `Image.frombytes("RGB", (2048, 1536), os.urandom(2048 * 1536 * 3)).save(path)`);
        const result = await view("noise.png");

        expect(result).toMatchObject({ ok: true, value: { mediaType: "image/jpeg", width: 2048 } });
        expect(result.ok && result.value.data.length).toBeLessThan(5 * 1024 * 1024);
      }, 20000);

      test("a palette screenshot keeps its thin lines when shrunk", async () => {
        // One-pixel black lines on white, saved with a palette as optimized screenshots are.
        makeImage(
          "sheet.png",
          `image = Image.new("RGB", (4096, 4096), "white")\ndraw = ImageDraw.Draw(image)\nfor y in range(0, 4096, 8): draw.line([(0, y), (4095, y)], fill="black")\nimage.convert("P").save(path)`,
        );
        const result = await view("sheet.png");

        expect(result).toMatchObject({ ok: true, value: { width: 2048, height: 2048 } });
        // Shrunk as a palette image, one pixel of each block is kept and every line here vanishes; in full color
        // (PNG color type 2, not 3) the lines are averaged into gray instead.
        const colorType = result.ok ? Buffer.from(result.value.data, "base64")[25] : undefined;
        expect(colorType).toBe(2);
      }, 20000);

      test("converts other formats to PNG", async () => {
        makeImage("scan.bmp", `Image.new("RGB", (30, 20), "white").save(path)`);
        expect(await view("scan.bmp")).toMatchObject({
          ok: true,
          value: { mediaType: "image/png", width: 30, height: 20 },
        });
      }, 10000);

      test("reports files that aren't images", async () => {
        await writeFile(join(root, "notes.txt"), "not an image");
        // A WebP's header with nothing after it: Pillow fails to open it rather than to decode it.
        await writeFile(join(root, "cut.webp"), Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBPVP8 ")]));
        expect(await view("notes.txt")).toMatchObject({ ok: false, error: { code: "not_image" } });
        expect(await view("cut.webp")).toMatchObject({ ok: false, error: { code: "not_image" } });
        expect(await view("missing.png")).toMatchObject({ ok: false, error: { code: "not_found" } });
      }, 20000);

      test("reports a truncated image", async () => {
        // The header is intact, so the file opens; decoding the cut-off pixel data fails.
        makeImage(
          "cut.png",
          `import io\nbuffer = io.BytesIO()\nImage.effect_noise((300, 200), 50).save(buffer, "PNG")\nopen(path, "wb").write(buffer.getvalue()[:buffer.tell() // 2])`,
        );
        expect(await view("cut.png")).toMatchObject({ ok: false, error: { code: "not_image" } });
      }, 10000);

      test("applies the sandbox's protected paths", async () => {
        await mkdir(join(root, ".git"));
        makeImage(".git/logo.png", `Image.new("RGB", (4, 4)).save(path)`);
        expect(await view(".git/logo.png")).toMatchObject({
          ok: false,
          error: { code: hidden },
        });
      }, 10000);
    });

    /** Writes each file, creating its folders, outside the sandbox. */
    async function makeFiles(files: Record<string, string>): Promise<void> {
      for (const [name, content] of Object.entries(files)) {
        const path = join(root, name);
        await mkdir(join(path, ".."), { recursive: true });
        await writeFile(path, content);
      }
    }

    describe("searchFiles", () => {
      function search(
        pattern: string,
        options: { path?: string; glob?: string; ignoreCase?: boolean } = {},
      ) {
        return workspace.searchFiles({
          pattern,
          path: options.path ?? null,
          glob: options.glob ?? null,
          ignoreCase: options.ignoreCase ?? false,
          signal: new AbortController().signal,
        });
      }

      test("returns matching lines sorted by path", async () => {
        await makeFiles({ "b.txt": "Hello\nbye\n", "a.txt": "x\nhello there\n" });

        expect(await search("hello")).toEqual({
          ok: true,
          value: { matches: [{ path: "a.txt", line: 2, text: "hello there" }], truncated: false, warning: null },
        });
        expect(await search("hello", { ignoreCase: true })).toMatchObject({
          ok: true,
          value: { matches: [{ path: "a.txt", line: 2 }, { path: "b.txt", line: 1 }] },
        });
      }, 20000);

      test("warns about unreadable files even when no lines match", async () => {
        await makeFiles({ "notes.txt": "invoice", "billing.txt": "invoice" });
        expect(await search("absent")).toEqual({
          ok: true,
          value: { matches: [], truncated: false, warning: null },
        });

        await chmod(join(root, "billing.txt"), 0);
        const warning = expect.stringContaining("billing.txt");
        expect(await search("invoice")).toEqual({
          ok: true,
          value: { matches: [{ path: "notes.txt", line: 1, text: "invoice" }], truncated: false, warning },
        });
        expect(await search("absent")).toEqual({
          ok: true,
          value: { matches: [], truncated: false, warning },
        });
      }, 20000);

      test("narrows by glob and path", async () => {
        await makeFiles({ "notes.md": "total", "data.csv": "total", "sub/more.md": "total" });

        const paths = async (options: { path?: string; glob?: string }) => {
          const result = await search("total", options);
          return result.ok ? result.value.matches.map(match => match.path) : result;
        };

        expect(await paths({ glob: "*.md" })).toEqual(["notes.md", "sub/more.md"]);
        expect(await paths({ path: "sub" })).toEqual(["sub/more.md"]);
      }, 20000);

      test("skips hidden and ignored files", async () => {
        await makeFiles({
          "visible.txt": "secret",
          ".hidden.txt": "secret",
          ".gitignore": "build/\n",
          "build/out.txt": "secret",
        });

        expect(await search("secret")).toMatchObject({
          ok: true,
          value: { matches: [{ path: "visible.txt" }] },
        });
        expect(await search("secret", { glob: "*.txt" })).toMatchObject({
          ok: true,
          value: { matches: [{ path: "visible.txt" }] },
        });
      }, 20000);

      test("returns at most 100 matches and marks the rest", async () => {
        await makeFiles({ "log.txt": "match\n".repeat(250) });
        const result = await search("match");

        expect(result.ok && result.value.matches.length).toBe(100);
        expect(result).toMatchObject({ ok: true, value: { truncated: true, warning: null } });
      }, 10000);

      test("trims long lines", async () => {
        await makeFiles({ "data.min.js": `x${"a".repeat(2000)}` });
        const result = await search("x");

        expect(result.ok && result.value.matches[0]?.text).toBe(`x${"a".repeat(199)}…`);
      }, 10000);

      test("reports bad patterns and paths", async () => {
        await makeFiles({ ".git/config": "a" });

        expect(await search("a(")).toMatchObject({ ok: false, error: { code: "invalid_pattern" } });
        expect(await search("a", { path: "missing" })).toMatchObject({
          ok: false,
          error: { code: "not_found" },
        });
        // On Linux the hidden folder is there but empty.
        expect(await search("a", { path: ".git" })).toMatchObject(
          process.platform === "linux" ? { ok: true, value: { matches: [] } } : { ok: false, error: { code: "permission_denied" } },
        );
        expect(await search("a", { path: ".git/config" })).toMatchObject({
          ok: false,
          error: { code: hidden },
        });
      }, 20000);
    });

    describe("findFiles", () => {
      function find(pattern: string, path: string | null = null) {
        return workspace.findFiles({ pattern, path, signal: new AbortController().signal });
      }

      test("lists matching files at any depth, sorted", async () => {
        await makeFiles({ "b.md": "", "a.md": "", "docs/c.md": "", "data.csv": "" });

        expect(await find("*.md")).toEqual({
          ok: true,
          value: { paths: ["a.md", "b.md", "docs/c.md"], truncated: false, warning: null },
        });
        expect(await find("*.md", "docs")).toMatchObject({
          ok: true,
          value: { paths: ["docs/c.md"] },
        });
      }, 20000);

      test("skips hidden and ignored files", async () => {
        await makeFiles({
          "report.txt": "",
          ".hidden.txt": "",
          ".gitignore": "build/\n",
          "build/out.txt": "",
        });

        expect(await find("*.txt")).toEqual({
          ok: true,
          value: { paths: ["report.txt"], truncated: false, warning: null },
        });
      }, 10000);

      test("keeps readable paths and warns about directories it cannot traverse", async () => {
        await makeFiles({ "visible.txt": "", "private/hidden.txt": "" });
        expect(await find("*.csv")).toEqual({
          ok: true,
          value: { paths: [], truncated: false, warning: null },
        });

        const directory = join(root, "private");
        await chmod(directory, 0);
        try {
          // On Linux the sandbox hides a folder it can't read, so there's nothing to warn about.
          expect(await find("*.txt")).toEqual({
            ok: true,
            value: { paths: ["visible.txt"], truncated: false, warning: process.platform === "linux" ? null : expect.stringContaining("private") },
          });
        } finally {
          await chmod(directory, 0o700);
        }
      }, 20000);

      test("includes an ignored file the glob matches", async () => {
        await makeFiles({ "app.log": "", "report.txt": "", ".gitignore": "*.log\n" });

        expect(await find("*.log")).toMatchObject({ ok: true, value: { paths: ["app.log"] } });
        expect(await find("*")).toMatchObject({ ok: true, value: { paths: ["app.log", "report.txt"] } });
      }, 20000);

      test("returns at most 300 paths and marks the rest", async () => {
        await makeFiles(
          Object.fromEntries(Array.from({ length: 301 }, (_, index) => [`f${index}.txt`, ""])),
        );
        const result = await find("*.txt");

        expect(result.ok && result.value.paths.length).toBe(300);
        expect(result).toMatchObject({ ok: true, value: { truncated: true, warning: null } });
      }, 20000);

      test("reports bad patterns and paths", async () => {
        expect(await find("[")).toMatchObject({ ok: false, error: { code: "invalid_pattern" } });
        expect(await find("*", "missing")).toMatchObject({ ok: false, error: { code: "not_found" } });
      }, 20000);
    });
  },
);
