import type { CreateSessionOptions, ResumeSessionOptions, Session } from "../protocol/index.ts";
import type { Config } from "../config/index.ts";
import type { CallModel } from "../provider/index.ts";
import type { DomainRow, Storage } from "../storage/index.ts";

export type SessionDependencies = {
  home: string;
  version: string;
  storage: Storage;
  callModel: CallModel;
  config: Config;
};

/** A new session: nothing is saved until its first run */
export function createLiveSession(deps: SessionDependencies, options: CreateLiveSessionOptions): Session { throw new Error("not built yet"); }

export type CreateLiveSessionOptions = {
  domain: DomainRow;
  cwd: string;
  kind: CreateSessionOptions["kind"];
};

/** Holds the session, repairs an unfinished run, loads every item. Fails with not_found or in_use */
export async function resumeLiveSession(deps: SessionDependencies, options: ResumeSessionOptions): Promise<Session> { throw new Error("not built yet"); }
