// session/index.ts: opening a session, behind the api's Session handle
//
// A session you hold lives in memory while you hold it: its items, its run loop, and every save of items
// and artifacts (session/ is the only writer). Fails with ApiError, the one value it imports from api/.
//
// Contents:
//   1. What every session needs: SessionDeps
//   2. Opening: createLiveSession(), resumeLiveSession()

import type { CreateSessionOptions, ResumeSessionOptions, Session } from "../api/index.ts";
import type { Config } from "../config/index.ts";
import type { CallModel } from "../provider/index.ts";
import type { DomainRow, Storage } from "../storage/index.ts";

// ── 1. What every session needs ──

/** Built once in api/ and passed to every session */
export type SessionDeps = {
  home: string;        // the home folder: for the error log, and handed to tools and permissions
  version: string;     // Protege's version: saved in the prompt, compared to notice an update
  storage: Storage;
  callModel: CallModel;
  config: Config;
};


// ── 2. Opening ──

/** A new session: nothing is saved until its first run */
export function createLiveSession(deps: SessionDeps, options: NewLiveSession): Session { throw new Error("not built yet"); }

export type NewLiveSession = {
  domain: DomainRow;
  cwd: string;
  kind: CreateSessionOptions["kind"];
};

/** Holds the session, repairs an unfinished run, loads every item. Fails with not_found or in_use */
export async function resumeLiveSession(deps: SessionDeps, options: ResumeSessionOptions): Promise<Session> { throw new Error("not built yet"); }