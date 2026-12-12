// shell/index.ts: running commands, and Protege's Python runtime
//
// The only folder that starts processes. The runtime functions follow storage's check/prepare pattern:
// a check gives back a problem line or none; prepare fixes it during setup.
//
// Contents:
//   1. The runtime: checkRuntime(), prepareRuntime()
//   2. Running a command: runCommand()

// ── 1. The runtime ──

/** A problem line if runtime/ is missing or the wrong version; none = fine. Only reads its version file */
export async function checkRuntime(home: string): Promise<string | null> { throw new Error("not built yet"); }

/** Installs runtime/ (into runtime.tmp/, tested, then renamed). Run under setup's lock. Safe to repeat */
export async function prepareRuntime(home: string): Promise<void> { throw new Error("not built yet"); }


// ── 2. Running a command ──

/** Runs one command as a group, so cancelling stops all of it. Never throws: how it ended is in the result */
export async function runCommand(run: CommandRun): Promise<CommandResult> { throw new Error("not built yet"); }

export type CommandRun = {
  command: string;
  cwd: string;
  home: string;        // so the runtime's Python is on the PATH
  timeoutMs: number;   // the tool's own time limit
  signal: AbortSignal; // the run's cancel
};

export type CommandResult = {
  output: string;                            // what it printed, standard output and errors together, in order
  exitCode: number | null;                   // none = it didn't exit on its own
  ended: "exited" | "timeout" | "cancelled"; // output so far is kept in every case
};