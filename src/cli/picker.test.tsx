import { render } from "ink-testing-library";
import { expect, test, vi } from "vitest";
import { keys, settle } from "./keys.ts";
import { Picker } from "./picker.tsx";

const rows = [
  { key: "r0", label: "Row 0" },
  { key: "r1", label: "Row 1" },
  { key: "r2", label: "Row 2" },
];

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
