# Protege

Protege is an agent harness for recurring business work. This document describes
the contracts the implementation will follow. Most functions are still stubs.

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
import `protocol` directly. It has no external module dependencies.

Session can use the other engine modules and infrastructure. The API assembles
the engine, so it also uses config, storage, provider, workspace, the tool
runner, mcp to start the servers, context to size the tools it offers and
knowledge to create it. Tools can use prompts, storage types, workspace and
mcp. Context and knowledge can use prompts. Provider uses storage's item
types. Storage has no dependency on provider. Workspace imports the
`ProtegePaths` type from config. Workspace and mcp both stop the processes
they start with `stopGroup` from `utils`, which neither owns, as Codex shares
its process-group code in `codex-utils-pty`.

Pass callbacks down when a lower module needs help from session. For example,
a tool asks for approval through `ToolContext.ask`. Session queues the request
and matches the answer by tool call ID. Subagents share this queue but keep
their own histories. Requests are live only.

A request waits until it is answered, the run is cancelled or the session is
released; it never times out. `respond` ignores a call that isn't waiting and
refuses an answer of the wrong kind or length with `invalid_request`, leaving
the request waiting. Cancelling wakes the waiting tool, which returns a
`cancelled` output, and the run then finishes as usual. If Protege stops
while a request waits, resume marks the call `interrupted`.

## Domains, workspaces and sessions

A domain is an area of knowledge and learning. A workspace supplies files and
an execution environment. A session is a conversation within one domain and
one workspace. Several domains can use the same workspace, and a domain can
span workspaces. Each conversation has its own session ID.

For local workspaces, the API should use `localWorkspaceId` to normalize the
directory to an absolute path before creating, listing or resuming sessions.
Storage records that string as `workspaceId` without registration or a
workspace table. A future cloud-backed workspace can use a different ID
scheme and implement the same `Workspace` interface.

Session owns the mode. At the start of each tool batch, `workspaceForBatch`
selects read-only access for Plan and read-write access for Ask and Auto.
Tools receive the handle through `ToolContext.workspace`. Session passes
the installation paths and workspace ID separately. Local workspaces
resolve the ID to a filesystem root for the sandbox. Protege's own
storage and artifacts stay separate. Tools read session artifacts through
`ToolContext.readArtifact`.

Tool authorization is internal to `tools`. Reads are allowed in every mode.
Ask requires approval for writes and commands. Auto allows both. Plan denies
writes and allows commands subject to read-only workspace enforcement.

Workspace owns path containment, protected paths and execution restrictions.
Sandboxing is an implementation mechanism inside workspace. If a required
restriction cannot be enforced, the operation must fail closed. For example,
a Plan command must never start without read-only enforcement. Path
normalization alone provides no containment.

Protege runs on macOS and Linux, both sandboxed through
`@anthropic-ai/sandbox-runtime`: Seatbelt on macOS, bubblewrap with a seccomp
filter on Linux. The policy is the same on both and is data in
`buildSandboxConfig`: hide the whole filesystem, then allow back the
workspace, the managed runtime and what every command needs from the system
to start. Only that last list differs by platform (`systemReadPaths`): Linux's
is Codex's (`/bin`, `/sbin`, `/usr`, `/etc`, `/lib`, `/lib64`), a path that
doesn't exist being ignored, plus the library's seccomp helper, which runs
inside the sandbox. The runtime is readable and never writable, even inside a
writable workspace. Reads and writes to the configured app and home
directories are denied. Each invocation gets a separate temporary directory
for settings and `HOME`. Its `PATH` puts managed Python and ripgrep ahead of
system commands; on Linux the library also runs that ripgrep before each
command to find the protected files, since bubblewrap takes only concrete
paths, not patterns. Workspace owns `runtimePaths()`, which locates the
executables for the builder, readiness checks and sandbox.

On Linux the same policy holds in three different ways, accepted rather than
worked around. A protected name below the workspace's top is protected only if
it exists when the command starts, so a command can create a new `sub/.env` or
`sub/.git`; the names at the top are blocked even when absent, and the
library always blocks the hooks and config of the repositories it finds.
Claude Code, on the same library, has the same gap. A hidden path looks
missing: `not_found` and "No such file", where macOS reports
`permission_denied`, so the model can't tell blocked from missing. And a
hidden path is an empty private folder, so a write there, outside the
workspace or into an existing protected folder, succeeds and is lost when the
command ends: no host file changes, but the model may be told it worked. That
is accepted because its instructions keep it in the workspace, and because no
check in the file tools could change it for `run_command`. The file helper
reports the two errors only
Linux's sandbox raises, EROFS in a read-only workspace and EBUSY for replacing
a protected file, as `permission_denied`.

Inside a container, bubblewrap needs the namespaces the container's own
defaults forbid: Docker needs `--security-opt seccomp=unconfined`,
`apparmor=unconfined` and `systempaths=unconfined`, not `--privileged`, and
`--init` to clean up stopped processes. The sandbox runs bubblewrap and socat
from `/usr/bin` or `/bin`, where every major distribution installs them. A
cloud server would more likely make
the container the sandbox, one per workspace, behind the same `Workspace`
interface, which is the client-server design's decision.

The planned workspace tools are `read_file` (text with optional line offset and
limit), `write_file` (create text), `edit_file` (targeted text changes),
`view_image`, `grep`, `glob` and `run_command`. Ripgrep powers content search
and file discovery. Directory listings, deletion, moves and renames use
`run_command`. Managed Python libraries handle Office documents and PDFs.

File operations run inside the same sandbox as commands, under the same
restrictions. Workspace starts managed Python on
`runtime/helpers/file_operations.py`, writes one JSON request to stdin and
reads one JSON response from stdout. Expected failures, such as a missing
file, are responses. A crash exits non-zero and workspace throws. Zod
validates every response. Output over the sandbox limit is reported as
`too_large` without parsing. Every operation pays the sandbox startup cost
(about 200 ms).

`write_file` creates or replaces a UTF-8 file, creating any missing parent
folders. Whole-file content goes through `write_file` and targeted changes
through `edit_file`. Overwriting is allowed because create-only would protect
little: Ask approves every write and Auto allows `run_command` to write
anyway. A read-before-overwrite rule can live in `tools` if needed. Any
change to the helper protocol bumps `RUNTIME_VERSION`, so `checkRuntime()`
rejects an installed runtime with an older helper.

`read_file` returns only the requested lines, with their original endings.
There is no line count: past EOF it returns fewer lines or none, so the model
may need one extra call to find the end. The helper stops after the limit and
reports `too_large` past 1 MiB, a guard against huge files rather than a
context limit.

`edit_file` replaces one exact occurrence of the old text. In a file that
uses `\r\n`, it converts the edit's line endings to match. Uniqueness uses a
non-overlapping count, like other harnesses: text that overlaps itself, such
as `aa` in `aaa`, counts once and the first match is replaced.

Both write a private temporary file beside the target. Once writing finishes,
the helper applies the target's existing permissions, or the ordinary file
permissions allowed by the process umask for a new file. A single rename
then publishes the complete contents.
A killed helper can leave a hidden temp file behind, never a partial target.
Both follow symlinks to the file they point to.

`view_image` normalizes with Pillow. The image comes back upright, at most
2048 px on its long edge, as JPEG for JPEG sources and PNG otherwise, without
metadata. The JSON response carries it as base64. Output over the limit is
`too_large`, never a partial image. A truncated or damaged image is
`not_image`.

The image stays base64 from the helper to the model. Its tool output item
stores it inline with its media type, like Codex and pi, so history alone
rebuilds any request and resume needs nothing else. A session's images load
with its history. If that becomes slow, they can move to a separate table
referenced by hash; only storage and context would change.

`grep` and `glob` run ripgrep from the helper. Results are sorted by path and
skip hidden files and anything in `.gitignore` or `.ignore`, even outside a
git repository. A glob is an rg override: it can include an ignored file it
matches. A trailing `!.*` glob keeps hidden files out regardless. Every
protected name is hidden, so searches avoid sandbox denials. `grep` returns
at most 100 matching lines, each trimmed to 200 characters, and `glob` at most
300 paths: small enough that a full result and its truncation note fit under
`capToolOutput`'s limit, which refuses a search output whole. With 200 lines
of 500 characters and 1,000 paths, a large project got only "over the limit".
Both tools set `truncated` when they reach their result cap and find another
match.
They keep the results found so far and return the first 4 KiB of ripgrep's
diagnostic in `warning`, or null on a clean search. A silent failure reports
the exit code. Invalid patterns return an error.

`capToolOutput` limits each tool output for the model's context. Each tool
chooses what happens over the limit. `run_command` output may not be
reproducible, so Session saves it as an artifact and the model gets a preview
and a pointer. Reads, searches and images can be repeated more narrowly, so
they return an error instead and never create artifacts. There is no per-turn
budget: when parallel outputs overflow the context, compaction handles it.
The limit is 50,000 characters, in line with other harnesses (Codex 10,000
tokens, pi and OpenCode 50 KB), because outputs accumulate within a run.
A cut `run_command` output keeps its first and last 25,000 characters around
a note naming the artifact, so a bigger output never shows less than a
smaller one. Token counts are estimated at four characters per token.

`run_command` runs in the workspace sandbox without network access. It stops
after 120 seconds unless the model sets `timeoutSeconds`, at most 600. The
output ends with how the command ended. A non-zero exit code is information
for the model, not a tool error; only a timeout or cancellation is.

A command runs in a process group of its own. Stopping it, on a timeout or
cancellation, sends SIGTERM to the group, waits up to 2 seconds for the
command's output to close (the child's `close` event, which waits for every
process still holding it), and sends SIGKILL to the group only if it hasn't.
Nothing asks whether the group still exists: on macOS that question can
fail with EPERM while its processes are dying. As in opencode, a descendant
that ignores SIGTERM and doesn't hold the output is left running; one that
holds it is killed. Killing the rest as soon as the main process closes
would cut short programs still cleaning up after a wrapper such as `sh` has
gone. `stopGroup` in `utils` does this for workspace and for mcp's local
servers; only ESRCH and EPERM from a signal are ignored, so a platform where
`process.kill(-pid)` means something else fails loudly.

Each tool has one Zod schema. It generates the definition the model sees and
checks the arguments the model sends back. Every field is required, with
null for "not given", and no others, which is what strict tool calling
accepts. The runner checks a call once and binds the checked arguments to
its title, approval request and run. A call that can't be checked returns
`invalid_call` before the permission gate. Plan mode declines writes; Ask
mode asks through `ToolContext.ask`. Workspace failures return the helper's
message to the model. Session imports the built-in tool list, which the
prompt lists, and receives `tools` as a dependency, like `provider`.
`createTools(extra)` builds it: one map of every tool the engine can run,
the built-ins plus `extra`, such as MCP tools, with the same `title`,
`overflow` and `run` for all of them.

Session tools work through `ToolContext` rather than the workspace, so they
are reads: allowed in every mode and never gated. `update_tasks` replaces
the whole task list; session saves it and emits `tasks_updated`. `ask_user`
asks one to four questions with two to four options each; the answer has one
entry per question, `null` for one the user skipped, which the model sees as
skipped. `submit_plan` asks the user to approve the plan the model has just
written as an assistant item; it works in any mode. Approval switches to the
mode the user picks, saved and emitted as `mode_changed`, from the next tool
batch; a decline returns the feedback. Only interactive sessions ask the
user, so workers and sub-agents are not offered `ask_user` or `submit_plan`
and refuse `setMode`. The runner refuses a tool the session doesn't offer as
`invalid_call`. A client's `setMode` before the first run is saved by
`beginRun` with the session.

`call_agent` takes a short `description`, shown as the call's title, and a
`task`. Session starts a sub-agent: a session of kind `subagent`, saved with
its parent session and tool call, running the same loop with its own history,
prompt, tasks and artifacts. Its only message is the task. The call waits for
it to end and returns its last assistant text, or which way it stopped, as
`cancelled` or `failed`. It shares three things with its parent: it reads the
parent's mode live, it uses the parent's request queue (item IDs are unique
across sessions, so the parent's `respond` answers it), and cancelling the
parent cancels it. The parent forwards only its `request` events, since events
carry no session ID. Sub-agents can't call `call_agent`, and calls run one at
a time. `call_agent` is a read, since each tool the sub-agent calls is gated,
and an over-long reply becomes an artifact. Resume never reopens sub-agents.

## Architecture enforcement

`src/architecture.test.ts` is the source of truth for allowed dependencies.
Four Vitest tests check import direction, access through `index.ts`, ownership
of restricted external dependencies and cycles in the allowed dependency map.
Type imports and runtime imports follow the same rules across folders.

## Installation and readiness

Run `npm run build:runtime` before `npm run installer`. The build script in
`runtime/build.ts` uses uv to assemble Python under `dist/runtime/python/`
for the build machine's OS and architecture and copies `runtime/helpers/`
to `dist/runtime/helpers/`. It downloads ripgrep's release for the platform
(macOS arm64, Linux arm64 or x64), checked against its SHA-256. Each target
needs its own build, with a uv recent enough to know the Python version (0.11.2
is; 0.9.5 isn't).

The development installer checks a staged copy in `.local/runtime.tmp/`
before replacing `.local/runtime/`, even for same-version repairs. It keeps
the previous runtime in `.local/runtime.old/` until activation succeeds.
If activation fails it restores that copy. If interrupted between renames,
the next install restores it first. Run one installer at a time.

Config defines `ProtegePaths` (app, runtime and home). `installPaths()` says
where this copy runs from: in a bundle, marked by `bundle.json` beside its
`dist/`, the app is that folder and the runtime sits beside it; anywhere else
`developmentPaths()`, the repo's `.local/`. The repo has `runtime/` and `dist/`
too, so only the marker decides. The home is where `homeFolder()` says:
`~/.protege`, or `PROTEGE_HOME`, one home for both. The runtime is never
inside the app: macOS's sandbox keeps a folder denied within one that's
allowed, as the workspace is when it holds the install, such as a home folder,
so a runtime inside the app would then be unreadable. `createEngine()` and
`setUp()` use these paths; tests pass their own, so they never touch the real
home.
Callers pass individual paths to operations that need only one.
The installed runtime tests run on macOS and Linux when `.local/runtime/`
exists. CI runs on macOS and Ubuntu 24.04, building the runtime first; on
Ubuntu it installs bubblewrap and socat and turns off the namespace
restriction.
Typechecking includes the installer and runtime builder. The application
build compiles only `src/`.

Workspace defines `RUNTIME_VERSION` independently of the application version.
`checkRuntime()` compares the installed `version` file with that value and
checks that Python and ripgrep are executable files and the helpers exist.
It starts no processes.
The builder removes the old version file before rebuilding. It writes a new
one only after checking the Python and ripgrep versions and creating a small
image with Pillow.

### Distribution

A release is a bundle per platform (`protege-linux-x64.tar.gz`,
`linux-arm64`, `darwin-arm64`) that brings everything Protege needs except the
Linux sandbox's system packages, as pi's releases bring their own Node and
Hermes's installer its own tools:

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
it runs on, after `npm run build:runtime`: it compiles the code into the bundle
itself, so nothing stale in `dist/` can ship. A `v*` tag runs
`.github/workflows/release.yml`: each platform's runner builds its bundle,
installs it with `install.sh` into a fresh home and runs its `protege setup`
with a placeholder key, which must pass, sandbox included; then one job checks
the tag is `v` plus `package.json`'s version, writes `SHA256SUMS` and
publishes the bundles, the sums and `install.sh` as a GitHub Release. Run by
hand, the workflow builds and tests without publishing.

`curl -fsSL https://github.com/harshasai-eng/protege/releases/latest/download/install.sh | sh`
installs or upgrades. It picks the platform, downloads and checks the bundle
(`PROTEGE_BUNDLE=<file>` installs a local one instead, for testing), unpacks
it to `~/.local/share/protege/<version>/` and runs that folder's
`protege setup` before anything points at it, so a bundle that can't run
leaves the installed version in use. Then it points `current` at the version,
links `~/.local/bin/protege` to `current`, and deletes all but this version
and the one before, which a session still running may use: the launcher
follows its links, so a session runs from its own version folder whatever
`current` points to later. Claude Code's installer keeps every version, and
its users report gigabytes of them. The script never installs system
packages: readiness names bubblewrap and socat and the command for them, as
Claude Code's docs do. Nor does it touch `~/.protege` beyond what setup
prepares.

`setUp()` and `createEngine()` share an internal `checkReadiness()`. Both
respect `PROTEGE_HOME` and check the home, configuration, database, runtime,
sandbox and API key. The check collects all problems and explains which
`protege setup` fixes and which need the user. The sandbox is
checked once the runtime passes, since it uses the runtime's ripgrep:
`checkSandbox()` runs the library's own check of what it needs, on both
platforms so a later requirement is picked up (today it checks only Linux,
for bubblewrap, socat and ripgrep), and on Linux runs one real sandboxed
command, which goes through everything a command does: a hand-written trial of
bubblewrap passed on Ubuntu 26.04 while every command failed. Each problem
says how to fix it. On Ubuntu 24.04 that is turning off its restriction on
unprivileged namespaces, which applies to every program on the machine and
across restarts; an AppArmor profile for bubblewrap alone would be narrower.
Neither installer installs system packages: readiness names them and the
command for them.

Ubuntu 25.04 and later aren't supported yet. They load an AppArmor profile,
`bwrap-userns-restrict`, that lets bubblewrap make its namespaces but denies
its children any capability, and the library's seccomp helper needs one to set
up the nested namespace it runs the command in, so every command fails
(sandbox-runtime issue #429). The namespace setting doesn't affect it. Codex
has no such problem: its helper installs its seccomp filter without nesting.
The machine-level ways round it are removing that profile and turning off the
restriction, or a root-owned copy of bubblewrap with a profile of its own,
chosen with the library's `bwrapPath`. Running without the seccomp helper
(`allowAllUnixSockets`) also works, and our hidden filesystem and lack of
network cover most of what it guards, but it then relies on bubblewrap's
`--disable-userns`, absent before bubblewrap 0.8, so it would need a version
check. The library's fix, a `seccomp.bwrapPid1` mode in which bubblewrap makes
every namespace, is to be adopted when it ships.

Interactive clients and workers start through `createEngine()`. It resolves
the home once and uses validated settings and credentials to assemble the
engine. Failed readiness checks produce an `ApiError` with code `not_ready`
and instructions for fixing each problem. Startup never installs software
or migrates databases.

`setUp()` in `api` prepares the home (created if missing and made private,
`0700`), the key file, the config and the database, each kept if it's there,
then runs `checkReadiness` and returns what's left, such as a missing API key.
The development installer installs the runtime, then calls it; a bundle runs
it as `protege setup`, which prints the result and exits 0 when ready and 3
when not, 1 being Node's own code for a crash; any other argument prints the
usage and exits 2. Readiness
checks the home, configuration, database, runtime and API key in turn and
reports every problem at once, one line each; a problem setup fixes
says to run it. The database check opens the file read-only, so it never
creates or changes one. `createEngine` reuses the configuration and key that
readiness loaded, opens storage, and builds the session dependencies once:
the paths, the version from `package.json`, storage, the model call and the
tool runner. Every session the engine starts shares them.

A domain name is trimmed, then must be 1 to 50 characters, use only ASCII
letters, digits, spaces, `-` and `_`, start with a letter or digit
(`isDomainName` in `protocol`), and be unused, ignoring case; otherwise
`createDomain` fails with `invalid_name`, with a message for the first rule
it breaks. The name is also the domain's knowledge folder (see Configuration and validation), so
it has to be a plain folder name on every filesystem: no separators, no
hidden or relative folders, nothing that reads as a flag. ASCII because
SQLite's `NOCASE` folds only ASCII letters while macOS folders ignore case for
all of them, so "Ärger" and "ärger" could be two domains sharing a folder, and
because macOS and Linux disagree on whether "é" written two ways is one name.
Knowledge checks the name again before reading, so no name it is given can
lead outside its folder. Domains
are listed most recently used first: by their sessions' latest activity, or
their creation if they have none.

Storage prepares the home and database. Workspace checks the installed runtime.
Reading a setting or key also validates it. Each loader returns a
`LoadResult<T>` containing either the value or a problem, so the engine can
reuse successful loads from its readiness check.

## Configuration and validation

`PROTEGE_HOME` overrides the default `~/.protege`. A missing or empty
`protege.yaml` uses the default, as does an omitted setting.

```yaml
provider: openai
knowledge: off
tool_search: off
classifier: model
```

`provider` is `openai` or `anthropic`, the model provider Protege uses.
`knowledge` and `tool_search` are each `off` or `on`. With `knowledge` on, a
run uses what Protege has learned about its task; with `tool_search` on, it
searches for the tools the task needs. `classifier` is `model` or
`decisions`: how the yes/no questions knowledge asks (and tool search will)
are answered (see the provider boundary); `decisions` needs
`provider: openai`, a rule loadConfig checks after the schema, since it spans
two settings. Learning from past sessions is a separate background service,
deferred, that the user may initiate. The settings are switches, not choices
of implementation: a comparison with a provider's own tool search would live
on a branch. A missing file is read as an empty one, so a setting and its
default are written once, in the schema.

They are two searches, each in the module that holds its data.
`knowledge.search` takes the domain, the task summary and the ids of the pages
in view, and returns a `knowledge` item, or none. It knows nothing of tools,
so a knowledge service can be portable: an ordinary MCP server with one tool
the harness calls itself, hidden from the model, while its other tools join
the catalog like any server's, and another harness's model can call that tool
directly. A lesson may name tools, but only as advice in its text.
`searchTools` in `tools`, which holds the tools Protege can run, takes the
summary, the lesson just found (or none) and the names of the tools in view,
and returns definitions, so whatever it picks is called through Protege's own
connections. The lesson just found is enough: an earlier one still in view
already led to tools that stay in view until the compaction that drops both.
With both on, knowledge goes first. Tool search is scaffolding for now: it
finds nothing, so while it's on, MCP tools aren't offered until it's real.
With tool search off, MCP tools come from the slice (see MCP servers); with
both off there is no summary call. A knowledge item says that a lesson may
name tools this session doesn't have, and to use only the tools it was given:
in the item rather than the instructions, so it comes only with lessons and
the cached instructions don't change.

**Knowledge pages.** `createKnowledge(home)`, which `api` makes once and
session dependencies carry beside the provider and tools, keeps a domain's
knowledge as the `.md` files directly in `<home>/knowledge/<domain name>/`.
How it's kept is knowledge's own business: session gives it the domain's name,
the task summary and the ids of the pages in view, and gets back text and page
ids, with no word on the files, so knowledge could become an MCP server that
other harnesses call too. It checks the name itself (`isDomainName`); a folder
named for no domain is never read, a missing one is no pages, and subfolders
and other files are ignored. Knowledge owns the folder: nothing makes it yet,
and while pages are written by hand, the user does. A page's id is its
filename without `.md`, made of the characters a domain name may use, which
keeps it safe in the text and on screen and leaves out dotfiles; each `.md`
name is read rather than checked for being a file, so a link to a page kept
elsewhere works. Its frontmatter, between `---` lines as a skill's is, holds a
`description` line: what the page covers and when it applies, since it's all
selection sees, at most 1,024 characters as a skill's is. The frontmatter is
read as lines, not YAML: the description is everything after `description:` on
its line, as written, so a colon, a `#` or a leading `[`, which would break
YAML or silently cut it short, can't make a page vanish or be misjudged. A
description is one line; other lines are ignored for now. Its body is one
self-contained topic of specific lessons ("when X, do Y, because Z"), at most
8,000 characters. A page that isn't usable (no frontmatter, no description
line, a description or body that's empty or too long) is left out, never
trimmed. A page is chosen or skipped whole, so what isn't always relevant
together belongs on separate pages, and pages whose descriptions overlap
belong on one.

Selection is classification, not generation. Knowledge reads the pages fresh
on every search, and makes no call when all are in view. Otherwise one
`classify` call asks, of every page, those in view too, whether the task (the
summary) needs it, and code drops those in view after: a model judging a batch
scores each item against the rest, so a weak page judged only among what's
left could look good for being the best of it. Code keeps pages at a
probability of 0.5 or more, highest first, at most 5, so a result is about
40,000 characters at most and within `MAX_KNOWLEDGE_CHARS` by construction.
The item's text is a line framing the lessons, then each page as `<page
id="…">`; its metadata records the page ids, which are what's in view. Session
binds `classify` to the run as it does `callModel`, so a cancel reaches it and
a retry shows. A knowledge failure (the provider down after its retries, a bad
answer, a folder that can't be read, Anthropic's "prompt is too long") is
logged and shown to the user as a notice, and the run goes on without
lessons, tool search included: missing lessons never stop the work. A cancel
still ends the run cancelled, and a task summary that fails still ends it,
since both searches need one. A domain of more than 400 pages, one
`classify` call's limit, fails that way on every search, logged and told each
run, until learning brings batching. `classify` answers
with a cheap model through each provider's own API, or with OpenAI's
Decisions API when the setting `classifier: decisions` says the account has
it; `model`, the default, works for every account. That setting describes
what the user has, not a comparison of implementations. An account without
the Decisions API fails each search that way, logged and told as a notice,
until the setting goes back to `model`.
Writing pages (learning, history), pages that always apply, linked reference
files and keyword or embedding search come later. Learning will have to settle
who makes a domain's folder (learning, on its first page, or the user), how a
person starts a page by hand (a file with only a description, which learning
then fills, or a command that writes one), and what learning may change (add
lessons under a description a person wrote, split a page grown too long, start
pages of its own). Seeing which pages knowledge reads and which it skips, and
why, belongs to knowledge too, such as a `protege knowledge check`, rather
than to notices from Protege. This follows the field: products that kept
opaque learned memory moved back to files people can read and edit (Cursor,
Windsurf, Codex's own advice), and a description to select by plus a body to
load is how skills, Claude Code's memory and Karpathy's LLM wiki are found.

When to search is session's: once a run starts, after the message is saved and
before its first model call, and again on the first call after a compaction,
which drops what search added. It comes after compaction, so results are never
compacted straight away, and before the reminder. The step first asks the
model for a task summary, one for both searches: the same request plus
`TASK_SUMMARY_INSTRUCTION`, so its prefix is cached. A task summary fails like
a compaction's (no text, cut off, or a tool call) and ends the run before its
first model call; falling back to the user's message as the query can come
with real search. The client sees `activity: "learning"` for the knowledge
search and `"searching"` for tool search, then `"working"`, which session
sends before each of the loop's own model calls. Each search gets what the
view already holds (`searchedFor`: knowledge page ids and tool names) and
returns only what's new, so nothing is added twice within a compaction window,
and each item is added only when there's something new. The view is the record
of what was added, so a compaction resets it to what the task needs then;
compaction never keeps search results, which could otherwise grow past what it
can bring down. Each result is bounded like one tool output: a knowledge item
to `MAX_KNOWLEDGE_CHARS` and added tools to `MAX_ADDED_TOOLS_CHARS` of
definitions as the model reads them, both 50,000, so the view after a
compaction stays near a quarter of the budget. A result over its limit is a
bug in a search: it's logged and left out, and tool search never sees such a
lesson. The client sees the ids of a knowledge item's pages and the names of
the tools added, not the lessons or the definitions.

A worker searches like an interactive session. A sub-agent doesn't search:
it gets the tools added to its parent's view when it started, in one
`added_tools` item with no summary, at its start and again after it
compacts, and no knowledge. Each of the parent's searches kept within the
limit, but several can pass it together, so the sub-agent keeps the latest
that fit (`latestToolsWithinLimit`): those of the run that started it, and
its view after a compaction stays as small as its parent's. The parent waits
on the call, so those tools can't change while it runs. This matches other harnesses, whose sub-agents
get the parent's tools and none of its memory.

Zod validates the parsed YAML at runtime, rejects unknown settings and
supplies the inferred `Config` type. The planned tool validators will use
Zod for incoming arguments. The existing JSON checks verify compatibility
of declared types at compile time.

Keep secrets out of YAML. The API key loader checks the chosen provider's
usual variable, `OPENAI_API_KEY` or `ANTHROPIC_API_KEY`, in the environment
first, then the home folder's `.env`. A key exported in the shell for other
tools therefore wins over the one in `.env`. Readiness checks for presence
without contacting the provider, and only once the config has loaded: an
invalid one can't say which key to look for, so it is reported alone. The
installer creates that `.env` if it's missing, private to the user (`0600`),
with a comment and an empty line for each provider's key to fill in; an empty
value reads as no key, so readiness keeps reporting it. It never overwrites an
existing `.env`.

`loadEnvValues` holds that rule for any names: the environment first, then
`.env`, a blank value counting as unset, and `.env` read only when the
environment lacks a name. The API key loader uses it, and so do MCP servers.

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

An entry with a `url` is a remote server; any other is local, and needs
`command`. There is no `type`: the fields say which, as in Codex, while
opencode and Claude Code ask for one. Each kind is strict, so a setting of
the other kind (`env` beside `url`, `bearer_token_env` beside `command`) is
a mistake like any misspelling. `args` and `env` default to empty, and `env`
lists variable names only, never values, as `bearer_token_env` names the
variable that holds the token. `url` must be a URL; its scheme isn't
checked, since keeping a token off plain HTTP is the user's choice, as in
opencode. Names are kept as written, with no rule on
their characters or length; the MCP catalog cleans them. `loadConfig` reads
the servers from the parsed document rather than a plain object, whose
integer-like keys (`2`) would come first, so `Config.mcpServers` keeps the
file's order. Each entry is checked on its own: a mistake in one leaves out
that server and adds a line to `Config.mcpProblems`, such as `MCP server
typo didn't start: Unrecognized key: "comand"`, since one server's typo
shouldn't stop the others. A misspelled setting is named before the required
one it leaves missing. Everything else in the file stays strict: broken YAML
(including a name used twice), an unknown setting or a bad `knowledge` or
`tool_search` fails readiness.

The installer writes protege.yaml with every setting at its default, so they
can be seen and changed; it never overwrites one that exists. Settings are
resolved in one place (`loadConfig`) into one `Config`. When a server exists,
organization settings become a layer above the user's file, resolved there
too, so nothing that reads a setting changes.

## Following a conversation

A **session** spans the conversation, including later visits. Each user message
starts a **run**. Each **turn** of the agent loop includes a model call and
any resulting tool execution. Each entry in the history is an **item**.

For example, asking Protege to read a file can take two turns in one run.
The first records the message, a tool call and its output. The second records
the assistant's answer. A follow-up starts a new run at turn one.

1. The API builds the dependencies once. Creating a session leaves it in memory.
2. On the first run, storage saves the session, run and user message together.
3. Use the session's `SessionPrompt`: its instructions and tool definitions.
   A resumed session's prompt was refreshed on resume if another version of
   Protege saved it; within one process the version can't change.
4. If the estimate is over the provider's budget, compact: save the compaction
   and drop what it replaced from memory.
5. If it's time to search (a run's first call, or the first after a
   compaction), find the knowledge and tools the task needs, for the searches
   that are on, or a sub-agent's parent's tools. Add a reminder if needed.
   Save new items together.
6. Call the model. Save the model response items, then
   execute any tool calls if generation finished normally. Save artifacts
   before the outputs that reference them. Repeat from step 4 after tools.
7. End the run. An early stop records missing tool outputs and a stopped item.
   A completed run needs no stopped item.

A model can finish generating while the run continues. A run can finish
while the session stays open. Finishing an interactive session records its
outcome and finishes it for good. Releasing it allows a later resume. Resume repairs
unfinished runs before returning the opening snapshot.

`resumeSession` holds the session first, then reads it once: while it holds,
nothing else can change it, so there's no gap between checking and acting.
`holdSession` knows nothing about sessions, so an ID that isn't resumable is
held for a moment and released. A session that doesn't exist, isn't
interactive, is finished, or belongs to another workspace fails with
`not_found`; one held by a live process fails with `in_use`. Any failure after
the hold releases it before the error passes on. An unfinished run, left by
a crash, ends the way a stop would have: every unanswered call gets
`TOOL_NOT_RUN` with the error `interrupted`, a stopped item follows, and the
run ends `interrupted`; the stopped item's text says a tool may have partly
run. A prompt saved by another Protege version is rebuilt for the session's
kind and saved, costing one cache miss after an upgrade. The session then
starts from its saved mode, tasks and the history since its latest
compaction, and `info.items` holds those items as the client sees them live. A new and a resumed session share one
implementation; only their starting state differs.

Workers run once in Auto mode without user requests or resume.

`Session.finish(outcome, note?)` records how an interactive session went, for
learning later, and finishes it: a finished session is never listed or
resumed again. It is refused with `invalid_request` for a worker or sub-agent,
before the first run, after release, and while a run is going, since
finishing work in progress is almost certainly a mistake; the client cancels
first if it means it. The note is trimmed, a blank one is none, and one over
2,000 characters is `too_long`, with nothing saved. Finishing refuses new work
while it saves; if the save fails, the session stays open and held so it can
be tried again. Then it lets go exactly as release does. Storage's
`finishSession` sets `finished_at` and the outcome only on an open session.

`Session.release()` refuses new work at once, cancels a run that's going,
waits for it to end and save its end, then lets go of the hold. After that
`run`, `setMode` and `respond` fail with `invalid_request`; a second release
does nothing. The engine keeps the sessions it has handed out in a set, and
a session tells it through `onRelease` once it has let go. `disconnect()`
releases every one, then closes storage; a server would call it when a
client's connection drops, since that client can no longer release its
sessions itself. The CLI disconnects on every way out: `/exit`, Ctrl-D and
Ctrl-C.

The instructions in a session's `SessionPrompt` don't change within a Protege
version, so they stay in the cached prefix; nothing that varies between runs,
such as the date, goes there. They are a shared base plus a section for the
session's kind. The base says what Protege is, how runs, modes, declined calls,
the sandbox and Protege's own messages work, and how to work. The kind's
section says who the session works for. An interactive session can ask the
user and submits plans for approval. A worker runs unattended, and its final
reply is the record of the run. A sub-agent's task comes from another agent,
it can't ask the user, and its final reply is all that agent sees. How to use
a tool belongs in that tool's description, which only sessions offered the
tool see. Instructions name no tool their kind lacks, and reminders, which
every kind gets, name none that any kind lacks.

Context is stateless: it reads session's history, which is what the model
sees, and decides which items to add, and session saves them like any other
item. Before each
model call, a `reminder` item states the mode and the current tasks when the
view has no reminder or its latest one shows another mode. So the first call
gets one, every mode change adds one, and so will a compaction that hides the
last. A task change alone adds none, since the model made it. Reminders are
appended, never inserted, so the cached prefix stays the same.

Compaction comes before the reminder, and it is the only way the
conversation shrinks. Protege doesn't clear old tool outputs once the
provider's cache has gone cold, as Codex and opencode don't: a request after a
long pause pays for its whole prefix once, the requests after it read the
cache again, and old outputs cost only cache reads until the budget brings a
compaction. Clearing would save little for what it costs, and every clear
rewrites earlier history, which Anthropic's thinking blocks don't allow.

A `compaction` happens when the estimate is over the provider's budget
(OpenAI's: 200,000 tokens, under the 272K at which it bills a request at
double the input rate). The summary call is the same request with
`summaryInstruction` added, tools and `tool_choice` unchanged, so it reuses the
cached prefix; session reports it as `compacting`. Like Claude Code, opencode
and Codex's remote compaction, it relies on the instruction ("Answer in text
only; don't call any tools") rather than forbidding tools, which on Anthropic
would miss the cache for the whole conversation. An empty or cut-off summary is
a `provider_error`, and so, as in pi, is a reply that calls a tool, even with
text: that text is likely a preamble, which nothing tells from a summary. Any
failure ends the run like a failed model call.
The compaction keeps only the latest user message, which `too_long` bounds.
The summary was written with everything else in view, including outputs the
model hadn't read yet, and keeping no calls means none loses its output. The
view then shows that message, the compaction and everything after it, in saved
order; older reminders drop out, and a fresh reminder follows. The saved summary is the text
the model reads.

That rule, `sinceCompaction` in context, is also all a live session needs:
nothing older than the latest compaction is read again. Every call before it
was answered before it, so repair finds any unanswered calls after it. So resume loads only that
window, `listItemsSinceCompaction` in storage, the same rule in SQL, and after
a live compaction session drops older items from memory. A compaction comes
once the estimate passes the budget, so a session's memory stays bounded
however long it runs. Older items stay saved; a client that wants them back,
for scrollback, would need a call that lists items before a given one. The estimate counts the instructions, tool definitions and the text
the model reads of each item at four characters a token, plus 1,500 per image.
A compaction records the estimate before it, to compare with the tokens the
provider reported.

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
and attaches response usage to the first item. It supplies the turn number
for every item. Storage assigns IDs and timestamps and records the run.

Session alone saves items and artifacts, changes mode and tasks, and owns
the in-memory history. After each save it appends the returned items and
publishes them. Storage keeps history append-only. Context is stateless.

- **Model** — Session's history holds only what follows the latest
  compaction, and a request carries it as its items, without a copy: nothing
  is added to it while a call is in flight, so a request is read during its
  call, and whatever keeps one, such as a test's fake model, copies it. The
  adapter sends only the fields its API needs.
- **Client** — Every saved item in that session has the same public ID and
  representation live and on resume, and on resume it gets the items since the
  latest compaction. Include the text Protege wrote: reminders, knowledge and
  a compaction's summary, which is where a resumed history starts.
  Markers can signal reasoning without revealing native data. The client
  chooses what to display.

A run can fail before it starts. Once started, `run` passes each event to the
caller's `onEvent` and always ends with `run_result`. The run never depends on
its listener. Items reach the client only after they are saved. Of the
events, only items are saved; the rest say what is happening now.

Cancel only asks a run to stop. The run checks its signal before each model
call and each tool; work in flight sees the signal itself. Every early exit
reaches one finish, which picks the end reason (`cancelled`, the provider's
reason or `internal_error`) and calls `endRun` once with an output for each
unanswered tool call and a stopped item. A reply cut off by its output limit
runs none of its tool calls. If the end can't be saved, the client still gets
`run_result` with `internal_error`, and resume repairs the run. Tool calls run
one at a time, and a run stops after 50 turns.

The engine is an in-process TypeScript API whose data is JSON, so a server
can expose it over JSON-RPC: methods become requests, session handles become
IDs and `onEvent` becomes notifications. Handles and callbacks stay local.
The protocol and storage JSON checks verify public data and persisted bodies
at compile time. Opaque provider data is outside that guarantee.

## Storage

Storage keeps everything except artifacts in one SQLite file,
`<home>/protege.db`, through `node:sqlite` and Drizzle ORM. The tables are
defined in TypeScript in `storage/schema.ts`, so every query is checked
against them at compile time and returns typed rows. Every value is a bound
parameter. Drizzle's `node:sqlite` driver exists only in its 1.0 release
candidate, so `drizzle-orm` and `drizzle-kit` are pinned to exactly
`1.0.0-rc.6`; moving to 1.0 final may need small changes. `drizzle-kit`
lists an optional peer on an older `oxc-parser`, so `package.json`
overrides it with the version the architecture test uses. Stable Drizzle
supports better-sqlite3, a native module we chose not to ship.
Domains contain sessions, sessions contain runs, and runs contain items;
foreign keys enforce that nesting.

Columns that identify or connect rows are fixed: IDs, session and run,
turn, kind, timestamps and a tool output's `call_item_id`. Variable
payloads (content, metadata, provider items, a session's prompt and tasks)
are JSON text, and NULL when absent; Drizzle's JSON columns serialize them.
Provider data must be JSON-compatible; the adapter is responsible for that.
An item's content and metadata depend on its kind, which a column can't
express, so storage casts a row to the per-kind `StoredItem` union on read.
Domain names are unique ignoring case through a unique index on
`name COLLATE NOCASE`, and lookups compare with `COLLATE NOCASE`, since
Drizzle can't put a collation on a column.

Items share one ID sequence across sessions, assigned by SQLite. Item order
is `item_id` order: IDs only grow and are never reused because history is
append-only. Every item query starts from one session, so an index on
`items (session_id, item_id)` keeps each session's items together in order;
without it every query reads every session's items. `listItemsSinceCompaction`
is three indexed reads: the latest compaction (reading back from the newest
item), the items it kept (by ID), and everything from it on (a range). One
query joining the last two with `OR` would read the whole session.

`Storage` returns promises but runs SQL synchronously, through the driver's
synchronous `.run()`, `.get()` and `.all()`. A transaction runs from
`BEGIN IMMEDIATE` (`behavior: "immediate"`) to `COMMIT` with no `await` in
between and rolls back on any error, so a save is all or nothing; for a
synchronous driver Drizzle's types reject an async transaction callback, so
the compiler enforces that. One connection serves the whole engine, so an
`await` inside a transaction would let other work's statements join it.
`beginRun` saves a new session, its run and the user's message in one
transaction. Drizzle wraps a failed query's error, so SQLite's own error is
its `cause`.

The database runs in WAL mode, set by `prepareDatabase` and saved in the
file, so readers and the writer don't block each other and only two writers
can collide. SQLite has one writer at a time and no server: a connection that
finds the write lock taken sleeps and retries on a fixed schedule (1 ms rising
to 100 ms, no jitter, no queue) for up to 5 s, then gives up with
`SQLITE_BUSY`. `node:sqlite` is synchronous, so that wait blocks the whole
process, which is another reason transactions stay tiny. Every storage
method runs inside `translateBusy`, which turns that failure (code 5 in the
low byte, on the error or its cause) into `ApiError("busy")`, so any public
call that hits it fails with `busy` and saves nothing. A run that hits it
after starting ends `internal_error` and logs it, like any other failure
mid-run.

The schema changes through migrations. Edit `schema.ts`, then run
`npm run db:generate`: `drizzle-kit` compares it with the last migration's
snapshot and writes the next migration's SQL to `storage/migrations/`, one
folder per migration, committed with the code. Until the first release,
migrations may be collapsed into one baseline, since no user's database
depends on them; the development history was collapsed this way into one
`initial` migration. After the first release a migration is never edited or
removed; a change is a new one. A new database replays every
migration from empty, so new and upgraded databases are built the same way.
Drizzle records applied migrations in `__drizzle_migrations` inside
`protege.db`. History is linear, so comparing how many migrations the
database has applied with how many this Protege knows says whether it's
behind, current or ahead.

Only `prepareDatabase` creates or changes the database, and only `setUp()`
calls it. It refuses a database that's ahead (made by a newer
Protege), changing nothing. A database that's behind and has migrations
applied is first copied with `VACUUM INTO` to `protege.db.<applied>.bak`,
which replaces a leftover from a failed attempt and is never deleted
automatically; it can't run inside a transaction, so it comes first. Then
Drizzle's migrator applies every missing migration in one transaction, so a
failure leaves the database as it was. Run one setup at a time. A
running Protege keeps working through an additive migration; a destructive
one would need Protege stopped first. `checkDatabase` opens the file
read-only and compares the counts. `openStorage` opens an existing database
and never creates one. The bundle copies `storage/migrations/` beside the
compiled code, since `tsc` copies only TypeScript. A database made before
Drizzle has no migrations table, and one made before the baseline looks ahead
of it; delete it and run `protege setup`. With one migration there
is nothing to upgrade from, so the upgrade and backup path has no test until
the first migration after release adds one. Storage enforces integrity, not product limits: session rejects a
message over 100,000 characters with `too_long` before anything is saved.

A hold says one engine has a session open, so two processes never append
to it at once, and resume never repairs a run that another process is still
running. A row in `holds` means held: the session, the holder (a random ID
made by each `openStorage`, so two engines in one process are different
holders) and its process ID. Interactive and worker sessions are held from
the transaction that first saves them; a sub-agent is covered by its
parent's hold. `holdSession` reads and writes under one `BEGIN IMMEDIATE`
lock, so two processes can't both take a session: a live holder means
false, including this one, and a holder whose process is gone (a crash left
the row) is taken over. Liveness is `process.kill(pid, 0)`:
`ESRCH` is gone, and `EPERM` (another user's process) is alive. That only
works on one machine, and a reused process ID can make a stale hold look
alive until that process ends; a cloud version would use leases, or a
server owning sessions, behind the same `holdSession`. `releaseSession`
deletes only this holder's row, so it can never free another's hold, and
never throws, since it runs while cleaning up; a row it leaves behind is
taken over once the process ends. A hold is a door, not a wall: writes
don't check it, so engines hold before opening, saving or repairing.

Artifacts are files under `<home>/artifacts/<session>/`, one per tool call,
named like `57.txt`. They are written to a temporary file and renamed, so a
reader never sees half of one. `readArtifact` accepts only names of that
shape, because the model supplies them. The sandbox denies the home folder,
so commands can't reach artifacts; only `read_artifact` can. Session saves an
artifact before the output that refers to it. `saveArtifact` and
`readArtifact` are the seam for cloud object storage.

## Errors and the log

Some failures are deliberately swallowed so one problem doesn't break
something bigger: a listener that throws, a release that fails, a run's end
that can't be saved, a tool that throws. `logError(home, error, where)` keeps
a record of each, and of a run that ends `internal_error` or
`provider_error`, in `<home>/logs/error.log`: the time and where, then the
stack and each error it wraps. It never throws, writes nothing if the home
folder is gone rather than recreating it, and isn't awaited, so logging
never holds anything up. Past 1 MB the log moves to `error.log.1`, replacing
the older one. Tools log through `ToolContext.logError`, since they don't
know where the home folder is. Expected outcomes aren't logged: declined or
invalid calls, cancels, `provider_unavailable` (which is retried), and errors
the client receives (`busy`, `too_long`, `invalid_request`). The CLI ends with
the message of an engine refusal it didn't expect, such as `busy`, rather
than a stack trace.

## Provider boundary

A provider adapter implements attempts, each one try at one call: a
`ModelAttempt` for the conversation, and for yes/no questions either a
`ClassifyAttempt`, which asks a general model and which `createModelAnswer`
turns into an `AnswerAttempt`, or an `AnswerAttempt` directly, as the
Decisions adapter does. It handles native settings, serialization, failure
classification and retry hints. The shared `withRetries` owns retry timing,
cancellation coordination and retry notifications, for all of them.
Only the adapter should know about the provider SDK. Each adapter is one file
in `provider` named for its API, `openai-responses.ts`,
`anthropic-messages.ts` and `openai-decisions.ts`, and `provider/index.ts`
holds what they share. Each client gets only the key Protege loaded, sent to
the provider's official address, with the SDK's retries off.

`createProvider(name, key, classifier)` gives `api` a `Provider` for the
configured provider: its `callModel`, its `classify` and
`compactAboveTokens`, the estimate above which the conversation is compacted.
Session dependencies carry it, and session passes the budget to
`compactContext`. The budget comes from the adapter, since it has to suit the
model's context window and pricing, which a smaller model would need lower.

`classify({ context, questions })` returns the probability that each
question's answer is yes, in order: knowledge asks whether each page
applies to the task, and tool search will ask the same of tools. It is cheap
by design. `createClassify` holds the rules every way of answering shares: no
questions makes no call, more than 400, the Decisions API's limit, is
refused, and a busy provider is retried as a model call is. It takes an
`AnswerAttempt`, one try at a probability for each question, of which there
are two kinds.

With `classifier: model`, `createModelAnswer` makes a general model the
classifier: `gpt-6-luna` without reasoning, or Claude Haiku 5.5 at low effort.
Everything about that prompt and its reply is there:
the instruction (`CLASSIFY_INSTRUCTION`, which says to judge each question on
its own, since any number, none included, can be yes), one user message with
each question tagged `<question id="q1">` and then the context, last, so a
caller asking the same questions about new context sends the same start,
which a provider can cache, and a strict schema for a list
of answers, each an id and a probability. The adapter only sends those three
through its API, streamed and read whole like a model call, and returns the
reply's text. The schema names no question, so it is the same whatever the
count: an API builds the grammar that holds the model to a schema once per
schema and reuses it, and Anthropic refused to build one for an object
naming 400 required ids. So the schema can't require every question be
answered; reading checks, and a reply that misses one, or doesn't parse, is a
`provider_error`, not a no, and isn't retried; nor is one refused or cut off.
Answers are read by id, not position, so a reordered list can't pin an answer
on the wrong question; an id answered twice keeps its last. Each is clamped
to 0..1, since Anthropic's schemas refuse `minimum` and `maximum` and, against
a cutoff, a value past either end means what the end does. The numbers are a
model's estimates, not calibrated probabilities.

With `classifier: decisions` (OpenAI only), `createDecisionsAnswer` asks
OpenAI's Decisions API, made for this: one plain request to `gpt-6-luna`, its
only model, with the context as the input and each question as a
`predicate`, a statement about the input whose answer is the probability it's
true. No instruction, message layout or schema: those exist to make a general
model act as a classifier. It answers as one reply, not streamed, the only way
it's offered. Its errors are classified as the Responses adapter's are.
Answers come in question order, each clamped to 0..1; a count that's off, or
an answer of another type, is a `provider_error`. A refused question counts as
no, 0, unlike the model path, where a refusal is the whole reply's and a
`provider_error`: here the model declines one question and answers the rest,
and failing the call would cost every other answer. Its `choice` and `score`
types aren't used: a choice spreads one probability across the options, so
pages would be judged against each other, and a score's levels add nothing a
probability doesn't give yet. OpenAI suggests setting a cutoff from labeled
examples; that waits for an eval with real pages.

The OpenAI adapter calls the Responses API through the official `openai` SDK,
with the SDK's own retries off. It streams and reads the response whole, as
the Anthropic adapter does, so both adapters call the same way and a long
reply never leaves the connection idle. It reads the raw events, keeping the
response from the last `response.completed`, `response.incomplete` or
`response.failed`, rather than use the SDK's stream helper, whose final
response adds parsed fields to each item, which would be saved and sent back.
It is stateless:
`store: false`, the whole view on every call, encrypted reasoning included so
it can be sent back, and the session ID as `prompt_cache_key`. Items the model
produced are replayed exactly as saved in `providerItem`, and one another API
saved is rebuilt (below). A tool output answers its call by the `call_id` in
that call's item, with any image as an `input_image` data URL. User messages
are user messages, and text Protege wrote (reminders, stopped and knowledge
items) goes as developer messages. A compaction's summary goes as a user
message: the model wrote it, partly from tool outputs, so it gets no more
authority than the conversation it replaced. Added tools go in
an `additional_tools` input item where the `added_tools` item sits, not in
`tools`: the provider caches the prefix, and `tools` comes before the
conversation, so changing it would miss the cache for everything; tools in
`additional_tools` are usable from that point on and everything before stays
cached. `tools` is the session's own list, the same on every request. An
`added_tools` item with no tools sends nothing. A summary call is the same
request with the instruction added last, so its prefix stays cached. It keeps
`tool_choice: "auto"` like Anthropic's, which needs it for its cache; whether
OpenAI's cache would notice `"none"` is undocumented and unverified. A response
maps `incomplete` to `output_limit` or `content_filtered`. Failures become
`provider_unavailable` (429, 5xx, no connection, timeout, a stream that
dropped or closed before its response finished, or a failed response or
mid-stream error the server blamed on itself), `context_limit` (a 400 for
context length) or `provider_error`; a cancel stays a cancel. A dropped
connection comes as fetch's bare `TypeError: terminated`, which Anthropic's SDK
wraps as a connection error and OpenAI's doesn't, so the adapter knows it by
its words. An account out of quota or credit
also gets a 429, but waiting won't lift it, so the codes Codex treats that way
are a `provider_error`. The live smoke tests run only with
`PROTEGE_SMOKE=1` and a key: many shells export `OPENAI_API_KEY` for other
tools, and a test run shouldn't spend money unasked.

The Anthropic adapter calls the Messages API through the official
`@anthropic-ai/sdk`, on Claude Sonnet 5.5 with adaptive thinking at medium
effort: the middle tier, priced as the OpenAI adapter's `gpt-6.2-sol`, where
Opus and Fable cost two to four times as much. It streams, reading the final
message whole, since the SDK won't send a request that may run this long
without streaming. `max_tokens` is 128K, the
most the model can write, so no reply is cut short; output is billed as made
and rate limits count only what's generated. Strict mode takes only part of
JSON Schema, so a strict tool's schema goes through the SDK's own
`transformJSONSchema`, which moves the rest, such as Zod's `minimum` and
`minLength`, into descriptions the model reads; the tool still checks its full
schema when called. A server's tool, not strict, goes as it came. It is
stateless, with one automatic cache breakpoint that moves with the
conversation, kept for an hour: a write then costs 2× rather than 1.25×, which
pays off because a chat often pauses for longer than the default 5 minutes.
A reply is one assistant message of blocks, each saved as its own item, and
consecutive model items are sent back as one message, in order, so the
thinking blocks' signatures stay valid; Sonnet 5.5 refuses a thinking block if
anything before it has changed (by default for accounts created on or after
August 31, 2026), which is also why Protege doesn't clear old outputs. The one
edit Protege makes is an upgrade refreshing a resumed session's prompt and
tools, so the adapter sends `prefix_mismatch_behavior: "drop_block"` (beta
`thinking-binding-controls-2026-08-01`), as opencode and pi do: the API then
drops the old thinking once, rather than refusing every request after it. Between two replies, everything on the user's side goes as one user
message (tool results first, then stopped notes, a compaction's summary and
the user's words) and Protege's notes after it as one system message
(knowledge, reminders and `tool_addition` blocks carrying whole definitions,
under the `inline-tools-2026-09-15` beta), because Anthropic takes a system
message only right after a user message and right before a reply, or last.
Notes saved by runs that failed before a reply wait for the next reply; only
what follows the last reply ever moves, and nothing there has thought yet. A
summary call adds its instruction as the last note. History that breaks these
rules is a bug, and the adapter throws rather than send it. A tool result says
whether the call failed, and one with nothing in it says "(no output)", since
an empty one is refused. A thinking block cut off mid-stream has an empty
signature and would be refused on every later request, so it isn't saved.
Stop reasons map `max_tokens` to `output_limit` and `refusal` to
`content_filtered`, keeping no items, since a refusal can stop mid-block too.
An ending the adapter doesn't know is a `provider_error`. Failures are
classified like OpenAI's, adding 529 and the busy error types that arrive
mid-stream without a status; "prompt is too long" is told only by its words,
and a spend cap is a 429 that becomes a `provider_error`. A stream that closed
before the message finished is `provider_unavailable`: the SDK reports it as
its own error, not the API's, told by its words too.
Input tokens count cache reads and writes, as OpenAI's include cached ones. Its
smoke tests check what only the API can: a round trip that reads the cache, a
tool added in a system message beside a note with an MCP-style schema, a
summary in text, and a conversation OpenAI started and stopped mid-call carried
on, where the rebuilt call has no thinking before it.

`added_tools` is Protege's own item, not OpenAI's: each adapter renders it
with its provider's append-only way of adding tools mid-conversation,
`additional_tools` items and `tool_addition` blocks. A provider without one
gets a bridge in the style of Hermes, fixed tools that describe and call the
added ones, rather than added tools moved into `tools`: once tool search picks
tools per task, any run may add some, and moving them would miss
the cache each time.

A session continues after `provider` changes in `protege.yaml`: an adapter
replays its own items as they came and rebuilds another API's from Protege's
content, so stored items are never rewritten and switching back replays them
natively. Text stays text, skipped when empty. A tool call keeps its name and
arguments, under an id made from its item's: `toolu_protege_<itemId>` or
`call_protege_<itemId>`, which its output finds the way it finds a native one.
OpenAI's rebuilt call has no `id`, which would pair it with a reasoning item;
Anthropic's parses the arguments, with `{}` for ones that aren't a JSON object,
such as a call cut off at the output limit, which never ran. Reasoning and
server items (a web search, `other`) are dropped: only the API that made them
can read them, as pi drops another model's thinking, so a later text may refer
to results the new model can't see. pi keeps another model's tool calls too,
rewriting their ids; making them from the item's keeps each adapter ignorant of
the other's format. The rebuilt items are the same on every request, so the
cache holds after the first; a later change to how they are rebuilt behaves
like a prompt refresh. In the Anthropic walk a dropped item is skipped before
the user's side ends, so a reply with nothing kept doesn't split it.

`withRetries` retries only `provider_unavailable`, at most 4 times, so a run
makes up to 5 attempts per model call. Before each retry it calls `onRetry`,
which session turns into `activity: "retrying"`; the next `"working"` ends that
activity. It waits for the provider's hint when there is one (the adapters
read OpenAI's `retry-after-ms` and Anthropic's `retry-after` into
`ProviderError.retryAfterMs`), otherwise backoff of 1s, 2s, 4s and 8s, each
varied by up to 20% so workers that hit the same limit don't retry together.
No wait exceeds 60s, whatever the hint says. A cancel ends the wait at once,
and a failure after a cancel isn't retried, since a cancelled attempt can end
looking busy: a cancelled OpenAI stream just ends, like one that closed early.
Retrying is safe because requests are stateless: a failed attempt leaves
nothing stored at the provider. After the last retry, the last error ends the
run. A stream that stalls, sending nothing while its connection stays open,
fails after 5 minutes and is retried like a dropped one: Anthropic's SDK has a
`streamIdleTimeout` of 5 minutes, and Node's `fetch`, under OpenAI's, gives up
on a response body that sends nothing for 5 minutes (undici's `bodyTimeout`),
as Codex's own 5-minute stream idle timeout does. Both are defaults Protege
relies on rather than sets; OpenAI's is Node's, pinned by the runtime Protege
ships. So a run, a worker's included, never waits on a stalled provider for
more than about 25 minutes, five attempts' worth, before it stops.

## MCP servers

Protege offers the tools of MCP servers. `mcp` speaks the protocol through
the official TypeScript client (`@modelcontextprotocol/client`), which only
it imports, and hands back plain data; policy stays in `tools`. It imports
only `protocol`, and is the one module besides `workspace` that starts
processes. `tools` and `api` may import it; session reaches MCP tools only
through `tools`. Its tests run a real local server, `src/mcp/local-test-
server.ts`, and a remote one inside the test process, `src/mcp/remote-test-
server.ts`, both written with `@modelcontextprotocol/server` (a dev
dependency) and left out of the build.

**Configuration.** Servers are global and written by hand in protege.yaml,
as "Configuration and validation" describes. A server's `env` values, or a
remote server's token, come from `loadServerEnv` before any server starts,
looked up as the API key is.
A name that isn't set, or a `.env` that can't be read, leaves out that
server with a notice saying where to set it, such as "MCP server github
didn't start: GITHUB_TOKEN isn't set. Put it in ~/.protege/.env after
GITHUB_TOKEN=, or set it in your environment." A local server gets its variables
on top of the SDK's default inherited set (`HOME`, `LOGNAME`, `PATH`,
`SHELL`, `TERM`, `USER`), so the API key never reaches one. It runs in
Protege's working folder, the project folder for the CLI, as Codex and
opencode default; a per-server folder can come later. Changes apply on the
next start. There are no per-server tool lists and no `required` flag: the mode gates calls, and a failed server
never stops Protege.

**Lifecycle.** `createEngine` starts every server without waiting, so the
welcome screen appears at once. It does every step that can fail first and
starts the servers last, since a throw after they start would leave their
processes running with nothing to stop them. Once `ready()` settles, `api`
builds the session dependencies once, with the tools and notices, and every
session shares them; `createSession` and `resumeSession` wait for that while
the CLI shows "Opening session…". Waiting at the first run instead, as
opencode does, would need tools and notices that arrive mid-session.
`startServers` starts them all at once and returns; `ready()` settles once
each has connected or failed, the same promise every time. A server gets 30
seconds to start, connect and list its tools, enough for `npx` to download a
package on a cold cache. Connecting uses the 2025 `initialize` handshake,
the SDK's default, for both kinds; the 2026 `server/discover` probe is left
out until servers need it. `listTools` follows the server's pages itself. A
server that can't start (a bad command, a refused token, the deadline) is
stopped and skipped, and the rest carry on; `ready()` lists one problem for
each, in config order. Every notice about one server reads `MCP server X
didn't start: <why>`, whether the reason was its entry, a variable or the
start itself, with the reason in plain words rather than the SDK's.
`close()` stops every server at once, connected or still starting, and
never throws; a second call gets the first one's promise. `disconnect`
releases the sessions, then closes the servers, then storage, so no call
comes after `close()`. `call`'s answer for a name not in the catalog is only
a guard, since `tools` checks names first; it uses the same sentence as
`tools`' own, copied because `mcp` can't import `tools`.

Config sets each server's `kind`, `local` or `remote`, from its fields, and
`mcp` builds a `Link` for it: how Protege is linked to that server, made by
`localLink` (`local.ts`) or `remoteLink` (`remote.ts`). It holds the
transport, the words for why a start or a call failed, and for a local
server the reason it stopped and its stderr, so `startServer` and `callTool`
treat both kinds alike. Codex and opencode keep a per-server state in the
same way, above the transport.

**Local servers.** `mcp` speaks stdio through its own small transport rather
than the SDK's, which can only signal the process it spawned. Like
`run_command`'s commands, each server runs in a process group of its own,
and is stopped the same way, with `stopGroup`, so a wrapper such as `npx` or
`uvx` never leaves the real server behind; `close()` waits until each has
closed or been sent SIGKILL, and sends nothing to a server that has already
closed, whose group id may since belong to another process. Messages
are read and written with the SDK's `ReadBuffer` and `serializeMessage`.
Each Protege process runs its own servers, as child processes with the
user's privileges and outside the sandbox: the one exception to workspace
owning processes, made by the user configuring the server.

A failed start has two common causes, put in plain words: a command that
doesn't exist is "foo wasn't found. Check that it's installed and on your
PATH." rather than Node's `spawn foo ENOENT`, and a process that ended first
is "it exited before answering" rather than the SDK's "Connection closed".
Both are told from the transport's state, read before it's closed, not from
the SDK's text. Then come the last 3 non-blank lines of the server's stderr,
which is where a server says why. Its stderr is read as it arrives, since a
server blocks once a pipe nobody reads is full, and only the last 1,000
characters are kept, as opencode keeps them, so the first line shown may
have lost its start. Codex and Claude Code send stderr to a log, and
opencode shows a server's status in a sidebar; Protege has no MCP status
view, so the notice is the one place to see why. That holds only at
startup. A server that stops mid-session gets no notice of its own: a call
to it tells the model, and the user under that call, that it stopped and
that restarting Protege brings it back, and a server that fails again on
restart says why in its startup notice. Its stderr from the first stop is
shown to no one, since the model doesn't get it; logging it to
`logs/error.log` with `logError` is the fix if that's ever missed.

A message too big for the `ReadBuffer` (10 MB without a newline, the SDK's
default, set explicitly) would throw where nothing can catch it and end
Protege, so the transport stops that server instead and says why, as the
SDK's own transport does: once part of a message is lost, the rest of the
stream can't be trusted, so nothing more is read from it while it stops
(the SDK's keeps reading). Codex and opencode stop a server for the same,
at 8 and 16 MB. A server that dies mid-session isn't restarted, as Codex,
opencode and pi don't restart a local one. The transport is stopped once
its process has exited or it has begun stopping it, and the SDK then fails
every call at once, so the call in flight and every later call answer that
it stopped and its tools aren't available until Protege restarts. That text
goes to the model, so it carries no stderr: the model can't act on it, a
server may print what it shouldn't there, and every later call would repeat
it. A stream the transport stopped trusting adds that reason, since it's
Protege's own.

**Remote servers.** A remote server is reached with the SDK's
`StreamableHTTPClientTransport`; the older SSE transport isn't offered. Its
token goes in an `authProvider` whose `token()` returns it, so the SDK sends
`Authorization: Bearer` on every request, and the SDK follows a redirect only
to the same origin, so the token never reaches another site. The token
appears in no notice, model text or catalog; only its variable's name does.
A remote server has no stderr, so its notice is the reason alone. `close()`
aborts what's in flight and sends no DELETE, which opencode sends: the
session lapses on the server.

A request fails in ways whose own text is no use, so `requestFailure` words
them, for the user at startup and for the model on a call. A refused token
is "it refused the token in GITHUB_TOKEN", or with no token "it needs
authorization, and Protege supports only a token in bearer_token_env"; the
SDK reports a refusal as its own `UnauthorizedError` or
`InsufficientScopeError` when it holds a token and as a 401 or 403 when it
doesn't, so all four count. A 404 once the server has given a session means
it has forgotten it: "it no longer knows this session. Restart Protege to
reconnect." Before that, a 404 means the url is wrong, and gets the next
rule. Any other status is "it answered HTTP 502", never the reply, which may
be a whole page. Anything else is the error's message with its cause, since
`fetch` says only "fetch failed" and keeps the reason (`getaddrinfo ENOTFOUND
…`) in `cause`. A remote server is never marked stopped: a call that fails
leaves it up, and the next call tries again, since a 502 or a dropped
connection may pass; the SDK retries no POST. After a forgotten session the
SDK keeps sending it, so every later call gets the same answer. Codex and
opencode reconnect instead, which can come later; opencode also notes that
some servers answer an unknown method with a 404, which stopping the server
would have punished.

Every normal way out of the CLI disconnects, so servers are stopped. After an
abnormal end (a crash, `kill -9`, the terminal closing) nothing stops them:
the OS gives orphaned children to the system rather than ending them. Most
exit anyway, when their stdin ends or their next write finds no reader, but
one that ignores both keeps running. The same holds for a `run_command`
command, which also outlives its timeout then. There is no exit hook: Node
runs one only for a crash, not for a signal, and no single mechanism covers
every case on macOS.

**The catalog.** Once connected, the servers' tools form the engine's
catalog, fixed until exit (`buildCatalog`). A tool's model name is
`mcp__<server>__<tool>`, with every character outside `a-z A-Z 0-9 _` turned
into `_` in Protege's code, so saved names stay the same for every provider
and are also code identifiers, should code mode come. A name over 64
characters, or one already taken, is cut and given `_` and the first 8 hex
characters of the SHA-256 of the original server and tool names, as Codex
and pi do; the originals differ, so no tool is left out and nothing is
reported. A tool a server lists twice is kept once, since two tools with one
name would make the provider refuse every request. The first to arrive keeps
the clean name (config order, then each server's order), so reordering the
config can swap two such names. Each entry keeps the tool's description (or
none), its input schema as sent, and `readOnly`: true only when the server
marks it `readOnlyHint` and not also `destructiveHint`, which Codex also
reads as a write. The other hints are ignored, and so is
`execution.taskSupport`: a tool that requires being called as a task fails
with the server's own error. A map from model name to the server and the
tool as listed (`routes`) gives a call the original names, so names are
never parsed. The catalog is derived and never saved: any process builds the
same one from the same config and servers, unless a server differs between
machines, such as an unpinned `npx` package.

**What the model sees.** MCP tools reach the model only through
`added_tools`; `prompt.tools` stays the built-ins. With tool search off, the
search step adds the slice (`Tools.available`) less those already in the
view, after the lesson when knowledge is on; with both searches off it makes
no task summary. The slice is the catalog's tools in order, stopping at the
first that would take the definitions as sent past `MAX_ADDED_TOOLS_CHARS`
(context's `countToolsWithinLimit`, which `latestToolsWithinLimit` shares),
so the tools left out are always the catalog's tail. There is no cap per
tool: one huge schema early in the config crowds out the rest, and the
notice names the servers to check, which the user controls. Codex skips a
tool that doesn't fit and carries on, for its plugin tools, and leaves the
tools of servers the user configures uncapped. The slice is computed once
per engine, so every run takes the same one; choosing servers by domain,
when it comes, belongs where the slice is built. So an item is added only
when something is new: a session's first run, the first call after a
compaction, and a resume with new servers. History is never edited. A tool
whose server is gone in this process stays declared until a compaction, and
calling it gets the no-such-tool error every unknown or unoffered tool gets:
"There is no tool named X in this session. If the task needs it, say so."
The wording assumes no user, since every kind of session gets MCP tools, and
`tools` never reads an `mcp__` prefix. A sub-agent gets the slice, or
whatever tool search found, through its parent's tools.

Three sets of MCP tools: the catalog, every tool of every server that
started, which `mcp` builds; the available tools, which this engine offers
and can run, chosen once by `api`; and those in a conversation's view. With
tool search off, the available tools are the slice; with it on, the whole
catalog, which search picks from. `tools` registers only the available
tools, the `extra` that `Tools.available` is derived from, so with tool
search off a tool past the slice doesn't exist in this process, for the
model or the runner, as Codex lets a tool be called only when it's shown or,
with tool search on, findable. With tool search on, a tool search could find
but hasn't added can be called; Claude Code instead refuses a deferred tool
until it's loaded, which would need the runner to read the view.

**Running a call.** `mcpTools(available, call)` turns catalog entries into
ordinary `Tool`s, which `createTools` takes as `extra`, so one lookup,
argument check, permission gate and catch serve built-in and MCP tools
alike, as opencode registers MCP tools beside its own. An MCP tool's
`prepare` checks only that the arguments are a JSON object; the server
checks the rest and says what's wrong. Its definition drops the `$schema`
marker, as `defineTool` does, gets empty `properties` when the server left
them out, as OpenAI requires and Codex and pi add, and gets `type: "object"`
when it has none, as Anthropic requires. It also loses `anyOf`, `oneOf` and
`allOf` at its top, which Anthropic refuses on any tool, as pi and Hermes drop
them; nested ones stay. They usually only say which fields are required
together, which the server checks anyway. OpenAI accepts them there with
`strict: false` (tried once against the real API with Protege's model,
December 2026), so it loses only that hint, for one shape on every provider.
Nothing else is changed. Still open, for other
providers: property names they refuse, which pi leaves such a tool out for.
A schema the provider refuses would break every request of a session that
added the tool, as a bad image would. An MCP tool's effect is `read` when
the catalog marks it read-only, otherwise `write`: reads run in every mode,
and the rest ask in Ask, run in Auto and are denied in Plan, since
workspace's read-only enforcement doesn't reach them. The hint is trusted
because the user chose the server, though the spec calls annotations
untrusted. MCP tools are sent with `strict: false` (`ToolDefinition.strict`,
read as `strict ?? true`), since their schemas rarely meet the strict rules;
the server checks arguments. The title is `Use <server>: <tool>`, and an
approval's detail lists the arguments as `key: value` lines. The output is
an ordinary `tool_output`: `call` returns the full text, session caps it,
and MCP tools are listed to overflow to an artifact.

**A call.** `call(name, args, signal)` follows the route and returns
a result shaped like a tool's: `output`, `image`, and `error` of `failed` or
`timeout`. A call gets 300 seconds, flat, as in Codex: enough for a big
search or a build, and Esc ends it sooner. The SDK times it and, when time
runs out or the run is cancelled, sends the server
`notifications/cancelled`. Progress doesn't extend it, so Protege asks for
none. The numbers vary widely elsewhere: pi waits 30 seconds, reset by
progress, with no total; opencode 12 hours. The SDK's check of the output
against the tool's `outputSchema` is turned off by passing the tool without
it, as opencode does: a server whose result breaks its own schema would turn
a call that did its work into an error, and the model might do it again.

Every failure is a result rather than a throw; only a cancel rethrows, which
the runner reports as `cancelled`. The SDK reports an abort as a timeout, so
a cancel is told apart by the run's own signal, checked first. The tool's
own error (`isError`) is `failed` with its text; a stopped server is
`failed`, as above; running out of time is `timeout`, saying the call may
have partly run; anything else, such as the server rejecting the call, is
`failed` with the SDK's message, as Codex, opencode and pi pass it on.

`translateResult` builds what the model sees. Text blocks, and embedded
resources' text, are joined with blank lines. The first image, from an
image block or an embedded resource, is kept when its first bytes say it
is PNG, JPEG or WebP and it is at most 2 MB, with the type its bytes give:
a provider refuses an image that isn't what its type claims, and the item
would be replayed in every later request, so the declared type isn't
trusted. GIF is left out, since OpenAI refuses animated ones. Every image is
mentioned in the output, as `[image: image/png]` or why it wasn't shown,
so the output says what came back even with no text. Audio, resource links
and other embedded resources are one-line mentions; `structuredContent` is
JSON only when there is no content, since servers are asked to repeat it
as text; and a result with nothing says "(no output)". Unlike `view_image`,
which decodes and resizes as Codex's does, an image's size in pixels isn't
checked: a provider refuses one over 8000 px on a side, and servers rarely
send one. pi and opencode pass images through unchecked; Codex instead
replaces an image the provider refused in the requests it sends, leaving
history as it was, which would also cover size and is the fuller answer if
such refusals appear.

**Notices.** A notice is a line for the user when Protege keeps going but does
less than it was set up to do: a failure it chose to work around. A failure
that stops a run has a stop reason; one the model sees, such as a tool's or a
stopped MCP server's, is in the transcript; a bug or a cleanup failure that
changes nothing asked for goes to the error log alone. So wherever Protege
logs a failure and carries on, it also gives a notice, unless the model sees
the failure or it's only cleanup.

They reach the client on whichever channel is open when they're known.
`SessionInfo.notices`, in the answer to opening a session, holds what was
found when the engine started, in this order: mistakes in the config's
server entries, servers left out for a variable, servers that didn't start,
and tools that didn't fit, as "12 MCP tools didn't fit and aren't available:
github (10), notes (2)." `api` builds them once with the session
dependencies, which carry them to each session's info. During a run, a
`notice` event says it at once, in order with the rest: today when a
knowledge search fails, or a search's result is left out for its size, as
"Past work wasn't used for this task: the model provider couldn't be
reached." Session words it, with the reason a stopped run gives for the same
cause; the details go to the error log. Neither kind is saved or shown to the
model, so a resumed session shows only the engine's. The engine reaches the
client only through answers to its calls and a run's events, so nothing can
arrive between runs; nothing needs to yet. A client treats both kinds the
same: the CLI prints each in yellow, the engine's under the header, and the
worker as progress, each through the code that handles the event.

**Later.** Real tool search; OAuth (`protege mcp login`),
custom headers and reconnecting after a session ends, for remote servers; stopping
local servers on Windows, which has no process groups (`taskkill /T /F`, as in
opencode and pi), without `detached`; logging the stderr of a server that
stops mid-session; restarting
servers; `protege mcp add`; the model adding servers with approval; server
instructions beside the tools they describe; `list_changed`; and per-domain
and organization layers.

## Command line

The `protege` command is `src/cli/index.ts`, declared as `bin` in
`package.json`; `npm link` puts it on the `PATH` for development. The folder
it runs in is the workspace. The interface is Ink: React components rendered
to the terminal. It imports only `api`, and `ink`, `react`, `@inkjs/ui`,
`marked` and `tsx` stay inside `cli`. Node strips the TypeScript types but
can't run JSX, so `index.ts` registers `tsx` (pointed at Protege's own
tsconfig, wherever it runs) and imports `main.tsx`; it is compiled for
distribution later.

`main.tsx` checks readiness first and prints any problems as plain text, asks
the terminal for its background color, then renders `App`, waits for it to
exit, and disconnects the engine in one place, which lets go of the session.
Components never disconnect; they call Ink's `exit()`. `App` shows the
welcome screen until a session opens, then the chat. The welcome screen is in
Ink's live area, so the switch erases it, and the chat prints the same header
in the same place.

`protege setup` and `protege worker` run before any of that, without Ink.
`protege worker --domain <name> "<task>"` (`worker.ts`) runs one worker
session in this folder and ends, so it can run from a script or a scheduled
job: `cron`, `launchd` or a systemd timer, which stay outside Protege until a
scheduler of its own is needed. It needs no terminal. Each finished tool call
(`✓` or `✗` and its title), the notices and anything that holds the run up,
such as compacting, go to stderr; the run's last reply goes to stdout, so
`protege worker … > report.md` keeps only the result; it waits for that to be
handed over before exiting, since exiting drops what's still queued for a
pipe, which cut Claude Code's piped output at 64 KB. It exits 0 when the run
completed and 1 for anything else: a stopped run, saying why, a refusal, with
its message, or no such domain. The domain must exist, since a typo shouldn't
make a new one and knowledge is kept by domain; a wrong one says to run
`protege`, whose welcome screen lists them filterably, rather than listing
what could be hundreds. Ctrl-C and SIGTERM, which schedulers send to stop a job, both cancel the
run, as opencode and Codex treat them, so it saves its end as any cancelled
run does, and a second signal quits. A stop while the session starts runs
nothing. The task is one argument for now;
reading a longer one from a file or stdin can come when a recurring task
outgrows a line. It's the shape of `codex exec` and `claude -p`. It needs no
change to the API: a worker is `createSession({ kind: "worker" })` and one
`run`.

Nothing takes over the window: everything prints below the shell prompt and
scrolls with the terminal. Ink clears the window when its live area fills it,
so the welcome screen always stays at least a row shorter.

- **Welcome.** The header, then a list. The header (`header.tsx`) is a small
  bird beside three lines: the name, the tagline and the folder. The bird
  (`bird.tsx`) is drawn in pixels, two to a character, in the terminal's own
  colors. A solid character has its color behind it too, which fills the gap
  some terminals leave between rows. On launch it opens its wings, lifts off
  for two beats, lands and blinks, once; it lifts into the header's blank
  first line, so nothing else moves. A narrow window loses the bird. Two
  blank lines follow the header, here and in the chat; a short window gives
  those up before list rows. You always choose the session and, for a new
  one, the domain. Sessions start on "New session"; with none open it goes
  straight to domains. Domains start on the most recent, so reusing a domain
  is the easy path. A new domain is named in place, which is also where a
  first launch starts, with a line on what a domain is. In use, not found and
  invalid names are explained in yellow. `ListPicker` pins "New session" or
  "New domain" above a window of up to 8 rows, fewer in a short terminal. A
  longer list scrolls with bare "↑ more" / "↓ more", and typing filters it by
  title or domain, starting on the first match; Esc clears the filter, then
  goes back. Its height never changes, so nothing moves. While a session
  opens, which waits for the MCP servers, the picker gives way to "Opening
  session…", so a second Enter can't open another. Ctrl-C leaves at once,
  since nothing is held yet.
- **Chat.** Finished entries go into `<Static>` and stay in scrollback: the
  header, your messages from the engine's `user` items on a gray band,
  replies rendered from Markdown, and each finished tool call (`✓` or `✗`,
  its title and two lines of output), indented so replies stand out. Recalled
  knowledge is indented too, as "◆ Learned from past work" and the pages it
  came from by name, and added tools the same way, as "◆ Added 42
  tools" and two lines of their names (none, nothing). The engine's notices
  follow the header in yellow, and a run's land in yellow where they happen.
  A resumed session replays its last run the same way, after "(N earlier
  messages)". The live area holds
  tool calls still running (`●`), unfinished tasks, then the spinner (braille
  wings, the activity's word shimmering in cyan, elapsed time) or a request,
  then the input and a footer with the mode (Auto in yellow, Plan in cyan),
  the domain and the folder, since the header scrolls away;
  short of room, the folder goes first. `chat-state.ts` turns each run event
  into state, a pure reducer that is tested on its own. Enter during a run
  waits and keeps the draft. Esc or Ctrl-C stops a run; Ctrl-C again while it
  stops leaves, once disconnecting has saved the run's end. Shift+Tab cycles
  Ask, Auto and Plan. Only `/finish` and `/exit` are commands; another
  `/word` is explained, not sent. A refused message comes back to the input.
- **Requests** replace the spinner and the input with one prompt in a gray
  rounded box titled with the wings at rest. Approval shows at most four
  detail lines. "Don't allow, and say what to do instead", "Something else…"
  and "No, say what to change" open a one-line input. Questions go one at a
  time: ←/→ move between them, and Enter on the last sends them all. Esc
  answers "no" rather than stopping the run: approval declines, a plan isn't
  approved, and every question is skipped (`null`). Ctrl-C stops the run.
- **Leaving.** `/finish` asks how it went (It worked / It didn't work / Keep
  it open), then for an optional note, finishes and exits; during a run it is
  refused. `/exit`, or Ctrl-D on an empty input, leaves the session open to
  resume. Ctrl-C at idle shows "Press Ctrl-C again to exit" for two seconds.

Colors are the terminal's named colors, so they suit light and dark themes:
cyan for Protege, yellow for attention, green and red for results, magenta
for what Protege gains (knowledge and tools), and dim for detail.
`markdown.ts` styles replies the same way: headings, bullets, numbers and
names in code marks in cyan, links in blue, and never the colors of results.
Its tables have one line, under the header, and numbers on the right. The
band is the exception, since no named color is a subtle gray in every theme:
`background.ts` asks the terminal for its background (OSC 11) before Ink
starts and picks a gray slightly lighter or darker from the 256-color
palette. With no answer, or too few colors, there is no band and a cyan `›`
marks your messages instead. Tests render components with
`ink-testing-library`, typing keys into a fake stdin against a fake engine or
session. Each key, event and first render goes through `settle` in
`keys.ts`, which runs it inside React's `act()`, so every render and effect
it causes has finished before the test looks; `press` types keys one at a
time that way. `keys.ts` is for tests only, so the build leaves it out. A fixed wait lost keys on a
busy machine: a component that has just appeared starts listening for keys
in an effect, and a key typed before that effect ran went nowhere.

## Naming

1. Name types for the concept they represent.
2. Name functions for the action they perform.
3. Use one word consistently for each concept, such as response.
4. Choose names that make sense at the import site.
5. Prefer explicit shapes. Derive types when doing so protects an invariant.
