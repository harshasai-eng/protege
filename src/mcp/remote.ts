import { InsufficientScopeError, SdkHttpError, StreamableHTTPClientTransport, UnauthorizedError } from "@modelcontextprotocol/client";
import type { Link } from "./link.ts";

/** A remote server. token's value is sent as its bearer token; env is the variable it came from */
export type RemoteServerStart = { kind: "remote"; name: string; url: string; token: { env: string; value: string } | null };

/** Speaks to the server at url over Streamable HTTP. The SDK sends the token on every request, and follows a
 *  redirect only to the same origin, so it never reaches another site. Closing aborts what's in flight; the
 *  session isn't ended with a DELETE, and the server lets it lapse */
export function remoteLink(server: RemoteServerStart): Link {
  const token = server.token;
  const transport = new StreamableHTTPClientTransport(
    new URL(server.url),
    token ? { authProvider: { token: async () => token.value } } : {},
  );

  return { transport, failure: (error) => requestFailure(error, transport, token?.env) };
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
