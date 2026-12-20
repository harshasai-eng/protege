import { render } from "ink-testing-library";
import { expect, test } from "vitest";
import { Wordmark, WORDMARK } from "./wordmark.tsx";

test("every row of the wordmark is the same width, so the fill sweeps evenly", () => {
  const widths = new Set(WORDMARK.map((row) => Array.from(row).length));
  expect(widths.size).toBe(1);
});

test("the braille wordmark shows on a wide terminal, and plain letters on a narrow one", () => {
  expect(render(<Wordmark columns={100} animate={false} />).lastFrame()).toContain(WORDMARK[0]?.trimEnd());
  expect(render(<Wordmark columns={50} animate={false} />).lastFrame()).toBe("P R O T E G E");
});
