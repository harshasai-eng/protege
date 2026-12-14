# Protege

Protege is an agent harness for recurring business work. This document describes
the contracts the implementation will follow. Most functions are still stubs.

## Modules

Each folder exposes its contract through `index.ts`. Import other folders
through that entry point. The same direction applies to types and values.

| Module | Responsibility |
| --- | --- |
| `cli` (planned) | Display the conversation and collect user input through the API |
| `api` | Coordinate setup, check readiness and assemble the engine |
| `session` | Coordinate runs and own the live conversation |
| `context` | Decide what the model sees and when to shrink the conversation |
| `tools` | Validate and execute calls |
| `permissions` | Allow, deny or request approval for an action |
| `prompts` | Supply text Protege adds to the conversation |
| `knowledge` | Retrieve relevant lessons during a run |
| `provider` | Translate model requests and responses |
| `storage` | Persist history, manage holds and store artifacts |
| `shell` | Manage the runtime and start processes |
| `config` | Locate the home folder and load settings and credentials |
| `protocol` | Define client handles, events, errors and shared vocabulary |

The CLI imports only `api`, which re-exports `protocol`. Internal modules
import `protocol` directly. It has no external module dependencies.

Session can use the other engine modules and infrastructure. Tools can use
permissions, prompts and shell. Context and knowledge can use prompts.
Provider uses storage's item types. Storage has no dependency on provider.

Pass callbacks down when a lower module needs help from session. For example,
a tool asks for approval through `ToolContext.ask`. Session queues the request
and matches the answer by tool call ID. Subagents share this queue but keep
their own histories. Requests are live only.

## Architecture enforcement

`src/architecture.test.ts` is the source of truth for allowed dependencies.
Four Vitest tests check import direction, access through `index.ts`, ownership
of restricted external dependencies and cycles in the allowed dependency map.
Type imports and runtime imports follow the same rules across folders.

## Startup and readiness (planned)

Interactive clients and workers follow the same startup rules. The API resolves
the home directory once and passes it to the modules that need it.

- A private `checkReadiness()` checks home, configuration, database, runtime
  and API key. It collects all problems with instructions for fixing each one.
- `createEngine()` uses the validated settings and key to assemble the engine.
  If anything is missing or outdated, it reports the problems. Normal startup
  never installs software or migrates databases.
- The user runs `protege setup` explicitly. `setup()` prepares the home folder,
  takes the setup lock, repairs what it can and checks readiness again.
  It reports anything requiring manual action, such as a missing API key.

Home, database and runtime each have separate check and prepare functions.
Reading a setting or key also validates it. Each loader returns a
`LoadResult<T>` containing either the value or a problem, so the engine can
reuse successful loads from its readiness check.

## Configuration and validation

`PROTEGE_HOME` overrides the default `~/.protege`. A missing or empty
`protege.yaml` uses these defaults, as do omitted settings.

```yaml
knowledge:
  retrieval: off
tools:
  search: off
```

Each setting independently accepts `off` or `protege`. Retrieval looks up
existing knowledge during a run. Learning from past sessions is deferred
to a separate background service that the user may initiate.

Zod validates the parsed YAML at runtime, rejects unknown settings and
supplies the inferred `Config` type. The planned tool validators will use
Zod for incoming arguments. The existing JSON checks verify compatibility
of declared types at compile time.

Keep secrets out of YAML. The planned API key loader checks
`PROTEGE_API_KEY` in the environment first, then the home folder's `.env`.
Readiness checks for presence without contacting the provider.

## Following a conversation

A **session** spans the conversation, including later visits. Each user message
starts a **run**. Each **turn** of the agent loop includes a model call and
any resulting tool execution. Each entry in the history is an **item**.

For example, asking Protege to read a file can take two turns in one run.
The first records the message, a tool call and its output. The second records
the assistant's answer. A follow-up starts a new run at turn one.

1. The API builds the dependencies once. Creating a session leaves it in memory.
2. On the first run, storage saves the session, run and user message together.
3. Before the first request of each run, refresh the saved `SessionPrompt`
   if the Protege version changed. It contains instructions and tool definitions.
4. Build the model's view. If shrinking produces a clear or compaction, save it
   and rebuild the view. Always preserve the latest turn.
5. On the first request, optionally search for knowledge and tools. Add a
   reminder if needed. Save new items together and refresh the view.
6. Load images just before the call. Save the model response items, then
   execute any tool calls if generation finished normally. Save artifacts
   before the outputs that reference them. Repeat from step 4 after tools.
7. End the run. An early stop records missing tool outputs and a stopped item.
   A completed run needs no stopped item.

A model can finish generating while the run continues. A run can finish
while the session stays open. Marking an interactive session records its
outcome and closes it. Releasing it allows a later resume. Resume repairs
unfinished runs before returning the opening snapshot.

Workers run once in Auto mode without user requests or resume.

## Item ownership

```text
Internal modules                 Provider
     ItemBody                 ModelResponseItem
         └────────────┬───────────────┘
                   Session
                   NewItem
                      ↓
                   Storage
                  StoredItem
                      ↓
                   Session
                 /         \
           via context      \
                ↓            ↓
       ModelRequestItem    ClientItem
```

The adapter translates native output into Protege's vocabulary and preserves
the original in `providerItem`. Session supplies metadata such as tool titles
and attaches response usage to the first item. It supplies the turn number
for every item. Storage assigns IDs and timestamps and records the run.

Session alone saves items and artifacts, changes mode and tasks, and owns
the in-memory history. After each save it appends the returned items and
publishes them. Storage keeps history append-only. Context is stateless.

- **Model** — Starting from the full history, context applies compactions
  and clears. The adapter sends only the fields its API needs.
- **Client** — Every saved item in that session has the same public ID and
  representation live and on resume. Include reminder and knowledge text.
  Markers can signal reasoning without revealing native data. The client
  chooses what to display.

Calls can fail before a stream starts. Once started, a stream ends with
`setup_result` or `run_result`. Handles stay local. The protocol and storage
JSON checks verify public data and persisted bodies at compile time.
Opaque provider data is outside that guarantee.

## Provider boundary

A provider adapter implements one `ModelAttempt`. It handles native settings,
serialization, failure classification and retry hints. The shared `CallModel`
owns retry timing, cancellation coordination and retry notifications.
Only the adapter should know about the provider SDK.

## Naming

1. Name types for the concept they represent.
2. Name functions for the action they perform.
3. Use one word consistently for each concept, such as response.
4. Choose names that make sense at the import site.
5. Prefer explicit shapes. Derive types when doing so protects an invariant.
