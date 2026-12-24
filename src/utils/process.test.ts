import { spawn } from "node:child_process";
import { afterEach, expect, test, vi } from "vitest";
import { stopGroup } from "./index.ts";

afterEach(() => {
  vi.restoreAllMocks();
});

/** A shell in a process group of its own, with a child that shares its output, and a promise of its close.
 *  Resolves once the script has set itself up and said so. */
async function group(script: string): Promise<{ pid: number; closed: Promise<void> }> {
  const child = spawn("/bin/sh", ["-c", `${script}\necho ready\nwait`], { detached: true });
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  await new Promise((resolve) => child.stdout.once("data", resolve));
  return { pid: child.pid!, closed };
}

function errno(code: string): Error {
  return Object.assign(new Error(`kill ${code}`), { code });
}

test.skipIf(process.platform === "win32")("a group that stops on SIGTERM is done as soon as its output closes", async () => {
  const { pid, closed } = await group("/bin/sleep 30 &");
  const started = performance.now();

  await stopGroup(pid, closed);

  expect(performance.now() - started).toBeLessThan(1_000);
});

test.skipIf(process.platform === "win32")("a group that ignores SIGTERM and holds the output is sent SIGKILL after 2 s", async () => {
  const { pid, closed } = await group(`trap "" TERM; /bin/sleep 30 &`);
  const started = performance.now();

  await stopGroup(pid, closed);

  expect(performance.now() - started).toBeGreaterThanOrEqual(1_900);
  await closed;
}, 10_000);

test.each(["ESRCH", "EPERM"])("%s from a signal means there's nothing to stop", async (code) => {
  vi.spyOn(process, "kill").mockImplementation(() => {
    throw errno(code);
  });

  await expect(stopGroup(123, Promise.resolve())).resolves.toBeUndefined();
});

test("any other error from a signal is thrown", async () => {
  vi.spyOn(process, "kill").mockImplementation(() => {
    throw errno("EINVAL");
  });

  await expect(stopGroup(123, Promise.resolve())).rejects.toThrow("kill EINVAL");
});
