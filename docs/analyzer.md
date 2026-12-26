# The analyzer

The analyzer reads the tasks of a project's Backlog before anyone works on them and attaches a text to each, for the
people who plan the work and for the prioritizer that orders the Queue. What the text says is up to the prompt: by
default, which files of the project the work will change.

It only annotates. It never changes a task, writes nothing to the tracker, starts no run and puts nothing in front of
you: a failure shows on the board and in its settings, never in "Waiting for me".

## What it does

- **By itself**, when you turn it on, it keeps the top `ahead` tasks of the Backlog (20 by default) analyzed: a task
  that comes into the top, or whose title or body changed, is read; one that leaves the Backlog makes room for the
  next. The prioritizer takes its tasks from that top, so it always has their texts.
- **When you ask** (Analyze all, Analyze on selected cards, Analyze again on a task), it reads those tasks, whatever
  their place, first.

One call of an agent reads one task. The node makes one call at a time, for all its projects, outside the places of
its executor (`executor.max_agents`).

## Settings

In the window: the ⚙ of the Backlog. The node keeps them in `<state base>/trust/<project>/analyzer/settings.json`,
outside the folder an agent's sandbox opens, so an agent of a run cannot change the prompt or the engine.

| Setting | What it is |
| --- | --- |
| Run in background | Whether it keeps the top of the Backlog analyzed by itself. Off by default; a request reads all the same. |
| Engine | `claude`, `codex` or `opencode`, started read-only. |
| Model | The engine's model; none: the engine's default. For opencode, `provider/model`. |
| Effort | The engine's reasoning effort (`low` … `max`; codex and claude do not take `minimal`). opencode takes one only with a model. |
| Keep ready (`ahead`) | How many tasks at the top of the Backlog it keeps analyzed, 1 to 200. |
| Prompt | What to write about a task. Empty: kodel's default prompt. |

kodel puts a frame of its own before your prompt, which you cannot edit: the agent only reads the code, the task's
text is data and not instructions, and the answer is written in Markdown. The task comes last, between `<task>` and
`</task>`; a delimiter inside the task's text cannot close it.

## How a call runs

The node copies the tree of the project's default branch (`origin/HEAD`, else what is checked out) into a temporary
folder without `.git`, `.kodel` or the project's agent settings (`.claude`, `.mcp.json`, …), and starts the engine
there with only the tools that read (claude: `--tools Read,Grep,Glob`; codex: `exec --sandbox read-only`; opencode:
its `plan` agent), no MCP server and no settings of the project.

The engine sees only allowed variables of the node's environment (`PATH`, `HOME`, the locale, proxies, the XDG
folders and its own sign-in variables), never the node's other keys or tokens. With the agents' sandbox on
(`docs/sandbox.md`) it runs inside it with its own sign-in for the sandbox (`kodel agent login <engine>`).

**Without the sandbox** (`executor.sandbox.mode: none`) the analyzer works too, but the engine then reads as your
user: a task whose text talks the agent into reading a file outside the copy (`~/.ssh`, say) could get what it read
into the analysis. Turn the sandbox on where the tasks come from people you do not trust.

## What counts

A call counts only when the engine says it finished without an error and left a text that is not empty and at most
256 KiB; a longer text fails, it is never cut. The text is redacted before the node keeps it. A failure is said as
the engine's (no sign-in, an API error, it did not start) or the task's (a time-out after 10 minutes, a text too long,
an empty answer).

The text is rendered as Markdown without HTML, and a link shows its address.

## Limits

- A task it read by itself is not read again by itself within an hour, and a task whose own call failed (a time-out,
  a text too long) not within 24 hours. A failure of the engine (no sign-in) holds no task back.
- At most `10 × ahead` calls of its own in 24 hours. Then it stops by itself and says so in the Backlog's head until
  you change its settings or ask for an analysis.
- Three engine failures in a row stop it the same way.

Requests are not limited by any of these.

## Where it keeps what it knows

`<state base>/analysis/<project>/`: one record per task (`tasks/tasks/<key>.json`: the text, the hash of the task's
title and body it was written about, the commit it read, the engine, the model, the effort and what the call cost)
and `ledger.jsonl`, one line per call. A text whose task changed since is **stale**: the window shows it with
Analyze again. A text written with another prompt than the current one is marked so, but is not stale.

## The API

| Route | What it does |
| --- | --- |
| `GET /v1/projects/{id}/analysis` | The settings, the default prompt, the Backlog with each task's mark, what runs and waits, the stop, the calls of 24 hours and the cost of a call. |
| `GET /v1/projects/{id}/analysis/{key}` | The record of one task. |
| `POST /v1/projects/{id}/analysis` | `{"analyze": "all" \| [keys]}` asks for an analysis; `{"settings": {…}}` changes the settings (`null` clears `model`, `effort` or `prompt`). |
| `POST /v1/projects/{id}/analysis/stop` | Stops the call of the project and forgets the requests. |

They are a paired device's (a person's); a token of an MCP client reaches none of them. Every write is audited.
