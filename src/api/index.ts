import type { Engine, SetupEvent } from "../protocol/index.ts";

export * from "../protocol/index.ts";

/** Fails with busy before the first event if another setup holds the lock. */
export async function* setup(): AsyncGenerator<SetupEvent> {
  throw new Error("not built yet");
}

/** Checks readiness without installing or migrating anything. */
export async function createEngine(): Promise<Engine> {
  throw new Error("not built yet");
}
