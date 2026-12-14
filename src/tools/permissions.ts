import type { Mode } from "../protocol/index.ts";

export function checkPermission(check: PermissionCheck): PermissionDecision {
  const { mode, effect } = check;

  if (mode === "plan" && effect === "write") {
    return { kind: "deny", reason: "plan_mode" };
  }

  if (mode === "ask" && effect !== "read") {
    return { kind: "ask" };
  }

  return { kind: "allow" };
}

type PermissionCheck = {
  mode: Mode;
  effect: "read" | "write" | "execute";
};

type PermissionDecision =
  | { kind: "allow" }
  | { kind: "ask" }
  | { kind: "deny"; reason: "plan_mode" };
