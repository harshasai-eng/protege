import { existsSync } from "node:fs";
import { appendFile, mkdir, rename, stat } from "node:fs/promises";
import { join } from "node:path";

const ERROR_LOG = join("logs", "error.log");

/** Past this size the log moves to error.log.1, replacing the one there, so the two never take much more than twice this. */
const MAX_LOG_BYTES = 1_000_000;

/** Writes one error to logs/error.log. Never fails; writes nothing if the home folder is missing */
export async function logError(home: string, error: unknown, where: string): Promise<void> {
  try {
    // mkdir below would recreate a home folder that's gone.
    if (!existsSync(home)) {
      return;
    }

    const path = join(home, ERROR_LOG);
    await mkdir(join(home, "logs"), { recursive: true, mode: 0o700 });

    const size = await stat(path).then(
      (info) => info.size,
      () => 0,
    );

    if (size > MAX_LOG_BYTES) {
      await rename(path, `${path}.1`);
    }

    await appendFile(path, errorEntry(error, where), { mode: 0o600 });
  } catch {
    // Logging must never be the reason something else fails.
  }
}

/** How many wrapped errors an entry follows; a cause that points back at an earlier one would loop forever. */
const MAX_CAUSES = 5;

/** The time and where, then the error's stack and each error it wraps, indented under it. */
function errorEntry(error: unknown, where: string): string {
  const lines = [`${new Date().toISOString()} ${where}`];
  let current: unknown = error;

  for (let depth = 0; current !== undefined && depth <= MAX_CAUSES; depth++) {
    const text = current instanceof Error ? (current.stack ?? `${current.name}: ${current.message}`) : String(current);
    const labelled = depth === 0 ? text : `Caused by: ${text}`;
    lines.push(...labelled.split("\n").map((line) => `  ${line}`));
    current = current instanceof Error ? current.cause : undefined;
  }

  return `${lines.join("\n")}\n\n`;
}
