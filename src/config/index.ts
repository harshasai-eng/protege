import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseDocument } from "yaml";
import { z } from "zod";
import { parseEnv } from "node:util";

export type ProtegePaths = {
  app: string;
  runtime: string;
  home: string;
};

/** Development installs keep the app and runtime in the repo's .local directory; the home is the user's. */
export function developmentPaths(): ProtegePaths {
  const root = resolve(import.meta.dirname, "../../.local");
  return {
    app: join(root, "app"),
    runtime: join(root, "runtime"),
    home: homeFolder(),
  };
}

type LoadResult<T> =
  | { ok: true; value: T }
  | { ok: false; problem: string };

/** ~/.protege, or PROTEGE_HOME if set. No file access; api/ calls it once and passes it down */
export function homeFolder(): string {
  const home = process.env.PROTEGE_HOME;

  return home ? resolve(home) : join(homedir(), ".protege");
}

const ConfigSchema = z.strictObject({
  knowledge: z
    .strictObject({
      retrieval: z.enum(["off", "protege"]).default("off"),
    })
    .prefault({}),

  tools: z
    .strictObject({
      search: z.enum(["off", "protege"]).default("off"),
    })
    .prefault({}),
});

export type Config = z.infer<typeof ConfigSchema>;

/** Reads protege.yaml and applies defaults. A missing or empty file is valid. */
export async function loadConfig(home: string): Promise<LoadResult<Config>> {
  const path = join(home, "protege.yaml");
  let contents: string;

  try {
    contents = await readFile(path, "utf8");
  } catch (error) {
    if (isMissingFile(error)) {
      return { ok: true, value: ConfigSchema.parse({}) };
    }

    return {
      ok: false,
      problem: `Cannot read ${path}. Check file permissions.`,
    };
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

  return { ok: true, value: result.data };
}

/** Environment takes precedence over .env. Checks presence only. */
export async function loadApiKey(home: string): Promise<LoadResult<string>> {
  const key = process.env.PROTEGE_API_KEY?.trim();

  if (key) {
    return { ok: true, value: key };
  }

  const path = join(home, ".env");

  try {
    const contents = await readFile(path, "utf8");
    const fileKey = parseEnv(contents).PROTEGE_API_KEY?.trim();

    if (fileKey) {
      return { ok: true, value: fileKey };
    }
  } catch (error) {
    if (!isMissingFile(error)) {
      return {
        ok: false,
        problem: `Cannot read ${path}. Check file permissions.`,
      };
    }
  }

  return {
    ok: false,
    problem: `Set PROTEGE_API_KEY in your environment or in ${path}.`,
  };
}

function isMissingFile(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}
