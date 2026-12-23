import { Box, Text, useInput } from "ink";
import { useState, type ReactNode } from "react";
import { scrollTo } from "./format.ts";
import { Row, type PickerRow } from "./picker.tsx";

/** search: what typing matches against, such as a session's whole title and its domain. */
export type ListRow = PickerRow & { search: string };

/** Longer text than this isn't a useful filter, and would push the heading off its line. */
const MAX_FILTER_CHARS = 30;

type ListPickerProps = {
  heading: ReactNode;
  /** Always shown above the list, whatever is scrolled or typed: "New session". */
  pinned: PickerRow;
  rows: ListRow[];
  /** What the rows are, for "No sessions match". */
  noun: string;
  /** Start on the first row rather than the pinned one. */
  startOnList?: boolean;
  /** How many rows show at once. A longer list scrolls, and typing filters it. */
  size: number;
  /** What Enter does, for the hint. */
  action: string;
  onSelect: (key: string) => void;
  onBack?: () => void;
};

/** The welcome screen's list, however long: a pinned row, then a window onto the rest. A long list's height
 *  never changes as it scrolls or filters, so nothing below it moves. */
export function ListPicker({ heading, pinned, rows, noun, startOnList = false, size, action, onSelect, onBack }: ListPickerProps) {
  const [filter, setFilter] = useState("");
  // Where you moved the highlight: 0 is the pinned row, 1 the first match. null until you move it.
  const [moved, setMoved] = useState<number | null>(null);
  const [start, setStart] = useState(0);

  const long = rows.length > size;
  const query = filter.trim().toLowerCase();
  const matches = query === "" ? rows : rows.filter(({ search }) => search.toLowerCase().includes(query));

  // Untouched, the highlight follows the filter: on the first match, or the pinned row when there is none.
  const untouched = (query !== "" || startOnList) && matches.length > 0 ? 1 : 0;
  const current = Math.min(moved ?? untouched, matches.length);
  // Worked out again on every render, so the highlight stays in view when the window's size changes.
  const first = current === 0 ? 0 : scrollTo(start, current - 1, size);
  const shown = matches.slice(first, first + size);

  function move(to: number) {
    setMoved(to);
    setStart(to === 0 ? 0 : scrollTo(first, to - 1, size));
  }

  // Takes an update, not a value, so keys typed faster than React renders all count.
  function changeFilter(update: (filter: string) => string) {
    setFilter(update);
    setMoved(null);
    setStart(0);
  }

  useInput((input, key) => {
    if (key.upArrow) {
      if (current > 0) move(current - 1);
    } else if (key.downArrow) {
      if (current < matches.length) move(current + 1);
    } else if (key.return) {
      const row = current === 0 ? pinned : matches[current - 1];
      if (row) onSelect(row.key);
    } else if (key.escape) {
      if (filter !== "") changeFilter(() => "");
      else onBack?.();
    } else if (key.backspace || key.delete) {
      changeFilter((text) => text.slice(0, -1));
    } else if (long && !key.ctrl && !key.meta && !key.tab) {
      // Pasted text can hold line breaks and other control characters.
      const typed = input.replace(/\p{Cc}/gu, "");
      if (typed !== "") changeFilter((text) => (text + typed).slice(0, MAX_FILTER_CHARS));
    }
  });

  const above = query !== "" && matches.length === 0 ? `No ${noun} match` : first > 0 ? "↑ more" : "";
  const below = first + size < matches.length ? "↓ more" : "";

  return (
    <Box flexDirection="column">
      <Box>
        <Text wrap="truncate-middle">{heading}</Text>
        {long && (
          <Box flexShrink={0}>
            <Text dimColor> · </Text>
            {filter === "" ? <Text dimColor>type to filter</Text> : <Text>{filter}</Text>}
            {filter !== "" && <Text inverse> </Text>}
          </Box>
        )}
      </Box>
      <Row row={pinned} highlighted={current === 0} />
      {long && <Text dimColor>  {above}</Text>}
      <Box flexDirection="column" height={long ? size : undefined}>
        {shown.map((row, index) => (
          <Row key={row.key} row={row} highlighted={first + index + 1 === current} />
        ))}
      </Box>
      {long && <Text dimColor>  {below}</Text>}
      <Box marginTop={1}>
        <Text dimColor wrap="truncate">
          ↑↓ choose · enter {action} · {filter !== "" ? "esc clear" : onBack ? "esc back" : "ctrl-c quit"}
        </Text>
      </Box>
    </Box>
  );
}
