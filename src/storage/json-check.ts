// storage/json-check.ts: makes sure every type storage saves in a JSON column is plain JSON,
// so saving and loading gives back exactly what went in. Nothing imports this file; the typecheck reads it.
//
// Each line names a type saved as JSON. If one isn't JSON (a Date, a Map, a function…),
// the typecheck fails on that line. Saving a new type as JSON? Add it here.
// engine and tool parameters need no line: they're typed Json, so they're checked wherever they're set.
// provider data needs none either: only that provider's code reads it, so it isn't checked.

import type { Json, Task } from "../api/index.ts";
import type { ItemBody, Prompt, SessionOutcome } from "./index.ts";

/** Accepts only JSON: anything else is a compile error */
type MustBeJson<T extends Json> = T;

export type SavedIsJson = [
  MustBeJson<ItemBody>,       // items: content
  MustBeJson<Prompt>,         // sessions: prompt
  MustBeJson<Task[]>,         // sessions: tasks
  MustBeJson<SessionOutcome>, // sessions: outcome
];