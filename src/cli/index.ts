#!/usr/bin/env node
import { createInterface } from "node:readline/promises";
import { ApiError, createEngine, type Engine, type Session, type UserAnswer, type UserRequest } from "../api/index.ts";
import {
  dim,
  modeName,
  parseApproval,
  parseMode,
  parseOutcome,
  parsePlanAnswer,
  parseQuestionAnswer,
  pickDomain,
  pickSession,
  renderDomains,
  renderEvent,
  renderHistory,
  renderSessions,
  warn,
} from "./render.ts";

// Readiness comes first, so its problems print even when there's no terminal to read from.
const engine = await startEngine();
const terminal = createInterface({ input: process.stdin, output: process.stdout });

// Ctrl-D, /exit, or the terminal going away: let go of the session (stopping any run), then end.
terminal.on("close", () => {
  void engine.disconnect().finally(() => process.exit(0));
});

// A refusal the engine explains, such as a busy database, ends Protege with its message instead of a stack trace.
await chat().catch((error: unknown) => {
  if (!(error instanceof ApiError)) throw error;
  console.error(warn(error.message));
  process.exit(1);
});

/** The engine, or the readiness problems and exit code 1. */
async function startEngine(): Promise<Engine> {
  try {
    return await createEngine();
  } catch (error) {
    if (error instanceof ApiError && error.code === "not_ready") {
      const problems = error.message.split("\n").map((problem) => `- ${problem}`);
      console.error(["Protege isn't ready:", ...problems].join("\n"));
      process.exit(1);
    }
    throw error;
  }
}

/** Resumes or starts a session in this folder, and runs each message until you leave. */
async function chat(): Promise<void> {
  const workspaceId = process.cwd();
  const session = await openSession(workspaceId);
  const { domain, mode } = session.info;
  console.log(dim(`${domain} · ${workspaceId} · ${modeName(mode)} mode. /mode ask|plan|auto to switch, /finish to wrap up, /exit to leave.`));

  // Whether a run is going, whether it's been asked to stop, and the question it's waiting on.
  let running = false;
  let cancelling = false;
  let question: AbortController | null = null;

  terminal.on("SIGINT", () => {
    // At the prompt, or a second Ctrl-C while a run stops: leave. Resume will repair an unfinished run.
    if (!running || cancelling) {
      process.exit(running ? 130 : 0);
    }

    cancelling = true;
    question?.abort();
    console.log(dim("Cancelling…"));
    void session.cancel();
  });

  /** Asks the user in the terminal and answers the run's request; Ctrl-C drops the question. */
  async function answer(callItemId: number, request: UserRequest): Promise<void> {
    const controller = new AbortController();
    question = controller;

    try {
      await session.respond(callItemId, await ask(request, controller.signal));
    } catch (error) {
      if (!controller.signal.aborted) {
        console.log(warn(`Couldn't answer: ${error instanceof Error ? error.message : String(error)}`));
      }
    } finally {
      question = null;
    }
  }

  /** Asks how it went and for a note, then finishes the session for good. false = it stays open. */
  async function finish(): Promise<boolean> {
    const never = new AbortController().signal;
    const outcome = await askUntil("This finishes the session for good. How did it go? 1 it worked, 2 it didn't, Enter to keep it open: ", parseOutcome, never);

    if (outcome === "back") {
      return false;
    }

    const note = await terminal.question("Anything to note for next time? (Enter to skip): ");

    try {
      await session.finish(outcome, note);
      console.log("Finished.");
      return true;
    } catch (error) {
      // Nothing run yet, or a note that's too long: the session stays open.
      if (!(error instanceof ApiError)) throw error;
      console.log(warn(error.message));
      return false;
    }
  }

  for (;;) {
    const line = (await terminal.question("> ")).trim();

    if (line === "") {
      continue;
    }

    if (line === "/exit") {
      break;
    }

    if (line === "/finish") {
      if (await finish()) {
        break;
      }
      continue;
    }

    if (line.startsWith("/mode")) {
      const mode = parseMode(line.slice("/mode".length));

      if (mode === null) {
        console.log("Use /mode ask, /mode plan or /mode auto.");
      } else {
        await session.setMode(mode);
        console.log(`Mode: ${modeName(mode)}`);
      }
      continue;
    }

    running = true;

    try {
      await session.run(line, (event) => {
        if (event.kind === "request") {
          void answer(event.callItemId, event.request);
          return;
        }

        const text = renderEvent(event);

        if (text !== null) {
          console.log(text);
        }
      });
    } catch (error) {
      // Refused before it started: too long, busy, or a run already going.
      if (!(error instanceof ApiError)) throw error;
      console.log(warn(error.message));
    } finally {
      running = false;
      cancelling = false;
    }
  }

  terminal.close();
}

/** Offers this folder's open sessions to resume; with none, or on Enter, starts a new one. */
async function openSession(workspaceId: string): Promise<Session> {
  const open = await engine.listSessions(workspaceId);

  if (open.length > 0) {
    console.log(renderSessions(open));

    for (;;) {
      const choice = pickSession(await terminal.question("Session (number, or Enter for a new one): "), open);

      if (choice === null) {
        continue;
      }

      if (choice === "new") {
        break;
      }

      try {
        const session = await engine.resumeSession({ id: choice.resume, workspaceId });
        const history = renderHistory(session.info.items);

        if (history !== null) {
          console.log(history);
        }

        return session;
      } catch (error) {
        // Open in another terminal, or finished since the list was made: pick again.
        if (!(error instanceof ApiError && (error.code === "in_use" || error.code === "not_found"))) throw error;
        console.log(warn(error.message));
      }
    }
  }

  const domain = await chooseDomain();
  return engine.createSession({ domain, workspaceId, kind: "interactive" });
}

/** Lists the domains and takes a number or a name; a new name creates that domain. */
async function chooseDomain(): Promise<string> {
  const domains = await engine.listDomains();

  if (domains.length > 0) {
    console.log(renderDomains(domains));
  }

  for (;;) {
    const input = await terminal.question(domains.length > 0 ? "Domain (number, or a new name): " : "Name a domain to start: ");
    const choice = pickDomain(input, domains);

    if (choice === null) {
      continue;
    }

    if (!choice.create) {
      return choice.name;
    }

    try {
      return (await engine.createDomain(choice.name)).name;
    } catch (error) {
      if (!(error instanceof ApiError && error.code === "invalid_name")) throw error;
      console.log(warn(error.message));
    }
  }
}

/** One request, asked until the input makes sense. */
async function ask(request: UserRequest, signal: AbortSignal): Promise<UserAnswer> {
  switch (request.kind) {
    case "approval":
      console.log(warn(request.title));
      if (request.detail !== undefined) console.log(dim(request.detail));
      return askUntil("Allow? y/n, or type what to do instead: ", parseApproval, signal);

    case "questions": {
      const answers: string[] = [];

      for (const { question, options } of request.questions) {
        console.log([question, ...options.map((option, index) => `  ${index + 1}  ${option}`)].join("\n"));
        answers.push(await askUntil("Answer (a number, or your own words): ", (input) => parseQuestionAnswer(input, options), signal));
      }

      return { kind: "questions", answers };
    }

    case "plan":
      return askUntil("1 carry it out in Ask mode, 2 in Auto mode, or type feedback: ", parsePlanAnswer, signal);
  }
}

async function askUntil<T>(prompt: string, parse: (input: string) => T | null, signal: AbortSignal): Promise<T> {
  for (;;) {
    const parsed = parse(await terminal.question(prompt, { signal }));

    if (parsed !== null) {
      return parsed;
    }
  }
}