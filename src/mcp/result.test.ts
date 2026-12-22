import { expect, test } from "vitest";
import type { CallToolResult } from "@modelcontextprotocol/client";
import { translateResult } from "./result.ts";

/** The first bytes of each format, padded: enough for the check, which reads only the start. */
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(8)]).toString("base64");
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(12)]).toString("base64");
const WEBP = Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBP"), Buffer.alloc(4)]).toString("base64");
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

test("an image a provider might refuse is mentioned, not kept: GIF, anything else, a second one, or over 2 MB", () => {
  const big = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(2 * 1024 * 1024)]).toString("base64");

  expect(translate([{ type: "image", data: GIF, mimeType: "image/gif" }])).toEqual({
    output: "[image not shown: image/gif isn't PNG, JPEG or WebP]",
    image: null,
    error: null,
  });
  expect(translate([{ type: "image", data: Buffer.from("<svg/>").toString("base64"), mimeType: "image/png" }]).image).toBeNull();
  expect(translate([{ type: "image", data: big, mimeType: "image/jpeg" }])).toMatchObject({
    output: "[image not shown: image/jpeg is over 2 MB]",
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
