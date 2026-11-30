import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { describe, expect, it } from "vitest";

// The architecture's rules (spec, Architecture), checked by reading every source
// file's imports. Tests are left out: they may reach inside a service

const root = join(import.meta.dirname, "..");

// Calls point down: CLI → API → engine → infrastructure; types/ sits below all
const mayImport: Record<string, string[]> = {
  cli: ["cli", "api", "config", "types"],
  api: ["api", "engine", "storage", "provider", "shell", "config", "types"],
  engine: ["engine", "storage", "provider", "shell", "config", "types"],
  storage: ["storage", "config", "types"],
  provider: ["provider", "config", "types"],
  shell: ["shell", "config", "types"],
  config: ["config", "types"],
  types: ["types"],
};

// Packages only one part may import
const onlyIn: Record<string, string> = {
  "node:child_process": "shell",
  child_process: "shell",
  openai: "provider",
};

interface Source {
  path: string; // from the repo root, with / on every platform
  text: string;
}

/** Every source file, tests left out */
async function sources(): Promise<Source[]> {
  const list: Source[] = [];
  for (const part of Object.keys(mayImport)) {
    const entries = await readdir(join(root, part), { recursive: true }).catch(() => [] as string[]);
    for (const entry of entries) {
      const path = posix(join(part, entry));
      if (!path.endsWith(".ts") || path.split("/").includes("test")) continue;
      list.push({ path, text: await readFile(join(root, path), "utf8") });
    }
  }
  return list;
}

/** What a file imports: relative ones resolved to repo paths, packages by name */
function importsOf(file: Source) {
  const specs = [...file.text.matchAll(/(?:from|import)\s*\(?\s*"([^"]+)"/g)].map((m) => m[1]!);
  return {
    local: specs.filter((s) => s.startsWith(".")).map((s) => ({ spec: s, path: posix(relative(root, resolve(root, dirname(file.path), s))) })),
    packages: specs.filter((s) => !s.startsWith(".")),
  };
}

const posix = (path: string) => path.split(sep).join("/");

/** The innermost folder holding the path that has an index.ts: a service */
function serviceOf(path: string): string | undefined {
  const parts = path.split("/");
  for (let i = parts.length - 1; i > 0; i--) {
    const folder = parts.slice(0, i).join("/");
    if (existsSync(join(root, folder, "index.ts"))) return folder;
  }
  return undefined;
}

describe("the codebase", () => {
  it("only imports downward, between layers", async () => {
    for (const file of await sources()) {
      const layer = file.path.split("/")[0]!;
      for (const { spec, path } of importsOf(file).local) {
        expect(mayImport[layer], `${file.path} imports ${spec}`).toContain(path.split("/")[0]);
      }
    }
  });

  it("uses a service only through its index.ts", async () => {
    for (const file of await sources()) {
      for (const { spec, path } of importsOf(file).local) {
        const service = serviceOf(path);
        if (!service || file.path.startsWith(`${service}/`)) continue; // not a service, or its own
        expect(path, `${file.path} imports ${spec}, inside ${service}/`).toBe(`${service}/index.ts`);
      }
    }
  });

  it("starts transactions only in storage/db.ts", async () => {
    for (const file of await sources()) {
      if (file.path === "storage/db.ts") continue;
      expect(file.text, file.path).not.toMatch(/\.transaction\(|\bBEGIN\b/);
    }
  });

  it("starts processes only in shell/, and uses openai only in provider/", async () => {
    for (const file of await sources()) {
      for (const name of importsOf(file).packages) {
        const owner = onlyIn[name] ?? onlyIn[name.split("/")[0]!];
        if (owner) expect(file.path.split("/")[0], `${file.path} imports ${name}`).toBe(owner);
      }
    }
  });
});