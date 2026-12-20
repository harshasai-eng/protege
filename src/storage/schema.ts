import { sql } from "drizzle-orm";
import { foreignKey, index, integer, primaryKey, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import type { Mode, RunEndReason, Task } from "../protocol/index.ts";
import type { ItemKind, ProviderItem, SessionKind, SessionPrompt, SessionResult } from "./index.ts";

// The database's shape. Change it here, then run npm run db:generate to write the migration.
// Payloads are JSON text; columns that identify or connect rows are plain columns.

export const domains = sqliteTable(
  "domains",
  {
    domainId: integer("domain_id").primaryKey(),
    name: text("name").notNull(),
    createdAt: text("created_at").notNull(),
  },
  // Names are unique ignoring case: "Finance" and "finance" are the same domain.
  (table) => [uniqueIndex("domains_name_nocase").on(sql`${table.name} COLLATE NOCASE`)],
);

export const sessions = sqliteTable("sessions", {
  sessionId: text("session_id").primaryKey(),
  domainId: integer("domain_id")
    .notNull()
    .references(() => domains.domainId),
  workspaceId: text("workspace_id").notNull(),
  kind: text("kind").$type<SessionKind>().notNull(),
  parentSessionId: text("parent_session_id"),
  parentCallItemId: integer("parent_call_item_id"),
  createdAt: text("created_at").notNull(),
  lastActiveAt: text("last_active_at").notNull(),
  title: text("title").notNull(),
  mode: text("mode").$type<Mode>().notNull(),
  tasks: text("tasks", { mode: "json" }).$type<Task[]>().notNull(),
  prompt: text("prompt", { mode: "json" }).$type<SessionPrompt>().notNull(),
  finishedAt: text("finished_at"),
  outcome: text("outcome", { mode: "json" }).$type<SessionResult>(),
});

export const runs = sqliteTable(
  "runs",
  {
    sessionId: text("session_id")
      .notNull()
      .references(() => sessions.sessionId),
    runIndex: integer("run_index").notNull(),
    startedAt: text("started_at").notNull(),
    endedAt: text("ended_at"),
    endReason: text("end_reason").$type<RunEndReason>(),
  },
  (table) => [primaryKey({ columns: [table.sessionId, table.runIndex] })],
);

export const items = sqliteTable(
  "items",
  {
    // Items share one ID sequence across sessions, so ID order is history order.
    itemId: integer("item_id").primaryKey(),
    sessionId: text("session_id").notNull(),
    runIndex: integer("run_index").notNull(),
    turnIndex: integer("turn_index").notNull(),
    kind: text("kind").$type<ItemKind>().notNull(),
    callItemId: integer("call_item_id"),
    // The shape of content and metadata depends on kind, which a column can't express; storage casts on read.
    content: text("content", { mode: "json" }).$type<unknown>(),
    metadata: text("metadata", { mode: "json" }).$type<unknown>(),
    providerItem: text("provider_item", { mode: "json" }).$type<ProviderItem>(),
    createdAt: text("created_at").notNull(),
  },
  (table) => [
    foreignKey({ columns: [table.sessionId, table.runIndex], foreignColumns: [runs.sessionId, runs.runIndex] }),
    // Every item query starts from one session: this keeps its items together, in history order.
    index("items_session").on(table.sessionId, table.itemId),
  ],
);

// A session an engine has open. A row means held; no row means free. The holder is one storage
// connection; its process ID lets another process tell a crashed holder from a live one.
export const holds = sqliteTable("holds", {
  sessionId: text("session_id").primaryKey(),
  holder: text("holder").notNull(),
  pid: integer("pid").notNull(),
  // Only for debugging: nothing decides by it.
  heldAt: text("held_at").notNull(),
});
