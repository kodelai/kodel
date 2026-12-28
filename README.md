# Kodel

Spec-driven pipelines that run inside the coding agent you already use, and are checked outside of it.

[![npm](https://img.shields.io/npm/v/@kodel-ai/kodel?include_prereleases)](https://www.npmjs.com/package/@kodel-ai/kodel)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue)](https://github.com/kodelai/kodel/blob/main/LICENSE)

> **Status: beta.** Formats and commands may still change before 1.0. The guides in
> [docs/](https://github.com/kodelai/kodel/tree/main/docs) are being written.

You describe how work is done as a pipeline: steps for the agent, checks, and the points where a person decides.
Kodel hands the steps out one by one and checks every result itself, so an agent cannot skip a step or claim a
result it does not have. Everything runs on your machine, with the agent and the subscription you have.

- **Pipelines** in YAML: agent steps, commands, reviews, human gates, forks and joins.
- **Tasks**: a local backlog, or the tracker of a plugin; Kodel can start ready tasks in the background.
- **One window** for all projects: what waits for you, what the agents do, the changes at a gate. It is a desktop app,
  or a page for a browser and a phone.
- **Workspaces and a sandbox**: a run works in its own git worktree, and background agents run in a sandbox.
- **Pull requests**: a pipeline can open the pull request, wait for its checks and merge it.
- **Plugins and connectors**: your own trackers, code hosts and tools.

## Desktop app

Download it from [Releases](https://github.com/kodelai/kodel/releases): a `.dmg` for macOS (Apple silicon and Intel),
an `.AppImage` or a `.deb` for Linux (x86_64). It carries its own Node and `kodel`; the macOS app and the AppImage
update themselves. You need a coding agent installed and signed in: Claude Code, Codex or OpenCode. There is no
Windows app yet.

Open it, add a project folder, and follow the first-run steps. How it works: [docs/desktop.md](https://github.com/kodelai/kodel/blob/main/docs/desktop.md).

## Command line

Requirement: Node >= 22.19. Kodel works with Claude Code, Codex and OpenCode (see
[adapters](https://github.com/kodelai/kodel/blob/main/adapters/README.md) for what is checked on a real agent).

**1. Install.**

```bash
npm install -g @kodel-ai/kodel@beta
```

**2. Set up your repository.** In the repository you want to work on:

```bash
kodel init
```

It adds the MCP server, the skills, the config and the hooks for the agents it finds.

**3. Create a pipeline.** Restart your agent so it picks up the MCP server, then ask it to design one:

```text
/kodel-design
```

Follow the agent's instructions. When it proposes a pipeline, accept it in a terminal:

```bash
kodel pipeline proposals show
kodel pipeline proposals apply <name>
```

**4. Run it.** Give the agent a task:

```text
/kodel-run fix the login timeout
```

The agent works through the steps, and the engine checks each result. When a run needs you, the agent
says what to look at and which command to decide with:

```bash
kodel status              # list the runs, or show one
kodel gate approve <run>  # decide the human step a run is waiting at (or: gate reject)
kodel report <run>        # where the time went and what was redone
```

An example of a full pipeline, with a plan, two human gates, a review and tests, is
[`examples/pipelines/feature.yaml`](https://github.com/kodelai/kodel/blob/main/examples/pipelines/feature.yaml).

**5. Open the window (optional).** The same screens as the desktop app, in a browser:

```bash
kodel project add   # once in each project
kodel daemon run    # then open the address it prints
```

See [docs/web.md](https://github.com/kodelai/kodel/blob/main/docs/web.md) for pairing a phone and for access from outside.

## Forks and subagents

A pipeline may fork: several branches run at once and meet at a `join: all` step. How the agent works
the steps that are open at the same time is set in the project config (`.kodel/config.yaml`):

```yaml
agents:
  subagents: auto   # yes: one subagent (worker) per open step; no: one step after another;
                    # auto (default): in parallel only when the agent says it can start subagents
  max_parallel: 8   # how many steps may be worked at once (1-64); the others wait their turn
  claim_ttl_s: 900  # how long a worker's hold on its step lasts unless it renews it (1-86400)
```

The engine still checks every step itself; a worker's hold only keeps two workers off one step.
With `auto`, until the agent has said what it can do, the answer that hands out the open steps one by
one tells it how: if it can start subagents, it calls `pipeline_next_step` again with
`subagents: {can: true}` and the steps are handed out to workers; if it cannot, it carries on one step
at a time. With `no` it is not asked. What the agent says it can do (`subagents` on `pipeline_next_step`) is kept by the
running server only, not in the run's files: after the server restarts, the steps are handed out one
by one until the agent says it again.

## Commands for people

These ask for confirmation and refuse to run without a terminal, on purpose: an agent can propose,
only a person decides.

| Command | What it does |
| --- | --- |
| `kodel init` | Set the project up for your coding agents. |
| `kodel status [run]` | List the runs, or show one. |
| `kodel wait <run>` | Stay until a run stops waiting for a person, print one line, exit. It changes nothing. |
| `kodel gate approve\|reject <run>` | Decide the human step a run is waiting at. |
| `kodel answer <run>` | Answer the question a step of a run asks you. |
| `kodel resume <run>` | Carry on a paused run, with more attempts for the step that stopped it. |
| `kodel ack <run>` | Accept the state of a run after you changed it by hand. |
| `kodel seal <run>` | Accept the files of a finished run after a deliberate change. |
| `kodel report [run]` | Where the time went and what was redone in a run. |
| `kodel pipeline changes ...` | Review a change to the pipeline of a run that is going. |
| `kodel pipeline proposals ...` | Review a pipeline the agent proposed outside a run. |
| `kodel tui` | The runs of this project and what waits for you, in the terminal. |
| `kodel daemon run` | The one node of your user: the web UI, the API and, in each registered project, the starts (unless its `autostart` is off or the queue is paused) and resumes the `serve` block of its config says (`docs/daemon.md`); `kodel daemon status` and `stop` beside it. |
| `kodel project add` | Register this project with the node; `kodel project pause\|resume` stops or goes on with its queue. |
| `kodel task approve <key>` | Let `kodel daemon` start a task an agent made or changed. |
| `kodel feedback [text]` | Send a bug report, an idea or a note to the Kodel developers. |

Run `kodel <command> --help` for the options.

`kodel daemon` is one process for all your registered projects: it serves the web UI and, where you turned
it on, starts the tasks your rules match in background agents and resumes them after you decide; it decides
nothing itself. It replaces `kodel serve` and `kodel web`
([docs/daemon.md](https://github.com/kodelai/kodel/blob/main/docs/daemon.md)).

## How it is built

A Bun workspace in TypeScript, shipped as a single JavaScript file that runs on plain Node.

| Package | Role |
| --- | --- |
| `packages/pipeline-core` | The pure engine: pipeline spec, result checks, run state machine, redaction, and the MCP tool definitions. No file system, process or clock access. |
| `packages/local` | Local adapters: file state store, process executor, git snapshots, clock, local tasks. |
| `packages/cli` | The `kodel` command, including the human-only commands. |
| `packages/node-client`, `packages/run-feed`, `packages/ui` | The window: the client of a node, a run as a person follows it, the screens. |
| `packages/plugin-api` | Types and test helpers for writing plugins. |
| `packages/testkit` | Scripted and adversarial fake agents and fixtures (private). |
| `apps/desktop` | The desktop app: a Tauri shell around the same `kodel`. |

The engine knows nothing about transport or I/O, and node and check kinds are registered by `kind`.
That is what lets a server backend implement the same adapter interfaces later. The principles
behind this (untrusted agent input, fail-closed, redaction on every write, humans decide trust) are in
[AGENTS.md](https://github.com/kodelai/kodel/blob/main/AGENTS.md). How Kodel reads the logs of your agent sessions is in
[docs/history.md](https://github.com/kodelai/kodel/blob/main/docs/history.md). `kodel init` keeps the history of the
runs under `~/.kodel/projects/<id>` (`storage: home` in the config; `kodel init --storage project` keeps it in
`.kodel/runs`, which is also what a config without the key means) ([where the history is kept](https://github.com/kodelai/kodel/blob/main/docs/history.md#where-the-history-is-kept)).

## Learn more

[Pipelines](https://github.com/kodelai/kodel/blob/main/docs/pipelines.md) ·
[Tasks](https://github.com/kodelai/kodel/blob/main/docs/tasks.md) ·
[Workspaces](https://github.com/kodelai/kodel/blob/main/docs/workspaces.md) ·
[Sandbox](https://github.com/kodelai/kodel/blob/main/docs/sandbox.md) ·
[Pull requests and checks](https://github.com/kodelai/kodel/blob/main/docs/code-host.md) ·
[Plugins](https://github.com/kodelai/kodel/blob/main/docs/plugins.md) ·
[Connectors](https://github.com/kodelai/kodel/blob/main/docs/connectors.md) ·
[Skills](https://github.com/kodelai/kodel/blob/main/docs/skills.md) ·
[Voice](https://github.com/kodelai/kodel/blob/main/docs/voice.md) ·
[Feedback](https://github.com/kodelai/kodel/blob/main/docs/feedback.md)

## Something went wrong?

Open an [issue](https://github.com/kodelai/kodel/issues/new/choose), or send a note straight from
the terminal:

```bash
kodel feedback "gate refuses to run in tmux" --type bug   # or: feature, feedback
```

It sends only your text and a short description of your system, shows both, and asks before it sends. In the window,
**Feedback** at the foot of the left column does the same, takes files, and shows the answers
([Feedback](https://github.com/kodelai/kodel/blob/main/docs/feedback.md)).
For a security problem, see [SECURITY.md](https://github.com/kodelai/kodel/blob/main/SECURITY.md) instead.

## Contributing

To work on Kodel itself you need [Bun](https://bun.sh) as well as Node. `bun run build` produces
`packages/cli/dist/kodel.js`, the same file that is published.

```bash
bun install --frozen-lockfile
bun run typecheck
bun run lint
bun test
bun run build && node scripts/check-artifact.mjs
```

CI runs the same on Linux for a pull request, and on macOS too for a push to `alpha`. Sign off your commits (`git commit -s`): the project uses
the Developer Certificate of Origin. Open a pull request into `alpha`, never push to `main`. Everything committed,
including comments and commit messages, is in English. Read [AGENTS.md](https://github.com/kodelai/kodel/blob/main/AGENTS.md) before you start:
it also says what an AI agent may and may not do in this repository.

## License

Apache-2.0. See [LICENSE](https://github.com/kodelai/kodel/blob/main/LICENSE).
