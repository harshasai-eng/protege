/** A problem line if runtime/ is missing or the wrong version; none = fine. Only reads its version file */
export async function checkRuntime(home: string): Promise<string | null> { throw new Error("not built yet"); }

/** Installs runtime/ (into runtime.tmp/, tested, then renamed). Run under setup's lock. Safe to repeat */
export async function prepareRuntime(home: string): Promise<void> { throw new Error("not built yet"); }

/** Runs one command as a group, so cancelling stops all of it. Never throws: how it ended is in the result */
export async function runCommand(run: CommandOptions): Promise<CommandResult> { throw new Error("not built yet"); }

export type CommandOptions = {
  command: string;
  cwd: string;
  home: string;
  timeoutMs: number;
  signal: AbortSignal;
};

export type CommandResult = {
  output: string;
  exitCode: number | null;
  ended: "exited" | "timeout" | "cancelled";
};
