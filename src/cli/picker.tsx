import { Box, Text, useInput } from "ink";
import { useState } from "react";
import { scrollTo } from "./format.ts";

export type PickerRow = { key: string; label: string; detail?: string };

type PickerProps = {
  rows: PickerRow[];
  /** The row highlighted first. */
  initial?: number;
  /** How many rows show at once; the rest scroll. */
  size?: number;
  onSelect: (key: string) => void;
  onBack?: () => void;
  onLeft?: () => void;
  onRight?: () => void;
  /** Off while something else on screen takes the keys. */
  isActive?: boolean;
};

/** A list to choose from with ↑↓ and Enter. Long lists scroll, with a bare "↑ more" / "↓ more". */
export function Picker({ rows, initial = 0, size = 8, onSelect, onBack, onLeft, onRight, isActive = true }: PickerProps) {
  const [selected, setSelected] = useState(initial);
  const [start, setStart] = useState(() => scrollTo(0, initial, size));

  // A list that shrank (reloaded) keeps the highlight on a row that exists.
  const current = Math.min(selected, rows.length - 1);

  function move(to: number) {
    setSelected(to);
    setStart((previous) => scrollTo(previous, to, size));
  }

  useInput(
    (_input, key) => {
      if (key.upArrow && current > 0) move(current - 1);
      else if (key.downArrow && current < rows.length - 1) move(current + 1);
      else if (key.return && rows[current]) onSelect(rows[current].key);
      else if (key.escape) onBack?.();
      else if (key.leftArrow) onLeft?.();
      else if (key.rightArrow) onRight?.();
    },
    { isActive },
  );

  const shown = rows.slice(start, start + size);

  return (
    <Box flexDirection="column">
      {start > 0 && <Text dimColor>  ↑ more</Text>}
      {shown.map((row, index) => {
        const highlighted = start + index === current;
        return (
          <Text key={row.key} wrap="truncate">
            <Text color="cyan">{highlighted ? "› " : "  "}</Text>
            <Text bold={highlighted}>{row.label}</Text>
            {row.detail !== undefined && <Text dimColor>{row.detail}</Text>}
          </Text>
        );
      })}
      {start + size < rows.length && <Text dimColor>  ↓ more</Text>}
    </Box>
  );
}
