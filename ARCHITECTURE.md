# Protege

Protege is an agent harness for recurring business work. This document
describes the contracts the implementation follows and the reasons for them.

## Modules

Each folder exposes its contract through `index.ts`. Import other folders
through that entry point. The same direction applies to types and values.

| Module | Responsibility |
| --- | --- |
| `cli` | Display the conversation and collect user input through the API |
| `api` | Expose the complete public API, implement engine operations and assemble dependencies |
| `session` | Implement the public session handle, coordinate runs and own the live conversation |
| `context` | Decide what the model sees and when to compact the conversation |
| `tools` | Validate, authorize and execute calls, and search for the ones a task needs |
| `mcp` | Start MCP servers, list their tools and call them |
| `prompts` | Supply text Protege adds to the conversation |
| `knowledge` | Find what Protege has learned that a task needs |
| `provider` | Translate model requests and responses |
| `storage` | Persist history, manage holds and store artifacts |
| `workspace` | Manage the runtime and access to the user's files and execution environment |
| `config` | Locate the home folder and load settings and credentials |
| `protocol` | Define public contracts and shared vocabulary |
| `utils` | Hold small helpers that import nothing, one topic per file |

The CLI imports only `api`, which re-exports `protocol`. Internal modules
import `protocol` directly; it imports nothing.

Session can use every module except `api`, `cli` and `mcp`. The API assembles
the engine, so it also uses config, storage, provider, workspace, the tool
runner, mcp to start the servers, context to size the tools it offers and
knowledge to create it. Tools can use prompts, storage types, workspace and
mcp. Context and knowledge can use prompts. Provider uses storage's item
types; storage has no dependency on provider. Workspace imports the
`ProtegePaths` type from config. `utils` holds what no module owns:
`stopGroup`, which workspace and mcp both use to stop the processes they
start, and `firstLine`, which tools and session use for titles.

`src/architecture.test.ts` is the source of truth for allowed dependencies.
Its tests check import direction, access through `index.ts`, ownership of
restricted external dependencies and cycles in the allowed map. Type imports
follow the same rules as runtime imports.

Pass callbacks down when a lower module needs help from session. For example,
a tool asks for approval through `ToolContext.ask`. Session queues the request
and matches the answer by tool call ID. Sub-agents share this queue but keep
their own histories. Requests are live only.

A request waits until it is answered, the run is cancelled or the session is
released; it never times out. `respond` ignores a call that isn't waiting and
refuses an answer of the wrong kind or length with `invalid_request`, leaving
the request waiting. Cancelling wakes the waiting tool, which returns a
`cancelled` output, and the run then finishes as usual. If Protege stops while
a request waits, resume marks the call `interrupted`.

## Domains, workspaces and sessions

A domain is an area of knowledge and learning. A workspace supplies files and
an execution environment. A session is a conversation within one domain and
one workspace. Several domains can use the same workspace, and a domain can
span workspaces. Each conversation has its own session ID.

A domain name is trimmed, then must be 1 to 50 characters of ASCII letters,
digits, spaces, `-` and `_`, start with a letter or digit (`isDomainName` in
`protocol`), and be unused, ignoring case; otherwise `createDomain` fails with
`invalid_name`, naming the first rule it breaks. The name is also the domain's
knowledge folder, so it must be a plain folder name on every filesystem: no
separators, no hidden or relative folders, nothing that reads as a flag. ASCII
because SQLite's `NOCASE` folds only ASCII letters while macOS folders ignore
case for all of them, and because macOS and Linux disagree on whether "é"
written two ways is one name. Knowledge checks the name again before reading,
so no name can lead outside its folder. Domains are listed most recently used
first: by their sessions' latest activity, or their creation if they have
none.

For local workspaces the API normalizes the directory to an absolute path with
`localWorkspaceId` before creating, listing or resuming sessions, and the
sandbox uses that path as the root. Storage records it as `workspaceId`
without registration or a workspace table. A cloud workspace could use another
ID scheme behind the same `Workspace` interface.

Session owns the mode. At the start of each tool batch it creates a workspace:
read-only for Plan, read-write for Ask and Auto, so a mode change applies from
the next batch. Tools receive it through `ToolContext.workspace` and read
session artifacts through `ToolContext.readArtifact`; Protege's own storage
stays outside the workspace.

## Workspace and sandbox

Workspace owns path containment, protected paths and execution restrictions.
Sandboxing is an implementation mechanism inside workspace. If a required
restriction can't be enforced, the operation fails closed: a Plan command
never starts without read-only enforcement. Path normalization alone provides
no containment.

Protege runs on macOS and Linux, both sandboxed through
`@anthropic-ai/sandbox-runtime`: Seatbelt on macOS, bubblewrap with a seccomp
filter on Linux. The policy is the same on both and is data in
`buildSandboxConfig`: hide the whole filesystem, then allow back the
workspace, the managed runtime and what every command needs from the system to
start. Only that last list differs by platform (`systemReadPaths`); on Linux
it is `/bin`, `/sbin`, `/usr`, `/etc`, `/lib` and `/lib64`, a missing path
being ignored, plus the library's seccomp helper, which runs inside the
sandbox. The runtime is readable and never writable, even inside a writable
workspace. The app and home folders are denied, and protected names (`.env`,
`.git`, `.ssh` and other credentials) are denied anywhere in the workspace.
There is no network. Each invocation gets its own temporary folder for
settings and `HOME`, and a `PATH` that puts managed Python and ripgrep ahead
of system commands; on Linux the library also runs that ripgrep before each
command to find the protected files, since bubblewrap takes only concrete
paths. Workspace owns `runtimePaths()`, which locates the executables for the
builder, readiness checks and sandbox.

On Linux the same policy holds in three weaker ways, accepted rather than
worked around. A protected name below the workspace's top is protected only if
it exists when the command starts, so a command can create a new `sub/.env`;
the names at the top are blocked even when absent, and the library always
blocks the hooks and config of the repositories it finds. A hidden path looks
missing (`not_found`, "No such file"), where macOS reports
`permission_denied`, so the model can't tell blocked from missing. And a
hidden path is an empty private folder, so a write there succeeds and is lost
when the command ends: no host file changes, but the model may be told it
worked. That is accepted because the instructions keep the model in the
workspace, and no check in the file tools could change it for `run_command`.
The file helper reports the two errors only Linux's sandbox raises, EROFS in a
read-only workspace and EBUSY for replacing a protected file, as
`permission_denied`.

Inside a container, bubblewrap needs the namespaces the container's defaults
forbid: Docker needs `--security-opt seccomp=unconfined`,
`apparmor=unconfined` and `systempaths=unconfined`, not `--privileged`, and
`--init` to clean up stopped processes. The sandbox runs bubblewrap and socat
from `/usr/bin` or `/bin`. A cloud server would more likely make the container
the sandbox, one per workspace, behind the same `Workspace` interface.

A command runs in a process group of its own. Stopping it, on a timeout or
cancellation, sends SIGTERM to the group, waits up to 2 seconds for the
command's output to close (the child's `close` event, which waits for every
process still holding it), and sends SIGKILL to the group only if it hasn't.
Nothing asks whether the group still exists, since on macOS that can fail with
EPERM while its processes are dying. A descendant that ignores SIGTERM and
doesn't hold the output is left running; one that holds it is killed. Killing
the rest as soon as the main process closes would cut short programs still
cleaning up after a wrapper such as `sh` has gone. `stopGroup` in `utils` does
this for workspace and for mcp's local servers; only ESRCH and EPERM from a
signal are ignored, so a platform where `process.kill(-pid)` means something
else fails loudly.

On Linux a stop early in a command's start can hit a race in bubblewrap: its
inner process, the sandbox's PID 1, ties its life to the outer one with
`--die-with-parent` only at the end of its setup, and as a namespace's PID 1
it ignores SIGTERM. A SIGTERM that kills the outer one in that window leaves
the inner one orphaned in a session of its own, which a stop's signals don't
reach. It runs the command to its end and stays, with the sandbox's two
`socat` relays, until the machine restarts, holding the command's output all
along. So once a stopped command's launcher has exited, the output gets 2 more
seconds to close, and then Protege closes its own ends: a stop always
finishes, in at most about 4 seconds, as Codex's 2-second drain deadline does
for the same bubblewrap. What the orphan does stays inside its sandbox, and
macOS doesn't have the race. Killing it, by the run's HOME, which every
process of a run inherits, is possible on Linux but left out: a cloud
deployment's container sandbox has no such race. A test provokes the race 50
times on Linux, since it can't be staged from inside a command. The race is
tracked upstream as containers/bubblewrap#856 and
anthropics/sandbox-runtime#821; once both are fixed, the 2-second wait can go.

After an abnormal end (a crash, `kill -9`, the terminal closing) nothing stops
a running command or server: most exit when their stdin ends or their next
write finds no reader. There is no exit hook, since Node runs one only for a
crash, not a signal.

## Tools

The workspace tools are `read_file` (text with an optional line offset and
limit), `write_file` (create or replace text), `edit_file` (a targeted text
change), `view_image`, `grep`, `glob` and `run_command`. Ripgrep powers
content search and file discovery. Listings, deletion, moves and renames use
`run_command`. Managed Python libraries handle Office documents and PDFs.

File operations run inside the same sandbox as commands, under the same
restrictions. Workspace starts managed Python on
`runtime/helpers/file_operations.py`, writes one JSON request to stdin and
reads one JSON response from stdout. Expected failures, such as a missing
file, are responses; a crash exits non-zero and workspace throws. Zod
validates every response. Output over the sandbox limit is `too_large` without
parsing. Every operation pays the sandbox startup cost (about 200 ms). Any
change to the helper protocol bumps `RUNTIME_VERSION`, so `checkRuntime()`
rejects an installed runtime with an older helper.

- `read_file` returns only the requested lines, with their original endings.
  There is no line count: past EOF it returns fewer lines or none. It stops
  after the limit and reports `too_large` when the requested lines pass 1 MiB,
  a guard against huge files rather than a context limit.
- `write_file` creates or replaces a UTF-8 file and any missing parent
  folders. Overwriting is allowed because create-only would protect little:
  Ask approves every write and Auto lets `run_command` write anyway.
- `edit_file` replaces one exact occurrence of the old text; in a file that
  uses `\r\n` it converts the edit's line endings to match. Uniqueness uses a
  non-overlapping count, so `aa` in `aaa` counts once and the first match is
  replaced.
- Both writers write a private temporary file beside the target, give it the
  target's permissions (or the umask's for a new file) and rename it into
  place, so a killed helper can leave a hidden temp file, never a partial
  target. Both follow symlinks.
- `view_image` decodes with Pillow, which tells the format from the content,
  whatever the file's name; anything Pillow can't open or decode (not an
  image, damaged, or a format it lacks, such as HEIC) is `not_image`. The
  image comes back upright, at most 2048 px on its long edge, JPEG for JPEG
  sources and PNG otherwise, without metadata. A palette image being shrunk is
  first turned to full color, so a screenshot's thin lines are averaged rather
  than dropped. Every image is replayed in each later request, so it is kept
  under 5 MB of base64, well under providers' 10 MB: a PNG over that, such as
  a photo saved as PNG, becomes a JPEG at quality 85, which at 2048 px fits
  even for pure noise (about 4.2 MB). An image still over is `too_large`,
  never a partial image. `read_file` on a file that isn't UTF-8 text says to
  use `view_image` for an image. The image stays base64 from the helper to the
  model, stored inline in its tool output item, so history alone rebuilds any
  request. If loading a session's images becomes slow, they can move to a
  table referenced by hash; only storage and context would change.
- `grep` and `glob` run ripgrep from the helper. Results are sorted by path
  and skip hidden files and anything in `.gitignore` or `.ignore`, even
  outside a git repository. A glob is an rg override, so it can include an
  ignored file it matches; a trailing `!.*` keeps hidden files out regardless,
  and every protected name is hidden, so searches avoid sandbox denials.
  `grep` returns at most 100 lines, each cut to 200 characters, and `glob` at
  most 300 paths: small enough that a full result fits under `capToolOutput`,
  which refuses a search output whole. Both set `truncated` when they hit the
  cap, keep what they found, and return the first 4 KiB of ripgrep's
  diagnostic in `warning`. Invalid patterns are an error.
- `run_command` runs without network access. It stops after 120 seconds unless
  the model sets `timeoutSeconds`, at most 600. The output ends with how the
  command ended. A non-zero exit code is information for the model, not a tool
  error; only a timeout or cancellation is.

`capToolOutput` limits each tool output to 50,000 characters, since outputs
accumulate within a run. Each tool chooses what happens over the limit.
`run_command`'s output may not be reproducible, so session saves it whole as
an artifact and the model gets its first and last 25,000 characters around a
note naming the artifact, so a bigger output never shows less than a smaller
one. Reads, searches and images can be repeated more narrowly, so they return
an error instead. There is no per-turn budget: when parallel outputs overflow
the context, compaction handles it.

Each tool has one Zod schema. It generates the definition the model sees and
checks the arguments the model sends back. Every field is required, with null
for "not given", and no others, which is what strict tool calling accepts. The
runner checks a call once and binds the checked arguments to its title,
approval request and run. A call that can't be checked returns `invalid_call`
before the permission gate. `createTools(extra)` builds the runner: one map of
every tool the engine can run, the built-ins plus `extra`, such as MCP tools,
with the same `title`, `overflow` and `run` for all of them. Session imports
the built-in list, which the prompt lists, and receives `tools` as a
dependency, like `provider`.

Authorization is `checkPermission(mode, effect)` in `tools`. Reads run in
every mode. Ask asks through `ToolContext.ask` for writes and commands; Auto
runs both. Plan declines writes and runs commands in a read-only workspace.
Workspace failures return the helper's message to the model.

Session tools work through `ToolContext` rather than the workspace, so they
are reads: allowed in every mode and never gated.

- `ask_user` asks one to four questions with two to four options each; the
  answer has one entry per question, `null` for one the user skipped, which
  the model sees as skipped.
- `submit_plan` asks the user to approve the plan the model has just written
  as an assistant item; it works in any mode. Approval switches to the mode
  the user picks, saved and emitted as `mode_changed`, from the next tool
  batch; a decline returns the feedback.
- `read_artifact` reads a file session saved, such as a cut command's full
  output, by line offset and limit. The sandbox denies the home folder, so
  it's the only way to reach artifacts.

Only interactive sessions ask the user, so workers and sub-agents are not
offered `ask_user` or `submit_plan` and refuse `setMode`. The runner refuses a
tool the session doesn't offer as `invalid_call`. A client's `setMode` before
the first run is saved by `beginRun` with the session.

`call_agent` takes a short `description`, shown as the call's title, and a
`task`, at most as long as a message (`MAX_MESSAGE_CHARS`, in `protocol`), so
a longer one goes back to the model as `invalid_call` rather than failing in
the sub-agent's run. Session starts a sub-agent: a session of kind `subagent`, saved with
its parent session and tool call, running the same loop with its own history,
prompt and artifacts. Its only message is the task. The call waits for it to
end and returns its last assistant text, or which way it stopped, as
`cancelled` or `failed`. It shares three things with its parent: it reads the
parent's mode live, it uses the parent's request queue (item IDs are unique
across sessions, so the parent's `respond` answers it), and cancelling the
parent cancels it. The parent forwards only its `request` events, since events
carry no session ID. Sub-agents can't call `call_agent`, and calls run one at
a time. `call_agent` is a read, since each tool the sub-agent calls is gated,
and an over-long reply becomes an artifact. Resume never reopens sub-agents.

## Installation and readiness

Run `npm run build:runtime` before `npm run installer`. The build script in
`runtime/build.ts` uses uv to assemble Python under `dist/runtime/python/` for
the build machine's OS and architecture and copies `runtime/helpers/` to
`dist/runtime/helpers/`. It downloads ripgrep's release for the platform
(macOS arm64, Linux arm64 or x64), checked against its SHA-256. Each target
needs its own build, with a uv recent enough to know the Python version
(0.11.2 is; 0.9.5 isn't). The builder removes the old version file first and
writes a new one only after checking the Python and ripgrep versions and
creating a small image with Pillow.

The development installer checks a staged copy in `.local/runtime.tmp/` before
replacing `.local/runtime/`, even for same-version repairs. It keeps the
previous runtime in `.local/runtime.old/` until activation succeeds, restores
it if activation fails, and restores it first if an earlier install was
interrupted between renames. Run one installer at a time.

Workspace defines `RUNTIME_VERSION` independently of the application version.
`checkRuntime()` compares the installed `version` file with it and checks that
Python and ripgrep are executable files and the helpers exist. It starts no
processes.

Config defines `ProtegePaths` (app, runtime and home). `installPaths()` says
where this copy runs from: in a bundle, marked by `bundle.json` beside its
`dist/`, the app is that folder and the runtime sits beside it; anywhere else
`developmentPaths()`, the repo's `.local/`. The repo has `runtime/` and
`dist/` too, so only the marker decides. The home is `~/.protege`, or
`PROTEGE_HOME` (`homeFolder()`), one home for both. The runtime is never
inside the app: macOS's sandbox keeps a folder denied within one that's
allowed, as the workspace is when it holds the install, so a runtime inside
the app would then be unreadable. `createEngine()` and `setUp()` take these
paths; tests pass their own, so they never touch the real home. Callers pass
individual paths to operations that need only one.

`checkReadiness()`, shared by `setUp()` and `createEngine()`, checks the home,
configuration, database, runtime, sandbox and API key, and reports every
problem at once, one line each, with how to fix it; a problem `protege setup`
fixes says to run it. It changes nothing: the database check opens the file
read-only, and the key is checked for presence without contacting the
provider. The key is checked only once the config has loaded, since an invalid
one can't say which key to look for. The sandbox is checked once the runtime
passes, since it uses the runtime's ripgrep: `checkSandbox()` runs the
library's own check of what it needs, on both platforms so a later requirement
is picked up, and on Linux one real sandboxed command, since a hand-written
trial of bubblewrap once passed while every command failed.

On Ubuntu 24.04 readiness says to turn off the restriction on unprivileged
user namespaces, which applies machine-wide; an AppArmor profile for
bubblewrap alone would be narrower. Ubuntu 25.04 and later aren't supported
yet: their `bwrap-userns-restrict` profile denies bubblewrap's children any
capability, and the library's seccomp helper needs one to set up the nested
namespace it runs the command in, so every command fails (sandbox-runtime
issue #429). Turning off the namespace restriction doesn't help. Machine-level
workarounds are removing that profile, or a root-owned copy of bubblewrap with
a profile of its own, chosen with the library's `bwrapPath`. The library's
fix, a `seccomp.bwrapPid1` mode, is to be adopted when it ships. Neither
installer installs system packages: readiness names bubblewrap and socat and
the command for them.

`setUp()` prepares the home (created if missing and made private, `0700`), the
key file, the config and the database, each kept if it's there, then returns
what readiness still reports, such as a missing key. The development installer
installs the runtime, then calls it; a bundle runs it as `protege setup`,
which prints the result and exits 0 when ready and 3 when not (1 is Node's own
code for a crash); any other argument prints the usage and exits 2.

`createEngine()` runs the same check and throws `ApiError("not_ready")` with
every problem. Otherwise it reuses the config and key, opens storage, and
builds the session dependencies once: the paths, the version from
`package.json`, storage, the provider, knowledge, the tool runner, the config
and the notices. Every session it starts shares them. Each loader returns a
`LoadResult<T>`, a value or a problem, which is how the engine reuses what
readiness loaded. Startup never installs software or migrates databases.

Typechecking includes the installer and runtime builder; the application build
compiles only `src/`. The installed-runtime tests run when `.local/runtime/`
exists. CI runs on macOS and Ubuntu 24.04, building the runtime first; on
Ubuntu it installs bubblewrap and socat and turns off the namespace
restriction.

### Distribution

A release is a bundle per platform (`protege-linux-x64.tar.gz`, `linux-arm64`,
`darwin-arm64`) that brings everything Protege needs except the Linux
sandbox's system packages:

```
protege/
  bin/protege   the launcher: the bundle's Node on app/dist/cli/main.js
  app/          dist/ (compiled), node_modules/ (production), node/ (Node
                26.15.0, pinned with its SHA-256s), package.json, bundle.json
  runtime/      Python, Pillow, ripgrep and the helpers
```

It runs compiled JavaScript, so it needs neither `tsx` nor TypeScript; the
repo keeps running the sources through `tsx` (`src/cli/index.ts`, left out of
the build). `npm run bundle` (`bundle/build.ts`) assembles one for the machine
it runs on, after `npm run build:runtime`, compiling the code into the bundle
itself so nothing stale in `dist/` can ship. A `v*` tag runs
`.github/workflows/release.yml`: each platform's runner builds its bundle,
installs it with `install.sh` into a fresh home and runs its `protege setup`
with a placeholder key, which must pass, sandbox included; then one job checks
the tag is `v` plus `package.json`'s version, writes `SHA256SUMS` and
publishes the bundles, the sums and `install.sh` as a GitHub Release. Run by
hand, the workflow builds and tests without publishing.

```sh
curl -fsSL https://github.com/harshasai-eng/protege/releases/latest/download/install.sh | sh
```

This installs or upgrades. It picks the platform, downloads and checks the
bundle (`PROTEGE_BUNDLE=<file>` installs a local one instead, for testing),
unpacks it to `~/.local/share/protege/<version>/` and runs that folder's
`protege setup` before anything points at it, so a bundle that can't run
leaves the installed version in use. Then it points `current` at the version,
links `~/.local/bin/protege` to `current`, and deletes all but this version
and the one before: the launcher follows its links, so a session still running
from the old version keeps its folder. It never touches `~/.protege` beyond
what setup prepares.

## Configuration

A missing or empty `protege.yaml` uses the defaults, as does an omitted
setting. The installer writes one with every setting at its default, so they
can be seen and changed, and never overwrites one that exists.

```yaml
provider: openai
knowledge: off
tool_search: off
classifier: model
```

- `provider` is `openai` or `anthropic`, the model provider Protege uses.
- `knowledge` and `tool_search` are each `off` or `on`: whether a run uses
  what Protege has learned about its task, and whether the model searches for
  the MCP tools it needs rather than being offered the first that fit (see
  Knowledge and tool search).
- `classifier` is `model` or `decisions`: how yes/no questions are answered
  (see Provider boundary). `decisions` needs `provider: openai`, a rule
  `loadConfig` checks after the schema, since it spans two settings.

The settings say what the user wants or has, not which implementation to
compare. Zod validates the parsed YAML, rejects unknown settings and supplies
the inferred `Config` type, so a setting and its default are written once, in
the schema. Settings are resolved in one place (`loadConfig`). When a server
exists, organization settings become a layer above the user's file, resolved
there too, so nothing that reads a setting changes.

Secrets stay out of YAML. `loadEnvValues` looks a name up in the environment
first, then the home folder's `.env`, a blank value counting as unset; `.env`
is read only when the environment lacks a name. The API key loader uses it for
the chosen provider's usual variable, `OPENAI_API_KEY` or `ANTHROPIC_API_KEY`,
so a key exported in the shell wins over the one in `.env`; MCP servers use it
too. The installer creates that `.env` if it's missing, private to the user
(`0600`), with a comment and an empty line for each provider's key; an empty
value reads as no key, so readiness keeps reporting it. It never overwrites an
existing `.env`.

MCP servers are listed by name under `mcp_servers`:

```yaml
mcp_servers:
  github:
    command: npx
    args: ["-y", "@modelcontextprotocol/server-github"]
    env: [GITHUB_PERSONAL_ACCESS_TOKEN]
  docs:
    url: https://docs.example.com/mcp
    bearer_token_env: DOCS_TOKEN
```

An entry with a `url` is a remote server; any other is local and needs
`command`. There is no `type`: the fields say which. Each kind is strict, so a
setting of the other kind (`env` beside `url`, `bearer_token_env` beside
`command`) is a mistake like any misspelling. `args` and `env` default to
empty, and `env` lists variable names only, never values, as
`bearer_token_env` names the variable that holds the token. `url` must be a
URL; its scheme isn't checked, since keeping a token off plain HTTP is the
user's choice. Names are kept as written; the MCP catalog cleans them.
`loadConfig` reads the servers from the parsed document rather than a plain
object, whose integer-like keys (`2`) would come first, so `Config.mcpServers`
keeps the file's order. Each entry is checked on its own: a mistake leaves out
that server and adds a line to `Config.mcpProblems`, such as `MCP server typo
didn't start: Unrecognized key: "comand"`, since one server's typo shouldn't
stop the others. A misspelled setting is named before the required one it
leaves missing. Everything else in the file stays strict: broken YAML
(including a name used twice), an unknown setting or a bad value fails
readiness.

## Following a conversation

A **session** spans the conversation, including later visits. Each user
message starts a **run**. Each **turn** of the agent loop includes a model
call and any resulting tool execution. Each entry in the history is an
**item**.

For example, asking Protege to read a file can take two turns in one run. The
first records the message, a tool call and its output. The second records the
assistant's answer. A follow-up starts a new run at turn one.

1. The API builds the dependencies once. Creating a session leaves it in
   memory.
2. On the first run, storage saves the session, run and user message together.
3. Use the session's `SessionPrompt`: its instructions and tool definitions. A
   resumed session's prompt was refreshed on resume if another version of
   Protege saved it; within one process the version can't change.
4. If the estimate is over the provider's budget, compact: save the compaction
   and drop what it replaced from memory.
5. If it's time to search (a run's first call, or the first after a
   compaction), find the lessons the task needs and, without tool search, add
   the engine's tools. Add a reminder if needed. Save new items together.
6. Call the model. Save the response items, then execute any tool calls if
   generation finished normally. Save artifacts before the outputs that
   reference them, and the tools `search_tools` found with its output. Repeat
   from step 4 after tools.
7. End the run. An early stop records missing tool outputs and a stopped item.
   A completed run needs no stopped item.

A model can finish generating while the run continues. A run can finish while
the session stays open. Finishing an interactive session records its outcome
and finishes it for good. Releasing it allows a later resume. Workers run once
in Auto mode without user requests or resume.

`resumeSession` holds the session first, then reads it once: while it holds,
nothing else can change it, so there's no gap between checking and acting.
`holdSession` knows nothing about sessions, so an ID that isn't resumable is
held for a moment and released. A session that doesn't exist, isn't
interactive, is finished, or belongs to another workspace fails with
`not_found`; one held by a live process fails with `in_use`. Any failure after
the hold releases it before the error passes on. An unfinished run, left by a
crash, ends the way a stop would have: every unanswered call gets
`TOOL_NOT_RUN` with the error `interrupted`, a stopped item follows saying a
tool may have partly run, and the run ends `interrupted`. A prompt saved by
another Protege version is rebuilt for the session's kind and saved, costing
one cache miss after an upgrade. The session then starts from its saved mode
and the history since its latest compaction, and `info.items` holds those
items as the client sees them live. A new and a resumed session share one
implementation; only their starting state differs.

`Session.finish(outcome, note?)` records how an interactive session went, for
learning later, and finishes it: a finished session is never listed or resumed
again. It is refused with `invalid_request` for a worker or sub-agent, before
the first run, after release, and while a run is going, since finishing work
in progress is almost certainly a mistake; the client cancels first if it
means it. The note is trimmed, a blank one is none, and one over 2,000
characters is `too_long`, with nothing saved. Finishing refuses new work while
it saves; if the save fails, the session stays open and held so it can be
tried again. Then it lets go exactly as release does. Storage's
`finishSession` changes only an open session.

`Session.release()` refuses new work at once, cancels a run that's going,
waits for it to end and save its end, then lets go of the hold. After that
`run`, `setMode` and `respond` fail with `invalid_request`; a second release
does nothing. The engine keeps the sessions it has handed out in a set, and a
session tells it through `onRelease` once it has let go. `disconnect()`
releases every one, then closes the MCP servers and storage; a server would
call it when a client's connection drops, since that client can no longer
release its sessions. The CLI disconnects on every way out.

The instructions in a session's `SessionPrompt` don't change within a Protege
version, so they stay in the cached prefix; nothing that varies between runs,
such as the date, goes there. They are a shared base plus a section for the
session's kind. The base says what Protege is, how runs, modes, declined
calls, the sandbox and Protege's own notes work, and how to work. The kind's
section says who the session works for: an interactive session can ask the
user and submits plans for approval; a worker runs unattended, and its final
reply is the record of the run; a sub-agent's task comes from another agent,
it can't ask the user, and its final reply is all that agent sees. How to use
a tool belongs in that tool's description, which only sessions offered the
tool see. Instructions name no tool their kind lacks, and reminders, which
every kind gets, name none that any kind lacks.

Context is stateless: it reads session's history, which is what the model
sees, and decides which items to add, and session saves them like any other
item. A `reminder` tells the model the facts that can change during a session,
which the instructions, fixed per version, can't carry: the mode, and with
tool search on, the MCP servers `search_tools` finds tools from
(`ReminderState`). Before each model call, `buildReminder` compares the
current state with the latest reminder in view, whose metadata holds
everything told so far, by value, never by its text. A fact that differs gets
its line (`modeText`, `mcpServersText`), and a reminder holds only those lines,
so a mode change doesn't repeat the servers. With no reminder in view, as on
the first call or after a compaction, nothing has been told: the mode always
gets a line, and the servers do when there are any. The mode changes during a
session; the servers change only between engines, when a session resumes on
one whose config or servers differ. They aren't saved on the session, as the
mode is: the mode is the user's choice, but the servers are a fact about this
engine, so the latest reminder is all the record they need. Reminders are
appended, never inserted, so the cached prefix stays the same.

Compaction comes before the reminder, and it is the only way the conversation
shrinks. Protege doesn't clear old tool outputs when the provider's cache goes
cold: a request after a long pause pays for its whole prefix once, later
requests read the cache again, and old outputs cost only cache reads until the
budget brings a compaction. Clearing would save little, and every clear
rewrites earlier history, which Anthropic's thinking blocks don't allow.

A compaction happens when the estimate is over the provider's budget
(OpenAI's: 200,000 tokens, under the 272K at which it bills a request at
double the input rate). The summary call is the same request with
`summaryInstruction` added, tools and `tool_choice` unchanged, so it reuses
the cached prefix; session reports it as `compacting`. The instruction asks
for fixed headings (goal, constraints and preferences, progress, key
decisions, next steps, critical context), so the work still open always has a
place in the summary; the previous summary is in view, so a later compaction
carries it forward. It relies on the instruction ("Answer in text only; don't
call any tools") rather than forbidding tools, which on Anthropic would miss
the cache for the whole conversation. An empty or cut-off summary is a
`provider_error`, and so is a reply that calls a tool, even with text, since
that text is likely a preamble. Any failure ends the run like a failed model
call. The compaction keeps only the latest user message, which `too_long`
bounds: the summary was written with everything else in view, and keeping no
calls means none loses its output. The view then shows that message, the
compaction and everything after it, in saved order; older reminders drop out
and a fresh one follows. The saved summary is the text the model reads: a
fixed opening saying what happened and what the model must do about it (found
tools are gone, so search again), then the summary. The mode, the server names
and the lessons need no word there, since Protege adds them again itself.

That rule, `sinceCompaction` in context, is also all a live session needs:
nothing older than the latest compaction is read again, and every call before
it was answered before it, so repair finds any unanswered calls after it.
Resume loads only that window (`listItemsSinceCompaction`, the same rule in
SQL), and after a live compaction session drops older items from memory, so a
session's memory stays bounded however long it runs. Older items stay saved; a
client that wants them for scrollback would need a call that lists items
before a given one. The estimate counts the instructions, tool definitions and
the text the model reads of each item at four characters a token, plus 3,000
per image, about a 2,048-px screenshot on Anthropic, whose largest images cost
up to 4,784. A compaction records the estimate before it, to compare with the
tokens the provider reported.

## Knowledge and tool search

Two searches find what a task needs, each in the module that holds its data.
They differ in who starts them. Knowledge is the harness's: session searches it
before the model starts, so the model gets the lessons without asking. Tools
are the model's: it calls `search_tools` when what it has isn't enough, as
Codex, Claude Code and pi do. The model reads the lessons, so it can put what
a lesson said into its query; the harness has no word on that, and a summary
made before the run couldn't know what the work would turn up.

Both have the same shape: an input, a `classify` and plain data back, best
first, empty when nothing fits.

```text
knowledge.search({ task, domain, exclude }, classify) → { pages: { id, text }[] }
tools.search({ query, exclude }, classify)            → { tools: ToolDefinition[] }
```

The input is what an MCP server of either would take, and `classify` stays out
of it: it's the provider's, bound by session to the run, where a server would
bring its own. `exclude` holds page ids or tool names, a tool's name being its
id. The search applies it, and session says what goes in it, since only the
caller knows what the model can still see: a search that remembered what it had
returned would hold back a page a compaction dropped. Session makes the items:
knowledge knows nothing of storage, and its item's text and metadata are
session's.

Knowledge also knows nothing of tools, so a knowledge service could be
portable: an MCP server with one tool the harness calls itself, hidden from the
model. A lesson may name tools, but only as advice in its text; the knowledge
item says only that a lesson may name a tool the model doesn't have, and
`search_tools`' description says to search for one, since how to use a tool
belongs in its description. Tool search needs more than its contract to be
portable: definitions returned by a server's tool can be read but not called,
where here session adds them to the view.

`createTools` binds the available tools, so a search is given only what to
look for. It returns at most 5; how it ranks is behind it: `classify` today,
keyword matching or anything else later.

**Knowledge, when.** Once a run starts, after the message is saved and before
its first model call, and again on the first call after a compaction, which
drops what search added. It comes after compaction, so results are never
compacted straight away, and before the reminder. The step first asks the
model for a task summary: the same request plus `TASK_SUMMARY_INSTRUCTION`, so
its prefix is cached. A summary fails like a compaction's (no text, cut off,
or a tool call) and ends the run before its first model call. With knowledge
off there is no summary call. The client sees `activity: "learning"`, then
`"working"`, which session sends before each of the loop's own model calls.

**Tools, when.** `search_tools` is a built-in every kind of session has, a
read, so it never asks. It's always in the prompt, so the prompt depends on
nothing but the version and the session's kind; with tool search off it answers
"Tool search is off: every tool you can use is already available.". The
reminder then names no servers, so the model rarely calls it, and only when a
lesson names a tool it lacks. A search asks `classify` one question per
available tool, the query as context: "Does the task need this tool? <name>:
<description>", with the description cut to 1,024 characters, as much as a
page's description may have, since an MCP server's can run long. Every tool is
asked about, those in view too, and dropped after, as with pages; tools at a
probability of 0.5 or more are kept, highest first, at most 5. When all are in
view, it makes no call. The search bounds itself by a count, as Anthropic's and
Codex's do, not by characters as the slice is: it answers which few tools fit a
query, where the slice answers how much goes in up front, and a count keeps a
vague query from adding dozens of small tools. So that 5 always fit the budget
below, `api` leaves out a tool too large for 5 like it to fit (about 10,000
characters each), as Claude Code caps each tool's description, and names it in
a startup notice; a big tool never takes good matches down with it. The output
names what was found ("Found 1 tool: mcp__notes__search. It's available now.")
or says "No new tools matched." (so a match already in view isn't mistaken for
no such tool); the model reads the definitions themselves in the `added_tools`
item.

`search_tools` returns the tools it found with its output
(`ToolResult.addedTools`), and the loop saves the two in one write, so a crash
or a cancel never leaves one without the other, and a later search in the same
turn finds them in the view. When the model calls tools in parallel, the
`added_tools` item can sit between two outputs: each adapter puts it where its
provider takes it. A compaction at the top of the loop can drop the tools
before the model used them; that's rare, and the compaction's text tells the
model to search again. Holding them until after the compaction avoided it, but
took a second place to look for what was found and a special case at the run's
end.

Each search excludes what the view already holds (`searchedFor`: page ids and
tool names) and returns only what's new, so nothing is added twice within a
compaction window, and an item is added only when there's something new. The
view is the record of what was added, so a compaction resets it to what the
task needs then; compaction never keeps search results, which could otherwise
grow past what it can bring down.

Limits come in two layers, as for tool outputs, which `capToolOutput` bounds
whoever produced them. A search owns relevance: how many it asks about and how
many it returns, which is what makes a result good, so another search, or a
service behind one, could choose differently. Knowledge asks about at most 400
pages and returns at most 5; tool search asks about at most 400 tools
(`MAX_TOOLS_ASKED`, which `api` also uses to choose the available tools) and
returns at most 5. Protege owns the budget: how much a result may add to the
view, a fact about the context, not the search. `context` holds it, as
`MAX_KNOWLEDGE_CHARS` and `MAX_ADDED_TOOLS_CHARS`, both 50,000, one tool
output's scale, and session checks every result where it enters the view
(`overSearchLimit`), knowing nothing of how the search ranked. Protege's own
searches keep within it by construction (5 pages of at most 8,000 characters; 5
tools no larger than a fifth of it each), so a result over it is a bug in the
search or a service that doesn't keep its word: it's left out whole, since half
a page or half a tool is worse than none, and counts as a failed search.

Every failed search takes one path (the provider down after its retries, a bad
answer, Anthropic's "prompt is too long", an account without the Decisions API,
a folder that can't be read, a result over the budget): it's logged, and told
in one form, "Knowledge search failed: the model provider couldn't be reached.
The task can continue without it." or "Tool search failed: …". Who hears
depends on who started the search: for knowledge, the user, in a notice; for
tools, the model, as `search_tools`' failed output. The words suit either,
since a knowledge server would tell a model. A cancel still ends the run
cancelled. A retry shows as `"retrying"` until the next model call.

Protege doesn't police a search's count, which is relevance, not budget.
Parallel searches in one turn are each checked alone, as parallel tool outputs
are and as other harnesses' searches are. The client sees the ids of a
knowledge item's pages and the names of the tools added, not the lessons or the
definitions.

A worker searches like an interactive session. A sub-agent doesn't search
knowledge: its parent did, and its task says what it needs. It inherits none
of its parent's added tools: it starts with what any session starts with, the
slice without tool search, or `search_tools` and the servers in its reminder
with it, so it finds what it needs itself, and the parent can name a tool in
the task to make that search easy.

**Pages.** `createKnowledge(home)`, which `api` makes once, keeps a domain's
knowledge as the `.md` files directly in `<home>/knowledge/<domain name>/`.
How it's kept is knowledge's own business: session gets back text and page
ids, with no word on the files. Knowledge checks the name itself
(`isDomainName`); a folder named for no domain is never read, a missing one is
no pages, and subfolders and other files are ignored. Nothing makes the folder
yet; while pages are written by hand, the user does. A page's id is its
filename without `.md`, made of the characters a domain name may use, which
keeps it safe in text and on screen and leaves out dotfiles; a link to a page
kept elsewhere works. Its frontmatter, between `---` lines, is YAML, as Agent
Skills' is, and holds a `description` of at most 1,024 characters: what the
page covers and when it applies, since it's all selection sees. A page written
by hand follows YAML's rules: a description holding a colon followed by a
space or the end of the line, or starting with a mark such as `[`, `*`, `@` or
`- `, must be quoted, and an unquoted ` #` starts a comment, which cuts the
description there. Aliases are followed. However it's written, a description
is read as one line: every run of whitespace, line breaks included, becomes
one space, so it fits the one line a page gets in a listing. Other fields are
ignored for now.
The body is one self-contained topic of specific lessons ("when X, do Y,
because Z"), at most 8,000 characters. A page that isn't usable (no
frontmatter, frontmatter that isn't valid YAML, a description that's missing
or isn't text, such as `42` or `true`, or a description or body that's empty or
too long) is left out, never trimmed. A page is chosen or skipped
whole, so what isn't always relevant together belongs on separate pages, and
pages whose descriptions overlap belong on one.

**Selection** is classification, not generation. Knowledge reads the pages
fresh on every search and makes no call when all are in view. Otherwise one
`classify` call asks, of every page, those in view too, whether the task needs
it, and code drops those in view after: a model judging a batch scores each
item against the rest, so a weak page judged only among what's left could look
good for being the best of it. Code keeps pages at a probability of 0.5 or
more, highest first, at most 5, so a result is at most about 40,000 characters,
within `MAX_KNOWLEDGE_CHARS` by construction. The text session makes of it is a
line framing the lessons, then each page as `<page id="…">`; its metadata
records the page ids, which are what's in view. Session binds `classify` to the
run as it does `callModel`, so a cancel reaches it and a retry shows.

A failed search never stops the work: the run goes on without lessons. A failed
task summary still ends it. A search asks about at most the first 400 pages by
id, one `classify` call's limit, and the rest are never found, without a
notice: Protege can't count the pages of a knowledge service that isn't its
own, and a domain that large is far off.

**Later.** Writing pages (learning), pages that always apply, linked reference
files and keyword or embedding search. Learning is a separate background
service the user may start, not part of a run. Learning will have to settle
who makes a domain's folder, how a person starts a page by hand, and what
learning may change in a page a person wrote. Seeing which pages knowledge
reads and which it skips, and why, belongs to knowledge too, such as a
`protege knowledge check`, rather than to notices. Pages are files people can
read and edit, found by a description and loaded whole, as skills are: learned
memory kept opaque is hard to trust or correct.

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
        ModelRequest       ClientItem
```

The adapter translates native output into Protege's vocabulary and preserves
the original in `providerItem`. Session supplies metadata such as tool titles
and the turn number, and attaches response usage to the first item. Storage
assigns IDs and timestamps and records the run.

Session alone saves items and artifacts, changes the mode, and owns the
in-memory history. After each save it appends the returned items and publishes
them. Storage keeps history append-only.

- **Model** — Session's history holds only what follows the latest compaction,
  and a request carries it as its items, without a copy: nothing is added to
  it while a call is in flight, so whatever keeps a request, such as a test's
  fake model, copies it. The adapter sends only the fields its API needs.
- **Client** — Every saved item has the same public ID and representation live
  and on resume, and on resume the client gets the items since the latest
  compaction, including the text Protege wrote: reminders and a compaction's
  summary, which is where a resumed history starts. Reasoning and items only a
  provider reads come as bare markers. The client chooses what to display.

A run can fail before it starts. Once started, `run` passes each event to the
caller's `onEvent` and always ends with `run_result`. The run never depends on
its listener. Items reach the client only after they are saved. Of the events,
only items are saved; the rest (`request`, `activity`, `mode_changed`,
`notice`, `run_result`) say what is happening now.

Cancel only asks a run to stop. The run checks its signal before each model
call and each tool; work in flight sees the signal itself. Every early exit
reaches one finish, which picks the end reason (`cancelled`, the provider's
reason or `internal_error`) and calls `endRun` once with an output for each
unanswered tool call and a stopped item. A reply cut off by its output limit
runs none of its tool calls. If the end can't be saved, the client still gets
`run_result` with `internal_error`, and resume repairs the run. Tool calls run
one at a time, and a run stops after 50 turns.

The engine is an in-process TypeScript API whose data is JSON, so a server can
expose it over JSON-RPC: methods become requests, session handles become IDs
and `onEvent` becomes notifications. Events come per run, not as a
session-long stream, so nothing reaches the client between runs. The protocol
and storage JSON checks verify public data and persisted bodies at compile
time; opaque provider data is outside that guarantee.

## Storage

Storage keeps everything except artifacts in one SQLite file,
`<home>/protege.db`, through `node:sqlite` and Drizzle ORM. The tables are
defined in TypeScript in `storage/schema.ts`, so every query is checked
against them at compile time and returns typed rows. Every value is a bound
parameter. Drizzle's `node:sqlite` driver exists only in its 1.0 release
candidate, so `drizzle-orm` and `drizzle-kit` are pinned to exactly
`1.0.0-rc.6`; stable Drizzle supports better-sqlite3, a native module Protege
doesn't ship. `package.json` overrides `drizzle-kit`'s optional peer
`oxc-parser` with the version the architecture test uses. Domains contain
sessions, sessions contain runs, and runs contain items; foreign keys enforce
that nesting.

Columns that identify or connect rows are fixed: IDs, session and run, turn,
kind, timestamps and a tool output's `call_item_id`. Variable payloads
(content, metadata, provider items, a session's prompt) are JSON text, and
NULL when absent. Provider data must be JSON-compatible; the adapter is
responsible for that. An item's content and metadata depend on its kind, which
a column can't express, so storage casts a row to the per-kind `StoredItem`
union on read. Domain names are unique ignoring case through a unique index on
`name COLLATE NOCASE`, and lookups compare the same way.

Items share one ID sequence across sessions, assigned by SQLite. Item order is
`item_id` order: IDs only grow and are never reused, since history is
append-only. An index on `items (session_id, item_id)` keeps each session's
items together in order. `listItemsSinceCompaction` is three indexed reads:
the latest compaction, the items it kept, and everything from it on; one query
joining the last two with `OR` would read the whole session.

`Storage` returns promises but runs SQL synchronously. A transaction runs from
`BEGIN IMMEDIATE` to `COMMIT` with no `await` in between and rolls back on any
error, so a save is all or nothing; Drizzle's types reject an async
transaction callback for a synchronous driver, so the compiler enforces that.
One connection serves the whole engine, so an `await` inside a transaction
would let other work's statements join it. `beginRun` saves a new session, its
run and the user's message in one transaction. Drizzle wraps a failed query's
error, so SQLite's own error is its `cause`.

The database runs in WAL mode, so readers and the writer don't block each
other. A connection that finds the write lock taken retries for up to 5 s,
then gives up with `SQLITE_BUSY`; `node:sqlite` is synchronous, so that wait
blocks the process, another reason transactions stay tiny. Every storage
method runs inside `translateBusy`, which turns that failure into
`ApiError("busy")`, so a public call that hits it fails with `busy` and saves
nothing. A run that hits it after starting ends `internal_error` and logs it.
Storage enforces integrity, not product limits: session rejects a message over
100,000 characters with `too_long` before anything is saved.

The schema changes through migrations. Edit `schema.ts`, then run `npm run
db:generate`: `drizzle-kit` compares it with the last migration's snapshot and
writes the next migration to `storage/migrations/`, committed with the code.
Until the first release, migrations may be collapsed into one `initial`
baseline, since no user's database depends on them. After it, a migration is
never edited or removed; a change is a new one. A new database replays every
migration from empty, so new and upgraded databases are built the same way.
Drizzle records applied migrations in `__drizzle_migrations`. History is
linear, so comparing how many migrations the database has applied with how
many this Protege knows says whether it's behind, current or ahead.

Only `prepareDatabase` creates or changes the database, and only `setUp()`
calls it. It refuses a database that's ahead (made by a newer Protege). One
that's behind is first copied with `VACUUM INTO` to
`protege.db.<applied>.bak`, never deleted automatically, and then Drizzle's
migrator applies every missing migration in one transaction, so a failure
leaves the database as it was. Run one setup at a time. A running Protege
keeps working through an additive migration; a destructive one needs it
stopped first. `checkDatabase` opens the file read-only and compares the
counts; `openStorage` opens an existing database and never creates one. The
bundle copies `storage/migrations/` beside the compiled code, since `tsc`
copies only TypeScript. A database made before Drizzle, or before a collapse,
may look current or ahead while its tables differ; delete it and run `protege
setup`. With one migration there is nothing to upgrade from, so the upgrade
and backup path has no test until the first migration after release adds one.

A hold says one engine has a session open, so two processes never append to it
at once, and resume never repairs a run another process is still running. A
row in `holds` means held: the session, the holder (a random ID made by each
`openStorage`, so two engines in one process are different holders) and its
process ID. Interactive and worker sessions are held from the transaction that
first saves them; a sub-agent is covered by its parent's hold. `holdSession`
reads and writes under one `BEGIN IMMEDIATE` lock, so two processes can't both
take a session: a live holder, this one included, means false, and a holder
whose process is gone is taken over. Liveness is `process.kill(pid, 0)`:
`ESRCH` is gone, and `EPERM` (another user's process) is alive. That works
only on one machine, and a reused process ID can make a stale hold look alive
until that process ends; a cloud version would use leases, or a server owning
sessions, behind the same `holdSession`. `releaseSession` deletes only this
holder's row and never throws, since it runs while cleaning up. A hold is a
door, not a wall: writes don't check it, so engines hold before opening,
saving or repairing.

Artifacts are files under `<home>/artifacts/<session>/`, one per tool call,
named like `57.txt`, written to a temporary file and renamed, so a reader
never sees half of one. `readArtifact` accepts only names of that shape,
because the model supplies them. Session saves an artifact before the output
that refers to it. `saveArtifact` and `readArtifact` are the seam for cloud
object storage.

## Errors, the log and notices

Some failures are deliberately swallowed so one problem doesn't break
something bigger: a listener that throws, a release that fails, a run's end
that can't be saved, a tool that throws. `logError(home, error, where)` keeps
a record of each, and of a run that ends `internal_error` or `provider_error`,
in `<home>/logs/error.log`: the time and where, then the stack and each error
it wraps. It never throws, writes nothing if the home folder is gone rather
than recreating it, and isn't awaited, so logging never holds anything up.
Past 1 MB the log moves to `error.log.1`, replacing the older one. Tools log
through `ToolContext.logError`, since they don't know where the home folder
is. Expected outcomes aren't logged: declined or invalid calls, cancels,
`provider_unavailable` (which is retried), and errors the client receives
(`busy`, `too_long`, `invalid_request`). The CLI ends with the message of an
engine refusal it didn't expect, such as `busy`, rather than a stack trace.

A notice is a line for the user when Protege keeps going but does less than it
was set up to do: a failure it chose to work around. A failure that stops a
run has a stop reason; one the model sees, such as a tool's or a stopped MCP
server's, is in the transcript; a bug or a cleanup failure that changes
nothing asked for goes to the error log alone. So wherever Protege logs a
failure and carries on, it also gives a notice, unless the model sees the
failure or it's only cleanup.

Notices reach the client on whichever channel is open when they're known.
`SessionInfo.notices`, in the answer to opening a session, holds what was found
when the engine started, in this order: mistakes in the config's server
entries, servers left out for a variable, servers that didn't start, and tools
left out, as "12 MCP tools didn't fit and aren't available: github (10), notes
(2)." without tool search, or with it "1 MCP tool is too large for tool search
and isn't available: notes (1)." and "Tool search covers the first 400 MCP
tools, so 12 aren't available: github (12)." During a run, a `notice` event
says it at once, in order with the rest: today only when a knowledge search
fails (see Knowledge and tool search); the details go to the error log. Neither
kind is saved or shown to the model, so a resumed session shows only the
engine's. Nothing can arrive between runs, and nothing needs to yet. A client
treats both kinds the same: the CLI prints each in yellow, and the worker as
progress.

## Provider boundary

A provider adapter implements attempts, each one try at one call: a
`ModelAttempt` for the conversation, and for yes/no questions either a
`ClassifyAttempt`, which asks a general model and which `createModelAnswer`
turns into an `AnswerAttempt`, or an `AnswerAttempt` directly, as the
Decisions adapter does. It handles native settings, serialization, failure
classification and retry hints. The shared `withRetries` owns retry timing,
cancellation and retry notifications for all of them. Only the adapter knows
the provider SDK. Each adapter is one file in `provider` named for its API,
`openai-responses.ts`, `anthropic-messages.ts` and `openai-decisions.ts`, and
`provider/index.ts` holds what they share, with the yes/no questions put to a
general model in `classify.ts`. Each client gets only the key Protege loaded,
sent to the provider's official address, with the SDK's retries off.

`createProvider(name, key, classifier)` gives `api` a `Provider`: its
`callModel`, its `classify` and `compactAboveTokens`, the estimate above which
the conversation is compacted. The budget comes from the adapter, since it has
to suit the model's context window and pricing.

`classify({ context, questions })` returns the probability that each
question's answer is yes, in order: knowledge asks whether each page applies
to the task, and tool search whether each tool fits the model's query. It is
cheap by design. `createClassify` holds the rules every way of answering shares: no
questions makes no call, more than 400 (the Decisions API's limit) is refused,
and a busy provider is retried as a model call is. It takes an
`AnswerAttempt`, one try at a probability for each question, of which there
are two kinds.

With `classifier: model`, `createModelAnswer` makes a general model the
classifier: `gpt-6-luna` without reasoning, or Claude Haiku 5.5 at low effort.
It builds the instruction (`CLASSIFY_INSTRUCTION`, which says to judge each
question on its own, since any number, none included, can be yes), one user
message with each question tagged `<question id="q1">` and then the context,
last, so the same questions about new context send the same cacheable start,
and a strict schema for a list of answers, each an id and a probability. The
adapter sends those three through its API, streamed and read whole like a
model call, and returns the reply's text. The schema names no question, so it
is the same whatever the count: an API builds a schema's grammar once and
reuses it, and Anthropic refused to build one naming 400 required ids. So
reading checks that every question was answered, and a reply that misses one
or doesn't parse is a `provider_error`, not a no, and isn't retried; nor is
one refused or cut off. Answers are read by id, not position; an id answered
twice keeps its last. Each is clamped to 0..1, since Anthropic's schemas
refuse `minimum` and `maximum`. The numbers are a model's estimates, not
calibrated probabilities.

With `classifier: decisions` (OpenAI only), `createDecisionsAnswer` asks
OpenAI's Decisions API, made for this: one request to `gpt-6-luna`, its only
model, with the context as the input and each question as a `predicate`, a
statement whose answer is the probability it's true. It needs no instruction,
message layout or schema, and answers as one reply, not streamed. Its errors
are classified as the Responses adapter's are. Answers come in question order,
each clamped to 0..1; a count that's off, or an answer of another type, is a
`provider_error`. A refused question counts as no, 0, unlike the model path,
where a refusal is the whole reply's: here the model declines one question and
answers the rest, and failing the call would cost every other answer. Its
`choice` and `score` types aren't used: a choice spreads one probability
across the options, so pages would be judged against each other, and a score's
levels add nothing a probability doesn't give yet. A cutoff set from labeled
examples waits for an eval with real pages.

**OpenAI.** The adapter calls the Responses API through the official `openai`
SDK. It streams and reads the response whole, as the Anthropic adapter does,
so a long reply never leaves the connection idle. It reads the raw events,
keeping the response from the last `response.completed`, `response.incomplete`
or `response.failed`, rather than the SDK's stream helper, whose final
response adds parsed fields that would be saved and sent back. It is
stateless: `store: false`, the whole view on every call, encrypted reasoning
included so it can be sent back, and the session ID as `prompt_cache_key`.
Items the model produced are replayed exactly as saved in `providerItem`; one
another API saved is rebuilt (see the paragraph on provider changes). A tool
output answers its call by the `call_id` in that call's item, with any image
as an `input_image` data URL. Text Protege wrote (reminders, stopped and
knowledge items) goes as developer messages. A compaction's summary goes as a
user message: the model wrote it, partly from tool outputs, so it gets no more
authority than the conversation it replaced. Added tools go in an
`additional_tools` input item where the `added_tools` item sits, not in
`tools`, which comes before the conversation, so changing it would miss the
cache for everything. A summary call adds its instruction last and keeps
`tool_choice: "auto"`, which Anthropic's cache needs; whether OpenAI's would
notice `"none"` is unverified.

`incomplete` maps to `output_limit` or `content_filtered`. Failures become
`provider_unavailable` (429, 5xx, no connection, timeout, a stream that
dropped or closed before its response finished, or a failure the server blamed
on itself), `context_limit` (a 400 for context length) or `provider_error`; a
cancel stays a cancel. A dropped connection comes as fetch's bare `TypeError:
terminated`, which OpenAI's SDK doesn't wrap, so the adapter knows it by its
words. An account out of quota or credit also gets a 429, but waiting won't
lift it, so those codes are a `provider_error`.

**Anthropic.** The adapter calls the Messages API through the official
`@anthropic-ai/sdk`, on Claude Sonnet 5.5 with adaptive thinking at medium
effort, the tier priced as OpenAI's `gpt-6.2-sol`. It streams, reading the
final message whole, since the SDK won't send a request that may run this long
without streaming. `max_tokens` is 128K, the most the model can write, so no
reply is cut short; output is billed as made, and rate limits count only
what's generated. Strict mode takes only part of JSON Schema, so a strict
tool's schema goes through the SDK's `transformJSONSchema`, which moves the
rest, such as `minimum` and `minLength`, into descriptions; the tool still
checks its full schema when called. A server's tool, not strict, goes as it
came. It is stateless, with one automatic cache breakpoint that moves with the
conversation, kept for an hour: a write then costs 2× rather than 1.25×, which
pays off because a chat often pauses for longer than the default 5 minutes.

A reply is one assistant message of blocks, each saved as its own item, and
consecutive model items go back as one message, in order, so the thinking
blocks' signatures stay valid: Sonnet 5.5 refuses a thinking block if anything
before it has changed, which is also why Protege doesn't clear old outputs.
The one edit Protege makes is an upgrade refreshing a resumed session's
prompt, so the adapter sends `prefix_mismatch_behavior: "drop_block"` (beta
`thinking-binding-controls-2026-08-01`): the API then drops the old thinking
once rather than refusing every later request. Between two replies, everything
on the user's side goes as one user message (tool results first, then stopped
notes, a compaction's summary and the user's words) and Protege's notes after
it as one system message (knowledge, reminders and `tool_addition` blocks
carrying whole definitions, under the `inline-tools-2026-09-15` beta), because
Anthropic takes a system message only right after a user message and right
before a reply, or last. Notes saved by runs that failed before a reply wait
for the next reply; only what follows the last reply ever moves, and nothing
there has thought yet. A summary call adds its instruction as the last note.
History that breaks these rules is a bug, and the adapter throws rather than
send it. A tool result says whether the call failed, and one with nothing in
it says "(no output)", since an empty one is refused. A thinking block cut off
mid-stream has an empty signature and would be refused on every later request,
so it isn't saved.

Stop reasons map `max_tokens` to `output_limit` and `refusal` to
`content_filtered`, keeping no items, since a refusal can stop mid-block. An
ending the adapter doesn't know is a `provider_error`. Failures are classified
like OpenAI's, adding 529 and the busy error types that arrive mid-stream
without a status; "prompt is too long" is told by its words, a spend cap is a
429 that becomes a `provider_error`, and a stream that closed before the
message finished, which the SDK reports as its own error, is
`provider_unavailable`. Input tokens count cache reads and writes, as OpenAI's
include cached ones.

`added_tools` is Protege's own item: each adapter renders it with its
provider's append-only way of adding tools mid-conversation,
`additional_tools` items and `tool_addition` blocks. A provider without one
would get fixed tools that describe and call the added ones, rather than added
tools moved into `tools`: with tool search, any turn may add some, and moving
them would miss the cache each time.

A session continues after `provider` changes in `protege.yaml`: an adapter
replays its own items as they came and rebuilds another API's from Protege's
content, so stored items are never rewritten and switching back replays them
natively. Text stays text, skipped when empty. A tool call keeps its name and
arguments, under an id made from its item's (`toolu_protege_<itemId>` or
`call_protege_<itemId>`), which its output finds the way it finds a native
one, so neither adapter needs to know the other's format. OpenAI's rebuilt
call has no `id`, which would pair it with a reasoning item; Anthropic's
parses the arguments, with `{}` for ones that aren't a JSON object, such as a
call cut off at the output limit, which never ran. Reasoning and `other` items
are dropped, since only the API that made them can read them, so a later text
may refer to results the new model can't see. The rebuilt items are the same
on every request, so the cache holds after the first; a later change to how
they are rebuilt behaves like a prompt refresh. In the Anthropic walk a
dropped item is skipped before the user's side ends, so a reply with nothing
kept doesn't split it.

`withRetries` retries only `provider_unavailable`, at most 4 times, so a run
makes up to 5 attempts per model call. Before each retry it calls `onRetry`,
which session turns into `activity: "retrying"`; the next `"working"` ends it.
It waits for the provider's hint when there is one (OpenAI's `retry-after-ms`,
Anthropic's `retry-after`, read into `ProviderError.retryAfterMs`), otherwise
1s, 2s, 4s and 8s, each varied by up to 20% so workers that hit the same limit
don't retry together. No wait exceeds 60s. A cancel ends the wait at once, and
a failure after a cancel isn't retried, since a cancelled attempt can end
looking busy. Retrying is safe because requests are stateless. After the last
retry, the last error ends the run. A stream that sends nothing for 5 minutes
while its connection stays open fails and is retried like a dropped one:
Anthropic's SDK has a 5-minute `streamIdleTimeout`, and Node's `fetch`, under
OpenAI's, gives up on a body that sends nothing for 5 minutes (undici's
`bodyTimeout`). Both are defaults Protege relies on rather than sets. So a run
never waits on a stalled provider for more than about 25 minutes before it
stops.

The live smoke tests run only with `PROTEGE_SMOKE=1` and a key: many shells
export `OPENAI_API_KEY` for other tools, and a test run shouldn't spend money
unasked. They check what only the API can, such as a round trip that reads the
cache, a tool added mid-conversation, a summary in text, and a conversation
the other provider started and stopped mid-call carried on.

## MCP servers

Protege offers the tools of MCP servers. `mcp` speaks the protocol through the
official TypeScript client (`@modelcontextprotocol/client`), which only it
imports, and hands back plain data; policy stays in `tools`. It imports only
`protocol` and `utils`, and is the one module besides `workspace` that starts
processes. `tools` and `api` may import it; session reaches MCP tools only
through `tools`. Its tests run a real local server and a remote one inside the
test process, both written with `@modelcontextprotocol/server` (a dev
dependency) and left out of the build.

**Configuration.** Servers are global and written by hand in protege.yaml (see
Configuration). A server's `env` values, or a remote server's token, come from
`loadServerEnv` before any server starts, looked up as the API key is. A name
that isn't set, or a `.env` that can't be read, leaves that server out with a
notice saying where to set it. A local server gets its variables on top of the
SDK's default inherited set (`HOME`, `LOGNAME`, `PATH`, `SHELL`, `TERM`,
`USER`), so the API key never reaches one, and runs in Protege's working
folder. Changes apply on the next start. There are no per-server tool lists
and no `required` flag: the mode gates calls, and a failed server never stops
Protege.

**Lifecycle.** `createEngine` starts every server without waiting, so the
welcome screen appears at once. It does every step that can fail first and
starts the servers last, since a throw after they start would leave their
processes running with nothing to stop them. Once `ready()` settles, `api`
builds the session dependencies once, with the tools and notices;
`createSession` and `resumeSession` wait for that while the CLI shows "Opening
session…", so tools and notices never arrive mid-session. `ready()` settles
once each server has connected or failed, the same promise every time. A
server gets 30 seconds to start, connect and list its tools, enough for `npx`
to download a package on a cold cache. Connecting uses the 2025 `initialize`
handshake, the SDK's default. A server that can't start is stopped and
skipped, and the rest carry on; `ready()` lists one problem for each, in
config order, each reading `MCP server X didn't start: <why>` in plain words
rather than the SDK's. `close()` stops every server at once, connected or
still starting, and never throws.

Config sets each server's `kind` from its fields, and `mcp` builds a `Link`
for it, `localLink` (`local.ts`) or `remoteLink` (`remote.ts`): the transport,
the words for why a start or a call failed, and for a local server the reason
it stopped and its stderr, so starting and calling treat both kinds alike.

**Local servers.** `mcp` speaks stdio through its own small transport, since
the SDK's can only signal the process it spawned. Each server runs in a
process group of its own and is stopped with `stopGroup`, so a wrapper such as
`npx` or `uvx` never leaves the real server behind; nothing is sent to a
server that has already closed, whose group id may since belong to another
process. Each Protege process runs its own servers, as child processes with
the user's privileges and outside the sandbox: the one exception to workspace
owning processes, made by the user configuring the server.

A failed start says why in plain words: a command that doesn't exist is "foo
wasn't found. Check that it's installed and on your PATH.", and a process that
ended first is "it exited before answering", told from the transport's state
rather than the SDK's text. Then come the last 3 non-blank lines of the
server's stderr, read as it arrives (a server blocks once a pipe nobody reads
is full), of which only the last 1,000 characters are kept. Protege has no MCP
status view, so the startup notice is the one place to see why. A server that
stops mid-session gets no notice of its own: a call to it tells the model, and
the user under that call, that it stopped and that restarting Protege brings
it back. It isn't restarted, and its stderr from that stop is shown to no one;
logging it is the fix if that's ever missed.

A message over `MAX_MESSAGE_BYTES` (10 MB, the SDK's `ReadBuffer` default,
set explicitly) would throw where nothing can catch it, so the transport stops
that server instead and says why: once part of a message is lost, the rest of
the stream can't be trusted. Once a transport has stopped, the SDK fails every
call at once, so the call in flight and every later one answer that the server
stopped and its tools aren't available until Protege restarts. That text goes
to the model, so it carries no stderr: the model can't act on it, and a server
may print what it shouldn't there.

**Remote servers.** A remote server is reached with the SDK's
`StreamableHTTPClientTransport`; the older SSE transport isn't offered. Its
token goes in an `authProvider`, so the SDK sends `Authorization: Bearer` on
every request and follows a redirect only to the same origin. The token
appears in no notice, model text or catalog; only its variable's name does.
`close()` aborts what's in flight and lets the session lapse on the server.
`requestFailure` words what goes wrong, for the user at startup and the model
on a call: a refused token is "it refused the token in GITHUB_TOKEN" (or, with
none, "it needs authorization, and Protege supports only a token in
bearer_token_env"), a 404 once the server has given a session is "it no longer
knows this session. Restart Protege to reconnect.", any other status is "it
answered HTTP 502", never the reply, and anything else is the error's message
with its cause, since `fetch` keeps the reason in `cause`. A remote server is
never marked stopped: a failed call leaves it up and the next call tries
again, since a 502 or a dropped connection may pass. The one exception is a
message over `MAX_MESSAGE_BYTES`, the same limit as a local server's, as Codex,
Claude Code and pi cap theirs at 8 to 16 MB: the SDK holds a JSON answer or a
streamed event whole, with no limit of its own. So the transport's `fetch`
counts each message as its body arrives, every stream's included, the
long-lived one for notifications too: a blank line ends an event, so the count
starts again there, and a JSON answer, which has none, is counted whole. Past
the limit, it closes the transport and marks it stopped ("it sent a message
over 10 MB"). Closing fails every waiting call at once, where an error in a
streamed response alone would leave its call waiting for the timeout.

**The catalog.** Once connected, the servers' tools form the engine's catalog,
fixed until exit (`buildCatalog`). A tool's model name is
`mcp__<server>__<tool>`, with every character outside `a-z A-Z 0-9 _` turned
into `_`, so saved names stay the same for every provider. A name over 64
characters, or one already taken, is cut and given `_` and the first 8 hex
characters of the SHA-256 of the original server and tool names, so no tool is
left out. A tool a server lists twice is kept once, since two tools with one
name would make the provider refuse every request. The first to arrive keeps
the clean name (config order, then each server's order), so reordering the
config can swap two clashing names. Each entry keeps the tool's description,
its input schema as sent, and `readOnly`: true only when the server marks it
`readOnlyHint` and not also `destructiveHint`. Other hints and
`execution.taskSupport` are ignored. A map from model name to the original
names (`routes`) gives a call its server and tool, so names are never parsed.
The catalog is derived and never saved.

**What the model sees.** MCP tools reach the model only through `added_tools`;
`prompt.tools` stays the built-ins. There are three sets: the catalog, every
tool of every server that started; the available tools, which this engine
offers and can run, chosen once by `api`; and those in a conversation's view.
With tool search off, the available tools are the slice and the search step
adds it less what's in the view; with it on, they are the first 400 of the
catalog's tools small enough for a search's result (as many as a search asks
about, `MAX_TOOLS_ASKED`), and `search_tools` adds what it finds. The tools
left out are named by server in a
startup notice, and with tool search on, the servers of the available tools,
in config order, are what the reminder names (`SessionDependencies.mcpServers`,
from `api`, which knows each tool's server, so names are never parsed). The slice is the catalog's tools in order, stopping at the
first that would take the definitions past `MAX_ADDED_TOOLS_CHARS`
(`countToolsWithinLimit`), so the tools left out are always the catalog's
tail. There is no cap per tool: one huge schema early in the config crowds out
the rest, and the notice names the servers to check. The slice is computed
once per engine, so every run takes the same one; choosing servers by domain,
when it comes, belongs where it's built. An item is added only when something
is new: a session's first run, the first call after a compaction, or a resume
with new servers. `tools` registers only the available tools, so a tool past
either limit doesn't exist in this process, and with tool search on, a tool
search could find but hasn't added can still be called. A tool whose
server is gone in this process stays declared until a compaction, and calling
it gets the error every unknown or unoffered tool gets: "There is no tool
named X in this session. If the task needs it, say so." `mcp`'s `call` repeats
that sentence as a guard, copied because `mcp` can't import `tools`.

**Running a call.** `mcpTools(available, call)` turns catalog entries into
ordinary `Tool`s, which `createTools` takes as `extra`, so one lookup,
argument check, permission gate and catch serve built-in and MCP tools alike.
An MCP tool's `prepare` checks only that the arguments are a JSON object; the
server checks the rest. Its definition drops the `$schema` marker, gets empty
`properties` when the server left them out, as OpenAI requires, and `type:
"object"` when it has none, as Anthropic requires. It also loses `anyOf`,
`oneOf` and `allOf` at its top, which Anthropic refuses on any tool; nested
ones stay. They usually only say which fields are required together, which the
server checks anyway. A schema the provider refuses would break every request
of a session that added the tool. An MCP tool's effect is `read` when the
catalog marks it read-only, otherwise `write`, so the rest ask in Ask, run in
Auto and are denied in Plan, since workspace's read-only enforcement doesn't
reach them; the hint is trusted because the user chose the server, though the
spec calls annotations untrusted. MCP tools are sent with `strict: false`,
since their schemas rarely meet the strict rules. The title is `Use <server>:
<tool>`, and an approval's detail lists the arguments as `key: value` lines.
Outputs overflow to an artifact.

`call(name, args, signal)` returns a result shaped like a tool's: `output`,
`image`, and `error` of `failed` or `timeout`. A call gets 300 seconds, flat:
enough for a big search or a build, and Esc ends it sooner. When time runs out
or the run is cancelled, the SDK sends the server `notifications/cancelled`.
The SDK's check of the output against the tool's `outputSchema` is off, since
a server whose result breaks its own schema would turn a call that did its
work into an error. Every failure is a result rather than a throw; only a
cancel rethrows, told apart from the SDK's timeout by the run's own signal.
The tool's own error (`isError`) is `failed` with its text; running out of
time is `timeout`, saying the call may have partly run.

`translateResult` builds what the model sees. Text blocks, and embedded
resources' text, are joined with blank lines. The first image is kept when its
first bytes say it is PNG, JPEG or WebP, it is at most 5 MB of base64 (as
`view_image`'s are), and its header says it is at most 3,000 px a side, with
the type its bytes give: a provider refuses an image that isn't what its type claims,
and the item would be replayed in every later request. GIF is left out, since
OpenAI refuses animated ones. Every image is mentioned in the output, as
`[image: image/png]` or why it wasn't shown. Audio, resource links and other
embedded resources are one-line mentions; `structuredContent` is JSON only
when there is no content; and a result with nothing says "(no output)". The
pixel limit is Anthropic's for a request holding more than 20 images, counting
earlier turns: since every image is replayed, one over it would get every
later request refused, compaction's too. `view_image` resizes to 2,048 px; an
MCP image isn't resized, so it's left out only over the provider's own limit,
or when its size can't be read (a JPEG's is found after its metadata).
Resizing, as Codex and Claude Code do, can come if large images are often left
out.

**Later.** Caching tool search's questions on Anthropic, which OpenAI caches on
its own (the questions are the same for every search in an engine, but the
shared prompt is one string, and splitting it for one provider's breakpoint
waits until the cost shows it's worth it); OAuth (`protege mcp login`), custom headers and
reconnecting after a session ends, for remote servers; logging the stderr of a
server that stops mid-session; restarting servers; `protege mcp add`; the
model adding servers with approval; server instructions beside the tools they
describe; `list_changed`; and per-domain and organization layers.

## Command line

The `protege` command is `src/cli/index.ts`, declared as `bin` in
`package.json`; `npm link` puts it on the `PATH` for development. The folder
it runs in is the workspace. The interface is Ink: React components rendered
to the terminal. It imports only `api`, and `ink`, `react`, `@inkjs/ui`,
`marked` and `tsx` stay inside `cli`. Node strips TypeScript types but can't
run JSX, so `index.ts` registers `tsx` (pointed at Protege's own tsconfig,
wherever it runs) and imports `main.tsx`; a bundle runs the compiled code.

`main.tsx` checks readiness first and prints any problems as plain text, then
renders `App`, waits for it to exit, and disconnects the engine in one place,
which lets go of the session. Components never disconnect; they call Ink's
`exit()`. `App` shows the welcome screen until a session opens, then the chat.
The welcome screen is in Ink's live area, so the switch erases it, and the
chat prints the same header in the same place.

`protege setup` and `protege worker` run before any of that, without Ink.
`protege worker --domain <name> "<task>"` (`worker.ts`) runs one worker
session in this folder and ends, so it can run from a script or a scheduled
job (`cron`, `launchd` or a systemd timer). It needs no terminal. Each
finished tool call (`✓` or `✗` and its title), the notices and anything that
holds the run up, such as compacting, go to stderr; the run's last reply goes
to stdout, so `protege worker … > report.md` keeps only the result, and it
waits for that to be handed over before exiting, since exiting drops what's
still queued for a pipe. It exits 0 when the run completed and 1 for anything
else: a stopped run, saying why, a refusal, with its message, or no such
domain. The domain must exist, since a typo shouldn't make a new one; a wrong
one says to run `protege`, whose welcome screen lists them. Ctrl-C and
SIGTERM, which schedulers send to stop a job, cancel the run, so it saves its
end as any cancelled run does, and a second signal quits. The task is one
argument for now. A worker is `createSession({ kind: "worker" })` and one
`run`, so it needs nothing more from the API.

Nothing takes over the window: everything prints below the shell prompt and
scrolls with the terminal. Ink clears the window when its live area fills it,
so the welcome screen always stays at least a row shorter.

- **Welcome.** The header (`header.tsx`, a bird beside the name, tagline and
  folder), then a list. You always choose the session and, for a new one, the
  domain. Sessions start on "New session"; with none open it goes straight to
  domains. Domains start on the most recent, so reusing a domain is the easy
  path. A new domain is named in place, which is also where a first launch
  starts. `ListPicker` pins "New session" or "New domain" above a window of up
  to 8 rows, fewer in a short terminal; a longer list scrolls, and typing
  filters it by title or domain. Its height never changes, so nothing moves.
  While a session opens, which waits for the MCP servers, the picker gives way
  to "Opening session…" beside the spinner's wings, so a second Enter can't
  open another. Ctrl-C leaves
  at once, since nothing is held yet.
- **Chat.** Finished entries go into `<Static>` and stay in scrollback: the
  header, your messages on a gray band after a gray `›` (wrapped lines start
  under the first word), replies rendered from Markdown, each finished tool
  call (`✓` or `✗`, its title cut to one line, and two lines of output), the
  knowledge pages used and the tools added, notices in yellow, and after each
  completed run a dim "Worked for 2m 10s", timed in the CLI from sending your
  message until the run returns. A stopped run has its "Stopped:" line
  instead, and a replayed run neither, since the engine doesn't keep how long
  a run took. A resumed session replays its last run the same way, after "(N
  earlier messages)". The live area holds tool calls still running (`●`), then
  the spinner (beating wings, the activity's word and elapsed time) or a
  request, then the input and a footer with the mode, the domain and the
  folder. `chat-state.ts` turns each run event into state, a pure reducer
  tested on its own; a resumed session's items go through it too, so they show
  as they did live. Enter during a run waits and keeps the draft. Esc or
  Ctrl-C stops a run; Ctrl-C again while it stops leaves, once disconnecting
  has saved the run's end. Shift+Tab cycles Ask, Auto and Plan. Only `/finish`
  and `/exit` are commands; another `/word` is explained, not sent. A refused
  message comes back to the input.
- **Requests** replace the spinner and the input with one prompt in a box,
  titled with Protege's mark `⠕⠪`: the wings at rest, the up and down strokes
  at once, which also starts "Worked for".
  Approval shows at most four detail lines, and each request has an option
  that opens a one-line input for the user's own words. Questions go one at a
  time: ←/→ move between them, and Enter on the last sends them all. Esc
  answers "no" rather than stopping the run: approval declines, a plan isn't
  approved, and every question is skipped (`null`). Ctrl-C stops the run.
- **Leaving.** `/finish` asks how it went (worked, didn't, or keep it open),
  then for an optional note, finishes and exits; during a run it is refused,
  and Esc goes back to the chat. Keep it open, `/exit`, or Ctrl-D on an empty
  input leaves the session open to resume. Ctrl-C at idle asks for a second
  press within two seconds. Either way the input and footer give way to one
  closing line, "Session finished. Protege will learn from how it went." or
  "Session kept open. Run protege in ~/clients/acme to pick it up.", which is
  what's left above the shell prompt.

Colors are the terminal's named colors, so they suit light and dark themes:
cyan for Protege, yellow for attention, green and red for results, magenta for
what Protege gains (knowledge and tools), and dim for detail. `markdown.ts`
renders replies with headings and code names in cyan, links in blue, and
tables with one line, under the header, and numbers on the right. The message
band is the exception: one dark gray from the 256-color palette, since most
terminals are dark, with near-white text from the same palette, so it reads on
any theme; on a light one it shows as a darker bar.

Tests render components with `ink-testing-library`, typing keys into a fake
stdin against a fake engine or session. Each key, event and first render goes
through `settle` in `keys.ts`, which runs it inside React's `act()`, so every
render and effect it causes has finished before the test looks: a component
starts listening for keys in an effect, and a key typed before that ran would
go nowhere. `keys.ts` is for tests only, so the build leaves it out.

## Naming

1. Name types for the concept they represent.
2. Name functions for the action they perform.
3. Use one word consistently for each concept, such as response.
4. Choose names that make sense at the import site.
5. Prefer explicit shapes. Derive types when doing so protects an invariant.
