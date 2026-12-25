import { render } from "ink";
import { styleText } from "node:util";
import { ApiError, createEngine, setUp, type Engine } from "../api/index.ts";
import { App } from "./app.tsx";
import { messageBand } from "./background.ts";
import { parseWorkerArgs, runWorker, WORKER_USAGE } from "./worker.ts";

const [command, ...rest] = process.argv.slice(2);

if (command === "setup" && rest.length === 0) {
  const readiness = await setUp();
  const problems = readiness.ready ? [] : readiness.problems.map((problem) => `- ${problem}`);
  console.log(readiness.ready ? "Protege is ready." : ["Protege isn't ready yet:", ...problems].join("\n"));
  // 1 is Node's own code for a crash, so install.sh can tell "not ready" from "didn't run".
  process.exit(readiness.ready ? 0 : 3);
}

if (command === "worker") {
  const args = parseWorkerArgs(rest);
  if (!args) {
    console.error(WORKER_USAGE);
    process.exit(2);
  }

  const worker = await startEngine();
  // Ctrl-C and a scheduler's SIGTERM both cancel the run, which then saves its end; a second signal quits.
  const stop = new AbortController();
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => stop.abort());
  const output = { progress: (line: string) => console.error(line), reply: (text: string) => console.log(text) };
  let code = 1;

  try {
    code = await runWorker(worker, args, process.cwd(), output, stop.signal);
  } catch (error) {
    // As in the chat: a refusal the engine explains ends the worker with its message.
    if (!(error instanceof ApiError)) {
      await worker.disconnect();
      throw error;
    }
    console.error(styleText("yellow", error.message));
  }

  await worker.disconnect();
  // Exiting drops what's still queued for a pipe, so wait until the reply has been handed over.
  await new Promise<void>((resolve) => process.stdout.write("", () => resolve()));
  process.exit(code);
}

if (command !== undefined) {
  console.error(`Usage: protege [setup]\n       ${WORKER_USAGE.replace("Usage: ", "")}`);
  process.exit(2);
}

// Readiness comes first, as plain text, so its problems print even without a terminal.
const engine = await startEngine();

if (!process.stdin.isTTY) {
  console.error("Protege needs an interactive terminal.");
  await engine.disconnect();
  process.exit(1);
}

const band = await messageBand(process.stdin, process.stdout);

const app = render(<App engine={engine} workspaceId={process.cwd()} animate={process.stdout.isTTY === true} band={band} />, {
  exitOnCtrlC: false,
});

try {
  await app.waitUntilExit();
} catch (error) {
  // A refusal the engine explains, such as a busy database, ends Protege with its message.
  await engine.disconnect();
  if (!(error instanceof ApiError)) throw error;
  console.error(styleText("yellow", error.message));
  process.exit(1);
}

// Leaving lets go of the session (stopping any run), so it can be resumed.
await engine.disconnect();
process.exit(0);

/** The engine, or the readiness problems and exit code 1. */
async function startEngine(): Promise<Engine> {
  try {
    return await createEngine();
  } catch (error) {
    if (error instanceof ApiError && error.code === "not_ready") {
      const problems = error.message.split("\n").map((problem) => `- ${problem}`);
      console.error(["Protege isn't ready:", ...problems].join("\n"));
      process.exit(1);
    }
    throw error;
  }
}
