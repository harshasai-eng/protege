import type { Transport } from "@modelcontextprotocol/client";

/** The most of one message from a server Protege holds, as the SDK allows a local one by default. Past it, the
 *  server is stopped: the rest of what it sends can't be trusted once part of a message is lost. */
export const MAX_MESSAGE_BYTES = 10 * 1024 * 1024;

/** How Protege is linked to one server: the parts that differ between a local and a remote one, made by
 *  localLink or remoteLink */
export type Link = {
  /** Given to the client to connect; its close() stops a local server, or stops talking to a remote one */
  transport: Transport;
  /** Why a start or a call failed, in plain words. Read before the transport is closed */
  failure(error: unknown): string;
  /** Why its tools no longer work ("stopped (…)"), or null while they do. Read live */
  stoppedReason?(): string | null;
  /** Local only: the last lines it wrote to stderr, for the user; read after closing, so they're all there */
  stderrTail?(): string;
};
