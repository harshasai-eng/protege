import { render } from "ink";
import { styleText } from "node:util";
import { ApiError, createEngine, type Engine } from "../api/index.ts";
import { App } from "./app.tsx";
import { messageBand } from "./background.ts";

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
