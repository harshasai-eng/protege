import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { developmentPaths } from "../src/config/index.ts";
import { installRuntime } from "./runtime.ts";

const distribution = resolve(import.meta.dirname, "../dist");

async function install(): Promise<void> {
  const paths = developmentPaths();
  await mkdir(paths.app, { recursive: true });
  await mkdir(paths.home, { recursive: true, mode: 0o700 });

  await installRuntime(join(distribution, "runtime"), paths.runtime);

  console.log("Installation complete");
}

await install();
