import { expect, test } from "vitest";
import { OutputBuffer } from "./output-buffer.ts";

test("retains output within the limit", () => {
  const buffer = new OutputBuffer(10);

  buffer.append("stdout", Buffer.from("hello"));
  buffer.append("stderr", Buffer.from("error"));

  expect(buffer.stdout().toString()).toBe("hello");
  expect(buffer.stderr().toString()).toBe("error");
  expect(buffer.truncated).toBe(false);
});

test("retains the beginning and end of oversized output", () => {
  const buffer = new OutputBuffer(10);

  buffer.append("stdout", Buffer.from("abcdefghijklmno"));

  expect(buffer.stdout().toString()).toBe("abcdeklmno");
  expect(buffer.truncated).toBe(true);
});

test("updates the tail as more output arrives", () => {
  const buffer = new OutputBuffer(10);

  buffer.append("stdout", Buffer.from("abcdefghij"));
  buffer.append("stdout", Buffer.from("klm"));
  buffer.append("stdout", Buffer.from("nop"));

  expect(buffer.stdout().toString()).toBe("abcdelmnop");
  expect(buffer.truncated).toBe(true);
});

test("shares the limit between stdout and stderr", () => {
  const buffer = new OutputBuffer(10);

  buffer.append("stdout", Buffer.from("abcdefgh"));
  buffer.append("stderr", Buffer.from("12345678"));

  expect(buffer.stdout().toString()).toBe("abcde");
  expect(buffer.stderr().toString()).toBe("45678");
  expect(buffer.truncated).toBe(true);
});

test("retains nothing for an empty stream", () => {
  const buffer = new OutputBuffer(10);

  expect(buffer.stdout().length).toBe(0);
  expect(buffer.stderr().length).toBe(0);
  expect(buffer.truncated).toBe(false);
});

test("retains the head and tail of a large incoming chunk", () => {
  const buffer = new OutputBuffer(10);

  const data = Buffer.alloc(1000, "x");
  data.write("hello", 0);
  data.write("world", 995);

  buffer.append("stdout", data);

  expect(buffer.stdout().toString()).toBe("helloworld");
  expect(buffer.truncated).toBe(true);
});

test("combines stdout and stderr in arrival order", () => {
  const buffer = new OutputBuffer(100);

  buffer.append("stdout", Buffer.from("Starting\n"));
  buffer.append("stderr", Buffer.from("Warning\n"));
  buffer.append("stdout", Buffer.from("Finished\n"));

  expect(buffer.combined().toString()).toBe(
    "Starting\nWarning\nFinished\n",
  );
});
