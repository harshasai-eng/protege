import { render } from "ink-testing-library";
import { expect, test, vi } from "vitest";
import { BIRD_COLUMNS, POSES } from "./bird.tsx";
import { BIRD_MIN_COLUMNS, Header, TAGLINE } from "./header.tsx";

const header = (columns: number, folder = "~/clients/acme") =>
  render(<Header folder={folder} columns={columns} animate={false} />).lastFrame() ?? "";

test("every pose is the same size, six pixels tall for the three lines of text", () => {
  for (const pose of Object.values(POSES)) {
    expect(pose).toHaveLength(6);
    for (const row of pose) expect(row).toMatch(new RegExp(`^[bwy.]{${BIRD_COLUMNS}}$`));
  }
});

test("the bird stands beside the name, the tagline and the folder, below a blank line", () => {
  const [blank, ...lines] = header(100).split("\n");

  expect(blank?.trim()).toBe("");
  expect(lines).toHaveLength(3);
  expect(lines[0]).toMatch(/[█▀▄].* {3}Protege$/);
  expect(lines[1]).toMatch(new RegExp(`[█▀▄].*${TAGLINE}$`));
  expect(lines[2]).toMatch(/[█▀▄].*~\/clients\/acme$/);
});

test("a narrow window loses the bird and keeps the text", () => {
  expect(header(BIRD_MIN_COLUMNS)).toMatch(/[█▀▄]/);
  expect(header(BIRD_MIN_COLUMNS - 1)).toBe(["", "Protege", TAGLINE, "~/clients/acme"].join("\n"));
});

test("a long folder is cut at its start, and stays on one line", () => {
  const lines = header(100, `~/${"deep/".repeat(40)}acme`).split("\n");

  expect(lines).toHaveLength(4);
  expect(lines[3]).toMatch(/ …\S*\/acme$/);
});

test("the bird plays its launch once and comes to rest, and the header's height never changes", async () => {
  const { lastFrame, frames } = render(<Header folder="~/clients/acme" columns={100} animate />);
  const rest = header(100);

  expect(lastFrame()).not.toBe(rest);
  expect(lastFrame()).toContain("Protege");

  // Off the ground, it fills the blank line; then it lands.
  await vi.waitFor(() => expect(lastFrame()?.split("\n")[0]).toMatch(/[█▀▄]/), { timeout: 5000 });
  await vi.waitFor(() => expect(lastFrame()).toBe(rest), { timeout: 5000 });
  expect(new Set(frames.map((frame) => frame.split("\n").length))).toEqual(new Set([4]));
});
