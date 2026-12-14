import type { Engine } from "../protocol/index.ts";

export * from "../protocol/index.ts";

/** Reports not_ready with guidance. Never installs software or migrates data. */
export async function createEngine(): Promise<Engine> {
  throw new Error("not built yet");
}
