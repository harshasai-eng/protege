import { TextInput } from "@inkjs/ui";
import { Box, Text, useApp, useInput, useWindowSize } from "ink";
import { useEffect, useState } from "react";
import { ApiError, type Domain, type Engine, type Session, type SessionSummary } from "../api/index.ts";
import { sessionRows } from "./format.ts";
import { Picker } from "./picker.tsx";
import { Wordmark } from "./wordmark.tsx";

type Step =
  | { kind: "loading" }
  | { kind: "sessions"; sessions: SessionSummary[] }
  // back: whether Esc returns to the sessions (there are some)
  | { kind: "domains"; domains: Domain[]; back: boolean }
  | { kind: "naming"; domains: Domain[]; back: boolean }
  // Waiting for the session, which waits for MCP servers to start. Nothing to choose, so Enter can't open twice
  | { kind: "opening" };

const NEW = "new";

type WelcomeProps = {
  engine: Engine;
  workspaceId: string;
  animate: boolean;
  onOpen: (session: Session) => void;
};

/** The centered launch screen: the wordmark, then a session to resume or a domain for a new one. */
export function Welcome({ engine, workspaceId, animate, onOpen }: WelcomeProps) {
  const { exit } = useApp();
  const { columns, rows } = useWindowSize();
  const [step, setStep] = useState<Step>({ kind: "loading" });
  const [error, setError] = useState<string | null>(null);

  // Anything this screen can't explain ends Protege; main prints it.
  function fail(cause: unknown) {
    exit(cause instanceof Error ? cause : new Error(String(cause)));
  }

  async function showSessions() {
    const sessions = await engine.listSessions(workspaceId);

    if (sessions.length === 0) {
      await showDomains(false);
    } else {
      setStep({ kind: "sessions", sessions });
    }
  }

  async function showDomains(back: boolean) {
    setStep({ kind: "domains", domains: await engine.listDomains(), back });
  }

  async function resume(id: string) {
    setStep({ kind: "opening" });

    try {
      onOpen(await engine.resumeSession({ id, workspaceId }));
    } catch (cause) {
      // Open in another terminal, or finished since the list was made: show why and list again.
      if (!(cause instanceof ApiError && (cause.code === "in_use" || cause.code === "not_found"))) throw cause;
      setError(cause.message);
      await showSessions();
    }
  }

  async function start(domain: string) {
    setStep({ kind: "opening" });
    onOpen(await engine.createSession({ domain, workspaceId, kind: "interactive" }));
  }

  async function create(name: string) {
    try {
      await start((await engine.createDomain(name)).name);
    } catch (cause) {
      if (!(cause instanceof ApiError && cause.code === "invalid_name")) throw cause;
      setError(cause.message);
    }
  }

  // Runs one step of the flow, clearing the last error first.
  function act(action: () => Promise<void>) {
    setError(null);
    action().catch(fail);
  }

  useEffect(() => act(showSessions), []);

  useInput((input, key) => {
    // Nothing is held yet, so Ctrl-C leaves at once.
    if (key.ctrl && input === "c") exit();
    if (key.escape && step.kind === "naming") {
      setError(null);
      setStep({ kind: "domains", domains: step.domains, back: step.back });
    }
  });

  return (
    <Box flexDirection="column" alignItems="center" justifyContent="center" width={columns} height={Math.max(rows - 1, 1)}>
      <Wordmark columns={columns} animate={animate} />
      <Box marginTop={1}>
        <Text>Learns how you work, then does it with you</Text>
      </Box>
      {step.kind !== "loading" && (
        <Box flexDirection="column" marginTop={2} width={Math.min(70, columns - 4)}>
          {stepView(step)}
          {error !== null && <Text color="yellow">{error}</Text>}
        </Box>
      )}
    </Box>
  );

  function stepView(step: Exclude<Step, { kind: "loading" }>) {
    switch (step.kind) {
      case "sessions":
        return (
          <>
            <Text dimColor>Open sessions here</Text>
            <Picker
              key="sessions"
              rows={[{ key: NEW, label: "New session" }, ...sessionRows(step.sessions, columns)]}
              onSelect={(key) => act(() => (key === NEW ? showDomains(true) : resume(key)))}
            />
            <Hint text="↑↓ choose · enter open · ctrl-c quit" />
          </>
        );

      case "domains":
        return (
          <>
            <Text dimColor>Choose a domain</Text>
            <Picker
              key="domains"
              rows={[{ key: NEW, label: "New domain" }, ...step.domains.map(({ name }) => ({ key: `domain:${name}`, label: name }))]}
              // The most recent domain, so reusing one (and what Protege learned there) is the easy path.
              initial={step.domains.length > 0 ? 1 : 0}
              onSelect={(key) =>
                key === NEW
                  ? setStep({ kind: "naming", domains: step.domains, back: step.back })
                  : act(() => start(key.slice("domain:".length)))
              }
              onBack={step.back ? () => act(showSessions) : undefined}
            />
            <Hint text={step.back ? "↑↓ choose · enter select · esc back" : "↑↓ choose · enter select · ctrl-c quit"} />
          </>
        );

      case "opening":
        return <Text dimColor>Opening session…</Text>;

      case "naming":
        return (
          <>
            <Text dimColor>Name the new domain</Text>
            <Box>
              <Text color="cyan">› </Text>
              <TextInput
                placeholder="Finance, Hiring, Customer support…"
                onSubmit={(name) => {
                  if (name.trim() !== "") act(() => create(name));
                }}
              />
            </Box>
            <Hint text="enter create · esc back" />
          </>
        );
    }
  }
}

function Hint({ text }: { text: string }) {
  return (
    <Box marginTop={1}>
      <Text dimColor>{text}</Text>
    </Box>
  );
}
