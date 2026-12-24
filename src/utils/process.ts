import { setTimeout as sleep } from "node:timers/promises";

const STOP_GRACE_MS = 2_000;

/** Stops a detached child's process group: SIGTERM, then SIGKILL if its output hasn't closed within 2 s.
 *  Resolves once it has closed or been sent SIGKILL. closed must settle on the child's "close" event, which
 *  waits for every process holding its output. A descendant that ignores SIGTERM and doesn't hold the output is
 *  left running, as in opencode. */
export async function stopGroup(pid: number, closed: Promise<void>): Promise<void> {
  signalGroup(pid, "SIGTERM");

  // Unreferenced, so a stop that's already over never keeps Protege running.
  const done = await Promise.race([closed.then(() => true), sleep(STOP_GRACE_MS, false, { ref: false })]);
  if (!done) signalGroup(pid, "SIGKILL");
}

/** ESRCH: it's already gone. EPERM: on macOS, a group whose processes have died but not yet been collected. */
function signalGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch (error) {
    if (error instanceof Error && "code" in error && (error.code === "ESRCH" || error.code === "EPERM")) return;
    throw error;
  }
}
