import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { parseSync, Visitor } from "oxc-parser";
import { expect, test } from "vitest";

const allowedImports: Record<string, string[]> = {
  protocol: [],
  utils: [],

  config: [],
  workspace: ["config", "utils"],
  storage: ["protocol"],
  provider: ["protocol", "storage"],

  mcp: ["protocol", "utils"],
  prompts: ["protocol"],
  knowledge: ["protocol", "storage", "prompts"],
  context: ["protocol", "storage", "provider", "prompts"],
  tools: ["protocol", "storage", "prompts", "workspace", "mcp", "utils"],

  session: [
    "protocol",
    "config",
    "workspace",
    "storage",
    "provider",
    "context",
    "knowledge",
    "tools",
    "prompts",
    "utils",
  ],

  api: ["protocol", "config", "storage", "provider", "workspace", "knowledge", "tools", "session", "mcp", "context"],

  cli: ["api"],
};

// MCP servers are the one kind of process workspace doesn't own: the user starts them, outside the sandbox.
const dependencyOwners: Record<string, string[]> = {
  "node:child_process": ["workspace", "mcp"],
  "node:sqlite": ["storage"],
  "drizzle-orm": ["storage"],
  "openai": ["provider"],
  "@anthropic-ai/sdk": ["provider"],
  "@modelcontextprotocol/client": ["mcp"],
  "@modelcontextprotocol/server": ["mcp"],
  "@anthropic-ai/sandbox-runtime": ["workspace"],
  "ink": ["cli"],
  "@inkjs/ui": ["cli"],
  "react": ["cli"],
  "marked": ["cli"],
  "marked-terminal": ["cli"],
  "tsx": ["cli"],
};

const src = import.meta.dirname;

function readImports(file: string): string[] {
  const source = readFileSync(join(src, file), "utf8");
  const result = parseSync(file, source);

  if (result.errors.length > 0) {
    throw new Error(`Could not parse ${file}: ${result.errors[0]?.message}`);
  }

  const imports: string[] = [];

  const visitor = new Visitor({
    ImportDeclaration(node) {
      imports.push(node.source.value);
    },

    ExportNamedDeclaration(node) {
      if (node.source) imports.push(node.source.value);
    },

    ExportAllDeclaration(node) {
      imports.push(node.source.value);
    },

    ImportExpression(node) {
      if (node.source.type === "Literal" && typeof node.source.value === "string") {
        imports.push(node.source.value);
      }
    },
  });

  visitor.visit(result.program);

  return imports;
}

const sourceFiles = readdirSync(src, { recursive: true, encoding: "utf8" })
  .filter(file => file.endsWith(".ts") || file.endsWith(".tsx"))
  .filter(file => !file.endsWith(".test.ts") && !file.endsWith(".test.tsx"))
  .map(file => ({
    file,
    module: file.split(sep)[0]!,
    imports: readImports(file),
  }));

function resolveImport(file: string, specifier: string): string {
  const directory = dirname(join(src, file));
  const destination = resolve(directory, specifier);

  return relative(src, destination);
}

function ownersOf(specifier: string): string[] | undefined {
  for (const [dependency, owners] of Object.entries(dependencyOwners)) {
    if (
      specifier === dependency ||
      specifier === dependency.replace("node:", "") ||
      specifier.startsWith(`${dependency}/`)
    ) {
      return owners;
    }
  }

  return undefined;
}

type ModuleImport = {
  sourceFile: string;
  sourceModule: string;
  specifier: string;
  targetFile: string;
  targetModule: string;
};

function collectModuleImports(): ModuleImport[] {
  const result: ModuleImport[] = [];

  for (const { file, module, imports } of sourceFiles) {
    for (const specifier of imports) {
      if (!specifier.startsWith(".")) continue;

      const targetFile = resolveImport(file, specifier);
      const targetModule = targetFile.split(sep)[0]!;

      if (targetModule === module) continue;

      result.push({
        sourceFile: file,
        sourceModule: module,
        specifier,
        targetFile,
        targetModule,
      });
    }
  }

  return result;
}

const moduleImports = collectModuleImports();

function checkForCycles(module: string, path: string[]): void {
  if (path.includes(module)) {
    throw new Error(
      `Circular dependency: ${[...path, module].join(" → ")}`
    );
  }

  const dependencies = allowedImports[module];

  if (!dependencies) {
    throw new Error(`Unknown module: ${module}`);
  }

  for (const dependency of dependencies) {
    checkForCycles(dependency, [...path, module]);
  }
}

test("modules only import allowed modules", () => {
  for (const { module } of sourceFiles) {
    expect(allowedImports, `Unknown module: ${module}`)
      .toHaveProperty(module);
  }

  for (const { sourceFile, sourceModule, specifier, targetModule } of moduleImports) {
    expect(
      allowedImports[sourceModule],
      `${sourceFile} cannot import ${specifier}`
    ).toContain(targetModule);
  }
});

test("modules are accessed through their index.ts", () => {
  for (const { sourceFile, targetFile, targetModule } of moduleImports) {
    expect(
      targetFile,
      `${sourceFile} must access ${targetModule} through its index.ts`
    ).toBe(join(targetModule, "index.ts"));
  }
});

test("restricted dependencies stay with their owners", () => {
  for (const { file, module, imports } of sourceFiles) {
    for (const specifier of imports) {
      if (specifier.startsWith(".")) continue;

      const owners = ownersOf(specifier);

      if (!owners) continue;

      expect(
        owners,
        `${file} cannot import ${specifier}. Only ${owners.join(" and ")} may use it.`
      ).toContain(module);
    }
  }
});

test("module dependencies contain no cycles", () => {
  for (const module of Object.keys(allowedImports)) {
    checkForCycles(module, []);
  }
});
