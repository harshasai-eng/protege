import { Client, type Tool } from "@modelcontextprotocol/client";
import { getDefaultEnvironment } from "@modelcontextprotocol/client/stdio";
import { buildCatalog, type McpTool } from "./catalog.ts";
import { StdioTransport } from "./stdio.ts";

export type { McpTool } from "./catalog.ts";

/** A server to start. env holds the values of its variables, already looked up; it gets them on top of the
 *  SDK's safe defaults (HOME, LOGNAME, PATH, SHELL, TERM, USER), so nothing else of Protege's reaches it */
export type McpServerStart = { name: string; command: string; args: string[]; env: Record<string, string> };

export type McpServers = {
  /** Settles once every server has connected or failed. The catalog is fixed from then on. problems has one
   *  entry for each server that didn't start, in config order, for the user. The same promise every time */
  ready(): Promise<{ catalog: McpTool[]; problems: string[] }>;
  /** Stops every server, started or still starting, and waits until each is gone or has been sent SIGKILL.
   *  Never throws; a second call gets the first one's promise */
  close(): Promise<void>;
};

/** How long a server gets to start, connect and list its tools: enough for npx to download a package. */
const START_MS = 30_000;

type Started = { ok: true; server: string; tools: Tool[] } | { ok: false; problem: string };

/** Starts every server at once and returns without waiting. version: Protege's, sent to each server. startMs:
 *  for tests, which can't wait 30 seconds */
export function startServers(servers: McpServerStart[], options: { version: string; startMs?: number }): McpServers {
  const startMs = options.startMs ?? START_MS;
  const running = servers.map((server) => startServer(server, options.version, startMs));

  const ready = Promise.all(running.map(({ started }) => started)).then((results) => {
    const connected = results.flatMap((result) => (result.ok ? [result] : []));
    const { catalog } = buildCatalog(connected);
    return { catalog, problems: results.flatMap((result) => (result.ok ? [] : [result.problem])) };
  });

  let closing: Promise<void> | undefined;

  return {
    ready: () => ready,
    close() {
      closing ??= Promise.all(running.map(({ transport }) => transport.close().catch(() => {}))).then(() => {});
      return closing;
    },
  };
}

/** Spawns, connects and lists the tools, all within startMs. A server that fails is stopped, and its problem
 *  ends with the last of its stderr, which is where servers say why */
function startServer(server: McpServerStart, version: string, startMs: number): { transport: StdioTransport; started: Promise<Started> } {
  const transport = new StdioTransport({ command: server.command, args: server.args, env: { ...getDefaultEnvironment(), ...server.env } });
  const client = new Client({ name: "protege", version });
  const deadline = AbortSignal.timeout(startMs);

  // Failures surface as rejected requests; nothing else needs reporting.
  client.onerror = () => {};

  const started = (async (): Promise<Started> => {
    try {
      await client.connect(transport, { signal: deadline });
      const { tools } = await client.listTools(undefined, { signal: deadline });
      return { ok: true, server: server.name, tools };
    } catch (error) {
      await transport.close().catch(() => {});
      // A server the transport stopped for its output says why better than the closed connection it caused.
      const reason = deadline.aborted ? `no answer within ${startMs / 1000} s` : errorMessage(transport.broken ?? error);
      const tail = transport.stderrTail;
      return { ok: false, problem: `MCP server ${server.name} didn't start: ${reason}${tail ? `\n${tail}` : ""}` };
    }
  })();

  return { transport, started };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
