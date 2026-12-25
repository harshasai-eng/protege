import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, cp, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// Assembles a self-contained Protege for this machine's platform: its own Node, the compiled code, production
// dependencies and the runtime. Run `npm run build:runtime` first.

const NODE_VERSION = "26.15.0";
/** Node's release for each platform Protege runs on, and the SHA-256 of its archive, from nodejs.org's SHASUMS256. */
const NODE_BUILDS: Record<string, string> = {
  "darwin-arm64": "6de622de10ad1bd66a25d6d5d9cef09aafc9b9985a79e83dfa0d52f0c93be406",
  "linux-arm64": "7fee839b2ac4e5f1ed4cf56c2e484b317e9ca8e06b7829fa10ba465a98251e67",
  "linux-x64": "a531f5c08156828506cb0db029ef0ed4c4411482a2961763bcb1408ff2dbc0c0",
};

const repo = resolve(import.meta.dirname, "..");
const dist = join(repo, "dist");

/** Only the node binary and its licence: the bundle needs no npm. */
async function installNode(temp: string, app: string, platform: string, sha256: string): Promise<void> {
  const name = `node-v${NODE_VERSION}-${platform}`;
  const response = await fetch(`https://nodejs.org/dist/v${NODE_VERSION}/${name}.tar.gz`);

  if (!response.ok) {
    throw new Error(`Node download failed: ${response.status}`);
  }

  const archive = Buffer.from(await response.arrayBuffer());

  if (createHash("sha256").update(archive).digest("hex") !== sha256) {
    throw new Error("Node checksum mismatch");
  }

  execFileSync("tar", ["-xzf", "-", "-C", temp, `${name}/bin/node`, `${name}/LICENSE`], { input: archive });
  await mkdir(join(app, "node", "bin"), { recursive: true });
  await rename(join(temp, name, "bin", "node"), join(app, "node", "bin", "node"));
  await rename(join(temp, name, "LICENSE"), join(app, "node", "LICENSE"));
}

async function buildBundle(): Promise<void> {
  const platform = `${process.platform}-${process.arch}`;
  const sha256 = NODE_BUILDS[platform];

  if (!sha256) {
    throw new Error(`Bundles are built for ${Object.keys(NODE_BUILDS).join(", ")}, not ${platform}`);
  }

  const { version } = JSON.parse(await readFile(join(repo, "package.json"), "utf8")) as { version: string };
  const temp = await mkdtemp(join(tmpdir(), "protege-bundle-"));
  const root = join(temp, "protege");
  // The code, its Node and dependencies, which commands may not see; the runtime goes beside it, which they read.
  const app = join(root, "app");

  try {
    // Compiled straight into the bundle, so nothing stale in dist/ ships. tsc copies only TypeScript.
    execFileSync("npx", ["tsc", "-p", "tsconfig.build.json", "--outDir", join(app, "dist")], { cwd: repo, stdio: "inherit" });
    await cp(join(repo, "src", "storage", "migrations"), join(app, "dist", "storage", "migrations"), { recursive: true });
    // Python links its executables to each other, so links stay links.
    await cp(join(dist, "runtime"), join(root, "runtime"), { recursive: true, verbatimSymlinks: true });

    for (const file of ["package.json", "package-lock.json"]) {
      await cp(join(repo, file), join(app, file));
    }

    execFileSync("npm", ["ci", "--omit=dev", "--no-audit", "--no-fund"], { cwd: app, stdio: "inherit" });
    await installNode(temp, app, platform, sha256);

    await mkdir(join(root, "bin"));
    await cp(join(import.meta.dirname, "protege"), join(root, "bin", "protege"));
    await chmod(join(root, "bin", "protege"), 0o755);
    // What tells installPaths() this is a bundle, and install.sh which version it is.
    await writeFile(join(app, "bundle.json"), `${JSON.stringify({ version, platform }, null, 2)}\n`);

    const archive = `protege-${platform}.tar.gz`;
    execFileSync("tar", ["-czf", join(dist, archive), "-C", temp, "protege"]);
    console.log(`Bundle dist/${archive} built for Protege ${version}`);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

await buildBundle();
