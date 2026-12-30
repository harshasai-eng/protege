import { Text } from "ink";
import { useEffect, useState } from "react";
import type { RunActivity } from "../api/index.ts";
import { ACTIVITY_WORDS } from "./format.ts";

/** Wings beating: up, level, down, level. For Perdix, the apprentice given wings. */
const WINGS = ["⠑⠊", "⠒⠒", "⠔⠢", "⠒⠒"];
/** Protege's mark: the wings at rest, the up and down strokes at once. It titles every prompt and ends every run. */
export const MARK = "⠕⠪";
const FRAME_MS = 275;

/** A count that goes up once a frame while the component is shown. */
function useFrame(): number {
  const [frame, setFrame] = useState(0);

  useEffect(() => {
    const timer = setInterval(() => setFrame((count) => count + 1), FRAME_MS);
    return () => clearInterval(timer);
  }, []);

  return frame;
}

/** The wings, the activity's word with a light sweeping across it, the elapsed time, and how to stop. */
export function Spinner({ activity, stopping, startedAt }: { activity: RunActivity; stopping: boolean; startedAt: number }) {
  const frame = useFrame();
  const word = stopping ? "Stopping…" : ACTIVITY_WORDS[activity];
  const letters = Array.from(word);
  // The light moves one letter per frame, then pauses off the end before sweeping again.
  const light = frame % (letters.length + 4);
  const seconds = Math.floor((Date.now() - startedAt) / 1000);

  return (
    <Text>
      <Text color="cyan">{WINGS[frame % WINGS.length]} </Text>
      {letters.map((letter, index) => (
        <Text key={index} color={index === light ? "cyanBright" : "cyan"}>
          {letter}
        </Text>
      ))}
      <Text dimColor>
        {" "}
        {seconds}s{stopping ? "" : " · esc to stop"}
      </Text>
    </Text>
  );
}

/** The wings beating beside a word, for a wait that isn't a run. */
export function Flapping({ word }: { word: string }) {
  const frame = useFrame();
  return (
    <Text color="cyan">
      {WINGS[frame % WINGS.length]} {word}
    </Text>
  );
}
