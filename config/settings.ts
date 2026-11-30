import { z } from "zod";
import { MODES } from "../types/index.ts";

// Schema for protege.yaml. Everything but model.name has a default.
// strictObject: unknown keys (typos) are errors
// prefault({}): a missing section gets its defaults
// Each section matches the part of Protege that reads it

const count = z.number().int().positive();
const fraction = z.number().gt(0).lt(1);

export const configSchema = z
  .strictObject({
    provider: z
      .strictObject({
        baseUrl: z.url().default("https://api.openai.com/v1"),
        maxRetries: z.number().int().min(0).default(2), // 3 attempts
        backoffMinMs: count.default(1_000),
        backoffMaxMs: count.default(30_000),
        requestTimeoutMs: count.default(600_000),
        cacheTtl: z.enum(["30m", "12h"]).default("30m"),
      })
      .prefault({}),
    model: z.strictObject({
      name: z.string().min(1),
      contextWindow: count.default(200_000),
      maxOutputTokens: count.default(25_000), // reasoning included; a cut-off response ends the run
      reasoningEffort: z.enum(["none", "minimal", "low", "medium", "high", "xhigh"]).default("medium"),
    }),
    runs: z
      .strictObject({
        maxTurns: count.default(25),
        workerTimeoutMinutes: count.default(60),
      })
      .prefault({}),
    compaction: z
      .strictObject({
        threshold: fraction.default(0.8), // of contextWindow minus maxOutputTokens
        maxSummaryTokens: count.default(25_000), // the summary call's output, reasoning included
      })
      .prefault({}),
    limits: z
      .strictObject({
        userMessageChars: count.default(100_000),
        workflowDescriptionTokens: count.default(500),
      })
      .prefault({}),
    tools: z
      .strictObject({
        maxConcurrent: count.default(10),
        webSearch: z.boolean().default(true),
        outputTokens: count.default(10_000), // one output; past it, a preview and the full text as an artifact
        turnOutputTokens: count.default(50_000), // all of one turn's outputs together
        previewTokens: count.default(500),
        readFile: z
          .strictObject({ defaultLines: count.default(800), maxLineChars: count.default(2_000) })
          .prefault({}),
        findFiles: z.strictObject({ maxResults: count.default(200) }).prefault({}),
        searchText: z
          .strictObject({
            maxMatches: count.default(100),
            maxLineChars: count.default(500),
            maxContextLines: z.number().int().min(0).default(5),
          })
          .prefault({}),
        shell: z
          .strictObject({
            defaultTimeoutSeconds: count.default(120),
            maxTimeoutSeconds: count.default(600),
          })
          .prefault({}),
      })
      .prefault({}),
    permissions: z
      .strictObject({ defaultMode: z.enum(MODES).default("ask") })
      .prefault({}),
    skills: z
      .strictObject({
        maxPerWorkflow: count.default(5),
        skillMdTokens: count.default(5_000),
      })
      .prefault({}),
  })
  // Settings that must agree
  .superRefine((c, ctx) => {
    const problem = (path: string[], message: string) =>
      ctx.addIssue({ code: "custom", path, message });
    const roomForInput = c.model.contextWindow - c.model.maxOutputTokens;
    if (c.model.maxOutputTokens >= c.model.contextWindow)
      problem(["model", "maxOutputTokens"], "must be below model.contextWindow");
    // The summary request is the main request plus a prompt: its reply gets the same room
    if (c.compaction.maxSummaryTokens > c.model.maxOutputTokens)
      problem(["compaction", "maxSummaryTokens"], "must not exceed model.maxOutputTokens");
    if (c.tools.previewTokens >= c.tools.outputTokens)
      problem(["tools", "previewTokens"], "must be below tools.outputTokens");
    if (c.tools.outputTokens > c.tools.turnOutputTokens)
      problem(["tools", "outputTokens"], "must not exceed tools.turnOutputTokens");
    // One turn's outputs arrive all at once, after the last chance to compact
    if (c.tools.turnOutputTokens >= c.compaction.threshold * roomForInput)
      problem(["tools", "turnOutputTokens"], "must be below the compaction point (compaction.threshold of the room for input)");
    if (c.tools.shell.defaultTimeoutSeconds > c.tools.shell.maxTimeoutSeconds)
      problem(["tools", "shell", "defaultTimeoutSeconds"], "must not exceed tools.shell.maxTimeoutSeconds");
    if (c.provider.backoffMinMs > c.provider.backoffMaxMs)
      problem(["provider", "backoffMinMs"], "must not exceed provider.backoffMaxMs");
  });

/** Read once when a session opens or resumes */
export type Config = z.infer<typeof configSchema>;
