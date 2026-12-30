import { Box, Text } from "ink";
import type { Entry } from "./chat-state.ts";
import { nameLines, OUTPUT_LINES, preview, took } from "./format.ts";
import { Header, HEADER_GAP } from "./header.tsx";
import { toTerminal } from "./markdown.ts";
import { MARK } from "./spinner.tsx";

/** One finished entry. `spaced` puts a blank line before it; consecutive tool calls stay together. */
export function EntryView(props: { entry: Entry; spaced: boolean; folder: string; columns: number }) {
  const { entry, spaced, folder, columns } = props;
  return <Box marginTop={spaced ? 1 : 0}>{content(entry, folder, columns)}</Box>;
}

/** A dark gray behind your messages, from the 256-color palette, which no theme changes. Most terminals are dark;
 *  on a light one it shows as a darker bar. */
const BAND = "ansi256(236)";
/** Near white, from the same palette, so your words stay readable on the band whatever the theme's own text color. */
const BAND_TEXT = "ansi256(255)";

function content(entry: Entry, folder: string, columns: number) {
  switch (entry.kind) {
    case "header":
      // The welcome screen's, in the same place, so opening a session moves nothing.
      return (
        // Whatever comes next, an entry or the input, adds the gap's last line.
        <Box marginBottom={HEADER_GAP - 1}>
          <Header folder={folder} columns={columns} animate={false} />
        </Box>
      );
    case "earlier":
      return <Text dimColor>({entry.count} earlier {entry.count === 1 ? "message" : "messages"})</Text>;
    case "you":
      // The band runs the full width; lines that wrap start under the first word, not under the ›.
      return (
        <Box width={columns} paddingX={1} backgroundColor={BAND}>
          <Box flexShrink={0} marginRight={1}>
            <Text color="gray">›</Text>
          </Box>
          <Text color={BAND_TEXT}>{entry.text}</Text>
        </Box>
      );
    case "reply":
      return <Text>{toTerminal(entry.text, columns)}</Text>;
    case "call":
      return <CallView title={entry.title} output={entry.output} failed={entry.failed} />;
    case "summarized":
      return <Text dimColor>(earlier conversation summarized)</Text>;
    case "knowledge":
      // The pages it came from, by name, as added tools are.
      return <GainedView title="Learned from past work" text={nameLines(entry.pages, namesWidth(columns))} />;
    case "added_tools":
      return (
        <GainedView
          title={`Added ${entry.tools.length === 1 ? "1 tool" : `${entry.tools.length} tools`}`}
          // With MCP servers it can be dozens.
          text={nameLines(entry.tools, namesWidth(columns))}
        />
      );
    case "notice":
      return <Text color="yellow">{entry.text}</Text>;
    case "worked":
      // The spinner's wings, come to rest.
      return (
        <Text dimColor>
          {MARK} Worked for {took(entry.ms)}
        </Text>
      );
  }
}

/** How far what Protege does on the way to a reply sits in from the left edge, so replies stand out: its tool
 *  calls, running or finished, and what it gains for the task. */
export const CALL_INDENT = 2;
const DETAIL_INDENT = "    ";
const MORE = " … more";

/** Names fill the lines shown, leaving room for the indent and "… more". */
function namesWidth(columns: number): number {
  return columns - CALL_INDENT - DETAIL_INDENT.length - MORE.length;
}

/** A finished tool call: ✓ or ✗ and its title, then the first lines of its output. */
function CallView({ title, output, failed }: { title: string; output: string; failed: boolean }) {
  return (
    <Box flexDirection="column" paddingLeft={CALL_INDENT}>
      {/* One line, as it was while running. */}
      <Text wrap="truncate-end">
        <Text color={failed ? "red" : "green"}>{failed ? "✗ " : "✓ "}</Text>
        {title}
      </Text>
      <FirstLines text={output} failed={failed} />
    </Box>
  );
}

/** What Protege gained for the task, knowledge from past sessions or more tools: a title, then the first lines of
 *  their names. */
function GainedView({ title, text }: { title: string; text: string }) {
  return (
    <Box flexDirection="column" paddingLeft={CALL_INDENT}>
      <Text>
        <Text color="magenta">◆ </Text>
        {title}
      </Text>
      <FirstLines text={text} />
    </Box>
  );
}

function FirstLines({ text, failed = false }: { text: string; failed?: boolean }) {
  const { lines, more } = preview(text, OUTPUT_LINES);

  return lines.map((line, index) => (
    <Text key={index} color={failed ? "red" : undefined} dimColor={!failed} wrap="truncate">
      {DETAIL_INDENT}
      {line}
      {more && index === lines.length - 1 ? MORE : ""}
    </Text>
  ));
}

/** Whether an entry gets a blank line before it: all but the first, except a call that follows a call. */
export function isSpaced(entries: Entry[], index: number): boolean {
  const entry = entries[index];
  const previous = entries[index - 1];
  return index > 0 && !(entry?.kind === "call" && previous?.kind === "call");
}
