// permissions/index.ts: may a tool call run, does it need your approval, or is it blocked?
//
// One plain function, used by tools/ before each call. It keeps nothing, saves nothing and uses no other folder.
// It gives back a reason code, never words: tools/ turns a code into text through prompts/.
//
// Contents:
//   1. checkPermission()

import type { Mode } from "../api/index.ts";

// ── 1. checkPermission() ──

/** Decides for one call */
export function checkPermission(check: PermissionCheck): Permission { throw new Error("not built yet"); }

export type PermissionCheck = {
  mode: Mode;                // the mode when the call's batch formed
  cwd: string;
  home: string;              // the home folder: always protected, wherever PROTEGE_HOME puts it
  effect: "read" | "change"; // what the call does; a command counts as a change
  paths: string[];           // the files or folders it touches, if known
};

export type Permission =
  | { kind: "allow" }                                        // run it
  | { kind: "ask" }                                          // ask you first (an approval request)
  | { kind: "deny"; reason: "protected_path" | "plan_mode" }; // blocked; the call fails with this reason