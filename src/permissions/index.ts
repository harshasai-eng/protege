import type { Mode } from "../protocol/index.ts";

export function checkPermission(check: PermissionCheck): PermissionDecision { throw new Error("not built yet"); }

export type PermissionCheck = {
  mode: Mode;
  cwd: string;
  home: string;
  effect: "read" | "change";
  paths: string[];
};

export type PermissionDecision =
  | { kind: "allow" }
  | { kind: "ask" }
  | { kind: "deny"; reason: "protected_path" | "plan_mode" };
