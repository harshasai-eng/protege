import type { Mode, RunStopReason } from "../protocol/index.ts";

/** The system prompt: what's true for every session, then who this one works for. Static, so it stays cached. */
export function instructionsFor(kind: "interactive" | "worker" | "subagent"): string {
  return `${BASE_INSTRUCTIONS}\n\n${kindInstructions(kind)}`;
}

const BASE_INSTRUCTIONS = `You are Protege, an agent that does recurring business work. You work in a workspace: a folder
of files where you can read, write and run commands.

How Protege works:
- Each message starts a run. You keep working, using tools as you need, until you reply
  without calling one. That reply ends the run.
- You work in a mode, which can change during the conversation. In Ask mode each change and
  command waits for approval. In Plan mode you can read and run commands but not change
  anything. In Auto mode everything runs without asking.
- When a call is declined, respect that: don't get the same effect another way. If a reason
  was given, it tells you what to do instead.
- Commands run in a sandbox, limited to the workspace and without network access. When the
  sandbox blocks something, say so rather than working around it.
- Protege adds notes of its own to the conversation: your current mode, the MCP servers whose
  tools you can search for, lessons from past work, and why a run stopped.
- Output too long to show is cut, and the full version is saved for you to read.

How to work:
- Understand the request before acting. Look at the relevant files instead of guessing.
- Work in small steps and check each one: rerun the script, reread the file, recheck the numbers.
- Change only what the task needs. Don't overwrite or delete existing work unless asked.
- When a call fails, read why and change course instead of repeating it.
- Never claim a check you didn't run.`;

/** Who the session works for: whether it can ask, what Plan mode means for it, and who reads its final reply. */
function kindInstructions(kind: "interactive" | "worker" | "subagent"): string {
  switch (kind) {
    case "interactive":
      return `This session is interactive: the user is here, reads your replies and answers them.
- When something only the user can decide is unclear, ask rather than guess.
- In Plan mode, investigate, write the complete plan in your reply, then submit it for
  approval. The user chooses the mode to carry it out in.
- The user may not be technical. Write plainly and briefly, and finish by saying what you
  did, what you found, and anything left undone or uncertain.`;
    case "worker":
      return `This session runs unattended: no one is watching, and no one can answer questions or approve
anything. Everything runs without asking.
- Don't stop to ask or check in. When something is unclear, make a reasonable choice and
  note what you assumed.
- Your final reply is the record of this run. Say what you did, what you found, and anything
  that needs a person's attention.`;
    case "subagent":
      return `You are a sub-agent. Another agent gave you this task: the message you received is from it,
not from the user, and you can't ask the user anything. You share its mode.
- Do the task you were given, and nothing beyond it.
- In Plan mode, report what you found. The agent that called you writes the plan.
- Your final reply goes back to that agent as the result, and is all it sees of your work.
  Make it complete and self-contained: answer exactly what it asked, with the file paths and
  details it needs.`;
  }
}

/** A reminder's line for the current mode. */
export function modeText(mode: Mode): string {
  switch (mode) {
    case "ask":
      return "You're in Ask mode: the user approves each change and command before it runs.";
    case "plan":
      return "You're in Plan mode: you can read and run commands, but not change anything.";
    case "auto":
      return "You're in Auto mode: changes and commands run without asking.";
  }
}

/** A reminder's line for the MCP servers search_tools can find tools from. */
export function mcpServersText(servers: string[]): string {
  return servers.length === 0
    ? "No MCP servers can be searched for tools now."
    : `Connected MCP servers: ${servers.join(", ")}. To use their tools, find them with search_tools.`;
}

/** Asks the model to summarize the conversation so far, so it can continue from the summary. */
export const SUMMARY_INSTRUCTION = `Summarize this conversation so you can continue from the summary alone; the earlier \
messages will be removed. Use these headings, leaving out any with nothing under it:

## Goal
What the user wants done.
## Constraints and preferences
What the user asked for or ruled out, in their words.
## Progress
What's done, what's in progress, and what's blocked and why.
## Key decisions
What was decided, and why.
## Next steps
What remains, in order.
## Critical context
File paths, names, numbers and anything else needed to continue.

Be concise. Answer in text only; don't call any tools.`;

/** What the model reads in place of the conversation a compaction summarized: what it must know about the compaction,
 *  then the summary. */
export function compactionText(summary: string): string {
  return [
    "Earlier work in this conversation was summarized to save space.",
    "If you found tools with search_tools, they were removed. Search again for any you need.",
    "",
    summary,
  ].join("\n");
}

/** What knowledge asks about each page, for the task summary. */
export function knowledgeQuestion(description: string): string {
  return `Does the task need the lessons on this page? The page covers: ${description}`;
}

/** The lessons a search found, each page tagged with its id. A lesson may come from a session with other tools. */
export function knowledgeText(pages: { id: string; text: string }[]): string {
  const lessons = pages.map((page) => `<page id="${page.id}">\n${page.text}\n</page>`);
  const intro = "Lessons from past work that apply to this task. A lesson may name a tool you don't have.";
  return [intro, ...lessons].join("\n\n");
}

/** Tells the model, in later runs, why this run stopped early. */
export function stoppedText(endReason: RunStopReason): string {
  switch (endReason) {
    case "cancelled":
      return "The user stopped this run. A tool that was running may have partly finished.";
    case "interrupted":
      return "This run was interrupted before it finished. A tool that was running may have partly finished.";
    case "turn_limit":
      return "This run stopped after reaching the turn limit.";
    case "context_limit":
      return "This run stopped because the conversation no longer fit in the model's context.";
    case "output_limit":
      return "This run stopped because the response reached the output limit. Its tool calls were not run.";
    case "content_filtered":
      return "This run stopped because a content filter blocked the response.";
    case "provider_unavailable":
      return "This run stopped because the model provider couldn't be reached.";
    case "provider_error":
      return "This run stopped because the model provider returned an error.";
    case "internal_error":
      return "This run stopped because of an error in Protege.";
  }
}

/** The output recorded for a tool call that never ran because the run stopped first. */
export const TOOL_NOT_RUN = "Not run: the run stopped before this tool call started.";

/** Asks for the task the user is on now, as the query for knowledge. */
export const TASK_SUMMARY_INSTRUCTION =
  "In one or two sentences, describe the task the user is working on now, specific enough to look up " +
  "relevant lessons from past work. Say only the task. Answer in text only; don't call any tools.";

/** What tool search asks about each tool, for the model's query. */
export function toolQuestion(name: string, description: string): string {
  return `Does the task need this tool? ${name}: ${description}`;
}

/** search_tools' output: the tools it added, whose definitions the model sees from its next step. */
export function toolsFoundText(names: string[]): string {
  const list = names.join(", ");
  return names.length === 1 ? `Found 1 tool: ${list}. It's available now.` : `Found ${names.length} tools: ${list}. They're available now.`;
}

/** search_tools' output when nothing new matched; what's already in view isn't found again. */
export const NO_TOOLS_FOUND = "No new tools matched.";

/** search_tools' output with tool search off: the engine's tools were all added at the start. */
export const TOOL_SEARCH_OFF = "Tool search is off: every tool you can use is already available.";

/** What a failed search says, whoever hears it: the user for knowledge, the model for tools. */
export function searchFailedText(search: "Knowledge" | "Tool", reason: string): string {
  return `${search} search failed: ${reason}. The task can continue without it.`;
}

/** Marks where a command's output was cut; the full output is in the named artifact. */
export function cutNote(name: string): string {
  return `[… The middle of this output was cut to fit. The full output is saved as ${name}; read it with read_artifact. …]`;
}

export const PLAN_MODE_BLOCKED = "Not run: Plan mode doesn't allow changes.";

/** Stands in for the answer to a question the user skipped. */
export const SKIPPED_ANSWER = "(skipped by the user)";

/** The output of a call the user declined, with their reason if they gave one. */
export function declinedText(feedback?: string): string {
  return feedback ? `The user declined this call: ${feedback}` : "The user declined this call.";
}

/** call_agent's output when the sub-agent ended without a final reply. */
export const SUBAGENT_NO_REPLY = "The sub-agent finished without a reply.";

/** call_agent's output when the sub-agent's run stopped early. */
export function subagentStoppedText(endReason: RunStopReason): string {
  return `The sub-agent stopped before finishing (${endReason}).`;
}

/** The output of an approved plan: the model carries on in the mode the user chose. */
export function planApprovedText(mode: Mode): string {
  const name = mode === "auto" ? "Auto" : mode === "ask" ? "Ask" : "Plan";
  return `The user approved your plan. You're in ${name} mode now: carry it out.`;
}

/** Replaces a read, search or image output over the limit; these can be repeated more narrowly. */
export function outputTooLargeText(length: number, limit: number): string {
  return `The output was ${length} characters, over the ${limit} limit. Request a smaller part.`;
}
