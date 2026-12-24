import { Client, SdkError, SdkErrorCode, type Tool } from "@modelcontextprotocol/client";
import { buildCatalog, type McpTool, type ToolRoute } from "./catalog.ts";
import type { Link } from "./link.ts";
import { localLink, type LocalServerStart } from "./local.ts";
import { remoteLink, type RemoteServerStart } from "./remote.ts";
import { translateResult, type McpResult } from "./result.ts";

export type { McpTool } from "./catalog.ts";
export type { McpImage, McpResult } from "./result.ts";

/** A server to start: a local or a remote one. */
export type McpServerStart = LocalServerStart | RemoteServerStart;

export type McpServers = {
  /** Settles once every server has connected or failed. The catalog is fixed from then on. problems has one
   *  entry for each server that didn't start, in config order, for the user. The same promise every time */
  ready(): Promise<{ catalog: McpTool[]; problems: string[] }>;
  /** Calls a catalog tool by its model name, once ready. Never throws, except to pass on signal's abort:
   *  every failure is the result's error */
  call(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<McpResult>;
  /** Stops every server, started or still starting, and waits until each is gone or has been sent SIGKILL.
   *  Never throws; a second call gets the first one's promise */
  close(): Promise<void>;
};

/** How long a server gets to start, connect and list its tools: enough for npx to download a package. */
const START_MS = 30_000;

/** How long a call may take, as Codex allows: enough for a big search or a build, and Esc ends it sooner. */
const CALL_MS = 300_000;

type Connected = { client: Client; link: Link };

type Started = { ok: true; server: string; tools: Tool[]; connected: Connected } | { ok: false; problem: string };

/** For tests, which can't wait minutes. */
export type Timing = { startMs?: number; callMs?: number };

/** Starts every server at once and returns without waiting. version: Protege's, sent to each server */
export function startServers(servers: McpServerStart[], options: { version: string } & Timing): McpServers {
  const startMs = options.startMs ?? START_MS;
  const callMs = options.callMs ?? CALL_MS;
  const running = servers.map((server) => startServer(server, options.version, startMs));

  const settled = Promise.all(running.map(({ started }) => started)).then((results) => {
    const ok = results.flatMap((result) => (result.ok ? [result] : []));
    const { catalog, routes } = buildCatalog(ok);

    return {
      catalog,
      problems: results.flatMap((result) => (result.ok ? [] : [result.problem])),
      routes,
      connected: new Map(ok.map((result) => [result.server, result.connected])),
    };
  });

  const ready = settled.then(({ catalog, problems }) => ({ catalog, problems }));
  let closing: Promise<void> | undefined;

  return {
    ready: () => ready,

    async call(name, args, signal) {
      const { routes, connected } = await settled;
      const route = routes.get(name);

      // tools checks names first, so this is only a guard. Its text is noSuchTool's, which mcp can't import.
      if (!route) {
        return { output: `There is no tool named ${name} in this session. If the task needs it, say so.`, image: null, error: "failed" };
      }

      return callTool(route, connected.get(route.server)!, args, signal, callMs);
    },

    close() {
      closing ??= Promise.all(running.map(({ link }) => link.transport.close().catch(() => {}))).then(() => {});
      return closing;
    },
  };
}

/** Starts or reaches the server, connects and lists the tools, all within startMs. A server that fails is
 *  stopped, and a local one's problem ends with the last lines of its stderr, which is where servers say why */
function startServer(server: McpServerStart, version: string, startMs: number): { link: Link; started: Promise<Started> } {
  const link = server.kind === "local" ? localLink(server) : remoteLink(server);
  const client = new Client({ name: "protege", version });
  const deadline = AbortSignal.timeout(startMs);

  // Failures surface as rejected requests; nothing else needs reporting.
  client.onerror = () => {};

  const started = (async (): Promise<Started> => {
    try {
      await client.connect(link.transport, { signal: deadline });
      const { tools } = await client.listTools(undefined, { signal: deadline });
      return { ok: true, server: server.name, tools, connected: { client, link } };
    } catch (error) {
      // Read before closing, which ends the process too.
      const reason = deadline.aborted ? `no answer within ${startMs / 1000} s` : link.failure(error);
      await link.transport.close().catch(() => {});
      const tail = link.stderrTail?.() ?? "";
      return { ok: false, problem: `MCP server ${server.name} didn't start: ${reason}${tail ? `\n${tail}` : ""}` };
    }
  })();

  return { link, started };
}

/** The SDK times the call, and tells the server to stop when time runs out or the run is cancelled. */
async function callTool(
  route: ToolRoute,
  { client, link }: Connected,
  args: Record<string, unknown>,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<McpResult> {
  const failed = (output: string): McpResult => ({ output, image: null, error: "failed" });

  try {
    const result = await client.callTool(
      { name: route.tool.name, arguments: args },
      {
        signal,
        timeout: timeoutMs,
        // Without the output schema the SDK doesn't check the output against it: a server whose result breaks
        // its own schema would turn a call that did its work into an error, and the model might do it again.
        toolDefinition: { ...route.tool, outputSchema: undefined },
      },
    );

    return translateResult(result);
  } catch (error) {
    // The SDK reports an abort as a timeout, so a cancel is told apart by the run's own signal.
    if (signal.aborted) throw error;

    // A stopped server fails every call at once, and this says why.
    const stopped = link.stoppedReason?.();
    if (stopped) return failed(stoppedText(route.server, stopped));

    if (error instanceof SdkError && error.code === SdkErrorCode.RequestTimeout) {
      return {
        output: `MCP server ${route.server} didn't answer within ${timeoutMs / 1000} s; the call may have partly run.`,
        image: null,
        error: "timeout",
      };
    }

    return failed(`MCP server ${route.server}: ${link.failure(error)}`);
  }
}

/** Why a server's tools no longer work, for the model. Its stderr isn't included: the model can't act on it, and
 *  a server may print what it shouldn't there */
function stoppedText(server: string, stopped: string): string {
  return `MCP server ${server} ${stopped}, so its tools aren't available until Protege restarts.`;
}
