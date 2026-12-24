import { spawn, type ChildProcess } from "node:child_process";
import { ReadBuffer, serializeMessage, type JSONRPCMessage, type Transport } from "@modelcontextprotocol/client";
import { getDefaultEnvironment } from "@modelcontextprotocol/client/stdio";
import { stopGroup } from "../utils/index.ts";
import type { Link } from "./link.ts";

/** How much of a server's stderr is kept, and how many of its last lines the user is shown: the end is where a
 *  server usually says why it failed. The first line kept may have lost its start. */
const STDERR_TAIL_CHARS = 1_000;
const STDERR_TAIL_LINES = 3;

/** The most of one message the ReadBuffer holds before it throws, as the SDK allows by default. */
const MAX_MESSAGE_BYTES = 10 * 1024 * 1024;

/** A local server. env holds the values of its variables, already looked up; it gets them on top of the SDK's
 *  safe defaults (HOME, LOGNAME, PATH, SHELL, TERM, USER), so nothing else of Protege's reaches it */
export type LocalServerStart = { kind: "local"; name: string; command: string; args: string[]; env: Record<string, string> };

type Command = Omit<LocalServerStart, "kind" | "name">;

/** Runs the server's command and speaks to it over its stdin and stdout. */
export function localLink(server: LocalServerStart): Link {
  const transport = new StdioTransport({ command: server.command, args: server.args, env: { ...getDefaultEnvironment(), ...server.env } });

  return {
    transport,
    failure: (error) => failure(error, transport, server.command),
    stoppedReason: () => (transport.stopped ? `stopped${transport.broken ? ` (${transport.broken.message})` : ""}` : null),
    stderrTail: () => transport.stderrTail,
  };
}

/** Why a start or a call failed, in plain words for the two common causes of a failed start. A call to a server
 *  that has stopped is told by stoppedReason first. */
function failure(error: unknown, transport: StdioTransport, command: string): string {
  // A server the transport stopped for its output says why better than the closed connection it caused.
  if (transport.broken) return transport.broken.message;

  if (error instanceof Error && "code" in error && error.code === "ENOENT") {
    return `${command} wasn't found. Check that it's installed and on your PATH.`;
  }

  // The SDK's own words for this are "Connection closed".
  if (transport.exited) return "it exited before answering";

  return errorMessage(error);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** One server spoken to over its stdin and stdout. It runs in a process group of its own, as run_command's
 *  commands do, so stopping it also stops what it started, such as the real server behind npx. Its stderr is
 *  read as it arrives, so a chatty server never blocks writing to it, and only the tail is kept */
class StdioTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;

  readonly #command: Command;
  readonly #buffer = new ReadBuffer({ maxBufferSize: MAX_MESSAGE_BYTES });
  #child: ChildProcess | undefined;
  /** Settles on the child's close: it has exited and nothing holds its output any more */
  #closed: Promise<void> = Promise.resolve();
  #stderr = "";
  #stopping: Promise<void> | undefined;
  #broken: Error | undefined;
  #exited = false;

  constructor(command: Command) {
    this.#command = command;
  }

  /** The last few non-blank lines the server wrote to stderr. */
  get stderrTail(): string {
    return this.#stderr
      .split("\n")
      .map((line) => line.trimEnd())
      .filter((line) => line !== "")
      .slice(-STDERR_TAIL_LINES)
      .join("\n");
  }

  /** Why the transport stopped the server itself, if it did: its output could no longer be trusted. */
  get broken(): Error | undefined {
    return this.#broken;
  }

  /** True once the server's process has ended, whether by itself or because it was stopped. */
  get exited(): boolean {
    return this.#exited;
  }

  /** True once the server has exited or is being stopped: nothing more can be sent to it. */
  get stopped(): boolean {
    return this.#exited || this.#stopping !== undefined;
  }

  start(): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.#stopping) {
        reject(new Error("Closed before it started"));
        return;
      }

      const child = spawn(this.#command.command, this.#command.args, {
        detached: true,
        env: this.#command.env,
        stdio: ["pipe", "pipe", "pipe"],
      });
      this.#child = child;
      this.#closed = new Promise((resolve) => child.once("close", () => resolve()));

      child.once("spawn", () => resolve());
      child.once("close", () => {
        this.#exited = true;
        this.onclose?.();
      });

      child.on("error", (error) => {
        reject(error);
        this.onerror?.(error);
      });

      child.stdout.on("data", (chunk: Buffer) => {
        // Nothing more is read from a server whose output can't be trusted, while it's being stopped.
        if (this.#broken) return;

        // A throw here would be uncaught and end Protege, so a message too big to hold stops the server instead:
        // the rest of the stream can't be trusted after part of a message is lost.
        try {
          this.#buffer.append(chunk);
        } catch {
          this.#break(new Error(`it sent a message over ${MAX_MESSAGE_BYTES / 1024 / 1024} MB`));
          return;
        }

        this.#readMessages();
      });

      child.stdout.on("error", (error) => this.#break(error));

      child.stderr.on("data", (chunk: Buffer) => {
        this.#stderr = (this.#stderr + chunk.toString("utf8")).slice(-STDERR_TAIL_CHARS);
      });

      // A server that has exited can't be written to; its close says so.
      child.stdin.on("error", () => {});
    });
  }

  send(message: JSONRPCMessage): Promise<void> {
    const stdin = this.#child?.stdin;

    if (!stdin || this.#stopping) {
      return Promise.reject(new Error("Not connected"));
    }

    return new Promise((resolve) => {
      if (stdin.write(serializeMessage(message))) resolve();
      else stdin.once("drain", resolve);
    });
  }

  /** Stops the server's whole process group, as run_command's are stopped: waits until it has closed, or until
   *  it has been sent SIGKILL. Safe to call more than once. */
  close(): Promise<void> {
    const pid = this.#child?.pid;
    // A server that has already closed has nothing left to stop, and its group id may belong to someone else.
    this.#stopping ??= pid === undefined || this.#exited ? Promise.resolve() : stopGroup(pid, this.#closed);
    return this.#stopping;
  }

  #break(error: Error): void {
    this.#broken ??= error;
    this.onerror?.(error);
    void this.close().catch(() => {});
  }

  #readMessages(): void {
    while (true) {
      try {
        const message = this.#buffer.readMessage();
        if (message === null) return;
        this.onmessage?.(message);
      } catch (error) {
        this.onerror?.(error instanceof Error ? error : new Error(String(error)));
      }
    }
  }
}
