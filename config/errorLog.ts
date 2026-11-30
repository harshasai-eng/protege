import { appendFileSync, mkdirSync } from "node:fs";
import { readdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { inspect } from "node:util";
import { protegeHome, protegePaths } from "./paths.ts";
import { HARNESS_VERSION } from "./version.ts";

const DAY = 86_400_000;
const RETENTION_DAYS = 30; // log files older than this are deleted
const LOG_NAME = /^protege-(\d{4}-\d{2}-\d{2})\.log$/;

/** Each day's log file: logs/protege-YYYY-MM-DD.log, by UTC date */
export function logFile(logsDir: string, now: Date): string {
  return join(logsDir, `protege-${now.toISOString().slice(0, 10)}.log`);
}

/**
 * Appends an error to today's log file. Every Protege process shares it. Never throws
 * Synchronous: an exit right after (shutdown deadline, a second signal) can't drop the entry
 */
export function logError(
  context: string,
  err: unknown,
  logsDir: string = protegePaths(protegeHome()).logs,
  now: Date = new Date(),
): void {
  // inspect: the stack, the error's code and any cause
  const entry = `${now.toISOString()} protege ${HARNESS_VERSION} ${context}\n${inspect(err)}\n\n`;
  try {
    mkdirSync(logsDir, { recursive: true });
    appendFileSync(logFile(logsDir, now), entry, { mode: 0o600 });
  } catch {
    // A failed log write must not become a second error
  }
}

/**
 * Deletes log files more than 30 days old, judged by the date in their name.
 * For the startup maintenance. Never throws; returns how many it deleted
 */
export async function pruneLogs(logsDir: string, now: number): Promise<number> {
  const cutoff = now - RETENTION_DAYS * DAY;
  let names: string[];
  try {
    names = await readdir(logsDir);
  } catch {
    return 0; // no logs folder yet
  }
  let deleted = 0;
  for (const name of names) {
    const date = LOG_NAME.exec(name)?.[1];
    if (!date || Date.parse(date) >= cutoff) continue;
    try {
      await unlink(join(logsDir, name));
      deleted++;
    } catch {
      // Gone already, or open on Windows: next time
    }
  }
  return deleted;
}
