import { PassThrough } from "node:stream";
import type { ReadStream, WriteStream } from "node:tty";
import { expect, test, vi } from "vitest";
import { bandFor, messageBand } from "./background.ts";

const DEVICE = "\u001B[?62;22c";

/** A terminal that sends `answer` when asked. */
function terminal(answer: string, { depth = 24 } = {}) {
  const stdin = Object.assign(new PassThrough(), { setRawMode: vi.fn() });
  const write = vi.fn(() => stdin.write(answer));
  return {
    stdin: stdin as unknown as ReadStream & { setRawMode: typeof stdin.setRawMode },
    stdout: { isTTY: true, getColorDepth: () => depth, write } as unknown as WriteStream,
    write,
  };
}

test("the band is a little lighter than a dark background, and a little darker than a light one", () => {
  expect(bandFor([0, 0, 0])).toBe("ansi256(234)");
  expect(bandFor([20, 23, 27])).toBe("ansi256(236)");
  expect(bandFor([255, 255, 255])).toBe("ansi256(254)");
});

test("reads the color however many digits and whichever ending the terminal uses", async () => {
  const long = terminal(`\u001B]11;rgb:ffff/ffff/ffff\u001B\\${DEVICE}`);
  const short = terminal(`\u001B]11;rgb:ff/ff/ff\u0007${DEVICE}`);

  expect(await messageBand(long.stdin, long.stdout)).toBe("ansi256(254)");
  expect(await messageBand(short.stdin, short.stdout)).toBe("ansi256(254)");
  expect(long.stdin.setRawMode.mock.calls).toEqual([[true], [false]]);
});

test("a terminal that answers everything but the color gets no band, without waiting", async () => {
  const { stdin, stdout } = terminal(DEVICE);
  const started = Date.now();

  expect(await messageBand(stdin, stdout)).toBeUndefined();
  expect(Date.now() - started).toBeLessThan(250);
});

test("a terminal that never answers gets no band", async () => {
  const { stdin, stdout } = terminal("");

  expect(await messageBand(stdin, stdout)).toBeUndefined();
});

test("a terminal without enough colors isn't asked", async () => {
  const { stdin, stdout, write } = terminal(DEVICE, { depth: 4 });

  expect(await messageBand(stdin, stdout)).toBeUndefined();
  expect(write).not.toHaveBeenCalled();
});

test("keys typed while waiting are kept for Ink", async () => {
  const { stdin, stdout } = terminal(`v\u001B]11;rgb:00/00/00\u0007é${DEVICE}`);

  await messageBand(stdin, stdout);

  expect(String(stdin.read())).toBe("vé");
});
