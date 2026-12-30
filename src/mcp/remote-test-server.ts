// A remote MCP server for mcp's tests, run inside the test process on a port of its own. It serves /mcp and
// answers 404 elsewhere; it doesn't offer the optional GET stream, so a client sends only POSTs.
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { Server, WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/server";

/** A reply page, which Protege shouldn't pass on. */
const PAGE = "<!DOCTYPE html><html><body><h1>Something went wrong</h1></body></html>";

export type RemoteTestServer = {
  /** Where its MCP endpoint is */
  url: string;
  /** The Authorization header of each request, "" when there was none */
  authorizations: string[];
  /** The next request gets this status and a page instead of an answer */
  answerNext(status: number): void;
  /** Forgets the session, so every later request gets a 404 */
  endSession(): Promise<void>;
  /** Stops it; a call still waiting on "wait" ends then */
  close(): Promise<void>;
};

/** token: the bearer token it requires; without one, it requires none. stream: answer calls as an SSE stream, not
 *  one JSON body */
export async function startRemoteTestServer({ token, stream = false }: { token?: string; stream?: boolean } = {}): Promise<RemoteTestServer> {
  const mcp = new Server({ name: "remote-test-server", version: "1.0.0" }, { capabilities: { tools: {}, logging: {} } });
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: randomUUID, enableJsonResponse: !stream });
  const authorizations: string[] = [];
  let next: number | null = null;
  let release = () => {};
  const released = new Promise<void>((resolve) => (release = resolve));

  mcp.setRequestHandler("tools/list", () => ({
    tools: [
      { name: "search", description: "Search the docs", inputSchema: { type: "object" as const }, annotations: { readOnlyHint: true } },
      { name: "wait", description: "Answer once the server stops", inputSchema: { type: "object" as const } },
      { name: "huge", description: "Answer with 11 MB of text", inputSchema: { type: "object" as const } },
      { name: "chatty", description: "Log 1 MB 11 times, then answer", inputSchema: { type: "object" as const } },
    ],
  }));

  mcp.setRequestHandler("tools/call", async (request, ctx) => {
    if (request.params.name === "chatty") {
      for (let n = 0; n < 11; n++) await ctx.mcpReq.notify({ method: "notifications/message", params: { level: "info", data: "x".repeat(1024 * 1024) } });
    }
    if (request.params.name === "wait") await released;
    if (request.params.name === "huge") return { content: [{ type: "text" as const, text: "x".repeat(11 * 1024 * 1024) }] };
    return { content: [{ type: "text" as const, text: "found it" }] };
  });

  await mcp.connect(transport);

  const http = createServer(async (req, res) => {
    const authorization = req.headers.authorization ?? "";
    authorizations.push(authorization);
    const body = await readBody(req);
    const status = next;
    next = null;

    if (req.url !== "/mcp") {
      res.writeHead(404, { "content-type": "text/html" }).end(PAGE);
    } else if (status !== null || (token && authorization !== `Bearer ${token}`)) {
      res.writeHead(status ?? 401, { "content-type": "text/html", ...(status === 401 || status === null ? { "www-authenticate": "Bearer" } : {}) }).end(PAGE);
    } else if (req.method === "GET") {
      res.writeHead(405).end();
    } else {
      const response = await transport.handleRequest(
        new Request(`http://localhost${req.url}`, { method: req.method, headers: headersOf(req), body: body.length > 0 ? body.toString("utf8") : undefined }),
      );
      res.writeHead(response.status, Object.fromEntries(response.headers)).end(Buffer.from(await response.arrayBuffer()));
    }
  });

  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const { port } = http.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}/mcp`,
    authorizations,
    answerNext: (status) => (next = status),
    endSession: () => transport.close(),
    async close() {
      release();
      http.closeAllConnections();
      await new Promise((resolve) => http.close(resolve));
      await mcp.close();
    },
  };
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

function headersOf(req: IncomingMessage): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(", ") : value);
  }
  return headers;
}
