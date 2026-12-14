import { describe, expect, test } from "vitest";
import { checkPermission } from "./permissions.ts";

describe("checkPermission", () => {
  test.each([
    ["ask", "read", "allow"],
    ["ask", "write", "ask"],
    ["ask", "execute", "ask"],

    ["auto", "read", "allow"],
    ["auto", "write", "allow"],
    ["auto", "execute", "allow"],

    ["plan", "read", "allow"],
    ["plan", "write", "deny"],
    ["plan", "execute", "allow"],
  ] as const)("%s mode + %s → %s", (mode, effect, expected) => {
    const decision = checkPermission({ mode, effect });

    expect(decision.kind).toBe(expected);
  });
});
