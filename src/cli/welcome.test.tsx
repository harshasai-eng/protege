import { render } from "ink-testing-library";
import { expect, test, vi } from "vitest";
import { ApiError, type Engine, type Session } from "../api/index.ts";
import { keys, settle } from "./keys.ts";
import { listSize, Welcome } from "./welcome.tsx";

const opened = { info: { id: "s1" } } as Session;
const summary = { id: "s0", title: "Close the March books", domain: "Finance", lastActiveAt: "2026-12-19T17:39:00" };

function fakeEngine(overrides: Partial<Engine> = {}): Engine {
  return {
    listSessions: vi.fn(async () => [summary]),
    listDomains: vi.fn(async () => [{ name: "Finance" }, { name: "Hiring" }]),
    createDomain: vi.fn(async (name: string) => ({ name })),
    createSession: vi.fn(async () => opened),
    resumeSession: vi.fn(async () => opened),
    disconnect: vi.fn(async () => {}),
    ...overrides,
  };
}

async function welcome(engine: Engine) {
  const onOpen = vi.fn();
  const screen = render(<Welcome engine={engine} workspaceId="/work" animate={false} onOpen={onOpen} />);
  // The lists load from the engine asynchronously, so wait for what the screen shows rather than for a set time.
  const shows = (text: string) => vi.waitFor(() => expect(screen.lastFrame()).toContain(text));
  await shows("›");
  return { ...screen, onOpen, shows };
}

// A screen that just appeared attaches its key listener a moment later, so each key waits for that first.
async function press(stdin: { write: (data: string) => void }, ...sequence: string[]) {
  for (const key of sequence) {
    await settle();
    stdin.write(key);
    await settle();
  }
}

test("New session is highlighted first; it leads to the domains, starting on the most recent", async () => {
  const { stdin, shows } = await welcome(fakeEngine());

  await shows("› New session");
  await shows("Close the March books");

  await press(stdin, keys.enter);

  await shows("Choose a domain");
  await shows("› Finance");
});

test("Esc on the domains goes back to the sessions", async () => {
  const { lastFrame, stdin, shows } = await welcome(fakeEngine());

  await press(stdin, keys.enter);
  await shows("Choose a domain");
  await press(stdin, keys.escape);

  await shows("Open sessions in /work");
});

test("choosing a domain starts an interactive session there", async () => {
  const engine = fakeEngine();
  const { stdin, onOpen, shows } = await welcome(engine);

  await press(stdin, keys.enter);
  await shows("› Finance");
  await press(stdin, keys.enter);

  await vi.waitFor(() => expect(engine.createSession).toHaveBeenCalledWith({ domain: "Finance", workspaceId: "/work", kind: "interactive" }));
  await vi.waitFor(() => expect(onOpen).toHaveBeenCalledWith(opened));
});

test("while the session opens it says so, and another Enter opens nothing more", async () => {
  let open: (session: Session) => void = () => {};
  const createSession = vi.fn(() => new Promise<Session>((resolve) => (open = resolve)));
  const { stdin, onOpen, shows } = await welcome(fakeEngine({ createSession }));

  await press(stdin, keys.enter);
  await shows("› Finance");
  await press(stdin, keys.enter);
  await shows("Opening session…");
  await press(stdin, keys.enter);

  open(opened);
  await vi.waitFor(() => expect(onOpen).toHaveBeenCalledWith(opened));
  expect(createSession).toHaveBeenCalledTimes(1);
});

test("choosing an open session resumes it", async () => {
  const engine = fakeEngine();
  const { stdin, onOpen } = await welcome(engine);

  await press(stdin, keys.down, keys.enter);

  await vi.waitFor(() => expect(engine.resumeSession).toHaveBeenCalledWith({ id: "s0", workspaceId: "/work" }));
  await vi.waitFor(() => expect(onOpen).toHaveBeenCalledWith(opened));
});

test("with no open sessions, it goes straight to the domains", async () => {
  const { lastFrame, shows } = await welcome(fakeEngine({ listSessions: vi.fn(async () => []) }));

  await shows("Choose a domain");
  expect(lastFrame()).not.toContain("esc back");
});

test("New domain asks for a name, then creates the domain and a session in it", async () => {
  const engine = fakeEngine();
  const { lastFrame, stdin, shows } = await welcome(engine);

  await press(stdin, keys.enter);
  await shows("› Finance");
  await press(stdin, keys.up, keys.enter);
  await shows("Name the new domain");

  await press(stdin, "Tax", keys.enter);

  await vi.waitFor(() => expect(engine.createDomain).toHaveBeenCalledWith("Tax"));
  await vi.waitFor(() => expect(engine.createSession).toHaveBeenCalledWith({ domain: "Tax", workspaceId: "/work", kind: "interactive" }));
});

test("a name the engine refuses is explained, and you stay to fix it", async () => {
  const createDomain = vi.fn(async () => {
    throw new ApiError("invalid_name", "A domain name is 1 to 50 characters");
  });
  const { lastFrame, stdin, onOpen, shows } = await welcome(fakeEngine({ createDomain }));

  await press(stdin, keys.enter);
  await shows("› Finance");
  await press(stdin, keys.up, keys.enter, "x", keys.enter);

  await shows("A domain name is 1 to 50 characters");
  await shows("Name the new domain");
  expect(onOpen).not.toHaveBeenCalled();
});

test("a session open elsewhere is explained, and the list is shown again", async () => {
  const resumeSession = vi.fn(async () => {
    throw new ApiError("in_use", "That session is open somewhere else");
  });
  const engine = fakeEngine({ resumeSession });
  const { lastFrame, stdin, shows } = await welcome(engine);

  await press(stdin, keys.down, keys.enter);

  await shows("That session is open somewhere else");
  await shows("Open sessions in /work");
  await vi.waitFor(() => expect(engine.listSessions).toHaveBeenCalledTimes(2));
});

test("on first launch it explains domains and asks for one, with nowhere to go back to", async () => {
  const engine = fakeEngine({ listSessions: vi.fn(async () => []), listDomains: vi.fn(async () => []) });
  const { lastFrame, stdin, shows } = await welcome(engine);

  await shows("Name your first domain");
  await shows("Protege learns each one separately");
  await press(stdin, keys.escape);
  expect(lastFrame()).toContain("Name your first domain");
  expect(lastFrame()).not.toContain("esc back");

  await press(stdin, "Tax", keys.enter);
  await vi.waitFor(() => expect(engine.createDomain).toHaveBeenCalledWith("Tax"));
});

test("the list shrinks to fit a short window, and never disappears", () => {
  expect(listSize(50, false)).toBe(8);
  expect(listSize(24, false)).toBe(6);
  expect(listSize(21, true)).toBe(7);
  expect(listSize(5, true)).toBe(1);
});
