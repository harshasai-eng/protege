// A stdio MCP server for mcp's tests, run by Node directly. The first argument picks how it behaves, and
// PID_FILE, when set, is where it writes its process ID so a test can check it's gone.
import { writeFileSync, writeSync } from "node:fs";
import { Server } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";

if (process.env.PID_FILE) writeFileSync(process.env.PID_FILE, String(process.pid));

/** Two pages, so a test sees the client follow the cursor. */
const PAGES = [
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

async function serve(): Promise<void> {
  const server = new Server({ name: "test-server", version: "1.0.0" }, { capabilities: { tools: {} } });

  server.setRequestHandler("tools/list", (request) => {
    const page = Number(request.params?.cursor ?? 0);
    return { tools: PAGES[page] ?? [], ...(page + 1 < PAGES.length ? { nextCursor: String(page + 1) } : {}) };
  });

  await server.connect(new StdioServerTransport());
}

switch (process.argv[2]) {
  case "tools":
    await serve();
    break;

  // Says why on stderr, then exits before the handshake. Written synchronously so exiting can't lose it.
  case "fail":
    writeSync(2, "Starting test-server\nMissing TEST_TOKEN\n");
    process.exit(1);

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
