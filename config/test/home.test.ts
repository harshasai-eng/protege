import { chmod, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { prepareHome } from "../home.ts";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "protege-test-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const unix = process.platform !== "win32";

describe("prepareHome", () => {
  it("creates the folder", async () => {
    const home = join(dir, ".protege");
    expect(await prepareHome(home)).toEqual([]);
    expect((await stat(home)).isDirectory()).toBe(true);
  });

  it.skipIf(!unix)("creates it private", async () => {
    const home = join(dir, ".protege");
    await prepareHome(home);
    expect((await stat(home)).mode & 0o777).toBe(0o700);
  });

  it.skipIf(!unix)("makes an existing open folder private", async () => {
    await chmod(dir, 0o755);
    await prepareHome(dir);
    expect((await stat(dir)).mode & 0o777).toBe(0o700);
  });

});
