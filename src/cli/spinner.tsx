import { Text } from "ink";
import { useEffect, useState } from "react";
import type { RunActivity } from "../api/index.ts";

/** Wings beating: up, level, down, level. For Perdix, the apprentice given wings. */
const WINGS = ["⠑⠊", "⠒⠒", "⠔⠢", "⠒⠒"];
const FRAME_MS = 275;

const WORDS: Record<RunActivity, string> = {
  working: "Working…",
  learning: "Learning…",
  searching: "Searching…",
  compacting: "Compacting…",
  retrying: "Retrying…",
};

/** The wings, the activity's word with a light sweeping across it, the elapsed time, and how to stop. */
export function Spinner({ activity, stopping, startedAt }: { activity: RunActivity; stopping: boolean; startedAt: number }) {
  const [tick, setTick] = useState(0);

  useEffect(() => {
    const timer = setInterval(() => setTick((count) => count + 1), FRAME_MS);
    return () => clearInterval(timer);
  }, []);

  const word = stopping ? "Stopping…" : WORDS[activity];
  const letters = Array.from(word);
  // The light moves one letter per frame, then pauses off the end before sweeping again.
  const light = tick % (letters.length + 4);
  const seconds = Math.floor((Date.now() - startedAt) / 1000);

  return (
    <Text>
      <Text color="cyan">{WINGS[tick % WINGS.length]} </Text>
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
