import type { ReadStream, WriteStream } from "node:tty";

type Rgb = [red: number, green: number, blue: number];

// OSC 11 asks for the background color, and DA1 what the terminal is. Every terminal answers DA1, and answers
// in order, so its answer arriving alone means the color isn't coming: no need to wait out the timeout.
const QUESTION = "\u001B]11;?\u0007\u001B[c";
const COLOR = /\u001B\]11;rgba?:([0-9a-f]{1,4})\/([0-9a-f]{1,4})\/([0-9a-f]{1,4})[^\u0007\u001B]*(?:\u0007|\u001B\\)/i;
const DEVICE = /\u001B\[\?[\d;]*c/;

const TIMEOUT_MS = 500;

/** How much lighter (on dark) or darker (on light) than the background the band is, from 0 to 255. */
const LIGHTER = 28;
const DARKER = 24;

/** The color of the band behind your messages, for this terminal's background. undefined when we can't tell or
 *  it can't show grays: then there's no band. Call before Ink starts, since both read stdin. */
export async function messageBand(stdin: ReadStream, stdout: WriteStream): Promise<string | undefined> {
  // The grays are in the 256-color palette, which 8-bit color and up can show.
  if (!stdout.isTTY || stdout.getColorDepth() < 8) return undefined;

  const background = await askBackground(stdin, stdout);
  return background ? bandFor(background) : undefined;
}

/** A gray slightly lighter than a dark background, or slightly darker than a light one. */
export function bandFor([red, green, blue]: Rgb): string {
  // How bright the color looks: the eye sees green most and blue least.
  const brightness = 0.299 * red + 0.587 * green + 0.114 * blue;
  const target = brightness < 128 ? brightness + LIGHTER : brightness - DARKER;
  // The palette's 24 grays: 232 is brightness 8, and each step adds 10. Unlike a named color, no theme changes them.
  const step = Math.max(0, Math.min(23, Math.round((target - 8) / 10)));
  return `ansi256(${232 + step})`;
}

function askBackground(stdin: ReadStream, stdout: WriteStream): Promise<Rgb | null> {
  return new Promise((resolve) => {
    // latin1 keeps every byte as it is, so what isn't an answer can be handed on unchanged.
    let received = "";

    function finish() {
      clearTimeout(timer);
      stdin.removeListener("readable", read);
      stdin.setRawMode(false);

      // Anything else is what you typed meanwhile: give it back, for Ink to read.
      const typed = received.replace(COLOR, "").replace(DEVICE, "");
      if (typed !== "") stdin.unshift(Buffer.from(typed, "latin1"));

      const color = COLOR.exec(received);
      resolve(color ? [channel(color[1]), channel(color[2]), channel(color[3])] : null);
    }

    function read() {
      let chunk: Buffer | null;
      while ((chunk = stdin.read() as Buffer | null) !== null) received += chunk.toString("latin1");
      if (DEVICE.test(received)) finish();
    }

    const timer = setTimeout(finish, TIMEOUT_MS);
    // Raw, so the answer arrives without Enter and isn't printed.
    stdin.setRawMode(true);
    stdin.on("readable", read);
    stdout.write(QUESTION);
  });
}

/** One to four hex digits, as 0 to 255: terminals differ in how many they send. */
function channel(hex = "0"): number {
  return (parseInt(hex, 16) / (16 ** hex.length - 1)) * 255;
}
