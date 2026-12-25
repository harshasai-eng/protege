import { Box, Text } from "ink";
import { Bird, BIRD_COLUMNS } from "./bird.tsx";

export const TAGLINE = "Learns how you work, then does it with you";

const GAP = 3;

/** Below this many columns the bird doesn't fit beside the tagline, and only the text shows. */
export const BIRD_MIN_COLUMNS = BIRD_COLUMNS + GAP + TAGLINE.length;

/** Blank lines under the header, on the welcome screen and in the chat, so opening a session moves nothing. */
export const HEADER_GAP = 2;

type HeaderProps = {
  /** Where Protege is working. */
  folder: string;
  columns: number;
  /** Whether the bird plays its launch, rather than being at rest already. */
  animate: boolean;
};

/** Protege's header, the same on the welcome screen and at the top of a chat: the bird, then the name, the tagline
 *  and the folder. It starts with a blank line, which the bird lifts into. */
export function Header({ folder, columns, animate }: HeaderProps) {
  return (
    <Box columnGap={GAP}>
      {columns >= BIRD_MIN_COLUMNS && <Bird animate={animate} />}
      <Box flexDirection="column" marginTop={1}>
        <Text bold>Protege</Text>
        <Text>{TAGLINE}</Text>
        {/* Cut at the start, since a path's end says more. */}
        <Text dimColor wrap="truncate-start">
          {folder}
        </Text>
      </Box>
    </Box>
  );
}
