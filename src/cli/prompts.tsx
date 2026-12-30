import { TextInput } from "@inkjs/ui";
import { Box, Text, useInput } from "ink";
import { useState, type ReactNode } from "react";
import type { SessionOutcome, UserAnswer, UserRequest } from "../api/index.ts";
import { DETAIL_LINES, fit, preview } from "./format.ts";
import { Picker } from "./picker.tsx";
import { MARK } from "./spinner.tsx";

/** What Protege is waiting on, as a prompt; every way out answers the request. */
export function RequestPrompt({ request, onAnswer }: { request: UserRequest; onAnswer: (answer: UserAnswer) => void }) {
  switch (request.kind) {
    case "approval":
      return <ApprovalPrompt title={request.title} detail={request.detail} onAnswer={onAnswer} />;
    case "questions":
      return <QuestionsPrompt questions={request.questions} onAnswer={onAnswer} />;
    case "plan":
      return <PlanPrompt onAnswer={onAnswer} />;
  }
}

function ApprovalPrompt({ title, detail, onAnswer }: { title: string; detail?: string; onAnswer: (answer: UserAnswer) => void }) {
  const [explaining, setExplaining] = useState(false);
  const decline = (feedback?: string) => onAnswer({ kind: "approval", approved: false, ...(feedback ? { feedback } : {}) });
  const shown = detail === undefined ? null : preview(detail, DETAIL_LINES);

  return (
    <PromptBox
      title={`Protege wants to ${title.charAt(0).toLowerCase()}${title.slice(1)}`}
      hint={explaining ? "enter send · esc back to the options" : "↑↓ choose · enter select · esc don't allow"}
    >
      {shown !== null && (
        <Box flexDirection="column" marginTop={1}>
          {shown.lines.map((line, index) => (
            <Text key={index} dimColor wrap="truncate">
              {line}
            </Text>
          ))}
          {shown.more && <Text dimColor>… more</Text>}
        </Box>
      )}
      {explaining ? (
        <FreeText label="What should Protege do instead?" onSubmit={decline} onBack={() => setExplaining(false)} />
      ) : (
        <Box marginTop={1}>
          <Picker
            rows={[
              { key: "allow", label: "Allow" },
              { key: "decline", label: "Don't allow" },
              { key: "explain", label: "Don't allow, and say what to do instead" },
            ]}
            onSelect={(key) => (key === "allow" ? onAnswer({ kind: "approval", approved: true }) : key === "decline" ? decline() : setExplaining(true))}
            onBack={() => decline()}
          />
        </Box>
      )}
    </PromptBox>
  );
}

const OTHER = "other";

/** One question at a time; ←→ move between them. Esc skips them all. */
function QuestionsPrompt({ questions, onAnswer }: { questions: { question: string; options: string[] }[]; onAnswer: (answer: UserAnswer) => void }) {
  const [index, setIndex] = useState(0);
  const [answers, setAnswers] = useState<(string | null)[]>(() => questions.map(() => null));
  const [typing, setTyping] = useState(false);
  const current = questions[index];

  if (current === undefined) {
    return null;
  }

  const answer = answers[index] ?? null;
  const ownWords = answer !== null && !current.options.includes(answer);
  const many = questions.length > 1;

  // Records this question's answer, then moves on; the last answer sends them all.
  function record(value: string) {
    const next = answers.map((existing, at) => (at === index ? value : existing));
    setAnswers(next);
    setTyping(false);

    if (index === questions.length - 1) {
      onAnswer({ kind: "questions", answers: next });
    } else {
      setIndex(index + 1);
    }
  }

  function go(to: number) {
    if (to >= 0 && to < questions.length) {
      setIndex(to);
      setTyping(false);
    }
  }

  return (
    <PromptBox
      title="Protege has a question"
      subtitle={many ? `${index + 1} of ${questions.length}` : undefined}
      hint={
        typing
          ? "enter send · esc back to the options"
          : `↑↓ choose${many ? " · ←→ other question" : ""} · enter select · esc skip${many ? " all" : ""}`
      }
    >
      <Box marginTop={1}>
        <Text>{current.question}</Text>
      </Box>
      {ownWords && !typing && <Text dimColor>Your answer: {answer}</Text>}
      {typing ? (
        <FreeText label="Your answer" initial={ownWords ? answer : ""} onSubmit={record} onBack={() => setTyping(false)} />
      ) : (
        <Box marginTop={1}>
          <Picker
            key={index}
            rows={[...current.options.map((option, at) => ({ key: String(at), label: option })), { key: OTHER, label: "Something else…" }]}
            initial={ownWords ? current.options.length : Math.max(current.options.indexOf(answer ?? ""), 0)}
            onSelect={(key) => (key === OTHER ? setTyping(true) : record(current.options[Number(key)] ?? ""))}
            onBack={() => onAnswer({ kind: "questions", answers: questions.map(() => null) })}
            onLeft={() => go(index - 1)}
            onRight={() => go(index + 1)}
          />
        </Box>
      )}
    </PromptBox>
  );
}

function PlanPrompt({ onAnswer }: { onAnswer: (answer: UserAnswer) => void }) {
  const [explaining, setExplaining] = useState(false);
  const decline = (feedback?: string) => onAnswer({ kind: "plan", approved: false, ...(feedback ? { feedback } : {}) });
  const width = 32;

  return (
    <PromptBox title="Ready to carry out this plan?" hint={explaining ? "enter send · esc back to the options" : "↑↓ choose · enter select · esc not yet"}>
      {explaining ? (
        <FreeText label="What should change?" onSubmit={decline} onBack={() => setExplaining(false)} />
      ) : (
        <Box marginTop={1}>
          <Picker
            rows={[
              { key: "ask", label: fit("Yes, and ask before each change", width), detail: "  Ask mode" },
              { key: "auto", label: fit("Yes, go ahead without asking", width), detail: "  Auto mode" },
              { key: "change", label: "No, say what to change" },
            ]}
            onSelect={(key) =>
              key === "ask" || key === "auto" ? onAnswer({ kind: "plan", approved: true, mode: key }) : setExplaining(true)
            }
            onBack={() => decline()}
          />
        </Box>
      )}
    </PromptBox>
  );
}

const OUTCOMES: Record<SessionOutcome, string> = { success: "It worked", failure: "It didn't work" };

/** /finish: how it went, then an optional note. Keep it open leaves with the session open to resume; Esc goes back
 *  to the chat. */
export function FinishPrompt(props: { onFinish: (outcome: SessionOutcome, note: string) => void; onKeep: () => void; onCancel: () => void }) {
  const { onFinish, onKeep, onCancel } = props;
  const [outcome, setOutcome] = useState<SessionOutcome | null>(null);

  if (outcome === null) {
    return (
      <PromptBox title="Finish this session?" hint="↑↓ choose · enter select · esc back">
        <Text dimColor>This closes it for good, and Protege learns from how it went.</Text>
        <Box marginTop={1}>
          <Picker
            rows={[
              { key: "success", label: OUTCOMES.success },
              { key: "failure", label: OUTCOMES.failure },
              { key: "keep", label: "Keep it open" },
            ]}
            onSelect={(key) => (key === "success" || key === "failure" ? setOutcome(key) : onKeep())}
            onBack={onCancel}
          />
        </Box>
      </PromptBox>
    );
  }

  return (
    <PromptBox title="Finish this session?" subtitle={OUTCOMES[outcome]} hint="enter finish · esc back">
      <FreeText label="Anything to note for next time?" optional onSubmit={(note) => onFinish(outcome, note)} onBack={() => setOutcome(null)} />
    </PromptBox>
  );
}

/** The gray rounded box every prompt shares: Protege's mark, a bold title, and a hint underneath. */
function PromptBox({ title, subtitle, hint, children }: { title: string; subtitle?: string; hint: string; children: ReactNode }) {
  return (
    <Box flexDirection="column">
      <Box borderStyle="round" borderColor="gray" flexDirection="column" paddingX={1}>
        <Text>
          <Text color="cyan">{MARK} </Text>
          <Text bold>{title}</Text>
          {subtitle !== undefined && <Text dimColor> · {subtitle}</Text>}
        </Text>
        {children}
      </Box>
      <Text dimColor>{hint}</Text>
    </Box>
  );
}

/** A one-line answer in your own words. Enter sends it (empty only when optional); Esc goes back. */
function FreeText({
  label,
  initial = "",
  optional = false,
  onSubmit,
  onBack,
}: {
  label: string;
  initial?: string;
  optional?: boolean;
  onSubmit: (text: string) => void;
  onBack: () => void;
}) {
  useInput((_input, key) => {
    if (key.escape) onBack();
  });

  return (
    <Box flexDirection="column" marginTop={1}>
      <Text>{label}</Text>
      <Box>
        <Text color="cyan">› </Text>
        <TextInput
          defaultValue={initial}
          onSubmit={(text) => {
            if (optional || text.trim() !== "") onSubmit(text.trim());
          }}
        />
      </Box>
    </Box>
  );
}
