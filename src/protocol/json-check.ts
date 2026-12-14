import type {
  UserAnswer, ApiErrorData, CreateSessionOptions, Domain, Json, Mode, SessionOutcome,
  ResumeSessionOptions, RunEvent, SessionInfo, SessionSummary,
} from "./index.ts";

type MustBeJson<T extends Json> = T;

export type ApiIsJson = [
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
