import { describe, expect, it } from "vitest";
import { END_REASONS, type NewItem } from "../index.ts";

// Most of what types/ promises is checked by the compiler: these lines must
// type-check, and each @ts-expect-error line must fail to

describe("NewItem", () => {
  it("pairs each item type that carries meta with its own shape", () => {
    const ok: NewItem[] = [
      { itemType: "pg:mode", itemJson: {}, meta: { mode: "ask" } },
      { itemType: "function_call_output", itemJson: {}, callId: "c1", meta: { clearable: true, exitCode: 0 } },
      { itemType: "message:user", itemJson: {} }, // no meta
      { itemType: "image_generation_call", itemJson: {} }, // a provider type we don't know
    ];
    // @ts-expect-error: a mode note's meta needs `mode`
    const wrongMeta: NewItem = { itemType: "pg:mode", itemJson: {}, meta: { clearable: true } };
    // @ts-expect-error: an item type without meta can't carry one
    const unexpected: NewItem = { itemType: "message:user", itemJson: {}, meta: { mode: "ask" } };
    expect([...ok, wrongMeta, unexpected]).toHaveLength(6);
  });

  it("keeps the fixed lists the database checks against", () => {
    expect(END_REASONS).toContain("context_overflow");
  });
});