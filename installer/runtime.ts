import { existsSync } from "node:fs";
import { cp, rename, rm } from "node:fs/promises";
import { checkRuntime } from "../src/workspace/index.ts";

export async function installRuntime(
  source: string,
  destination: string,
): Promise<void> {
  const temp = `${destination}.tmp`;
  const previous = `${destination}.old`;

  // Recover if the last install stopped between the two renames.
  if (existsSync(previous) && !existsSync(destination)) {
    await rename(previous, destination);
  }

  await rm(temp, { recursive: true, force: true });

  try {
    await cp(source, temp, { recursive: true, verbatimSymlinks: true });

    const problem = await checkRuntime(temp);
    if (problem) {
      throw new Error(problem);
    }

    await rm(previous, { recursive: true, force: true });
    const replacing = existsSync(destination);
    if (replacing) {
      await rename(destination, previous);
    }

    try {
      await rename(temp, destination);
    } catch (error) {
      if (replacing) {
        await rename(previous, destination);
      }
      throw error;
    }

    await rm(previous, { recursive: true, force: true });
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}
