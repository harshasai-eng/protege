import type { Mode } from "../protocol/index.ts";

export type ToolEffect = "read" | "write" | "execute";

/** Whether a tool with this effect runs, waits for the user's approval, or is refused, in this mode. */
export function checkPermission(mode: Mode, effect: ToolEffect): "allow" | "ask" | "deny" {
  if (mode === "plan" && effect === "write") {
    return "deny";
  }

  if (mode === "ask" && effect !== "read") {
    return "ask";
  }

  return "allow";
}
