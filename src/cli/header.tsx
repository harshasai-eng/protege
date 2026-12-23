import { Box, Text } from "ink";
import { useEffect, useState } from "react";

/** The wings opening, a feather at a time: drawn once and saved as braille, whose dots are finer than letters. */
export const WINGS = [
  [
    "                     ",
    "                     ",
    "   ⠐⢤⡀         ⢀⡤⠂   ",
    "     ⠙⠛⠷⠗   ⠺⠾⠛⠋     ",
  ],
  [
    "                     ",
    " ⠘⠦⣄             ⣠⠴⠃ ",
    "   ⠘⢿⡷⣶⣤⣤   ⣤⣤⣶⢾⡿⠃   ",
    "     ⠙⠛⠷⠗   ⠺⠾⠛⠋     ",
  ],
  [
    "⠙⠦⣄⡀             ⢀⣠⠴⠋",
    " ⠘⠮⣝⠷⣶⣤⣄⣀   ⣀⣠⣤⣶⠾⣫⠵⠃ ",
    "   ⠘⢿⡷⣿⣽⣿⠃ ⠘⣿⣯⣿⢾⡿⠃   ",
    "     ⠙⠛⠷⠗   ⠺⠾⠛⠋     ",
  ],
];

/** "PROTEGE" in braille, drawn to be exactly as wide as the tagline under it. */
export const NAME = [
  "⣿⠛⠛⢷⡄ ⣿⠛⠛⢷⡄ ⢠⡶⠛⠛⠳⣦ ⠘⠛⢻⡟⠛⠃⢸⡟⠛⠛⠃ ⣴⠞⠛⠛⠶⠄ ⣿⠛⠛⠛",
  "⣿⣤⣤⡾⠃ ⣿⣤⣤⡾⠃ ⣿    ⢸⡇  ⢸⡇  ⢸⡷⠶⠶ ⢸⡇  ⣤⣤⣤ ⣿⠶⠶⠆",
  "⣿     ⣿ ⠙⢷⣄ ⠘⠷⣤⣤⡴⠟   ⢸⡇  ⢸⣧⣤⣤⡄ ⠻⢦⣤⣤⠾⠃ ⣿⣤⣤⣤",
];

export const TAGLINE = "Learns how you work, then does it with you";

const FEATHER_MS = 200;
const GAP = 3;
const OPEN = WINGS.length - 1;

/** Below these many columns the wings don't fit, and then the drawn name doesn't. */
export const WINGS_MIN_COLUMNS = widest(WINGS[OPEN]) + GAP + TAGLINE.length;
export const NAME_MIN_COLUMNS = TAGLINE.length;

/** Protege's header, the same on the welcome screen and at the top of a chat: the wings, the name, the tagline.
 *  animate: the wings open once, rather than being open already */
export function Header({ columns, animate }: { columns: number; animate: boolean }) {
  const [stage, setStage] = useState(animate ? 0 : OPEN);

  useEffect(() => {
    if (stage >= OPEN) return;
    const timer = setTimeout(() => setStage(stage + 1), FEATHER_MS);
    return () => clearTimeout(timer);
  }, [stage]);

  return (
    <Box columnGap={GAP}>
      {columns >= WINGS_MIN_COLUMNS && <Drawing rows={WINGS[stage] ?? []} />}
      <Box flexDirection="column">
        {columns >= NAME_MIN_COLUMNS ? (
          <Drawing rows={NAME} label="PROTEGE" />
        ) : (
          <Text bold color="cyan">
            P R O T E G E
          </Text>
        )}
        <Text>{TAGLINE}</Text>
      </Box>
    </Box>
  );
}

function Drawing({ rows, label }: { rows: string[]; label?: string }) {
  return (
    <Box flexDirection="column" flexShrink={0} aria-label={label} aria-hidden={label === undefined}>
      {rows.map((row, index) => (
        <Text key={index} color="cyan">
          {row}
        </Text>
      ))}
    </Box>
  );
}

function widest(rows: string[] = []): number {
  return Math.max(...rows.map((row) => row.length));
}
