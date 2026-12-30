import {
  InsufficientScopeError,
  SdkHttpError,
  StreamableHTTPClientTransport,
  UnauthorizedError,
  type FetchLike,
} from "@modelcontextprotocol/client";
import { MAX_MESSAGE_BYTES, type Link } from "./link.ts";

const NEWLINE = 0x0a;

/** A remote server. token's value is sent as its bearer token; env is the variable it came from */
export type RemoteServerStart = { kind: "remote"; name: string; url: string; token: { env: string; value: string } | null };

/** Speaks to the server at url over Streamable HTTP. The SDK sends the token on every request, and follows a
 *  redirect only to the same origin, so it never reaches another site. Closing aborts what's in flight; the
 *  session isn't ended with a DELETE, and the server lets it lapse */
export function remoteLink(server: RemoteServerStart): Link {
  const token = server.token;
  let broken: string | null = null;

  // A message over the limit stops the server, as a local one's does: closing fails every call waiting on it at
  // once, where an error in a streamed response alone would leave its call waiting for the timeout.
  const capped = cappedFetch(() => {
    broken ??= `it sent a message over ${MAX_MESSAGE_BYTES / 1024 / 1024} MB`;
    void transport.close();
  });
  const transport = new StreamableHTTPClientTransport(new URL(server.url), {
    fetch: capped,
    ...(token ? { authProvider: { token: async () => token.value } } : {}),
  });

  return {
    transport,
    failure: (error) => broken ?? requestFailure(error, transport, token?.env),
    stoppedReason: () => (broken ? `stopped (${broken})` : null),
  };
}

/** fetch, with each message in a body counted, as pi and Codex count theirs: past MAX_MESSAGE_BYTES, onOver is
 *  called and the body fails. A blank line ends an event in a stream, so the count starts again there; a JSON
 *  answer has none and is counted whole. Events ending in \r\n\r\n are counted together, a rare server's loss.
 *  Anything but a success passes as it came, for the SDK's own checks. */
function cappedFetch(onOver: () => void): FetchLike {
  return async (url, init) => {
    const response = await fetch(url, init);
    if (!response.ok || !response.body) return response;

    let bytes = 0;
    let last = 0;
    const body = response.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          for (let index = 0; index < chunk.length; index++) {
            const byte = chunk[index]!;
            bytes = byte === NEWLINE && last === NEWLINE ? 0 : bytes + 1;
            last = byte;
            if (bytes > MAX_MESSAGE_BYTES) {
              onOver();
              controller.error(new Error("Message over the limit"));
              return;
            }
          }
          controller.enqueue(chunk);
        },
      }),
    );
    return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
  };
}

/** Why a request failed, in plain words. Never the server's reply, which may be a whole page */
function requestFailure(error: unknown, transport: StreamableHTTPClientTransport, tokenEnv: string | undefined): string {
  if (refusedAuth(error)) {
    return tokenEnv ? `it refused the token in ${tokenEnv}` : "it needs authorization, and Protege supports only a token in bearer_token_env";
  }

  // Once the server has given a session, a 404 means it has forgotten it; before, the url is wrong. The SDK keeps
  // sending the old session, so every later call gets this too.
  if (error instanceof SdkHttpError && error.status === 404 && transport.sessionId !== undefined) {
    return "it no longer knows this session. Restart Protege to reconnect.";
  }

  if (error instanceof SdkHttpError) return `it answered HTTP ${error.status}`;

  // fetch's own message is only "fetch failed"; the cause says what, such as ENOTFOUND.
  const message = error instanceof Error ? error.message : String(error);
  const cause = error instanceof Error && error.cause instanceof Error ? error.cause.message : "";
  return cause ? `${message} (${cause})` : message;
}

/** The SDK reports a refusal as its own errors when it holds a token, and as a 401 or 403 when it doesn't */
function refusedAuth(error: unknown): boolean {
  return (
    error instanceof UnauthorizedError ||
    error instanceof InsufficientScopeError ||
    (error instanceof SdkHttpError && (error.status === 401 || error.status === 403))
  );
}
