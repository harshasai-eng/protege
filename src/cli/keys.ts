import { act } from "react";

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

/** Does what's given, such as a key press, then waits until React has finished every render and effect it caused,
 *  however busy the machine. The wait also covers Ink's 20 ms for telling a lone Esc from a key sequence. */
export async function settle(action: () => void): Promise<void> {
  await act(async () => {
    action();
    await new Promise((resolve) => setTimeout(resolve, 30));
  });
}

/** Types each key in turn, as a person would, settling after each. */
export async function press(stdin: { write: (data: string) => void }, ...sequence: string[]): Promise<void> {
  for (const key of sequence) {
    await settle(() => stdin.write(key));
  }
}
