import { render } from "ink-testing-library";
import { useEffect, type ReactNode } from "react";
import { afterEach, expect, test, vi } from "vitest";
import { ApiError, type RunEvent, type Session, type SessionInfo } from "../api/index.ts";
import { Chat, EXIT_WARNING_MS, Footer } from "./chat.tsx";
import { TAGLINE } from "./header.tsx";
import { keys, press, settle } from "./keys.ts";

afterEach(() => {
  vi.useRealTimers();
});

/** A session whose run waits for the test to send events and end it. */
function fakeSession(info: Partial<SessionInfo> = {}) {
  let onEvent: (event: RunEvent) => void = () => {};
  let end: () => void = () => {};

  const session = {
    info: { id: "s1", domain: "Finance", mode: "ask", tasks: [], items: [], notices: [], ...info },
    run: vi.fn((_message: string, listener: (event: RunEvent) => void) => {
      onEvent = listener;
      return new Promise<void>((resolve) => {
        end = resolve;
      });
    }),
    cancel: vi.fn(async () => {}),
    setMode: vi.fn(async () => {}),
    respond: vi.fn(async () => {}),
    finish: vi.fn(async () => {}),
    release: vi.fn(async () => {}),
  } satisfies Session;

  return {
    session,
    emit: async (...events: RunEvent[]) => {
      await settle(() => {
        for (const event of events) onEvent(event);
      });
    },
    end: async () => {
      await settle(() => {
        onEvent({ kind: "run_result", endReason: "completed" });
        end();
      });
    },
  };
}

/** Reports when Ink unmounts the app, which is what exiting does. */
function Watch({ onUnmount, children }: { onUnmount: () => void; children: ReactNode }) {
  useEffect(() => onUnmount, []);
  return children;
}

async function chat(fake: ReturnType<typeof fakeSession>, band?: string) {
  const exited = vi.fn();
  let screen!: ReturnType<typeof render>;
  await settle(() => {
    screen = render(
      <Watch onUnmount={exited}>
        <Chat session={fake.session} folder="~/books" band={band} />
      </Watch>,
    );
  });

  return { ...screen, exited, press: (...sequence: string[]) => press(screen.stdin, ...sequence), screenText: () => screen.frames.join("\n") };
}

test("a resumed session shows the header, its last run with the earlier count, and unfinished tasks", async () => {
  const fake = fakeSession({
    items: [
      { id: 1, kind: "user", text: "First" },
      { id: 2, kind: "user", text: "Draft the entries" },
      { id: 3, kind: "assistant", text: "Drafted two of three." },
    ],
    tasks: [
      { task: "Draft the invoice entries", status: "completed" },
      { task: "Resolve the transfer", status: "pending" },
    ],
  });
  const { screenText, lastFrame } = await chat(fake);

  expect(screenText()).toContain(TAGLINE);
  // The folder ends the header; then the same two blank lines as on the welcome screen.
  expect(screenText()).toMatch(/~\/books\n\s*\n\s*\n\(1 earlier message\)/);
  expect(lastFrame()).toContain("Finance · ~/books");
  expect(screenText()).toContain("(1 earlier message)");
  expect(screenText()).toContain("› Draft the entries");
  expect(screenText()).toContain("Drafted two of three.");
  expect(lastFrame()).toContain("○ Resolve the transfer");
  expect(lastFrame()).toContain("Ask mode · shift+tab to change");
});

test("on a band your message has no ›", async () => {
  const { screenText } = await chat(fakeSession({ items: [{ id: 1, kind: "user", text: "Draft the entries" }] }), "ansi256(236)");

  expect(screenText()).toMatch(/^ Draft the entries/m);
  expect(screenText()).not.toContain("› Draft the entries");
});

test("a message runs; a tool call waits as ●, then prints ✓ with two lines of output", async () => {
  const fake = fakeSession();
  const { lastFrame, press, screenText } = await chat(fake);

  await press("Close March", keys.enter);
  expect(fake.session.run).toHaveBeenCalledWith("Close March", expect.any(Function));

  await fake.emit(
    { kind: "item", item: { id: 1, kind: "user", text: "Close March" } },
    { kind: "item", item: { id: 2, kind: "tool_call", tool: "run_command", title: "Run reconcile.py" } },
  );
  expect(lastFrame()).toMatch(/^  ● Run reconcile\.py/m);
  expect(lastFrame()).toContain("Working…");

  await fake.emit({ kind: "item", item: { id: 3, kind: "tool_output", callItemId: 2, output: "Matched 212\n3 unmatched\nDone" } });
  expect(lastFrame()).not.toContain("●");
  expect(screenText()).toMatch(/^  ✓ Run reconcile\.py/m);
  expect(screenText()).toContain("3 unmatched … more");
  expect(screenText()).not.toContain("Done");

  await fake.end();
  expect(lastFrame()).not.toContain("Working…");
});

test("recalled knowledge shows its first lines, and added tools show by name", async () => {
  const fake = fakeSession();
  const { press, screenText } = await chat(fake);

  await press("Go", keys.enter);
  await fake.emit(
    { kind: "item", item: { id: 2, kind: "knowledge", text: "Lesson one\nLesson two\nLesson three" } },
    { kind: "item", item: { id: 3, kind: "added_tools", tools: ["read_invoice", "post_journal"] } },
  );

  expect(screenText()).toMatch(/^  ◆ Learned from past work\n      Lesson one\n      Lesson two … more/m);
  expect(screenText()).not.toContain("Lesson three");
  expect(screenText()).toMatch(/^  ◆ Added 2 tools\n      read_invoice, post_journal/m);
});

test("many added tools fill two lines at most, without splitting a name", async () => {
  const fake = fakeSession();
  const { press, screenText } = await chat(fake);
  const tools = Array.from({ length: 40 }, (_, n) => `mcp__github__tool_${n}`);

  await press("Go", keys.enter);
  await fake.emit({ kind: "item", item: { id: 2, kind: "added_tools", tools } });

  expect(screenText()).toMatch(/^  ◆ Added 40 tools\n      mcp__github__tool_0, .*tool_\d+,\n      mcp__github__tool_\d+, .*tool_\d+, … more$/m);
  expect(screenText()).not.toContain("mcp__github__tool_39");
});

test("the spinner's word follows the run, and Esc stops it", async () => {
  const fake = fakeSession();
  const { lastFrame, press } = await chat(fake);

  await press("Go", keys.enter);
  await fake.emit({ kind: "activity", activity: "retrying" });
  expect(lastFrame()).toContain("Retrying…");

  await press(keys.escape);
  expect(fake.session.cancel).toHaveBeenCalledTimes(1);
  expect(lastFrame()).toContain("Stopping…");
});

test("tasks show while any is unfinished, and go once all are done", async () => {
  const fake = fakeSession();
  const { lastFrame, press } = await chat(fake);

  await press("Go", keys.enter);
  await fake.emit({ kind: "tasks_updated", tasks: [{ task: "Check the accruals", status: "in_progress" }] });
  expect(lastFrame()).toContain("◐ Check the accruals");

  await fake.emit({ kind: "tasks_updated", tasks: [{ task: "Check the accruals", status: "completed" }] });
  expect(lastFrame()).not.toContain("Check the accruals");
});

test("during a run Enter waits, and the draft stays", async () => {
  const fake = fakeSession();
  const { lastFrame, press } = await chat(fake);

  await press("Go", keys.enter, "Then draft entries", keys.enter);

  expect(fake.session.run).toHaveBeenCalledTimes(1);
  expect(lastFrame()).toContain("Then draft entries");
});

test("Shift+Tab changes the mode, and the footer shows it", async () => {
  const fake = fakeSession();
  const { lastFrame, press } = await chat(fake);

  await press(keys.shiftTab);

  expect(fake.session.setMode).toHaveBeenCalledWith("auto");
  expect(lastFrame()).toContain("Auto mode");
});

test("the footer keeps the domain and folder in view, and stays on one line when the domain is long", async () => {
  const short = await chat(fakeSession());
  expect(short.lastFrame()).toMatch(/Finance · ~\/books · \/finish · \/exit$/);

  const long = await chat(fakeSession({ domain: "Accounts payable and vendor relationship management" }));
  expect(long.lastFrame()).toMatch(/Ask mode · shift\+tab to change  Accounts.*… · \/finish · \/exit$/);
});

test("as the window narrows, the footer loses the folder, then the commands, never the domain", () => {
  const at = (columns: number) =>
    render(<Footer mode="ask" domain="Finance" folder="~/Documents/books" warning={false} columns={columns} />).lastFrame() ?? "";

  expect(at(80)).toMatch(/Finance · ~\/Documents\/books · \/finish · \/exit$/);
  expect(at(74)).toMatch(/Finance · ….*\/books · \/finish · \/exit$/);
  expect(at(60)).toMatch(/Finance · \/finish · \/exit$/);
  expect(at(50)).toMatch(/shift\+tab to change +Finance$/);
});

test("unfinished tasks keep a blank line above the input", async () => {
  const { lastFrame } = await chat(fakeSession({ tasks: [{ task: "Resolve the transfer", status: "pending" }] }));

  expect(lastFrame()).toMatch(/○ Resolve the transfer\n\s*\n─/);
});

test("an unknown command is explained and never sent to the model", async () => {
  const fake = fakeSession();
  const { press, screenText } = await chat(fake);

  await press("/mode plan", keys.enter);

  expect(screenText()).toContain("Unknown command: /mode. Use shift+tab to change the mode.");
  expect(fake.session.run).not.toHaveBeenCalled();
});

test("a message the engine refuses is explained, and its text comes back", async () => {
  const fake = fakeSession();
  fake.session.run.mockRejectedValueOnce(new ApiError("too_long", "That message is too long"));
  const { lastFrame, press, screenText } = await chat(fake);

  await press("A very long message", keys.enter);

  expect(screenText()).toContain("That message is too long");
  expect(lastFrame()).toContain("A very long message");
});

test("a request replaces the spinner and the input, and the answer goes back to the run", async () => {
  const fake = fakeSession();
  const { lastFrame, press } = await chat(fake);

  await press("Go", keys.enter);
  await fake.emit({ kind: "request", callItemId: 7, request: { kind: "approval", title: "Write notes.md" } });
  expect(lastFrame()).toContain("Protege wants to write notes.md");
  expect(lastFrame()).not.toContain("Working…");
  expect(lastFrame()).not.toContain("Tell Protege");

  await press(keys.enter);
  expect(fake.session.respond).toHaveBeenCalledWith(7, { kind: "approval", approved: true });
  expect(lastFrame()).toContain("Working…");
});

test("/finish asks how it went, finishes the session, and leaves", async () => {
  const fake = fakeSession();
  const { exited, lastFrame, press } = await chat(fake);

  await press("/finish", keys.enter);
  expect(lastFrame()).toContain("Finish this session?");

  await press(keys.enter, "Bank feed was late", keys.enter);

  expect(fake.session.finish).toHaveBeenCalledWith("success", "Bank feed was late");
  expect(exited).toHaveBeenCalled();
});

test("/finish during a run is refused until it ends", async () => {
  const fake = fakeSession();
  const { lastFrame, press, screenText } = await chat(fake);

  await press("Go", keys.enter, "/finish", keys.enter);

  expect(screenText()).toContain("Finish after the run ends");
  expect(lastFrame()).not.toContain("Finish this session?");
});

test("Ctrl-C at idle warns first; a second press within two seconds leaves", async () => {
  const fake = fakeSession();
  const { exited, lastFrame, press } = await chat(fake);

  await press(keys.ctrlC);
  expect(lastFrame()).toContain("Press Ctrl-C again to exit");
  expect(exited).not.toHaveBeenCalled();

  await press(keys.ctrlC);
  expect(exited).toHaveBeenCalled();
});

test("the Ctrl-C warning clears after two seconds", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const fake = fakeSession();
  const { lastFrame, press } = await chat(fake);

  await press(keys.ctrlC);
  await settle(() => vi.advanceTimersByTime(EXIT_WARNING_MS));

  expect(lastFrame()).not.toContain("Press Ctrl-C again");
  expect(lastFrame()).toContain("Ask mode");
});

test("Ctrl-C during a run stops it; pressed again while it stops, it leaves", async () => {
  const fake = fakeSession();
  const { exited, press } = await chat(fake);

  await press("Go", keys.enter, keys.ctrlC);
  expect(fake.session.cancel).toHaveBeenCalledTimes(1);
  expect(exited).not.toHaveBeenCalled();

  await press(keys.ctrlC);
  expect(exited).toHaveBeenCalled();
});

test("/exit leaves", async () => {
  const fake = fakeSession();
  const { exited, press } = await chat(fake);

  await press("/exit", keys.enter);

  expect(exited).toHaveBeenCalled();
});
