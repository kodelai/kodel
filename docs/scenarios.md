# Scenarios of the run feed (TASK-PSJR)

A scenario plays an agent's run on an isolated node with no model: a throwaway project, a pipeline whose checks are cheap
shell commands that pass or fail on purpose, a task, and a fake `claude` that drives the run through the real kodel
server. It is for looking at the run feed of the window by eye, and for tests.

## Start one

```sh
bun scripts/try-scenario.ts <scenario> [--fresh] [--port <n>] [--pace <ms>]
bun scripts/try-scenario.ts --list
```

It makes the project `/tmp/kodel-scenarios/<scenario>` (git, `.kodel/config.yaml` with tasks on and
`engines: { claude: { worker: sdk } }`, the pipeline in `.kodel/pipelines/`), writes the fake into
`/tmp/kodel-scenarios/.fakes/<scenario>/`, and starts this worktree's node with `scripts/try-node.ts` with
`/tmp/kodel-scenarios/bin` first on `PATH`. The `claude` there starts the fake of the project the agent works in (by
its git repository, so a worktree of the run finds it too). When the node has the project, the script adds the
scenario's task and prints its key and what to do. Pair with the link the node prints, open the board, the task, and
press Start. Ctrl+C stops the node.

- `--pace` (300 ms by default) is the time between the events the fake writes, so the feed can be watched live; `0`
  writes them at once.
- `--fresh` removes every scenario project and starts the node's state over (pair again).
- Several scenarios can be started one after the other on the same node; each project keeps its own fake. A project
  already there is kept; each start adds a new task to it.
- `/tmp/kodel-scenarios` must be yours and not writable by others (its `bin` goes first on `PATH` with no sandbox): the
  script refuses it otherwise. When the stand stops, the agents it started may still run; it prints how to list them.
- Nothing outside `/tmp/kodel-scenarios` and try-node's `/tmp/kodel-try/<worktree>` is written; `~/.kodel` is not
  touched. The script runs a person's commands (`project add`, `project pause`, `daemon run`) at its terminal.
- The fake's log is `/tmp/kodel-scenarios/.fakes/<scenario>/fake-claude-stream.log`: every message, kodel call and
  answer.

## The scenarios

| name | what it shows |
| --- | --- |
| `psjr` | a long step the person writes into; the answer comes under the message; a gate; the end |
| `question` | the agent asks two questions (`pipeline_ask`) and goes on with the answers |
| `gate` | a gate, the person's question at the gate, an edit of the agent that outdates the checks |
| `retry` | a check fails, the second attempt passes; a command step |
| `pause` | three failed checks in a row pause the run; after a resume the fourth attempt passes |
| `fork` | a parallel fork of three steps, each worked by a subagent; one worker asks the person |
| `subagent` | two Task subagents inside one step |
| `gone` | the agent's process exits in the middle of a step (once: a restarted agent finishes it) |
| `denied` | two tools the agent's permissions refuse; the step still passes |
| `stopped` | the agent ends its turn without handing the step in, and again after kodel's reminder; the person's "go on" finishes it |
| `change` | the agent proposes a change of the pipeline; the run waits after the step |
| `all` | a long demo through most of the above |

Each lists the cases of the feed's plan it covers (`covers`) and the steps for the person (`guide`):
`packages/testkit/src/scenarios/feed/library.ts`.

## The fake's script

`writeFakeClaudeStream` (`packages/testkit/src/fake-claude-stream.ts`) plays one turn per message. A turn is chosen by
its `match` (a regular expression on the message): kodel's own messages start with `Kodel run `, a person's do not
(`WAKE`, `PERSON` in `scenarios/feed/tools.ts`). `turns` are played once each, `repeat` any number of times, `rest`
for the others. `pace` is set for the script and for a turn.

| step | what it does |
| --- | --- |
| `say` | text, streamed in pieces |
| `tool`, `kodel` | a tool call with its input and output; a kodel tool called for real |
| `sh`, `write`, `edit` | a real command, file or edit in the step's workdir, shown as Bash, Write, Edit |
| `subagent` | a Task call; its steps carry `parent_tool_use_id`, then the Task's result |
| `drive` | `pipeline_next_step`, the step's playbook (`nodes`), `pipeline_complete_step`, until an answer is not a step |
| `askPerson` | `pipeline_ask` for the step being worked; the turn ends |
| `proposeChange`, `report` | `pipeline_propose_change` with the run, `pipeline_report_result` for the step |
| `deny` | a tool refused by the permissions, as claude reports it (`permission_denials`) |
| `fail` | the turn ends in an error result |
| `exit` | the process exits (`once`: only the first process) |
| `ask`, `hang`, `wait`, `limits`, `unknown`, `pace` | a permission over the protocol, waits, a usage report, a broken line |

A playbook is found by `slug#attempt:answered`, `slug:answered` (the step handed back after the person's answer),
`slug#attempt`, `slug`, then `*`; `complete: false` leaves the step without a hand-in. When `pipeline_next_step` lists
several open steps in parallel mode, the fake starts one Task subagent per free step, which takes it
(`pipeline_take_step` with `node_slug`), plays its playbook and hands it in with its `claim_token`; their events
interleave. `$RUN`, `$STEP`, `$MESSAGE` and `$WORKDIR` in a step's text are filled in.

## Tests

`packages/testkit/test/feed-scenarios.test.ts` (`psjr_*`): every pipeline parses, the fake plays every script, and each
scenario drives a real run through the kodel server from source to where it stops for the person.
