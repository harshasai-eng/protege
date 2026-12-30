import type { CallToolResult } from "@modelcontextprotocol/client";

/** An image for the model, as storage keeps one. data is base64. */
export type McpImage = { mediaType: string; data: string };

/** What a call gives the model, shaped as a tool's result. */
export type McpResult = { output: string; image: McpImage | null; error: null | "failed" | "timeout" };

/** The largest image kept, as view_image keeps its own: every image is replayed in each later request. */
const MAX_IMAGE_BASE64 = 5 * 1024 * 1024;
/** The longest side an image kept may have: Anthropic refuses an image over it once a request holds more than 20,
 *  counting earlier ones, and a refused image would be replayed in every later request. view_image resizes to less;
 *  an MCP image isn't resized, so it's left out only over the provider's own limit. */
const MAX_IMAGE_EDGE = 3_000;

/** A server's result as the model sees it: text as text, the first image that every provider accepts, and a
 *  one-line mention of everything else. structuredContent is used only when there is no content, since servers
 *  are asked to repeat it as text */
export function translateResult(result: CallToolResult): McpResult {
  const parts: string[] = [];
  let image: McpImage | null = null;

  // Every image is mentioned, so the output says what came back even when there is no text.
  const addImage = (data: string, declared: string) => {
    if (image) {
      parts.push(`[image not shown: ${declared}; only the first image is]`);
      return;
    }
    if (data.length > MAX_IMAGE_BASE64) {
      parts.push(`[image not shown: ${declared} is over ${MAX_IMAGE_BASE64 / 1024 / 1024} MB]`);
      return;
    }

    const bytes = Buffer.from(data, "base64");
    const mediaType = imageType(bytes);
    const size = mediaType ? imageSize(bytes, mediaType) : null;

    if (!mediaType) {
      parts.push(`[image not shown: ${declared} isn't PNG, JPEG or WebP]`);
    } else if (!size) {
      parts.push(`[image not shown: the ${mediaType}'s size can't be read]`);
    } else if (Math.max(size.width, size.height) > MAX_IMAGE_EDGE) {
      parts.push(`[image not shown: the ${mediaType} is ${size.width}×${size.height} px, over ${MAX_IMAGE_EDGE} px a side]`);
    } else {
      image = { mediaType, data };
      parts.push(`[image: ${mediaType}]`);
    }
  };

  for (const block of result.content) {
    switch (block.type) {
      case "text":
        parts.push(block.text);
        break;

      case "image":
        addImage(block.data, block.mimeType);
        break;

      case "audio":
        parts.push(`[audio: ${block.mimeType}]`);
        break;

      case "resource_link":
        parts.push(`[resource link: ${block.name} (${block.uri})]`);
        break;

      case "resource": {
        const resource = block.resource;

        if ("text" in resource) parts.push(resource.text);
        else if (resource.mimeType?.startsWith("image/")) addImage(resource.blob, resource.mimeType);
        else parts.push(`[resource: ${resource.uri} (${resource.mimeType ?? "unknown type"})]`);
        break;
      }
    }
  }

  if (result.content.length === 0 && result.structuredContent !== undefined) {
    parts.push(JSON.stringify(result.structuredContent, null, 2));
  }

  return { output: parts.join("\n\n") || "(no output)", image, error: result.isError ? "failed" : null };
}

/** What the image's first bytes say it is, since a provider refuses a request whose image isn't what its type
 *  claims, and the item would be replayed in every later request. GIF is left out: OpenAI refuses animated ones */
function imageType(head: Buffer): string | null {
  if (head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (head.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return "image/jpeg";
  if (head.toString("latin1", 0, 4) === "RIFF" && head.toString("latin1", 8, 12) === "WEBP") return "image/webp";
  return null;
}

/** The width and height the image's header gives, or null if it can't be read. A JPEG's can come after its
 *  metadata, so the whole image is read. */
function imageSize(bytes: Buffer, mediaType: string): { width: number; height: number } | null {
  try {
    if (mediaType === "image/png") {
      return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
    }

    if (mediaType === "image/webp") {
      // Three kinds of WebP, each with its own header after the RIFF one.
      const chunk = bytes.toString("latin1", 12, 16);
      if (chunk === "VP8 ") return { width: bytes.readUInt16LE(26) & 0x3fff, height: bytes.readUInt16LE(28) & 0x3fff };
      if (chunk === "VP8L") {
        const bits = bytes.readUInt32LE(21);
        return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
      }
      if (chunk === "VP8X") return { width: bytes.readUIntLE(24, 3) + 1, height: bytes.readUIntLE(27, 3) + 1 };
      return null;
    }

    // A JPEG is a run of segments, each a marker and its length; the first frame header (SOF) holds the size.
    for (let at = 2; at + 9 < bytes.length; ) {
      if (bytes[at] !== 0xff) return null;
      const marker = bytes[at + 1]!;
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { width: bytes.readUInt16BE(at + 7), height: bytes.readUInt16BE(at + 5) };
      }
      at += 2 + bytes.readUInt16BE(at + 2);
    }
    return null;
  } catch {
    // Read past the end: a header cut short.
    return null;
  }
}
