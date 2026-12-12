import type { Json, Task } from "../protocol/index.ts";
import type { ItemBody, SessionPrompt } from "./index.ts";

type MustBeJson<T extends Json> = T;

export type SavedIsJson = [
  MustBeJson<ItemBody>,
  MustBeJson<SessionPrompt>,
  MustBeJson<Task[]>,
];
