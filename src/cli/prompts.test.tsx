import { render } from "ink-testing-library";
import { expect, test, vi } from "vitest";
import type { UserRequest } from "../api/index.ts";
import { keys, press, settle } from "./keys.ts";
import { FinishPrompt, RequestPrompt } from "./prompts.tsx";

async function prompt(request: UserRequest) {
  const onAnswer = vi.fn();
  let screen!: ReturnType<typeof render>;
  await settle(() => {
    screen = render(<RequestPrompt request={request} onAnswer={onAnswer} />);
  });

  return { ...screen, onAnswer, press: (...sequence: string[]) => press(screen.stdin, ...sequence) };
}

const approval: UserRequest = { kind: "approval", title: "Edit close/checklist.md", detail: "- a\n+ b\n+ c\n+ d\n+ e" };

test("approval names the change, shows four detail lines, and allows", async () => {
  const { lastFrame, onAnswer, press } = await prompt(approval);

  expect(lastFrame()).toContain("Protege wants to edit close/checklist.md");
  expect(lastFrame()).toContain("+ d");
  expect(lastFrame()).not.toContain("+ e");
  expect(lastFrame()).toContain("… more");

  await press(keys.enter);
  expect(onAnswer).toHaveBeenCalledWith({ kind: "approval", approved: true });
});

test("approval can be declined, with or without saying what to do instead", async () => {
  const declined = await prompt(approval);
  await declined.press(keys.down, keys.enter);
  expect(declined.onAnswer).toHaveBeenCalledWith({ kind: "approval", approved: false });

  const explained = await prompt(approval);
  await explained.press(keys.down, keys.down, keys.enter);
  expect(explained.lastFrame()).toContain("What should Protege do instead?");
  await explained.press("Use the Q1 template", keys.enter);
  expect(explained.onAnswer).toHaveBeenCalledWith({ kind: "approval", approved: false, feedback: "Use the Q1 template" });
});

test("Esc on an approval doesn't allow it, rather than stopping the run", async () => {
  const { onAnswer, press } = await prompt(approval);

  await press(keys.escape);

  expect(onAnswer).toHaveBeenCalledWith({ kind: "approval", approved: false });
});

const questions: UserRequest = {
  kind: "questions",
  questions: [
    { question: "Which quarter?", options: ["Q3", "Q4"] },
    { question: "What format?", options: ["A table", "A chart"] },
  ],
};

test("questions go one at a time, and the last answer sends them all", async () => {
  const { lastFrame, onAnswer, press } = await prompt(questions);

  expect(lastFrame()).toContain("Protege has a question · 1 of 2");
  await press(keys.down, keys.enter);
  expect(lastFrame()).toContain("What format?");
  expect(onAnswer).not.toHaveBeenCalled();

  await press(keys.enter);
  expect(onAnswer).toHaveBeenCalledWith({ kind: "questions", answers: ["Q4", "A table"] });
});

test("← goes back to an answered question, which keeps its answer", async () => {
  const { lastFrame, press } = await prompt(questions);

  await press(keys.down, keys.enter, keys.left);

  expect(lastFrame()).toContain("Which quarter?");
  expect(lastFrame()).toContain("› Q4");
});

test("Something else… takes an answer in your own words", async () => {
  const { onAnswer, press } = await prompt(questions);

  await press(keys.down, keys.down, keys.enter, "Q1 and Q2", keys.enter, keys.enter);

  expect(onAnswer).toHaveBeenCalledWith({ kind: "questions", answers: ["Q1 and Q2", "A table"] });
});

test("Esc skips every question, even ones already answered", async () => {
  const { onAnswer, press } = await prompt(questions);

  await press(keys.enter, keys.escape);

  expect(onAnswer).toHaveBeenCalledWith({ kind: "questions", answers: [null, null] });
});

test("a plan is carried out in Ask or Auto mode, or sent back with what to change", async () => {
  const ask = await prompt({ kind: "plan" });
  expect(ask.lastFrame()).toContain("Ready to carry out this plan?");
  await ask.press(keys.enter);
  expect(ask.onAnswer).toHaveBeenCalledWith({ kind: "plan", approved: true, mode: "ask" });

  const auto = await prompt({ kind: "plan" });
  await auto.press(keys.down, keys.enter);
  expect(auto.onAnswer).toHaveBeenCalledWith({ kind: "plan", approved: true, mode: "auto" });

  const change = await prompt({ kind: "plan" });
  await change.press(keys.down, keys.down, keys.enter, "Do April first", keys.enter);
  expect(change.onAnswer).toHaveBeenCalledWith({ kind: "plan", approved: false, feedback: "Do April first" });
});

test("finishing asks how it went, then for an optional note; Esc goes back", async () => {
  const onFinish = vi.fn();
  const { lastFrame, stdin } = render(<FinishPrompt onFinish={onFinish} onKeep={vi.fn()} onCancel={vi.fn()} />);
  await press(stdin, keys.enter);
  expect(lastFrame()).toContain("Finish this session? · It worked");
  expect(lastFrame()).toContain("Anything to note for next time?");

  await press(stdin, keys.escape);
  expect(lastFrame()).toContain("It didn't work");

  await press(stdin, keys.down, keys.enter, keys.enter);
  expect(onFinish).toHaveBeenCalledWith("failure", "");
});

test("Keep it open leaves the session open; Esc goes back to the chat", async () => {
  const onKeep = vi.fn();
  const onCancel = vi.fn();
  const { lastFrame, stdin } = render(<FinishPrompt onFinish={vi.fn()} onKeep={onKeep} onCancel={onCancel} />);
  // Titled with Protege's mark, as every prompt is.
  expect(lastFrame()).toContain("⠕⠪ Finish this session?");

  await settle(() => stdin.write(keys.escape));
  expect(onCancel).toHaveBeenCalledTimes(1);
  expect(onKeep).not.toHaveBeenCalled();

  await press(stdin, keys.down, keys.down, keys.enter);
  expect(onKeep).toHaveBeenCalledTimes(1);
  expect(onCancel).toHaveBeenCalledTimes(1);
});
