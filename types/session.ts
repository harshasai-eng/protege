// Sessions and runs: the fixed lists, and the types made from them. Storage's
// tables use the lists for their columns, so a list and its type never drift

export const MODES = ["plan", "ask", "auto"] as const;
export type Mode = (typeof MODES)[number];

export const SESSION_KINDS = ["interactive", "worker", "subagent"] as const;
export type SessionKind = (typeof SESSION_KINDS)[number];

export const END_REASONS = [
  "completed",
  "max_turns",
  "cancelled",
  "time_limit",
  "interrupted",
  "output_truncated",
  "content_filtered",
  "transient_exhausted",
  "non_retryable",
  "context_overflow",
] as const;
export type EndReason = (typeof END_REASONS)[number];

export const CLOSE_REASONS = ["marked", "worker_finished", "subagent_finished", "interrupted"] as const;
export type CloseReason = (typeof CLOSE_REASONS)[number];

export const OUTCOMES = ["successful", "failed"] as const;
export type Outcome = (typeof OUTCOMES)[number];