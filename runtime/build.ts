import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { runtimePaths, RUNTIME_VERSION } from "../src/workspace/index.ts";

const PYTHON_VERSION = "3.13.12";
const RIPGREP_VERSION = "15.1.0";
/** ripgrep's release for each platform Protege runs on, and the SHA-256 of its archive. */
const RIPGREP_BUILDS: Record<string, { target: string; sha256: string }> = {
  "darwin-arm64": { target: "aarch64-apple-darwin", sha256: "378e973289176ca0c6054054ee7f631a065874a352bf43f0fa60ef079b6ba715" },
  "linux-arm64": { target: "aarch64-unknown-linux-gnu", sha256: "2b661c6ef508e902f388e9098d9c4c5aca72c87b55922d94abdba830b4dc885e" },
  "linux-x64": { target: "x86_64-unknown-linux-musl", sha256: "1c9297be4a084eea7ecaedf93eb03d058d6faae29bbc57ecdaf5063921491599" },
};
const runtime = resolve(import.meta.dirname, "../dist/runtime");

function installPackages(python: string): void {
  const requirements = join(import.meta.dirname, "requirements.txt");

  const packages = execFileSync(
    python,
    ["-I", "-B", "-c", "import sysconfig; print(sysconfig.get_path('purelib'))"],
    { encoding: "utf8" },
  ).trim();

  execFileSync(
    "uv",
    [
      "pip",
      "install",
      "--python", python,
      "--target", packages,
      "--only-binary", ":all:",
      "--no-config",
      "-r", requirements,
    ],
    { stdio: "inherit" },
  );
}

async function installRipgrep(temp: string): Promise<void> {
  const build = RIPGREP_BUILDS[`${process.platform}-${process.arch}`];

  if (!build) {
    throw new Error(`Ripgrep build supports ${Object.keys(RIPGREP_BUILDS).join(", ")}, not ${process.platform}-${process.arch}`);
  }

  const name = `ripgrep-${RIPGREP_VERSION}-${build.target}`;
  const url = `https://github.com/BurntSushi/ripgrep/releases/download/${RIPGREP_VERSION}/${name}.tar.gz`;

  const response = await fetch(url);

  if (!response.ok) {
    throw new Error(`Ripgrep download failed: ${response.status}`);
  }

  const archive = Buffer.from(await response.arrayBuffer());

  // Verify the downloaded archive before extracting it.
  const checksum = createHash("sha256").update(archive).digest("hex");

  if (checksum !== build.sha256) {
    throw new Error("Ripgrep checksum mismatch");
  }

  execFileSync("tar", ["-xzf", "-", "-C", temp, `${name}/rg`], {
    input: archive,
  });

  const { ripgrep } = runtimePaths(runtime);
  await mkdir(dirname(ripgrep), { recursive: true });
  await rename(join(temp, name, "rg"), ripgrep);

  console.log("Ripgrep installed");
}

function verifyRuntime(): void {
  const { python, ripgrep } = runtimePaths(runtime);

  const version = execFileSync(python, ["-I", "-B", "--version"], {
    encoding: "utf8",
  }).trim();

  if (version !== `Python ${PYTHON_VERSION}`) {
    throw new Error(`Unexpected Python version: ${version}`);
  }

  execFileSync(
    python,
    ["-I", "-B", "-c", "from PIL import Image; Image.new('RGB', (1, 1))"],
    { stdio: "inherit" },
  );

  const rgVersion = execFileSync(ripgrep, ["--version"], { encoding: "utf8" });
  if (rgVersion.split(/\s+/)[1] !== RIPGREP_VERSION) {
    throw new Error(`Unexpected ripgrep version: ${rgVersion.split("\n")[0]}`);
  }
}

async function buildRuntime(): Promise<void> {
  await mkdir(runtime, { recursive: true });
  // A failed rebuild must not leave a previous success marker behind.
  const versionFile = join(runtime, "version");
  await rm(versionFile, { force: true });
  const temp = await mkdtemp(join(runtime, "build-"));

  try {
    execFileSync(
      "uv",
      ["python", "install", PYTHON_VERSION, "--install-dir", temp, "--no-bin", "--no-config"],
      { stdio: "inherit" },
    );

    // Leave uv's version alias behind. It points to the temporary location.
    const entries = await readdir(temp, { withFileTypes: true });
    const python = entries.find(entry =>
      entry.isDirectory() && entry.name.startsWith("cpython-")
    );

    if (!python) {
      throw new Error("Python installation not found");
    }

    const executable = join(temp, python.name, "bin", "python3");

    installPackages(executable);

    await installRipgrep(temp);

    const helpers = join(runtime, "helpers");
    await rm(helpers, { recursive: true, force: true });
    await cp(join(import.meta.dirname, "helpers"), helpers, { recursive: true });

    const destination = join(runtime, "python");
    await rm(destination, { recursive: true, force: true });
    await rename(join(temp, python.name), destination);
    console.log("Python runtime built");
  } finally {
    await rm(temp, { recursive: true, force: true });
  }

  verifyRuntime();
  await writeFile(versionFile, RUNTIME_VERSION);
  console.log(`Runtime version ${RUNTIME_VERSION} verified`);
}

await buildRuntime();
