import { TextInput } from "@inkjs/ui";
import { Box, Static, Text, useApp, useInput, useWindowSize } from "ink";
import { useEffect, useReducer, useState } from "react";
import { ApiError, type Mode, type Session, type SessionOutcome, type Task, type UserAnswer } from "../api/index.ts";
import { chatReducer, openChat } from "./chat-state.ts";
import { fitFolder, modeColor, modeName, nextMode } from "./format.ts";
import { FinishPrompt, RequestPrompt } from "./prompts.tsx";
import { Spinner } from "./spinner.tsx";
import { CALL_INDENT, EntryView, isSpaced } from "./transcript.tsx";

/** How long "Press Ctrl-C again to exit" waits for the second press. */
export const EXIT_WARNING_MS = 2000;

/** The conversation: finished entries in scrollback, and below them what's live, the input and the footer.
 *  band: the color behind your messages, or none */
export function Chat({ session, folder, band }: { session: Session; folder: string; band?: string }) {
  const { exit } = useApp();
  const { columns } = useWindowSize();
  const [state, dispatch] = useReducer(chatReducer, undefined, () => openChat(session.info));
  const [draft, setDraft] = useState("");
  // The input owns its text; remounting it (a new key) is how we set or clear it.
  const [inputKey, setInputKey] = useState(0);
  const [finishing, setFinishing] = useState(false);
  const [warning, setWarning] = useState(false);

  function fail(cause: unknown) {
    exit(cause instanceof Error ? cause : new Error(String(cause)));
  }

  function setInput(text: string) {
    setDraft(text);
    setInputKey((key) => key + 1);
  }

  async function send(text: string) {
    dispatch({ type: "started", at: Date.now() });

    try {
      await session.run(text, (event) => dispatch({ type: "event", event }));
    } catch (cause) {
      // Refused before it started (too long, busy): say why and give the text back.
      if (!(cause instanceof ApiError)) return fail(cause);
      dispatch({ type: "notice", text: cause.message });
      setInput(text);
    } finally {
      dispatch({ type: "ended" });
    }
  }

  function submit(value: string) {
    const text = value.trim();
    const word = text.split(/\s+/)[0] ?? "";

    if (/^\/[a-zA-Z]+$/.test(word)) {
      setInput("");
      return command(word, text);
    }

    // While a run goes, Enter waits: the draft stays for when it ends.
    if (text === "" || state.run) return;

    setInput("");
    void send(text);
  }

  function command(word: string, text: string) {
    if (word === "/exit") return exit();

    if (word === "/finish") {
      if (state.run) dispatch({ type: "notice", text: "Finish after the run ends" });
      else setFinishing(true);
      return;
    }

    dispatch({ type: "you", text });
    dispatch({
      type: "notice",
      text: word === "/mode" ? "Unknown command: /mode. Use shift+tab to change the mode." : `Unknown command: ${word}`,
    });
  }

  function stop() {
    dispatch({ type: "stopping" });
    session.cancel().catch(fail);
  }

  function answer(answer: UserAnswer) {
    const waiting = state.request;
    if (waiting === null) return;
    dispatch({ type: "answered" });
    session.respond(waiting.callItemId, answer).catch(fail);
  }

  async function finish(outcome: SessionOutcome, note: string) {
    try {
      await session.finish(outcome, note === "" ? undefined : note);
      exit();
    } catch (cause) {
      // Nothing run yet, or a note that's too long: the session stays open.
      if (!(cause instanceof ApiError)) return fail(cause);
      setFinishing(false);
      dispatch({ type: "notice", text: cause.message });
    }
  }

  useInput((input, key) => {
    if (key.ctrl && input === "c") {
      // During a run: stop it; pressed again while it stops, leave (resume repairs the run).
      if (state.run) return state.run.stopping ? exit() : stop();
      return warning ? exit() : setWarning(true);
    }

    if (key.ctrl && input === "d" && draft === "" && !state.run && !finishing) return exit();
    // Esc in a prompt answers the prompt; otherwise it stops the run.
    if (key.escape && state.run && !state.run.stopping && !state.request) return stop();

    if (key.shift && key.tab) {
      const mode = nextMode(state.mode);
      dispatch({ type: "mode", mode });
      session.setMode(mode).catch(fail);
    }
  });

  useEffect(() => {
    if (!warning) return;
    const timer = setTimeout(() => setWarning(false), EXIT_WARNING_MS);
    return () => clearTimeout(timer);
  }, [warning]);

  const unfinished = state.tasks.some(({ status }) => status !== "completed");
  const showInput = state.request === null && !finishing;
  // Whatever sits above the input keeps a blank line between them.
  const aboveInput = showInput && (state.calls.length > 0 || unfinished || state.run !== null);

  return (
    <>
      <Static items={state.entries}>
        {(entry, index) => (
          <EntryView key={entry.key} entry={entry} spaced={isSpaced(state.entries, index)} folder={folder} columns={columns} band={band} />
        )}
      </Static>
      <Box flexDirection="column" marginTop={1} marginBottom={aboveInput ? 1 : 0} rowGap={1}>
        {state.calls.length > 0 && (
          <Box flexDirection="column" paddingLeft={CALL_INDENT}>
            {state.calls.map((call) => (
              <Text key={call.id}>
                <Text color="cyan">● </Text>
                {call.title}
              </Text>
            ))}
          </Box>
        )}
        {unfinished && <Tasks tasks={state.tasks} />}
        {state.run && state.request === null && (
          <Spinner activity={state.run.activity} stopping={state.run.stopping} startedAt={state.run.startedAt} />
        )}
        {state.request && <RequestPrompt key={state.request.callItemId} request={state.request.request} onAnswer={answer} />}
        {finishing && <FinishPrompt onFinish={(outcome, note) => void finish(outcome, note)} onCancel={() => setFinishing(false)} />}
      </Box>
      {showInput && (
        <>
          <Rule columns={columns} />
          <Box>
            <Text color="cyan">› </Text>
            <TextInput key={inputKey} defaultValue={draft} placeholder="Tell Protege what to work on" onChange={setDraft} onSubmit={submit} />
          </Box>
        </>
      )}
      <Rule columns={columns} />
      <Footer mode={state.mode} domain={session.info.domain} folder={folder} warning={warning} columns={columns} />
    </>
  );
}

const MODE_HINT = " · shift+tab to change";
const COMMANDS = " · /finish · /exit";
const FOOTER_GAP = 2;
/** A domain cut shorter than this says too little to be worth the commands beside it. */
const DOMAIN_MIN_COLUMNS = 12;

/** The mode, or the Ctrl-C warning, on the left; the domain, the folder and the commands on the right. This is the
 *  only place the chat says where it's working. Short of room, the folder is cut and then goes, then the domain is cut, then the
 *  commands go. */
export function Footer(props: { mode: Mode; domain: string; folder: string; warning: boolean; columns: number }) {
  const { mode, domain, warning, columns } = props;
  const color = modeColor(mode);
  // Measured with the longest mode, so changing modes doesn't change the folder.
  const room = columns - `Auto mode${MODE_HINT}`.length - FOOTER_GAP;
  const folder = fitFolder(props.folder, room - `${domain} · ${COMMANDS}`.length);
  const commands = room - COMMANDS.length >= Math.min(domain.length, DOMAIN_MIN_COLUMNS);

  return (
    <Box width={columns} justifyContent="space-between" columnGap={FOOTER_GAP}>
      <Box flexShrink={0}>
        {warning ? (
          <Text color="yellow">Press Ctrl-C again to exit</Text>
        ) : (
          <Text>
            <Text color={color} bold={color !== undefined} dimColor={color === undefined}>
              {modeName(mode)} mode
            </Text>
            <Text dimColor>{MODE_HINT}</Text>
          </Text>
        )}
      </Box>
      <Box>
        <Text wrap="truncate-end">{domain}</Text>
        <Box flexShrink={0}>
          <Text>
            {folder !== null && ` · ${folder}`}
            {commands && <Text dimColor>{COMMANDS}</Text>}
          </Text>
        </Box>
      </Box>
    </Box>
  );
}

function Tasks({ tasks }: { tasks: Task[] }) {
  return (
    <Box flexDirection="column">
      {tasks.map(({ task, status }, index) =>
        status === "completed" ? (
          <Text key={index}>
            <Text color="green">✓ </Text>
            <Text dimColor>{task}</Text>
          </Text>
        ) : status === "in_progress" ? (
          <Text key={index}>
            <Text color="cyan">◐ </Text>
            <Text bold>{task}</Text>
          </Text>
        ) : (
          <Text key={index} dimColor>
            ○ {task}
          </Text>
        ),
      )}
    </Box>
  );
}

function Rule({ columns }: { columns: number }) {
  return <Text color="gray">{"─".repeat(Math.max(columns, 1))}</Text>;
}
