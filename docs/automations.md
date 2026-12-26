# Automations

An automation starts work with nobody at the window: a skill or a prompt, as an ordinary session of a worker or a
manager, by a schedule or by Run now. Each start ends with one line of result, may leave files (artifacts), and is kept
in a history. The node keeps and starts them; the Automations page of the window is where a person makes them.

What an automation starts is told to an agent nobody watches, so every one is made and changed by a person: no agent
tool creates, changes, starts or stops one.

## What it says

| Part | What it is |
| --- | --- |
| Name | also the name of its sessions in the left column |
| When (`on`) | a list of triggers, each with an id, a kind and its settings. The one kind now is `schedule`; the form edits one trigger and keeps the others |
| What | a skill with arguments, or a prompt |
| Who | a worker in a project (a folder and a branch of its own), or a manager that looks after one project or all |
| Engine, model, effort | the project's or the node's own when not named |
| Time limit | minutes, 60 by default; always there |
| Budget per start, per day | dollars; both are needed to turn it on |
| If the last one is still going | wait (the default), or fail |
| Missed start | start when at most 24 hours late (the default), or skip |
| Pause after | failures in a row, 3 by default |

## The schedule

Hourly, daily, weekly (on chosen days) or once, in a named time zone; there is no cron expression.

- A local time the clocks skip in spring starts at the first moment after the gap; a local time that comes twice in
  autumn starts once, the first time.
- A trigger that was changed, and an automation turned on, count from that moment: nothing before it is made up.
- At most 10 planned starts of one automation begin in an hour; more are skipped.

## One start

The node writes the start before it makes the session, under an id made of the trigger and the planned time, so the
same time never starts twice, whatever happens to the node between the two. A cursor for each trigger, written after the
start, says up to when its times are accounted for.

1. **Queued.** It waits for the last start to end, or for a free place: a worker takes a place of the project's limit of
   agents, which it shares with the Queue; a manager takes none. While one waits, later planned ones join it. No place
   for an hour: skipped.
2. **Starting, running.** The session gets the message the person wrote. In a worker's folder it works like a session
   started by hand (`docs/web.md`, "A session of your own").
3. **Over.** The agent ends it with `automation_finish`: `done`, `nothing` (looked, and there was nothing to do) or
   `failed`, with one line. It is accepted once. A turn that ends without it is reminded once; then the start is
   `no result`. When the turn is over the node stops the session, unless a person wrote in it after the end; a message
   continues the conversation at any time and does not change the result.

| Outcome | When |
| --- | --- |
| Done, Nothing found | the agent said so |
| Failed | the agent said so, the engine failed, the time or a budget ran out, the last start was still going (`fail`), or the node restarted before the session was there |
| No result | the session ended without `automation_finish` |
| Skipped | the node or the project was paused, the day's budget is reached, no place for an hour, too late, or it cannot start |
| Stopped | a person stopped it |

**Cannot start** is a skipped start whose cause is known before any work: no sign-in of the engine, the skill or the
project is gone, no model of that name, settings of the engines not committed. The page says the cause and what to do.

**Run now** starts at once with the arguments of the automation and opens the start; the window asks first only when one
already works, since this makes a second one. It does not count for the
pause and works while the node, the project or the automation is off. It is refused when the day's budget is reached or
it cannot start.

**The pause.** A set number of failures and starts without a result in a row turns the automation off and says so. Runs
by hand, skipped and stopped starts, a refused overlap and a restart of the node do not count. Turning it on counts anew.

**A restart of the node.** Sessions live in processes of their own: a running start is taken up again. One whose session
was never made ends `failed` and is not tried again. The time limit is not enforced while the node is off: it holds from
the first look after the start.

**Deleting** takes it from the list. Its history and artifacts stay on the disk of the node (`automations/<id>/` in the
state base), and no screen shows them. One that works must be stopped first.

## Budgets

They stop the next turn and the next start, never the turn that runs: an engine says what a turn cost when it ends. The
day is the calendar day of the trigger's time zone. A turn whose engine gives tokens and no price is counted by kodel's
price list; when the model is not in it, the cost is shown as partly unknown and the budget does not see that turn, so
the time limit is what bounds it.

What was measured on 2026-12-25 (one short turn each, and a shell command of a minute interrupted):

| Engine | A turn reports | Interrupt of a running command | Stop of the session |
| --- | --- | --- | --- |
| claude 2.1.353 | dollars and tokens, an interrupted turn too; the first turn of a resumed process only tokens | 0.4 s | 0.9 s |
| codex 0.178.0 | tokens only | 0.1 s | 2.2 s |
| opencode, `openai/gpt-5.4-mini` | dollars and tokens; an interrupted turn neither | 0.1 s | 0.2 s |

## Artifacts

Files a start leaves for the person, kept by the node in the start's own folder and not in the project: the session's
folder may be removed, the artifact stays. They have no limit of size, number or age.

- `artifact_write` keeps a text, or (a worker) a file of its working folder by its path. The path must lead to a plain
  file inside that folder: a link out of it, a file with a second name, a name that holds secrets (`.env`) are refused.
- A name written again is a new version. A text keeps every version, anything else the newest.
- A text goes through redaction. Anything else is kept as given: it is not scanned for secrets.
- A file that would leave less than 1 GB free on the node's disk is refused.
- `artifact_list` and `artifact_read` also give the files of earlier starts of the same automation, to compare with.

The window shows Markdown, text, code, logs, CSV, pictures and video; a long text by its head and tail. The rest
is downloaded. An HTML file of at most 20 MB is shown as a page (Preview) or as its text (Code). The page is what an agent
nobody watched wrote, so it stands in a frame with an empty `sandbox`: it runs no script, loads nothing by address, sends
no form, opens no link and sees nothing of the window. Its own styles, and the pictures and fonts kept inside the file,
are shown. The node serves every file as an attachment, in pieces of at most 8 MB,
and names a type only for pictures and videos.

## What its agent may do

A worker has what a session started by hand has. A manager has one fixed set, whatever `decisions.agent` of a project
says: it reads, works with tasks and proposes (pipelines, skills, plugins, settings). No tool of it starts, stops,
decides or executes, and one that looks after a project sees no other. Both get the four tools of a start
(`docs/mcp-roles.md`, "A session of an automation").

What the session creates with kodel's own tools (tasks, runs, proposals) is recorded with the start from the answers of
the tools, not from the agent's words; a task's card names the automation that made it. The result line and the links
are the agent's words, and the window says so.

`/kodel-analyze` is kodel's skill for a manager: an audit of the runs with a report and at most three proposals
(`docs/skills.md`).

## Files

In the state base, under `automations/<id>/`:

| File | What | Who writes it |
| --- | --- | --- |
| `automation.json` | the definition, with a revision a change must name | the node |
| `state.json` | the cursors | the node |
| `starts/<start>/start.json` | what ran, whom it ran as, how it ended, what it cost | the node |
| `starts/<start>/end.json` | the end, made exclusively: whoever makes it first has ended the start | the session's server or the node |
| `starts/<start>/artifacts.jsonl`, `artifacts/`, `created.jsonl` | the files, their versions, what was created | the session's server |

Each has a `v` and a codec in `@kodel-ai/pipeline-core/automations`, with fixtures in `fixtures/formats/`. The routes are
in `docs/web.md`, "Automations".

## Not there yet

Automations proposed by a manager, a pipeline as what is started, starts by kodel's own events, by an API call and by
plugins, access profiles, sending a result outside, cron expressions, downloading all files at once.
