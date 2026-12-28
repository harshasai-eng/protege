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
import { startServers, type McpServerStart, type McpTool } from "../mcp/index.ts";
import { ApiError, isDomainName, type Engine, type Session } from "../protocol/index.ts";
import { createProvider } from "../provider/index.ts";
import { createLiveSession, resumeLiveSession, type SessionDependencies } from "../session/index.ts";
import { checkDatabase, checkHome, openStorage, prepareDatabase, prepareHome } from "../storage/index.ts";
import { createTools, mcpTools } from "../tools/index.ts";
import { checkRuntime, checkSandbox, localWorkspaceId } from "../workspace/index.ts";

export * from "../protocol/index.ts";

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
    const all = mcpTools(catalog, servers.call);
    // With tool search off, the model is offered every one, so only the first that fit are available.
    const count = config.tool_search === "on" ? all.length : countToolsWithinLimit(all.map((tool) => tool.definition));
    const leftOut = leftOutNotice(catalog.slice(count));

    return {
      paths,
      version,
      storage,
      provider,
      knowledge: createKnowledge(paths.home),
      tools: createTools(all.slice(0, count)),
      config,
      notices: [...config.mcpProblems, ...envProblems, ...problems, ...(leftOut ? [leftOut] : [])],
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

/** For the user: how many tools didn't fit, by server in config order, or none when all did. */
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

function leftOutNotice(leftOut: McpTool[]): string | null {
  if (leftOut.length === 0) {
    return null;
  }

  const counts = new Map<string, number>();
  for (const tool of leftOut) counts.set(tool.server, (counts.get(tool.server) ?? 0) + 1);
  const servers = [...counts].map(([server, count]) => `${server} (${count})`).join(", ");

  return leftOut.length === 1
    ? `1 MCP tool didn't fit and isn't available: ${servers}.`
    : `${leftOut.length} MCP tools didn't fit and aren't available: ${servers}.`;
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
