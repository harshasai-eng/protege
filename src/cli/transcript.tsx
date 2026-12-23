import { Box, Text } from "ink";
import type { Entry } from "./chat-state.ts";
import { OUTPUT_LINES, preview, toTerminal } from "./format.ts";
import { Wordmark, WORDMARK_MIN_COLUMNS } from "./wordmark.tsx";

/** One finished entry. `spaced` puts a blank line before it; consecutive tool calls stay together. */
export function EntryView({ entry, spaced, columns, band }: { entry: Entry; spaced: boolean; columns: number; band?: string }) {
  return <Box marginTop={spaced ? 1 : 0}>{content(entry, columns, band)}</Box>;
}

function content(entry: Entry, columns: number, band?: string) {
  switch (entry.kind) {
    case "header":
      return (
        // Laid out like the top of the welcome screen it replaces, so the wordmark doesn't move.
        <Box flexDirection="column" marginTop={1} rowGap={1}>
          <Wordmark plain={columns < WORDMARK_MIN_COLUMNS} animate={false} />
          <Text>
            <Text bold color="cyan">
              {entry.domain}
            </Text>
            <Text dimColor> · {entry.folder}</Text>
          </Text>
        </Box>
      );
    case "earlier":
      return <Text dimColor>({entry.count} earlier {entry.count === 1 ? "message" : "messages"})</Text>;
    case "you":
      // The band runs the full width. Without one, the › marks where you spoke.
      return band !== undefined ? (
        <Box width={columns} paddingX={1} backgroundColor={band}>
          <Text>{entry.text}</Text>
        </Box>
      ) : (
        <Text>
          <Text color="cyan">› </Text>
          {entry.text}
        </Text>
      );
    case "reply":
      return <Text>{toTerminal(entry.text, columns)}</Text>;
    case "call":
      return <CallView title={entry.title} output={entry.output} failed={entry.failed} />;
    case "summarized":
      return <Text dimColor>(earlier conversation summarized)</Text>;
    case "knowledge":
      return <KnowledgeView text={entry.text} />;
    case "added_tools":
      // One line however many: with MCP servers it can be dozens.
      return (
        <Text dimColor wrap="truncate-end">
          Added {entry.tools.length === 1 ? "1 tool" : `${entry.tools.length} tools`}: {entry.tools.join(", ")}
        </Text>
      );
    case "notice":
      return <Text color="yellow">{entry.text}</Text>;
  }
}

/** How far tool calls, running or finished, sit in from the left edge, so replies stand out. */
export const CALL_INDENT = 2;

/** A finished tool call: ✓ or ✗ and its title, then the first lines of its output. */
function CallView({ title, output, failed }: { title: string; output: string; failed: boolean }) {
  const { lines, more } = preview(output, OUTPUT_LINES);

  return (
    <Box flexDirection="column" paddingLeft={CALL_INDENT}>
      <Text>
        <Text color={failed ? "red" : "green"}>{failed ? "✗ " : "✓ "}</Text>
        {title}
      </Text>
      {lines.map((line, index) => (
        <Text key={index} color={failed ? "red" : undefined} dimColor={!failed} wrap="truncate">
          {"    "}
          {line}
          {more && index === lines.length - 1 ? " … more" : ""}
        </Text>
      ))}
    </Box>
  );
}

/** What Protege recalled from past sessions, as the model reads it: the first lines, dimmed. */
function KnowledgeView({ text }: { text: string }) {
  const { lines, more } = preview(text, OUTPUT_LINES);

  return (
    <Box flexDirection="column">
      {lines.map((line, index) => (
        <Text key={index} dimColor wrap="truncate">
          {line}
          {more && index === lines.length - 1 ? " … more" : ""}
        </Text>
      ))}
    </Box>
  );
}

/** Whether an entry gets a blank line before it: all but the first, except a call that follows a call. */
export function isSpaced(entries: Entry[], index: number): boolean {
  const entry = entries[index];
  const previous = entries[index - 1];
  return index > 0 && !(entry?.kind === "call" && previous?.kind === "call");
}
