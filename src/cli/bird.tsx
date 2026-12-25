import { Box, Text } from "ink";
import { useEffect, useState } from "react";

/** Protege's bird, drawn in pixels: b body, w wing, y beak and feet, a dot for nothing, so the eyes are holes.
 *  Two rows of pixels make one row of text. */
const RAISED = [
  "w....bbbbb....w",
  "ww..b.bbb.b..ww",
  "www.bbbybbb.www",
  ".wwwbbbbbbbwww.",
  "...wwbbbbbww...",
  ".....y.b.y.....",
];

const BLINK = RAISED.with(1, "ww..bwbbbwb..ww");

const LEVEL = [
  ".....bbbbb.....",
  "....b.bbb.b....",
  ".wwwbbbybbbwww.",
  "wwwwbbbbbbbwwww",
  "...wwbbbbbww...",
  ".....y.b.y.....",
];

const DOWN = [
  ".....bbbbb.....",
  "....b.bbb.b....",
  "....bbbybbb....",
  ".wwwbbbbbbbwww.",
  "wwww.bbbbb.wwww",
  "w....y.b.y....w",
];

const FOLDED = [
  ".....bbbbb.....",
  "....b.bbb.b....",
  "....bbbybbb....",
  "...wbbbbbbbw...",
  "...wwbbbbbww...",
  ".....y.b.y.....",
];

export const POSES = { RAISED, BLINK, LEVEL, DOWN, FOLDED };

/** lifted: off the ground, one row of text higher. */
type Frame = { pose: string[]; ms: number; lifted?: boolean };

/** On launch: it opens its wings, lifts off for two beats, lands and blinks. Then it rests with its wings raised. */
const LAUNCH: Frame[] = [
  { pose: FOLDED, ms: 350 },
  { pose: LEVEL, ms: 90 },
  { pose: RAISED, ms: 120 },
  { pose: DOWN, ms: 120, lifted: true },
  { pose: RAISED, ms: 110, lifted: true },
  { pose: DOWN, ms: 120, lifted: true },
  { pose: LEVEL, ms: 90 },
  { pose: RAISED, ms: 400 },
  { pose: BLINK, ms: 130 },
];

// Two real colors rather than one and its dim shade, since a background can't be dimmed.
const COLORS: Record<string, string> = { b: "cyanBright", w: "cyan", y: "yellow" };

export const BIRD_COLUMNS = 15;

/** The bird, with a blank row above it that it lifts into. Beside the header's four lines, lifting moves nothing else.
 *  animate: it plays its launch once, rather than being at rest already */
export function Bird({ animate }: { animate: boolean }) {
  // Past the last frame, it rests.
  const [index, setIndex] = useState(animate ? 0 : LAUNCH.length);
  const frame = LAUNCH[index];

  useEffect(() => {
    if (frame === undefined) return;
    const timer = setTimeout(() => setIndex(index + 1), frame.ms);
    return () => clearTimeout(timer);
  }, [index]);

  const pose = frame?.pose ?? RAISED;
  const lifted = frame?.lifted ?? false;

  return (
    <Box flexDirection="column" flexShrink={0} marginTop={lifted ? 0 : 1} aria-hidden>
      {[0, 2, 4].map((row) => (
        <Text key={row}>
          {[...(pose[row] ?? "")].map((top, column) => (
            <Pixels key={column} top={COLORS[top]} bottom={COLORS[pose[row + 1]?.[column] ?? "."]} />
          ))}
        </Text>
      ))}
    </Box>
  );
}

/** One character: two pixels, one above the other. A solid one has its color behind it too, which fills the gap some
 *  terminals, such as Apple's, leave between rows. */
function Pixels({ top, bottom }: { top?: string; bottom?: string }) {
  if (top === undefined && bottom === undefined) return " ";
  if (top === undefined) return <Text color={bottom}>▄</Text>;

  return (
    <Text color={top} backgroundColor={bottom}>
      {top === bottom ? "█" : "▀"}
    </Text>
  );
}
