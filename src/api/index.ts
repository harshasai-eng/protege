import { readFileSync } from "node:fs";
import { join } from "node:path";
import { developmentPaths, loadApiKey, loadConfig, type Config, type ProtegePaths } from "../config/index.ts";
import { ApiError, type Engine, type Session } from "../protocol/index.ts";
import { createCallModel } from "../provider/index.ts";
import { createLiveSession, resumeLiveSession, type SessionDependencies } from "../session/index.ts";
import { checkDatabase, checkHome, openStorage } from "../storage/index.ts";
import { createTools } from "../tools/index.ts";
import { checkRuntime, localWorkspaceId } from "../workspace/index.ts";

export * from "../protocol/index.ts";

const MAX_DOMAIN_NAME_CHARS = 50;

/** Reports not_ready with guidance. Never installs software or migrates data.
 *  paths: where Protege is installed and keeps its data; tests pass their own */
export async function createEngine(paths: ProtegePaths = developmentPaths()): Promise<Engine> {
  const readiness = await checkReadiness(paths);

  if (!readiness.ready) {
    throw new ApiError("not_ready", readiness.problems.join("\n"));
  }

  const storage = await openStorage(paths.home);

  // Built once and shared by every session this engine starts.
  const deps: SessionDependencies = {
    paths,
    version: protegeVersion(),
    storage,
    callModel: createCallModel(readiness.apiKey),
    // No MCP tools yet: servers start here in a later increment.
    tools: createTools(),
    config: readiness.config,
  };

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

      if (!(await storage.createDomain(name))) {
        throw new ApiError("invalid_name", `There's already a domain named ${name}`);
      }

      return { name };
    },

    async createSession(options) {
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

      storage.close();
    },
  };
}

export type Readiness =
  | { ready: true; config: Config; apiKey: string }
  | { ready: false; problems: string[] };

/** Checks everything Protege needs, and reports every problem at once, each with how to fix it.
 *  Shared by the installer and createEngine, which reuses the config and key it loaded */
export async function checkReadiness(paths: ProtegePaths): Promise<Readiness> {
  const config = await loadConfig(paths.home);
  const apiKey = await loadApiKey(paths.home);

  const problems = [
    await checkHome(paths.home),
    config.ok ? null : config.problem,
    await checkDatabase(paths.home),
    await checkRuntime(paths.runtime),
    apiKey.ok ? null : apiKey.problem,
  ].filter((problem) => problem !== null);

  if (problems.length > 0 || !config.ok || !apiKey.ok) {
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
