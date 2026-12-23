import { TextInput } from "@inkjs/ui";
import { Box, Text, useApp, useInput, useWindowSize } from "ink";
import { useEffect, useState } from "react";
import { ApiError, type Domain, type Engine, type Session, type SessionSummary } from "../api/index.ts";
import { homeRelative, sessionRows } from "./format.ts";
import { ListPicker } from "./list-picker.tsx";
import { Wordmark, WORDMARK_MIN_COLUMNS } from "./wordmark.tsx";

type Step =
  | { kind: "loading" }
  | { kind: "sessions"; sessions: SessionSummary[] }
  // back: whether Esc returns to the sessions (there are some)
  | { kind: "domains"; domains: Domain[]; back: boolean }
  | { kind: "naming"; domains: Domain[]; back: boolean }
  // Waiting for the session, which waits for MCP servers to start. Nothing to choose, so Enter can't open twice
  | { kind: "opening" };

const NEW = "new";

/** Below this many rows the wordmark is plain letters, leaving the room to the list. */
const WORDMARK_MIN_ROWS = 22;
const LIST_ROWS = 8;

/** How many list rows fit: up to 8. Ink clears the whole window when the live area fills it, so this screen
 *  always stays at least a row shorter. */
export function listSize(rows: number, plain: boolean): number {
  // The spare row, and everything but the list: the wordmark, tagline, heading, "New", more lines, hint, an error and the gaps.
  const taken = plain ? 14 : 18;
  return Math.max(1, Math.min(LIST_ROWS, rows - taken));
}

type WelcomeProps = {
  engine: Engine;
  workspaceId: string;
  animate: boolean;
  onOpen: (session: Session) => void;
};

/** The launch screen, printed below the shell prompt: the wordmark, then a session to resume or a domain for a new one. */
export function Welcome({ engine, workspaceId, animate, onOpen }: WelcomeProps) {
  const { exit } = useApp();
  const { columns, rows } = useWindowSize();
  const [step, setStep] = useState<Step>({ kind: "loading" });
  const [error, setError] = useState<string | null>(null);

  const plain = columns < WORDMARK_MIN_COLUMNS || rows < WORDMARK_MIN_ROWS;
  const size = listSize(rows, plain);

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
    const domains = await engine.listDomains();
    setStep({ kind: domains.length === 0 ? "naming" : "domains", domains, back });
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
    if (key.escape && step.kind === "naming" && step.domains.length > 0) {
      setError(null);
      setStep({ kind: "domains", domains: step.domains, back: step.back });
    }
  });

  return (
    <Box flexDirection="column" marginTop={1}>
      <Wordmark plain={plain} animate={animate} />
      <Box marginTop={1}>
        <Text>Learns how you work, then does it with you</Text>
      </Box>
      {step.kind !== "loading" && (
        <Box flexDirection="column" marginTop={2}>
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
          <ListPicker
            key="sessions"
            heading={
              <>
                <Text dimColor>Open sessions in </Text>
                {homeRelative(workspaceId)}
              </>
            }
            pinned={{ key: NEW, label: "New session" }}
            rows={sessionRows(step.sessions, columns)}
            noun="sessions"
            size={size}
            action="open"
            onSelect={(key) => act(() => (key === NEW ? showDomains(true) : resume(key)))}
          />
        );

      case "domains":
        return (
          <ListPicker
            key="domains"
            heading={<Text dimColor>Choose a domain for this session</Text>}
            pinned={{ key: NEW, label: "New domain" }}
            rows={step.domains.map(({ name }) => ({ key: `domain:${name}`, label: name, search: name }))}
            noun="domains"
            // The most recent domain, so reusing one (and what Protege learned there) is the easy path.
            startOnList
            size={size}
            action="select"
            onSelect={(key) =>
              key === NEW
                ? setStep({ kind: "naming", domains: step.domains, back: step.back })
                : act(() => start(key.slice("domain:".length)))
            }
            onBack={step.back ? () => act(showSessions) : undefined}
          />
        );

      case "opening":
        return <Text dimColor>Opening session…</Text>;

      case "naming":
        return (
          <>
            {step.domains.length === 0 ? (
              <Box flexDirection="column" marginBottom={1}>
                <Text bold>Name your first domain</Text>
                <Text dimColor>A domain is an area of work. Protege learns each one separately.</Text>
              </Box>
            ) : (
              <Text dimColor>Name the new domain</Text>
            )}
            <Box>
              <Text color="cyan">› </Text>
              <TextInput
                placeholder="Finance, Hiring, Customer support…"
                onSubmit={(name) => {
                  if (name.trim() !== "") act(() => create(name));
                }}
              />
            </Box>
            <Hint text={`enter create · ${step.domains.length === 0 ? "ctrl-c quit" : "esc back"}`} />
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
