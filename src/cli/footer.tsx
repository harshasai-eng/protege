import { Box, Text } from "ink";
import type { Mode } from "../api/index.ts";
import { fitFolder, modeColor, modeName } from "./format.ts";

const MODE_HINT = " · shift+tab to change";
const COMMANDS = " · /finish · /exit";
const FOOTER_GAP = 2;
/** A domain cut shorter than this says too little to be worth the commands beside it. */
const DOMAIN_MIN_COLUMNS = 12;

/** The mode, or the Ctrl-C warning, on the left; the domain, the folder and the commands on the right. This is the
 *  only place the chat says where it's working. Short of room, the folder is cut and then goes, then the domain is cut, then the
 *  commands go. */
export function Footer(props: { mode: Mode; domain: string; folder: string; warning: boolean; columns: number }) {
  const { mode, domain, warning, columns } = props;
  const color = modeColor(mode);
  // Measured with the longest mode, so changing modes doesn't change the folder.
  const room = columns - `Auto mode${MODE_HINT}`.length - FOOTER_GAP;
  const folder = fitFolder(props.folder, room - `${domain} · ${COMMANDS}`.length);
  const commands = room - COMMANDS.length >= Math.min(domain.length, DOMAIN_MIN_COLUMNS);

  return (
    <Box width={columns} justifyContent="space-between" columnGap={FOOTER_GAP}>
      <Box flexShrink={0}>
        {warning ? (
          <Text color="yellow">Press Ctrl-C again to exit</Text>
        ) : (
          <Text>
            <Text color={color} bold={color !== undefined} dimColor={color === undefined}>
              {modeName(mode)} mode
            </Text>
            <Text dimColor>{MODE_HINT}</Text>
          </Text>
        )}
      </Box>
      <Box>
        <Text wrap="truncate-end">{domain}</Text>
        <Box flexShrink={0}>
          <Text>
            {folder !== null && ` · ${folder}`}
            {commands && <Text dimColor>{COMMANDS}</Text>}
          </Text>
        </Box>
      </Box>
    </Box>
  );
}

