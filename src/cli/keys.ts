/** Key sequences a terminal sends, for tests to type into a component. */
export const keys = {
  up: "\u001B[A",
  down: "\u001B[B",
  right: "\u001B[C",
  left: "\u001B[D",
  enter: "\r",
  escape: "\u001B",
  shiftTab: "\u001B[Z",
  ctrlC: "\u0003",
  ctrlD: "\u0004",
};

/** Lets Ink handle input and React re-render before a test looks at the screen. */
export function settle(ms = 30): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
