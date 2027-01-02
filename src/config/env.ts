import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseEnv } from "node:util";
import type { Config, LoadResult, McpServerConfig } from "./index.ts";

/** The variable each provider's key is read from: the name its own tools use. */
const API_KEY_VARIABLES = { openai: "OPENAI_API_KEY", anthropic: "ANTHROPIC_API_KEY" } as const;

/** The .env the installer leaves for the user's key. The values are empty, so they read as no key until filled in. */
const API_KEY_TEMPLATE = `# The API key for the provider in protege.yaml. Fill in the one you use.
# OpenAI, from platform.openai.com → API keys
OPENAI_API_KEY=
# Anthropic, from the Claude Console → API keys
ANTHROPIC_API_KEY=
`;

/** Creates the home's .env with an empty key, private to the user. Never touches one that exists */
export async function prepareApiKeyFile(home: string): Promise<void> {
  await writeIfMissing(join(home, ".env"), API_KEY_TEMPLATE, 0o600);
}

export async function writeIfMissing(path: string, contents: string, mode: number): Promise<void> {
  try {
    await writeFile(path, contents, { flag: "wx", mode });
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) {
      throw error;
    }
  }
}

/** The provider's key. Environment takes precedence over .env. Checks presence only. */
export async function loadApiKey(home: string, provider: Config["provider"]): Promise<LoadResult<string>> {
  const variable = API_KEY_VARIABLES[provider];
  const values = await loadEnvValues(home, [variable]);

  if (!values.ok) {
    return values;
  }

  const key = values.value.get(variable);

  if (key) {
    return { ok: true, value: key };
  }

  return {
    ok: false,
    problem: `No API key yet. Put yours in ${join(home, ".env")} after ${variable}=, or set ${variable} in your environment.`,
  };
}

/** The values of a server's variables, or, for the user, why it didn't start: a variable isn't set, or the
 *  .env can't be read. Looked up as the API key is */
export async function loadServerEnv(home: string, server: McpServerConfig): Promise<LoadResult<Record<string, string>>> {
  const names = server.kind === "local" ? server.env : server.bearer_token_env ? [server.bearer_token_env] : [];
  const values = await loadEnvValues(home, names);

  if (!values.ok) {
    return { ok: false, problem: `MCP server ${server.name} didn't start: ${values.problem}` };
  }

  // Naming the first is enough: setting it leads to the next.
  const unset = names.find((name) => !values.value.has(name));

  if (unset) {
    return {
      ok: false,
      problem: `MCP server ${server.name} didn't start: ${unset} isn't set. Put it in ${join(home, ".env")} after ${unset}=, or set it in your environment.`,
    };
  }

  return { ok: true, value: Object.fromEntries(values.value) };
}

/** The values of the named variables that are set: the environment first, then the home's .env. A blank value
 *  counts as unset, and an unset name is left out. The .env is read only when the environment lacks a name */
export async function loadEnvValues(home: string, names: string[]): Promise<LoadResult<Map<string, string>>> {
  const values = new Map<string, string>();

  for (const name of names) {
    const value = present(process.env, name);
    if (value) values.set(name, value);
  }

  if (values.size === new Set(names).size) {
    return { ok: true, value: values };
  }

  const path = join(home, ".env");
  let file: Record<string, string | undefined> = {};

  try {
    file = parseEnv(await readFile(path, "utf8"));
  } catch (error) {
    if (!isMissingFile(error)) {
      return {
        ok: false,
        problem: `Cannot read ${path}. Check file permissions.`,
      };
    }
  }

  for (const name of names) {
    const value = present(file, name);
    if (value && !values.has(name)) values.set(name, value);
  }

  return { ok: true, value: values };
}

/** A variable's trimmed value, or none when it's unset or blank. Own keys only, so a name like __proto__ or
 *  constructor reads nothing inherited from the object */
function present(variables: Record<string, string | undefined>, name: string): string | undefined {
  const value = Object.hasOwn(variables, name) ? variables[name] : undefined;
  const trimmed = typeof value === "string" ? value.trim() : "";
  return trimmed ? trimmed : undefined;
}

export function isMissingFile(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}
