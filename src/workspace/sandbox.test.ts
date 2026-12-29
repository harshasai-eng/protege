import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { SandboxRuntimeConfigSchema } from "@anthropic-ai/sandbox-runtime";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { developmentPaths } from "../config/index.ts";
import { runtimePaths } from "./runtime.ts";
import { buildSandboxConfig, checkSandbox, runSandboxed } from "./sandbox.ts";
import type { SandboxOptions } from "./sandbox.ts";

describe("buildSandboxConfig", () => {
  const root = resolve("workspace");
  const paths = {
    app: resolve("app"),
    home: resolve("home", ".protege"),
    runtime: resolve("runtime"),
  };

  const readOnly = buildSandboxConfig({
    root,
    paths,
    access: "read_only",
  });

  const readWrite = buildSandboxConfig({
    root,
    paths,
    access: "read_write",
  });

  test("produces valid sandbox configurations", () => {
    expect(SandboxRuntimeConfigSchema.safeParse(readOnly).success).toBe(true);
    expect(SandboxRuntimeConfigSchema.safeParse(readWrite).success).toBe(true);
  });

  test("restricts general reads and allows the workspace", () => {
    expect(readOnly.filesystem.denyRead).toContain("/");

    expect(readOnly.filesystem.allowRead).toContainEqual({
      path: root,
      literal: true,
    });
  });

  test("grants no write paths in read-only mode", () => {
    expect(readOnly.filesystem.allowWrite).toEqual([]);
  });

  test("grants write access only to the workspace", () => {
    expect(readWrite.filesystem.allowWrite).toEqual([
      { path: root, literal: true },
    ]);
  });

  test.each([
    ".env",
    ".env.*",
    ".git",
    ".ssh",
    ".aws",
    ".gnupg",
    ".azure",
    ".config/gcloud",
  ])("protects %s at every directory depth", name => {
    const direct = join(root, name);
    const nested = join(root, "**", name);

    expect(readWrite.filesystem.denyRead).toContain(direct);
    expect(readWrite.filesystem.denyRead).toContain(nested);

    expect(readWrite.filesystem.denyWrite).toContain(direct);
    expect(readWrite.filesystem.denyWrite).toContain(nested);
  });

  test("protects the installation in both modes", () => {
    const runtime = { path: paths.runtime, literal: true };
    for (const { filesystem } of [readOnly, readWrite]) {
      expect(filesystem.allowRead).toContainEqual(runtime);
      expect(filesystem.denyWrite).toContainEqual(runtime);
      for (const path of [paths.app, paths.home]) {
        expect(filesystem.denyRead).toContainEqual({ path, literal: true });
        expect(filesystem.denyWrite).toContainEqual({ path, literal: true });
      }
    }
  });

  test("allows no network domains in either mode", () => {
    for (const config of [readOnly, readWrite]) {
      expect(config.network.allowedDomains).toEqual([]);
      expect(config.network.strictAllowlist).toBe(true);
    }
  });
});

// On Linux the sandbox runs the runtime's ripgrep, so each test's runtime links the installed one's; a fresh checkout
// skips these there until it's installed.
const installedRipgrep = runtimePaths(developmentPaths().runtime).ripgrep;
const canSandbox = process.platform === "darwin" || (process.platform === "linux" && existsSync(installedRipgrep));

// On Linux a write to a hidden path succeeds into a private folder and is lost; macOS refuses it.
const refusesHiddenWrites = process.platform === "darwin";

async function linkRipgrep(runtime: string) {
  if (process.platform !== "linux") return;
  const { ripgrep } = runtimePaths(runtime);
  await mkdir(dirname(ripgrep), { recursive: true });
  await symlink(installedRipgrep, ripgrep);
}

describe.runIf(canSandbox)("runSandboxed", () => {
  let directory: string;
  let options: SandboxOptions;

  beforeEach(async () => {
    directory = await realpath(
      await mkdtemp(join(tmpdir(), "protege-sandbox-"))
    );

    options = {
      root: join(directory, "workspace"),
      paths: {
        app: join(directory, "app"),
        home: join(directory, "home"),
        runtime: join(directory, "runtime"),
      },
      access: "read_only",
    };

    await mkdir(options.root);
    for (const path of Object.values(options.paths)) await mkdir(path);
    await linkRipgrep(options.paths.runtime);
  });

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  test("executes a command and captures stdout", async () => {
    const result = await runSandboxed(options, {
      command: "echo hello",
      timeoutMs: 5000,
      signal: new AbortController().signal,
    });

    expect(result.exitCode).toBe(0);
    expect(result.output.truncated).toBe(false);
    expect(result.ended).toBe("exited");
    expect(result.output.stdout().toString()).toBe("hello\n");
  }, 10000);

  test("captures the exit code of a failed command", async () => {
    const result = await runSandboxed(options, {
      command: "exit 7",
      timeoutMs: 5000,
      signal: new AbortController().signal,
    });

    expect(result.exitCode).toBe(7);
    expect(result.ended).toBe("exited");
  }, 10000);

  test("reads a file inside the workspace", async () => {
    await writeFile(join(options.root, "report.txt"), "Invoice 001");

    const result = await runSandboxed(options, {
      command: "/bin/cat report.txt",
      timeoutMs: 5000,
      signal: new AbortController().signal,
    });

    expect(result.exitCode).toBe(0);
    expect(result.output.stdout().toString()).toBe("Invoice 001");
  }, 10000);

  test("stops a command after its timeout", async () => {
    const result = await runSandboxed(options, {
      command: "/bin/sleep 2",
      timeoutMs: 100,
      signal: new AbortController().signal,
    });

    expect(result.ended).toBe("timeout");
    expect(result.exitCode).toBeNull();
  }, 10000);

  test("cancels a running command", async () => {
    const controller = new AbortController();

    const timer = setTimeout(() => controller.abort(), 200);

    try {
      const result = await runSandboxed(options, {
        command: "/bin/sleep 2",
        timeoutMs: 5000,
        signal: controller.signal,
      });

      expect(result.ended).toBe("cancelled");
      expect(result.exitCode).toBeNull();
    } finally {
      clearTimeout(timer);
    }
  }, 10000);

  // Stopped early in its start, bubblewrap's inner process can be left orphaned in a session of its own, holding the
  // output. The race can't be staged from inside a command, so this provokes the real one: it hits about one stop in
  // 25, so 50 attempts catch a regression in most runs, not every one.
  test.runIf(process.platform === "linux")("a stop early in a command's start always finishes", async () => {
    for (let attempt = 0; attempt < 50; attempt++) {
      const run = runSandboxed(options, { command: "/bin/sleep 2", timeoutMs: 100, signal: new AbortController().signal });
      let guard: NodeJS.Timeout | undefined;
      const stuck = new Promise<"stuck">((resolve) => (guard = setTimeout(() => resolve("stuck"), 6_000)));

      try {
        expect(await Promise.race([run.then((result) => result.ended), stuck])).toBe("timeout");
      } finally {
        clearTimeout(guard);
      }
    }
  }, 120_000);

  test("does not execute an already cancelled request", async () => {
    const result = await runSandboxed(options, {
      command: "echo hello",
      timeoutMs: 5000,
      signal: AbortSignal.abort(),
    });

    expect(result.ended).toBe("cancelled");
    expect(result.exitCode).toBeNull();
    expect(result.output.stdout().length).toBe(0);
  }, 10000);

  test("force kills descendants that ignore termination and still hold the output", async () => {
    const controller = new AbortController();
    const pidFile = join(options.root, "child.pid");

    const running = runSandboxed(
      { ...options, access: "read_write" },
      {
        command: `
          /bin/sh -c 'trap "" TERM; echo $$ > child.pid; exec /bin/sleep 15' </dev/null &
          wait
        `,
        timeoutMs: 20000,
        signal: controller.signal,
      },
    );

    await expect.poll(async () => {
      return readFile(pidFile, "utf8").catch(() => "");
    }, { timeout: 5000 }).toMatch(/^\d+\s*$/);

    const pid = Number(await readFile(pidFile, "utf8"));

    const cancelled = performance.now();
    controller.abort();

    const result = await running;

    // It would end by itself after 15 s; SIGKILL comes after 2.
    expect(performance.now() - cancelled).toBeLessThan(5000);
    expect(result.ended).toBe("cancelled");

    // On Linux the pid is the sandbox's own numbering, meaningless outside it; the time above shows the kill there.
    if (process.platform !== "darwin") return;

    await expect.poll(() => {
      try {
        process.kill(pid, 0);
        return true;
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ESRCH") {
          return false;
        }
        throw error;
      }
    }, { timeout: 6500 }).toBe(false);
  }, 20000);

  test("prevents writes in a read-only workspace", async () => {
    const result = await runSandboxed(options, {
      command: "echo hello > report.txt",
      timeoutMs: 5000,
      signal: new AbortController().signal,
    });

    expect(result.ended).toBe("exited");
    expect(result.exitCode).not.toBe(0);

    await expect(
      readFile(join(options.root, "report.txt"), "utf8"),
    ).rejects.toMatchObject({ code: "ENOENT" });
  }, 10000);

  test("allows writes in a read-write workspace", async () => {
    const result = await runSandboxed(
      { ...options, access: "read_write" },
      {
        command: "echo hello > report.txt",
        timeoutMs: 5000,
        signal: new AbortController().signal,
      },
    );

    expect(result.ended).toBe("exited");
    expect(result.exitCode).toBe(0);

    const content = await readFile(join(options.root, "report.txt"), "utf8");
    expect(content).toBe("hello\n");
  }, 10000);

  test.each(["read_only", "read_write"] as const)(
    "prevents reading outside the workspace in %s mode",
    async access => {
      const outside = join(directory, "outside.txt");
      await writeFile(outside, "private information");

      const result = await runSandboxed(
        { ...options, access },
        {
          command: "/bin/cat ../outside.txt",
          timeoutMs: 5000,
          signal: new AbortController().signal,
        },
      );

      expect(result.ended).toBe("exited");
      expect(result.exitCode).not.toBe(0);
      expect(result.output.stdout().length).toBe(0);
    },
    10000,
  );

  test.each(["read_only", "read_write"] as const)(
    "prevents writing outside the workspace in %s mode",
    async access => {
      const outside = join(directory, "outside.txt");
      await writeFile(outside, "original");

      const result = await runSandboxed(
        { ...options, access },
        {
          command: "echo changed > ../outside.txt",
          timeoutMs: 5000,
          signal: new AbortController().signal,
        },
      );

      expect(result.ended).toBe("exited");
      if (refusesHiddenWrites) expect(result.exitCode).not.toBe(0);

      const content = await readFile(outside, "utf8");
      expect(content).toBe("original");
    },
    10000,
  );

  test.each([
    ".env",
    ".env.local",
    ".git/config",
    ".ssh/id_rsa",
    ".aws/credentials",
    ".gnupg/private.key",
    ".azure/config",
    ".config/gcloud/credentials.db",
    "project/.env",
    "project/.git/config",
  ])(
    "prevents reading and writing %s",
    async path => {
      const file = join(options.root, path);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, "private information");

      const workspace = { ...options, access: "read_write" } as const;

      const read = await runSandboxed(workspace, {
        command: `/bin/cat ${path}`,
        timeoutMs: 5000,
        signal: new AbortController().signal,
      });

      expect(read.ended).toBe("exited");
      expect(read.exitCode).not.toBe(0);
      expect(read.output.stdout().length).toBe(0);

      const write = await runSandboxed(workspace, {
        command: `echo changed > ${path}`,
        timeoutMs: 5000,
        signal: new AbortController().signal,
      });

      expect(write.ended).toBe("exited");
      if (refusesHiddenWrites) expect(write.exitCode).not.toBe(0);

      const content = await readFile(file, "utf8");
      expect(content).toBe("private information");
    },
    10000,
  );

  test.each(["app", "home"] as const)(
    "protects %s inside a writable workspace",
    async key => {
      const path = join(options.root, "private");
      await mkdir(path);
      const file = join(path, "settings");
      await writeFile(file, "private settings");

      const workspace: SandboxOptions = {
        root: options.root,
        paths: { ...options.paths, [key]: path },
        access: "read_write",
      };

      const read = await runSandboxed(workspace, {
        command: "/bin/cat private/settings",
        timeoutMs: 5000,
        signal: new AbortController().signal,
      });
      expect(read.ended).toBe("exited");
      expect(read.exitCode).not.toBe(0);
      expect(read.output.stdout().length).toBe(0);

      const write = await runSandboxed(workspace, {
        command: "echo changed > private/settings",
        timeoutMs: 5000,
        signal: new AbortController().signal,
      });
      expect(write.ended).toBe("exited");
      if (refusesHiddenWrites) expect(write.exitCode).not.toBe(0);
      expect(await readFile(file, "utf8")).toBe("private settings");
    },
    10000,
  );

  test("reads the runtime outside the workspace", async () => {
    await writeFile(join(options.paths.runtime, "version"), "1");
    const result = await runSandboxed(options, {
      command: "/bin/cat ../runtime/version",
      timeoutMs: 5000,
      signal: new AbortController().signal,
    });
    expect(result.exitCode).toBe(0);
    expect(result.output.stdout().toString()).toBe("1");
  }, 10000);

  test("keeps the runtime read-only inside a writable workspace", async () => {
    const runtime = join(options.root, "runtime");
    await mkdir(runtime);
    await linkRipgrep(runtime);
    const file = join(runtime, "version");
    await writeFile(file, "1");

    const result = await runSandboxed(
      { ...options, paths: { ...options.paths, runtime }, access: "read_write" },
      {
        command: "/bin/cat runtime/version && echo changed > runtime/version",
        timeoutMs: 5000,
        signal: new AbortController().signal,
      },
    );
    expect(result.ended).toBe("exited");
    expect(result.exitCode).not.toBe(0);
    expect(result.output.stdout().toString()).toBe("1");
    expect(await readFile(file, "utf8")).toBe("1");
  }, 10000);

  test("reads the runtime but nothing of the app when the workspace holds the install, as a home folder does", async () => {
    const install = join(options.root, ".local", "share", "protege", "0.1.0");
    const app = join(install, "app");
    const runtime = join(install, "runtime");
    await mkdir(app, { recursive: true });
    await mkdir(runtime, { recursive: true });
    await linkRipgrep(runtime);
    await writeFile(join(runtime, "version"), "1");
    await writeFile(join(app, "bundle.json"), "{}");
    const home: SandboxOptions = { ...options, paths: { ...options.paths, app, runtime }, access: "read_write" };
    const run = (command: string) => runSandboxed(home, { command, timeoutMs: 5000, signal: new AbortController().signal });

    const read = await run(`/bin/cat ${join(runtime, "version")}`);
    expect(read.output.stdout().toString()).toBe("1");

    const hidden = await run(`/bin/cat ${join(app, "bundle.json")}`);
    expect(hidden.exitCode).not.toBe(0);
    expect(hidden.output.stdout().length).toBe(0);

    const write = await run(`echo changed > ${join(runtime, "version")}`);
    expect(write.exitCode).not.toBe(0);
    expect(await readFile(join(runtime, "version"), "utf8")).toBe("1");
  }, 20000);

  test("prevents network connections", async () => {
    const server = createServer((_request, response) => {
      response.end("hello");
    });

    server.listen(0, "127.0.0.1");
    await once(server, "listening");

    try {
      const address = server.address();

      if (!address || typeof address === "string") {
        throw new Error("Expected a TCP address");
      }

      const url = `http://127.0.0.1:${address.port}`;

      const direct = await fetch(url);
      expect(await direct.text()).toBe("hello");

      const result = await runSandboxed(
        { ...options, access: "read_write" },
        {
          command: `/usr/bin/curl --noproxy '*' --silent --max-time 3 ${url}`,
          timeoutMs: 5000,
          signal: new AbortController().signal,
        },
      );

      expect(result.ended).toBe("exited");
      expect(result.exitCode).toBe(7);
      expect(result.output.stdout().length).toBe(0);
    } finally {
      server.close();
    }
  }, 10000);

  test("limits output while preserving the beginning and end", async () => {
    const data = Buffer.alloc(12 * 1024 * 1024, "x");

    data.write("START", 0);
    data.write("END", data.length - 3);

    await writeFile(join(options.root, "large.txt"), data);

    const result = await runSandboxed(options, {
      command: "/bin/cat large.txt",
      timeoutMs: 5000,
      signal: new AbortController().signal,
    });

    expect(result.ended).toBe("exited");
    expect(result.exitCode).toBe(0);
    expect(result.output.truncated).toBe(true);

    const output = result.output.stdout();

    expect(output.length).toBe(10 * 1024 * 1024);
    expect(output.subarray(0, 5).toString()).toBe("START");
    expect(output.subarray(-3).toString()).toBe("END");
  }, 10000);
});

describe("checkSandbox", () => {
  test.runIf(canSandbox)("passes where commands can be sandboxed", async () => {
    expect(await checkSandbox(developmentPaths())).toBeNull();
  }, 10000);

  test.runIf(process.platform === "linux")("names what's missing on Linux, and how to install it", async () => {
    const runtime = await mkdtemp(join(tmpdir(), "protege-no-runtime-"));

    try {
      const problem = await checkSandbox({ ...developmentPaths(), runtime });
      expect(problem).toContain("ripgrep");
      expect(problem).toContain("sudo apt-get install bubblewrap socat");
    } finally {
      await rm(runtime, { recursive: true, force: true });
    }
  });
});
