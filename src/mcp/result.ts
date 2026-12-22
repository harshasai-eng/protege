import type { CallToolResult } from "@modelcontextprotocol/client";

/** An image for the model, as storage keeps one. data is base64. */
export type McpImage = { mediaType: string; data: string };

/** What a call gives the model, shaped as a tool's result. */
export type McpResult = { output: string; image: McpImage | null; error: null | "failed" | "timeout" };

/** The largest image kept, decoded. */
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;

/** A server's result as the model sees it: text as text, the first image that every provider accepts, and a
 *  one-line mention of everything else. structuredContent is used only when there is no content, since servers
 *  are asked to repeat it as text */
export function translateResult(result: CallToolResult): McpResult {
  const parts: string[] = [];
  let image: McpImage | null = null;

  // Every image is mentioned, so the output says what came back even when there is no text.
  const addImage = (data: string, declared: string) => {
    const mediaType = imageType(data);

    if (image) {
      parts.push(`[image not shown: ${declared}; only the first image is]`);
    } else if (!mediaType) {
      parts.push(`[image not shown: ${declared} isn't PNG, JPEG or WebP]`);
    } else if ((data.length * 3) / 4 > MAX_IMAGE_BYTES) {
      parts.push(`[image not shown: ${declared} is over ${MAX_IMAGE_BYTES / 1024 / 1024} MB]`);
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
function imageType(data: string): string | null {
  const head = Buffer.from(data.slice(0, 16), "base64");

  if (head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (head.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return "image/jpeg";
  if (head.toString("latin1", 0, 4) === "RIFF" && head.toString("latin1", 8, 12) === "WEBP") return "image/webp";
  return null;
}
