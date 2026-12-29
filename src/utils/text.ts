/** The text's first line, cut to at most `max` characters, with "…" when it was cut. */
export function firstLine(text: string, max: number): string {
  const line = text.trim().split("\n")[0] ?? "";
  return line.length > max ? `${line.slice(0, max)}…` : line;
}
