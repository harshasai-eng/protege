import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { checkReadiness } from "../src/api/index.ts";
import { developmentPaths, prepareApiKeyFile, prepareConfigFile } from "../src/config/index.ts";
import { prepareDatabase, prepareHome } from "../src/storage/index.ts";
import { installRuntime } from "./runtime.ts";

const distribution = resolve(import.meta.dirname, "../dist");

async function install(): Promise<void> {
  const paths = developmentPaths();
  await mkdir(paths.app, { recursive: true });
  await prepareHome(paths.home);
  await prepareApiKeyFile(paths.home);
  await prepareConfigFile(paths.home);
  await prepareDatabase(paths.home);

  await installRuntime(join(distribution, "runtime"), paths.runtime);

  // What's left is for the user to fix, such as setting the API key.
  const readiness = await checkReadiness(paths);

  if (readiness.ready) {
    console.log(`Installation complete. Protege keeps its data in ${paths.home}`);
  } else {
    const problems = readiness.problems.map((problem) => `- ${problem}`).join("\n");
    console.log(`Installation complete, but Protege isn't ready yet:\n${problems}`);
  }
}

await install();
