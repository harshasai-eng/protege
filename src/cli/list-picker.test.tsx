import { Text } from "ink";
import { render } from "ink-testing-library";
import { expect, test, vi } from "vitest";
import { keys, settle } from "./keys.ts";
import { ListPicker } from "./list-picker.tsx";

const names = ["Accruals", "Board pack", "Cash forecast", "Vendor payments", "Expenses", "Vendor onboarding"];
const rows = names.map((name, index) => ({ key: `r${index}`, label: name, search: `${name} ${index === 0 ? "Hiring" : "Finance"}` }));

function list({ count = names.length, startOnList = false } = {}) {
  const onSelect = vi.fn();
  const onBack = vi.fn();
  const screen = render(
    <ListPicker
      heading={<Text>Sessions</Text>}
      pinned={{ key: "new", label: "New session" }}
      rows={rows.slice(0, count)}
      noun="sessions"
      startOnList={startOnList}
      size={3}
      action="open"
      onSelect={onSelect}
      onBack={onBack}
    />,
  );

  async function press(...sequence: string[]) {
    for (const key of sequence) {
      await settle();
      screen.stdin.write(key);
    }
    await settle();
  }

  return { ...screen, onSelect, onBack, press, height: () => screen.lastFrame()?.split("\n").length };
}

test("the pinned row stays while the list scrolls, and the height never changes", async () => {
  const { lastFrame, press, height } = list();
  const before = height();
  expect(lastFrame()).toContain("› New session");
  expect(lastFrame()).not.toContain("↑ more");

  await press(keys.down, keys.down, keys.down, keys.down);

  expect(lastFrame()).toContain("  New session");
  expect(lastFrame()).toContain("› Vendor payments");
  expect(lastFrame()).not.toContain("Accruals");
  expect(lastFrame()).toContain("↑ more");
  expect(lastFrame()).toContain("↓ more");
  expect(height()).toBe(before);
});

test("typing filters, moves to the first match, and Enter opens it", async () => {
  const { lastFrame, onSelect, press, height } = list();
  const before = height();

  await press("v", "end");

  expect(lastFrame()).toContain("Sessions · vend");
  expect(lastFrame()).toContain("› Vendor payments");
  expect(lastFrame()).toContain("Vendor onboarding");
  expect(lastFrame()).not.toContain("Expenses");
  expect(height()).toBe(before);

  await press(keys.enter);
  expect(onSelect).toHaveBeenCalledWith("r3");
});

test("the filter matches more than the label, such as the domain", async () => {
  const { lastFrame, press } = list();

  await press("hiring");

  expect(lastFrame()).toContain("› Accruals");
  expect(lastFrame()).not.toContain("Board pack");
});

test("with no match it says so, and Enter takes the pinned row", async () => {
  const { lastFrame, onSelect, press } = list();

  await press("zzz");
  expect(lastFrame()).toContain("No sessions match");
  expect(lastFrame()).toContain("› New session");

  await press(keys.enter);
  expect(onSelect).toHaveBeenCalledWith("new");
});

test("Esc clears the filter first, then goes back", async () => {
  const { lastFrame, onBack, press } = list();

  await press("vend", keys.escape);
  expect(lastFrame()).toContain("type to filter");
  expect(onBack).not.toHaveBeenCalled();

  await press(keys.escape);
  expect(onBack).toHaveBeenCalledTimes(1);
});

test("Backspace takes back a letter", async () => {
  const { lastFrame, press } = list();

  await press("cax", "\u007F");

  expect(lastFrame()).toContain("Sessions · ca");
  expect(lastFrame()).toContain("› Cash forecast");
});

test("a list that fits has no filter, and typing does nothing", async () => {
  const { lastFrame, press } = list({ count: 3, startOnList: true });

  await press("zzz");

  expect(lastFrame()).not.toContain("type to filter");
  expect(lastFrame()).toContain("› Accruals");
  expect(lastFrame()).toContain("Cash forecast");
});
