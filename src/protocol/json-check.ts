import type {
  UserAnswer, ApiErrorData, CreateSessionOptions, Domain, Json, Mode, SessionOutcome,
  ResumeSessionOptions, RunEvent, SessionInfo, SessionSummary, SetupEvent,
} from "./index.ts";

type MustBeJson<T extends Json> = T;

export type ApiIsJson = [
  MustBeJson<SetupEvent>,
  MustBeJson<Domain>,
  MustBeJson<SessionSummary>,
  MustBeJson<CreateSessionOptions>,
  MustBeJson<ResumeSessionOptions>,
  MustBeJson<SessionInfo>,
  MustBeJson<RunEvent>,
  MustBeJson<Mode>,
  MustBeJson<UserAnswer>,
  MustBeJson<SessionOutcome>,
  MustBeJson<ApiErrorData>,
];
