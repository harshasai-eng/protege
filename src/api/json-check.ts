// api/json-check.ts: makes sure everything the API sends or receives is plain JSON,
// so the API can later run as a server. Nothing imports this file; the typecheck reads it.
//
// Each line names a type that goes in or out of a call. If one isn't JSON
// (a Date, a Map, a function…), the typecheck fails on that line.
// Adding a call? Add the types it takes and gives back here.

import type {
  Answer, ApiErrorData, CreateSessionOptions, Domain, Json, Mode, Outcome,
  ResumeSessionOptions, RunEvent, SessionInfo, SessionSummary, SetupEvent,
} from "./index.ts";

/** Accepts only JSON: anything else is a compile error */
type MustBeJson<T extends Json> = T;

export type ApiIsJson = [
  MustBeJson<SetupEvent>,           // setup()'s events
  MustBeJson<Domain>,               // listDomains(), createDomain()
  MustBeJson<SessionSummary>,       // listSessions()
  MustBeJson<CreateSessionOptions>, // createSession()
  MustBeJson<ResumeSessionOptions>, // resumeSession()
  MustBeJson<SessionInfo>,          // session.info
  MustBeJson<RunEvent>,             // run()'s events
  MustBeJson<Mode>,                 // setMode()
  MustBeJson<Answer>,               // respond()
  MustBeJson<Outcome>,              // mark()
  MustBeJson<ApiErrorData>,         // every error
];