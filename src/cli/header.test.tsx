import { render } from "ink-testing-library";
import { expect, test, vi } from "vitest";
import { Header, NAME, NAME_MIN_COLUMNS, TAGLINE, WINGS, WINGS_MIN_COLUMNS } from "./header.tsx";

const open = WINGS.at(-1) ?? [];

test("the name is as wide as the tagline, and the wings as tall as both", () => {
  expect(NAME.map((row) => row.length)).toEqual(NAME.map(() => TAGLINE.length));
  for (const stage of WINGS) {
    expect(stage).toHaveLength(NAME.length + 1);
    expect(new Set(stage.map((row) => row.length)).size).toBe(1);
  }
});

test("a narrow window loses the wings, then the drawn name, and keeps the tagline", () => {
  const at = (columns: number) => render(<Header columns={columns} animate={false} />).lastFrame() ?? "";

  expect(at(WINGS_MIN_COLUMNS)).toContain(`${open[0]}   ${NAME[0]}`);
  expect(at(WINGS_MIN_COLUMNS - 1)).toBe([...NAME, TAGLINE].join("\n"));
  expect(at(NAME_MIN_COLUMNS - 1)).toContain("P R O T E G E");
});

test("the wings open once, while the name is there from the start", async () => {
  const { lastFrame } = render(<Header columns={100} animate />);

  expect(lastFrame()).toContain(NAME[0]);
  expect(lastFrame()).not.toContain(open[0]);
  await vi.waitFor(() => expect(lastFrame()).toContain(open[0]));
});
