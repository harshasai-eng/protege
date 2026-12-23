import { Box, Text } from "ink";
import { useEffect, useState } from "react";

/** "PROTEGE" in Outfit SemiBold (SIL Open Font License), rendered once at 24 px into braille. */
export const WORDMARK = [
  "⢰⣶⣶⣶⣶⣤  ⣶⣶⣶⣶⣦⡄  ⢀⣠⣴⣶⣶⣦⣄ ⢰⣶⣶⣶⣶⣶⣶⣶ ⣶⣶⣶⣶⣶⣶ ⢀⣠⣴⣶⣶⣦⣄  ⢰⣶⣶⣶⣶⣶⡆",
  "⢸⣿  ⠈⣿⡇ ⣿⡇  ⣹⣿ ⢠⣾⡟⠁  ⠙⢿⣧   ⢸⣿    ⣿⡇    ⢀⣾⡟⠉  ⠉⠋  ⢸⣿     ",
  "⢸⣿⣶⣶⣾⠿⠁ ⣿⡿⣿⣿⠟⠃ ⢸⣿⡀    ⢸⣿   ⢸⣿    ⣿⡿⠿⠿⠿⠇⢸⣿⡀ ⠸⠿⠿⣿⣿ ⢸⣿⠿⠿⠿⠿ ",
  "⢸⣿      ⣿⡇⠈⢿⣷⡀ ⠈⢻⣷⣄⣀⣀⣴⣿⠏   ⢸⣿    ⣿⣇⣀⣀⣀⣀⠈⢻⣷⣄⣀⣀⣴⣿⠇ ⢸⣿⣀⣀⣀⣀⡀",
  "⠘⠛      ⠛⠃  ⠙⠛⠂  ⠈⠙⠛⠛⠋⠁    ⠘⠛    ⠛⠛⠛⠛⠛⠛  ⠈⠙⠛⠛⠋⠁  ⠘⠛⠛⠛⠛⠛⠃",
];

/** Below this many columns the braille doesn't fit, so the name is plain letters instead. */
export const WORDMARK_MIN_COLUMNS = 60;

const WIDTH = Math.max(...WORDMARK.map((row) => Array.from(row).length));

// The fill sweeps across in about a second: a couple of columns per frame.
const FILL_STEP = 2;
const FILL_INTERVAL_MS = 40;

/** The wordmark appears gray, then cyan fills it in from left to right, once.
 *  plain: spaced letters on one line, for a window too small for it. */
export function Wordmark({ plain, animate }: { plain: boolean; animate: boolean }) {
  const [filled, setFilled] = useState(animate ? 0 : WIDTH);

  useEffect(() => {
    if (filled >= WIDTH) return;
    const timer = setTimeout(() => setFilled((count) => count + FILL_STEP), FILL_INTERVAL_MS);
    return () => clearTimeout(timer);
  }, [filled]);

  if (plain) {
    return (
      <Text bold color="cyan">
        P R O T E G E
      </Text>
    );
  }

  return (
    <Box flexDirection="column" aria-label="PROTEGE">
      {WORDMARK.map((row, index) => {
        const cells = Array.from(row);
        return (
          <Text key={index}>
            <Text color="cyan">{cells.slice(0, filled).join("")}</Text>
            <Text color="gray">{cells.slice(filled).join("")}</Text>
          </Text>
        );
      })}
    </Box>
  );
}
