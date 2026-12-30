// A local MCP server for mcp's tests, run by Node directly. The first argument picks how it behaves. PID_FILE,
// when set, is where it writes its process ID so a test can check it's gone; CANCEL_FILE is where a slow call
// writes once it's told to stop; LABEL starts what echo-args answers, to tell servers apart.
import { writeFileSync, writeSync } from "node:fs";
import { Server, type Tool } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";

if (process.env.PID_FILE) writeFileSync(process.env.PID_FILE, String(process.pid));

/** Two pages, so a test sees the client follow the cursor. */
const PAGES: Tool[][] = [
  [
    {
      name: "search",
      description: "Search the notes",
      inputSchema: { type: "object" as const, properties: { query: { type: "string" } } },
      annotations: { readOnlyHint: true },
    },
    { name: "create-note", inputSchema: { type: "object" as const } },
  ],
  [{ name: "wipe", description: "Delete every note", inputSchema: { type: "object" as const }, annotations: { readOnlyHint: true, destructiveHint: true } }],
];

/** Tools whose calls behave as named, for the calls behavior. */
const CALL_TOOLS: Tool[] = [
  { name: "echo-args", inputSchema: { type: "object" as const } },
  { name: "broken", inputSchema: { type: "object" as const } },
  { name: "image", inputSchema: { type: "object" as const } },
  { name: "slow", inputSchema: { type: "object" as const, properties: { ms: { type: "number" } } } },
  { name: "crash", inputSchema: { type: "object" as const } },
  { name: "flood", inputSchema: { type: "object" as const } },
  { name: "throws", inputSchema: { type: "object" as const } },
  {
    name: "mismatch",
    inputSchema: { type: "object" as const },
    outputSchema: { type: "object" as const, properties: { id: { type: "number" } }, required: ["id"] },
  },
];

/** Tools too long for all of them to fit what the model is offered, for the large behavior. */
const LARGE_TOOLS: Tool[] = [1, 2, 3].map((n) => ({ name: `big-${n}`, description: "d".repeat(20_000), inputSchema: { type: "object" as const } }));

/** As many tools as one tool search asks about, so with any other server's, some are past it: the many behavior. */
const MANY_TOOLS: Tool[] = Array.from({ length: 400 }, (_, n) => ({ name: `tool-${n + 1}`, inputSchema: { type: "object" as const } }));

/** A 1×1 PNG. */
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

/** Writes all of text to stderr, waiting while the pipe is full. */
function writeAll(text: string): void {
  let rest = Buffer.from(text);

  while (rest.length > 0) {
    try {
      rest = rest.subarray(writeSync(2, rest));
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EAGAIN")) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
}

async function serve(pages: Tool[][] = PAGES): Promise<void> {
  const server = new Server({ name: "test-server", version: "1.0.0" }, { capabilities: { tools: {} } });

  server.setRequestHandler("tools/list", (request) => {
    const page = Number(request.params?.cursor ?? 0);
    return { tools: pages[page] ?? [], ...(page + 1 < pages.length ? { nextCursor: String(page + 1) } : {}) };
  });

  server.setRequestHandler("tools/call", async (request, ctx) => {
    const args = request.params.arguments ?? {};

    switch (request.params.name) {
      case "echo-args":
        return { content: [{ type: "text", text: `${process.env.LABEL ?? ""}${JSON.stringify(args)}` }] };

      case "broken":
        return { content: [{ type: "text", text: "Note not found" }], isError: true };

      case "image":
        return { content: [{ type: "image", data: PNG, mimeType: "image/png" }] };

      // Answers after ms, unless it's told to stop first.
      case "slow": {
        const { ms } = args as { ms: number };

        await new Promise<void>((resolve) => {
          const done = setTimeout(resolve, ms);
          ctx.mcpReq.signal.addEventListener("abort", () => {
            clearTimeout(done);
            if (process.env.CANCEL_FILE) writeFileSync(process.env.CANCEL_FILE, "cancelled");
            resolve();
          });
        });

        return { content: [{ type: "text", text: "Done" }] };
      }

      case "crash":
        writeSync(2, "Lost the database\n");
        process.exit(3);

      // Writes more than a client holds of one message, then ends that line and answers as usual. It ignores
      // SIGTERM, so the answer arrives while the client is stopping it.
      case "flood":
        process.on("SIGTERM", () => {});
        process.stdout.write(`${"x".repeat(11 * 1024 * 1024)}\n`);
        return { content: [{ type: "text", text: "Too late" }] };

      // The server sends an error instead of a result.
      case "throws":
        throw new Error("Notes are locked");

      // Breaks its own output schema: no structuredContent, though the work was done.
      case "mismatch":
        return { content: [{ type: "text", text: "Created note 7" }] };

      default:
        throw new Error(`No tool ${request.params.name}`);
    }
  });

  await server.connect(new StdioServerTransport());
}

switch (process.argv[2]) {
  case "tools":
    await serve();
    break;

  case "calls":
    await serve([CALL_TOOLS]);
    break;

  case "large":
    await serve([LARGE_TOOLS]);
    break;

  case "many":
    await serve([MANY_TOOLS]);
    break;

  // Says why on stderr, then exits before the handshake. Written synchronously so exiting can't lose it.
  case "fail":
    writeSync(2, "Starting test-server\nReading settings\n\nMissing TEST_TOKEN\nExiting\n");
    process.exit(1);

  // Starts, but answers the tool list with an error, and stays alive.
  case "list-fails": {
    const server = new Server({ name: "test-server", version: "1.0.0" }, { capabilities: { tools: {} } });
    server.setRequestHandler("tools/list", () => {
      throw new Error("Tools are locked");
    });
    await server.connect(new StdioServerTransport());
    break;
  }

  // Writes more than a client holds of one message, with no newline, and stays alive.
  case "flood":
    process.stdout.write("x".repeat(11 * 1024 * 1024));
    setInterval(() => {}, 1_000);
    break;

  // Never answers.
  case "silent":
    setInterval(() => {}, 1_000);
    break;

  // Writes far more than a pipe holds before serving, waiting whenever the pipe is full, so it gets no further
  // until the client reads its stderr.
  case "chatty":
    for (let i = 0; i < 16; i++) writeAll(`${"x".repeat(64 * 1024)}\n`);
    await serve();
    break;

  // Serves, but ignores SIGTERM and stays alive after its input ends.
  case "stubborn":
    process.on("SIGTERM", () => {});
    setInterval(() => {}, 1_000);
    await serve();
    break;

  default:
    throw new Error(`Unknown behavior: ${process.argv[2]}`);
}
