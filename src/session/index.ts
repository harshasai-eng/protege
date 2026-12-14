import type { CreateSessionOptions, Mode, ResumeSessionOptions, Session } from "../protocol/index.ts";
import type { Config, ProtegePaths } from "../config/index.ts";
import type { CallModel } from "../provider/index.ts";
import type { DomainRow, Storage } from "../storage/index.ts";
import { createWorkspace, type Workspace } from "../workspace/index.ts";

export type SessionDependencies = {
  paths: ProtegePaths;
  version: string;
  storage: Storage;
  callModel: CallModel;
  config: Config;
};

/** A new session: nothing is saved until its first run */
export function createLiveSession(deps: SessionDependencies, options: CreateLiveSessionOptions): Session { throw new Error("not built yet"); }

export type CreateLiveSessionOptions = {
  domain: DomainRow;
  workspaceId: string;
  kind: CreateSessionOptions["kind"];
};

/** Holds the session, repairs an unfinished run, loads every item. Fails with not_found or in_use */
export async function resumeLiveSession(deps: SessionDependencies, options: ResumeSessionOptions): Promise<Session> { throw new Error("not built yet"); }

/** Snapshot access once per tool batch so a mode change applies to the next batch. */
function workspaceForBatch(paths: ProtegePaths, workspaceId: string, mode: Mode): Workspace {
  return createWorkspace({
    workspaceId,
    paths,
    access: mode === "plan" ? "read_only" : "read_write",
  });
}
