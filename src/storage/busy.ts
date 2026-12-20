import { ApiError } from "../protocol/index.ts";

/** SQLite's result code when it gave up waiting for another connection's lock. Extended codes keep it in the low byte. */
const SQLITE_BUSY = 5;

/** Whether the error, or one it wraps (Drizzle puts SQLite's error in cause), is SQLite giving up on a lock.
 *  Follows a few causes at most, in case one points back at an earlier one. */
export function isBusy(error: unknown): boolean {
  let current = error;

  for (let depth = 0; current instanceof Error && depth <= 5; depth++, current = current.cause) {
    const code = (current as { errcode?: number }).errcode;

    if (code !== undefined && (code & 0xff) === SQLITE_BUSY) {
      return true;
    }
  }

  return false;
}

/** Runs one storage operation; if the database stayed locked past the 5 s wait, the caller is told to try again. */
export function translateBusy<T>(operation: () => T): T {
  try {
    return operation();
  } catch (error) {
    if (isBusy(error)) {
      throw new ApiError("busy", "Protege's database is busy; try again in a moment");
    }

    throw error;
  }
}
