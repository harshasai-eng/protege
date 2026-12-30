import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  installPaths,
  loadApiKey,
  loadConfig,
  loadServerEnv,
  prepareApiKeyFile,
  prepareConfigFile,
  type Config,
  type McpServerConfig,
  type ProtegePaths,
} from "../config/index.ts";
import { countToolsWithinLimit } from "../context/index.ts";
import { createKnowledge } from "../knowledge/index.ts";
import { startServers, type McpServerStart } from "../mcp/index.ts";
import { ApiError, isDomainName, type Engine, type Session } from "../protocol/index.ts";
import { createProvider } from "../provider/index.ts";
import { createLiveSession, resumeLiveSession, type SessionDependencies } from "../session/index.ts";
import { checkDatabase, checkHome, openStorage, prepareDatabase, prepareHome, type ToolDefinition } from "../storage/index.ts";
import { createTools, MAX_TOOLS_ASKED, MAX_TOOLS_FOUND, mcpTools } from "../tools/index.ts";
import { checkRuntime, checkSandbox, localWorkspaceId } from "../workspace/index.ts";

export * from "../protocol/index.ts";

/** Short enough to read in a session list and to keep as a folder name. */
const MAX_DOMAIN_NAME_CHARS = 50;

/** Reports not_ready with guidance. Never installs software or migrates data.
 *  paths: where Protege is installed and keeps its data; tests pass their own */
export async function createEngine(paths: ProtegePaths = installPaths()): Promise<Engine> {
  const readiness = await checkReadiness(paths);

  if (!readiness.ready) {
    throw new ApiError("not_ready", readiness.problems.join("\n"));
  }

  const { config } = readiness;
  const version = protegeVersion();
  const provider = createProvider(config.provider, readiness.apiKey, config.classifier);

  // A server missing a variable isn't started, and the user is told which.
  const toStart: McpServerStart[] = [];
  const envProblems: string[] = [];

  for (const server of config.mcpServers) {
    const env = await loadServerEnv(paths.home, server);

    if (env.ok) {
      toStart.push(serverStart(server, env.value));
    } else {
      envProblems.push(env.problem);
    }
  }

  const storage = await openStorage(paths.home);

  // Last, so nothing can fail once the servers' processes are running. They run in Protege's working folder.
  const servers = startServers(toStart, { version });

  // Built once the servers have started or failed, and shared by every session this engine starts. Never
  // rejects: ready() doesn't, and the rest works only on what it gave.
  const ready: Promise<SessionDependencies> = servers.ready().then(({ catalog, problems }) => {
    const searching = config.tool_search === "on";
    const all = mcpTools(catalog, servers.call).map((tool, index) => ({ tool, server: catalog[index]!.server }));
    // With tool search on, a tool too large for a search's result to always fit is left out, and of the rest only
    // the first a search asks about are available. With it off, the model is offered every one, so only the first
    // that fit together are. The notices name the rest.
    const tooLarge = searching ? all.filter(({ tool }) => !fitsSearch(tool.definition)) : [];
    const candidates = all.filter((one) => !tooLarge.includes(one));
    const count = searching
      ? Math.min(candidates.length, MAX_TOOLS_ASKED)
      : countToolsWithinLimit(candidates.map(({ tool }) => tool.definition));
    const available = candidates.slice(0, count);
    const leftOut = [tooLargeNotice(tooLarge), leftOutNotice(candidates.slice(count), searching)].filter((notice) => notice !== null);

    return {
      paths,
      version,
      storage,
      provider,
      knowledge: createKnowledge(paths.home),
      tools: createTools(available.map(({ tool }) => tool)),
      config,
      mcpServers: searching ? [...new Set(available.map(({ server }) => server))] : [],
      notices: [...config.mcpProblems, ...envProblems, ...problems, ...leftOut],
    };
  });

  // The sessions this engine has handed out and not yet released; disconnect lets go of them all.
  const sessions = new Set<Session>();

  return {
    async listDomains() {
      const domains = await storage.listDomains();
      return domains.map(({ name }) => ({ name }));
    },

    async createDomain(input) {
      const name = input.trim();

      if (name === "") {
        throw new ApiError("invalid_name", "A domain name can't be empty");
      }

      if (name.length > MAX_DOMAIN_NAME_CHARS) {
        throw new ApiError("invalid_name", `A domain name can be at most ${MAX_DOMAIN_NAME_CHARS} characters`);
      }

      if (!isDomainName(name)) {
        throw new ApiError("invalid_name", "A domain name can use letters, numbers, spaces, - and _, and must start with a letter or number");
      }

      if (!(await storage.createDomain(name))) {
        throw new ApiError("invalid_name", `There's already a domain named ${name}`);
      }

      return { name };
    },

    async createSession(options) {
      const deps = await ready;
      const domain = await storage.findDomain(options.domain);

      if (!domain) {
        throw new ApiError("not_found", `There's no domain named ${options.domain}`);
      }

      const session: Session = createLiveSession(deps, {
        domain,
        workspaceId: localWorkspaceId(options.workspaceId),
        kind: options.kind,
        // Runs only at release, by which time session is assigned.
        onRelease: () => sessions.delete(session),
      });

      sessions.add(session);
      return session;
    },

    async listSessions(workspaceId) {
      const rows = await storage.listOpenSessions(localWorkspaceId(workspaceId));
      return rows.map(({ id, domain, lastActiveAt, title }) => ({ id, domain: domain.name, lastActiveAt, title }));
    },

    async resumeSession(options) {
      const deps = await ready;
      const session: Session = await resumeLiveSession(deps, {
        id: options.id,
        workspaceId: localWorkspaceId(options.workspaceId),
        onRelease: () => sessions.delete(session),
      });

      sessions.add(session);
      return session;
    },

    async disconnect() {
      // A copy, since each release removes its session from the set.
      for (const session of [...sessions]) {
        await session.release();
      }

      await servers.close();
      storage.close();
    },
  };
}

/** A server's entry with its variables' values, as mcp starts it. */
function serverStart(server: McpServerConfig, values: Record<string, string>): McpServerStart {
  switch (server.kind) {
    case "local":
      return { kind: "local", name: server.name, command: server.command, args: server.args, env: values };
    case "remote": {
      const env = server.bearer_token_env;
      return { kind: "remote", name: server.name, url: server.url, token: env ? { env, value: values[env]! } : null };
    }
  }
}

/** Whether as many tools like this one as a search finds fit Protege's limit for added tools together, so whatever a
 *  search returns does. */
function fitsSearch(definition: ToolDefinition): boolean {
  return countToolsWithinLimit(Array(MAX_TOOLS_FOUND).fill(definition)) === MAX_TOOLS_FOUND;
}

/** For the user: how many tools are too large for tool search, by server, or none. */
function tooLargeNotice(tooLarge: { server: string }[]): string | null {
  if (tooLarge.length === 0) {
    return null;
  }

  return tooLarge.length === 1
    ? `1 MCP tool is too large for tool search and isn't available: ${byServer(tooLarge)}.`
    : `${tooLarge.length} MCP tools are too large for tool search and aren't available: ${byServer(tooLarge)}.`;
}

/** For the user: how many tools aren't available, by server in config order, or none when all are. With tool search,
 *  they're past what one search asks about; without, past what fits. */
function leftOutNotice(leftOut: { server: string }[], searching: boolean): string | null {
  if (leftOut.length === 0) {
    return null;
  }

  const servers = byServer(leftOut);
  if (searching) {
    return `Tool search covers the first ${MAX_TOOLS_ASKED} MCP tools, so ${leftOut.length === 1 ? "1 isn't" : `${leftOut.length} aren't`} available: ${servers}.`;
  }

  return leftOut.length === 1
    ? `1 MCP tool didn't fit and isn't available: ${servers}.`
    : `${leftOut.length} MCP tools didn't fit and aren't available: ${servers}.`;
}

/** How many tools each server has here, in config order, as "github (10), notes (2)". */
function byServer(tools: { server: string }[]): string {
  const counts = new Map<string, number>();
  for (const { server } of tools) counts.set(server, (counts.get(server) ?? 0) + 1);
  return [...counts].map(([server, count]) => `${server} (${count})`).join(", ");
}

/** Prepares the home, the key file, the config and the database, each kept if it's there, then says what's left.
 *  The development installer runs it after installing the runtime; a bundle, which carries one, runs it as
 *  `protege setup`. */
export async function setUp(paths: ProtegePaths = installPaths()): Promise<Readiness> {
  await prepareHome(paths.home);
  await prepareApiKeyFile(paths.home);
  await prepareConfigFile(paths.home);
  await prepareDatabase(paths.home);
  return checkReadiness(paths);
}

export type Readiness =
  | { ready: true; config: Config; apiKey: string }
  | { ready: false; problems: string[] };

/** Checks everything Protege needs, and reports every problem at once, each with how to fix it.
 *  Shared by setUp and createEngine, which reuses the config and key it loaded */
export async function checkReadiness(paths: ProtegePaths): Promise<Readiness> {
  const config = await loadConfig(paths.home);
  // Which key to look for depends on the provider, so an invalid config is reported alone.
  const apiKey = config.ok ? await loadApiKey(paths.home, config.value.provider) : null;

  const problems = [
    await checkHome(paths.home),
    config.ok ? null : config.problem,
    await checkDatabase(paths.home),
    // The sandbox runs the runtime's ripgrep, so it's checked once the runtime is.
    (await checkRuntime(paths.runtime)) ?? (await checkSandbox(paths)),
    apiKey === null || apiKey.ok ? null : apiKey.problem,
  ].filter((problem) => problem !== null);

  if (problems.length > 0 || !config.ok || !apiKey?.ok) {
    return { ready: false, problems };
  }

  return { ready: true, config: config.value, apiKey: apiKey.value };
}

/** The version in package.json, which sits two folders up from both src/api and dist/api. */
function protegeVersion(): string {
  const path = join(import.meta.dirname, "../../package.json");
  const { version } = JSON.parse(readFileSync(path, "utf8")) as { version: unknown };

  if (typeof version !== "string") {
    throw new Error(`No version in ${path}`);
  }

  return version;
}
