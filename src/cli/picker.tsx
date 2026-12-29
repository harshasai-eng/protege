import { Box, Text, useInput } from "ink";
import { useState } from "react";

export type PickerRow = { key: string; label: string; detail?: string };

type PickerProps = {
  rows: PickerRow[];
  /** The row highlighted first. */
  initial?: number;
  onSelect: (key: string) => void;
  onBack?: () => void;
  onLeft?: () => void;
  onRight?: () => void;
};

/** One row of a list: a cyan › when highlighted, the label, then its detail dimmed. */
export function Row({ row, highlighted }: { row: PickerRow; highlighted: boolean }) {
  return (
    <Text wrap="truncate">
      <Text color="cyan">{highlighted ? "› " : "  "}</Text>
      <Text bold={highlighted}>{row.label}</Text>
      {row.detail !== undefined && <Text dimColor>{row.detail}</Text>}
    </Text>
  );
}

/** A short list to choose from with ↑↓ and Enter, such as a prompt's options: every row shows. */
export function Picker({ rows, initial = 0, onSelect, onBack, onLeft, onRight }: PickerProps) {
  const [current, setCurrent] = useState(initial);

  useInput((_input, key) => {
    if (key.upArrow && current > 0) setCurrent(current - 1);
    else if (key.downArrow && current < rows.length - 1) setCurrent(current + 1);
    else if (key.return && rows[current]) onSelect(rows[current].key);
    else if (key.escape) onBack?.();
    else if (key.leftArrow) onLeft?.();
    else if (key.rightArrow) onRight?.();
  });

  return (
    <Box flexDirection="column">
      {rows.map((row, index) => (
        <Row key={row.key} row={row} highlighted={index === current} />
      ))}
    </Box>
  );
}
