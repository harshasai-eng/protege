import { expect, test } from "vitest";
import type { CallToolResult } from "@modelcontextprotocol/client";
import { translateResult } from "./result.ts";

/** Each format's header with its size, padded: enough for the checks, which read only the header. */
function png(width: number, height: number): string {
  const size = Buffer.alloc(8);
  size.writeUInt32BE(width, 0);
  size.writeUInt32BE(height, 4);
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
  return Buffer.concat([signature, Buffer.from("IHDR"), size, Buffer.alloc(8)]).toString("base64");
}

/** metadata: how many bytes of it come before the frame header, as a camera's would. */
function jpeg(width: number, height: number, metadata = 0): string {
  const app = Buffer.alloc(4 + metadata);
  app.writeUInt16BE(0xffe1, 0);
  app.writeUInt16BE(2 + metadata, 2);
  const frame = Buffer.alloc(19);
  frame.writeUInt16BE(0xffc0, 0);
  frame.writeUInt16BE(17, 2);
  frame.writeUInt16BE(height, 5);
  frame.writeUInt16BE(width, 7);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app, frame]).toString("base64");
}

function webp(kind: "VP8 " | "VP8L" | "VP8X", width: number, height: number): string {
  const header = Buffer.alloc(30);
  header.write("RIFF", 0, "latin1");
  header.write("WEBP", 8, "latin1");
  header.write(kind, 12, "latin1");
  if (kind === "VP8 ") {
    header.writeUInt16LE(width, 26);
    header.writeUInt16LE(height, 28);
  } else if (kind === "VP8L") {
    header.writeUInt32LE((width - 1) | ((height - 1) << 14), 21);
  } else {
    header.writeUIntLE(width - 1, 24, 3);
    header.writeUIntLE(height - 1, 27, 3);
  }
  return header.toString("base64");
}

const PNG = png(1, 1);
const JPEG = jpeg(1, 1);
const WEBP = webp("VP8 ", 1, 1);
const GIF = Buffer.concat([Buffer.from("GIF89a"), Buffer.alloc(10)]).toString("base64");

function translate(content: CallToolResult["content"], extra: Partial<CallToolResult> = {}) {
  return translateResult({ content, ...extra });
}

test("text blocks are joined with blank lines", () => {
  expect(translate([{ type: "text", text: "First" }, { type: "text", text: "Second" }])).toEqual({
    output: "First\n\nSecond",
    image: null,
    error: null,
  });
});

test("the first image is kept as what its bytes say it is, not what the server claims, and mentioned", () => {
  expect(translate([{ type: "image", data: JPEG, mimeType: "image/png" }])).toEqual({
    output: "[image: image/jpeg]",
    image: { mediaType: "image/jpeg", data: JPEG },
    error: null,
  });
  expect(translate([{ type: "image", data: PNG, mimeType: "image/png" }]).image?.mediaType).toBe("image/png");
  expect(translate([{ type: "image", data: WEBP, mimeType: "image/webp" }]).image?.mediaType).toBe("image/webp");
});

test("an image a provider might refuse is mentioned, not kept: GIF, anything else, a second one, or over 5 MB", () => {
  const big = "A".repeat(5 * 1024 * 1024 + 1);

  expect(translate([{ type: "image", data: GIF, mimeType: "image/gif" }])).toEqual({
    output: "[image not shown: image/gif isn't PNG, JPEG or WebP]",
    image: null,
    error: null,
  });
  expect(translate([{ type: "image", data: Buffer.from("<svg/>").toString("base64"), mimeType: "image/png" }]).image).toBeNull();
  expect(translate([{ type: "image", data: big, mimeType: "image/jpeg" }])).toMatchObject({
    output: "[image not shown: image/jpeg is over 5 MB]",
    image: null,
  });
  expect(
    translate([
      { type: "image", data: PNG, mimeType: "image/png" },
      { type: "image", data: JPEG, mimeType: "image/jpeg" },
    ]),
  ).toEqual({
    output: "[image: image/png]\n\n[image not shown: image/jpeg; only the first image is]",
    image: { mediaType: "image/png", data: PNG },
    error: null,
  });
});

test("an image over 3,000 px a side is mentioned, not kept, whatever its format; one at 3,000 is kept", () => {
  const shown = (data: string) => translate([{ type: "image", data, mimeType: "image/png" }]).output;

  expect(shown(png(3200, 1800))).toBe("[image not shown: the image/png is 3200×1800 px, over 3000 px a side]");
  expect(shown(jpeg(1800, 3200))).toBe("[image not shown: the image/jpeg is 1800×3200 px, over 3000 px a side]");
  expect(shown(webp("VP8 ", 3001, 10))).toBe("[image not shown: the image/webp is 3001×10 px, over 3000 px a side]");
  expect(shown(webp("VP8L", 10, 3001))).toBe("[image not shown: the image/webp is 10×3001 px, over 3000 px a side]");
  expect(shown(webp("VP8X", 4000, 4000))).toBe("[image not shown: the image/webp is 4000×4000 px, over 3000 px a side]");

  expect(shown(png(3000, 3000))).toBe("[image: image/png]");
  expect(shown(webp("VP8L", 3000, 2000))).toBe("[image: image/webp]");
  expect(shown(webp("VP8X", 2560, 1440))).toBe("[image: image/webp]");
  // A JPEG's size can come after tens of KB of metadata.
  expect(shown(jpeg(2560, 1440, 60_000))).toBe("[image: image/jpeg]");
});

test("an image whose size can't be read is mentioned, not kept", () => {
  const cut = Buffer.from(png(1, 1), "base64").subarray(0, 16).toString("base64");
  const noFrame = Buffer.from([0xff, 0xd8, 0xff, 0xd9, 0, 0, 0, 0, 0, 0, 0, 0]).toString("base64");

  expect(translate([{ type: "image", data: cut, mimeType: "image/png" }]).output).toBe("[image not shown: the image/png's size can't be read]");
  expect(translate([{ type: "image", data: noFrame, mimeType: "image/jpeg" }]).output).toBe("[image not shown: the image/jpeg's size can't be read]");
});

test("an embedded resource gives its text, or its image, and anything else is mentioned", () => {
  expect(
    translate([
      { type: "resource", resource: { uri: "file:///repo/README.md", mimeType: "text/markdown", text: "# My project" } },
      { type: "resource", resource: { uri: "screenshot://latest", mimeType: "image/png", blob: PNG } },
      { type: "resource", resource: { uri: "file:///repo/report.pdf", mimeType: "application/pdf", blob: "JVBERi0=" } },
    ]),
  ).toEqual({
    output: "# My project\n\n[image: image/png]\n\n[resource: file:///repo/report.pdf (application/pdf)]",
    image: { mediaType: "image/png", data: PNG },
    error: null,
  });
});

test("audio and resource links are mentioned", () => {
  expect(
    translate([
      { type: "audio", data: "UklGR", mimeType: "audio/wav" },
      { type: "resource_link", uri: "file:///repo/report.pdf", name: "report.pdf" },
    ]).output,
  ).toBe("[audio: audio/wav]\n\n[resource link: report.pdf (file:///repo/report.pdf)]");
});

test("structuredContent is the output only when there is no content", () => {
  expect(translate([], { structuredContent: { id: 7 } }).output).toBe('{\n  "id": 7\n}');
  expect(translate([{ type: "text", text: "Created note 7" }], { structuredContent: { id: 7 } }).output).toBe("Created note 7");
});

test("nothing at all says so, and the tool's own error is failed with its text", () => {
  expect(translate([])).toEqual({ output: "(no output)", image: null, error: null });
  expect(translate([{ type: "text", text: "Note not found" }], { isError: true })).toEqual({
    output: "Note not found",
    image: null,
    error: "failed",
  });
});
