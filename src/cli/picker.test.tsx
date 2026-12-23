import { render } from "ink-testing-library";
import { expect, test, vi } from "vitest";
import { keys, settle } from "./keys.ts";
import { Picker } from "./picker.tsx";

const rows = Array.from({ length: 12 }, (_, index) => ({ key: `r${index}`, label: `Row ${index}` }));

test("shows eight rows at a time, with a bare ↓ more below", () => {
  const { lastFrame } = render(<Picker rows={rows} onSelect={() => {}} />);

  expect(lastFrame()).toContain("› Row 0");
  expect(lastFrame()).toContain("Row 7");
  expect(lastFrame()).not.toContain("Row 8");
  expect(lastFrame()).toContain("↓ more");
  expect(lastFrame()).not.toContain("↑ more");
});

test("moving past the last visible row scrolls, and ↑ more appears", async () => {
  const { lastFrame, stdin } = render(<Picker rows={rows} onSelect={() => {}} />);

  for (let step = 0; step < 8; step++) {
    await settle(() => stdin.write(keys.down));
  }

  expect(lastFrame()).toContain("› Row 8");
  expect(lastFrame()).not.toContain("Row 0");
  expect(lastFrame()).toContain("↑ more");
  expect(lastFrame()).toContain("↓ more");
});

test("moving back within the window doesn't scroll it", async () => {
  const { lastFrame, stdin } = render(<Picker rows={rows} initial={9} onSelect={() => {}} />);

  await settle(() => stdin.write(keys.up));

  expect(lastFrame()).toContain("› Row 8");
  expect(lastFrame()).toContain("Row 9");
  expect(lastFrame()).not.toContain("Row 1\n");
});

test("Enter selects the highlighted row, and Esc goes back", async () => {
  const onSelect = vi.fn();
  const onBack = vi.fn();
  const { stdin } = render(<Picker rows={rows} initial={1} onSelect={onSelect} onBack={onBack} />);

  await settle(() => stdin.write(keys.down));
  await settle(() => stdin.write(keys.enter));
  await settle(() => stdin.write(keys.escape));

  expect(onSelect).toHaveBeenCalledWith("r2");
  expect(onBack).toHaveBeenCalledTimes(1);
});
