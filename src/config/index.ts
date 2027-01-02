import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { isMap, isNode, isScalar, parseDocument, type Document } from "yaml";
import { z } from "zod";
import { isMissingFile, writeIfMissing } from "./env.ts";

export { loadApiKey, loadEnvValues, loadServerEnv, prepareApiKeyFile } from "./env.ts";

export type ProtegePaths = {
  app: string;
  runtime: string;
  home: string;
};

/** Where this copy of Protege runs from. In a bundle, marked by bundle.json beside its dist/, the app is that folder
 *  and the runtime sits beside it; anywhere else it's the repo, with both in .local/. The home is the user's either
 *  way. The runtime is never inside the app: macOS keeps a folder denied within one that's allowed, as the workspace
 *  is when it holds the install. */
export function installPaths(root = resolve(import.meta.dirname, "../..")): ProtegePaths {
  if (!existsSync(join(root, "bundle.json"))) {
    return developmentPaths();
  }

  return { app: root, runtime: resolve(root, "../runtime"), home: homeFolder() };
}

/** Development installs keep the app and runtime in the repo's .local directory; the home is the user's. */
export function developmentPaths(): ProtegePaths {
  const root = resolve(import.meta.dirname, "../../.local");
  return {
    app: join(root, "app"),
    runtime: join(root, "runtime"),
    home: homeFolder(),
  };
}

export type LoadResult<T> =
  | { ok: true; value: T }
  | { ok: false; problem: string };

/** ~/.protege, or PROTEGE_HOME if set. No file access; api/ calls it once and passes it down */
export function homeFolder(): string {
  const home = process.env.PROTEGE_HOME;

  return home ? resolve(home) : join(homedir(), ".protege");
}

const ConfigSchema = z.strictObject({
  /** Which model provider Protege uses; its key is read from that provider's usual variable */
  provider: z.enum(["openai", "anthropic"]).default("openai"),
  /** on: a run starts by finding what Protege has learned that the task needs */
  knowledge: z.enum(["off", "on"]).default("off"),
  /** on: the model finds the MCP tools a task needs with search_tools, rather than being offered the first that fit */
  tool_search: z.enum(["off", "on"]).default("off"),
  /** How Protege answers the yes/no questions knowledge and tool search ask: with the provider's cheapest
   *  model, or OpenAI's Decisions API, which needs provider openai */
  classifier: z.enum(["model", "decisions"]).default("model"),
  /** Checked one server at a time by readMcpServers, so a mistake leaves out only that server */
  mcp_servers: z.unknown().optional(),
});

const VariableName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "Expected a variable name");

/** A local server: one Protege runs, spoken to over stdio. Strict, so a misspelled setting is caught rather than
 *  ignored, as is a setting that belongs to the other kind */
const LocalServerSchema = z
  .strictObject({
    command: z.string().min(1),
    args: z.array(z.string()).default([]),
    env: z.array(VariableName).default([]),
  })
  .transform((server) => ({ kind: "local" as const, ...server }));

/** A remote server, reached over Streamable HTTP. bearer_token_env names the variable whose value is sent as its
 *  token */
const RemoteServerSchema = z
  .strictObject({
    url: z.url(),
    bearer_token_env: VariableName.optional(),
  })
  .transform((server) => ({ kind: "remote" as const, ...server }));

/** A server to start. kind comes from its fields, not from the file. Its variables' values are looked up when it
 *  starts: env's for a local one, the token's for a remote one */
export type McpServerConfig = { name: string } & z.infer<typeof LocalServerSchema | typeof RemoteServerSchema>;

/** The file's settings, with mcp_servers read into the two lists below */
export type Config = Omit<z.infer<typeof ConfigSchema>, "mcp_servers"> & {
  /** The servers whose entries are valid, in the order the file lists them */
  mcpServers: McpServerConfig[];
  /** One line for each server left out for a mistake in its entry, for the user */
  mcpProblems: string[];
};

/** Reads protege.yaml and applies defaults. A missing or empty file is valid. A mistake in one MCP server's entry
 *  leaves out that server, with a problem saying why; any other mistake makes the whole file invalid */
export async function loadConfig(home: string): Promise<LoadResult<Config>> {
  const path = join(home, "protege.yaml");
  let contents: string;

  try {
    contents = await readFile(path, "utf8");
  } catch (error) {
    if (!isMissingFile(error)) {
      return {
        ok: false,
        problem: `Cannot read ${path}. Check file permissions.`,
      };
    }

    // Read as an empty file, so the schema gives every default.
    contents = "";
  }

  const document = parseDocument(contents);

  if (document.errors.length > 0) {
    return {
      ok: false,
      problem: `Invalid YAML in ${path}: ${document.errors[0]!.message}`,
    };
  }

  const data: unknown = document.contents === null ? {} : document.toJS();
  const result = ConfigSchema.safeParse(data);

  if (!result.success) {
    const issue = result.error.issues[0]!;
    const setting = issue.path.join(".");

    return {
      ok: false,
      problem: `Invalid ${setting || "configuration"} in ${path}: ${issue.message}`,
    };
  }

  const { mcp_servers, ...settings } = result.data;

  // Each setting is checked alone above; this one depends on another.
  if (settings.classifier === "decisions" && settings.provider !== "openai") {
    return { ok: false, problem: `Invalid classifier in ${path}: decisions needs provider: openai` };
  }

  return { ok: true, value: { ...settings, ...readMcpServers(document) } };
}

/** Reads mcp_servers from the parsed document rather than a plain object, whose integer-like keys ("2") would
 *  come first whatever their place in the file. Names are kept as written; the catalog cleans them */
function readMcpServers(document: Document): Pick<Config, "mcpServers" | "mcpProblems"> {
  const node = document.get("mcp_servers", true);

  // Not there, or `mcp_servers:` with nothing under it.
  if (node === undefined || (isScalar(node) && node.value === null)) {
    return { mcpServers: [], mcpProblems: [] };
  }

  if (!isMap(node)) {
    return { mcpServers: [], mcpProblems: ["mcp_servers should list servers by name, so no MCP servers were read"] };
  }

  const mcpServers: McpServerConfig[] = [];
  const mcpProblems: string[] = [];

  for (const pair of node.items) {
    const name = isScalar(pair.key) && pair.key.value !== null ? String(pair.key.value) : "";

    if (name === "") {
      mcpProblems.push("An MCP server needs a name, so one entry was left out");
      continue;
    }

    const raw: unknown = isNode(pair.value) ? pair.value.toJS(document) : pair.value;
    // A url makes it remote, as in Codex; anything else is checked as local, which says command is missing.
    const remote = typeof raw === "object" && raw !== null && "url" in raw;
    const entry = remote ? RemoteServerSchema.safeParse(raw) : LocalServerSchema.safeParse(raw);

    if (!entry.success) {
      // A misspelled setting also leaves a required one missing; name the misspelling, the actual mistake.
      const issue = entry.error.issues.find((found) => found.code === "unrecognized_keys") ?? entry.error.issues[0]!;
      const where = issue.path.length > 0 ? `${issue.path.join(".")}: ` : "";
      mcpProblems.push(`MCP server ${name} didn't start: ${where}${issue.message}`);
      continue;
    }

    mcpServers.push({ name, ...entry.data });
  }

  return { mcpServers, mcpProblems };
}

const CONFIG_TEMPLATE = `# Protege settings. Restart protege after changing them.
provider: openai   # openai or anthropic: which model provider Protege uses
knowledge: off     # off or on: use what Protege has learned about the task
tool_search: off   # off or on: the model searches for the MCP tools it needs
classifier: model  # model or decisions (openai only): how Protege answers yes/no questions
`;

/** Creates the home's protege.yaml with every setting at its default, to see and change.
 *  Never touches one that exists */
export async function prepareConfigFile(home: string): Promise<void> {
  await writeIfMissing(join(home, "protege.yaml"), CONFIG_TEMPLATE, 0o600);
}

