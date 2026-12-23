import { Marked, type Tokens } from "marked";
import { markedTerminal, type TerminalRendererOptions } from "marked-terminal";
import { styleText } from "node:util";

type Format = Parameters<typeof styleText>[0];

/** The deepest indent a list or quote adds. Text wraps this much early, so indented lines still fit. */
const INDENT_ROOM = 4;

/** A reply's Markdown as terminal text, wrapped to the width. Cyan throughout, with links in blue. Names in code
 *  marks are cyan too: models mark so many that a color of their own would take over the reply. Green, yellow and
 *  red stay out of it: elsewhere they mean success, attention and failure. */
export function toTerminal(markdown: string, width: number): string {
  // The library reads this again for each table, so the override below can set each one's alignment.
  const tableOptions: NonNullable<TerminalRendererOptions["tableOptions"]> = {
    chars: {
      top: "", "top-mid": "", "top-left": "", "top-right": "",
      bottom: "", "bottom-mid": "", "bottom-left": "", "bottom-right": "",
      left: "", "left-mid": "", right: "", "right-mid": "",
      mid: "─", "mid-mid": "─", middle: " ",
    },
    style: { head: ["bold"], border: ["gray"], "padding-left": 0, "padding-right": 2 },
  };

  const heading = paint(["cyan", "bold"]);
  const renderer = new Marked(
    markedTerminal(
      {
        width: Math.max(width - INDENT_ROOM, 20),
        reflowText: true,
        showSectionPrefix: false,
        tab: 2,
        firstHeading: heading,
        heading,
        codespan: paint("cyan"),
        code: (text) => text,
        // The library resets these, which would end the dim of a quote around them.
        paragraph: (text) => text,
        listitem: (text) => text,
        href: paint(["blue", "underline"]),
        link: (text) => text,
        hr: (line) => paint("gray")(line.replaceAll("-", "─")),
        blockquote: quote,
        list,
        table,
        tableOptions,
      },
      // Code blocks keep to the same colors.
      { sheet: { keyword: paint("bold"), string: paint("cyan"), comment: paint("gray") } },
    ),
  );

  renderer.use({
    renderer: {
      table(token) {
        tableOptions.colAligns = token.header.map((_, column) => alignment(token, column));
        // false: go on to the library's own table.
        return false;
      },
    },
  });

  return (renderer.parse(markdown, { async: false }) as string).trimEnd();
}

/** Styles each line on its own, so a color never runs into the indent of the next. */
function paint(format: Format): (text: string) => string {
  return (text) => text.split("\n").map((line) => (line === "" ? line : styleText(format, line))).join("\n");
}

/** Bullets and numbers in cyan. The library marks each of the list's own items with "* "; other lines continue an
 *  item, or are a nested list that has been through here already. */
function list(body: string, ordered: boolean, _indent: string, start = 1): string {
  const lines = body.trim().split("\n").filter((line) => line !== "");
  const last = `${start + lines.filter((line) => line.startsWith("* ")).length - 1}.`;
  let number = start;
  let nested = false;

  return lines
    .map((line) => {
      if (line.startsWith("* ")) {
        nested = false;
        const marker = ordered ? `${number++}.`.padStart(last.length) : "•";
        return `  ${styleText("cyan", marker)} ${line.slice(2)}`;
      }

      nested ||= /^\s+(•|\d+\.) /.test(stripStyle(line));
      return nested ? line : " ".repeat(ordered ? last.length + 3 : 4) + line;
    })
    .join("\n");
}

/** A quote, which arrives indented by two, behind a gray bar. */
function quote(text: string): string {
  return text
    .split("\n")
    .map((line) => `  ${styleText("gray", "│")} ${styleText("dim", line.slice(2))}`)
    .join("\n");
}

/** A finished table, indented. It arrives with a line above every row but the header. Only the header's stays,
 *  unless some row wrapped: then the lines are what tell the rows apart. */
function table(text: string): string {
  const lines = text.split("\n");
  const isRule = (line: string) => /^─+$/.test(stripStyle(line).trim());
  const rules = lines.filter(isRule).length;
  const wrapped = lines.length - rules > rules + 1;
  const firstRule = lines.findIndex(isRule);

  return lines
    .filter((line, index) => wrapped || index === firstRule || !isRule(line))
    .map((line) => `  ${line}`)
    .join("\n");
}

const NUMBER = /^[-+(]*[$€£¥]?[-+]?\d[\d,.]*\s?%?\)?$/;

/** The alignment the Markdown asks for, or else right for a column with a number in most rows. */
function alignment(token: Tokens.Table, column: number): "left" | "center" | "right" {
  const asked = token.align[column];
  if (asked) return asked;

  const cells = token.rows.map((row) => (row[column]?.text ?? "").replace(/[*_`]/g, "").trim());
  return cells.filter((cell) => NUMBER.test(cell)).length > cells.length / 2 ? "right" : "left";
}

function stripStyle(text: string): string {
  return text.replace(/\u001B\[[\d;]*m/g, "");
}
