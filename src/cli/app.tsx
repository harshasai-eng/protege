import { useState } from "react";
import type { Engine, Session } from "../api/index.ts";
import { Chat } from "./chat.tsx";
import { homeRelative } from "./format.ts";
import { Welcome } from "./welcome.tsx";

/** The welcome screen until a session opens, then the chat. The welcome screen is live, so switching erases it. */
export function App({ engine, workspaceId, animate, band }: { engine: Engine; workspaceId: string; animate: boolean; band?: string }) {
  const [session, setSession] = useState<Session | null>(null);

  return session === null ? (
    <Welcome engine={engine} workspaceId={workspaceId} animate={animate} onOpen={setSession} />
  ) : (
    <Chat session={session} folder={homeRelative(workspaceId)} band={band} />
  );
}
