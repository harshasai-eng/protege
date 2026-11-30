import { homedir } from "node:os";
import { join } from "node:path";

/** Protege's own folder: PROTEGE_HOME when set, otherwise ~/.protege */
export function protegeHome(): string {
  return process.env.PROTEGE_HOME || join(homedir(), ".protege");
}

/**
 * The top level of Protege's home folder, in one place. Worked out once, by api/,
 * and passed down. The names inside each folder belong to its owner
 */
export function protegePaths(home: string) {
  return {
    home,
    config: join(home, "protege.yaml"), // config
    envFile: join(home, ".env"), // config
    logs: join(home, "logs"), // config
    database: join(home, "database"), // storage: protege.db and its backups
    locks: join(home, "locks"), // storage: session locks, update.lock, maintenance.lock
    artifacts: join(home, "artifacts"), // storage
    skills: join(home, "skills"), // storage
    trash: join(home, ".trash"), // storage
    runtime: join(home, "runtime"), // shell
  };
}

export type ProtegePaths = ReturnType<typeof protegePaths>;