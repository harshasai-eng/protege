import { z } from "zod";
import { declinedText, planApprovedText, SKIPPED_ANSWER } from "../prompts/index.ts";
import { MAX_MESSAGE_CHARS } from "../protocol/index.ts";
import { defineTool, type Tool } from "./define.ts";

const readArtifact = defineTool({
  name: "read_artifact",
  description:
    "Reads a file Protege saved for this session, such as the full output of a command that was cut " +
    '("57.txt"). Use offset and limit to read part of it.',
  effect: "read",
  overflow: "error",
  schema: z.strictObject({
    name: z.string().min(1).describe('The artifact\'s name, such as "57.txt"'),
    offset: z.number().int().min(1).nullable().describe("First line to read, counted from 1; null = 1"),
    limit: z.number().int().min(1).nullable().describe("Most lines to read; null = to the end"),
  }),
  title: (args) => `Read ${args.name}`,
  async run(args, context) {
    const bytes = await context.readArtifact(args.name);

    if (bytes === null) {
      return { output: `There is no artifact named ${args.name}.`, error: "failed", image: null };
    }

    // Each line keeps its ending, like read_file.
    const lines = new TextDecoder().decode(bytes).split(/(?<=\n)/);
    const offset = args.offset ?? 1;
    const end = args.limit === null ? undefined : offset - 1 + args.limit;
    const text = lines.slice(offset - 1, end).join("");

    return { output: text || `No lines at or after line ${offset}.`, error: null, image: null };
  },
});

const askUser = defineTool({
  name: "ask_user",
  description:
    "Asks the user one to four questions and waits for the answers. Give each question two to four " +
    "likely options; the user can also answer in their own words, or skip a question. Ask only what you " +
    "can't find out yourself.",
  effect: "read",
  overflow: "error",
  needsUser: true,
  schema: z.strictObject({
    questions: z
      .array(
        z.strictObject({
          question: z.string().min(1),
          options: z.array(z.string().min(1)).min(2).max(4),
        }),
      )
      .min(1)
      .max(4),
  }),
  title: (args) => (args.questions.length === 1 ? "Ask a question" : `Ask ${args.questions.length} questions`),
  async run(args, context) {
    const answer = await context.ask({ kind: "questions", questions: args.questions });

    // Session only accepts a questions answer with one answer per question.
    if (answer.kind !== "questions") {
      throw new Error(`Expected answers to questions, got ${answer.kind}`);
    }

    const output = args.questions
      .map(({ question }, index) => `${question}\nAnswer: ${answer.answers[index] ?? SKIPPED_ANSWER}`)
      .join("\n\n");

    return { output, error: null, image: null };
  },
});

const submitPlan = defineTool({
  name: "submit_plan",
  description:
    "Asks the user to approve the plan you just wrote. Write the complete plan in your reply first, then " +
    "call this. If the user approves, they choose the mode to carry it out in; if not, you get their feedback.",
  effect: "read",
  overflow: "error",
  needsUser: true,
  schema: z.strictObject({}),
  title: () => "Submit the plan",
  async run(_args, context) {
    const answer = await context.ask({ kind: "plan" });

    if (answer.kind === "plan" && answer.approved) {
      await context.setMode(answer.mode);
      return { output: planApprovedText(answer.mode), error: null, image: null };
    }

    const feedback = "feedback" in answer ? answer.feedback : undefined;
    return { output: declinedText(feedback), error: "declined", image: null };
  },
});

const callAgent = defineTool({
  name: "call_agent",
  description:
    "Hands a task to a sub-agent and waits for its final reply. The sub-agent starts a fresh conversation " +
    "in the same workspace and mode, without call_agent or asking the user. It sees only the task, so include " +
    "everything it needs, such as the tools to use, and say what to reply with. Use it for self-contained work " +
    "whose steps you don't need to see, such as searching many files.",
  // Not gated itself: each tool the sub-agent calls goes through the gate.
  effect: "read",
  // A long final reply is saved in full rather than lost.
  overflow: "artifact",
  schema: z.strictObject({
    description: z.string().min(1).describe('3 to 5 words the user sees, such as "Find the config loader"'),
    // As long as a message may be: the sub-agent's run takes the task as its message.
    task: z.string().trim().min(1).max(MAX_MESSAGE_CHARS).describe("The complete task, with the context it needs and the reply you want"),
  }),
  title: (args) => args.description,
  async run(args, context) {
    return context.runSubagent(args.task);
  },
});

const searchTools = defineTool({
  name: "search_tools",
  description:
    "Finds tools from the connected MCP servers that Protege's notes name, and adds the few that fit best to " +
    "the tools you can call. Search when your tools aren't enough for the task, or a lesson names a tool you " +
    "don't have. Describe what you need to do in plain words, including anything a lesson said about the tool, " +
    'such as "look up a customer\'s unpaid invoices in the billing system".',
  effect: "read",
  overflow: "error",
  schema: z.strictObject({
    query: z.string().trim().min(1).describe("What you need a tool to do, in plain words"),
  }),
  title: () => "Search for tools",
  async run(args, context) {
    return context.searchTools(args.query);
  },
});

/** Tools that work through the session rather than the workspace. */
export const SESSION_TOOLS: Tool[] = [readArtifact, askUser, submitPlan, callAgent, searchTools];
